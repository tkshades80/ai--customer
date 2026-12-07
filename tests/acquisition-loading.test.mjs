import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { AcquisitionSchedules } from '../server/acquisition-schedules.mjs';
import { createApp } from '../server/app.mjs';
import { loadModule } from './helpers/modules.mjs';
import { createModuleLoader } from './helpers/modules.mjs';
import { countryFor } from '../src/domain/country-catalog.ts';
import React from 'react';

const { acquisitionApi } = loadModule(new URL('../src/services/acquisition.ts', import.meta.url));

test('自动首发投影以数组读回已确认客户，不携带运行正文', (t) => {
  const manager = new BatchJobs({ schedule: false });
  t.after(() => manager.close());
  const job = {
    id: 'source-fixture',
    input: { country: 'Japan', auto_first_touch: true },
    rows: [
      { stored: true, record_id: 'first', evidence: 'body' },
      { stored: false, record_id: 'unconfirmed' },
      { stored: true, record_id: 'second' },
    ],
  };
  manager.db
    .prepare('INSERT INTO jobs VALUES(?,?,?,?)')
    .run(job.id, job.id, 'fixture', JSON.stringify(job));
  const [summary] = manager.outreachJobs();
  assert.deepEqual(summary.customerIds, ['first', 'second']);
  assert.equal(summary.rows, undefined);
});

test('恢复期间只刷新变动的首发来源，保留其他来源和原顺序', (t) => {
  const manager = new BatchJobs({ schedule: false });
  t.after(() => manager.close());
  const original = manager.db.prepare.bind(manager.db);
  let scans = 0;
  t.mock.method(manager.db, 'prepare', (sql) => {
    const statement = original(sql);
    if (sql.includes('json_group_array')) {
      const all = statement.all.bind(statement);
      t.mock.method(statement, 'all', (...args) => {
        scans++;
        return all(...args);
      });
    }
    return statement;
  });
  const insert = manager.db.prepare('INSERT INTO jobs VALUES(?,?,?,?)');
  for (const [id, country, enabled] of [
    ['source-a', 'Canada', true],
    ['source-b', 'Japan', true],
    ['control', 'Australia', false],
  ])
    insert.run(
      id,
      id,
      'fixture',
      JSON.stringify({
        id,
        input: { country, auto_first_touch: enabled },
        rows: [{ stored: true, record_id: id }],
      }),
    );
  const read = () => manager.outreachJobs().map(({ id, customerIds }) => [id, customerIds]);
  assert.deepEqual(read(), [
    ['source-a', ['source-a']],
    ['source-b', ['source-b']],
  ]);
  const first = manager.get('source-a');
  first.rows.push({ stored: true, record_id: 'read-back' });
  manager.save(first);
  assert.deepEqual(read(), [
    ['source-a', ['source-a', 'read-back']],
    ['source-b', ['source-b']],
  ]);
  first.input.auto_first_touch = false;
  manager.save(first, { outreachControl: true });
  assert.deepEqual(read(), [['source-b', ['source-b']]]);
  first.input.auto_first_touch = true;
  manager.save(first, { outreachControl: true });
  assert.deepEqual(read(), [
    ['source-a', ['source-a', 'read-back']],
    ['source-b', ['source-b']],
  ]);
  assert.equal(scans, 1);
});

test('维护与自动恢复筛掉无需读取正文的历史和人工暂停轮次', async (t) => {
  const manager = new BatchJobs({ scope: 'fixture', schedule: false });
  t.after(() => manager.close());
  const rows = [
    { id: 'jp', input: { country: 'Japan' }, status: 'paused', reason: 'checkpointed' },
    { id: 'au', input: { country: 'Australia' }, status: 'paused', reason: 'manual_pause' },
    { id: 'gb', input: { country: 'United Kingdom' }, status: 'completed' },
  ];
  const insert = manager.db.prepare('INSERT INTO jobs VALUES(?,?,?,?)');
  for (const job of rows)
    insert.run(
      job.id,
      job.id,
      'fixture',
      JSON.stringify({ ...job, provider: 'native', scope: 'fixture' }),
    );
  assert.equal(manager.hasRunningJobs(), false);
  const read = t.mock.method(manager, 'get');
  const resume = t.mock.method(manager, 'resumeJob', async () => {});
  await manager.resumeInterrupted();
  assert.deepEqual(
    read.mock.calls.map((call) => call.arguments[0]),
    ['jp'],
  );
  assert.deepEqual(
    resume.mock.calls.map((call) => call.arguments[0].id),
    ['jp'],
  );
  insert.run(
    'ca',
    'ca',
    'fixture',
    JSON.stringify({ id: 'ca', input: { country: 'Canada' }, status: 'stopping' }),
  );
  assert.equal(manager.hasRunningJobs(), true);
});

test('展开摘要才读取详情，更新时间变化后刷新，旧请求不能覆盖新任务', async () => {
  const states = [];
  const effects = [];
  const reads = [];
  let index = 0;
  const load = createModuleLoader((specifier, path) => {
    if (!path.pathname.endsWith('/BatchProgress.tsx')) return;
    if (specifier === 'react')
      return {
        ...React,
        useState(initial) {
          const current = index++;
          if (!(current in states)) states[current] = initial;
          return [
            states[current],
            (value) => {
              states[current] = typeof value === 'function' ? value(states[current]) : value;
            },
          ];
        },
        useEffect(effect, deps) {
          effects.push({ effect, deps });
        },
      };
    if (specifier === '../services/acquisition')
      return {
        acquisitionApi: {
          job(id, signal) {
            return new Promise((resolve, reject) => reads.push({ id, signal, resolve, reject }));
          },
        },
      };
  });
  const { BatchProgress } = load(new URL('../src/components/BatchProgress.tsx', import.meta.url));
  const render = (job) => {
    index = 0;
    return BatchProgress({ job, busy: false, control() {} });
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const detailEffect = () => effects.at(-2);
  const first = { id: 'first', summary: true, updatedAt: 'v1', rows: [] };
  render(first);
  assert.equal(reads.length, 0);
  const initial = detailEffect();
  const cleanup = initial.effect();
  assert.equal(reads[0].id, 'first');
  render({ ...first, updatedAt: 'v2' });
  assert.notDeepEqual(initial.deps, detailEffect().deps);
  cleanup();
  assert.equal(reads[0].signal.aborted, true);
  render({ ...first, id: 'second' });
  const cleanupSecond = detailEffect().effect();
  reads[1].resolve({ id: 'second', rows: [{ result: 'inserted' }] });
  await flush();
  reads[0].resolve({ id: 'first', rows: [] });
  await flush();
  assert.equal(states[0].id, 'second');
  assert.equal(states[0].rows.length, 1);
  cleanupSecond();
  render({ id: 'full', rows: [] });
  detailEffect().effect();
  assert.equal(reads.length, 2, '完整任务沿用原数据，不重复读取');
});

test('获客列表拒绝无效 JSON 和缺少列表的成功响应，避免页面白屏', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const body of ['<html>连接中断</html>', '{}', 'null']) {
      globalThis.fetch = async () => new Response(body);
      await assert.rejects(acquisitionApi.schedules(), /JSON|列表/);
      await assert.rejects(acquisitionApi.activeJobs(), /JSON|列表/);
    }
    for (const [method, name, query] of [
      ['schedules', 'schedules', 'summary=1'],
      ['activeJobs', 'jobs', 'view=active'],
    ]) {
      globalThis.fetch = async (path) => {
        assert.equal(path, `/api/v1/acquisition/${name}?${query}`);
        return Response.json({ [name]: [] });
      };
      assert.deepEqual(await acquisitionApi[method](), { [name]: [] });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('执行记录分页拒绝缺分组及无任务输入的成功响应，保留有效空结果', async (t) => {
  const empty = { items: [], total: 0, page: 1 };
  const valid = {
    groups: { running: empty, paused: empty, history: empty },
    pageSize: 10,
    selectedFound: false,
  };
  const signal = new AbortController().signal;
  const read = t.mock.method(globalThis, 'fetch', async () => Response.json(valid));
  assert.deepEqual(await acquisitionApi.executionRecords({}, '', signal), valid);
  for (const data of [
    {},
    { ...valid, groups: { running: empty, history: empty } },
    { ...valid, groups: { ...valid.groups, running: { ...empty, items: [{ id: 'missing' }] } } },
  ]) {
    read.mock.mockImplementation(async () => Response.json(data));
    await assert.rejects(acquisitionApi.executionRecords({}, '', signal), /列表格式/);
  }
});

test('执行记录慢于轮询间隔时只保留一个请求，切换轮次后忽略旧结果', async (t) => {
  const reads = [];
  const effects = [];
  const setRecords = t.mock.fn();
  const poll = t.mock.method(globalThis, 'setInterval', () => 1);
  const clear = t.mock.method(globalThis, 'clearInterval', () => {});
  const load = createModuleLoader((specifier, path) => {
    if (!path.pathname.endsWith('/ExecutionRecords.tsx')) return;
    if (specifier === 'react')
      return {
        ...React,
        useState: (initial) => [initial, initial === null ? setRecords : () => {}],
        useRef: (initial) => ({ current: initial }),
        useEffect: (effect) => effects.push(effect),
      };
    if (specifier === 'react-router-dom') return { useSearchParams: () => [new URLSearchParams()] };
    if (specifier === '../services/acquisition')
      return {
        acquisitionApi: {
          executionRecords(_pages, id, signal) {
            return new Promise((resolve) => reads.push({ id, signal, resolve }));
          },
        },
      };
  });
  const { ExecutionRecords } = load(new URL('../src/pages/ExecutionRecords.tsx', import.meta.url));
  const mount = (selectedId) => {
    const element = ExecutionRecords({ selectedId });
    element.type(element.props);
    return effects.at(-2)();
  };
  const first = mount('first');
  const [tick, interval] = poll.mock.calls[0].arguments;
  assert.equal(interval, 5000);
  await tick();
  await tick();
  assert.deepEqual(
    reads.map(({ id }) => id),
    ['first'],
  );
  first();
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(clear.mock.callCount(), 1);
  const second = mount('second');
  const result = { selectedFound: true };
  reads[1].resolve(result);
  reads[0].resolve({ selectedFound: false });
  await Promise.resolve();
  assert.deepEqual(
    reads.map(({ id }) => id),
    ['first', 'second'],
  );
  assert.deepEqual(
    setRecords.mock.calls.map(({ arguments: args }) => args),
    [[result]],
  );
  second();
});

test('计划与执行摘要不携带历史明细，完整接口和原始数据保持不变', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'acquisition-loading-'));
  const env = {
    BATCH_DB_PATH: join(folder, 'jobs.sqlite'),
    SCHEDULE_DB_PATH: join(folder, 'schedules.sqlite'),
  };
  const manager = new BatchJobs({ path: env.BATCH_DB_PATH, schedule: false });
  const job = {
    id: 'large-history',
    input: { country: 'United States', product: 'blinds', target_count: 20 },
    status: 'completed',
    reason: 'target_reached',
    inserted: 20,
    target: 20,
    createdAt: '2026-11-10T00:00:00Z',
    updatedAt: '2026-11-10T01:00:00Z',
    rows: Array.from({ length: 200 }, (_, index) => ({
      result: 'inserted',
      domain: `company${index}.example`,
      handoff: { evidence: 'x'.repeat(10000) },
      assessment: {
        grade: index % 2 ? 'A' : 'B',
        score: 50,
        status: 'assessed',
        facts: ['saved evidence'],
      },
    })),
    queue: [],
    seen: [],
    queryPlan: [{ query: 'x'.repeat(10000) }],
    searchStats: [{ query: 'blinds', inserted: 20 }],
  };
  manager.db
    .prepare('INSERT INTO jobs VALUES(?,?,?,?)')
    .run(job.id, 'fixture-history', 'fixture', JSON.stringify(job));
  const schedules = new AcquisitionSchedules({ path: env.SCHEDULE_DB_PATH, jobs: () => manager });
  const plan = { id: 'plan-history', status: 'paused', input: job.input, lastJobId: job.id };
  schedules.db
    .prepare('INSERT INTO schedules VALUES(?,?,?,?)')
    .run(plan.id, 'fixture-plan', 'fixture', JSON.stringify(plan));
  schedules.close();
  manager.close();
  const app = createApp({ env });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.address().port}/api/v1/acquisition`;
  try {
    for (const name of ['jobs', 'schedules']) {
      const response = await fetch(`${base}/${name}?summary=1`);
      assert.equal(response.status, 200);
      const raw = await response.text();
      assert.ok(Buffer.byteLength(raw) < 10000, '首屏大小不随历史证据增长');
      const record = JSON.parse(raw)[name][0];
      const summary = name === 'jobs' ? record : record.lastJob;
      assert.equal(summary.summary, true);
      assert.equal(summary.inserted, 20);
      assert.deepEqual(summary.rows, []);
      assert.equal(summary.searchStats, undefined);
      assert.equal(summary.queryPlan, undefined);
      const full = await (await fetch(`${base}/${name}`)).json();
      const detail = name === 'jobs' ? full.jobs[0] : full.schedules[0].lastJob;
      assert.equal(detail.rows.length, 200);
      assert.equal(detail.rows[199].handoff.evidence.length, 10000);
      assert.deepEqual(detail.searchStats, job.searchStats);
    }
    const location = `${base}/jobs/${job.id}`;
    const detail = await (await fetch(location)).json();
    assert.equal(detail.rows.length, 200);
    assert.equal(detail.summary, undefined);
    const compressed = await fetch(location, { headers: { 'accept-encoding': 'gzip, br' } });
    assert.equal(compressed.headers.get('content-encoding'), 'br');
    assert.match(compressed.headers.get('vary') || '', /Accept-Encoding/i);
    assert.deepEqual(await compressed.json(), detail);
    const workspace = await (await fetch(location + '?view=workspace')).json();
    assert.equal(workspace.rows.length, detail.rows.length);
    assert.deepEqual(
      workspace.rows.map(({ domain }) => domain),
      detail.rows.map(({ domain }) => domain),
    );
    assert.deepEqual(workspace.rows[0].assessment, { grade: 'B', score: 50, status: 'assessed' });
    assert.deepEqual(workspace.rows[199].assessment, { grade: 'A', score: 50, status: 'assessed' });
    assert.deepEqual(detail.rows[0].assessment.facts, ['saved evidence']);
    assert.deepEqual(workspace.searchStats, detail.searchStats);
    assert.equal((await fetch(base + '/jobs/missing?view=workspace')).status, 404);
  } finally {
    await new Promise((resolve) => app.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  }
});

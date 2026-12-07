import { feishuEnv, withFeishuAuth } from './helpers/feishu.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { createApp } from '../server/app.mjs';
import { withApp } from './helpers/http.mjs';
const env = { ...feishuEnv, TAVILY_API_KEY: 'test', DEEPSEEK_API_KEY: 'test' };
const input = {
  country: 'United States',
  region: '',
  product: 'outdoor zip screens',
  acquisition_channel: 'tavily_web',
  search_query: 'outdoor zip screens United States',
  target_count: 1,
};

test('执行记录按状态独立分页，旧轮次可直达且列表仅读摘要', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-records-'));
  const path = join(dir, 'jobs.sqlite');
  let externalCalls = 0;
  const app = createApp({
    env: { BATCH_DB_PATH: path },
    localMailInspection: {},
    fetchImpl: async () => {
      externalCalls++;
      throw new Error('外部服务不可用');
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.address().port + '/api/v1/acquisition/jobs';
  const get = async (query = '') => {
    const response = await fetch(url + '?view=records' + query);
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const empty = { items: [], page: 1, total: 0 };
    assert.deepEqual((await get('&history=20')).groups, {
      running: empty,
      paused: empty,
      history: empty,
    });
    const db = new DatabaseSync(path);
    try {
      const save = db.prepare('INSERT INTO jobs (id, idem, hash, data) VALUES (?, ?, ?, ?)');
      const seed = (id, status, extra = {}) => {
        const job = {
          id,
          status,
          target: 20,
          inserted: 3,
          input: { ...input, country: id, search_query: '详情搜索词' },
          createdAt: '2026-11-30T00:00:00.000Z',
          rows: [{ result: 'inserted', evidence: '证据'.repeat(8192) }],
          queue: [],
          ...extra,
        };
        save.run(id, id, id, JSON.stringify(job));
      };
      for (let i = 1; i <= 12; i++) seed('active-' + i, i === 12 ? 'stopping' : 'running');
      for (let i = 1; i <= 11; i++) seed('paused-' + i, 'paused', { manualPaused: i === 1 });
      const metric = {
        status: 'completed',
        query: 'same text',
        queued: 1,
        researched: 1,
        filtered: 0,
        duplicates: 0,
        inserted: 0,
      };
      seed('done-1', 'completed', {
        rows: [
          { result: 'inserted', evidence: '证据'.repeat(8192) },
          {
            search_id: 'first',
            operation_id: 'candidate-japan',
            result: 'review',
            review_kind: 'collection_failed',
            collection_attempts: [{ status: 'timeout' }, { status: 'blocked', http_status: 403 }],
            web_usage: { web_extract_calls: 0 },
            research_usage: { model_calls: 0 },
          },
          {
            search_id: 'second',
            operation_id: 'candidate-brazil',
            result: 'rejected',
            business_mismatch: true,
            collection_attempts: [{ status: 'ok' }],
            web_usage: { web_extract_calls: 2, web_extract_credits: 3 },
            research_usage: {
              model_calls: 2,
              model_calls_with_input_tokens: 2,
              input_tokens: 124,
              output_tokens: 18,
            },
            paid_requests: [{ status: 'failed' }],
          },
          { search_id: 'legacy', result: 'rejected', reason: '旧记录无分类' },
        ],
        searchStats: [
          { ...metric, id: 'first', country: 'Japan', usage: { credits: 1 } },
          { ...metric, id: 'second', country: 'Brazil', paid_requests: [], usage: { credits: 0 } },
          { ...metric, id: 'legacy', country: 'Japan' },
        ],
      });
      for (let i = 2; i <= 107; i++) seed('done-' + i, i % 2 ? 'completed' : 'partial');
      seed('deleted', 'paused', { sourceDeletedAt: '2026-11-30T01:00:00.000Z' });
    } finally {
      db.close();
    }

    const ids = (group) => group.items.map((job) => job.id);
    const newest = await get();
    assert.equal(newest.pageSize, 10);
    assert.deepEqual(
      Object.values(newest.groups).map(({ total }) => total),
      [12, 11, 108],
    );
    assert.deepEqual(
      ids(newest.groups.running),
      Array.from({ length: 10 }, (_, i) => 'active-' + (12 - i)),
    );
    assert.deepEqual(
      ids(newest.groups.paused),
      Array.from({ length: 10 }, (_, i) => 'paused-' + (11 - i)),
    );
    assert.deepEqual(ids(newest.groups.history), [
      'deleted',
      ...Array.from({ length: 9 }, (_, i) => 'done-' + (107 - i)),
    ]);
    assert.equal(newest.groups.running.items[0].status, 'stopping');
    assert.equal(newest.groups.history.items[0].sourceDeletedAt, '2026-11-30T01:00:00.000Z');
    assert.equal(newest.groups.history.items[0].summary, true);
    assert.doesNotMatch(JSON.stringify(newest), /证据|详情搜索词|"rows"/);

    const next = await get('&running=2&paused=2&history=2');
    assert.deepEqual(ids(next.groups.running), ['active-2', 'active-1']);
    assert.deepEqual(ids(next.groups.paused), ['paused-1']);
    assert.equal(next.groups.paused.items[0].manualPaused, true);
    assert.deepEqual(
      ids(next.groups.history),
      Array.from({ length: 10 }, (_, i) => 'done-' + (98 - i)),
    );
    assert.deepEqual(ids((await get('&history=2')).groups.running), ids(newest.groups.running));
    const deep = await get('&running=2&history=1&job=done-1');
    assert.equal(deep.selectedFound, true);
    assert.equal(deep.groups.running.page, 2);
    assert.equal(deep.groups.history.page, 11);
    assert.deepEqual(
      ids(deep.groups.history),
      Array.from({ length: 8 }, (_, i) => 'done-' + (8 - i)),
    );
    assert.equal((await get('&running=-1&paused=2.5&history=99')).groups.history.page, 11);
    assert.equal((await get('&job=missing')).selectedFound, false);
    const detail = await (await fetch(url + '/done-1')).json();
    assert.equal(detail.rows[0].evidence.length, 16384);
    const [japan, brazil, legacy] = detail.searchStats.map(({ outcome }) => outcome);
    assert.equal(japan.settled, true);
    assert.equal(japan.collectionFailed, 1);
    assert.equal(japan.collectionTimeout, 1);
    assert.equal(japan.collectionForbidden, 1);
    assert.equal(japan.businessMismatch, 0);
    assert.equal(japan.usage.searchCredits, 1);
    assert.equal(japan.usage.modelInputTokens, 0);
    assert.equal(brazil.settled, true);
    assert.equal(brazil.collectionSucceeded, 1);
    assert.equal(brazil.businessMismatch, 1);
    assert.equal(brazil.providerFailed, 1);
    assert.equal(brazil.usage.searchCredits, 0);
    assert.equal(brazil.usage.extractCredits, 3);
    assert.equal(brazil.usage.modelInputTokens, 124);
    assert.equal(brazil.usage.modelOutputTokens, null);
    assert.equal(legacy.settled, false);
    assert.equal(legacy.businessMismatch, null);
    assert.equal(legacy.usage.searchCredits, null);
    assert.equal(legacy.usage.modelCalls, null);
    const active = await (await fetch(url + '?view=active')).json();
    assert.equal(active.jobs.length, 24);
    assert.deepEqual(
      active.jobs.find(({ country }) => country === 'active-12'),
      {
        id: 'active-12',
        country: 'active-12',
      },
    );
    assert.deepEqual(
      active.jobs.find(({ country }) => country === 'paused-1'),
      {
        id: 'paused-1',
        country: 'paused-1',
      },
    );
    assert.equal(
      active.jobs.some(({ country }) => country === 'done-1'),
      false,
    );
    assert.doesNotMatch(JSON.stringify(active), /证据|详情搜索词|"rows"/);
    assert.equal(externalCalls, 0);
  } finally {
    await app.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('批量接口持久、幂等且活跃任务保护共享连接，允许独立资料识别配置', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let calls = 0;
  let closes = 0;
  const app = createApp({
    env,
    fetchImpl: withFeishuAuth(async () =>
      Response.json({ code: 0, data: { items: [], has_more: false } }),
    ),
    nativeImpl: {
      async discover() {
        calls++;
        await gate;
        return { candidates: [] };
      },
      decorateLeads: (data) => data,
      close() {
        closes++;
      },
    },
  });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${app.address().port}/api/v1/acquisition`;
  const post = (path, body, key = 'batch-api-idem') =>
    fetch(root + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
  try {
    for (const acquisition_channel of ['customs', 'dual']) {
      const retired = { ...input, acquisition_channel };
      for (const path of ['/jobs', '/search-preview'])
        assert.equal((await post(path, retired)).status, 400);
      assert.equal(
        (
          await post('/schedules', {
            name: 'retired channel',
            input: retired,
            timing: { repeat: 'once', startDate: '2030-01-01', times: ['09:00'] },
          })
        ).status,
        400,
      );
    }
    for (const target_count of [0, Number.MAX_SAFE_INTEGER + 1, 1.2, '5'])
      assert.equal((await post('/jobs', { ...input, target_count })).status, 400);
    const response = await post('/jobs', input);
    assert.equal(response.status, 202);
    const job = await response.json();
    assert.equal(job.status, 'running');
    const duplicate = await post('/jobs', input);
    assert.equal((await duplicate.json()).id, job.id);
    assert.equal((await post('/jobs', { ...input, target_count: 5 })).status, 409);
    assert.equal(
      (
        await fetch(new URL('/api/v1/connections', root), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: {} }),
        })
      ).status,
      409,
    );
    const connectionUrl = new URL('/api/v1/connections', root);
    const update = (payload) =>
      fetch(connectionUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const blocked = await update({ values: { WEB_SEARCH_API_KEY: 'new-search-secret' } });
    assert.equal(blocked.status, 409);
    const message = (await blocked.json()).error;
    assert.ok(message.includes(job.id));
    assert.match(message, /United States.*运行中/);
    assert.doesNotMatch(message, /new-search-secret/);
    const saved = await update({
      values: {
        DOCUMENT_MODEL_BASE_URL: 'https://api.deepseek.com',
        DOCUMENT_MODEL_MODEL: 'deepseek-flash',
        DOCUMENT_MODEL_API_KEY: 'test-document-secret',
      },
    });
    assert.equal(saved.status, 200, '单独保存资料识别配置应允许获客继续执行');
    assert.equal(closes, 0, '资料识别配置不应重建获客服务');
    const view = await (await fetch(connectionUrl)).json();
    assert.equal(view.fields.find((f) => f.key === 'DOCUMENT_MODEL_MODEL').value, 'deepseek-flash');
    assert.equal(view.fields.find((f) => f.key === 'DOCUMENT_MODEL_API_KEY').configured, true);
    assert.ok(!JSON.stringify(view).includes('test-document-secret'));
    assert.equal((await update({ values: {}, clear: ['DOCUMENT_MODEL_API_KEY'] })).status, 200);
    const materialKey = 'MATERIAL_DEEPSEEK_API_KEY';
    const materialSecret = 'sample-material-secret';
    const materialSave = await update({ values: { [materialKey]: materialSecret } });
    assert.equal(materialSave.status, 200, '正在获客时可以保存素材库密钥');
    for (const result of [await materialSave.json(), await (await fetch(connectionUrl)).json()]) {
      const field = result.fields.find((f) => f.key === materialKey);
      assert.equal(field.value, '');
      assert.equal(field.maskedValue, 'samp********cret');
      assert.equal(field.configured, true);
      assert.ok(!JSON.stringify(result).includes(materialSecret));
    }
    for (const shared of ['WEB_SEARCH_API_KEY', 'FEISHU_APP_SECRET', 'RESEARCH_MODEL_API_KEY']) {
      assert.equal(
        (await update({ values: { [shared]: 'sample-new-value' }, clear: [materialKey] })).status,
        409,
      );
      assert.equal(
        (await update({ values: { [materialKey]: 'sample-new-value' }, clear: [shared] })).status,
        409,
      );
    }
    const afterMixed = await (await fetch(connectionUrl)).json();
    assert.equal(
      afterMixed.fields.find((f) => f.key === materialKey).maskedValue,
      'samp********cret',
    );
    assert.equal((await update({ values: {}, clear: [materialKey] })).status, 200);
    const afterClear = await (await fetch(connectionUrl)).json();
    assert.equal(afterClear.fields.find((f) => f.key === materialKey).configured, false);
    assert.equal(closes, 0);
    for (const payload of [
      { values: { DOCUMENT_MODEL_MODEL: 'new-model', DEEPSEEK_MODEL: 'new-model' } },
      { values: { DOCUMENT_MODEL_MODEL: 'new-model' }, clear: ['DEEPSEEK_API_KEY'] },
    ])
      assert.equal((await update(payload)).status, 409, '混合修改其他配置仍需原有任务保护');
    assert.equal(
      (await update({ values: { DOCUMENT_MODEL_BASE_URL: 'http://unsafe.invalid' } })).status,
      400,
    );
    const list = await (await fetch(root + '/jobs')).json();
    assert.equal(list.jobs[0].id, job.id);
    assert.equal('seen' in list.jobs[0], false);
    const stopped = await post(`/jobs/${job.id}/stop`, {});
    assert.equal((await stopped.json()).status, 'stopping');
    release();
    let final;
    for (let n = 0; n < 20; n++) {
      final = await (await fetch(root + '/jobs/' + job.id)).json();
      if (final.status === 'partial') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(final.reason, 'stopped');
    assert.equal(final.inserted, 0);
    assert.equal(calls, 1);
    assert.equal((await post(`/jobs/${job.id}/resume`, {})).status, 409);
    assert.equal((await fetch(root + '/jobs/not-found')).status, 404);
  } finally {
    release();
    await new Promise((r) => app.close(r));
  }
});

test('保存搜索和研究模型配置只等待暂停轮次的在途请求，不改变两条旧轮次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paused-connection-save-'));
  const path = join(dir, 'jobs.sqlite');
  const entered = Promise.withResolvers();
  const request = Promise.withResolvers();
  const app = createApp({
    env: { ...env, BATCH_DB_PATH: path, CONNECTIONS_PATH: join(dir, 'connections.json') },
    fetchImpl: async () => {
      throw new Error('不应访问外部服务');
    },
    nativeImpl: {
      async discover() {
        entered.resolve();
        await request.promise;
        return { candidates: [] };
      },
      decorateLeads: (data) => data,
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port;
  const jobs = base + '/api/v1/acquisition/jobs';
  const connections = base + '/api/v1/connections';
  const write = (url, method, body, headers = {}) =>
    fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const save = (values) => write(connections, 'PUT', { values });
  try {
    const created = await write(jobs, 'POST', input, { 'Idempotency-Key': 'paused-connection-us' });
    assert.equal(created.status, 202);
    const job = await created.json();
    await entered.promise;
    const paused = await write(jobs + '/' + job.id + '/pause', 'POST', {});
    assert.equal((await paused.json()).status, 'paused');

    const blocked = await save({ RESEARCH_MODEL_API_KEY: 'sample-new-research-key' });
    assert.equal(blocked.status, 409);
    const message = (await blocked.json()).error;
    assert.ok(message.includes(job.id));
    assert.match(message, /United States.*在途/);

    const db = new DatabaseSync(path);
    try {
      const read = db.prepare('SELECT data FROM jobs WHERE id=?');
      const canada = JSON.parse(read.get(job.id).data);
      canada.id = 'paused-canada';
      canada.input.country = 'Canada';
      db.prepare('INSERT INTO jobs (id,idem,hash,data) VALUES (?,?,?,?)').run(
        canada.id,
        canada.id,
        canada.id,
        JSON.stringify(canada),
      );
      request.resolve();
      let drained = false;
      for (let i = 0; i < 30; i++) {
        const state = await (await fetch(base + '/api/v1/ops/maintenance')).json();
        if (!state.pending.acquisition) {
          drained = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(drained, true);
      const before = [read.get(job.id).data, read.get(canada.id).data];
      const saved = await save({
        WEB_SEARCH_API_KEY: 'sample-new-search-key',
        RESEARCH_MODEL_API_KEY: 'sample-new-research-key',
      });
      assert.equal(saved.status, 200);
      assert.doesNotMatch(JSON.stringify(await saved.json()), /sample-new-/);
      for (const id of [job.id, canada.id]) {
        const response = await fetch(jobs + '/' + id);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).status, 'paused');
      }
      assert.deepEqual([read.get(job.id).data, read.get(canada.id).data], before);
      assert.equal((await fetch(jobs + '/missing')).status, 404);
      const feishu = await save({ FEISHU_TABLE_ID: 'new-table' });
      assert.equal(feishu.status, 409);
      assert.match((await feishu.json()).error, /Canada.*已暂停/);

      const result = Promise.withResolvers();
      const incoming = httpRequest(jobs + '/' + job.id + '/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      incoming.on('response', (response) => {
        response.setEncoding('utf8');
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => result.resolve({ status: response.statusCode, body }));
      });
      incoming.on('error', result.reject);
      incoming.write('{');
      try {
        let reading = false;
        for (let i = 0; i < 30; i++) {
          const state = await (await fetch(base + '/api/v1/ops/maintenance')).json();
          if (state.pending.requests > 0) {
            reading = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal(reading, true);
        assert.equal((await save({ RESEARCH_MODEL_API_KEY: 'sample-rotated-key' })).status, 200);
      } finally {
        incoming.end('}');
        const response = await result.promise;
        assert.equal(response.status, 200, response.body);
      }
    } finally {
      db.close();
    }
  } finally {
    request.resolve();
    await app.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('两国立即获客和异国定时轮次并行，同国互斥，新增企业只归入本国轮次', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setInterval'],
    now: Date.parse('2030-01-01T08:59:50+08:00'),
  });
  // Captured company websites, keyed by the actual public searches that returned them.
  const samples = [
    ['Malaysia', 'Johor', 'curtains', 'supplier', 'HS Curtains', 'https://www.jbcurtains.com.my/'],
    ['Malaysia', 'Kedah', 'curtains', 'dealer', 'Amanjaya Decor', 'https://www.amanjayadecor.com/'],
    [
      'New Zealand',
      'Auckland',
      'roller blinds',
      'supplier',
      'mr blinds',
      'https://mrblinds.co.nz/about-us/auckland-blinds',
    ],
    [
      'New Zealand',
      'Bay of Plenty',
      'roller blinds',
      'dealer',
      'Spencers Blinds',
      'https://spencersblindsbop.co.nz/',
    ],
  ];
  const known = 'https://known-curtains.com/';
  const sites = new Map(
    samples.map(([country, region, product, , name, url]) => [
      url,
      {
        name,
        country,
        identity: `${name} operates in ${region}, ${country}.`,
        products: [product],
      },
    ]),
  );
  sites.set(known, {
    name: 'Known',
    identity: 'Known is a window coverings supplier.',
    products: ['curtains', 'roller blinds'],
  });
  for (const data of sites.values())
    data.supply = `We supply ${data.products.join(' and ')} for residential windows and commercial buildings.`;
  const native = new NativeAcquisition({
    env,
    readPage: async ({ href }) => {
      const data = sites.get(href);
      return { html: data ? `<p>${data.identity}</p><p>${data.supply}</p>` : '' };
    },
    readScraplingPage: async () => ({ status: 'unavailable' }),
  });
  let releaseSearch;
  const searchGate = new Promise((resolve) => (releaseSearch = resolve));
  const startedCountries = new Set();
  native.providers.web.search = async ({ query }) => {
    for (const country of ['Malaysia', 'New Zealand', 'Singapore'])
      if (query.includes(country)) startedCountries.add(country);
    await searchGate;
    const match = samples.find(
      ([country, region, product, role]) =>
        query === '"' + product + '" ' + role + ' ' + country + ' ' + region,
    );
    return { results: [{ url: known }, ...(match ? [{ url: match[5] }] : [])] };
  };
  native.providers.web.extract = async () => ({ results: [] });
  native.providers.model.research = async ({ messages, schemaName }) => {
    if (schemaName === 'acquisition_search_queries')
      return { output_text: JSON.stringify({ queries: [] }) };
    const { pages, sources } = JSON.parse(messages[1].content);
    let response;
    if (sources) {
      response = { result: 'relevant', sources: sources.map(({ i }) => i), reason: '核实官网主营' };
    } else {
      const source_url = pages.find((page) => sites.has(page.source_url)).source_url;
      const data = sites.get(source_url);
      const evidence = (value, quote) => ({ value, quote, source_url });
      response = {
        company_name: evidence(data.name, data.identity),
        actual_country: data.country ? evidence(data.country, data.identity) : null,
        entity_type: evidence('business', data.identity),
        admission_facts: [evidence('complete_supply', data.supply)],
        products: data.products.map((product) => ({
          ...evidence(product, data.supply),
          window_use: 'window_covering',
        })),
      };
    }
    return {
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(response) }] }],
    };
  };
  const app = createApp({
    env,
    nativeImpl: native,
    fetchImpl: async () => {
      throw Error('unexpected external request');
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  try {
    await native.feishu.write('insert', { 客户名称: 'Known', 来源链接: known }, null, 'seed');
    const base = 'http://127.0.0.1:' + app.address().port + '/api/v1/acquisition';
    async function api(path, body, key, expectedStatus) {
      const res = await fetch(
        base + path,
        body
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
              body: JSON.stringify(body),
            }
          : undefined,
      );
      const data = await res.json();
      if (expectedStatus) assert.equal(res.status, expectedStatus, JSON.stringify(data));
      else assert.ok(res.ok, JSON.stringify(data));
      return data;
    }
    const target = (country, product = 'curtains') => ({
      ...input,
      country,
      product,
      query_mode: 'auto',
      target_count: 2,
    });
    const [malaysia, newZealand] = await Promise.all([
      api('/jobs', target('Malaysia'), 'parallel-now-my', 202),
      api('/jobs', target('New Zealand', 'roller blinds'), 'parallel-now-nz', 202),
    ]);
    await api('/jobs', target('Malaysia', 'roller blinds'), 'parallel-now-my-conflict', 409);
    const schedule = (country, key) =>
      api(
        '/schedules',
        {
          name: country,
          input: target(country),
          timing: { repeat: 'once', startDate: '2030-01-01', times: ['09:00'] },
        },
        key,
      );
    const dueSingapore = await schedule('Singapore', 'parallel-due-sg');
    const dueMalaysia = await schedule('Malaysia', 'parallel-due-my');
    t.mock.timers.tick(15000);
    const plans = (await api('/schedules')).schedules;
    const singapore = plans.find((plan) => plan.id === dueSingapore.id);
    assert.equal(singapore.runs, 1);
    assert.equal(plans.find((plan) => plan.id === dueMalaysia.id).runs, 0);
    await api('/jobs', target('Singapore'), 'parallel-now-sg-conflict', 409);

    const runs = [
      ['Malaysia', malaysia.id],
      ['New Zealand', newZealand.id],
      ['Singapore', singapore.lastJobId],
    ];
    const active = (await api('/jobs?summary=1')).jobs;
    assert.deepEqual(
      active.map((job) => [job.input.country, job.id, job.status]).sort(),
      runs.map(([country, id]) => [country, id, 'running']).sort(),
    );
    for (let i = 0; i < 150 && startedCountries.size < runs.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual([...startedCountries].sort(), runs.map(([country]) => country).sort());
    releaseSearch();

    for (const [country, jobId] of runs) {
      let job;
      for (let i = 0; i < 150; i++) {
        job = await api('/jobs/' + jobId);
        if (job.status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const expected = samples.filter((sample) => sample[0] === country);
      assert.equal(job.status, expected.length ? 'completed' : 'partial', job.reason);
      assert.equal(job.inserted, expected.length);
      const socialSearches = job.searchStats.filter((stat) =>
        stat.source_kind?.startsWith('social_'),
      );
      assert.equal(socialSearches.length, expected.length ? 1 : 7);
      if (!expected.length)
        assert.ok(socialSearches.some(({ query }) => query.startsWith('site:x.com')));
      const websiteSearches = job.searchStats.filter(({ source_kind }) => source_kind === 'web');
      if (expected.length) assert.equal(websiteSearches.length, 4);
      else {
        assert.ok(websiteSearches.length >= 11);
        assert.equal(
          new Set(websiteSearches.map(({ query }) => query)).size,
          websiteSearches.length,
        );
      }
      if (!expected.length) {
        assert.equal(job.reason, 'exhausted');
        assert.equal(job.batch.previousBoundary, 'search_limit');
      }
      const regional = job.searchStats.filter((stat) => stat.searchRegion);
      if (expected.length)
        assert.deepEqual(
          regional.map((stat) => stat.searchRegion),
          expected.map((sample) => sample[1]),
        );
      else
        assert.ok(
          regional.some((stat) => stat.searchRegion === 'Central Singapore' && stat.duplicates > 0),
        );
      assert.ok(job.searchStats.every((stat) => stat.country === country));
      assert.deepEqual(
        job.rows.filter((r) => r.inserted_new).map((r) => r.name),
        expected.map((sample) => sample[4]),
      );
      const records = await native.feishu.records();
      assert.deepEqual(
        records
          .filter((r) => r.fields.国家 === country)
          .map((r) => r.fields.来源链接)
          .sort(),
        expected.map((sample) => sample[5]).sort(),
      );
    }
    assert.equal((await native.feishu.records()).length, 5);
  } finally {
    releaseSearch();
    await new Promise((resolve) => app.close(resolve));
  }
});

test('一条获客任务逐国执行并分别报告有结果、零结果、失败与不可用', async () => {
  const countries = ['Mexico', 'Chile', 'Brazil', 'Argentina', 'Peru'];
  const searched = [];
  await withApp(
    {
      env,
      nativeImpl: {
        async discover(target, query) {
          searched.push(query);
          assert.deepEqual(target.market_countries, [query.country]);
          if (query.country === 'Mexico')
            throw Object.assign(new Error('请求失败'), { status: 502 });
          if (query.country === 'Brazil')
            throw Object.assign(new Error('服务不覆盖该国'), { code: 'COUNTRY_UNAVAILABLE' });
          if (query.country === 'Chile')
            return {
              skipped_existing: [{ url: 'https://known.example.org', record_id: 'rec-known' }],
            };
          return { candidates: [] };
        },
        decorateLeads: (data) => data,
        close() {},
      },
    },
    async (base) => {
      const root = base + '/api/v1/acquisition';
      const body = { ...input, country: countries[0], market_countries: countries };
      const post = (route) =>
        fetch(root + route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'batch-multi-country' },
          body: JSON.stringify(body),
        });
      const preview = await post('/search-preview');
      assert.equal(preview.status, 200);
      assert.deepEqual(
        (await preview.json()).queries.slice(0, countries.length).map((query) => query.country),
        countries,
      );
      const response = await post('/jobs');
      assert.equal(response.status, 202);
      let job = await response.json();
      assert.equal(job.target, countries.length);
      for (let i = 0; job.status === 'running' && i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        job = await (await fetch(root + '/jobs/' + job.id)).json();
      }
      assert.equal(job.status, 'partial');
      assert.deepEqual([...new Set(searched.map((entry) => entry.country))], countries);
      const locations = {
        Mexico: ['Mexico', 'México', 'MX'],
        Chile: ['Chile', 'CL'],
        Brazil: ['Brazil', 'Brasil', 'BR'],
        Argentina: ['Argentina', 'AR'],
        Peru: ['Peru', 'PE'],
      };
      for (const search of searched) {
        if (search.directory_id) continue;
        assert.ok(
          locations[search.country].some((location) => search.query.includes(location)),
          JSON.stringify(search),
        );
      }
      assert.deepEqual(
        job.countryResults.map(({ status, count }) => [status, count]),
        [
          ['failed', 0],
          ['completed', 1],
          ['unavailable', 0],
          ['completed', 0],
          ['completed', 0],
        ],
      );
      assert.equal(job.countryResults[0].error, '请求失败');
      assert.equal((await (await post('/jobs')).json()).id, job.id);
    },
  );
});

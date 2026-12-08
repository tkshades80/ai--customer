import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  acquisitionEvidenceYieldCode,
  acquisitionResourceBudgetCode,
  createAcquisitionResourceGate,
} from '../server/acquisition-budget.mjs';
import { AcquisitionStore } from '../server/acquisition-store.mjs';

// 企业官网入库后只保存根域（origin），断言用标准 URL origin 作为独立预期。
const originOf = (url) => new URL(url).origin;
import { acquisitionIdentityVersion } from '../server/acquisition-subject.mjs';
import { acquisitionWorkflowFor } from '../server/acquisition-workflow.mjs';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { withApp } from './helpers/http.mjs';

test('资源预约按任务与请求去重，重启保留未确认额度，已确认用量可释放差额', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'acquisition-budget-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'operations.sqlite');
  const limits = { webCredits: 3, modelCalls: 0 };
  let store = new AcquisitionStore(path, 'scope');
  try {
    let gate = createAcquisitionResourceGate(store, 'job', limits);
    gate.reserve('webCredits', 'pending', 2);
    gate.reserve('webCredits', 'pending', 2);
    assert.deepEqual(gate.usage(), { webCredits: 2 });
    assert.throws(() => gate.reserve('modelCalls', 'unsubmitted'), {
      code: acquisitionResourceBudgetCode,
      lane: 'modelCalls',
    });
    store.close();
    store = new AcquisitionStore(path, 'scope');
    gate = createAcquisitionResourceGate(store, 'job', limits);
    assert.throws(() => gate.reserve('webCredits', 'blocked', 2), {
      code: acquisitionResourceBudgetCode,
      lane: 'webCredits',
    });
    gate.settle('webCredits', 'pending', 1);
    gate.reserve('webCredits', 'second', 2);
    assert.deepEqual(gate.usage(), { webCredits: 3 });
    gate.release('webCredits', 'pending');
    gate.release('webCredits', 'second');
    assert.deepEqual(gate.usage(), { webCredits: 1 });
    assert.deepEqual(createAcquisitionResourceGate(store, 'other-job', limits).usage(), {});
  } finally {
    store.close();
  }
});

const input = {
  country: 'United States',
  product: 'roller shades',
  acquisition_channel: 'web',
  target_count: 2,
  research_budget: 2,
};

test('多国任务从美国起跑时仍使用逐国执行，单国资源额度仅在保持单国时接受', (t) => {
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: acquisitionIdentityVersion,
    acquisitionWorkflowFor,
  });
  t.after(() => jobs.close());
  const multi = { ...input, market_countries: ['United States', 'Australia'] };
  const resource_budget = { modelCalls: 2 };
  assert.throws(() => jobs.create({ ...multi, resource_budget }, 'multi-budget'), { status: 400 });
  const job = jobs.create(multi, 'multi-without-budget');
  assert.deepEqual(
    job.countryResults.map(({ country }) => country),
    multi.market_countries,
  );
  assert.equal(job.workflowVersion, undefined);
  jobs.finish(job, 'stopped');
  const single = jobs.create(
    {
      ...input,
      country: 'Australia',
      resource_budget,
    },
    'single-budget',
  );
  assert.equal(single.workflowVersion, acquisitionWorkflowFor({ country: 'Australia' }));
});

function rejected(item) {
  return {
    outcome: 'rejected',
    collection_attempts: [{ status: 'ok', requested_url: item.source_url }],
    明细: [{ source_url: item.source_url, result: 'rejected' }],
  };
}

test('候选先各走一轮，额度暂停后按原操作编号重启，供应商无重复派发', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'acquisition-budget-jobs-'));
  const open = () =>
    new BatchJobs({
      path: join(directory, 'jobs.sqlite'),
      schedule: false,
      identityVersion: acquisitionIdentityVersion,
      acquisitionWorkflowFor,
      discover: async () => ({
        candidates: [
          { source_url: 'https://first.example.org/' },
          { source_url: 'https://second.example.org/' },
        ],
      }),
      status: async () => ({ settled: false, resumeSafe: true }),
      research: async (_input, item, { resourceBudget, yieldForEvidence }) => {
        const prior = store.begin(item.operation_id, { item }).operation;
        const gate = createAcquisitionResourceGate(
          store,
          resourceBudget.jobId,
          resourceBudget.limits,
        );
        if (!prior.initialEvidence) {
          gate.reserve('modelCalls', item.operation_id + ':initial');
          dispatches.push([item.domain, 'initial', item.operation_id]);
          gate.settle('modelCalls', item.operation_id + ':initial', 1);
          prior.initialEvidence = true;
          store.save(prior);
        }
        if (item.domain === 'first.example.org') {
          if (yieldForEvidence())
            throw Object.assign(new Error(), { code: acquisitionEvidenceYieldCode });
          gate.reserve('modelCalls', item.operation_id + ':supplement');
          dispatches.push([item.domain, 'supplement', item.operation_id]);
          gate.settle('modelCalls', item.operation_id + ':supplement', 1);
        }
        return rejected(item);
      },
    });
  const dispatches = [];
  const operationsPath = join(directory, 'operations.sqlite');
  let store = new AcquisitionStore(operationsPath, 'scope');
  let jobs = open();
  try {
    const { id } = jobs.create({ ...input, resource_budget: { modelCalls: 2 } }, 'budget-fairness');
    await jobs.work(id);
    const paused = jobs.get(id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.reason, 'resource_limit');
    assert.equal(paused.researched, 2);
    assert.equal(paused.current, null);
    assert.equal(paused.budgetDeferred[0].item.operation_id, id + '-1');
    assert.deepEqual(
      paused.rows.map((row) => row.domain),
      ['second.example.org'],
    );
    assert.deepEqual(dispatches, [
      ['first.example.org', 'initial', id + '-1'],
      ['second.example.org', 'initial', id + '-2'],
    ]);
    await jobs.close();
    store.close();
    store = new AcquisitionStore(operationsPath, 'scope');
    jobs = open();
    await assert.rejects(jobs.resume(id), { status: 409 });
    await assert.rejects(jobs.resume(id, { resourceLimits: { modelCalls: 1 } }), { status: 400 });
    await jobs.resume(id, { resourceLimits: { modelCalls: 3 } });
    await jobs.work(id);
    const settled = jobs.get(id);
    assert.equal(settled.reason, 'research_limit');
    assert.equal(settled.researched, 2);
    assert.deepEqual(
      settled.rows.map((row) => row.operation_id),
      [id + '-2', id + '-1'],
    );
    assert.deepEqual(dispatches.at(-1), ['first.example.org', 'supplement', id + '-1']);
    assert.equal(dispatches.length, 3);
    assert.deepEqual(settled.input.resource_budget, { modelCalls: 2 });
    assert.deepEqual(settled.resourceLimits, { modelCalls: 3 });
  } finally {
    await jobs.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('模型额度为零时保留缺额度候选，继续完成已有证据的候选', async () => {
  const store = new AcquisitionStore();
  const researched = [];
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: acquisitionIdentityVersion,
    acquisitionWorkflowFor,
    discover: async () => ({
      candidates: [
        { source_url: 'https://needs-model.example.org/' },
        { source_url: 'https://verified.example.org/' },
      ],
    }),
    research: async (_input, item, { resourceBudget }) => {
      researched.push(item.domain);
      if (item.domain === 'needs-model.example.org')
        createAcquisitionResourceGate(store, resourceBudget.jobId, resourceBudget.limits).reserve(
          'modelCalls',
          item.operation_id,
        );
      return rejected(item);
    },
  });
  try {
    const { id } = jobs.create({ ...input, resource_budget: { modelCalls: 0 } }, 'budget-siblings');
    await jobs.work(id);
    const paused = jobs.get(id);
    assert.equal(paused.reason, 'resource_limit');
    assert.deepEqual(researched, ['needs-model.example.org', 'verified.example.org']);
    assert.deepEqual(
      paused.rows.map(({ domain }) => domain),
      ['verified.example.org'],
    );
    assert.equal(paused.budgetDeferred[0].item.operation_id, id + '-1');
    assert.equal(paused.searches, 1);
    assert.equal(paused.researched, 2);
  } finally {
    await jobs.close();
    store.close();
  }
});

test('搜索资源拒绝保存原搜索编号，增加额度后仅派发一次', async () => {
  const store = new AcquisitionStore();
  const dispatches = [];
  const ids = [];
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: acquisitionIdentityVersion,
    acquisitionWorkflowFor,
    discoveryReady: async () => true,
    discover: async (_input, _search, _seen, { discoveryRequestId, resourceBudget }) => {
      ids.push(discoveryRequestId);
      const gate = createAcquisitionResourceGate(
        store,
        resourceBudget.jobId,
        resourceBudget.limits,
      );
      gate.reserve('webCredits', discoveryRequestId);
      dispatches.push(discoveryRequestId);
      gate.settle('webCredits', discoveryRequestId, 1);
      return { candidates: [{ source_url: 'https://supplier.example.org/' }] };
    },
    research: async (_input, item) => rejected(item),
  });
  try {
    const { id } = jobs.create(
      { ...input, research_budget: 1, resource_budget: { webCredits: 0 } },
      'search-budget',
    );
    await jobs.work(id);
    const paused = jobs.get(id);
    assert.equal(paused.reason, 'resource_limit');
    assert.equal(paused.searchStats[0].status, 'deferred');
    assert.equal(jobs.hasPendingPayment(paused), false);
    assert.equal(dispatches.length, 0);
    await jobs.resume(id, { resourceLimits: { webCredits: 1 } });
    await jobs.work(id);
    const settled = jobs.get(id);
    assert.equal(settled.searches, 1);
    assert.equal(settled.searchStats[0].status, 'completed');
    assert.deepEqual(ids, [dispatches[0], dispatches[0]]);
    assert.equal(settled.researched, 1);
    assert.equal(dispatches.length, 1);
  } finally {
    await jobs.close();
    store.close();
  }
});

test('正常任务接口两次额度暂停均保留编号，增加额度后实际核验与读回', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'acquisition-http-budget-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = {
    TAVILY_API_KEY: 'fixture',
    DEEPSEEK_API_KEY: 'fixture',
    BATCH_DB_PATH: join(directory, 'jobs.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(directory, 'archive.sqlite'),
    CONNECTIONS_PATH: join(directory, 'no-connections.json'),
  };
  const website = 'https://budget-shade-works.example.org/';
  const name = 'Budget Shade Works';
  const location = 'Budget Shade Works is a locally owned business based in the United States.';
  const operating = 'We manufacture made-to-measure roller blinds for commercial windows.';
  const calls = { search: [], model: [], read: [] };
  const forbidden = () => assert.fail('unexpected external call');
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl: forbidden,
    readScraplingPage: forbidden,
    readPage: async (url) => {
      assert.equal(url.href, website);
      calls.read.push(url.href);
      return { html: `<p>${location}</p><p>${operating}</p>` };
    },
    providers: {
      web: {
        provider: 'tavily',
        async search(_body, { requestId }) {
          calls.search.push(requestId);
          return { results: [{ url: website, title: name }], usage: { credits: 1 } };
        },
        extract: forbidden,
      },
      model: {
        provider: 'deepseek',
        async research({ messages }, { requestId }) {
          calls.model.push(requestId);
          const { evidence, sources } = JSON.parse(messages[1].content);
          const supports = (value, quote) => ({
            value,
            evidence_id: evidence.find(({ text }) => text.includes(quote)).evidence_id,
          });
          const result = sources
            ? {
                result: 'relevant',
                reason: '官网自营成品供货',
                sources: sources.map(({ evidence_id }) => evidence_id),
              }
            : {
                company_name: supports(name, location),
                entity_type: supports('business', location),
                actual_country: supports('United States', location),
                products: [
                  { ...supports('roller blinds', operating), window_use: 'window_covering' },
                ],
                admission_facts: [supports('complete_supply', operating)],
              };
          return {
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }],
          };
        },
      },
    },
  });
  await withApp({ env, nativeImpl, fetchImpl: forbidden }, async (origin) => {
    const root = origin + '/api/v1';
    const post = (url, body, key) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        body: JSON.stringify(body),
      });
    const created = await post(
      root + '/acquisition/jobs',
      {
        ...input,
        query_mode: 'auto',
        product_scope: 'all',
        target_count: 1,
        research_budget: 1,
        resource_budget: { webCredits: 0, modelCalls: 0, directReads: 1 },
      },
      'http-budget-round',
    );
    assert.equal(created.status, 202);
    const { id } = await created.json();
    const url = root + '/acquisition/jobs/' + id;
    async function waitForStatus() {
      for (let i = 0; i < 200; i++) {
        const state = await (await fetch(url)).json();
        if (['paused', 'completed', 'partial'].includes(state.status)) return state;
        await delay(10);
      }
      assert.fail('isolated acquisition job did not finish');
    }

    const webPaused = await waitForStatus();
    assert.equal(webPaused.reason, 'resource_limit');
    assert.equal(webPaused.resourceWait.lane, 'webCredits');
    const searchId = webPaused.searchStats[0].discoveryRequestId;
    assert.ok(searchId);
    assert.deepEqual(calls, { search: [], model: [], read: [] });
    assert.equal((await post(url + '/resume', { resource_budget: { webCredits: 1 } })).status, 200);

    const modelPaused = await waitForStatus();
    assert.equal(modelPaused.reason, 'resource_limit');
    assert.equal(modelPaused.resourceWait.lane, 'modelCalls');
    assert.equal(modelPaused.pendingPayment, false);
    assert.deepEqual(calls.search, [modelPaused.searchStats[0].paid_requests[0].id]);
    assert.deepEqual(calls.model, []);
    assert.deepEqual(calls.read, [website]);
    assert.equal(modelPaused.searchStats[0].discoveryRequestId, searchId);
    assert.equal(modelPaused.researched, 1);
    const resume = await post(url + '/resume', { resource_budget: { modelCalls: 2 } });
    assert.equal(resume.status, 200);

    const finished = await waitForStatus();
    assert.equal(finished.status, 'completed', JSON.stringify(finished.rows));
    assert.equal(finished.researched, 1);
    assert.equal(finished.inserted, 1);
    assert.equal(finished.rows[0].operation_id, id + '-1');
    assert.equal(calls.search.length, 1);
    assert.equal(calls.model.length, 2);
    assert.equal(new Set(calls.model).size, 2);
    assert.deepEqual(calls.read, [website]);
    assert.deepEqual(nativeImpl.store.resourceUsage(id), {
      directReads: 1,
      modelCalls: 2,
      webCredits: 1,
    });
    const { leads } = await (await fetch(root + '/leads/real/list')).json();
    assert.deepEqual(
      leads.map((lead) => [lead.name, lead.website]),
      [[name, originOf(website)]],
    );
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { isSocialSearch, unifiedSearchPlan } from '../server/search-plan.mjs';
import { acquisitionMarkets } from '../src/domain/country-catalog.ts';
import { validateTarget } from '../server/search-target.mjs';
import { buildSearchQuery } from '../src/domain/search-query.mjs';

const targetFor = (country) => {
  const target = validateTarget({ country, product_scope: 'all', query_mode: 'auto' });
  return { ...target, search_query: buildSearchQuery(target), target_count: 1 };
};

test('多国、全球和定时轮次分市场派发已生成查询，存量轮次保留原计划', async (t) => {
  const localized = {
    Japan: { language: 'ja', query: '"ロールスクリーン" 卸売 日本' },
    Brazil: { language: 'pt', query: '"persianas" atacadista Brasil' },
    'United States': { language: 'en', query: '"roller shades" distributors USA' },
    Germany: { language: 'de', query: '"Fensterrollos" Großhändler Deutschland' },
  };
  const cases = [
    {
      name: 'multi',
      input: { ...targetFor('Japan'), market_countries: ['Japan', 'Brazil'] },
      expected: ['Japan', 'Brazil'],
    },
    {
      name: 'global',
      input: { ...targetFor('worldwide'), target_count: 2 },
      expected: ['United States', 'Germany'],
    },
    {
      name: 'scheduled',
      input: targetFor('Brazil'),
      options: { scheduleId: 'existing-schedule' },
      expected: ['Brazil'],
    },
    { name: 'existing', input: targetFor('Japan'), expected: ['Japan'], legacy: true },
  ];
  for (const { name, input, options, expected, legacy } of cases) {
    await t.test(name, async () => {
      const generations = [];
      const dispatched = [];
      const leads = new Map();
      const jobs = new BatchJobs({
        schedule: false,
        identityVersion: 'registered-operator-v1',
        generateSearchQueries: async (target, { operationId }) => {
          generations.push(target.country);
          const query = localized[target.country];
          assert.ok(query, target.country);
          return {
            operationId,
            queries: [{ ...query, product: 'window coverings', country: target.country }],
          };
        },
        discover: async (_target, search) => {
          dispatched.push(search);
          return {
            candidates: [{ source_url: 'https://site-' + dispatched.length + '.example.com/' }],
          };
        },
        research: async (_target, item) => {
          const id = item.domain;
          leads.set(id, { id, name: id, website: item.source_url });
          return {
            新增: 1,
            明细: [
              {
                source_url: item.source_url,
                result: 'inserted',
                record_id: id,
                capture: {
                  operation_id: item.operation_id,
                  record_id: id,
                  mode: 'automatic',
                  job_id: item.job_id,
                  confirmed_at: new Date().toISOString(),
                },
              },
            ],
          };
        },
        readLead: async (id) => leads.get(id),
      });
      try {
        const job = jobs.create(input, 'query-entry-' + name, options);
        if (legacy) {
          delete job.queryGeneration;
          jobs.save(job);
        }
        await jobs.work(job.id);
        const actual = jobs.get(job.id);
        assert.equal(actual.inserted, expected.length);
        assert.deepEqual(
          dispatched.map(({ country }) => country),
          expected,
        );
        assert.deepEqual(generations, legacy ? [] : expected);
        assert.deepEqual(
          actual.searchStats.map(({ query, language }) => ({ query, language })),
          legacy
            ? job.queryPlan.slice(0, 1).map(({ query, language }) => ({ query, language }))
            : expected.map((country) => localized[country]),
        );
      } finally {
        await jobs.close();
      }
    });
  }
});

test('全球轮次恢复时按每个市场核对已保存的模型请求', async (t) => {
  const calls = [];
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: async (target, { operationId }) => {
      calls.push({ target, operationId });
      return { operationId, queries: [] };
    },
  });
  t.after(() => jobs.close());
  const job = jobs.create(targetFor('worldwide'), 'query-entry-resume');
  const initialOp = job.id + ':search-query-initial:JP';
  const rewriteOp = job.id + ':search-query-rewrite:BR:1';
  job.status = 'paused';
  job.queryGeneration = {
    Japan: { initial: { operationId: initialOp, pending: true } },
    Brazil: {
      initial: { queries: [] },
      rewrites: [{ round: 1, result: { operationId: rewriteOp, pending: true } }],
    },
  };
  jobs.save(job);
  await jobs.reconcile(jobs.get(job.id));
  assert.deepEqual(
    calls.map(({ target, operationId }) => [target.country, target.market_countries, operationId]),
    [
      ['Japan', ['Japan'], initialOp],
      ['Brazil', ['Brazil'], rewriteOp],
    ],
  );
  assert.equal(jobs.hasPendingPayment(jobs.get(job.id)), false);
  assert.equal(jobs.get(job.id).status, 'paused');
});

test('全球任务为每个现有市场保留首次评估与试跑机会', () => {
  for (const product of [undefined, 'outdoor zip screens']) {
    const input = product
      ? validateTarget({
          country: 'worldwide',
          product,
          product_scope: 'specific',
          query_mode: 'auto',
        })
      : targetFor('worldwide');
    const adaptive = unifiedSearchPlan(input, undefined, { adaptive: true });
    assert.ok(adaptive.length <= 600 + acquisitionMarkets.length * 11);
    assert.ok(adaptive.some(isSocialSearch));
    assert.deepEqual(
      [
        ...new Set(adaptive.slice(0, acquisitionMarkets.length).map(({ country }) => country)),
      ].sort(),
      acquisitionMarkets.map(({ value }) => value).sort(),
    );
    for (const { value: country } of acquisitionMarkets) {
      const queries = adaptive.filter(
        (entry) => entry.country === country && !isSocialSearch(entry),
      );
      assert.ok(queries.length >= 11, country);
      if (product)
        assert.ok(
          queries.every(({ query }) => query.includes(product)),
          country,
        );
    }
  }
  const norway = validateTarget({
    country: 'Norway',
    product: 'outdoor zip screens',
    product_scope: 'specific',
    customer_types: ['wholesaler'],
    query_mode: 'auto',
  });
  const plan = unifiedSearchPlan(norway, undefined, { adaptive: true });
  assert.ok(plan.filter((entry) => !isSocialSearch(entry)).length >= 11);
});

test('全球任务停止时尚未派发的市场在下轮仍可执行', async (t) => {
  let active;
  let stopAtGeneration = true;
  const markets = [];
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: async (input) => {
      markets.push(input.country);
      if (stopAtGeneration) jobs.stop(active);
      return { queries: [] };
    },
    discover: async () => {
      jobs.stop(active);
      return { candidates: [] };
    },
  });
  t.after(() => jobs.close());
  active = jobs.create(targetFor('worldwide'), 'stop-market-before-dispatch').id;
  await jobs.work(active);
  assert.equal(jobs.get(active).searches, 0);
  stopAtGeneration = false;
  active = jobs.create(targetFor('worldwide'), 'next-market-after-stop').id;
  await jobs.work(active);
  assert.deepEqual(markets, ['United States', 'United States']);
  assert.equal(jobs.get(active).searchStats[0].country, 'United States');
});

test('新全球轮次承接升级前同范围的候选及下一条搜索', async (t) => {
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: async () => ({ queries: [] }),
  });
  t.after(() => jobs.close());
  const input = targetFor('worldwide');
  const legacy = jobs.create(input, 'old-global-cursor');
  delete legacy.queryGeneration;
  legacy.queryPlan = unifiedSearchPlan(input);
  legacy.cursor = 2;
  legacy.queue = [{ domain: 'carry.example', source_url: 'https://carry.example/' }];
  legacy.status = 'stopping';
  jobs.save(legacy);
  await jobs.work(legacy.id);
  const next = jobs.create(input, 'new-global-cursor');
  assert.equal(next.carriedCandidates, 1);
  assert.equal(next.queue[0].domain, 'carry.example');
  assert.deepEqual(next.queryPlan[next.cursor], legacy.queryPlan[legacy.cursor]);
});

test('全球实际派发先覆盖全部可选市场', async (t) => {
  const visited = [];
  let id;
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: async () => ({ queries: [] }),
    discover: async (_input, { country }) => {
      visited.push(country);
      if (visited.length === acquisitionMarkets.length) jobs.stop(id);
      return { candidates: [] };
    },
  });
  t.after(() => jobs.close());
  id = jobs.create(targetFor('worldwide'), 'first-pass-every-market').id;
  await jobs.work(id);
  assert.equal(visited.length, 246);
  assert.deepEqual([...visited].sort(), acquisitionMarkets.map(({ value }) => value).sort());
});

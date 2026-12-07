import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BatchJobs } from '../server/batch-jobs.mjs';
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

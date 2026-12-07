import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { validateTarget } from '../server/search-target.mjs';
import {
  assessSearchIteration,
  websiteSearchesForMarket,
} from '../server/search-query-iteration.mjs';

const target = {
  ...validateTarget({ country: 'Japan', product_scope: 'all', query_mode: 'auto' }),
  target_count: 1,
};

test('官网满 16 次才过评估门槛，后续每一段派发最多三分之一试跑', async (t) => {
  const dispatched = [];
  const generations = [];
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: async (input, options) => {
      assert.equal(input.country, 'Japan');
      const siteCalls = dispatched.filter(
        ({ source_kind }) => !source_kind || source_kind === 'web',
      );
      generations.push({ seen: siteCalls.length, options });
      if (!options.feedback) return { queries: [] };
      return {
        operationId: options.operationId,
        queries: Array.from({ length: 5 }, (_, index) => ({
          country: 'Japan',
          language: 'ja',
          product: 'window coverings',
          query: 'Japan local experiment ' + index,
        })),
      };
    },
    discover: async (_input, search) => {
      dispatched.push(search);
      const siteCalls = dispatched.filter(
        ({ source_kind }) => !source_kind || source_kind === 'web',
      );
      if (siteCalls.length === 25) jobs.stop(jobId);
      return {
        candidates: [],
        filtered_sources: [{ url: 'https://directory.example/', reason: '第三方平台或目录' }],
        usage: { credits: 1 },
      };
    },
  });
  t.after(() => jobs.close());
  const jobId = jobs.create(target, 'rewrite-normal-run').id;
  await jobs.work(jobId);
  assert.equal(
    dispatched.some(({ source_kind }) => source_kind === 'social_post'),
    true,
  );
  assert.equal(generations.length, 2);
  assert.equal(generations[0].seen, 0);
  assert.equal(generations[1].seen, 16);
  assert.equal(generations[1].options.limit, 5);
  assert.equal(generations[1].options.feedback.reason, 'market_fit');
  const job = jobs.get(jobId);
  const detail = jobs.view(job);
  const searches = websiteSearchesForMarket(detail, 'Japan');
  assert.equal(searches.length, 25);
  assert.equal(dispatched.filter(({ iteration }) => iteration).length, 3);
  let trials = 0;
  for (const [index, metric] of searches.slice(16).entries()) {
    if (metric.iteration) {
      trials++;
      assert.deepEqual(metric.iteration, { round: 1, reason: 'market_fit' });
      assert.equal(metric.outcome.usage.searchCredits, 1);
    }
    assert(trials <= Math.floor((index + 1) / 3));
  }
});

test('采集失败和未判定候选不会触发改词，重复发现可以触发', () => {
  const records = (count, extra = {}) =>
    Array.from({ length: count }, (_, i) => ({
      id: 'site-search-' + i,
      country: 'Japan',
      query: 'Search ' + i,
      status: 'completed',
      source_kind: 'web',
      discovered: 1,
      filtered: 0,
      duplicates: 0,
      inserted: 0,
      queued: 1,
      researched: 1,
      ...extra,
    }));
  const denied = records(16);
  const rows = denied.map(({ id }) => ({
    search_id: id,
    operation_id: 'op-' + id,
    result: 'failed',
    collection_attempts: [{ status: 'failed', http_status: 403 }],
  }));
  assert.deepEqual(assessSearchIteration({ rows }, target, denied), { through: 16 });
  assert.equal(assessSearchIteration({ rows: rows.slice(0, 15) }, target, denied), null);
  assert.equal(assessSearchIteration({ rows }, target, denied.slice(0, 15)), null);
  const repeated = records(16, { duplicates: 1, queued: 0, researched: 0 });
  assert.equal(assessSearchIteration({ rows: [] }, target, repeated).reason, 'duplicates');
});

test('试跑只提升同产品、同供应商和相近预算下的有效查询', () => {
  const searches = Array.from({ length: 16 }, (_, index) => ({
    id: 'comparison-' + index,
    country: 'Japan',
    query: 'candidate ' + index,
    language: 'ja',
    product: 'window coverings',
    status: 'completed',
    source_kind: 'web',
    discovered: index < 2 ? 1 : 0,
    filtered: 0,
    duplicates: 0,
    inserted: index < 2 ? 1 : 0,
    queued: index < 2 ? 1 : 0,
    researched: index < 2 ? 1 : 0,
    usage: { credits: 1 },
    paid_requests: [{ status: 'completed', kind: 'web_search', provider: 'fixture' }],
    ...(index < 2 ? { iteration: { round: 1, reason: 'market_fit' } } : {}),
  }));
  const rows = searches.slice(0, 2).map(({ id }) => ({
    search_id: id,
    operation_id: 'op-' + id,
    result: 'inserted',
    collection_attempts: [{ status: 'ok' }],
  }));
  const assessment = assessSearchIteration({ rows }, target, searches);
  assert.equal(assessment.reason, 'productive');
  assert.equal(assessment.feedback.preferred.length, 2);
  const costly = searches.map((search) =>
    search.iteration ? { ...search, usage: { credits: 2 } } : search,
  );
  assert.equal(assessSearchIteration({ rows }, target, costly).reason, undefined);
  const differentProvider = searches.map((search) =>
    search.iteration
      ? { ...search, paid_requests: [{ ...search.paid_requests[0], provider: 'other' }] }
      : search,
  );
  assert.equal(assessSearchIteration({ rows }, target, differentProvider).reason, undefined);
});

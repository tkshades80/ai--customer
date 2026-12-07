import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { validateTarget } from '../server/search-target.mjs';
import { buildSearchQuery } from '../src/domain/search-query.mjs';
import {
  marketSearchLanguages,
  validatedSearchQueries,
  websitePrimaryLanguage,
} from '../server/search-query-generation.mjs';

const targetFor = (country) => {
  const target = validateTarget({ country, product_scope: 'all', query_mode: 'auto' });
  return { ...target, search_query: buildSearchQuery(target), target_count: 1 };
};
const proposals = {
  Japan: { language: 'ja', product: 'window coverings', term: 'ロールスクリーン', role: '卸売' },
  Brazil: { language: 'pt', product: 'window coverings', term: 'persianas', role: 'atacadista' },
};
const modelAnswer = (item) => ({
  choices: [
    { finish_reason: 'stop', message: { content: JSON.stringify({ queries: [item, item] }) } },
  ],
  usage: { prompt_tokens: 31, completion_tokens: 19 },
});

test('从单国任务派发日语、葡语搜索，模型不可用时自动沿用原计划', async (t) => {
  let modelCalls = 0;
  const native = new NativeAcquisition({
    env: {},
    providers: {
      model: {
        provider: 'fixture',
        research: async ({ messages }) => {
          modelCalls++;
          const { country, languages } = JSON.parse(messages[1].content);
          assert.equal(languages[0], { Japan: 'ja', Brazil: 'pt', 'United States': 'en' }[country]);
          if (!proposals[country]) return modelAnswer({ language: 'xx', product: 'umbrellas' });
          return modelAnswer(proposals[country]);
        },
      },
    },
  });
  t.after(() => native.close());
  const dispatched = [];
  let activeId;
  const jobs = new BatchJobs({
    schedule: false,
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: (...args) => native.generateSearchQueries(...args),
    discover: async (_target, search) => {
      dispatched.push(search);
      jobs.stop(activeId);
      return { candidates: [] };
    },
  });
  t.after(() => jobs.close());
  for (const [country, language, expected] of [
    ['Japan', 'ja', '"ロールスクリーン" 卸売 日本'],
    ['Brazil', 'pt', '"persianas" atacadista Brasil'],
    ['United States', 'en', null],
  ]) {
    const id = jobs.create(targetFor(country), 'localized-' + country.replaceAll(' ', '-')).id;
    activeId = id;
    const before = jobs.get(id).queryPlan;
    dispatched.length = 0;
    await jobs.work(id);
    const after = jobs.get(id);
    const metric = after.searchStats[0];
    assert.equal(metric.country, country);
    assert.equal(metric.language, language);
    assert.equal(metric.query, expected || before[0].query);
    assert.equal(dispatched[0].query, metric.query);
    assert.deepEqual(after.queryPlan, before);
    const generated = after.queryGeneration[country].initial;
    assert.equal(generated.queries.length, expected ? 1 : 0);
    assert.equal(generated.requests[0].kind, 'model_search_queries');
    assert.equal(generated.usage.input_tokens, 31);
  }
  assert.equal(modelCalls, 3);
});

test('不可重放应答按原请求核对，低额度保留给企业核实', async (t) => {
  const calls = [];
  const reconciliations = [];
  let upstreamConfirmed = false;
  const model = {
    provider: 'fixture',
    cacheIdentity: { model: 'initial' },
    research: async (_request, { requestId }) => {
      calls.push(requestId);
      throw Error('response lost');
    },
    reconcile: async ({ id }) => {
      reconciliations.push(id);
      return upstreamConfirmed
        ? { status: 'completed', response: modelAnswer(proposals.Japan) }
        : null;
    },
  };
  const native = new NativeAcquisition({ env: {}, providers: { model } });
  t.after(() => native.close());
  const target = targetFor('Japan');
  const budget = { jobId: 'job', limits: { modelCalls: 3 } };
  const history = { country: 'Japan', language: 'ja', query: '日本 スクリーン 卸売' };
  const operation = {
    operationId: 'job-search-query-1',
    jobId: 'job',
    resourceBudget: budget,
    historicalQueries: [history],
  };
  const pending = await native.generateSearchQueries(target, operation);
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.queries, [history]);
  assert.deepEqual(reconciliations, calls);
  assert.deepEqual(native.store.resourceUsage('job'), { modelCalls: 1 });
  upstreamConfirmed = true;
  model.cacheIdentity = { model: 'changed before recovery' };
  const resumed = await native.generateSearchQueries(target, {
    ...operation,
    historicalQueries: [{ ...history, query: '保存済みの候補を置換しない' }],
  });
  assert.deepEqual(resumed.queries[0], history);
  assert.equal(resumed.queries[1].language, 'ja');
  assert.deepEqual(reconciliations, [calls[0], calls[0]]);
  assert.deepEqual(
    await native.generateSearchQueries(target, operation),
    JSON.parse(JSON.stringify(resumed)),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(native.store.resourceUsage('job'), { modelCalls: 1 });
  const fallback = await native.generateSearchQueries(target, {
    ...operation,
    operationId: 'job-search-query-2',
    historicalQueries: [],
  });
  assert.deepEqual(fallback.queries, []);
  assert.equal(calls.length, 1);
});

test('官网语言优先，缺失或无效语言安全回退，具体型号保留原名', () => {
  assert.equal(websitePrimaryLanguage('<html Lang="pt-BR">'), 'pt');
  assert.equal(websitePrimaryLanguage('<html lang="en-US-US">'), undefined);
  assert.deepEqual(marketSearchLanguages('Japan'), ['ja', 'en']);
  assert.deepEqual(marketSearchLanguages('Brazil'), ['pt', 'en']);
  assert.deepEqual(marketSearchLanguages('Antarctica'), ['en']);
  assert.deepEqual(marketSearchLanguages('Japan', ['ja', 'ja', 'en', 'ja', 'en']), ['ja', 'en']);
  assert.deepEqual(marketSearchLanguages('Japan', ['pt', 'pt', 'pt', 'en', 'en']), [
    'pt',
    'en',
    'ja',
  ]);
  const specific = validateTarget({
    country: 'Japan',
    product: 'ShadeCo X50',
    product_scope: 'specific',
  });
  const rows = [
    { ...proposals.Japan, product: 'ShadeCo X50' },
    { ...proposals.Japan, product: 'promotional umbrella' },
    { ...proposals.Japan, product: 'ShadeCo X50', term: 'site:example.com' },
  ];
  assert.deepEqual(
    validatedSearchQueries(specific, { queries: rows }, { languages: ['ja'], limit: 6 }),
    [
      {
        country: 'Japan',
        language: 'ja',
        product: 'ShadeCo X50',
        query: '"ロールスクリーン" "ShadeCo X50" 卸売 日本',
      },
    ],
  );
});

test('正常入口优先派发同市场近 50 天有效词，并隔离旧词、无归属词和其他客户库', async (t) => {
  const day = 86400000;
  const now = Date.parse('2030-05-20T00:00:00.000Z');
  const date = (days) => new Date(now - days * day).toISOString();
  const native = new NativeAcquisition({ env: {}, providers: {} });
  t.after(() => native.close());
  const dispatched = [];
  let active;
  const jobs = new BatchJobs({
    schedule: false,
    now: () => now,
    scope: 'query-history-project',
    identityVersion: 'registered-operator-v1',
    generateSearchQueries: (input, options) => {
      dispatched.push({ country: input.country, options });
      return native.generateSearchQueries(input, options);
    },
    discover: async (_input, search) => {
      dispatched.at(-1).search = search;
      jobs.stop(active);
      return { candidates: [] };
    },
  });
  t.after(() => jobs.close());
  const seed = jobs.db.prepare('INSERT INTO jobs (id, idem, hash, data) VALUES (?, ?, ?, ?)');
  let sequence = 0;
  const prior = (input, metrics, extra = {}) => {
    const id = 'prior-' + ++sequence;
    seed.run(
      id,
      id,
      id,
      JSON.stringify({
        id,
        scope: 'query-history-project',
        input,
        countPolicy: 'broad-business-v1',
        status: 'completed',
        createdAt: date(100),
        updatedAt: date(1),
        searchStats: metrics.map((metric, index) => ({
          id: id + ':' + index,
          status: 'completed',
          queued: Math.max(1, metric.inserted ?? 1),
          researched: Math.max(1, metric.inserted ?? 1),
          discovered: Math.max(1, metric.inserted ?? 1),
          duplicates: 0,
          inserted: 1,
          ...metric,
        })),
        ...extra,
      }),
    );
  };
  const japan = targetFor('Japan');
  const brazil = targetFor('Brazil');
  const goodJapan = '日本 日射遮蔽部材 卸売';
  const goodBrazil = 'cortinas tecido fornecedor Brasil';
  const stale = '日本 ブラインド 施工';
  prior(japan, [
    {
      query: 'outside window',
      country: 'Japan',
      language: 'ja',
      lastProcessedAt: date(51),
      inserted: 8,
    },
    { query: 'unattributed', country: 'Japan', lastProcessedAt: date(1), inserted: 90 },
    {
      query: 'not covered',
      country: 'Japan',
      language: 'pt',
      lastProcessedAt: date(2),
      inserted: 90,
    },
    { query: stale, country: 'Japan', language: 'ja', lastProcessedAt: date(10), inserted: 7 },
    {
      query: stale,
      country: 'Japan',
      language: 'ja',
      lastProcessedAt: date(2),
      duplicates: 1,
      inserted: 0,
    },
    {
      query: stale,
      country: 'Japan',
      language: 'ja',
      lastProcessedAt: date(1),
      duplicates: 1,
      inserted: 0,
    },
    {
      query: goodJapan,
      country: 'Japan',
      language: 'ja',
      completedAt: date(55),
      lastProcessedAt: date(50),
    },
  ]);
  prior(targetFor('worldwide'), [
    { query: goodBrazil, country: 'Brazil', language: 'pt', completedAt: date(4) },
  ]);
  prior(
    japan,
    [
      {
        query: 'outside customer library',
        country: 'Japan',
        language: 'ja',
        lastProcessedAt: date(1),
        inserted: 20,
      },
    ],
    {
      scope: 'another-library',
    },
  );
  prior({ ...japan, customer_types: ['manufacturer'] }, [
    {
      query: 'other customer type',
      country: 'Japan',
      language: 'ja',
      lastProcessedAt: date(3),
      inserted: 30,
    },
  ]);
  prior(
    japan,
    [
      {
        query: 'legacy no confirmed attribution',
        country: 'Japan',
        language: 'ja',
        lastProcessedAt: date(1),
        inserted: 40,
      },
    ],
    {
      countPolicy: 'legacy',
    },
  );

  for (const [target, expected] of [
    [japan, goodJapan],
    [brazil, goodBrazil],
  ]) {
    active = jobs.create(target, 'history-' + target.country).id;
    await jobs.work(active);
    const first = dispatched.at(-1);
    assert.equal(first.search.query, expected);
    const saved = jobs.get(active).searchStats[0];
    assert.equal(saved.query, expected);
    assert.equal(saved.country, target.country);
    if (target === japan) {
      assert.deepEqual(
        first.options.historicalQueries.map(({ query }) => query),
        ['not covered', goodJapan],
      );
      assert.ok(first.options.history.some(({ query }) => query === 'unattributed'));
      assert.ok(first.options.history.some(({ query }) => query === goodBrazil));
      assert.ok(!first.options.history.some(({ query }) => query === 'outside customer library'));
    }
  }
});

test('生成的经营角色与地区必须来自当前任务和市场允许范围', () => {
  const target = validateTarget({
    country: 'Japan',
    product_scope: 'all',
    customer_types: ['wholesaler'],
  });
  const main = { ...proposals.Japan, role_type: 'wholesaler', region: 'Aomori' };
  const queries = validatedSearchQueries(
    target,
    {
      queries: [
        main,
        { ...main, role_type: 'retailer', region: null },
        { ...main, region: 'California' },
      ],
    },
    { languages: ['ja'], regions: ['Aomori'], limit: 5 },
  );
  assert.equal(queries.length, 1);
  assert.match(queries[0].query, /日本 Aomori$/u);
  assert.equal(queries[0].searchRegion, 'Aomori');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BatchJobs, reviewReplayLane, validateCount } from '../server/batch-jobs.mjs';
import { acquisitionOutreachSources } from '../server/acquisition-outreach.mjs';
import { domainKey } from '../server/website-identity.mjs';
import { searchPlan } from '../server/search-plan.mjs';
const input = {
  country: 'United States',
  region: '',
  product: 'outdoor zip screens, pergolas',
  search_query: 'outdoor zip screens United States',
  acquisition_channel: 'tavily_web',
  target_count: 20,
};
const readyHandoff = (source_url) => ({
  policy: 'sales-handoff-v1',
  ready: true,
  reasons: [],
  identity_verified: true,
  opportunity_qualified: true,
  contact_verified: true,
  contacts: [
    {
      kind: 'email',
      value: 'sales@' + domainKey(source_url),
      source_url,
      quote: 'Public business contact',
    },
  ],
});
function harness(extra = {}) {
  const leads = [];
  let num = 0;
  const manager = new BatchJobs({
    schedule: false,
    discover: async () => ({
      candidates: Array.from({ length: 20 }, () => ({
        source_url: `https://company${++num}.com/`,
      })),
    }),
    research: async (_input, item) => {
      const id = 'rec' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        execution_id: '1',
        handoff: readyHandoff(item.source_url),
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
    status: async () => ({ settled: false }),
    readLeads: async () => leads,
    ...extra,
  });
  return { manager, leads };
}

test('旧全球任务继续前核对原搜索，并改用筛选栏市场查询', async () => {
  const retired = { country: '', query: '"zip screens" supplier' };
  const seen = [];
  const reconciled = [];
  const leads = [];
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    discoveryReady: async (id) => {
      reconciled.push(id);
      return true;
    },
    discover: async (_target, search) => {
      seen.push(search.country);
      return { candidates: [{ source_url: 'https://candidate.example.org/' }] };
    },
    readLeads: async () => leads,
    research: async (_target, item) => {
      leads.push({ id: 'new-lead', name: 'Verified lead', website: item.source_url });
      return {
        新增: 1,
        明细: [
          {
            result: 'inserted',
            source_url: item.source_url,
            record_id: 'new-lead',
            capture: {
              operation_id: item.operation_id,
              record_id: 'new-lead',
              mode: 'automatic',
              job_id: item.job_id,
              confirmed_at: new Date().toISOString(),
            },
          },
        ],
      };
    },
  });
  try {
    const job = manager.create(
      { ...input, country: 'worldwide', target_count: 1 },
      'retired-search',
    );
    manager.save({
      ...job,
      status: 'paused',
      pendingSearch: retired,
      queryPlan: [retired],
      searches: 1,
      searchStats: [{ ...retired, status: 'uncertain', discoveryRequestId: 'old-paid-search' }],
    });
    await manager.resume(job.id);
    await manager.work(job.id);
    const record = manager.get(job.id);
    assert.deepEqual(reconciled, ['old-paid-search']);
    assert.deepEqual(seen, ['United States']);
    assert.equal(record.status, 'completed');
    assert.equal(record.inserted, 1);
    assert.equal(record.searchStats[0].discoveryRequestId, 'old-paid-search');
  } finally {
    await manager.close();
  }
});

test('同一计划重启后先研究剩余候选，消费完才从下一条查询接续', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'batch-continuation-'));
  const path = join(dir, 'jobs.sqlite');
  const queries = [];
  const sites = [];
  const open = () =>
    harness({
      path,
      discover: async (_input, search) => {
        queries.push(search.query);
        return {
          candidates: Array.from({ length: 20 }, (_, n) => ({
            source_url: `https://candidate-${queries.length}-${n}.example.org`,
          })),
        };
      },
    }).manager;
  let manager = open();
  const run = async (key, target, options = { scheduleId: 'weekly' }) => {
    const job = manager.create({ ...input, target_count: target }, key, options);
    await manager.work(job.id);
    const result = manager.get(job.id);
    sites.push(...result.rows.map((r) => r.domain));
    return result;
  };
  try {
    const first = await run('carry-first', 1);
    assert.equal(first.inserted, 1);
    manager.close();
    manager = open();
    const second = await run('carry-second', 19);
    assert.equal(second.searches, 0);
    assert.equal(second.inserted, 19);
    assert.equal(new Set(sites).size, 20);
    assert.equal(
      manager.create({ ...input, target_count: 19 }, 'carry-second', { scheduleId: 'weekly' }).id,
      second.id,
    );
    assert.equal((await run('carry-third', 1)).inserted, 1);
    assert.deepEqual(
      queries,
      searchPlan(input)
        .slice(0, 2)
        .map((entry) => entry.query),
    );
    const other = await run('other-plan', 1, { scheduleId: 'independent' });
    assert.equal(other.searches, 1);
    assert.equal(queries.at(-1), first.queryPlan[0].query);
  } finally {
    manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('升级后的首轮接续原定时计划搜索游标，不向不同产品或客户库承接', async () => {
  const { manager } = harness();
  const schedule = { scheduleId: 'original-plan' };
  try {
    const first = manager.create({ ...input, target_count: 1 }, 'upgrade-first', schedule);
    await manager.work(first.id);
    // Previous releases only kept the completed job and discarded its backlog.
    manager.db.exec('DELETE FROM discovery_progress');
    const next = manager.create(input, 'upgrade-second', schedule);
    assert.equal(next.cursor, 1);
    assert.equal(next.carriedCandidates, 0);
    manager.finish(next, 'stopped');
    const changed = manager.create(
      { ...input, product: 'roller shades' },
      'changed-products',
      schedule,
    );
    assert.equal(changed.cursor, 0);
    assert.equal(changed.carriedCandidates, 0);
    manager.finish(changed, 'stopped');
    manager.scope = 'another-library';
    const other = manager.create(input, 'another-library', schedule);
    assert.equal(other.cursor, 0);
    assert.equal(other.carriedCandidates, 0);
  } finally {
    manager.close();
  }
});

test('全局淘汰和证据不足的候选不占新增名额，队列继续补找', async () => {
  let count = 0;
  const { manager } = harness({
    research: async () => ({
      新增: 0,
      更新: 0,
      reason: '客户未通过准入',
      research: {
        ok: false,
        eligibility: { status: count++ % 2 ? 'insufficient_evidence' : 'rejected' },
      },
    }),
  });
  try {
    const job = manager.create({ ...input, target_count: 1 }, 'policy-batch-01');
    await manager.work(job.id);
    const result = manager.get(job.id);
    assert.equal(result.inserted, 0);
    assert.equal(result.rejected, 12);
    assert.equal(result.pending, 0);
    assert.equal(result.reason, 'research_limit');
    assert.ok(result.rows.every((row) => row.result === 'rejected'));
    assert.ok(result.rows.every((row) => !('source_url' in row) && !('domain' in row)));
  } finally {
    manager.close();
  }
});

test('明确排除只保留统计明细，终态清除待处理候选', async () => {
  const usage = { model_calls: 1, cache_hits: 0, input_chars: 100 };
  const { manager } = harness({
    discover: async () => ({
      candidates: [
        { source_url: 'https://rejected.example/', source_title: 'Rejected' },
        { source_url: 'https://queued.example/', source_title: 'Queued' },
      ],
      skipped_existing: [{ url: 'https://known.example/' }],
    }),
    research: async () => ({
      outcome: 'rejected',
      reason: '产品不匹配',
      research: { ok: false, product_match: 'not_matched', reason: '产品不匹配' },
      research_usage: usage,
    }),
  });
  try {
    const created = manager.create(
      { ...input, target_count: 1, research_budget: 1 },
      'rejected-redaction',
    );
    await manager.work(created.id);
    const job = manager.get(created.id);
    assert.equal(job.reason, 'research_limit');
    assert.equal(job.rejected, 1);
    assert.equal(job.searchStats[0].rejected, 1);
    assert.deepEqual(job.rows, [
      {
        search_id: job.searchStats[0].id,
        operation_id: `${job.id}-1`,
        result: 'rejected',
        reason: '产品不匹配',
        business_mismatch: true,
        research_usage: usage,
      },
    ]);
    assert.deepEqual(job.researchUsage, usage);
    assert.deepEqual(job.queue, []);
    assert.deepEqual(job.seen, []);
    assert.deepEqual(job.skippedDomains, []);
    assert.deepEqual(job.searchSignatures, []);
    assert.equal(job.pendingSearch, null);
    assert.equal(job.current, null);
    assert.equal(manager.view(job).queued, 0);
  } finally {
    manager.close();
  }
});

test('旧市场任务禁止重新规划或恢复，已有记录不删除', async () => {
  const { manager } = harness();
  try {
    assert.throws(() => searchPlan({ ...input, country: 'Southeast Asia' }), /支持的国家/);
    assert.throws(
      () => manager.create({ ...input, country: 'Southeast Asia' }, 'retired-batch-01'),
      /支持的国家/,
    );
    const job = manager.create(input, 'retired-batch-02');
    job.status = 'paused';
    job.input.country = 'Southeast Asia';
    manager.save(job);
    await assert.rejects(manager.resume(job.id), /支持的国家/);
    assert.equal(manager.get(job.id).status, 'paused');
    assert.equal(manager.get(job.id).researched, 0);
    assert.equal(manager.get(job.id).searches, 0);
    assert.equal(manager.stop(job.id).reason, 'stopped');
  } finally {
    manager.close();
  }
});
test('数量接受大于零的安全整数，域名规范化并保留地域', () => {
  for (const n of [1, 20, 200, 201]) assert.equal(validateCount(n), n);
  for (const n of [0, Number.MAX_SAFE_INTEGER + 1, 1.5, '20', null, NaN])
    assert.throws(() => validateCount(n), /整数/);
  assert.equal(domainKey('https://WWW.Example.com/contact?x=1'), 'example.com');
  assert.equal(domainKey('http://127.0.0.1/'), '');
  const plan = searchPlan(input);
  assert.ok(plan.every((p) => p.query.includes('United States')));
});
for (const target of [1, 20, 200])
  test(`模拟新增${target}家，达到目标立即停止且无超额`, async () => {
    const { manager, leads } = harness();
    try {
      const j = manager.create(
        { ...input, product: 'outdoor zip screens', target_count: target },
        'count-target-' + target,
      );
      await manager.work(j.id);
      const done = manager.get(j.id);
      assert.equal(done.status, 'completed');
      assert.equal(done.inserted, target);
      assert.equal(done.researched, target);
      assert.equal(leads.length, target);
    } finally {
      manager.close();
    }
  });
test('重复提交不新增任务，不同参数冲突，同国任务禁止并行', () => {
  const { manager } = harness();
  try {
    const j = manager.create(input, 'idem-request-one');
    assert.equal(manager.create(input, 'idem-request-one').id, j.id);
    assert.throws(
      () => manager.create({ ...input, target_count: 5 }, 'idem-request-one'),
      /不同参数/,
    );
    assert.throws(() => manager.create(input, 'idem-request-two'), /未结束/);
  } finally {
    manager.close();
  }
});
test('同域不同网页只研究一次，重复与不匹配不占名额，自动补找', async () => {
  let search = 0;
  let calls = 0;
  const records = [];
  const { manager } = harness({
    discover: async () => ({
      candidates:
        search++ === 0
          ? [{ source_url: 'https://same.com/a' }, { source_url: 'https://www.same.com/b' }]
          : [{ source_url: 'https://new.com' }],
      skipped_existing: [{ url: 'https://old.com/a' }, { url: 'https://old.com/b' }],
    }),
    research: async (_i, c) => {
      calls++;
      if (c.domain === 'same.com')
        return { research: { product_match: 'not_matched' }, reason: '不匹配' };
      records.push({ id: 'r1', website: c.source_url, name: 'New' });
      return {
        新增: 1,
        handoff: readyHandoff(c.source_url),
        明细: [{ source_url: c.source_url, result: 'inserted', record_id: 'r1' }],
      };
    },
    readLeads: async () => records,
  });
  try {
    const j = manager.create({ ...input, target_count: 1 }, 'dedupe-test');
    await manager.work(j.id);
    const done = manager.get(j.id);
    assert.equal(done.inserted, 1);
    assert.equal(done.rejected, 1);
    assert.equal(done.skipped, 1);
    assert.equal(calls, 2);
  } finally {
    manager.close();
  }
});

test('每条实际搜索词记录发现、去重、待核实和评级产出', async () => {
  const records = [];
  const { manager } = harness({
    discover: async () => ({
      candidates: [
        { source_url: 'https://review.example/' },
        { source_url: 'https://accepted.example/' },
      ],
      skipped_existing: [{ url: 'https://known.example/' }],
      filtered_sources: [
        { url: 'https://www.cpsc.gov/safety', reason: '监管或统计资料' },
        {
          url: 'https://www.mydeal.com.au/seller/window-coverings',
          reason: '第三方平台或目录',
        },
      ],
    }),
    research: async (_target, item) => {
      if (item.domain === 'review.example')
        return {
          outcome: 'review',
          reason: '客户类型待核实',
          research: {
            review_required: true,
            customer_type_match: 'unknown',
          },
        };
      records.push({ id: 'rec-accepted', name: 'Accepted', website: item.source_url });
      return {
        新增: 1,
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'rec-accepted' }],
        assessment: { grade: 'A', score: 80, status: '优先开发' },
        handoff: readyHandoff(item.source_url),
      };
    },
    readLeads: async () => records,
  });
  try {
    const created = manager.create({ ...input, target_count: 1 }, 'search-metrics-01');
    await manager.work(created.id);
    const job = manager.get(created.id);
    assert.equal(job.status, 'completed');
    assert.equal(job.review, 1);
    assert.equal(job.searchStats.length, 1);
    assert.deepEqual(
      {
        discovered: job.searchStats[0].discovered,
        filtered: job.searchStats[0].filtered,
        filterReasons: job.searchStats[0].filterReasons,
        filteredSources: job.searchStats[0].filteredSources,
        duplicates: job.searchStats[0].duplicates,
        queued: job.searchStats[0].queued,
        researched: job.searchStats[0].researched,
        inserted: job.searchStats[0].inserted,
        review: job.searchStats[0].review,
        ratings: job.searchStats[0].ratings,
      },
      {
        discovered: 5,
        filtered: 2,
        filterReasons: { 监管或统计资料: 1, 第三方平台或目录: 1 },
        filteredSources: [
          { domain: 'cpsc.gov', reason: '监管或统计资料' },
          { domain: 'mydeal.com.au', reason: '第三方平台或目录' },
        ],
        duplicates: 1,
        queued: 2,
        researched: 2,
        inserted: 1,
        review: 1,
        ratings: { A: 0, B: 0, C: 0, unrated: 0, A: 1 },
      },
    );
    assert.ok(job.rows.every((row) => row.search_id === job.searchStats[0].id));
  } finally {
    manager.close();
  }
});

test('服务重启把未完成的搜索指标标记为中断并保留进度', () => {
  const folder = mkdtempSync(join(tmpdir(), 'batch-search-restart-'));
  const path = join(folder, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path }).manager;
    const created = manager.create({ ...input, target_count: 1 }, 'search-restart-01');
    created.searchStats.push({
      id: created.id + ':search:1',
      query: 'roller blinds Texas',
      country: 'United States',
      status: 'running',
      discovered: 0,
      duplicates: 0,
      queued: 0,
      researched: 0,
      inserted: 0,
      updated: 0,
      rejected: 0,
      review: 0,
      failed: 0,
      ratings: { A: 0, B: 0, C: 0, unrated: 0 },
    });
    manager.save(created);
    manager.close();
    manager = harness({ path }).manager;
    const restored = manager.get(created.id);
    assert.equal(restored.status, 'paused');
    assert.equal(restored.searchStats[0].status, 'interrupted');
    assert.ok(restored.searchStats[0].completedAt);
  } finally {
    manager?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
test('已知抓取失败占研究次数，不计新增，达到有界研究预算后部分完成', async () => {
  const { manager } = harness({
    research: async () => ({ outcome: 'failed', stage: 'extract', reason: '空正文' }),
  });
  try {
    const j = manager.create({ ...input, target_count: 1 }, 'research-limit');
    await manager.work(j.id);
    const done = manager.get(j.id);
    assert.equal(done.reason, 'research_limit');
    assert.equal(done.failed, 12);
    assert.equal(done.inserted, 0);
  } finally {
    manager.close();
  }
});
test('采集失败带重试次数，按冷却隔轮重试，超过上限进入待核实', async () => {
  let clock = 0;
  let researches = 0;
  const { manager } = harness({
    now: () => clock,
    discover: async () => ({ candidates: [{ source_url: 'https://failing.example/' }] }),
    research: async () => {
      researches++;
      return {
        outcome: 'collection_failed',
        stage: 'extract',
        reason: '官网页面均未取得有效正文',
        collection_attempts: [{ status: 'empty' }],
      };
    },
  });
  try {
    const first = manager.create({ ...input, target_count: 1 }, 'collection-retry-1');
    await manager.work(first.id);
    assert.equal(researches, 1);
    assert.equal(manager.get(first.id).collection_failed, 1);
    assert.equal(manager.get(first.id).rows[0].result, 'collection_failed');
    assert.equal(manager.get(first.id).rows[0].retry_count, 1);
    // 每轮把采集失败候选写回接续队列，冷却到期后的下一轮才重新派发。
    let final;
    for (const expected of ['collection_failed', 'collection_failed', 'review']) {
      clock += 5 * 60 * 1000 + 1;
      final = manager.create({ ...input, target_count: 1 }, 'collection-retry-' + (researches + 1));
      await manager.work(final.id);
      const row = manager.get(final.id).rows.at(-1);
      assert.equal(row.result, expected, JSON.stringify([expected, researches, row]));
      assert.equal(row.retry_count, researches);
    }
    assert.equal(researches, 4);
    assert.equal(manager.get(final.id).review, 1);
    assert.equal(manager.get(final.id).collection_failed, 0);
  } finally {
    manager.close();
  }
});
test('最后一次搜索的候选继续处理，仍遵守新增目标和研究预算且不追加搜索', async () => {
  for (const [target, budget, inserted, reason] of [
    [1, 3, 1, 'target_reached'],
    [3, 3, 2, 'search_limit'],
    [3, 1, 1, 'research_limit'],
  ]) {
    let searches = 0;
    const { manager } = harness({
      discover: async () => ({
        candidates:
          ++searches === 2
            ? [
                { source_url: 'https://last-one.example.org/' },
                { source_url: 'https://last-two.example.org/' },
              ]
            : [],
      }),
    });
    try {
      const job = manager.create(
        { ...input, target_count: target, research_budget: budget },
        'last-search-candidates',
      );
      job.limits.searches = 2;
      manager.save(job);
      await manager.work(job.id);
      const result = manager.get(job.id);
      assert.equal(result.inserted, inserted);
      assert.equal(result.researched, inserted);
      assert.equal(result.searchStats.at(-1).researched, inserted);
      assert.equal(result.reason, reason);
      assert.equal(searches, 2);
    } finally {
      manager.close();
    }
  }
});

test('候选耗尽和搜索上限明确结束', async () => {
  const { manager } = harness({ discover: async () => ({ candidates: [] }) });
  try {
    const j = manager.create({ ...input, target_count: 1 }, 'search-limit');
    j.limits.searches = 2;
    manager.save(j);
    await manager.work(j.id);
    assert.equal(manager.get(j.id).reason, 'search_limit');
    const k = manager.create({ ...input, target_count: 1 }, 'search-exhausted');
    await manager.work(k.id);
    assert.equal(manager.get(k.id).reason, 'exhausted');
  } finally {
    manager.close();
  }
});
test('停止等待当前企业完成，保留写入；时间上限停止', async () => {
  let manager;
  const h = harness();
  manager = h.manager;
  const original = manager.research;
  manager.research = async (i, c) => {
    manager.stop(manager.active().id);
    return original(i, c);
  };
  try {
    const j = manager.create(input, 'stop-current');
    await manager.work(j.id);
    const done = manager.get(j.id);
    assert.equal(done.inserted, 1);
    assert.equal(done.reason, 'stopped');
    const k = manager.create(input, 'time-limit');
    k.elapsedMs = k.limits.timeMs;
    manager.save(k);
    await manager.work(k.id);
    assert.equal(manager.get(k.id).reason, 'time_limit');
  } finally {
    manager.close();
  }
});
test('飞书读回失败或网络结果不明先暂停，核对成功后继续，不重放企业', async () => {
  let count = 0;
  let settled = false;
  const row = {
    新增: 1,
    handoff: readyHandoff('https://company1.com/'),
    明细: [{ source_url: 'https://company1.com/', result: 'inserted', record_id: 'r1' }],
  };
  const { manager } = harness({
    research: async () => {
      count++;
      throw new Error('timeout');
    },
    status: async () => ({ settled, output: row }),
    readLeads: async () =>
      count ? [{ id: 'r1', website: 'https://company1.com/', name: 'Company' }] : [],
  });
  try {
    const j = manager.create({ ...input, target_count: 1 }, 'unknown-result');
    await manager.work(j.id);
    assert.equal(manager.get(j.id).status, 'paused');
    await assert.rejects(manager.resume(j.id), /尚未确认/);
    settled = true;
    await manager.resume(j.id);
    await manager.work(j.id);
    assert.equal(manager.get(j.id).inserted, 1);
    assert.equal(manager.get(j.id).status, 'completed');
    assert.equal(count, 1);
  } finally {
    manager.close();
  }
});
test('读回发现记录ID不符时不计新增，继续操作不会并发核对', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let checking = 0;
  const output = {
    新增: 1,
    明细: [{ source_url: 'https://company1.com/', result: 'inserted', record_id: 'correct-id' }],
  };
  const { manager } = harness({
    research: async () => output,
    readLeads: async () => [{ id: 'wrong-id', website: 'https://company1.com/' }],
    status: async () => {
      checking++;
      await gate;
      return { settled: false };
    },
  });
  try {
    const j = manager.create({ ...input, target_count: 1 }, 'bad-readback');
    await manager.work(j.id);
    assert.equal(manager.get(j.id).inserted, 0);
    assert.equal(manager.get(j.id).status, 'paused');
    const first = manager.resume(j.id);
    await assert.rejects(manager.resume(j.id), /仍在处理中/);
    release();
    await assert.rejects(first, /尚未确认/);
    assert.equal(checking, 1);
  } finally {
    release();
    manager.close();
  }
});

test('SQLite保存队列与当前操作，重启暂停核对而非自动重放', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-'));
  const path = join(dir, 'jobs.sqlite');
  try {
    const one = harness({ path }).manager;
    const j = one.create(input, 'restart-test');
    j.current = {
      domain: 'example.com',
      source_url: 'https://example.com/',
      operation_id: 'operation-1',
    };
    j.researched = 1;
    j.queue = [{ domain: 'next.com', source_url: 'https://next.com' }];
    one.save(j);
    one.close();
    const two = harness({ path }).manager;
    try {
      const restored = two.get(j.id);
      assert.equal(restored.status, 'paused');
      assert.equal(restored.current.operation_id, 'operation-1');
      assert.equal(restored.queue.length, 1);
      await assert.rejects(two.resume(j.id), /尚未确认/);
    } finally {
      two.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const hasCurrent of [false, true])
  test(`切换客户库后禁止自动和手动恢复${hasCurrent ? '有' : '无'}待确认企业的任务，切回原库可继续`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shade-batch-scope-'));
    const path = join(dir, 'jobs.sqlite');
    let manager;
    try {
      manager = harness({ path, scope: 'table-a' }).manager;
      const job = manager.create({ ...input, target_count: 1 }, 'scope-recovery');
      if (hasCurrent) {
        job.current = {
          domain: 'interrupted.example.com',
          source_url: 'https://interrupted.example.com/',
          operation_id: `${job.id}-1`,
        };
        job.researched = 1;
        manager.save(job);
      }
      manager.close();
      let calls = 0;
      const unexpected = async () => {
        calls++;
        return { settled: false };
      };
      manager = harness({
        path,
        scope: 'table-b',
        status: unexpected,
        discover: unexpected,
        research: unexpected,
        readLeads: unexpected,
      }).manager;
      const paused = manager.get(job.id);
      await manager.resumeInterrupted();
      assert.deepEqual(manager.get(job.id), paused);
      await assert.rejects(manager.resume(job.id), { status: 409, message: /客户库/ });
      assert.equal(calls, 0);
      assert.deepEqual(manager.get(job.id), paused);
      manager.close();
      manager = harness({
        path,
        scope: 'table-a',
        status: async () => ({ settled: true, output: { outcome: 'failed', stage: 'select' } }),
      }).manager;
      await manager.resumeInterrupted();
      await manager.work(job.id);
      assert.equal(manager.get(job.id).status, 'completed');
      assert.equal(manager.get(job.id).inserted, 1);
    } finally {
      manager?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('读阶段服务中断经核对后自动重试一次并继续下一候选', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-recovery-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'recover-read-stage');
    const original = {
      source_url: 'https://interrupted.example.com/',
      domain: 'interrupted.example.com',
      operation_id: `${job.id}-1`,
    };
    job.current = original;
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();
    const leads = [];
    const attempts = [];
    manager = harness({
      path,
      provider: 'native',
      status: async () => ({
        settled: true,
        output: {
          stage: 'extract',
          outcome: 'failed',
          reason: '服务在写入前中断；本次企业未入库',
          retryable_before_write: true,
        },
      }),
      research: async (_target, item) => {
        attempts.push(item);
        leads.push({ id: 'recovered', name: 'Recovered', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'recovered' }],
        };
      },
      readLeads: async () => leads,
    }).manager;
    assert.equal(manager.get(job.id).status, 'paused');
    await manager.resumeInterrupted();
    await manager.work(job.id);
    const recovered = manager.get(job.id);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.failed, 1);
    assert.equal(recovered.inserted, 1);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].source_url, original.source_url);
    assert.notEqual(attempts[0].operation_id, original.operation_id);
    assert.equal(attempts[0].interruptionRetries, 1);
    assert.equal(recovered.queue.length, 0);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原生任务重启时自动恢复写入前中断，无需人工点继续', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-auto-resume-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'auto-resume-read-stage');
    job.current = {
      source_url: 'https://interrupted.example.com/',
      domain: 'interrupted.example.com',
      operation_id: `${job.id}-1`,
    };
    job.researched = 1;
    manager.save(job);
    manager.close();
    const leads = [];
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      status: async () => ({
        settled: true,
        output: { stage: 'extract', outcome: 'failed', retryable_before_write: true },
      }),
      research: async (_target, item) => {
        leads.push({ id: 'resumed', name: 'Resumed', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'resumed' }],
        };
      },
      readLeads: async () => leads,
    }).manager;
    for (let i = 0; i < 50 && manager.get(job.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const resumed = manager.get(job.id);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.inserted, 1);
    assert.equal(resumed.rows.length, 2);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('运行时结果不明由后台按原操作编号自动核对并继续，无需人工点击', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-auto-reconcile-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'auto-reconcile-uncertain');
    const operationId = `${job.id}-1`;
    job.status = 'paused';
    job.reason = 'uncertain';
    job.current = {
      source_url: 'https://uncertain.example.com/',
      domain: 'uncertain.example.com',
      operation_id: operationId,
    };
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();
    const statusIds = [];
    const leads = [];
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      recoveryIntervalMs: 5,
      status: async (id) => {
        statusIds.push(id);
        return statusIds.length === 1
          ? { settled: false, reason: '写入尚未确认，未自动重试' }
          : {
              settled: true,
              output: { stage: 'select', outcome: 'failed', reason: '原操作已确认失败' },
            };
      },
      research: async (_target, item) => {
        leads.push({ id: 'next', name: 'Next', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'next' }],
        };
      },
      readLeads: async () => leads,
    }).manager;
    for (let i = 0; i < 100 && manager.get(job.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const resumed = manager.get(job.id);
    assert.equal(resumed.status, 'completed');
    assert.ok(statusIds.length >= 2);
    assert.ok(statusIds.every((id) => id === operationId));
    assert.deepEqual(
      resumed.rows.map((row) => row.result),
      ['failed', 'inserted'],
    );
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('操作记录缺失时不重放当前企业，记为失败并自动继续剩余队列', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-missing-operation-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create(
      { ...input, target_count: 1, auto_first_touch: true, auto_follow_up: false },
      'missing-operation-resume',
    );
    const operationId = `${job.id}-1`;
    job.current = {
      source_url: 'https://missing.example.com/',
      domain: 'missing.example.com',
      operation_id: operationId,
    };
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();
    const researched = [];
    const leads = [];
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      recoveryIntervalMs: 5,
      status: async (id) => ({
        settled: false,
        missing: id === operationId,
        reason: '操作记录不存在，未自动重放',
      }),
      research: async (_target, item) => {
        researched.push(item.source_url);
        leads.push({ id: 'next', name: 'Next', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'next' }],
        };
      },
      readLeads: async () => leads,
    }).manager;
    for (let i = 0; i < 100 && manager.get(job.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const resumed = manager.get(job.id);
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(researched, ['https://next.example.com/']);
    assert.equal(resumed.failed, 1);
    assert.equal(resumed.rows.filter((row) => row.operation_id === operationId).length, 1);
    assert.equal(resumed.rows[0].operation_id, operationId);
    assert.equal(resumed.rows[0].result, 'failed');
    assert.match(resumed.rows[0].reason, /操作记录不存在|未重放/);
    assert.deepEqual(acquisitionOutreachSources(manager, { list: () => [] })[0].customerIds, [
      'next',
    ]);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真正写入未确认时后台只轮询原操作，保持暂停且不研究其他企业', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-write-unconfirmed-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create(
      { ...input, target_count: 1, auto_first_touch: true, auto_follow_up: false },
      'write-unconfirmed-poll',
    );
    const operationId = `${job.id}-1`;
    job.status = 'paused';
    job.reason = 'uncertain';
    job.current = {
      source_url: 'https://uncertain.example.com/',
      domain: 'uncertain.example.com',
      operation_id: operationId,
    };
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();
    const statusIds = [];
    let researchCalls = 0;
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      recoveryIntervalMs: 5,
      status: async (id) => {
        statusIds.push(id);
        return { settled: false, reason: '写入尚未确认，未自动重试' };
      },
      research: async () => {
        researchCalls++;
        assert.fail('写入未确认时不得研究下一企业');
      },
    }).manager;
    for (let i = 0; i < 20 && statusIds.length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const paused = manager.get(job.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.current.operation_id, operationId);
    assert.ok(statusIds.length >= 2);
    assert.ok(statusIds.every((id) => id === operationId));
    assert.equal(researchCalls, 0);
    assert.deepEqual(acquisitionOutreachSources(manager, { list: () => [] })[0].customerIds, []);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('后台核对保持单飞，关闭时等待慢状态查询且不再改写任务', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-recovery-close-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'recovery-close-safety');
    const operationId = `${job.id}-1`;
    job.status = 'paused';
    job.reason = 'uncertain';
    job.current = {
      source_url: 'https://uncertain.example.com/',
      domain: 'uncertain.example.com',
      operation_id: operationId,
    };
    job.researched = 1;
    manager.save(job);
    manager.close();

    let active = 0;
    let calls = 0;
    let maximumActive = 0;
    let releaseStatus;
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      recoveryIntervalMs: 5,
      status: async (id) => {
        calls++;
        active++;
        maximumActive = Math.max(maximumActive, active);
        const result = await new Promise((resolve) => {
          releaseStatus = resolve;
        });
        active--;
        assert.equal(id, operationId);
        return result;
      },
    }).manager;

    for (let i = 0; i < 50 && calls < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 1);
    assert.equal(maximumActive, 1);

    releaseStatus({ settled: false, reason: '写入尚未确认，未自动重试' });
    for (let i = 0; i < 50 && calls < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(calls, 2);
    const closing = manager.close();
    releaseStatus({ settled: false, missing: true, reason: '操作记录不存在，未自动重放' });
    await closing;
    manager = harness({ path, provider: 'native' }).manager;
    const unchanged = manager.get(job.id);
    assert.equal(unchanged.status, 'paused');
    assert.equal(unchanged.current.operation_id, operationId);
    assert.equal(unchanged.failed, 0);
    assert.deepEqual(unchanged.rows, []);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('发布维护期间不发起核对，维护在查询中开启也不恢复任务', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-recovery-maintenance-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'recovery-maintenance-safety');
    const operationId = `${job.id}-1`;
    job.status = 'paused';
    job.reason = 'uncertain';
    job.current = {
      source_url: 'https://uncertain.example.com/',
      domain: 'uncertain.example.com',
      operation_id: operationId,
    };
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();

    let maintaining = false;
    let calls = 0;
    let releaseFirst;
    const leads = [];
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      recoveryIntervalMs: 5,
      isMaintaining: () => maintaining,
      status: async (id) => {
        calls++;
        assert.equal(id, operationId);
        if (calls === 1) await new Promise((resolve) => (releaseFirst = resolve));
        return {
          settled: true,
          output: { stage: 'select', outcome: 'failed', reason: '原操作已确认失败' },
        };
      },
      research: async (_target, item) => {
        leads.push({ id: 'next', name: 'Next', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'next' }],
        };
      },
      readLeads: async () => leads,
    }).manager;

    for (let i = 0; i < 50 && calls < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(calls, 1);
    maintaining = true;
    releaseFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const paused = manager.get(job.id);
    assert.equal(calls, 1);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.current.operation_id, operationId);
    assert.deepEqual(paused.rows, []);

    maintaining = false;
    for (let i = 0; i < 100 && manager.get(job.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(manager.get(job.id).status, 'completed');
    assert.ok(calls >= 2);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kick 前进入维护会暂停新研究，用户已停止的任务不会在维护后复活', async () => {
  const leads = [];
  let maintaining = true;
  let researchCalls = 0;
  const { manager } = harness({
    schedule: true,
    recoveryIntervalMs: 5,
    isMaintaining: () => maintaining,
    research: async (_target, item) => {
      researchCalls++;
      const id = `rec-${researchCalls}`;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
    readLeads: async () => leads,
  });
  try {
    const paused = manager.create({ ...input, target_count: 1 }, 'maintenance-before-kick');
    for (let i = 0; i < 50 && manager.get(paused.id).status === 'running'; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    assert.equal(manager.get(paused.id).status, 'paused');
    assert.equal(researchCalls, 0);

    maintaining = false;
    for (let i = 0; i < 100 && manager.get(paused.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(manager.get(paused.id).status, 'completed');
    assert.equal(researchCalls, 1);

    maintaining = true;
    const stopping = manager.create({ ...input, target_count: 1 }, 'maintenance-after-stop');
    manager.stop(stopping.id);
    for (let i = 0; i < 50 && manager.get(stopping.id).status === 'stopping'; i++)
      await new Promise((resolve) => setTimeout(resolve, 2));
    maintaining = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = manager.get(stopping.id);
    assert.equal(stopped.status, 'partial');
    assert.equal(stopped.reason, 'stopped');
    assert.equal(researchCalls, 1);
  } finally {
    await manager.close();
  }
});

test('已结算的 select 阶段操作自动对账并继续队列', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-select-resume-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'resume-settled-select');
    job.current = {
      source_url: 'https://select.example.com/',
      domain: 'select.example.com',
      operation_id: `${job.id}-1`,
    };
    job.researched = 1;
    job.queue = [{ source_url: 'https://next.example.com/', domain: 'next.example.com' }];
    manager.save(job);
    manager.close();
    const leads = [];
    manager = harness({
      path,
      provider: 'native',
      schedule: true,
      status: async () => ({
        settled: true,
        output: { stage: 'select', outcome: 'failed', reason: '候选未取得有效信息' },
      }),
      research: async (_target, item) => {
        leads.push({ id: 'next', name: 'Next', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'next' }],
        };
      },
      readLeads: async () => leads,
    }).manager;
    for (let i = 0; i < 50 && manager.get(job.id).status !== 'completed'; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const resumed = manager.get(job.id);
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(
      resumed.rows.map((row) => row.result),
      ['failed', 'inserted'],
    );
    assert.equal(resumed.researched, 2);
  } finally {
    await manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不确定写入和重复读阶段中断均不无限重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shade-batch-safety-'));
  const path = join(dir, 'jobs.sqlite');
  let manager;
  try {
    manager = harness({ path, provider: 'native' }).manager;
    const job = manager.create({ ...input, target_count: 1 }, 'recover-safety');
    job.current = {
      source_url: 'https://interrupted.example.com/',
      domain: 'interrupted.example.com',
      operation_id: `${job.id}-1`,
      interruptionRetries: 1,
    };
    job.researched = 1;
    manager.save(job);
    manager.close();
    const pendingStatus = Promise.withResolvers();
    manager = harness({
      path,
      provider: 'native',
      status: () => pendingStatus.promise,
    }).manager;
    const recovery = manager.recoverInterrupted();
    assert.match(
      manager.connectionBlocker({ includePaused: false }),
      /United States.*核对中断请求/,
    );
    pendingStatus.resolve({ settled: false, reason: '写入结果待核对' });
    await recovery;
    assert.equal(manager.get(job.id).status, 'paused');
    assert.equal(manager.connectionBlocker({ includePaused: false }), undefined);
    assert.equal(manager.get(job.id).current.operation_id, job.current.operation_id);
    manager.remoteStatus = async () => ({
      settled: true,
      output: {
        stage: 'extract',
        outcome: 'failed',
        retryable_before_write: true,
      },
    });
    await manager.resumeInterrupted();
    const resumed = manager.get(job.id);
    assert.equal(resumed.status, 'running');
    assert.equal(resumed.queue.length, 0);
  } finally {
    manager?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('全国查询遇到重复且没有新增时按本国地区补搜，只有核实入库才计入目标', async () => {
  for (const [country, regions] of [
    ['Canada', ['Alberta', 'British Columbia']],
    ['Australia', ['Australian Capital Territory', 'New South Wales']],
    ['United States', ['Alabama', 'Alaska']],
    ['Japan', []],
  ]) {
    const queries = [];
    const { manager, leads } = harness({
      discover: async (target, search) => {
        assert.equal(target.country, country);
        assert.equal(target.region, '');
        assert.equal(search.country, country);
        queries.push(search.query);
        const index = regions.findIndex((region) => search.query.endsWith(' ' + region));
        return index < 0
          ? { skipped_existing: [{ url: 'https://known.example/' }] }
          : {
              candidates: Array.from({ length: index === 0 ? 20 : 15 }, (_, n) => ({
                source_url: 'https://regional-' + index + '-' + n + '.example.org/',
              })),
            };
      },
    });
    try {
      const job = manager.create(
        { ...input, country, query_mode: 'auto', target_count: 35 },
        'region-replenish',
      );
      await manager.work(job.id);
      const result = manager.get(job.id);
      const expected = regions.length ? 35 : 0;
      assert.equal(result.inserted, expected);
      assert.equal(new Set(leads.map((row) => row.website)).size, expected);
      if (regions.length) {
        assert.deepEqual(queries, [
          job.queryPlan[0].query,
          job.queryPlan[0].query + ' ' + regions[0],
          job.queryPlan[1].query,
          job.queryPlan[1].query + ' ' + regions[1],
        ]);
        assert.equal(result.cursor, 2);
      } else {
        assert.ok(result.searchStats.some((stat) => stat.searchRegion === 'Hokkaidō'));
      }
    } finally {
      manager.close();
    }
  }
});

test('地区补搜中断后停止，下一轮从下一条全国词继续', async () => {
  const calls = [];
  const { manager } = harness({
    discover: async (_target, search) => {
      calls.push(search.query);
      if (calls.length === 2) throw new Error('搜索中断');
      return { skipped_existing: [{ url: 'https://known.example/' }] };
    },
  });
  try {
    const target = { ...input, country: 'Canada', query_mode: 'auto' };
    const first = manager.create(target, 'region-interrupted', { scheduleId: 'weekly' });
    await manager.work(first.id);
    assert.equal(manager.get(first.id).pendingSearch.query, first.queryPlan[0].query + ' Alberta');
    manager.stop(first.id);
    const second = manager.create(target, 'region-continued', { scheduleId: 'weekly' });
    second.limits.searches = 1;
    manager.save(second);
    await manager.work(second.id);
    assert.equal(calls[2], first.queryPlan[1].query);
    assert.equal(calls.length, 3);
    assert.equal(manager.get(second.id).reason, 'search_limit');
  } finally {
    manager.close();
  }
});

test('恢复持久队列时仅调度现行发现来源，已完成的历史行原样保留', async (t) => {
  const { manager, leads } = harness();
  t.after(() => manager.close());
  const job = manager.create({ ...input, target_count: 2 }, 'legacy-queue-case');
  const candidate = (domain, source_kind) => ({
    domain,
    source_url: 'https://' + domain + '/',
    source_kind,
  });
  const historic = { ...candidate('historic.example.org', 'maps'), result: 'review' };
  manager.save({
    ...job,
    rows: [historic],
    queue: [
      candidate('legacy.example.org', 'maps'),
      candidate('first.example.org', 'web'),
      candidate('second.example.org', 'web'),
    ],
  });
  await manager.work(job.id);
  assert.deepEqual(
    leads.map((l) => l.website),
    ['https://first.example.org/', 'https://second.example.org/'],
  );
  assert.deepEqual(manager.get(job.id).rows[0], historic);
});

test('候选应答丢失时执行中的停止指令保留，不派发下一项', async (t) => {
  let release, started;
  const entered = new Promise((r) => (started = r));
  const held = new Promise((r) => (release = r));
  let calls = 0;
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    research: async () => {
      calls++;
      started();
      await held;
      throw Object.assign(Error('lost'), { code: 'ACQUISITION_PAID_UNKNOWN' });
    },
  });
  t.after(() => manager.close());
  const job = manager.create(
    { ...input, target_count: 2, research_budget: 2 },
    'stop-pending-fault',
  );
  const work = manager.work(job.id);
  await entered;
  manager.stop(job.id);
  release();
  await work;
  assert.equal(calls, 1);
  assert.equal(manager.get(job.id).reason, 'stopped');
  assert.equal(manager.get(job.id).pendingCandidates.length, 1);
});

test('重启后无度量摘要的在途搜索仍能对账，达到预算后只记原请求用量', async (t) => {
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    discoveryReady: async () => true,
    operationProgress: () => ({
      requests: [{ id: 'paid-01', kind: 'web_search', status: 'completed', usage: { credits: 1 } }],
    }),
  });
  t.after(() => manager.close());
  for (const status of ['completed', 'partial']) {
    const job = manager.create(
      { ...input, target_count: 1, research_budget: 1 },
      'recovered-' + status,
    );
    manager.save({
      ...job,
      status,
      reason: status === 'completed' ? 'target_reached' : 'paid_uncertain',
      researched: 1,
      inserted: status === 'completed' ? 1 : 0,
      searchStats: [
        {
          id: 's',
          status: 'uncertain',
          discoveryRequestId: 'original',
          pendingQuery: { country: 'United States', query: 'one' },
        },
      ],
    });
    assert.equal(manager.view(manager.get(job.id)).pendingPayment, true);
    await manager.resume(job.id);
    await manager.work(job.id);
    const after = manager.get(job.id);
    assert.equal(after.searchStats[0].status, 'reconciled');
    assert.equal(after.reason, status === 'completed' ? 'target_reached' : 'research_limit');
    assert.equal(after.searchStats[0].usage.credits, 1);
  }
});

test('结束后核对候选逐笔计入原查询和轮次，仅有旧用量而无编号的候选保持挂起', async (t) => {
  const usage = { model_calls: 1, cache_hits: 0, input_chars: 40, input_tokens: 12 };
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    discoveryReady: async () => true,
    operationProgress: (id) => ({
      research_usage: usage,
      requests: id === 'old' ? [] : [{ id: 'paid', kind: 'model_extraction', status: 'completed' }],
    }),
  });
  t.after(() => manager.close());
  const job = manager.create({ ...input, target_count: 1 }, 'audit-candidates');
  manager.save({
    ...job,
    status: 'completed',
    reason: 'target_reached',
    inserted: 1,
    pendingCandidates: ['old', 'new'].map((operation_id) => ({
      item: { operation_id, search_id: 's' },
    })),
    searchStats: [{ id: 's', review: 0, researched: 0 }],
  });
  const result = await manager.resume(job.id);
  assert.deepEqual(
    result.pendingCandidates.map((c) => c.item.operation_id),
    ['old'],
  );
  assert.equal(result.searchStats[0].review, 1);
  assert.equal(result.searchStats[0].researched, 1);
  assert.equal(result.rows.at(-1).research_usage.input_tokens, 12);
  assert.equal(result.researchUsage.model_calls, 1);
  await assert.rejects(manager.resume(job.id), /尚未确认/);
  assert.equal(manager.get(job.id).researchUsage.input_tokens, 12);
});

test('预算耗尽同时挂起搜索与模型时独立核清搜索，保留原候选', async (t) => {
  let calls = 0;
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    status: async () => ({ paidUnknown: true }),
    discoveryReady: async (id) => {
      assert.equal(id, 'search-op');
      calls++;
      return true;
    },
    operationProgress: () => ({
      requests: [
        { id: 'paid-search', kind: 'web_search', status: 'completed', usage: { credits: 1 } },
      ],
    }),
  });
  t.after(() => manager.close());
  const job = manager.create(
    { ...input, target_count: 1, research_budget: 1 },
    'mixed-budget-pending',
  );
  manager.save({
    ...job,
    status: 'partial',
    reason: 'paid_uncertain',
    researched: 1,
    searchStats: [
      {
        id: 's',
        status: 'uncertain',
        pendingQuery: { country: input.country, query: 'fixed' },
        discoveryRequestId: 'search-op',
      },
    ],
    pendingCandidates: [{ item: { operation_id: 'model-op', search_id: 's' } }],
  });
  await manager.resume(job.id);
  await manager.work(job.id);
  const result = manager.get(job.id);
  assert.equal(result.searchStats[0].status, 'reconciled');
  assert.equal(result.searchStats[0].usage.credits, 1);
  assert.equal(result.pendingCandidates[0].item.operation_id, 'model-op');
  await assert.rejects(manager.resume(job.id), /尚未确认/);
  assert.equal(calls, 1);
});

test('档案身份（无域名）按名称+国家去重，主页同域不重复入库', () => {
  const manager = new BatchJobs({ schedule: false, provider: 'native', scope: 'table' });
  try {
    const first = manager.claimCapture(
      { id: 'job-1', input: {} },
      { domain: 'facebook.com', operation_id: 'op-1' },
      { record_id: 'rec-1' },
      'profile:sunsetinteriors:united states',
    );
    assert.equal(first.newRecord, true);
    const duplicate = manager.claimCapture(
      { id: 'job-1', input: {} },
      { domain: 'instagram.com', operation_id: 'op-2' },
      { record_id: 'rec-2' },
      'profile:sunsetinteriors:united states',
    );
    assert.equal(duplicate.newRecord, false);
    assert.equal(duplicate.reason, 'already_in_lead_library');
  } finally {
    manager.close();
  }
});

test('档案身份入库不进入自动首发客户列表', () => {
  const manager = new BatchJobs({ schedule: false, provider: 'native', scope: 'table' });
  try {
    const job = manager.create(
      { ...input, auto_first_touch: true, target_count: 1 },
      'profile-no-auto-first-touch',
    );
    job.rows = [
      {
        record_id: 'rec-profile',
        stored: true,
        profile_identity: true,
        actual_country: 'United States',
      },
      { record_id: 'rec-website', stored: true, actual_country: 'United States' },
    ];
    manager.save(job);
    const [outreach] = manager.outreachJobs();
    assert.deepEqual(outreach.customerIds, ['rec-website']);
  } finally {
    manager.close();
  }
});

test('档案身份新增计入目标并达标停止', async () => {
  const leads = [];
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    discover: async () => ({
      candidates: [
        { source_url: 'https://facebook.com/sunsetinteriorsnz', source_title: 'Sunset Interiors' },
      ],
    }),
    research: async (_input, item) => {
      leads.push({
        id: 'rec-profile',
        name: 'Sunset Interiors',
        website: '',
        market: 'United States',
        identitySource: 'profile',
      });
      return {
        新增: 1,
        execution_id: '1',
        identity_source: 'profile',
        明细: [
          {
            source_url: item.source_url,
            result: 'inserted',
            record_id: 'rec-profile',
            capture: {
              operation_id: item.operation_id,
              record_id: 'rec-profile',
              mode: 'automatic',
              job_id: item.job_id,
              confirmed_at: new Date().toISOString(),
            },
          },
        ],
      };
    },
    readLeads: async () => leads,
  });
  try {
    const job = manager.create({ ...input, target_count: 1 }, 'profile-counts-target');
    await manager.work(job.id);
    const done = manager.get(job.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.reason, 'target_reached');
    assert.equal(done.inserted, 1);
    assert.equal(done.rows[0].profile_identity, true);
    assert.equal(done.rows[0].result, 'inserted');
    assert.equal(done.rows[0].inserted_new, true);
    assert.equal(done.searchStats[0].inserted, 1);
  } finally {
    manager.close();
  }
});

test('档案身份载体域名不同于来源域名时仍按档案记录计入目标', async () => {
  const leads = [];
  const { manager } = harness({
    identityVersion: 'registered-operator-v1',
    discover: async () => ({
      candidates: [
        {
          source_url: 'https://directory.example.org/company/acme',
          source_title: 'Sunset Interiors',
        },
      ],
    }),
    research: async (_input, item) => {
      leads.push({
        id: 'rec-profile',
        name: 'Sunset Interiors',
        website: '',
        market: 'United States',
        identitySource: 'profile',
      });
      return {
        新增: 1,
        execution_id: '1',
        identity_source: 'profile',
        明细: [
          {
            source_url: 'https://facebook.com/sunsetinteriorsnz',
            result: 'inserted',
            record_id: 'rec-profile',
            capture: {
              operation_id: item.operation_id,
              record_id: 'rec-profile',
              mode: 'automatic',
              job_id: item.job_id,
              confirmed_at: new Date().toISOString(),
            },
          },
        ],
      };
    },
    readLeads: async () => leads,
  });
  try {
    const job = manager.create({ ...input, target_count: 1 }, 'profile-carrier-domain-differs');
    await manager.work(job.id);
    const done = manager.get(job.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.reason, 'target_reached');
    assert.equal(done.inserted, 1);
    assert.equal(done.rows[0].profile_identity, true);
    assert.equal(done.rows[0].result, 'inserted');
    assert.equal(done.rows[0].inserted_new, true);
  } finally {
    manager.close();
  }
});

test('待核实不计入新增目标，候选耗尽不误判达标', async () => {
  const { manager } = harness({
    discover: async () => ({
      candidates: [
        { source_url: 'https://review-one.example/' },
        { source_url: 'https://review-two.example/' },
      ],
    }),
    research: async () => ({
      outcome: 'review',
      reason: '客户类型待核实',
      research: { review_required: true, customer_type_match: 'unknown' },
    }),
  });
  try {
    const job = manager.create({ ...input, target_count: 1 }, 'review-not-target');
    await manager.work(job.id);
    const done = manager.get(job.id);
    assert.equal(done.status, 'partial');
    assert.notEqual(done.reason, 'target_reached');
    assert.equal(done.inserted, 0);
    assert.equal(done.review, 2);
    assert.equal(done.searchStats[0].inserted, 0);
    assert.equal(done.searchStats[0].review, 2);
  } finally {
    manager.close();
  }
});

test('达标即停止派发，不再研究剩余候选', async () => {
  let researched = 0;
  const { manager, leads } = harness({
    discover: async () => ({
      candidates: Array.from({ length: 8 }, (_, n) => ({
        source_url: `https://stop-${n}.example.org/`,
      })),
    }),
    research: async (_input, item) => {
      researched++;
      const id = 'rec-' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        execution_id: '1',
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
  });
  try {
    const job = manager.create({ ...input, target_count: 3 }, 'stop-at-target');
    await manager.work(job.id);
    const done = manager.get(job.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.reason, 'target_reached');
    assert.equal(done.inserted, 3);
    assert.equal(done.researched, 3);
    assert.equal(researched, 3);
  } finally {
    manager.close();
  }
});

function replayHarness(extra = {}) {
  const leads = [];
  const researched = [];
  const discovered = [];
  let num = 0;
  const manager = new BatchJobs({
    schedule: false,
    discover: async () => {
      discovered.push('search');
      return { candidates: [] };
    },
    research: async (_input, item) => {
      researched.push({ url: item.source_url, item });
      const id = 'rec' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        execution_id: '1',
        handoff: readyHandoff(item.source_url),
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
    status: async () => ({ settled: false }),
    readLeads: async () => leads,
    ...extra,
  });
  return { manager, leads, researched, discovered };
}
const replaySeed = (manager, id, rows) => {
  const job = manager.create({ ...input, target_count: 1 }, id);
  job.rows = rows;
  manager.save(job);
  return job;
};

test('待核实重放按存量字段分流到四个原因', () => {
  assert.equal(
    reviewReplayLane({ result: 'review', review_kind: 'collection_failed' }),
    'collection_failed',
  );
  assert.equal(
    reviewReplayLane({
      result: 'review',
      collection_attempts: [{ status: 'timeout' }, { status: 'blocked', http_status: 403 }],
    }),
    'collection_failed',
  );
  assert.equal(reviewReplayLane({ result: 'review', retry_count: 3 }), 'collection_failed');
  assert.equal(
    reviewReplayLane({ result: 'review', review_kind: 'missing_evidence' }),
    'missing_evidence',
  );
  assert.equal(
    reviewReplayLane({ result: 'review', reason: '官网主体或窗饰产品关联尚未核实' }),
    'missing_evidence',
  );
  assert.equal(
    reviewReplayLane({
      result: 'review',
      discovery_profile_url: 'https://linkedin.com/company/acme',
    }),
    'third_party_profile',
  );
  assert.equal(
    reviewReplayLane({
      result: 'review',
      reason: '现有来源为第三方贸易/平台档案或其他非官网页面，不是企业官网',
    }),
    'third_party_profile',
  );
  assert.equal(
    reviewReplayLane({ result: 'review', reason: '发现多个可能对应的官网，经营主体归属待核实' }),
    'subject_conflict',
  );
  assert.equal(
    reviewReplayLane({ result: 'review', reason: '官网经营主体证据不足或存在冲突' }),
    'subject_conflict',
  );
  assert.equal(reviewReplayLane({ result: 'inserted' }), null);
  assert.equal(reviewReplayLane(null), null);
});

test('重放只读 result=review 行，按已存 source_url 重研究且不触发搜索，主体消歧跳过', async () => {
  const { manager, researched, discovered } = replayHarness({
    research: async (_input, item) => {
      researched.push(item.source_url);
      return { outcome: 'review', reason: '仍需核实' };
    },
  });
  try {
    const job = replaySeed(manager, 'replay-seed-read', [
      { result: 'inserted', source_url: 'https://done.example/', domain: 'done.example' },
      {
        result: 'review',
        review_kind: 'collection_failed',
        source_url: 'https://fail.example/',
        domain: 'fail.example',
      },
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://product.example/',
        domain: 'product.example',
      },
      {
        result: 'review',
        reason: '发现多个可能对应的官网，经营主体归属待核实',
        source_url: 'https://conflict.example/',
        domain: 'conflict.example',
      },
    ]);
    const summary = await manager.replayReviews({ jobId: job.id });
    assert.deepEqual(researched.sort(), ['https://fail.example/', 'https://product.example/']);
    assert.deepEqual(discovered, []);
    assert.equal(summary.total, 3);
    assert.equal(summary.recovered, 0);
    assert.equal(summary.remaining.collection_failed, 1);
    assert.equal(summary.remaining.missing_evidence, 1);
    assert.equal(summary.remaining.subject_conflict, 1);
    const conflict = manager
      .get(job.id)
      .rows.find((r) => r.source_url === 'https://conflict.example/');
    assert.equal(conflict.replay_result, 'skipped');
    assert.equal(conflict.replayed, true);
  } finally {
    manager.close();
  }
});

test('重放去重走主库：已在库跳过、黑名单丢弃、写库读回确认', async () => {
  const { manager, leads } = replayHarness({
    research: async (_input, item) => {
      if (item.source_url === 'https://blacklist.example/') {
        return { outcome: 'rejected', reason: '命中历史排除记录', research: { ok: false } };
      }
      if (item.source_url === 'https://existing.example/') {
        return {
          outcome: 'no_new_candidates',
          reason: '该企业已在飞书收录',
          skipped_existing_count: 1,
          skipped_existing: [
            { domain: 'existing.example', url: item.source_url, record_id: 'rec-existing' },
          ],
        };
      }
      const id = 'rec' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
  });
  try {
    const job = replaySeed(manager, 'replay-seed-dedup', [
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://fresh.example/',
        domain: 'fresh.example',
      },
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://existing.example/',
        domain: 'existing.example',
      },
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://blacklist.example/',
        domain: 'blacklist.example',
      },
    ]);
    const summary = await manager.replayReviews({ jobId: job.id });
    const rows = manager.get(job.id).rows;
    const fresh = rows.find((r) => r.source_url === 'https://fresh.example/');
    const existing = rows.find((r) => r.source_url === 'https://existing.example/');
    const blacklist = rows.find((r) => r.source_url === 'https://blacklist.example/');
    assert.equal(summary.recovered, 1);
    assert.equal(fresh.replay_result, 'recovered');
    assert.equal(existing.replay_result, 'duplicate');
    assert.equal(blacklist.replay_result, 'dropped');
    assert.equal(summary.remaining.missing_evidence, 0);
  } finally {
    manager.close();
  }
});

test('重放超过重试上限仍回待核实并标记已重放', async () => {
  const { manager } = replayHarness({
    research: async () => ({ outcome: 'review', reason: '仍未核实' }),
  });
  try {
    const job = replaySeed(manager, 'replay-seed-cap', [
      {
        result: 'review',
        review_kind: 'collection_failed',
        source_url: 'https://cap.example/',
        domain: 'cap.example',
        replay_retry_count: 3,
      },
    ]);
    const summary = await manager.replayReviews({ jobId: job.id });
    const row = manager.get(job.id).rows[0];
    assert.equal(row.replay_result, 'cap_exceeded');
    assert.equal(row.replayed, true);
    assert.equal(summary.remaining.collection_failed, 1);
    assert.equal(summary.recovered, 0);
  } finally {
    manager.close();
  }
});

test('重放汇总输出：救回入库数、各原因回收率、剩余待核实原因分布', async () => {
  const { manager, leads } = replayHarness({
    research: async (_input, item) => {
      if (item.source_url.includes('still-')) return { outcome: 'review', reason: '仍需核实' };
      const id = 'rec' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
  });
  try {
    const job = replaySeed(manager, 'replay-seed-summary', [
      {
        result: 'review',
        review_kind: 'collection_failed',
        source_url: 'https://rescued.example/',
        domain: 'rescued.example',
      },
      {
        result: 'review',
        review_kind: 'collection_failed',
        source_url: 'https://still-collection.example/',
        domain: 'still-collection.example',
      },
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://rescued-missing.example/',
        domain: 'rescued-missing.example',
      },
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://still-review.example/',
        domain: 'still-review.example',
      },
    ]);
    const summary = await manager.replayReviews({ jobId: job.id });
    assert.equal(summary.total, 4);
    assert.equal(summary.recovered, 2);
    assert.equal(summary.byLane.collection_failed.total, 2);
    assert.equal(summary.byLane.collection_failed.recovered, 1);
    assert.equal(summary.byLane.collection_failed.recoveryRate, 0.5);
    assert.equal(summary.byLane.missing_evidence.total, 2);
    assert.equal(summary.byLane.missing_evidence.recovered, 1);
    assert.deepEqual(summary.remaining, {
      collection_failed: 1,
      missing_evidence: 1,
      third_party_profile: 0,
      subject_conflict: 0,
    });
  } finally {
    manager.close();
  }
});

test('重放支持按市场与配额分批执行', async () => {
  const { manager, researched } = replayHarness({
    research: async (_input, item) => {
      researched.push(item.source_url);
      return { outcome: 'review', reason: '仍需核实' };
    },
  });
  try {
    const us = manager.create({ ...input, country: 'United States', target_count: 1 }, 'replay-us');
    us.rows = [
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://us-a.example/',
        domain: 'us-a.example',
      },
    ];
    manager.save(us);
    const ca = manager.create({ ...input, country: 'Canada', target_count: 1 }, 'replay-ca');
    ca.rows = [
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://ca-a.example/',
        domain: 'ca-a.example',
      },
    ];
    manager.save(ca);
    // 按市场只处理 US；配额限制单次派发数量。
    const summary = await manager.replayReviews({ country: 'United States', limit: 10 });
    assert.deepEqual(researched, ['https://us-a.example/']);
    assert.equal(summary.total, 1);
  } finally {
    manager.close();
  }
});

test('重放剥离旧任务的废弃筛选字段，不再被新版研究入口拒绝', async () => {
  const seen = [];
  const { manager, leads } = replayHarness({
    research: async (researchInput, item) => {
      seen.push(researchInput);
      const id = 'rec' + item.domain;
      leads.push({ id, name: item.domain, website: item.source_url });
      return {
        新增: 1,
        明细: [{ source_url: item.source_url, result: 'inserted', record_id: id }],
      };
    },
  });
  try {
    const job = replaySeed(manager, 'replay-legacy-input', [
      {
        result: 'review',
        review_kind: 'missing_evidence',
        source_url: 'https://legacy.example/',
        domain: 'legacy.example',
      },
    ]);
    job.input = {
      ...job.input,
      audience: 'B',
      preferred_requirements: ['prefer-a'],
      required_requirements: ['require-b'],
    };
    manager.save(job);
    const summary = await manager.replayReviews({ jobId: job.id });
    assert.equal(summary.recovered, 1);
    const researchInput = seen[0];
    assert.ok(researchInput);
    for (const key of ['audience', 'preferred_requirements', 'required_requirements'])
      assert.ok(!Object.hasOwn(researchInput, key), '重放输入不应携带旧字段 ' + key);
    const row = manager.get(job.id).rows.find((r) => r.source_url === 'https://legacy.example/');
    assert.equal(row.replay_result, 'recovered');
  } finally {
    manager.close();
  }
});

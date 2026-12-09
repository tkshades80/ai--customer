import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { withApp } from './helpers/http.mjs';
import { OutreachMailboxes } from '../server/outreach-mailboxes.mjs';

// 企业官网入库后只保存根域（origin），断言用标准 URL origin 作为独立预期。
const originOf = (url) => new URL(url).origin;
import { recheckRun, recheckSample } from '../scripts/recheck-acquisition-run.mjs';

const pine = { name: 'Pine Blinds LLC', url: 'https://pineblinds.example.org/' };
const elm = { name: 'Elm Shade Inc.', url: 'https://elmshade.example.org/en-us/' };
const fir = { name: 'Fir Screens LLC', url: 'https://firscreens.example.org/' };
const sites = [pine, elm, fir];
const evidenceText = ({ name }) =>
  name +
  ' imports and distributes made-to-measure roller blinds for building windows across the United States.';

function isolation(t, search, intake = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'us-acquisition-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    WEB_SEARCH_PROVIDER: 'deepseek',
    WEB_SEARCH_API_KEY: 'fake',
    RESEARCH_MODEL_API_KEY: 'fake',
    BATCH_DB_PATH: join(dir, 'jobs.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(dir, 'leads.sqlite'),
    CONNECTIONS_PATH: join(dir, 'absent.json'),
  };
  const calls = [],
    reads = [];
  env.OUTREACH_DB_PATH = join(dir, 'outreach.sqlite');
  env.OUTREACH_DATA_DIR = dir;
  let outbound = 0;
  t.mock.method(OutreachMailboxes.prototype, 'send', async () => {
    outbound++;
    throw Error('unexpected send');
  });
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const provider = {
      'https://api.anysearch.com/v1/search': 'anysearch',
      'https://api.deepseek.com/v1/tools/search': 'deepseek',
      'https://api.tavily.com/search': 'tavily',
    }[url];
    if (provider) {
      if (provider === 'anysearch') {
        assert.equal(new Headers(opts.headers).has('Authorization'), false);
        assert.equal(body.max_results, 10);
      }
      const call = {
        provider,
        query: body.query,
        id: opts.headers['X-Client-Request-Id'],
        ...(provider === 'tavily' ? { credential: opts.headers.Authorization } : {}),
      };
      calls.push(call);
      const result = await search(call, calls);
      const status = result.status || 200;
      return Response.json(
        status === 200
          ? provider === 'anysearch'
            ? { code: 0, data: { results: result.items } }
            : { results: result.items, usage: { credits: 1 } }
          : { message: 'fixture quota' },
        { status, headers: { 'x-request-id': 'vendor-' + call.id } },
      );
    }
    if (url === 'https://api.deepseek.com/v1/tools/fetch') return new Response('', { status: 404 });
    assert.equal(url, 'https://api.deepseek.com/responses');
    const { pages, sources, evidence: proof } = JSON.parse(body.input[1].content);
    let result;
    if (sources)
      result = {
        result: 'relevant',
        sources: sources.map((s) => s.evidence_id ?? s.i),
        reason: '官网经营证据',
      };
    else {
      const { source_url } = (pages || proof)[0];
      const site = (intake.sites || sites).find(
        (s) => new URL(s.url).host === new URL(source_url).host,
      );
      assert.ok(site);
      const quote = intake.text?.(site) || evidenceText(site);
      const compact = (text) => text.replace(/\s+/g, ' ').trim();
      const block = proof?.find(
        (entry) => entry.source_url === source_url && compact(entry.text).includes(compact(quote)),
      );
      if (proof) assert.ok(block, 'the independent fixture text must have a supplied evidence ID');
      const evidence = (value) =>
        block ? { value, evidence_id: block.evidence_id } : { value, quote, source_url };
      result = {
        company_name: evidence(site.name),
        entity_type: evidence('business'),
        actual_country: intake.country
          ? intake.country(site)
            ? evidence(intake.country(site))
            : null
          : evidence('United States'),
        customer_type: evidence('distributor'),
        admission_facts: [evidence('complete_supply')],
        products: [{ ...evidence('roller blinds'), window_use: 'window_covering' }],
        ...intake.fields?.(site, evidence),
      };
    }
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(result) }] }],
      usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
    });
  };
  const open = async (run) => {
    const nativeImpl = new NativeAcquisition({
      env,
      fetchImpl,
      readPage: async (url) => {
        reads.push(url.href);
        if (intake.blocked?.(url))
          return { html: '', http_status: 403, verification_required: true };
        const site = (intake.sites || sites).find((s) => new URL(s.url).host === url.host);
        return site
          ? { html: '<p>' + (intake.text?.(site) || evidenceText(site)) + '</p>' }
          : { html: '' };
      },
      readScraplingPage: async () => ({ status: 'unavailable' }),
    });
    await withApp({ env, nativeImpl, fetchImpl }, async (origin) =>
      run(origin + '/api/v1', nativeImpl),
    );
    assert.equal(outbound, 0);
  };
  return { calls, reads, open, env };
}

test('仅获客为同一搜索依次尝试同平台两把密钥，分别保存回执和入库结果', async (t) => {
  const fixture = isolation(t, ({ credential }) =>
    credential === 'Bearer fixture-one' ? { status: 432 } : { items: [pine, elm] },
  );
  fixture.env.WEB_SEARCH_CONNECTIONS = JSON.stringify([
    { id: 'first', provider: 'tavily', apiKey: 'fixture-one' },
    { id: 'second', provider: 'tavily', apiKey: 'fixture-two' },
    { id: 'unused', provider: 'tavily', apiKey: 'fixture-three' },
  ]);
  await fixture.open(async (api) => {
    const job = await settled(
      api,
      await start(api, 2, undefined, 'rotation', 'United States', { webCredits: 1 }),
    );
    const [first, second] = fixture.calls;
    assert.deepEqual(
      [first.credential, second.credential],
      ['Bearer fixture-one', 'Bearer fixture-two'],
    );
    assert.equal(first.query, second.query);
    assert.notEqual(first.id, second.id);
    assert.ok(!fixture.calls.some(({ credential }) => credential === 'Bearer fixture-three'));
    assert.deepEqual(
      job.searchStats[0].paid_requests.map(({ connection_id, status }) => [connection_id, status]),
      [
        ['first', 'failed'],
        ['second', 'completed'],
      ],
    );
    assert.equal(job.inserted, 2);
    const { leads } = await (await fetch(api + '/leads/real/list?page=1')).json();
    assert.deepEqual(leads.map(({ name, website }) => [name, website]).sort(), [
      [elm.name, originOf(elm.url)],
      [pine.name, originOf(pine.url)],
    ]);
  });
});

async function start(
  api,
  target,
  budget,
  key = 'regression',
  country = 'United States',
  resourceBudget,
) {
  const res = await fetch(api + '/acquisition/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({
      country,
      product_scope: 'all',
      product: 'window coverings',
      query_mode: 'auto',
      acquisition_channel: 'web',
      target_count: target,
      ...(budget ? { research_budget: budget } : {}),
      ...(resourceBudget ? { resource_budget: resourceBudget } : {}),
      auto_first_touch: false,
      auto_follow_up: false,
    }),
  });
  assert.equal(res.status, 202);
  return (await res.json()).id;
}
async function settled(api, id) {
  for (let i = 0; i < 300; i++) {
    const job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
    if (!['running', 'queued', 'stopping'].includes(job.status)) return job;
    await delay(10);
  }
  assert.fail('isolated job did not finish');
}
test('遇验证后继续队列，原行接收验证正文、读回入库且重试不重复', async (t) => {
  const h = isolation(t, () => ({ items: [pine, elm].map(direct) }), {
    blocked: (url) => url.host === new URL(pine.url).host,
  });
  await h.open(async (api) => {
    const id = await start(api, 3, 2, 'human-read');
    const job = await settled(api, id);
    assert.deepEqual(
      job.rows.map((r) => r.result),
      ['review', 'inserted'],
    );
    assert.ok(
      job.rows[0].collection_attempts.some((a) => a.failure_reason === 'human_verification'),
    );
    const path = api + '/acquisition/jobs/' + id + '/reviews/0';
    const submit = (page) =>
      fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'browser-page-retry' },
        body: JSON.stringify({ source_url: pine.url, browser_page: page }),
      });
    for (const page of [
      { url: elm.url, text: evidenceText(pine) },
      { url: pine.url, text: 'Verify you are human' },
      { url: pine.url + 'other', text: evidenceText(pine) },
    ])
      assert.equal((await submit(page)).status, 400);
    const captured = { url: pine.url, text: evidenceText(pine) };
    const first = await submit(captured);
    assert.equal(first.status, 200);
    const { resolution } = await first.json();
    assert.equal(resolution.status, 'inserted', resolution.reason);
    assert.equal(
      (await (await submit(captured)).json()).resolution.record_id,
      resolution.record_id,
    );
    const detail = await (await fetch(path)).json();
    assert.ok(
      detail.evidence.collection_attempts.some(
        (a) => a.method === 'human_browser' && a.status === 'ok',
      ),
    );
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads.map((l) => l.name).sort(),
      [elm.name, pine.name].sort(),
    );
  });
});

test(
  '项目浏览器完成模拟验证后从执行记录自动补录',
  { skip: !process.env.MAIL_BROWSER_PATH || !existsSync('dist/index.html') },
  async (t) => {
    const { chromium } = await import('playwright-core');
    const { connectReviewBrowser } = await import('../scripts/acquisition-review-browser.mjs');
    const browser = await chromium.launch({ executablePath: process.env.MAIL_BROWSER_PATH });
    t.after(() => browser.close());
    const h = isolation(t, () => ({ items: [pine, elm].map(direct) }), {
      blocked: (url) => url.host === new URL(pine.url).host,
    });
    await h.open(async (api) => {
      const id = await start(api, 3, 2, 'human-browser');
      const job = await settled(api, id);
      assert.deepEqual(
        job.rows.map((r) => r.result),
        ['review', 'inserted'],
      );
      const origin = new URL(api).origin;
      h.env.PORT = new URL(api).port;
      const project = await browser.newPage();
      const candidatePages = [];
      const fixtures = {
        newContext: async (options) => {
          const context = await browser.newContext(options);
          await context.route(pine.url, (route) =>
            route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body:
                '<meta charset="utf-8"><title>Verify you are human</title><button>Complete fixture check</button><script>document.querySelector("button").onclick=()=>{ document.title="Pine Blinds";document.body.textContent=' +
                JSON.stringify(evidenceText(pine)) +
                ' }</script>',
            }),
          );
          context.once('page', (page) => candidatePages.push(page));
          return context;
        },
      };
      await connectReviewBrowser(fixtures, project, origin, async () => [
        { address: '93.184.216.34' },
      ]);
      await project.goto(origin + '/automation?tab=runs&job=' + id);
      const openCandidate = async () => {
        await project.getByRole('button', { name: '打开官网并自动核实' }).click();
        const until = Date.now() + 10000;
        while (!candidatePages.length && Date.now() < until) await delay(20);
        assert.ok(candidatePages.length, '项目应打开候选官网');
        return candidatePages.shift();
      };
      await project.getByText('网页验证与核实结果', { exact: true }).click();
      const first = await openCandidate();
      await first.getByRole('button', { name: 'Complete fixture check' }).waitFor();
      await first.close();
      await project
        .getByText('验证页已关闭，尚未取得官网正文', { exact: true })
        .first()
        .waitFor({ state: 'attached' });
      await project.reload();
      await project.getByText('网页验证与核实结果', { exact: true }).click();
      const candidate = await openCandidate();
      await candidate.getByRole('button', { name: 'Complete fixture check' }).click();
      await project
        .getByText('核实后已入库', { exact: true })
        .first()
        .waitFor({ state: 'attached', timeout: 10000 });
      const result = await (await fetch(api + '/acquisition/jobs/' + id + '/reviews/0')).json();
      assert.equal(result.resolution.status, 'inserted');
      assert.equal((await (await fetch(api + '/leads/real/list')).json()).leads.length, 2);
    });
  },
);

const profile = (i, title, snippet) => ({
  url: 'https://profiles.example.org/company/' + i,
  title,
  snippet,
});

for (const country of ['Australia', 'New Zealand', 'worldwide']) {
  test(country + ' 仅获客匿名搜索，额度用尽后同词及后续词切换', async (t) => {
    const h = isolation(t, (_, calls) =>
      calls.length === 1 || calls.length === 3 ? { items: [] } : { status: 402 },
    );
    await h.open(async (api) => {
      const job = await settled(api, await start(api, 100, undefined, 'anonymous', country));
      assert.deepEqual(
        h.calls.map((call) => call.provider),
        ['anysearch', 'anysearch', 'deepseek', 'deepseek'],
      );
      assert.equal(h.calls[1].query.slice(0, 128), h.calls[2].query);
      assert.equal(job.reason, 'search_quota_exhausted');
      assert.equal(job.remainingTarget, 100);
    });
  });
}

test('仅获客任务从两个明确官网独立取证，法律主体和冲突网址留待核实', async (t) => {
  const raw = [
    profile('fir', 'Fir Screens LLC', "Fir Screens Inc.'s official website is " + fir.url),
    profile(
      'oak',
      'Oak Blinds',
      "Oak Blinds's official website is " +
        fir.url +
        '\nCorrection: the official site is https://other.example.org',
    ),
    profile(
      'pine',
      'Pine Blinds LLC - Import Records | Supplier Directory',
      "Pine Blinds LLC's official website is " + pine.url,
    ),
    profile('elm/231', 'Elm Shade Inc.', "Elm Shade Inc.'s official website is " + elm.url),
  ];
  const h = isolation(t, () => ({ items: raw }));
  await h.open(async (api) => {
    const id = await start(api, 2, raw.length);
    const job = await settled(api, id);
    assert.deepEqual(
      job.rows
        .filter((r) => r.result === 'review')
        .map((r) => r.source_url)
        .sort(),
      raw
        .slice(0, 2)
        .map((r) => r.url)
        .sort(),
    );
    assert.equal(job.inserted, 2);
    assert.deepEqual(
      job.rows.filter((r) => r.inserted_new).map((r) => [r.source_url, r.discovery_profile_url]),
      [
        [pine.url, raw[2].url],
        [elm.url, raw[3].url],
      ],
    );
    assert.ok(!h.reads.some((u) => u.startsWith(fir.url) || u.includes('profiles.example.org')));
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    assert.deepEqual(leads.map((l) => l.name).sort(), [elm.name, pine.name].sort());
    for (const l of leads) {
      const { lead } = await (await fetch(api + '/leads/real/' + l.id)).json();
      assert.equal(lead.market, 'United States');
      assert.ok(
        lead.facts.some(
          (f) =>
            f.field === 'company_name' &&
            f.snapshot_id &&
            new URL(f.source_url).host === new URL(l.website).host,
        ),
      );
    }
    assert.equal(
      job.searchStats[0].paid_requests[0].upstream_request_id,
      'vendor-' + h.calls[0].id,
    );
    t.diagnostic(
      JSON.stringify({
        inserted: job.inserted,
        review: job.review,
        leads: leads.map((l) => l.name),
        outbound: 0,
      }),
    );
  });
});

test('档案指向名称不同的官网时保留官网核验记录并等待人工处理', async (t) => {
  const raw = profile(
    'fir',
    'Fir Screens Inc.',
    "Fir Screens Inc.'s official website is " + fir.url,
  );
  const h = isolation(t, () => ({ items: [raw] }));
  await h.open(async (api) => {
    const job = await settled(api, await start(api, 1, 1));
    assert.equal(job.inserted, 0);
    assert.equal(job.rows[0].result, 'review');
    assert.ok(h.reads.includes(fir.url));
    assert.deepEqual((await (await fetch(api + '/leads/real/list')).json()).leads, []);
  });
});

test('从两家官网成品目录和一家航空公司的公开内容核对企业入库', async (t) => {
  const sample = [
    {
      name: 'NZ Blinds',
      url: 'https://nzblinds.co.nz/roller-blinds/',
      text: 'NZ Blinds is the leading supplier of roller blinds in New Zealand and the Pacific Islands.',
      product: 'roller blinds',
    },
    {
      name: 'Luxaflex',
      url: 'https://luxaflex.co.nz/',
      text: 'Luxaflex®\nThe international standard for window coverings\nRoller Blinds\nVertical Blinds\nFind a Store\nOrder a Sample',
      product: 'Roller Blinds',
    },
    {
      name: 'Air New Zealand',
      url: 'https://www.airnewzealand.com/en-nz',
      text: 'Air New Zealand\nFlights\nFind flights\nGet the latest Air New Zealand flight status and arrival or departure updates.',
      product: 'Flights',
    },
  ];
  const tracked = { ...sample[0], url: sample[0].url + '?srsltid=sample' };
  const candidates = [...sample, tracked];
  const h = isolation(t, () => ({ items: candidates.map(direct) }), {
    sites: sample,
    text: (s) => s.text,
    country: () => null,
    fields: (s, e) => ({
      admission_facts: s === sample[2] ? [] : [e('complete_supply')],
      products: [{ ...e(s.product), window_use: s === sample[2] ? 'other' : 'window_covering' }],
    }),
  });
  await h.open(async (api) => {
    const job = await settled(api, await start(api, 5, 4, 'official-sample', 'New Zealand'));
    assert.deepEqual(
      job.rows.slice(0, 3).map((r) => [r.source_url, r.result]),
      sample.map((s, i) => [s.url, i === 2 ? 'rejected' : 'inserted']),
    );
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    assert.deepEqual(leads.map((l) => l.name).sort(), ['Luxaflex', 'NZ Blinds']);
    const nz = leads.find((l) => l.name === 'NZ Blinds');
    const { lead } = await (await fetch(api + '/leads/real/' + nz.id)).json();
    const sources = lead.acquisitionSources.map((s) => s.source_url);
    assert.ok(
      sources.includes(sample[0].url) && sources.includes(tracked.url),
      JSON.stringify(sources),
    );
  });
});
const direct = ({ name, url }) => ({ title: name, url });

test('无官网声明的外部发布者介绍页留待核实，企业自己的介绍页仍可独立取证', async (t) => {
  const claim = {
    ...direct(fir),
    url: 'https://firscreens.example.org/company/fir',
    title: 'Fir Screens LLC - Company Profile | Business Index',
    snippet: evidenceText(fir),
  };
  const own = {
    ...direct(pine),
    url: 'https://pineblinds.example.org/company/pine',
    title: 'Pine Blinds LLC - Company Profile',
  };
  const other = {
    url: 'https://elmshade.example.org/company/elm',
    title: 'Company Profile | Elm Shade Inc.',
  };
  const h = isolation(t, () => ({ items: [claim, own, other] }));
  await h.open(async (api) => {
    const job = await settled(api, await start(api, 2, 3));
    assert.deepEqual(
      job.rows.map((x) => [x.source_url, x.result]),
      [
        [claim.url, 'review'],
        [own.url, 'inserted'],
        [other.url, 'inserted'],
      ],
    );
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    assert.deepEqual(leads.map((l) => l.name).sort(), [pine.name, elm.name].sort());
    assert.ok(!h.reads.includes(claim.url));
  });
});

test('有歧义的电商平台来源计入过滤', async (t) => {
  const h = isolation(t, () => ({
    items: [
      {
        ...profile('ash', 'Ash LLC', "Ash Inc.'s official website is " + fir.url),
        url: 'https://mydeal.com.au/company/ash',
      },
      direct(pine),
    ],
  }));
  await h.open(async (api) => {
    const job = await settled(api, await start(api, 1, 1));
    assert.equal(job.searchStats[0].filtered, 1);
    assert.equal(job.researched, 1);
    assert.equal(job.inserted, 1);
  });
});

test('已保存 402 而尚未派发回退时重启，从原查询派发一次 DeepSeek', async (t) => {
  const h = isolation(t, (call, calls) =>
    calls.length === 1 ? { status: 402 } : { items: [direct(pine)] },
  );
  const saved = h.env.BATCH_DB_PATH + '.checkpoint';
  let jobId;
  await h.open(async (api, native) => {
    const save = native.store.save.bind(native.store);
    native.store.save = (op) => {
      const result = save(op);
      if (
        Object.values(op.paid_requests || {}).some(
          (r) => r.provider === 'anysearch' && r.status === 'failed' && r.http_status === 402,
        )
      ) {
        // Snapshot the durable transaction at the exact cut, before fallback dispatch.
        const db = new DatabaseSync(h.env.BATCH_DB_PATH);
        try {
          db.prepare('VACUUM INTO ?').run(saved);
        } finally {
          db.close();
        }
        throw Error('simulated process exit');
      }
      return result;
    };
    jobId = await start(api, 1, 1);
    await settled(api, jobId);
    assert.equal(h.calls.length, 1);
  });
  h.env.BATCH_DB_PATH = saved;
  await h.open(async (api) => {
    const url = api + '/acquisition/jobs/' + jobId;
    // Startup automatically resumes interrupted jobs. A manual resume races that worker.
    let job;
    for (let i = 0; i < 300; i++) {
      job = await (await fetch(url)).json();
      if (['completed', 'partial', 'failed'].includes(job.status)) break;
      await delay(10);
    }
    assert.equal(job.inserted, 1);
    assert.deepEqual(
      h.calls.map((c) => c.provider),
      ['anysearch', 'deepseek'],
    );
    assert.equal(h.calls[0].query, h.calls[1].query);
    assert.deepEqual(
      job.searchStats[0].paid_requests.map((r) => r.id),
      h.calls.map((c) => c.id),
    );
    assert.equal((await (await fetch(api + '/leads/real/list')).json()).leads[0].name, pine.name);
  });
});

test('错误档案归属和同网址的直接官网命中分别核验', async (t) => {
  const claim = profile(
    'fir',
    'Fir Screens Inc.',
    "Fir Screens Inc.'s official website is " + fir.url,
  );
  const h = isolation(t, (_, calls) => ({
    items:
      calls.length === 1
        ? [claim, direct(fir)]
        : [profile('birch', 'Birch LLC', "Birch Inc.'s official website is " + elm.url)],
  }));
  await h.open(async (api) => {
    const job = await settled(api, await start(api, 1, 2));
    assert.equal(job.inserted, 1);
    assert.deepEqual(
      job.rows.map((x) => x.result),
      ['review', 'inserted'],
    );
    assert.equal(h.calls.length, 1);
    assert.equal((await (await fetch(api + '/leads/real/list')).json()).leads[0].name, fir.name);
  });
});
const post = (url, body = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

test('百家仅获客任务跨批次、暂停重启沿用回退，双路额度耗尽后逐主体读回缺口', async (t) => {
  const startTime = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: startTime });
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  const h = isolation(t, async (call, calls) => {
    switch (calls.length) {
      case 1:
        return { items: [direct(pine)] };
      case 2:
        return { status: 402 };
      case 3:
        arrived.resolve();
        await release.promise;
        return { items: [direct(pine), direct(elm), direct(fir)] };
      case 4:
        return { status: 402 };
      case 5:
        return {
          items: [profile('maple', 'Maple LLC', "Maple Inc.'s official website is " + fir.url)],
        };
      case 6:
        return { items: [] };
      default:
        assert.fail('extra search');
    }
  });
  let id, revision;
  await h.open(async (api) => {
    id = await start(api, 100);
    await arrived.promise;
    const url = api + '/acquisition/jobs/' + id;
    t.mock.timers.setTime(startTime + 6 * 60 * 60 * 1000 + 1);
    try {
      const response = await post(url + '/pause');
      assert.equal(response.status, 200);
      revision = (await response.json()).sourceControlRevision;
    } finally {
      release.resolve();
    }
    const job = await settled(api, id);
    assert.equal(job.status, 'paused');
    assert.equal(job.manualPaused, true);
    assert.equal(job.inserted, 1);
    // Wait for the in-flight query to save the supplier receipts before shutdown.
    for (let i = 0; i < 200; i++) {
      const state = await (await fetch(url)).json();
      if (state.searchStats.at(-1).paid_requests?.length === 2) return;
      await delay(10);
    }
    assert.fail('missing fallback receipts');
  });
  await h.open(async (api) => {
    const url = api + '/acquisition/jobs/' + id;
    assert.equal((await post(url + '/resume', { sourceControlRevision: revision })).status, 200);
    const job = await settled(api, id);
    assert.deepEqual(
      [job.status, job.reason, job.target, job.inserted, job.remainingTarget, job.queued],
      ['partial', 'search_quota_exhausted', 100, 3, 97, 0],
    );
    assert.ok(job.batch.number >= 2);
    assert.deepEqual(
      h.calls.map((c) => c.provider),
      ['anysearch', 'anysearch', 'deepseek', 'deepseek'],
    );
    assert.equal(h.calls[1].query, h.calls[2].query);
    assert.notEqual(h.calls[2].query, h.calls[3].query);
    const ledger = job.searchStats.flatMap((s) => s.paid_requests);
    assert.deepEqual(
      ledger.map((r) => [r.id, r.upstream_request_id, r.http_status]),
      h.calls.map((c, i) => [c.id, 'vendor-' + c.id, [200, 402, 200, 402][i]]),
    );
    assert.equal(new Set(ledger.map((r) => r.id)).size, 4);
    assert.ok(job.searchStats.some((s) => s.duplicates > 0));
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    const ids = job.rows.filter((row) => row.inserted_new).map((row) => row.record_id);
    assert.deepEqual(ids.sort(), leads.map((l) => l.id).sort());
    assert.deepEqual(
      leads.map((l) => [l.name, l.website]).sort(),
      sites.map((s) => [s.name, originOf(s.url)]).sort(),
    );
    for (const s of sites) {
      const record = leads.find((l) => l.website === originOf(s.url));
      const { lead } = await (await fetch(api + '/leads/real/' + record.id)).json();
      assert.equal(lead.market, 'United States');
      assert.ok(
        lead.facts.some(
          (f) =>
            f.field === 'company_name' &&
            f.value === s.name &&
            f.source_url === s.url &&
            f.quote === evidenceText(s) &&
            f.snapshot_id,
        ),
      );
    }
    assert.equal(job.input.auto_first_touch, false);
    assert.equal(job.input.auto_follow_up, false);
    t.diagnostic(
      JSON.stringify({
        target: job.target,
        batches: job.batch.number,
        inserted: job.inserted,
        remaining: job.remainingTarget,
        duplicates: job.searchStats.reduce((a, s) => a + s.duplicates, 0),
        requests: ledger.map(({ provider, http_status }) => [provider, http_status]),
        unique: ids.length,
        outbound: 0,
      }),
    );
    // A fresh round starts with its own primary supplier, even in the same store.
    const nextId = await start(api, 1, 1, 'new-round');
    const next = await settled(api, nextId);
    assert.equal(h.calls.length, 6);
    assert.equal(h.calls[4].provider, 'anysearch');
    assert.deepEqual(
      [h.calls[5].provider, h.calls[5].query, next.inserted, next.review],
      ['deepseek', '"Maple LLC" United States official website', 0, 1],
    );
  });
});

test('同词回退应答丢失后仅凭原编号对账并处理返回候选', async (t) => {
  const h = isolation(t, (call, calls) => {
    if (calls.length === 1 || calls.length === 3) return { status: 402 };
    if (calls.length === 2) throw Error('response lost');
    assert.fail('uncertain paid request was resent');
  });
  let id;
  await h.open(async (api) => {
    id = await start(api, 100);
    const job = await settled(api, id);
    assert.equal(job.reason, 'paid_uncertain');
    assert.equal(job.inserted, 0);
    assert.deepEqual(
      h.calls.map((c) => c.provider),
      ['anysearch', 'deepseek', 'deepseek'],
    );
  });
  await h.open(async (api, native) => {
    const url = api + '/acquisition/jobs/' + id;
    assert.equal((await post(url + '/resume')).status, 409);
    const lookups = [];
    native.providers.web.reconcile = async ({ id }) => {
      lookups.push(id);
      return {
        status: 'completed',
        http_status: 200,
        upstream_request_id: 'restored-receipt',
        response: { results: [direct(elm)], usage: { credits: 1 } },
      };
    };
    assert.equal((await post(url + '/resume')).status, 200);
    const job = await settled(api, id);
    assert.deepEqual(
      [job.reason, job.inserted, job.remainingTarget],
      ['search_quota_exhausted', 1, 99],
    );
    assert.deepEqual(lookups, [h.calls[1].id]);
    assert.equal(h.calls.length, 3);
    const receipt = job.searchStats[0].paid_requests[1];
    assert.deepEqual(
      [receipt.status, receipt.http_status, receipt.upstream_request_id, receipt.usage],
      ['completed', 200, 'restored-receipt', { credits: 1 }],
    );
    assert.equal((await (await fetch(api + '/leads/real/list')).json()).leads[0].name, elm.name);
  });
});

test('原 AnySearch 请求迟到的 402 对账回执不再向已耗尽的 DeepSeek 派单', async (t) => {
  const h = isolation(t, (_, calls) => {
    if (calls.length === 1) throw Error('response lost');
    return { status: 402 };
  });
  await h.open(async (api, native) => {
    const id = await start(api, 100);
    const job = await settled(api, id);
    assert.equal(job.reason, 'paid_uncertain');
    native.providers.anySearch.reconcile = async ({ id }) => {
      assert.equal(id, h.calls[0].id);
      return { status: 'failed', http_status: 402, upstream_request_id: 'delayed-receipt' };
    };
    assert.equal((await post(api + '/acquisition/jobs/' + id + '/resume')).status, 200);
    const done = await settled(api, id);
    assert.equal(done.reason, 'search_quota_exhausted');
    const [receipt] = done.searchStats[0].paid_requests;
    assert.deepEqual([receipt.http_status, receipt.upstream_request_id], [402, 'delayed-receipt']);
    assert.equal(h.calls.length, 3);
  });
});

test('跨境主营、所在地未知和同站不同产品页从任务入口保存到正确档案', async (t) => {
  const other = { ...pine, url: pine.url + 'roller-blinds/?srsltid=sample' };
  const h = isolation(t, () => ({ items: [pine, elm, other, fir].map(direct) }), {
    country: (site) => (site === pine ? 'Australia' : null),
    fields: (site, evidence) =>
      site === fir ? { excluded_service_areas: [evidence('New Zealand')] } : {},
    text: (site) =>
      site.name +
      ' supplies made-to-measure roller blinds for building windows.' +
      (site === pine
        ? ' Our head office is in Australia.'
        : site === fir
          ? ' We do not ship to New Zealand.'
          : ''),
  });
  await h.open(async (api) => {
    const run = async (key) => settled(api, await start(api, 10, 4, key, 'New Zealand'));
    const check = async () => {
      const { leads } = await (await fetch(api + '/leads/real/list')).json();
      assert.deepEqual(leads.map((l) => [l.name, l.market]).sort(), [
        [elm.name, '待核实'],
        [pine.name, 'Australia'],
      ]);
      const p = leads.find((l) => l.name === pine.name);
      const { lead } = await (await fetch(api + '/leads/real/' + p.id)).json();
      assert.ok(lead.acquisitionSources.some((s) => s.source_url === other.url));
      assert.ok(lead.acquisitionSources.some((s) => s.source_url === pine.url));
      assert.ok(
        lead.acquisitionSources.every(
          (s) => s.target_market?.country === 'New Zealand' && s.target_market.status === 'unknown',
        ),
      );
    };
    const job = await run('intake-first');
    assert.equal(job.inserted, 2, JSON.stringify(job.rows.map((r) => [r.result, r.reason])));
    assert.deepEqual(
      job.rows.filter((r) => r.result === 'rejected').map((r) => [r.source_url, r.reason]),
      [[fir.url, '官网明确不服务本次目标市场']],
    );
    await check();
    assert.equal((await run('intake-repeat')).inserted, 0);
    await check();
  });
});

test('旧国家排除复查仍按主体属地区分中国相关地区及海外客户', async (t) => {
  const taipei = { name: 'Taipei Shade Supply', url: 'https://taipeishade.example.org/' };
  const kowloon = { name: 'Kowloon Shade Supply', url: 'https://kowloonshade.example.org/' };
  const macao = { name: 'Macao Shade Supply', url: 'https://macaoshade.example.org/' };
  const subjects = [pine, taipei, kowloon, macao, elm, fir];
  const places = new Map([
    [pine, ['Mainland China', 'Our headquarters are in China. We supply to New Zealand.']],
    [
      taipei,
      ['Taiwan', 'Our registered office is in Taipei, Taiwan, China. We supply to New Zealand.'],
    ],
    [kowloon, ['Hong Kong SAR, China', 'We are headquartered in Hong Kong SAR, China.']],
    [macao, ['Macau', 'Our head office is in Macau.']],
    [elm, ['Australia', 'Our head office is in Australia.']],
    [
      fir,
      [
        'Macao',
        'Supplier address: 3 Sample Road, Macao. The headquarters of our supplier is in Macao. We were previously based in Macao. We also ship to Hong Kong and Taiwan.',
      ],
    ],
  ]);
  const h = isolation(t, () => ({ items: subjects.map(direct) }), {
    sites: subjects,
    country: (site) => places.get(site)[0],
    text: (site) => evidenceText(site) + ' ' + places.get(site)[1],
    fields: (site, evidence) => {
      if (site === pine || site === taipei) return { service_areas: [evidence('New Zealand')] };
      if (site === fir)
        return {
          address: evidence({
            street: '3 Sample Road',
            city: 'Macao',
            country: 'Macao',
            region: null,
            postal_code: null,
          }),
        };
      return {};
    },
  });
  let id;
  await h.open(async (api) => {
    id = await start(api, 10, 6, 'create-history', 'New Zealand');
    const first = await settled(api, id);
    assert.deepEqual(
      subjects.map(({ url }) => first.rows.find(({ source_url }) => source_url === url)?.result),
      ['rejected', 'rejected', 'rejected', 'rejected', 'inserted', 'inserted'],
    );
  });

  const db = new DatabaseSync(h.env.BATCH_DB_PATH);
  const saved = JSON.parse(db.prepare('SELECT data FROM jobs WHERE id=?').get(id).data);
  saved.rows = subjects.map((site, index) => ({
    source_url: site.url,
    operation_id: 'legacy-' + index,
    result: 'rejected',
    reason: '官网所在国家与目标市场不符',
  }));
  db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(saved), id);
  db.close();
  // Use a fresh local customer scope so both overseas controls must pass a new write.
  h.env.LEAD_LIBRARY_DB_PATH = join(h.env.OUTREACH_DATA_DIR, 'recheck-leads.sqlite');
  await h.open(async (api) => {
    const request = async (path, init) => {
      const response = await fetch(new URL(api).origin + path, init);
      const data = await response.json();
      assert.ok(response.ok, JSON.stringify(data));
      return data;
    };
    const job = await request('/api/v1/acquisition/jobs/' + id);
    const manifest = { rows: recheckSample(job, true) };
    const report = await recheckRun(id, manifest, true, request);
    assert.deepEqual(
      report.rowCounts,
      { rejected: 4, inserted: 2 },
      JSON.stringify(report.outcomes),
    );
    for (const site of [pine, taipei, kowloon, macao]) {
      const result = report.outcomes.find(({ url }) => url === site.url);
      assert.equal(result?.reason, '经营主体位于中国大陆、香港、澳门或台湾，不在获客范围内');
    }
    assert.deepEqual(
      (await request('/api/v1/leads/real/list')).leads.map((l) => [l.name, l.market]).sort(),
      [
        [elm.name, 'Australia'],
        [fir.name, '待核实'],
      ],
    );
  });
});

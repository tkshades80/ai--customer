import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { withApp } from './helpers/http.mjs';
import { parseDirectoryImport, readDirectoryFiles } from '../src/pages/directoryPrototypeModel.ts';

// 企业官网入库后只保存根域（origin），断言用标准 URL origin 作为独立预期。
const originOf = (url) => new URL(url).origin;

const markets = [
  ['Australia', 'wsaa', 'Harbour', 'Coast'],
  ['United Kingdom', 'bbsa', 'North', 'Moor'],
  ['Canada', null, 'Lake', 'Pine'],
];
const expectedWebsites = {
  Australia: ['https://harbour.example.org/', 'https://coast.example.org/'],
  'United Kingdom': ['https://north.example.org/', 'https://moor.example.org/'],
  Canada: ['https://lake.example.org/', 'https://pine.example.org/'],
};
const sites = markets.flatMap(([country, id, ...names]) =>
  [...names, 'Travel ' + names[0]].map((name, index) => ({
    country,
    id,
    name: name + ' Limited',
    website: 'https://' + name.toLowerCase().replaceAll(' ', '-') + '.example.org/',
    quote:
      index < 2
        ? 'We supply custom roller blinds for residential windows and commercial buildings.'
        : 'We organise guided walking tours.',
    qualified: index < 2,
  })),
);
const sources = markets
  .filter(([, id]) => id)
  .map(([country, id]) => ({
    country,
    id,
    enabled: true,
    permission: 'approved',
    permission_reference: 'synthetic dataset created for this test',
    roles: ['retailer', 'retail_manufacturer'],
    products: ['roller blinds'],
    budget: 10,
    entries: sites
      .filter((s) => s.country === country)
      .reverse()
      .map((s) => ({ name: s.name, website: s.website, role: 'retailer', private: 'discard me' })),
  }));

async function run(
  t,
  country,
  configured = sources,
  {
    scheduled = false,
    target = 2,
    researchBudget,
    keywordSites = sites,
    product = 'roller blinds',
    pageset = sites,
    baselineSite,
    searchResults,
    publicPages = new Map(),
    embeddedPosts = new Map(),
    postQuotes = [],
    beforeRun,
    afterRun,
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'approved-directory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = join(dir, 'sources.json');
  writeFileSync(manifest, JSON.stringify({ sources: configured }));
  const env = {
    TAVILY_API_KEY: 'test',
    DEEPSEEK_API_KEY: 'test',
    DEEPSEEK_MODEL: 'fixture',
    ACQUISITION_DIRECTORY_FILE: manifest,
    BATCH_DB_PATH: join(dir, 'jobs.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(dir, 'leads.sqlite'),
  };
  const queries = [],
    calls = [];
  let seeding = Boolean(baselineSite);
  const fetchImpl = async (url, options) => {
    calls.push(url);
    if (url.startsWith('https://publish.twitter.com/oembed?')) {
      const params = new URL(url).searchParams;
      assert.equal(params.get('omit_script'), 'true');
      const post = embeddedPosts.get(params.get('url'));
      return post ? Response.json(post) : new Response(null, { status: 404 });
    }
    if (url.endsWith('/search')) {
      const { query } = JSON.parse(options.body);
      queries.push(query);
      return Response.json({
        results: searchResults
          ? searchResults(query)
          : (seeding ? [baselineSite] : keywordSites)
              .filter((s) => query.includes(s.country))
              .map((s) => ({ url: s.website, title: s.name })),
        usage: { credits: 1 },
      });
    }
    if (url.endsWith('/extract')) return Response.json({ results: [] });
    assert.equal(url, 'https://api.deepseek.com/responses');
    const {
      post,
      pages,
      evidence,
      candidate_url,
      sources: proof,
    } = JSON.parse(JSON.parse(options.body).input[1].content);
    let data;
    if (post) {
      const quote = postQuotes.find((quote) => post.includes(quote)) || '';
      data = { result: quote ? 'own_product' : 'unconfirmed', quote };
    } else if (proof)
      data = {
        result: 'relevant',
        sources: proof.map((x) => x.evidence_id ?? x.i),
        reason: '官网原文',
      };
    else {
      const siteUrl = candidate_url || (pages || evidence)[0]?.source_url;
      const s = pageset.find((s) => s.website === siteUrl);
      const identity = s.name + ' is a company based in ' + s.country + '.';
      const fact = (value, quote) => {
        if (!evidence) return { value, quote, source_url: s.website };
        const block = evidence.find(
          ({ source_url, text }) => source_url === s.website && text.includes(quote),
        );
        return block ? { value, evidence_id: block.evidence_id } : null;
      };
      const rollerBlinds = s.qualified ? fact('roller blinds', s.quote) : null;
      const rollerProducts = rollerBlinds
        ? [{ ...rollerBlinds, window_use: 'window_covering' }]
        : [];
      data = {
        company_name: fact(s.name, identity),
        entity_type: fact('business', identity),
        actual_country: fact(s.country, identity),
        products: rollerProducts,
        admission_facts: s.qualified ? [fact('complete_supply', s.quote)].filter(Boolean) : [],
        ...(s.manufactures ? { manufactured_products: rollerProducts } : {}),
      };
    }
    return Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify(data) }] }],
    });
  };
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl,
    readPage: async ({ href }) => {
      if (publicPages.has(href)) return { html: publicPages.get(href) };
      const s = pageset.find((s) => s.website === href);
      return {
        html: s
          ? '<p>' +
            s.name +
            ' is a company based in ' +
            s.country +
            '.</p><p>' +
            s.quote +
            '</p>' +
            (s.footer || '')
          : '',
      };
    },
    readScraplingPage: async () => ({ status: 'empty' }),
  });
  let outbound = 0;
  return await withApp(
    {
      env,
      fetchImpl,
      nativeImpl,
      outreachServiceFactory: () => {
        outbound++;
        throw Error('仅获客不得启动发送');
      },
    },
    async (origin) => {
      const api = origin + '/api/v1';
      const body = {
        country,
        product,
        query_mode: 'auto',
        target_count: target,
        ...(researchBudget !== undefined ? { research_budget: researchBudget } : {}),
        auto_first_touch: false,
      };
      const post = async (path, body, key = 'directory-isolation') => {
        const res = await fetch(api + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify(body),
        });
        const value = await res.json();
        assert.ok(res.ok, JSON.stringify(value));
        return value;
      };
      const readJob = async (id) => {
        for (let i = 0; i < 550; i++) {
          const job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
          if (job.status !== 'running') return job;
          await delay(10);
        }
        throw Error('隔离任务未结束');
      };
      await beforeRun?.({ api, body });
      if (seeding) {
        const prior = await post(
          '/acquisition/jobs',
          { ...body, product: 'blinds', target_count: 1 },
          'initial-library',
        );
        assert.equal((await readJob(prior.id)).inserted, 1);
        const initial = (await (await fetch(api + '/leads/real/list')).json()).leads;
        assert.deepEqual(
          initial.map((l) => l.website),
          [originOf(baselineSite.website)],
        );
        seeding = false;
      }
      let id;
      if (scheduled) {
        const plan = await post('/acquisition/schedules', {
          name: 'Approved directory',
          input: body,
          timing: {
            repeat: 'once',
            startDate: '2030-01-01',
            times: ['09:00'],
            timezone: 'Asia/Shanghai',
          },
        });
        t.mock.timers.tick(15000);
        id = (await (await fetch(api + '/acquisition/schedules')).json()).schedules.find(
          (p) => p.id === plan.id,
        ).lastJobId;
      } else ({ id } = await post('/acquisition/jobs', body));
      const job = await readJob(id);
      const leads = (await (await fetch(api + '/leads/real/list')).json()).leads;
      const details = await Promise.all(
        leads.map(async (l) => (await (await fetch(api + '/leads/real/' + l.id)).json()).lead),
      );
      await afterRun?.({ job, api, post, details });
      assert.equal(outbound, 0);
      return { job, leads, details, queries, calls };
    },
  );
}

for (const [country, id] of markets.slice(0, 2))
  test(country + ' 仅使用本国获准名录，独立官网核实后写入并读回', async (t) => {
    const { job, leads, details, queries } = await run(t, country, sources, {
      target: 3,
      researchBudget: 3,
    });
    assert.equal(job.rows.length, 3);
    assert.equal(job.inserted, 2);
    assert.deepEqual(
      queries.filter((query) => !query.startsWith('site:')),
      [],
    );
    assert.deepEqual(
      leads.map((l) => l.website).sort(),
      expectedWebsites[country].map(originOf).toSorted(),
    );
    assert.equal(
      job.rows.filter((r) => r.result === 'review' || r.result === 'rejected').length,
      1,
    );
    assert.deepEqual(
      job.searchStats.map((m) => m.directory_id),
      [id],
    );
    assert.ok(
      details.every((l) => l.acquisitionSources.some((source) => source.directory_id === id)),
    );
    assert.ok(!JSON.stringify(job).includes('discard me'));
  });

test('待授权、目录故障、名额耗尽和无配置市场各自回退关键词', async (t) => {
  for (const [country, config, expected] of [
    ['Australia', [{ ...sources[0], permission: 'pending' }], 'absent'],
    ['United Kingdom', [{ ...sources[1], entries: null }], 'failed'],
    ['Australia', [{ ...sources[0], budget: 1 }], 'completed'],
    ['Canada', sources, 'absent'],
  ]) {
    const { job, leads, queries } = await run(t, country, config);
    assert.deepEqual(
      leads.map((l) => l.website).sort(),
      expectedWebsites[country].map(originOf).toSorted(),
    );
    const discoveryQueries = queries.filter((query) => !query.startsWith('site:'));
    assert.ok(discoveryQueries.length > 0 && discoveryQueries.every((q) => q.includes(country)));
    const directory = job.searchStats.find((m) => m.directory_id);
    assert.equal(directory?.status || 'absent', expected);
  }
});

test('错绑名录候选待核实，同网址独立关键词命中仍按实际企业核实', async (t) => {
  const [harbour, coast] = sites;
  const config = [
    {
      ...sources[0],
      entries: [
        { name: 'Unrelated Travel', website: harbour.website, role: 'retailer' },
        { name: coast.name, website: coast.website, role: 'retailer' },
        { name: 'No Site Ltd', role: 'retailer' },
      ],
    },
  ];
  const { job, leads, details } = await run(t, 'Australia', config);
  assert.deepEqual(
    leads.map((l) => l.website).sort(),
    [originOf(harbour.website), originOf(coast.website)].sort(),
  );
  assert.ok(job.rows.some((r) => r.result === 'review' && r.directory_name === 'Unrelated Travel'));
  assert.ok(
    job.rows.some((r) => r.name === 'No Site Ltd' && r.result === 'review'),
    JSON.stringify(job.rows),
  );
  assert.equal(
    details.find((l) => l.name === harbour.name).acquisitionSources[0].source_kind,
    'web',
  );
  assert.equal(job.inserted, 2);
});

test('所有国家的定时任务按实际子市场路由，缺少名录的国家仍执行关键词', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2030-01-01T00:59:50Z') });
  const { job, leads } = await run(t, 'worldwide', sources, { scheduled: true, target: 6 });
  assert.deepEqual(
    leads.map((l) => l.website).sort(),
    Object.values(expectedWebsites).flat().map(originOf).sort(),
  );
  assert.deepEqual(
    job.searchStats
      .filter((m) => m.directory_id)
      .map((m) => [m.country, m.directory_id])
      .sort(),
    [
      ['Australia', 'wsaa'],
      ['United Kingdom', 'bbsa'],
    ],
  );
  assert.ok(job.searchStats.some((m) => m.country === 'Canada' && !m.directory_id));
  assert.ok(job.searchStats.every((m) => m.country !== 'China'));
});

test('澳洲品牌展厅按名称与城市定位独立主体，跨门店与其他渠道重复只写一次', async (t) => {
  const { brandPilotEntries } = await import('../scripts/acquisition-brand-pilot.mjs');
  const retailer = {
    country: 'Australia',
    name: 'River Coverings Pty Ltd',
    cities: ['Brighton', 'Preston'],
    website: 'https://river.example.org/',
    qualified: true,
    quote:
      'We supply custom roller blinds for building windows from multiple brands and our own River series.',
  };
  const workshop = {
    country: 'Australia',
    name: 'Fern Works Pty Ltd',
    cities: ['Geelong'],
    website: 'https://fern.example.org/',
    qualified: true,
    manufactures: true,
    quote:
      'In our Geelong workshop we manufacture and supply custom roller blinds for building windows.',
  };
  const coast = {
    ...retailer,
    name: 'Inlet Blinds Pty Ltd',
    cities: ['Adelaide'],
    website: 'https://inlet.example.org/',
    quote: 'We supply custom roller blinds for commercial windows.',
  };
  const travel = {
    ...retailer,
    name: 'River Coverings Pty Ltd',
    cities: ['Perth'],
    website: 'https://walking.example.org/',
    qualified: false,
    quote: 'We offer walking tours.',
  };
  const pageset = [retailer, workshop, coast, travel];
  const ledger = JSON.parse(
    readFileSync(
      new URL('./fixtures/acquisition-synthetic-showrooms.json', import.meta.url),
      'utf8',
    ),
  );
  const stores = ledger.map(({ name, city, source_url }) => ({ name, city, source_url }));
  const entries = brandPilotEntries(stores, pageset);
  assert.deepEqual(
    entries.map((e) => e.website ?? null),
    ledger.map((s) => s.verified_website),
  );
  assert.deepEqual(
    entries.map(({ city, source_url }) => [city, source_url]),
    stores.map((s) => [s.city, s.source_url]),
  );
  assert.deepEqual(
    entries.map((e) => e.website),
    [retailer.website, retailer.website, workshop.website, travel.website, undefined],
  );
  const brand = { ...sources[0], id: 'synthetic-showrooms', entries };
  const directory = {
    ...sources[0],
    entries: [retailer, coast].map((s) => ({ name: s.name, website: s.website, role: 'retailer' })),
  };
  for (const [label, config, keywordSites, wanted] of [
    ['brand', [brand], [], [retailer, workshop]],
    ['wsaa', [directory], [], [retailer, coast]],
    ['keyword', [], [retailer, coast], [retailer, coast]],
    ['joint', [brand, directory], [retailer, coast], [retailer, workshop, coast]],
  ]) {
    const start = performance.now();
    const { job, leads, details, calls } = await run(t, 'Australia', config, {
      target: 4,
      keywordSites,
      pageset,
    });
    assert.deepEqual(
      leads.map((l) => l.website).sort(),
      wanted.map((s) => originOf(s.website)).sort(),
    );
    assert.equal(job.inserted, wanted.length);
    if (config.includes(brand)) {
      assert.ok(
        job.rows.some(
          (r) => r.name === workshop.name && r.result === 'review' && r.reason.includes('官网'),
        ),
        JSON.stringify(job.rows),
      );
      assert.ok(job.searchStats.some((m) => m.directory_id === brand.id && m.duplicates >= 1));
      for (const s of [workshop, retailer]) {
        const d = details.find((l) => l.website === originOf(s.website));
        assert.ok(JSON.stringify(d).includes(s.quote), '缺少独立官网供货引文');
      }
    }
    t.diagnostic(
      JSON.stringify({
        label,
        inserted: job.inserted,
        review: job.rows.filter((r) => r.result === 'review').length,
        elapsedMs: Math.round(performance.now() - start),
        peakNodeKiB: process.resourceUsage().maxRSS,
        fixtureModelCalls: calls.filter((c) => c.endsWith('/responses')).length,
      }),
    );
  }
});

test('已有客户跨名录与关键词保留原档案，跨国条目归属独立官网所在市场', async (t) => {
  const [harbour, coast, , north] = sites;
  const config = [
    {
      ...sources[0],
      entries: [harbour, coast, north].map((s) => ({
        name: s.name,
        website: s.website,
        role: 'retailer',
      })),
    },
  ];
  const local = await run(t, 'Australia', config, {
    baselineSite: harbour,
    keywordSites: [],
    target: 2,
  });
  assert.deepEqual(
    local.leads.map((l) => l.website).sort(),
    [originOf(harbour.website), originOf(coast.website), originOf(north.website)].sort(),
  );
  assert.equal(local.job.inserted, 2);
  const global = await run(t, 'worldwide', config, { keywordSites: [], target: 3 });
  assert.equal(global.job.inserted, 3);
  assert.equal(
    global.details.find((l) => l.website === originOf(north.website)).market,
    'United Kingdom',
  );
});

test('产品帖按官网账号与原文核实，原帖在客户档案、重复命中和待核实记录中可追溯', async (t) => {
  const [harbour, coast] = sites;
  const ig = 'https://www.instagram.com/';
  const fb = 'https://www.facebook.com/';
  const postA = ig + 'p/Harbour1',
    duplicate = ig + 'p/Harbour2',
    noSite = ig + 'p/NoSite',
    impostor = ig + 'p/Impostor',
    postB = fb + 'coast/posts/our-window-coverings/123',
    noAuthor = ig + 'p/NoAuthor',
    shared = fb + 'coast/posts/456';
  const a = 'Discover our custom roller blinds.',
    b = 'We manufacture roller blinds for your home.';
  const desc = (caption) =>
    '<meta property="og:description" content="' + caption.replaceAll('"', '&quot;') + '">';
  const instagram = (handle, caption) =>
    desc('5 likes - ' + handle + ' on November 10: "' + caption + '"');
  const publicPages = new Map([
    [postA, instagram('harbour', a)],
    [duplicate, instagram('harbour', a)],
    [ig + 'harbour', '<a href="' + harbour.website + '">Website</a>'],
    [noSite, instagram('noweb', a)],
    [noAuthor, desc('roller blinds posted yesterday')],
    [impostor, instagram('other', a + ' ' + harbour.website)],
    [postB, desc(b)],
    [shared, desc('Reposting another maker’s roller blinds. ' + coast.website)],
  ]);
  const pageset = [harbour, coast].map((s, i) => ({
    ...s,
    footer: '<a href="' + [ig + 'harbour', fb + 'coast'][i] + '">Follow us</a>',
  }));
  const searchResults = (q) => {
    if (q.includes('official website') && q.includes('"coast"'))
      return [{ url: coast.website, title: coast.name }];
    const urls = q.includes('site:instagram')
      ? [postA, duplicate, noSite, noAuthor, impostor]
      : q.includes('site:facebook')
        ? [shared, postB, fb + 'coast/posts/123']
        : [];
    return urls.map((url) => ({ url, title: 'roller blinds' }));
  };
  const { job, leads, details, queries } = await run(t, 'Australia', [], {
    pageset,
    searchResults,
    publicPages,
    postQuotes: [a, b],
    afterRun: async ({ job, api, post, details }) => {
      // The original post becomes public after discovery. A reviewer provides the independently verified site.
      publicPages.set(noAuthor, instagram('harbour', a));
      const index = job.rows.findIndex((row) => row.social_post?.url === noAuthor);
      const path = '/acquisition/jobs/' + job.id + '/reviews/' + index;
      const body = { source_url: harbour.website, actor: '测试核实员' };
      const first = await post(path, body, 'social-review-retry');
      const retry = await post(path, body, 'social-review-retry');
      assert.equal(first.resolution.status, 'duplicate');
      assert.equal(first.resolution.operation_id, retry.resolution.operation_id);
      const id = details.find((l) => l.website === originOf(harbour.website)).id;
      const updated = (await (await fetch(api + '/leads/real/' + id + '?local=1')).json()).lead;
      assert.deepEqual(updated.socialPostUrls, [noAuthor, postA, duplicate].sort());
    },
  });
  assert.equal(job.inserted, 2, JSON.stringify(job.rows));
  assert.deepEqual(
    leads.map((l) => l.website).sort(),
    [originOf(harbour.website), originOf(coast.website)].sort(),
  );
  for (const [site, posts] of [
    [harbour, [postA, duplicate]],
    [coast, [fb + 'coast/posts/123']],
  ]) {
    const lead = details.find((l) => l.website === originOf(site.website));
    assert.deepEqual(lead.socialPostUrls, posts.toSorted());
    assert.deepEqual(
      lead.acquisitionSources.map((s) => s.social_post.url).sort(),
      posts.toSorted(),
    );
  }
  assert.ok(queries.some((q) => q.includes('"coast"') && q.includes('official website')));
  assert.deepEqual(
    job.rows
      .filter((r) => r.result === 'review')
      .map((r) => r.social_post.url)
      .sort(),
    [noSite, noAuthor, impostor, shared].sort(),
  );
  assert.equal(job.rows.filter((r) => r.result === 'duplicate').length, 1);
});

test('LinkedIn 产品帖只采纳原帖绑定的公司作者，个人账号和无关账号链接待核实', async () => {
  const { socialPermalink, discoverSocialPost, confirmsPostAccount } = await import(
    '../server/social-posts.mjs'
  );
  const url = 'https://www.linkedin.com/posts/test-company_new-product-123';
  const company = 'https://www.linkedin.com/company/harbour';
  const site = 'https://harbour.example.org/';
  for (const author of [company, 'https://www.linkedin.com/in/harbour']) {
    const data = {
      '@type': 'SocialMediaPosting',
      url,
      author: { url: author },
      articleBody: 'We offer our own roller blinds. ' + site,
    };
    const found = await discoverSocialPost({}, socialPermalink(url + '?trackingId=1'), {
      qualify: (v) => v === site,
      readPage: async () => ({
        html: '<script type="application/ld+json">' + JSON.stringify(data) + '</script>',
      }),
    });
    if (author === company) {
      assert.equal(found.candidate.source_url, site);
      assert.deepEqual(found.candidate.social_post, {
        url,
        account_url: company,
        text: data.articleBody,
      });
    } else assert.equal(found.review.social_post.url, url);
  }
  assert.equal(
    confirmsPostAccount(
      [
        {
          url: company,
          method: 'website_link',
          quote: '<a href="' + company + '/posts">Posts</a>',
        },
      ],
      company,
    ),
    false,
  );
  assert.equal(
    confirmsPostAccount(
      [{ url: company, method: 'json_ld', quote: JSON.stringify({ sameAs: [company] }) }],
      company,
    ),
    true,
  );
});

test('公开原帖的规范化跳转可读取，跳至登录页或另一条帖子保留原帖待核实', async () => {
  const { socialPermalink, discoverSocialPost } = await import('../server/social-posts.mjs');
  const url = 'https://www.instagram.com/p/Roller1';
  for (const redirect of ['/harbour/p/Roller1/', '/accounts/login/', '/harbour/p/Roller2/']) {
    const reads = [];
    const found = await discoverSocialPost({ title: '产品帖' }, socialPermalink(url), {
      qualify: () => true,
      readPage: async (u) => {
        reads.push(u.pathname);
        return reads.length === 1
          ? { redirect }
          : {
              html: '<meta property="og:description" content="harbour on Monday: &quot;Our roller blinds. https://harbour.example.org/&quot;">',
            };
      },
    });
    if (redirect.endsWith('/Roller1/')) {
      assert.equal(reads.length, 2);
      assert.equal(found.candidate.social_post.url, url);
    } else {
      assert.equal(reads.length, 1);
      assert.equal(found.review.social_post.url, url);
    }
  }
});

test('X 短链别名和 Facebook 群组原帖经过官网核实，发布者证据不符保留待核实', async (t) => {
  const [harbour, coast] = sites;
  const x = 'https://x.com/harbour/status/41001';
  const xAlias = 'https://twitter.com/Harbour/status/41001';
  const badX = 'https://x.com/harbour/status/41002';
  const facebook = 'https://www.facebook.com/groups/commercial-windows/posts/52001';
  const missingAuthor = 'https://www.facebook.com/groups/commercial-windows/posts/52002';
  const xQuote = 'Our new roller blinds are available.';
  const facebookQuote = 'We supply custom roller blinds.';
  const embed = (url, account) => ({
    url,
    author_url: 'https://twitter.com/' + account,
    html:
      '<blockquote class="twitter-tweet"><p lang="en">' +
      xQuote +
      ' ' +
      harbour.website +
      '</p><a href="' +
      url +
      '">Published</a></blockquote>',
  });
  const publicPages = new Map([
    [
      facebook,
      '<script type="application/ld+json">' +
        JSON.stringify({
          '@type': 'DiscussionForumPosting',
          url: facebook,
          author: { url: 'https://www.facebook.com/coast' },
          articleBody: facebookQuote + ' ' + coast.website,
        }) +
        '</script>',
    ],
  ]);
  const { job, details } = await run(t, 'Australia', [], {
    pageset: [
      { ...harbour, footer: '<a href="https://twitter.com/Harbour">X</a>' },
      { ...coast, footer: '<a href="https://www.facebook.com/coast">Facebook</a>' },
    ],
    publicPages,
    embeddedPosts: new Map([
      [x, embed(xAlias, 'Harbour')],
      [badX, embed(badX, 'someone_else')],
    ]),
    postQuotes: [xQuote, facebookQuote],
    searchResults: (query) => {
      const urls = query.startsWith('site:facebook.com')
        ? [missingAuthor, facebook]
        : query.startsWith('site:x.com')
          ? [badX, x, xAlias]
          : [];
      return urls.map((url) => ({ url }));
    },
  });
  assert.equal(job.inserted, 2);
  assert.deepEqual(
    details.find(({ website }) => website === originOf(harbour.website)).socialPostUrls,
    [x],
  );
  assert.deepEqual(
    details.find(({ website }) => website === originOf(coast.website)).socialPostUrls,
    [facebook],
  );
  assert.deepEqual(
    [
      ...new Set(job.rows.filter((r) => r.result === 'review').map((r) => r.social_post.url)),
    ].sort(),
    [missingAuthor, badX].sort(),
  );
  assert.ok(job.searchStats.every((m) => !m.filteredSources.length));
});

test('正常获客轮次从三家平台的企业主页找到官网，跨平台同一企业只新增一次', async (t) => {
  const [harbour, coast] = sites;
  const instagram = 'https://www.instagram.com/harbour_blinds';
  const facebook = 'https://www.facebook.com/harbourblinds';
  const linkedin = 'https://www.linkedin.com/company/coast-blinds';
  const missing = 'https://www.instagram.com/no_customer_site';
  const conflict = 'https://www.facebook.com/unrelatedblinds';
  const ambiguous = 'https://www.linkedin.com/company/same-name-blinds';
  const person = 'https://www.linkedin.com/in/individual-example';
  const page = (url, extra = '') => '<meta property="og:url" content="' + url + '">' + extra;
  const official = (url) =>
    '<a data-tracking-control-name="about_website" href="' + url + '">Website</a>';
  const publicPages = new Map([
    [instagram, page(instagram, official(harbour.website))],
    [
      facebook,
      page(
        facebook,
        '<a href="https://l.facebook.com/l.php?u=' +
          encodeURIComponent(harbour.website) +
          '">Harbour</a>',
      ),
    ],
    [linkedin, page(linkedin)],
    [missing, page(missing, '<a href="' + coast.website + '">Partner</a>')],
    [conflict, page(conflict, official(coast.website))],
    [ambiguous, page(ambiguous, official(coast.website) + official(harbour.website))],
  ]);
  const { job, leads, details, queries } = await run(t, 'Australia', [], {
    pageset: [
      {
        ...harbour,
        footer: '<a href="' + instagram + '">Instagram</a><a href="' + facebook + '">Facebook</a>',
      },
      { ...coast, footer: '<a href="' + linkedin + '">LinkedIn</a>' },
    ],
    publicPages,
    searchResults: (query) => {
      if (query === '"coast-blinds" Australia official website')
        return [
          { url: 'https://www.crunchbase.com/organization/coast-blinds' },
          { url: 'https://abr.business.gov.au/AbnHistory/View?id=12345' },
          { url: coast.website, title: coast.name },
        ];
      const urls = query.startsWith('site:instagram.com ')
        ? [missing, instagram, instagram.toUpperCase().replace('HTTPS:', 'https:')]
        : query.startsWith('site:facebook.com ') && !query.includes('inurl:posts')
          ? [facebook + '/posts/our-showroom/125', facebook + '/about', conflict]
          : query.startsWith('site:linkedin.com/company/')
            ? [person, ambiguous, linkedin.replace('www.', 'au.') + '/about']
            : [];
      return urls.map((url) => ({ url }));
    },
  });
  assert.equal(job.status, 'completed');
  assert.equal(job.inserted, 2);
  assert.deepEqual(
    leads.map(({ website }) => website).sort(),
    [originOf(coast.website), originOf(harbour.website)].sort(),
  );
  assert.deepEqual(
    details.find(({ website }) => website === originOf(harbour.website)).socialProfileUrls,
    [facebook, instagram],
  );
  assert.deepEqual(
    details.find(({ website }) => website === originOf(coast.website)).socialProfileUrls,
    [linkedin],
  );
  const observed = details
    .flatMap(({ acquisitionSources }) => acquisitionSources)
    .filter((row) => row.social_profile_url);
  assert.deepEqual(
    observed.map(({ social_profile_url }) => social_profile_url).sort(),
    [facebook, instagram, linkedin].sort(),
  );
  assert.ok(
    job.rows.some((row) => row.social_profile_url === facebook && row.result === 'duplicate'),
  );
  assert.deepEqual(
    job.rows
      .filter(({ result }) => result === 'review')
      .map(({ social_profile_url }) => social_profile_url)
      .sort(),
    [missing, conflict, ambiguous].sort(),
  );
  assert.ok(
    job.searchStats.some(({ filteredSources }) =>
      filteredSources.some(({ domain }) => domain === 'linkedin.com'),
    ),
  );
  assert.ok(queries.includes('"coast-blinds" Australia official website'));
  assert.ok(job.searchStats.some(({ source_kind }) => source_kind === 'social_profile'));
});

test('无匹配社媒主页时，正常获客任务保持零新增和零待核实', async (t) => {
  const { job, leads } = await run(t, 'Canada', [], { target: 1, searchResults: () => [] });
  assert.equal(job.inserted, 0);
  assert.equal(job.review, 0);
  assert.deepEqual(leads, []);
  assert.ok(job.searchStats.some(({ source_kind }) => source_kind === 'social_profile'));
});

test('立即轮次和定时轮次应用已保存的平台设置，默认社媒和其他企业继续处理', async (t) => {
  for (const scheduled of [false, true]) {
    await t.test(scheduled ? '定时轮次' : '立即轮次', async (caseTest) => {
      if (scheduled)
        caseTest.mock.timers.enable({
          apis: ['Date', 'setInterval'],
          now: new Date('2030-01-01T00:59:50Z'),
        });
      const [harbour, coast] = sites;
      const instagram = 'https://www.instagram.com/p/Kept1';
      const facebook = 'https://www.facebook.com/blocked/posts/1';
      const caption = 'We supply roller blinds.';
      const { job, leads, queries } = await run(caseTest, 'Australia', [], {
        scheduled,
        target: 1,
        pageset: [{ ...coast, footer: '<a href="https://www.instagram.com/coast">Instagram</a>' }],
        postQuotes: [caption],
        publicPages: new Map([
          [
            instagram,
            '<meta property="og:description" content="coast on Monday: &quot;' +
              caption +
              ' ' +
              coast.website +
              '&quot;">',
          ],
        ]),
        searchResults: (query) =>
          query.startsWith('site:instagram.com')
            ? [{ url: instagram }]
            : [{ url: 'https://catalog.harbour.example.org/' }, { url: facebook }],
        beforeRun: async ({ api, body }) => {
          const url = api + '/acquisition/platform-filters';
          const initial = await (await fetch(url)).json();
          assert.deepEqual(initial.disabledPostPlatforms, []);
          const response = await fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              revision: initial.revision,
              disabledPostPlatforms: ['facebook'],
              domainRules: [
                {
                  domain: new URL(harbour.website).hostname,
                  scope: 'website',
                  subdomains: true,
                  active: true,
                },
                { domain: 'instagram.com', scope: 'website', subdomains: true, active: true },
              ],
            }),
          });
          assert.equal(response.status, 200);
          const preview = await (
            await fetch(api + '/acquisition/search-preview', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            })
          ).json();
          assert.ok(preview.queries.some(({ query }) => query.startsWith('site:x.com')));
          assert.ok(preview.queries.some(({ query }) => query.startsWith('site:instagram.com')));
          assert.ok(preview.queries.every(({ query }) => !query.startsWith('site:facebook.com')));
        },
      });
      assert.deepEqual(
        leads.map(({ website }) => website),
        [originOf(coast.website)],
      );
      assert.ok(queries.every((query) => !query.startsWith('site:facebook.com')));
      assert.deepEqual(
        job.searchStats[0].filteredSources.toSorted((a, b) => a.domain.localeCompare(b.domain)),
        [
          { domain: 'catalog.harbour.example.org', reason: '平台过滤设置' },
          { domain: 'facebook.com', reason: '平台过滤设置' },
        ],
      );
      assert.equal(job.rows.find((r) => r.result === 'inserted').social_post.url, instagram);
    });
  }
});

test('前端导入 CSV 和 JSON 预览复用授权校验并拒绝重复编号', () => {
  const csv = [
    'id,name,country,products,permission,permission_reference,enabled,budget,company,website,role',
    'front-test,"卷帘, 示例",Australia,roller blinds,pending,,false,20,"Example ""Shade""",https://example.org,retailer',
    'front-test,"卷帘, 示例",Australia,roller blinds,pending,,false,20,Another Shade,,retailer',
  ].join('\r\n');
  const expected = [
    {
      id: 'front-test',
      name: '卷帘, 示例',
      country: 'Australia',
      products: ['roller blinds'],
      permission: 'pending',
      permission_reference: '',
      enabled: false,
      budget: 20,
      entries: [
        { name: 'Example "Shade"', website: 'https://example.org', role: 'retailer' },
        { name: 'Another Shade', website: '', role: 'retailer' },
      ],
    },
  ];
  for (const entries of [[], undefined]) {
    assert.throws(
      () => parseDirectoryImport('empty.json', JSON.stringify([{ ...expected[0], entries }]), []),
      /至少需要一家客户/,
    );
  }
  assert.throws(
    () =>
      parseDirectoryImport(
        'empty.csv',
        csv.split('\r\n')[0] + '\nempty,示例,Australia,roller blinds,pending,,false,10,,,',
        [],
      ),
    /至少需要一家客户/,
  );
  assert.deepEqual(parseDirectoryImport('fixture.csv', '\uFEFF' + csv, []), expected);
  assert.deepEqual(
    parseDirectoryImport('fixture.json', JSON.stringify({ sources: expected }), []),
    expected,
  );
  assert.throws(() => parseDirectoryImport('fixture.csv', csv, expected), /编号 front-test 已存在/);
  assert.throws(
    () =>
      parseDirectoryImport(
        'fixture.json',
        JSON.stringify([{ ...expected[0], permission: 'approved' }]),
        [],
      ),
    /须填写授权依据/,
  );
  assert.throws(
    () =>
      parseDirectoryImport(
        'fixture.json',
        JSON.stringify([
          {
            ...expected[0],
            entries: [{ ...expected[0].entries[0], website: 'http://example.org' }],
          },
        ]),
        [],
      ),
    /有效的 HTTPS 官网/,
  );
});

test('前端读取运行时 sources 格式时，缺可选名称的名录沿用编号', () => {
  const entries = [
    { name: 'Australia Blinds', role: 'retailer', website: 'https://au.example.org/' },
    { name: 'Britain Blinds', role: 'retailer', website: 'https://gb.example.org/' },
  ];
  const sources = ['Australia', 'United Kingdom'].map((country, index) => ({
    id: index ? 'britain-list' : 'australia-list',
    country,
    products: ['roller blinds'],
    roles: ['retailer'],
    permission: 'approved',
    permission_reference: 'fixture',
    enabled: true,
    budget: 2,
    entries: [entries[index]],
  }));
  assert.deepEqual(
    parseDirectoryImport('sources.json', JSON.stringify({ sources }), []).map(
      ({ name, entries }) => ({ name, entries }),
    ),
    sources.map(({ id, entries }) => ({ name: id, entries })),
  );
  assert.throws(
    () =>
      parseDirectoryImport(
        'sources.json',
        JSON.stringify({ sources: [{ ...sources[0], name: ' ' }] }),
        [],
      ),
    /名录名称/,
  );
});

test('前端按名录编号归集 CSV 条目并按各自授权状态启用', () => {
  const csv = [
    'id,name,country,products,permission,permission_reference,enabled,budget,company,website,role',
    'au-sample,澳洲卷帘,Australia,roller blinds,approved,演示授权,true,12,Coast,,retailer',
    'uk-sample,英国轨道,United Kingdom,curtain tracks,pending,,false,4,London,,retailer',
    'au-sample,澳洲卷帘,Australia,roller blinds,approved,演示授权,true,12,West,,retailer',
  ].join('\n');
  const entries = parseDirectoryImport('markets.csv', csv, []);
  assert.deepEqual(
    entries.map((item) => [
      item.id,
      item.country,
      item.enabled,
      item.entries.map(({ name }) => name),
    ]),
    [
      ['au-sample', 'Australia', true, ['Coast', 'West']],
      ['uk-sample', 'United Kingdom', false, ['London']],
    ],
  );
  assert.deepEqual(
    entries.filter(({ country }) => country === 'United States'),
    [],
  );
  assert.throws(
    () => parseDirectoryImport('missing.csv', 'id,name\na,Example', []),
    /CSV 表头须包含/,
  );
});

test('前端批量导入普通名单按文件保存全部客户，整批失败时保留原数据', async () => {
  const companies = Array.from({ length: 235 }, (_, i) => ({
    name: '客户 ' + i,
    role: '经销商',
    website: '',
  }));
  const a = new File([JSON.stringify(companies)], '展会名单.json');
  const b = new File(['公司名称,官网\n示例供应商,https://example.org'], '供应商.csv');
  const invalid = new File(['name\n'], '空文件.csv');
  const items = await readDirectoryFiles([a, b], []);
  assert.deepEqual(
    items.map(({ name, sourceFile, country, products, enabled }) => [
      name,
      sourceFile,
      country,
      products,
      enabled,
    ]),
    [
      ['展会名单', '展会名单.json', '', [], false],
      ['供应商', '供应商.csv', '', [], false],
    ],
  );
  assert.deepEqual(items[0].entries, companies);
  assert.deepEqual(items[1].entries, [
    { name: '示例供应商', role: '', website: 'https://example.org' },
  ]);
  const previous = [items[1]];
  await assert.rejects(readDirectoryFiles([a, invalid], previous), /空文件.csv.*至少需要一家客户/);
  assert.deepEqual(previous, [items[1]]);
  await assert.rejects(readDirectoryFiles([a, a], []), /重复/);
  await assert.rejects(
    readDirectoryFiles([new File([await a.text()], '改名.json')], items),
    /已导入/,
  );
});

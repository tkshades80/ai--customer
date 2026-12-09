import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NativeAcquisition, selectWebsiteCandidates } from '../server/native-acquisition.mjs';
import { verifyCompanyIdentity } from '../server/company-identity.mjs';

const env = {
  TAVILY_API_KEY: 'fixture-search',
  DEEPSEEK_API_KEY: 'fixture-model',
  FEISHU_APP_ID: 'fixture-app',
  FEISHU_APP_SECRET: 'fixture-secret',
  FEISHU_APP_TOKEN: 'fixture-table',
  FEISHU_TABLE_ID: 'fixture-id',
};

test('美国企业档案的明确官网进入核验，其他主体和不明确的链接保留原来源', async () => {
  const records = [
    ['Bay Shade', "Answer: Bay Shade's official website is https://bayshade.example.org"],
    [
      'Elm Drapery - Profile',
      'Elm Drapery can be found on their website at elmdrapery.example.org, and LinkedIn.',
    ],
    ['Fir Blinds', "Another Seller's official website is https://otherseller.example.org"],
    [
      'Oak Curtains',
      "Oak Curtains's official website is https://one.example.org\nOak Curtains's official website is https://two.example.org",
    ],
    ['Pine Shades', "Pine Shades's official website is https://www.linkedin.com"],
    [
      'Ash Shades',
      "Ash Shades's official website is https://ash.example.org/us\nOr https://ash.example.org/us?company=other",
    ],
    [
      'Birch LLC',
      "Birch LLC's official website is https://birch.example.org, but this is no longer correct.",
    ],
  ].map(([title, content], i) => ({
    title,
    content,
    url: 'https://profiles.example.org/company/' + i,
  }));
  const service = new NativeAcquisition({
    env,
    feishu: { records: async () => [] },
    providers: { web: { search: async () => ({ results: records }) } },
  });
  try {
    for (const country of ['United States', 'Canada']) {
      const result = await service.discover(
        { country, product: 'window shades' },
        { query: 'commercial shades' },
        [],
        { identityVersion: 'registered-operator-v1' },
      );
      const urls = records.map((row) => row.url);
      if (country === 'United States') {
        urls.splice(0, 2, 'https://bayshade.example.org/', 'https://elmdrapery.example.org/');
        assert.deepEqual(
          result.candidates.slice(0, 2).map((row) => row.discovery_profile_url),
          records.slice(0, 2).map((row) => row.url),
        );
      }
      assert.deepEqual(
        result.candidates.map((row) => row.source_url),
        urls,
      );
    }
    const direct = 'https://independent.example.org/';
    records.push({ url: direct, title: 'Independent window shades supplier' });
    const filter = async (scope, domain = 'profiles.example.org') =>
      service.discover(
        { country: 'United States', product: 'window shades' },
        { query: 'commercial shades' },
        [],
        {
          identityVersion: 'registered-operator-v1',
          platformFilters: {
            disabledPostPlatforms: [],
            domainRules: [{ domain, scope, subdomains: true, active: true }],
          },
        },
      );
    const urls = (result) => result.candidates.map((row) => row.source_url);
    assert.deepEqual(urls(await filter('website')), [
      'https://bayshade.example.org/',
      'https://elmdrapery.example.org/',
      ...records.slice(2).map(({ url }) => url),
    ]);
    assert.deepEqual(urls(await filter('all')), [direct]);
    const blocked = await filter('website', 'bayshade.example.org');
    assert.deepEqual(urls(blocked), [
      'https://elmdrapery.example.org/',
      ...records.slice(2).map(({ url }) => url),
    ]);
    assert.ok(blocked.filtered_sources.some(({ url }) => url === 'https://bayshade.example.org/'));
  } finally {
    service.close();
  }
});

test('未列黑名单的贸易买方档案也不能由搜索标题摘要冒充企业官网', () => {
  const result = selectWebsiteCandidates([
    {
      url: 'https://trade-data.example.org/importer/acme-screens',
      title: 'Acme Screens - US Customs Import Data | Bill of Lading Records',
      content:
        'Search importers and suppliers. View shipment history. Subscribe to unlock trade data.',
    },
    { url: 'https://acmescreens.example.org/', title: 'Acme Screens | Window Screens' },
  ]);
  assert.deepEqual(
    result.candidates.map((row) => row.domain),
    ['acmescreens.example.org'],
  );
});

test('监管与统计资料在研究前过滤，企业新闻和政府采购候选仍保留', () => {
  const result = selectWebsiteCandidates([
    {
      url: 'https://www.cpsc.gov/Safety-Education/Safety-Education-Centers/Window-Covering',
      title: 'Window Covering Cords | Consumer Product Safety Commission',
    },
    {
      url: 'https://www.census.gov/naics/',
      title: 'North American Industry Classification System',
    },
    {
      url: 'https://supplier.example.com/news/new-roller-blinds',
      title: 'New Roller Blinds | Example Window Supplier',
    },
    { url: 'https://procurement.example.gov/', title: 'Government procurement office' },
    { url: 'https://parts.example.org/catalog', title: 'Window blind components supplier' },
  ]);
  assert.deepEqual(
    result.candidates.map((row) => row.domain),
    ['supplier.example.com', 'procurement.example.gov', 'parts.example.org'],
  );
  assert.deepEqual(
    result.filtered_sources.map((row) => row.reason),
    ['监管或统计资料', '监管或统计资料'],
  );
});

test('名录站黑名单与品牌主机正则过滤，真实企业域名仍通过', () => {
  const result = selectWebsiteCandidates([
    { url: 'https://www.thomasnet.com/supplier/acme-shades', title: 'Acme Shades' },
    { url: 'https://zoominfo.co.uk/companies/acme-blinds', title: 'Acme Blinds' },
    { url: 'https://shadeboys.com/', title: 'Shade Boys | Custom Window Treatments' },
  ]);
  assert.deepEqual(
    result.candidates.map((row) => row.domain),
    ['shadeboys.com'],
  );
  assert.deepEqual(
    result.filtered_sources.map(({ url, reason }) => [url, reason]),
    [
      ['https://www.thomasnet.com/supplier/acme-shades', '第三方平台或目录'],
      ['https://zoominfo.co.uk/companies/acme-blinds', '第三方平台或目录'],
    ],
  );
});

test('直接研究已知监管资料时不抓网页、不调用模型或写客户', async () => {
  const service = new NativeAcquisition({
    env,
    readPage: async () => assert.fail('Regulatory source must not be collected'),
    feishu: {
      records: async () => [],
      write: async () => assert.fail('No remote write permitted'),
    },
    providers: {
      web: { extract: async () => assert.fail('No extraction permitted') },
      model: { research: async () => assert.fail('No model request permitted') },
    },
    fetchImpl: async () => assert.fail('No network request permitted'),
  });
  try {
    for (const item of [
      {
        source_url:
          'https://www.cpsc.gov/Safety-Education/Safety-Education-Centers/Window-Covering',
        operation_id: 'regulatory-source-filter',
      },
      {
        source_url: 'https://www.census.gov/',
        source_title: 'North American Industry Classification System',
        operation_id: 'statistical-source-filter',
      },
    ]) {
      const result = await service.research(
        { country: 'United States', product: 'window coverings' },
        item,
      );
      assert.equal(result.outcome, 'review');
      assert.match(result.reason, /非官网页面/);
    }
  } finally {
    service.close();
  }
});

test('企业介绍自身进口和货运业务、或引用第三方评价时不被平台特征误杀', () => {
  const result = selectWebsiteCandidates([
    {
      url: 'https://acmescreens.example.org/',
      title: 'Acme Screens | Window Screens',
      content:
        'We import zip screens and manage shipment records for our orders. Read our Trustpilot reviews.',
    },
  ]);
  assert.equal(result.candidates.length, 1);
});

test('旧队列中的未知贸易平台由正式研究入口正文识别，不能请求模型或写飞书', async () => {
  let modelCalls = 0;
  let writes = 0;
  const service = new NativeAcquisition({
    env,
    readPage: async () => ({
      html: '<title>Acme Screens - US Customs Import Data</title><h1>Acme Screens</h1><p>Search importers and suppliers. Bill of lading records and shipment history. Subscribe to unlock trade data. Product: zip screens.</p>',
    }),
    feishu: {
      records: async () => [],
      write: async () => {
        writes++;
        assert.fail('No remote write permitted');
      },
    },
    providers: {
      web: { extract: async () => assert.fail('No extraction needed') },
      model: {
        research: async () => {
          modelCalls++;
          throw new Error('No model request permitted');
        },
      },
    },
    fetchImpl: async () => assert.fail('No network request permitted'),
  });
  try {
    const result = await service.research(
      { country: 'United States', product: 'zip screens' },
      {
        source_url: 'https://trade-data.example.org/importer/acme-screens',
        operation_id: 'unknown-third-party-profile',
      },
    );
    assert.equal(modelCalls, 0);
    assert.equal(writes, 0);
    assert.equal(result.outcome, 'review');
    assert.match(result.reason, /第三方|独立官网/);
  } finally {
    service.close();
  }
});

test('产品品牌和客户/贸易记录主体不是网页自身经营者', () => {
  const source = 'https://localdealer.example.org/';
  for (const quote of [
    'We sell Maxxmar window fashions.',
    'Our brands include Maxxmar.',
    'Shipment records for Maxxmar.',
    'Our customers include Maxxmar.',
  ]) {
    const result = verifyCompanyIdentity(
      [{ field: 'company_name', value: 'Maxxmar', quote, source_url: source }],
      [{ source_url: source, text: quote }],
      source,
    );
    assert.equal(result.name, null, quote);
  }
});
test('官网候选在同站跳转到供应商档案时仍待核实', async () => {
  const source = 'https://network.example.org/about/mayfair';
  const target = 'https://network.example.org/supplier/profile/4132';
  const native = new NativeAcquisition({
    env,
    readPage: async (url) =>
      url.href === source
        ? { redirect: target }
        : {
            html: '<h1>Mayfair Furnishings</h1><p>We supply made-to-measure roller blinds.</p>',
          },
    feishu: {
      records: async () => [],
      write: async () => assert.fail('A listed company has no verified own site'),
    },
    providers: {
      web: { extract: async () => assert.fail('No fallback needed') },
      model: {
        research: async () => assert.fail('A confirmed supplier profile must stop before research'),
      },
    },
  });
  try {
    const result = await native.research(
      { country: 'United States', product_scope: 'all' },
      { source_url: source, operation_id: 'redirected-supplier-profile' },
    );
    assert.equal(result.outcome, 'review');
    assert.match(result.reason, /第三方|独立官网/);
    assert.ok(
      result.collection_attempts.some((a) => a.requested_url === source && a.final_url === target),
    );
    assert.equal(result.research_usage.model_calls, 0);
  } finally {
    native.close();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planProductPages } from '../server/website-metadata.mjs';
import { distinctWindowCategoryHits } from '../server/relevance.mjs';
import { parseCompanyResearch } from '../server/company-research.mjs';
import { NativeAcquisition } from '../server/native-acquisition.mjs';
import { AcquisitionStore } from '../server/acquisition-store.mjs';

const source = 'https://acme.example.org/';
const broad = {
  product_scope: 'all',
  product: 'window coverings',
  environment_preference: 'indoor',
  query_mode: 'auto',
  country: 'Australia',
  market_countries: ['Australia'],
};
const evidence = (value, quote) => ({ value, quote, source_url: source });
const response = (raw) => ({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(raw) } }],
});
const parse = (raw, text, target = broad, pages = [{ source_url: source, text }]) =>
  parseCompanyResearch(response(raw), { source_url: source, research_pages: pages }, target);

test('all 范围不点名产品时正文命中两个不同品类词即可 matched', () => {
  const text = 'Curtains and blinds for every home, made to measure.';
  const raw = {
    company_name: evidence('Example Window Co', text),
    entity_type: evidence('business', text),
    products: [],
  };
  const research = parse(raw, text);
  assert.equal(research.product_match, 'matched');
  assert.equal(research.product_relation.status, 'matched');
});

test('all 范围正文只有一个品类词且未点名产品时仍 unknown', () => {
  const text = 'Curtains for every home, made to measure.';
  const research = parse(
    {
      company_name: evidence('Example Window Co', text),
      entity_type: evidence('business', text),
      products: [],
    },
    text,
  );
  assert.equal(research.product_match, 'unknown');
});

test('specific 范围不点名产品时正文品类词不能放宽为 matched', () => {
  const text = 'Curtains and blinds for every home.';
  const research = parse(
    {
      company_name: evidence('Example Window Co', text),
      entity_type: evidence('business', text),
      products: [],
    },
    text,
    { ...broad, product_scope: 'specific', product: 'roller blinds' },
  );
  assert.equal(research.product_match, 'unknown');
});

test('all 范围已点名产品时仍遵循既有判定，不因正文品类词覆盖', () => {
  const quote = 'Example Window Co supplies roller blinds for test equipment.';
  for (const [use, status] of [
    ['other', 'not_matched'],
    ['unknown', 'unknown'],
  ]) {
    const research = parse(
      {
        company_name: evidence('Example Window Co', quote),
        entity_type: evidence('business', quote),
        products: [{ ...evidence('roller blinds', quote), window_use: use }],
      },
      quote,
    );
    assert.equal(research.product_match, status, use);
  }
});

test('品类词按类别去重计数并排除无关车船帘屏', () => {
  assert.equal(distinctWindowCategoryHits('Curtains and curtains and blinds'), 2);
  assert.equal(distinctWindowCategoryHits('窗帘 百叶 卷帘'), 3);
  assert.equal(distinctWindowCategoryHits('car window shades and truck curtains'), 0);
});

test('按规则从首页导航补抓产品/分类页链接，跳过无关与外站与资源', () => {
  const html = [
    '<nav>',
    '<a href="/curtains">Curtains</a>',
    '<a href="/collections/blinds">Our Collection</a>',
    '<a href="/shop">Shop</a>',
    '<a href="/fr/rideaux">Rideaux</a>',
    '<a href="/about">About Us</a>',
    '<a href="/contact">Contact</a>',
    '<a href="https://other.example.org/curtains">External</a>',
    '<a href="/catalog.pdf">Brochure</a>',
    '</nav>',
  ].join('\n');
  assert.deepEqual(planProductPages(source, html, { limit: 3 }), [
    source + 'curtains',
    source + 'collections/blinds',
    source + 'shop',
  ]);
});

test('中文品类词产品/分类/系列也能补抓产品页', () => {
  const html =
    '<a href="/chanpin">产品中心</a><a href="/fenlei">分类</a><a href="/xilie">系列</a><a href="/about">关于我们</a>';
  assert.deepEqual(planProductPages(source, html), [
    source + 'chanpin',
    source + 'fenlei',
    source + 'xilie',
  ]);
});

test('采集阶段按规则补抓产品页并纳入研究输入', async () => {
  const homepage =
    '<nav><a href="/curtains">Our Range</a><a href="/blinds">Collection</a><a href="/shutters">Shop</a></nav>' +
    '<p>Welcome to Example Window Co, a leading supplier.</p>';
  const bodyByPath = {
    '/': homepage,
    '/curtains': '<h1>Curtains</h1><p>Made to measure curtains.</p>',
    '/blinds': '<h1>Blinds</h1><p>Blinds in wood and aluminium.</p>',
    '/shutters': '<h1>Shutters</h1><p>Plantation shutters.</p>',
  };
  const store = new AcquisitionStore(':memory:', 'product-pages-matcher');
  const svc = new NativeAcquisition({
    admissionVersion: 'legacy',
    env: {
      TAVILY_API_KEY: 'fixture-search',
      DEEPSEEK_API_KEY: 'fixture-model',
      FEISHU_APP_ID: 'fixture-app',
      FEISHU_APP_SECRET: 'fixture-secret',
      FEISHU_APP_TOKEN: 'fixture-table',
      FEISHU_TABLE_ID: 'fixture-id',
    },
    store,
    readPage: async (url) => ({ html: bodyByPath[url.pathname] || '<p>Fallback</p>' }),
    providers: {
      web: {
        provider: 'tavily',
        extract: async () => assert.fail('不允许提取服务请求'),
        search: async () => assert.fail('不允许搜索服务请求'),
      },
      model: { research: async () => assert.fail('不允许模型请求') },
    },
    feishu: { records: async () => [], fields: async () => [] },
    fetchImpl: async () => assert.fail('不允许外部网络请求'),
  });
  try {
    const page = await svc.collect(source);
    assert.ok(page.checked_urls.includes(source + 'curtains'));
    assert.ok(page.checked_urls.includes(source + 'blinds'));
    assert.ok(page.checked_urls.includes(source + 'shutters'));
    assert.ok(page.research_pages.some((p) => p.source_url === source + 'curtains'));
  } finally {
    svc.close();
  }
});

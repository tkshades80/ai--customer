import { countryFor } from '../src/domain/country-catalog.ts';
import { exclusionConditionsKey } from '../server/exclusion-conditions.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import {
  NativeAcquisition,
  profileIdentityMatch,
  selectWebsiteCandidates,
} from '../server/native-acquisition.mjs';
import { profileFirstLevelPath, websiteOrigin } from '../server/branding.mjs';
import { AcquisitionStore } from '../server/acquisition-store.mjs';
import { FeishuClient } from '../server/feishu-direct.mjs';
import { BatchJobs } from '../server/batch-jobs.mjs';
import { createApp } from '../server/app.mjs';
import { websiteAdmissionVersion } from '../server/customer-eligibility.mjs';
import { mapFeishuRecord } from '../server/feishu.mjs';
import { collectScraplingPage } from '../server/scrapling-collector.mjs';
import { withApp } from './helpers/http.mjs';

// 企业官网入库后只保存根域（origin）；断言用标准 URL origin 作为独立预期，深链只留在来源字段。
const siteOrigin = (url) => new URL(url).origin;

const site = 'https://acme.example.org/';
const env = {
  ACQUISITION_SCRAPLING_ENABLED: 'true',
  TAVILY_API_KEY: 'test-tavily',
  DEEPSEEK_API_KEY: 'test-deepseek',
  DEEPSEEK_MODEL: 'deepseek-flash',
  FEISHU_APP_ID: 'test-app',
  FEISHU_APP_SECRET: 'test-secret',
  FEISHU_APP_TOKEN: 'test-base',
  FEISHU_TABLE_ID: 'test-table',
};
const input = {
  country: 'United States',
  region: '',
  product: 'zip screens',
  customer_type: '',
  customer_profile: 'all',
  search_query: 'zip screens United States',
  acquisition_channel: 'tavily_web',
};
const sourceText =
  'Acme Screens imports zip screens from independent factories. We supply dealers and installers nationwide in the United States, without our own factory.';
const definitions = [
  ...[
    '客户名称',
    '来源链接',
    'customer_id',
    '主体类型',
    '相关产品',
    '主营产品偏好',
    '需求产品',
    '客户行业画像',
    '服务客群',
    '电话',
    '邮箱',
    '国家',
    '州 / 城市',
    '详细地址',
    '服务地区',
    'Facebook',
    'Instagram',
    'LinkedIn',
  ].map((field_name) => ({ field_name, type: 1 })),
  { field_name: '首次发现时间', type: 5 },
  { field_name: '客户类型', type: 3 },
];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });

function fixtureResearchInput(request) {
  const input = JSON.parse(request.input[1].content);
  if (input.sources?.some(({ evidence_id }) => evidence_id))
    return {
      ...input,
      sources: input.sources.map((source) => ({ ...source, i: source.evidence_id })),
    };
  if (!input.evidence) return input;
  const pages = new Map();
  for (const { source_url, text } of input.evidence) {
    pages.set(source_url, [...(pages.get(source_url) || []), text]);
  }
  return {
    ...input,
    pages: [...pages].map(([source_url, snippets]) => ({ source_url, text: snippets.join('\n') })),
  };
}

function fixtureResearchReply(request, data, fields = {}) {
  const { evidence, sources } = JSON.parse(request.input[1].content);
  const compact = (value) => value.replace(/\s+/g, ' ').trim();
  const withEvidenceId = (field) => {
    if (Array.isArray(field)) return field.map(withEvidenceId);
    if (!field || typeof field !== 'object') return field;
    if (typeof field.quote !== 'string' || typeof field.source_url !== 'string')
      return Object.fromEntries(
        Object.entries(field).map(([key, value]) => [key, withEvidenceId(value)]),
      );
    const { quote, source_url, ...rest } = field;
    const expected = compact(quote);
    const proof = evidence.find(
      (block) =>
        expected && block.source_url === source_url && compact(block.text).includes(expected),
    );
    // Deliberately invalid model claims must still reach the missing-proof path.
    return { ...rest, evidence_id: proof?.evidence_id || 'fixture-missing-proof' };
  };
  if (evidence) data = withEvidenceId(data);
  if (sources?.some(({ evidence_id }) => evidence_id) && Array.isArray(data.sources))
    data = {
      ...data,
      sources: data.sources.map((id) =>
        Number.isInteger(id) ? sources[id]?.evidence_id || id : id,
      ),
    };
  return json({
    status: 'completed',
    output: [{ content: [{ type: 'output_text', text: JSON.stringify(data) }] }],
    ...fields,
  });
}

for (const interruptAt of ['官网正文已保存', '已派模型应答返回', '清理已结束轮次的快照原文'])
  test('发布中断后同一轮复用已存官网和原操作：' + interruptAt, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'acquisition-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const maintenance = join(dir, 'maintenance.json');
    const runtimeEnv = {
      TAVILY_API_KEY: 'fixture-search',
      DEEPSEEK_API_KEY: 'fixture-model',
      BATCH_DB_PATH: join(dir, 'acquisition.sqlite'),
      LEAD_LIBRARY_DB_PATH: join(dir, 'customers.sqlite'),
      RELEASE_MAINTENANCE_PATH: maintenance,
    };
    const north = 'https://north-recovery.example.org/';
    const south = 'https://south-recovery.example.org/';
    const alias = 'https://north-recovery-alias.example.org/';
    const pruning = interruptAt === '清理已结束轮次的快照原文';
    const about = new URL('/about', north).href;
    const contact = new URL('/contact', north).href;
    const supplementary =
      'Our showroom is open on weekdays. Visitor parking is next to the building.';
    const shell = '<noscript>Enable JavaScript</noscript><!-- transient page with no evidence -->';
    const supplementalLinks = '<a href="/about">About</a><a href="/contact">Contact</a>';
    const companies = {
      [north]: ['North Recovery Limited', '07123456'],
      [south]: ['South Recovery Limited', '07987654'],
      [alias]: ['North Recovery Limited', '07123456'],
    };
    const identity = (url) => {
      const [name, number] = companies[url];
      return `This website is operated by ${name}, registered in England and Wales, company number ${number}.`;
    };
    const operating =
      'We supply made-to-measure roller blinds for residential windows and commercial buildings.';
    let found = 0;
    let interrupt = true;
    const calls = [];
    const fetchImpl = async (url, options) => {
      if (url === 'https://api.tavily.com/search') {
        found++;
        return json({
          results: Object.keys(companies).map((url) => ({ url, title: companies[url][0] })),
        });
      }
      if (url === 'https://api.tavily.com/extract') return json({ results: [] });
      if (url !== 'https://api.deepseek.com/responses') throw new Error('Fixture network disabled');
      const request = JSON.parse(options.body);
      const { pages, sources } = fixtureResearchInput(request);
      const response = sources
        ? { result: 'relevant', sources: sources.map(({ i }) => i), reason: '官网确认经营' }
        : (() => {
            const url = pages[0].source_url;
            calls.push(url);
            const evidence = (value, quote) => ({ value, quote, source_url: url });
            return {
              company_name: evidence(companies[url][0], identity(url)),
              legal_company_name: evidence(companies[url][0], identity(url)),
              entity_type: evidence('business', identity(url)),
              admission_facts: [evidence('complete_supply', operating)],
              products: [
                { ...evidence('roller blinds', operating), window_use: 'window_covering' },
              ],
            };
          })();
      if (interrupt && interruptAt === '已派模型应答返回' && pages?.[0].source_url === south)
        writeFileSync(maintenance, '{}');
      return fixtureResearchReply(request, response, {
        usage: { input_tokens: 511, output_tokens: 39, total_tokens: 550 },
      });
    };
    const pageReads = [];
    const options = () => ({
      env: runtimeEnv,
      fetchImpl,
      nativeImpl: new NativeAcquisition({
        env: runtimeEnv,
        fetchImpl,
        readScraplingPage: async () => ({ status: 'unavailable' }),
        readPage: async ({ href }) => {
          pageReads.push(href);
          const path = new URL(href).pathname;
          if (pruning && path === '/about') return { html: '<p>' + supplementary + '</p>' };
          if (pruning && path === '/contact') return { html: shell };
          if (interrupt && interruptAt !== '已派模型应答返回' && href === south)
            writeFileSync(maintenance, '{}');
          return {
            html:
              `<p>${identity(href)}</p><p>${operating}</p>` +
              (pruning && href !== south ? supplementalLinks : ''),
          };
        },
      }),
    });
    const waitRead = async (url, predicate) => {
      let result;
      for (let attempt = 0; attempt < 200; attempt++) {
        result = await (await fetch(url)).json();
        if (predicate(result)) return result;
        await delay(10);
      }
      assert.fail(JSON.stringify(result));
    };
    let id;
    const beforeRestart = options();
    await withApp(beforeRestart, async (origin) => {
      const response = await fetch(origin + '/api/v1/acquisition/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'recovery-fixture' },
        body: JSON.stringify({
          ...input,
          product: 'roller blinds',
          search_query: 'roller blinds United States',
          target_count: 3,
          research_budget: 3,
        }),
      });
      assert.equal(response.status, 202);
      ({ id } = await response.json());
      await waitRead(origin + '/api/v1/ops/maintenance', ({ enabled, quiet }) => enabled && quiet);
      assert.deepEqual(
        pageReads,
        pruning ? [north, about, contact, south] : [north, south],
        'maintenance yields after saving the second page',
      );
      assert.deepEqual(calls, interruptAt === '已派模型应答返回' ? [north, south] : [north]);
      rmSync(maintenance);
      const paused = await (await fetch(origin + '/api/v1/acquisition/jobs/' + id)).json();
      assert.deepEqual([paused.status, paused.reason], ['paused', 'checkpointed']);
      if (pruning) {
        const [northRow] = paused.rows;
        const { lead } = await (
          await fetch(origin + '/api/v1/leads/real/' + northRow.record_id)
        ).json();
        const citation = lead.acquisitionSources[0].registration.evidence.snapshot_id;
        const active = paused.currentProgress.collection_attempts.find(
          ({ status }) => status === 'ok',
        ).snapshot_id;
        const unused = northRow.collection_attempts.find(
          ({ requested_url, status }) => requested_url === about && status === 'ok',
        );
        const failed = northRow.collection_attempts.find(
          ({ requested_url, method }) => requested_url === contact && method === 'node',
        );
        const store = beforeRestart.nativeImpl.store;
        assert.equal(
          store.snapshotById(unused.snapshot_id).content,
          '<p>' + supplementary + '</p>',
        );
        assert.equal(store.snapshotById(failed.snapshot_id).content, shell);
        await store.prunePageSnapshots({ now: Date.parse(unused.acquired_at) + 8 * 86400000 });
        for (const attempt of [unused, failed]) {
          const compacted = store.snapshotById(attempt.snapshot_id);
          assert.equal(compacted.body_pruned, true);
          assert.equal(compacted.status, attempt.status);
          assert.equal(compacted.content_hash, attempt.content_hash);
          assert.equal(compacted.content, undefined);
          assert.equal(compacted.raw_content, undefined);
        }
        assert.match(store.snapshotById(citation).content, /North Recovery Limited/);
        assert.match(store.snapshotById(active).content, /South Recovery Limited/);
        assert.deepEqual(store.pageSnapshots(about), []);
      }
      writeFileSync(maintenance, '{}');
    });
    interrupt = false;
    rmSync(maintenance);
    await withApp(options(), async (origin) => {
      const api = origin + '/api/v1';
      const job = await waitRead(api + '/acquisition/jobs/' + id, ({ status }) =>
        ['completed', 'partial'].includes(status),
      );
      assert.equal(job.inserted, 2, JSON.stringify({ rows: job.rows, pageReads, calls }));
      assert.equal(job.remainingTarget, 1);
      assert.equal(job.researched, 3);
      assert.equal(found, 1);
      assert.deepEqual(
        pageReads,
        pruning
          ? [
              north,
              about,
              contact,
              south,
              alias,
              new URL('/about', alias).href,
              new URL('/contact', alias).href,
            ]
          : [north, south, alias],
      );
      assert.deepEqual(calls, [north, south]);
      assert.deepEqual(
        job.rows.map(({ source_url, result }) => [source_url, result]),
        [
          [north, 'inserted'],
          [south, 'inserted'],
          [alias, 'duplicate'],
        ],
      );
      assert.equal(job.rows[1].capture.operation_id, id + '-2');
      assert.equal(job.rows[0].record_id, job.rows[2].record_id);
      assert.deepEqual(
        (await (await fetch(api + '/leads/real/list')).json()).leads.map(({ name }) => name).sort(),
        ['North Recovery Limited', 'South Recovery Limited'],
      );
    });
  });

function fixture({
  initial = [],
  loseWrite = false,
  loseReadback = false,
  lateDuplicate = false,
  corruptReadback = false,
  tavilyError = false,
  pageText = sourceText,
  modelOverrides = {},
  activityDecision,
  companyNameField = '客户名称',
  automaticAssessment = false,
} = {}) {
  const calls = [],
    records = JSON.parse(JSON.stringify(initial));
  let lists = 0,
    loseRead = loseReadback;
  const fetchImpl = async (urlValue, options = {}) => {
    const url = String(urlValue),
      method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method, body, headers: options.headers });
    if (url.includes('/auth/v3/'))
      return json({ code: 0, tenant_access_token: 'test-token', expire: 7200 });
    if (url.endsWith('/fields?page_size=100'))
      return json({
        code: 0,
        data: {
          items: [
            ...definitions,
            ...(automaticAssessment
              ? [
                  { field_name: '用户评级', type: 3 },
                  { field_name: '最近研究时间', type: 5 },
                ]
              : []),
          ].map((field) =>
            field.field_name === '客户名称' ? { ...field, field_name: companyNameField } : field,
          ),
          has_more: false,
        },
      });
    if (url.includes('/records?page_size=')) {
      lists++;
      if (lateDuplicate && lists === 2)
        records.push({
          record_id: 'rec-other',
          fields: { 来源链接: site, 客户名称: 'Other' },
        });
      return json({ code: 0, data: { items: records, has_more: false } });
    }
    if (url.includes('/records?client_token=') && method === 'POST') {
      const record = { record_id: 'rec-native', fields: body.fields };
      records.push(record);
      if (loseWrite) throw new Error('upstream response lost');
      return json({ code: 0, data: { record } });
    }
    if (url.includes('/records/rec-') && method === 'PUT') {
      const record = records.find((r) => url.endsWith('/' + r.record_id));
      Object.assign(record.fields, body.fields);
      return json({ code: 0, data: { record } });
    }
    if (url.includes('/records/rec-') && method === 'GET') {
      if (loseRead) {
        loseRead = false;
        throw new Error('read unavailable');
      }
      const record = records.find((r) => url.endsWith('/' + r.record_id));
      return json({
        code: 0,
        data: {
          record: corruptReadback
            ? { ...record, fields: { ...record.fields, 客户名称: 'Wrong' } }
            : record,
        },
      });
    }
    if (url === 'https://api.tavily.com/search') {
      if (tavilyError) return json({ error: 'test-secret never expose' }, 401);
      return json({ results: [{ url: site, title: 'Acme Screens' }] });
    }
    if (url === 'https://api.tavily.com/extract') return json({ results: [] });
    if (url === 'https://api.deepseek.com/responses') {
      if (body.text?.format?.schema?.properties?.sources) {
        const { sources } = fixtureResearchInput(body);
        const decision = (typeof activityDecision === 'function'
          ? activityDecision(sources)
          : activityDecision) ?? {
          result: 'relevant',
          sources: sources.map((s) => s.i),
          reason: '官网经营证据',
        };
        return fixtureResearchReply(body, decision);
      }
      const evidence = (value, quote) => ({ value, quote, source_url: site });
      const data = {
        company_name: evidence('Acme Screens', sourceText),
        admission_facts: [evidence('complete_supply', sourceText)],
        entity_type: evidence('business', sourceText),
        production_model: evidence('no_own_factory', sourceText),
        operating_model: evidence('beyond_local', sourceText),
        manufactured_products: [],
        actual_country: pageText.includes('United States')
          ? evidence('United States', pageText)
          : null,
        customer_type: evidence('distributor', sourceText),
        audience: evidence('B', sourceText),
        main_product_preference: evidence('主营 zip screens。', sourceText),
        industry_profile: evidence('窗饰进口经销企业', sourceText),
        products: [evidence('zip screens', sourceText)],
        demand_products: [],
        profile_tags: [evidence('trade', sourceText)],
        address: null,
        service_areas: [],
        ...modelOverrides,
      };
      return fixtureResearchReply(body, data, {
        model: 'deepseek-flash',
        usage: { input_tokens: 20, output_tokens: 20 },
      });
    }
    throw new Error('Unexpected API endpoint: ' + url);
  };
  const readPage = async (url) => ({
    html:
      url.pathname === '/'
        ? '<p>' + pageText + '</p><a href="/contact">Contact us</a>'
        : '<p>Contact our team</p><a href="mailto:sales@acme.example.org">Email</a>',
  });
  const make = (extra = {}) =>
    new NativeAcquisition({ admissionVersion: 'legacy', env, fetchImpl, readPage, ...extra });
  return { calls, records, fetchImpl, readPage, make };
}

const policyFact = (value, quote) => ({ value, quote, source_url: site });

for (const reportAllModelUsage of [true, false])
  test(`定时检索优先低消耗地区，保留探索及排除项用量（${reportAllModelUsage ? '完整' : '部分'}用量）`, async (t) => {
    t.mock.timers.enable({
      apis: ['Date', 'setInterval'],
      now: Date.parse('2030-01-01T00:59:50Z'),
    });
    const localEnv = { TAVILY_API_KEY: 'fixture-search', DEEPSEEK_API_KEY: 'fixture-model' };
    const scopes = [
      ['American Screens', 'United States', 900, 100],
      ['German Screens', 'Germany', 180, 30],
      ['Japanese Screens', 'Japan', 40, 10],
      ['Japanese Personal Blog', 'Japan', 15, 5],
      ['Japanese Personal Diary', 'Japan', 15, 5],
      ['Exploration Screens', 'Australia', 200, 30],
    ].map(([name, country, input, output], index) => {
      const individual = index === 3 || index === 4;
      const url = 'https://scope-business-' + index + '.example.org/';
      const quote = individual
        ? name + ' is my personal blog about my own roller blinds at home.'
        : name + ' supplies made-to-measure roller blinds for building windows in ' + country + '.';
      return { url, name, country, quote, input, output, individual };
    });
    const byUrl = new Map(scopes.map((scope) => [scope.url, scope]));
    const searches = [];
    const html = (scope) => '<p>' + scope.quote + '</p>';
    const fetchImpl = async (url, options) => {
      const request = JSON.parse(options.body);
      if (url === 'https://api.tavily.com/search') {
        searches.push(request.query);
        const matched =
          searches.length === 1
            ? [scopes[0]]
            : searches.length === 2
              ? [scopes[1]]
              : searches.length === 3
                ? scopes.slice(2, 5)
                : searches.length === 11
                  ? [scopes[5]]
                  : [];
        return json({
          results: matched.map(({ url, name }) => ({ url, title: name })),
          usage: { credits: 1 },
        });
      }
      if (url === 'https://api.tavily.com/extract') {
        const extractUrl = new URL(request.urls[0]);
        const source = byUrl.get(extractUrl.origin + '/');
        const expensive = source === scopes[0];
        const home = extractUrl.pathname === '/';
        return json({
          results: [
            {
              url: extractUrl.href,
              raw_content:
                html(source) + (expensive && home ? '<a href="/contact">Contact us</a>' : ''),
            },
          ],
          usage: { credits: expensive ? (home ? 6 : 7) : 1 },
        });
      }
      assert.equal(url, 'https://api.deepseek.com/responses');
      const { pages, sources } = fixtureResearchInput(request);
      const source = byUrl.get((pages || sources)[0].source_url);
      const fact = (value) => ({ value, quote: source.quote, source_url: source.url });
      const content = sources
        ? { result: 'relevant', sources: sources.map(({ i }) => i), reason: 'primary website' }
        : {
            company_name: fact(source.name),
            entity_type: fact(source.individual ? 'individual' : 'business'),
            actual_country: fact(source.country),
            admission_facts: source.individual ? [] : [fact('complete_supply')],
            products: [{ ...fact('roller blinds'), window_use: 'window_covering' }],
          };
      return fixtureResearchReply(request, content, {
        usage: {
          ...(!reportAllModelUsage && sources && source === scopes[1]
            ? {}
            : { input_tokens: source.input }),
          output_tokens: source.output,
        },
      });
    };
    const native = new NativeAcquisition({
      env: localEnv,
      fetchImpl,
      readPage: async ({ href }) => ({
        html:
          href.startsWith(scopes[0].url) || href === scopes[1].url
            ? '<noscript>Enable JavaScript</noscript>'
            : html(byUrl.get(href)),
      }),
      readScraplingPage: async () => ({ status: 'unavailable' }),
    });
    await withApp({ env: localEnv, nativeImpl: native, fetchImpl }, async (origin) => {
      const api = origin + '/api/v1/acquisition';
      const response = await fetch(api + '/schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'usage-dispatch-2030' },
        body: JSON.stringify({
          name: '按实际使用量调配检索',
          input: { country: 'worldwide', product_scope: 'all', target_count: 4 },
          timing: {
            repeat: 'once',
            startDate: '2030-01-01',
            times: ['09:00'],
            timezone: 'Asia/Shanghai',
          },
        }),
      });
      assert.equal(response.status, 201);
      t.mock.timers.tick(15000);
      let job;
      for (let n = 0; n < 500; n++) {
        ({
          jobs: [job],
        } = await (await fetch(api + '/jobs?summary=1')).json());
        if (job && job.status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(job?.status, 'completed', JSON.stringify(job));
      job = await (await fetch(api + '/jobs/' + job.id)).json();
      assert.deepEqual(
        [0, 1, 2].map((i) => {
          const metric = job.searchStats[i];
          return [metric.country, metric.inserted, metric.researched, metric.rejected];
        }),
        [
          ['United States', 1, 1, 0],
          ['Germany', 1, 1, 0],
          ['Japan', 1, 3, 2],
        ],
      );
      assert.equal(job.searchStats[8].country, 'Germany');
      assert.match(searches[8], /Deutschland/);
      assert.deepEqual(
        job.searchStats.slice(9).map(({ country }) => country),
        ['Mexico', 'Australia'],
      );
      assert.deepEqual(job.searchStats[8].dispatchEvidence, {
        metered: [
          'search_credits',
          ...(reportAllModelUsage ? ['input_tokens'] : []),
          'output_tokens',
          'web_extract_credits',
        ],
        attempts: reportAllModelUsage ? [] : ['model_calls'],
      });
      assert.deepEqual(
        job.rows
          .slice(0, 2)
          .map(({ research_usage, web_usage }) => [
            research_usage.input_tokens,
            research_usage.output_tokens,
            web_usage.web_extract_calls,
            web_usage.web_extract_credits,
          ]),
        [
          [1800, 200, 2, 13],
          [reportAllModelUsage ? 360 : 180, 60, 1, 1],
        ],
      );
      assert.equal(
        job.rows
          .filter(({ result }) => result === 'rejected')
          .reduce((tokens, row) => tokens + row.research_usage.input_tokens, 0),
        30,
      );
      assert.equal(job.inserted, 4);
    });
  });

function officialSitesFixture({ webResults, fakeIdentity = false } = {}) {
  const sites = new Map([
    ['https://atlas-shades.example.org/', { name: 'Atlas Shades Limited', number: '08234567' }],
    ['https://beacon-shades.example.org/', { name: 'Beacon Shades Limited', number: '08345678' }],
    ['https://atlas-showroom.example.org/', { name: 'Atlas Shades Limited', number: '08234567' }],
    ['https://cedar-shades.example.org/', { name: 'Cedar Shades Limited', number: '08456789' }],
  ]);
  const [atlas, beacon, showroom, cedar] = sites.keys();
  const identity = ({ name, number }) =>
    `This website is operated by ${name}, registered in England and Wales, company number ${number}.`;
  const supply = 'We supply custom roller blinds for residential windows and commercial buildings.';
  const html = (url) =>
    `<p>${identity(sites.get(url))}</p>${url === cedar ? '' : `<p>${supply}</p>`}`;
  const requests = [];
  const fetchImpl = async (url, options) => {
    const request = JSON.parse(options?.body || '{}');
    if (url === 'https://api.tavily.com/search') {
      requests.push(request.query);
      const urls = webResults?.({
        atlas,
        beacon,
        showroom,
        cedar,
        search: requests.length,
        query: request.query,
      }) || [beacon];
      return json({
        results: urls.map((url) => ({ url, title: sites.get(url).name })),
        usage: { credits: 1 },
      });
    }
    if (url === 'https://api.deepseek.com/responses') {
      const { pages, sources } = fixtureResearchInput(request);
      const quote = pages ? identity(sites.get(pages[0].source_url)) : '';
      const evidence = (value, quote) => ({ value, quote, source_url: pages[0].source_url });
      const data = sources
        ? { result: 'relevant', sources: sources.map(({ i }) => i), reason: '官网确认经营' }
        : {
            company_name: evidence(
              sites.get(pages[0].source_url).name,
              fakeIdentity ? `${quote} Invalid model quote.` : quote,
            ),
            legal_company_name: evidence(
              sites.get(pages[0].source_url).name,
              fakeIdentity ? `${quote} Invalid model quote.` : quote,
            ),
            entity_type: evidence('business', quote),
            admission_facts: [evidence('complete_supply', supply)],
            products: [{ ...evidence('roller blinds', supply), window_use: 'window_covering' }],
          };
      return fixtureResearchReply(request, data);
    }
    throw new Error('非隔离端点 ' + url);
  };
  const fixtureEnv = env;
  const nativeImpl = new NativeAcquisition({
    env: fixtureEnv,
    fetchImpl,
    readPage: async ({ href }) => ({
      html: href === atlas ? '<noscript>Enable JavaScript</noscript>' : html(href),
    }),
    readScraplingPage: async (url) => ({ final_url: url, status: 'ok', content: html(url) }),
  });
  return {
    app: { env: fixtureEnv, fetchImpl, nativeImpl },
    atlas,
    beacon,
    showroom,
    cedar,
    requests,
    html,
  };
}

test('关闭应用时释放已构造但未调用的获客实例', async (t) => {
  const close = t.mock.fn();
  await withApp({ nativeImpl: { close } }, async (base) => {
    assert.equal((await fetch(base + '/api/health')).status, 200);
  });
  assert.equal(close.mock.callCount(), 1);
});

test('运行中补录两家与删除无关待核实记录，自动任务遇到同一企业不重复入库', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-live-review-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const fixture = officialSitesFixture();
  t.after(() => fixture.app.nativeImpl.close());
  const runtimeEnv = {
    ...env,
    BATCH_DB_PATH: join(dir, 'jobs.sqlite'),
    ACQUISITION_DB_PATH: join(dir, 'research.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(dir, 'customers.sqlite'),
  };
  const automaticStarted = Promise.withResolvers();
  const automaticGate = Promise.withResolvers();
  const manualStarted = Promise.withResolvers();
  const manualGate = Promise.withResolvers();
  const options = () => ({
    env: runtimeEnv,
    fetchImpl: fixture.app.fetchImpl,
    nativeImpl: new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl: fixture.app.fetchImpl,
      readPage: async (url) => {
        if (url.href === fixture.showroom) {
          automaticStarted.resolve();
          await automaticGate.promise;
        }
        if (url.href === fixture.atlas) {
          manualStarted.resolve();
          await manualGate.promise;
        }
        return { html: fixture.html(url.href) };
      },
      readScraplingPage: async () => ({ status: 'unavailable' }),
    }),
  });
  const first = options();
  const originalSources = ['atlas-profile', 'irrelevant', 'beacon-profile'].map(
    (name) => `https://${name}.example.org/`,
  );
  first.nativeImpl.discover = async () => ({
    review_candidates: originalSources.map((source_url) => ({ source_url })),
    candidates: [{ source_url: fixture.showroom }],
  });
  const post = (url, key, body) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    });
  let jobId;
  await withApp(first, async (base) => {
    const jobs = base + '/api/v1/acquisition/jobs';
    const started = await post(jobs, 'live-review-job', {
      ...input,
      country: 'United Kingdom',
      product: 'roller blinds',
      target_count: 1,
      research_budget: 1,
    });
    assert.equal(started.status, 202);
    ({ id: jobId } = await started.json());
    const job = `${jobs}/${jobId}`;
    const review = (index) => `${job}/reviews/${index}`;
    const dismiss = (index) => fetch(review(index), { method: 'DELETE' });
    try {
      await Promise.race([
        automaticStarted.promise,
        delay(1500, undefined, { ref: false }).then(() => assert.fail('自动研究未进入夹具')),
      ]);
      const before = await (await fetch(job)).json();
      assert.equal(before.status, 'running');
      assert.deepEqual(
        before.rows.map(({ source_url }) => source_url),
        originalSources,
      );

      const correct = (index, source_url) =>
        post(review(index), `live-review-correct-${index}`, { source_url, actor: '验收操作者' });
      const atlasRequest = correct(0, fixture.atlas);
      await Promise.race([
        manualStarted.promise,
        delay(1500, undefined, { ref: false }).then(() => assert.fail('人工核实未进入夹具')),
      ]);
      assert.equal((await correct(0, fixture.atlas)).status, 409);
      assert.equal((await dismiss(0)).status, 409);
      const maintenance = await (await fetch(base + '/api/v1/ops/maintenance')).json();
      assert.deepEqual([maintenance.pending.direct, maintenance.pending.acquisition], [1, 1]);
      manualGate.resolve();
      const atlas = await atlasRequest;
      assert.equal(atlas.status, 200, await atlas.clone().text());
      assert.equal((await atlas.json()).resolution.status, 'inserted');
      const removed = await dismiss(1);
      assert.equal(removed.status, 200);
      assert.equal((await removed.json()).resolution.status, 'dismissed');
      assert.equal((await dismiss(1)).status, 200);
      assert.equal((await correct(1, fixture.showroom)).status, 409);
      assert.equal((await dismiss(0)).status, 409);
      const beacon = await correct(2, fixture.beacon);
      assert.equal(beacon.status, 200, await beacon.clone().text());
      assert.equal((await beacon.json()).resolution.status, 'inserted');

      const active = await (await fetch(job)).json();
      assert.deepEqual([active.status, active.inserted, active.manualInserted], ['running', 0, 2]);
      assert.deepEqual(
        active.rows.map(({ review_resolution }) => review_resolution.status),
        ['inserted', 'dismissed', 'inserted'],
      );
    } finally {
      automaticGate.resolve();
      manualGate.resolve();
    }
    const settled = await settledAcquisitionJob(base, jobId);
    assert.deepEqual([settled.inserted, settled.manualInserted, settled.skipped], [0, 2, 1]);
    assert.equal((await dismiss(3)).status, 404);
  });
  await withApp(options(), async (base) => {
    const job = `${base}/api/v1/acquisition/jobs/${jobId}`;
    const { resolution, attempts } = await (await fetch(`${job}/reviews/1`)).json();
    assert.equal(resolution.status, 'dismissed');
    assert.deepEqual(attempts, []);
    const { leads } = await (await fetch(`${base}/api/v1/leads/real/list`)).json();
    assert.deepEqual(leads.map(({ name }) => name).sort(), [
      'Atlas Shades Limited',
      'Beacon Shades Limited',
    ]);
  });
});

test('主库写入前中断后按原操作保存准备好的资料，不重复付费研究', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-before-local-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = officialSitesFixture({ webResults: ({ atlas, beacon }) => [atlas, beacon] });
  const runtimeEnv = {
    ...env,
    BATCH_DB_PATH: join(dir, 'acquisition.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(dir, 'customers.sqlite'),
  };
  const paid = [];
  const fetchImpl = (url, options) => {
    if (url === 'https://api.deepseek.com/responses') paid.push(JSON.parse(options.body));
    return fixture.app.fetchImpl(url, options);
  };
  const options = () => ({
    env: runtimeEnv,
    fetchImpl,
    nativeImpl: new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl,
      readPage: fixture.app.nativeImpl.readPage,
      readScraplingPage: fixture.app.nativeImpl.readScraplingPage,
    }),
  });
  const waitFor = async (url, expected) => {
    let job;
    for (let n = 0; n < 125; n++) {
      job = await (await fetch(url)).json();
      if (job.status === expected) return job;
      await delay(10);
    }
    assert.fail(JSON.stringify([job.status, job.reason, job.inserted]));
  };
  let id;
  const first = options();
  await withApp(first, async (origin) => {
    first.nativeImpl.feishu.write = async () => {
      throw new Error('本地事务尚未发起时模拟进程中断');
    };
    const api = origin + '/api/v1';
    const response = await fetch(api + '/acquisition/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'local-intent-recovery' },
      body: JSON.stringify({
        ...input,
        product: 'roller blinds',
        target_count: 2,
        research_budget: 2,
      }),
    });
    assert.equal(response.status, 202);
    ({ id } = await response.json());
    const paused = await waitFor(api + '/acquisition/jobs/' + id, 'paused');
    assert.deepEqual(
      [paused.inserted, paused.currentProgress.stage, paid.length],
      [0, 'persist', 2],
    );
    assert.equal((await (await fetch(api + '/leads/real/list')).json()).leads.length, 0);
  });
  const second = options();
  let localWrites = 0;
  const restarted = createApp(second);
  const archive = second.nativeImpl.feishu;
  const readOwner = archive.acquisitionWrite.bind(archive);
  const write = archive.write.bind(archive);
  archive.acquisitionWrite = () => {
    throw new Error('暂时不能读取原写入归属');
  };
  archive.write = async (...args) => {
    localWrites++;
    return write(...args);
  };
  await new Promise((resolve) => {
    restarted.listen(0, '127.0.0.1', resolve);
  });
  try {
    const api = 'http://127.0.0.1:' + restarted.address().port + '/api/v1';
    const url = api + '/acquisition/jobs/' + id;
    assert.equal((await fetch(url + '/resume', { method: 'POST' })).status, 409);
    assert.equal(localWrites, 0);
    const paused = await waitFor(url, 'paused');
    assert.equal(paused.currentProgress.id, id + '-1');
    archive.acquisitionWrite = readOwner;
    await Promise.all([
      fetch(url + '/resume', { method: 'POST' }),
      fetch(url + '/resume', { method: 'POST' }),
    ]);
    const done = await waitFor(url, 'completed');
    assert.deepEqual(
      done.rows.map(({ source_url, capture }) => [source_url, capture.operation_id]),
      [
        [fixture.atlas, id + '-1'],
        [fixture.beacon, id + '-2'],
      ],
    );
    assert.deepEqual([done.inserted, done.researched, localWrites, paid.length], [2, 2, 2, 4]);
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads
        .map(({ website }) => website)
        .sort(),
      [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
    );
  } finally {
    await restarted.shutdown();
  }
});

for (const interruptedStage of ['extract', 'persist'])
  test(
    '人工补证重启后沿用原编号及已保存官网，应答未知保持原请求待核对：' + interruptedStage,
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'acquisition-manual-resume-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const maintenance = join(dir, 'maintenance.json');
      const runtimeEnv = {
        ...env,
        BATCH_DB_PATH: join(dir, 'acquisition.sqlite'),
        LEAD_LIBRARY_DB_PATH: join(dir, 'customers.sqlite'),
        RELEASE_MAINTENANCE_PATH: maintenance,
      };
      const fixture = officialSitesFixture();
      const shells = [
        'https://manual-recovery-north.example.org/',
        'https://manual-recovery-south.example.org/',
        'https://manual-recovery-control.example.org/',
      ];
      const fetches = [];
      let loss = false;
      let interrupt = true;
      let controls = 0;
      let beaconPaid = 0;
      const fetchImpl = async (url, options) => {
        if (url === 'https://api.tavily.com/search')
          return json({ results: shells.map((url) => ({ url, title: url })) });
        if (url === 'https://api.tavily.com/extract') return json({ results: [] });
        if (url === 'https://api.deepseek.com/responses') {
          const { pages, company } = fixtureResearchInput(JSON.parse(options.body));
          if ((pages?.[0].source_url || company?.website) === fixture.beacon) beaconPaid++;
          if (pages?.[0].source_url === fixture.showroom) {
            controls++;
            assert.equal(loss, true);
            throw new Error('供应商已收到请求但应答丢失');
          }
        }
        return fixture.app.fetchImpl(url, options);
      };
      const options = () => {
        const nativeImpl = new NativeAcquisition({
          env: runtimeEnv,
          fetchImpl,
          readPage: async (url) => {
            fetches.push(url.href);
            if (shells.includes(url.href))
              return { html: '<noscript>Enable JavaScript</noscript>' };
            if (interrupt && interruptedStage === 'extract' && url.href === fixture.beacon)
              writeFileSync(maintenance, '{}');
            return fixture.app.nativeImpl.readPage(url);
          },
          readScraplingPage: async (url) =>
            shells.includes(url)
              ? { status: 'unavailable' }
              : fixture.app.nativeImpl.readScraplingPage(url),
        });
        return { env: runtimeEnv, fetchImpl, nativeImpl };
      };
      const post = (route, key, source_url, actor = 'Operator') =>
        fetch(route, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
          body: JSON.stringify({ source_url, actor }),
        });
      let id;
      let beaconOperation;
      const first = options();
      await withApp(first, async (origin) => {
        const jobs = origin + '/api/v1/acquisition/jobs';
        const response = await fetch(jobs, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'manual-checkpoint-job',
          },
          body: JSON.stringify({
            ...input,
            product: 'roller blinds',
            target_count: 1,
            research_budget: 3,
          }),
        });
        assert.equal(response.status, 202);
        ({ id } = await response.json());
        const url = jobs + '/' + id;
        let before;
        for (let attempt = 0; attempt < 125; attempt++) {
          before = await (await fetch(url)).json();
          if (before.status === 'partial') break;
          await delay(10);
        }
        assert.deepEqual(
          before.rows.map(({ source_url, result }) => [source_url, result]),
          shells.map((url) => [url, 'review']),
        );
        const review = url + '/reviews/0';
        if (interruptedStage === 'persist') {
          first.nativeImpl.feishu.write = async () => {
            throw new Error('本地主库尚未写入时中断');
          };
        }
        assert.equal((await post(review, 'manual-original-beacon', fixture.beacon)).status, 409);
        if (interruptedStage === 'extract') rmSync(maintenance);
        const { resolution, evidence } = await (await fetch(review)).json();
        beaconOperation = resolution.operation_id;
        assert.equal(resolution.status, 'uncertain');
        assert.equal(first.nativeImpl.store.get(beaconOperation).stage, interruptedStage);
        assert.equal(beaconPaid, interruptedStage === 'persist' ? 2 : 0);
        assert.equal(
          (await (await fetch(origin + '/api/v1/leads/real/list')).json()).leads.length,
          0,
        );
        assert.deepEqual(
          evidence.collection_attempts.map(({ status }) => status),
          ['ok'],
        );
      });
      interrupt = false;
      const second = options();
      await withApp(second, async (origin) => {
        const api = origin + '/api/v1';
        const url = api + '/acquisition/jobs/' + id;
        const review = url + '/reviews/0';
        assert.equal((await post(review, 'manual-fork-beacon', fixture.beacon)).status, 409);
        assert.equal(
          (await post(review, 'manual-original-beacon', fixture.beacon, 'Changed Actor')).status,
          409,
        );
        const archive = second.nativeImpl.feishu;
        const readOwner = archive.acquisitionWrite.bind(archive);
        const write = archive.write.bind(archive);
        let attemptsToWrite = 0;
        archive.write = async (...args) => {
          if (args[4]?.operation_id === beaconOperation) attemptsToWrite++;
          return write(...args);
        };
        if (interruptedStage === 'persist') {
          archive.acquisitionWrite = () => {
            throw new Error('归属暂时不可读');
          };
          assert.equal((await post(review, 'manual-original-beacon', fixture.beacon)).status, 409);
          assert.equal(attemptsToWrite, 0);
          archive.acquisitionWrite = readOwner;
        }
        const responses = await Promise.all([
          post(review, 'manual-original-beacon', fixture.beacon),
          post(review, 'manual-original-beacon', fixture.beacon),
        ]);
        assert.ok(responses.some(({ status }) => status === 200));
        const { resolution, attempts } = await (await fetch(review)).json();
        assert.deepEqual(
          [resolution.operation_id, resolution.status, attempts.length],
          [beaconOperation, 'inserted', 1],
        );
        assert.equal(fetches.filter((url) => url === fixture.beacon).length, 1);
        assert.equal(beaconPaid, 2);
        assert.equal(attemptsToWrite, 1);
        assert.equal(resolution.capture.operation_id, beaconOperation);
        const another = await post(url + '/reviews/1', 'manual-atlas', fixture.atlas);
        assert.equal(another.status, 200);
        assert.equal((await another.json()).resolution.status, 'inserted');
        loss = true;
        const control = url + '/reviews/2';
        assert.equal((await post(control, 'manual-invalid', 'http://127.0.0.1/')).status, 400);
        assert.equal((await post(control, 'manual-uncertain', fixture.showroom)).status, 409);
        assert.equal((await post(control, 'manual-uncertain', fixture.showroom)).status, 409);
        assert.equal(controls, 1);
        const job = await (await fetch(url)).json();
        assert.deepEqual([job.inserted, job.manualInserted, job.confirmedInserted], [0, 2, 2]);
        assert.deepEqual(
          (await (await fetch(api + '/leads/real/list')).json()).leads
            .map(({ website }) => website)
            .sort(),
          [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
        );
      });
    },
  );

test('付费模型应答丢失后继续只核对原请求，取回结果后收录一次', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-paid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeEnv = {
    ...env,
    BATCH_DB_PATH: join(dir, 'acquisition.sqlite'),
    LEAD_LIBRARY_DB_PATH: join(dir, 'customers.sqlite'),
  };
  const fixture = officialSitesFixture();
  let received;
  let sentRequestId;
  let extractionCalls = 0;
  let queryCalls = 0;
  const lookups = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search') queryCalls++;
    if (url === 'https://api.deepseek.com/responses') {
      const { sources } = JSON.parse(JSON.parse(options.body).input[1].content);
      if (!sources) {
        extractionCalls++;
        sentRequestId = options.headers['X-Client-Request-Id'];
        received = await (await fixture.app.fetchImpl(url, options)).json();
        throw new Error('供应商已执行，但 HTTP 响应中断');
      }
    }
    return fixture.app.fetchImpl(url, options);
  };
  let remoteAvailable = false;
  const options = () => {
    const service = new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl,
      readPage: fixture.app.nativeImpl.readPage,
    });
    service.providers.model.reconcile = ({ id, kind }) => {
      lookups.push([id, kind]);
      return remoteAvailable ? { status: 'completed', response: received } : { status: 'unknown' };
    };
    return { env: runtimeEnv, fetchImpl, nativeImpl: service };
  };
  const jobAt = async (url, expected) => {
    for (let attempt = 0; attempt < 175; attempt++) {
      const job = await (await fetch(url)).json();
      if (job.status !== 'running') {
        assert.equal(job.status, expected, JSON.stringify(job.rows));
        return job;
      }
      await delay(10);
    }
    assert.fail('获客任务未及时进入' + expected);
  };
  let id;
  let request;
  await withApp(options(), async (origin) => {
    const jobs = origin + '/api/v1/acquisition/jobs';
    const submit = await fetch(jobs, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'paid-recovery-fixture' },
      body: JSON.stringify({
        ...input,
        product: 'roller blinds',
        search_query: 'roller blinds United States',
        target_count: 1,
        research_budget: 1,
      }),
    });
    assert.equal(submit.status, 202);
    ({ id } = await submit.json());
    const pending = await jobAt(jobs + '/' + id, 'partial');
    assert.equal(pending.pendingCandidates[0].progress.stage, 'research');
    assert.equal(pending.pendingCandidates[0].progress.research_usage.model_calls, 1);
    assert.equal(pending.remainingTarget, 1);
    [request] = pending.pendingCandidates[0].progress.requests.filter(
      ({ status, kind }) => status === 'unknown' && kind === 'model_extraction',
    );
    assert.equal(request.kind, 'model_extraction');
    assert.equal(request.id, sentRequestId);
    assert.equal(pending.rows.length, 0);
    assert.equal((await fetch(jobs + '/' + id + '/resume', { method: 'POST' })).status, 409);
  });
  await withApp(options(), async (origin) => {
    const api = origin + '/api/v1';
    const url = api + '/acquisition/jobs/' + id;
    const pending = await jobAt(url, 'partial');
    assert.equal(
      pending.pendingCandidates[0].progress.requests.find(({ kind }) => kind === 'model_extraction')
        .id,
      request.id,
    );
    assert.equal(extractionCalls, 1);
    remoteAvailable = true;
    await Promise.all([
      fetch(url + '/resume', { method: 'POST' }),
      fetch(url + '/resume', { method: 'POST' }),
    ]);
    const done = await jobAt(url, 'completed');
    assert.equal(done.inserted, 1);
    assert.equal(done.remainingTarget, 0);
    assert.equal(done.rows[0].source_url, fixture.beacon);
    assert.equal(done.researchUsage.model_calls, 2);
    assert.equal(extractionCalls, 1);
    assert.equal(queryCalls, 1);
    assert.ok(lookups.length >= 2);
    assert.ok(lookups.every(([id, kind]) => id === request.id && kind === 'model_extraction'));
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads.map(({ website }) => website),
      [siteOrigin(fixture.beacon)],
    );
  });
});

test('独立查询在搜索应答丢失后仍能核实并收录两个经营主体', async () => {
  const fixture = officialSitesFixture({
    webResults: ({ atlas, cedar, beacon }) => [atlas, cedar, beacon],
  });
  const requests = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      requests.push({
        id: options.headers['X-Client-Request-Id'],
        query: JSON.parse(options.body).query,
      });
      if (requests.length === 1)
        throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    }
    return fixture.app.fetchImpl(url, options);
  };
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl,
    readPage: async ({ href }) => ({ html: fixture.html(href) }),
    readScraplingPage: fixture.app.nativeImpl.readScraplingPage,
  });
  await withApp({ env, fetchImpl, nativeImpl }, async (origin) => {
    const api = origin + '/api/v1';
    const result = await fetch(api + '/acquisition/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'independent-search' },
      body: JSON.stringify({
        ...input,
        query_mode: 'auto',
        product: 'roller blinds',
        target_count: 3,
        research_budget: 3,
      }),
    });
    assert.equal(result.status, 202);
    const { id } = await result.json();
    let job;
    for (let i = 0; i < 200; i++) {
      job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
      if (job.status !== 'running') break;
      await delay(10);
    }
    assert.equal(job.inserted, 2, JSON.stringify([job.status, job.reason, requests]));
    assert.equal(job.status, 'partial');
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads.map((l) => l.website).sort(),
      [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
    );
    assert.equal(job.rows.filter((row) => row.result === 'review').length, 1);
    assert.equal(requests.length, 3);
    assert.notEqual(requests[0].query, requests[1].query);
    assert.notEqual(requests[0].id, requests[1].id);
    assert.match(requests[2].query, /^site:cedar-shades\.example\.org /);
    assert.equal(new Set(requests.map(({ id }) => id)).size, requests.length);
    const audit = () => fetch(api + '/acquisition/jobs/' + id + '/resume', { method: 'POST' });
    assert.equal((await audit()).status, 409);
    const lookups = [];
    nativeImpl.providers.web.reconcile = async ({ id }) => {
      lookups.push(id);
      return { status: 'completed', response: { results: [], usage: { credits: 3 } } };
    };
    const response = await audit();
    assert.equal(response.status, 200);
    const settled = await response.json();
    assert.equal(settled.status, 'partial');
    assert.equal(settled.searchStats[0].paid_requests[0].usage.credits, 3);
    assert.equal(settled.searchStats[0].status, 'reconciled');
    assert.equal(settled.inserted, 2);
    assert.deepEqual(lookups, [requests[0].id]);
    assert.equal(requests.length, 3);
  });
});

for (const [fault, category, status] of [
  ['body_timeout', 'timeout', 'unknown'],
  [402, 'insufficient_balance', 'failed'],
  [429, 'rate_limit', 'failed'],
  [503, 'server_error', 'unknown'],
  ['ECONNRESET', 'connection_interrupted', 'unknown'],
  ['TimeoutError', 'timeout', 'unknown'],
])
  test('DeepSeek 搜索台账按实际响应分类 ' + fault, async () => {
    const fixture = officialSitesFixture();
    const runtimeEnv = { ...env, WEB_SEARCH_PROVIDER: 'deepseek', WEB_SEARCH_API_KEY: 'fixture' };
    const dispatches = [];
    const fetchImpl = async (url, options) => {
      if (url === 'https://api.deepseek.com/v1/tools/search') {
        dispatches.push(options.headers['X-Client-Request-Id']);
        if (dispatches.length === 1) {
          if (typeof fault === 'number')
            return new Response('private upstream body', {
              status: fault,
              headers: { 'x-request-id': 'supplier-01', 'retry-after': '0' },
            });
          if (fault === 'body_timeout')
            return new Response(
              new ReadableStream({
                start(c) {
                  c.error(new DOMException('body', 'TimeoutError'));
                },
              }),
              { headers: { 'x-request-id': 'body-01' } },
            );
          if (fault === 'TimeoutError') throw new DOMException('private input', fault);
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: fault } });
        }
        return Response.json(
          { results: [{ url: fixture.beacon, title: 'Beacon Shades Limited' }] },
          { headers: { 'x-request-id': 'success-02' } },
        );
      }
      return fixture.app.fetchImpl(url, options);
    };
    const nativeImpl = new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl,
      readPage: fixture.app.nativeImpl.readPage,
    });
    // This fixture isolates the DeepSeek receipt classifier, including its own 402.
    delete nativeImpl.providers.anySearch;
    await withApp({ env: runtimeEnv, fetchImpl, nativeImpl }, async (origin) => {
      const jobs = origin + '/api/v1/acquisition/jobs';
      const submit = await fetch(jobs, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'supplier-fault' },
        body: JSON.stringify({ ...input, product: 'roller blinds', target_count: 1 }),
      });
      assert.equal(submit.status, 202);
      const { id } = await submit.json();
      let job;
      for (let i = 0; i < 200; i++) {
        job = await (await fetch(jobs + '/' + id)).json();
        if (job.status !== 'running') break;
        await delay(10);
      }
      const [request] = job.searchStats[0].paid_requests || [];
      assert.ok(request, '搜索执行记录应包含供应商台账摘要');
      assert.deepEqual(
        [request.id, request.provider, request.kind, request.status, request.error_category],
        [dispatches[0], 'deepseek', 'web_search', status, category],
      );
      assert.equal(
        request.http_status,
        typeof fault === 'number' ? fault : fault === 'body_timeout' ? 200 : undefined,
      );
      assert.equal(
        request.upstream_request_id,
        typeof fault === 'number'
          ? 'supplier-01'
          : fault === 'body_timeout'
            ? 'body-01'
            : undefined,
      );
      assert.ok(Number.isFinite(request.duration_ms));
      assert.equal(request.usage, undefined);
      assert.equal(job.inserted, 1);
      const success = job.searchStats[1].paid_requests?.[0];
      assert.deepEqual([success?.http_status, success?.upstream_request_id], [200, 'success-02']);
      assert.ok(Number.isFinite(success.duration_ms));
      assert.equal(new Set(dispatches).size, dispatches.length);
      assert.doesNotMatch(JSON.stringify(job), /private upstream body|private input/);
    });
  });

test('配置密钥时各市场按实际检索供应商记账，只有 402 回退且重放不重复请求', async () => {
  const site = 'https://pilot-window-shades.example.org/';
  const dispatches = [];
  let fault;
  const native = new NativeAcquisition({
    feishu: { records: async () => [] },
    env: {
      ...env,
      WEB_SEARCH_PROVIDER: 'deepseek',
      WEB_SEARCH_API_KEY: 'deepseek-test',
      ANYSEARCH_API_KEY: 'anysearch-test',
    },
    fetchImpl: async (url, options) => {
      const anySearch = url === 'https://api.anysearch.com/v1/search';
      const { query } = JSON.parse(options.body);
      assert.equal(
        options.headers.Authorization,
        anySearch ? 'Bearer anysearch-test' : 'Bearer deepseek-test',
      );
      dispatches.push([
        anySearch ? 'anysearch' : 'deepseek',
        query,
        options.headers['X-Client-Request-Id'],
      ]);
      if (anySearch && fault)
        return new Response('private upstream body', {
          status: fault,
          headers: { 'x-request-id': 'supplier-id' },
        });
      return Response.json(
        anySearch
          ? {
              code: 0,
              data: {
                results: [
                  { url: site, title: 'Window Shade Supply', snippet: 'Commercial shades' },
                ],
              },
            }
          : { results: [{ url: site, title: 'Window Shade Supply' }] },
      );
    },
  });
  try {
    const discover = (id, country = 'United States') =>
      native.discover(
        { ...input, country },
        {
          country: country === 'worldwide' ? 'United States' : country,
          query: 'commercial roller shades ' + id,
        },
        [],
        {
          discoveryRequestId: id,
        },
      );
    const primary = await discover('primary');
    assert.equal(primary.source, 'anysearch');
    assert.equal(primary.candidates[0].source_url, site);
    assert.deepEqual(
      primary.paid_requests.map(({ provider, status }) => [provider, status]),
      [['anysearch', 'completed']],
    );
    fault = 402;
    const recovered = await discover('fallback');
    assert.equal(recovered.source, 'deepseek');
    assert.deepEqual(
      recovered.paid_requests.map(({ provider, status, http_status }) => [
        provider,
        status,
        http_status,
      ]),
      [
        ['anysearch', 'failed', 402],
        ['deepseek', 'completed', 200],
      ],
    );
    assert.equal(recovered.paid_requests[0].upstream_request_id, 'supplier-id');
    assert.notEqual(recovered.paid_requests[0].id, recovered.paid_requests[1].id);
    assert.deepEqual(await discover('fallback'), recovered);
    const interrupted = native.store.get('fallback');
    interrupted.paid_requests[recovered.paid_requests[0].id].status = 'pending';
    native.store.save(interrupted);
    assert.equal(await native.discoveryReady('fallback'), true);
    assert.deepEqual(await discover('fallback'), recovered);
    fault = 503;
    await assert.rejects(discover('unknown'), { code: 'ACQUISITION_PAID_UNKNOWN' });
    assert.equal(await native.discoveryReady('unknown'), false);
    await assert.rejects(discover('unknown'), { code: 'ACQUISITION_PAID_UNKNOWN' });
    fault = undefined;
    assert.equal((await discover('canada', 'Canada')).source, 'anysearch');
    assert.equal((await discover('worldwide', 'worldwide')).source, 'anysearch');
    assert.deepEqual(
      dispatches.map(([provider]) => provider),
      ['anysearch', 'anysearch', 'deepseek', 'anysearch', 'anysearch', 'anysearch'],
    );
    assert.equal(dispatches[1][1], dispatches[2][1]);
  } finally {
    native.close();
  }
});

test('直读已取得经营原文时不为无关缺页追加浏览器', async () => {
  const fixture = officialSitesFixture({ webResults: ({ atlas, beacon }) => [atlas, beacon] });
  const visits = [];
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl: fixture.app.fetchImpl,
    readPage: async ({ href }) => ({
      html: [fixture.atlas, fixture.beacon].includes(href)
        ? fixture.html(href) + '<a href="/contact">Contact</a>'
        : '',
    }),
    readScraplingPage: async (url) => {
      visits.push(url);
      return { status: 'empty' };
    },
  });
  await withApp({ ...fixture.app, nativeImpl }, async (base) => {
    const job = await runWebsiteJob(base, 2, 'static-with-missing-contact');
    assert.equal(job.inserted, 2);
    assert.deepEqual(visits, []);
  });
});

test('连续超时按站退避且整轮补抓预算耗尽后仍收录两个直读官网', async () => {
  const fixture = officialSitesFixture();
  const dead = [1, 2, 3].map((i) => 'https://timeout.example.org/store/' + i + '/');
  const other = [1, 2, 3, 4].map((i) => 'https://blocked-' + i + '.example.org/');
  const urls = [...dead, ...other, fixture.atlas, fixture.beacon];
  const visits = [];
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/search')) return json({ results: urls.map((url) => ({ url, title: url })) });
    if (url.endsWith('/extract')) return json({ results: [] });
    return fixture.app.fetchImpl(url, options);
  };
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl,
    readPage: async ({ href }) => ({
      html: [fixture.atlas, fixture.beacon].includes(href)
        ? fixture.html(href)
        : '<noscript>Enable JavaScript</noscript>',
    }),
    readScraplingPage: async (url) => {
      visits.push(url);
      return { status: 'timeout', failure_reason: 'page_timeout' };
    },
  });
  await withApp({ env, fetchImpl, nativeImpl }, async (base) => {
    const job = await runWebsiteJob(base, 2, 'browser-budget');
    assert.equal(job.inserted, 2);
    assert.ok(visits.length <= 4, '实际补抓 ' + visits.join(','));
    assert.ok(visits.filter((v) => v.startsWith('https://timeout.example.org')).length <= 2);
    assert.ok(
      job.rows
        .flatMap((r) => r.collection_attempts || [])
        .some((a) => a.failure_reason === 'round_browser_budget'),
    );
    assert.deepEqual(
      (await (await fetch(base + '/api/v1/leads/real/list')).json()).leads
        .map((l) => l.website)
        .sort(),
      [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
    );
  });
});

test('单个企业研究应答丢失后继续处理两个独立候选', async () => {
  const fixture = officialSitesFixture({
    webResults: ({ cedar, atlas, beacon }) => [cedar, atlas, beacon],
  });
  let interrupted;
  const fetchImpl = async (url, options) => {
    if (
      url.endsWith('/responses') &&
      !interrupted &&
      fixtureResearchInput(JSON.parse(options.body)).pages?.some(
        ({ source_url }) => source_url === fixture.cedar,
      )
    ) {
      interrupted = options.headers['X-Client-Request-Id'];
      throw new Error('供应商已接收');
    }
    return fixture.app.fetchImpl(url, options);
  };
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl,
    readPage: fixture.app.nativeImpl.readPage,
    readScraplingPage: fixture.app.nativeImpl.readScraplingPage,
  });
  await withApp({ env, fetchImpl, nativeImpl }, async (origin) => {
    const api = origin + '/api/v1';
    const result = await fetch(api + '/acquisition/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'independent-research' },
      body: JSON.stringify({
        ...input,
        product: 'roller blinds',
        target_count: 2,
        research_budget: 3,
      }),
    });
    assert.equal(result.status, 202);
    const { id } = await result.json();
    let job;
    for (let i = 0; i < 200; i++) {
      job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
      if (job.status !== 'running') break;
      await delay(10);
    }
    assert.equal(job.inserted, 2, job.reason);
    assert.deepEqual(
      job.pendingCandidates.map((item) => [
        item.source_url,
        item.progress.requests.find(({ kind }) => kind === 'model_extraction').id,
      ]),
      [[fixture.cedar, interrupted]],
    );
    assert.equal(job.researched, 3);
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads.map((l) => l.website).sort(),
      [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
    );
  });
});

test('付费搜索失去应答时恢复保持原游标，供应商核对后消费同批候选', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-search-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = officialSitesFixture();
  const runtimeEnv = { ...env, BATCH_DB_PATH: join(dir, 'acquisition.sqlite') };
  let queries = 0;
  let lostQuery;
  let queriesBeforeRestart;
  let providerResult;
  let sentRequestId;
  let responseAvailable = false;
  const checks = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      queries++;
      const query = JSON.parse(options.body).query;
      if (queries > 1) {
        assert.notEqual(query, lostQuery);
        return json({ results: [], usage: { credits: 0 } });
      }
      lostQuery = query;
      sentRequestId = options.headers['X-Client-Request-Id'];
      providerResult = await (await fixture.app.fetchImpl(url, options)).json();
      throw new Error('搜索应答丢失');
    }
    return fixture.app.fetchImpl(url, options);
  };
  const options = () => {
    const nativeImpl = new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl,
      readPage: fixture.app.nativeImpl.readPage,
    });
    nativeImpl.providers.web.reconcile = ({ id, kind }) => {
      checks.push([id, kind]);
      return responseAvailable ? { status: 'completed', response: providerResult } : null;
    };
    return { env: runtimeEnv, fetchImpl, nativeImpl };
  };
  const waitFor = async (url, status) => {
    for (let attempt = 0; attempt < 175; attempt++) {
      const job = await (await fetch(url)).json();
      if (job.status === status) return job;
      await delay(10);
    }
    assert.fail('获客任务未及时进入' + status);
  };
  let id;
  let requestId;
  await withApp(options(), async (origin) => {
    const jobs = origin + '/api/v1/acquisition/jobs';
    const result = await fetch(jobs, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'search-recovery-fixture' },
      body: JSON.stringify({
        ...input,
        product: 'roller blinds',
        target_count: 1,
        research_budget: 1,
      }),
    });
    assert.equal(result.status, 202);
    ({ id } = await result.json());
    const paused = await waitFor(jobs + '/' + id, 'partial');
    queriesBeforeRestart = queries;
    assert.ok(queries > 1);
    assert.equal(paused.searches, queries);
    assert.equal(paused.searchStats[0].paid_requests[0].kind, 'web_search');
    requestId = paused.searchStats[0].paid_requests[0].id;
    assert.equal(requestId, sentRequestId);
    assert.equal(paused.searchStats[0].paid_requests[0].status, 'unknown');
  });
  await withApp(options(), async (origin) => {
    const url = origin + '/api/v1/acquisition/jobs/' + id;
    assert.equal((await fetch(url + '/resume', { method: 'POST' })).status, 409);
    assert.equal(queries, queriesBeforeRestart);
    responseAvailable = true;
    const waited = await fetch(url + '/resume', { method: 'POST' });
    assert.equal(waited.status, 200);
    const done = await waitFor(url, 'completed');
    assert.equal(done.inserted, 1);
    assert.equal(done.rows[0].source_url, fixture.beacon);
    assert.equal(done.searches, queriesBeforeRestart);
    assert.equal(done.searchStats[0].usage.credits, 1);
    assert.equal(queries, queriesBeforeRestart);
    assert.ok(checks.every(([id, kind]) => id === requestId && kind === 'web_search'));
  });
});

for (const [browserStatus, browserReason] of [
  ['failed', 'worker_crashed'],
  ['timeout', 'page_timeout'],
  ['memory_limit', 'worker_memory_limit'],
  ['deferred', 'queue_timeout'],
  [null, 'origin_rate_limit'],
])
  test('资源失败和外部提取未知只延后缺证企业，两个正常官网继续入库：' + browserReason, async () => {
    const shell = 'https://unreadable-recovery.example.org/';
    const rateLimited = browserReason === 'origin_rate_limit';
    const fixture = officialSitesFixture({
      webResults: ({ atlas, beacon }) => [shell, atlas, beacon],
    });
    const extractCalls = [];
    const browserCalls = [];
    const fetchImpl = async (url, options) => {
      if (url === 'https://api.tavily.com/search') {
        return json({
          results: [shell, fixture.atlas, fixture.beacon].map((url) => ({ url, title: url })),
          usage: { credits: 1 },
        });
      }
      if (url === 'https://api.tavily.com/extract') {
        extractCalls.push(JSON.parse(options.body).urls);
        throw new Error('外部提取应答丢失');
      }
      return fixture.app.fetchImpl(url, options);
    };
    const nativeImpl = new NativeAcquisition({
      env,
      fetchImpl,
      readPage: async (url) =>
        url.href === shell
          ? rateLimited
            ? { http_status: 429, html: '<p>Too many requests</p>' }
            : { html: '<noscript>Enable JavaScript</noscript>' }
          : { html: fixture.html(url.href) },
      readScraplingPage: async (url) => {
        browserCalls.push(url);
        return {
          status: browserStatus,
          failure_reason: browserReason,
          ...(browserStatus === 'deferred'
            ? { resource_wait: { reason: 'low_memory', wait_ms: 100, end: 'queue_timeout' } }
            : {}),
        };
      },
    });
    await withApp({ env, fetchImpl, nativeImpl }, async (origin) => {
      const api = origin + '/api/v1';
      const response = await fetch(api + '/acquisition/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'fallback-fixture' },
        body: JSON.stringify({
          ...input,
          product: 'roller blinds',
          target_count: 2,
          research_budget: 3,
        }),
      });
      assert.equal(response.status, 202);
      const { id } = await response.json();
      let job;
      for (let attempt = 0; attempt < 125; attempt++) {
        job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
        if (job.status !== 'running') break;
        await delay(10);
      }
      assert.equal(job.status, 'completed');
      assert.deepEqual(
        job.rows.map(({ source_url, result }) => [source_url, result]),
        [
          [shell, 'collection_failed'],
          [fixture.atlas, 'inserted'],
          [fixture.beacon, 'inserted'],
        ],
      );
      assert.deepEqual(
        job.rows[0].collection_attempts.map(({ method, status, failure_reason }) => [
          method,
          status,
          failure_reason ?? null,
        ]),
        rateLimited
          ? [['node', 'failed', null]]
          : [
              ['node', 'empty', null],
              ['external', 'unknown', 'provider_request_unknown'],
              ['scrapling', browserStatus, browserReason],
            ],
      );
      assert.equal(job.rows[0].review_kind, 'collection_failed');
      assert.equal(job.rows[0].retry_count, 1);
      assert.equal(job.collection_failed, 1);
      assert.equal(job.review, 0);
      assert.equal(job.rows[0].paid_requests?.length ?? 0, rateLimited ? 0 : 1);
      if (rateLimited) {
        assert.equal(job.rows[0].collection_attempts[0].http_status, 429);
      } else {
        const [request] = job.rows[0].paid_requests;
        assert.deepEqual([request.kind, request.status], ['web_extract', 'unknown']);
        assert.equal(job.rows[0].collection_attempts[1].paid_request_id, request.id);
      }
      if (browserStatus === 'deferred')
        assert.equal(job.rows[0].collection_attempts[2].resource_wait.reason, 'low_memory');
      assert.deepEqual(extractCalls, rateLimited ? [] : [[shell]]);
      assert.deepEqual(browserCalls, rateLimited ? [] : [shell]);
      assert.deepEqual(
        (await (await fetch(api + '/leads/real/list')).json()).leads
          .map(({ website }) => website)
          .sort(),
        [siteOrigin(fixture.atlas), siteOrigin(fixture.beacon)],
      );
    });
  });

test('服务正常停止时收回活跃浏览器，重启补抓未保存的网页并保持原候选', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'acquisition-browser-shutdown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = officialSitesFixture({ webResults: ({ atlas }) => [atlas] });
  const runtimeEnv = { ...env, BATCH_DB_PATH: join(dir, 'acquisition.sqlite') };
  const { fetchImpl } = fixture.app;
  let begin;
  const browserStarted = new Promise((resolve) => (begin = resolve));
  let aborted = 0;
  const browserReads = [];
  const options = (hold) => ({
    env: runtimeEnv,
    fetchImpl,
    nativeImpl: new NativeAcquisition({
      env: runtimeEnv,
      fetchImpl,
      readPage: fixture.app.nativeImpl.readPage,
      readScraplingPage: async (url, { signal }) => {
        browserReads.push(url);
        if (!hold) return fixture.app.nativeImpl.readScraplingPage(url);
        begin();
        return new Promise((resolve) =>
          signal?.addEventListener(
            'abort',
            () => {
              aborted++;
              resolve({ status: 'deferred', failure_reason: 'aborted' });
            },
            { once: true },
          ),
        );
      },
    }),
  });
  const app = createApp(options(true));
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  let id;
  try {
    const jobs = 'http://127.0.0.1:' + app.address().port + '/api/v1/acquisition/jobs';
    const response = await fetch(jobs, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'shutdown-fixture' },
      body: JSON.stringify({
        ...input,
        product: 'roller blinds',
        target_count: 1,
        research_budget: 1,
      }),
    });
    assert.equal(response.status, 202);
    ({ id } = await response.json());
    await browserStarted;
    await app.shutdown();
    assert.equal(aborted, 1);
  } finally {
    if (app.listening) await new Promise((resolve) => app.close(resolve));
  }
  await withApp(options(false), async (origin) => {
    const api = origin + '/api/v1';
    let job;
    for (let attempt = 0; attempt < 125; attempt++) {
      job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
      if (job.status === 'completed') break;
      await delay(10);
    }
    assert.equal(job.status, 'completed');
    assert.equal(job.researched, 1);
    assert.equal(job.rows[0].capture.operation_id, id + '-1');
    assert.deepEqual(browserReads, [fixture.atlas, fixture.atlas]);
    assert.deepEqual(
      job.rows[0].collection_attempts
        .filter(({ method }) => method === 'scrapling')
        .map(({ status }) => status),
      ['deferred', 'ok'],
    );
    assert.deepEqual(
      (await (await fetch(api + '/leads/real/list')).json()).leads.map(({ website }) => website),
      [siteOrigin(fixture.atlas)],
    );
  });
});

test('人工收集启动快照清理后，下一批仍能感知发布维护', async (t) => {
  const native = new NativeAcquisition({ env });
  t.after(() => native.close());
  let maintaining = false;
  const finished = new Error('fixture stopped at cleanup');
  t.mock.method(native.store, 'maintainPageSnapshots', ({ isMaintaining }) => {
    assert.equal(isMaintaining(), false);
    maintaining = true;
    assert.equal(isMaintaining(), true);
    throw finished;
  });
  await assert.rejects(
    native.collect(site, { unified: true, isMaintaining: () => maintaining }),
    (error) => error === finished,
  );
});

test('后台快照清理在批次之间让出事件循环，维护开始后保留其余记录', async () => {
  const store = new AcquisitionStore(':memory:', 'bounded-prune');
  const now = Date.parse('2030-02-01T00:00:00Z');
  let maintaining = false;
  try {
    for (let i = 0; i < 32; i++) {
      const url = 'https://company-' + i + '.example.org/';
      store.savePageSnapshot({
        requested_url: url,
        final_url: url,
        acquired_at: '2030-01-01T00:00:00.000Z',
        method: 'node',
        status: 'ok',
        content: 'old archived body '.repeat(10000),
      });
    }
    const remain = () =>
      store.db.prepare('SELECT count(*) AS n FROM acquisition_page_snapshots').get().n;
    const prune = store.prunePageSnapshots({ now, isMaintaining: () => maintaining });
    for (let frame = 0; frame < 20 && remain() === 32; frame++)
      await new Promise((resolve) => setImmediate(resolve));
    assert.ok(remain() < 32 && remain() > 0);
    maintaining = true;
    await prune;
    assert.ok(remain() > 0);
    maintaining = false;
    await store.prunePageSnapshots({ now, isMaintaining: () => maintaining });
    assert.equal(remain(), 0);
  } finally {
    store.close();
  }
});

test('删除未归档的超额快照后重新计算额度，档案快照还在额度内时保留正文', async () => {
  const store = new AcquisitionStore(':memory:', 'two-pass-quota');
  const make = (name, day, content) => {
    const url = 'https://' + name + '.example.org/';
    return store.savePageSnapshot({
      requested_url: url,
      final_url: url,
      acquired_at: '2030-01-' + day + 'T00:00:00.000Z',
      method: 'node',
      status: 'ok',
      content,
    });
  };
  try {
    const newest = make('new', 31, 'new');
    const overflow = make('oversized', 30, 'overflow'.repeat(400));
    const history = make('history', 29, 'archived');
    const bytes = store.db.prepare(
      'SELECT length(CAST(data AS BLOB)) AS size FROM acquisition_page_snapshots WHERE id=?',
    );
    store.snapshotCacheBytes =
      bytes.get(newest.snapshot_id).size + bytes.get(history.snapshot_id).size;
    store.db
      .prepare('INSERT INTO acquisition_snapshot_history_refs VALUES(?,?)')
      .run('two-pass-quota', history.snapshot_id);
    await store.prunePageSnapshots({ now: Date.parse('2030-02-01T00:00:00Z') });
    assert.equal(store.snapshotById(overflow.snapshot_id), null);
    assert.equal(store.snapshotById(newest.snapshot_id).content, 'new');
    assert.equal(store.snapshotById(history.snapshot_id).content, 'archived');
  } finally {
    store.close();
  }
});

test('快照保留期和缓存容量只清理未引用页面，保留在途和档案原文', async () => {
  const store = new AcquisitionStore(':memory:', 'retention-fixture', { snapshotCacheBytes: 550 });
  const now = Date.parse('2030-02-01T00:00:00Z');
  const snapshot = (name, date, operationId) => {
    const url = 'https://' + name + '.example.org/';
    return store.savePageSnapshot(
      {
        requested_url: url,
        final_url: url,
        acquired_at: date,
        method: 'node',
        status: 'ok',
        content: name + ' independent frozen original website evidence. '.repeat(4),
      },
      { operationId },
    );
  };
  try {
    const old = '2030-01-12T00:00:00.000Z';
    const active = store.begin('active-fixture-operation', {}).operation;
    const archived = store.begin('archived-fixture-operation', {}).operation;
    const inFlight = snapshot('active', old, active.id);
    const history = snapshot('archive', old);
    const legacyPin = snapshot('archive-unquoted', old, archived.id);
    archived.state = 'completed';
    archived.collection_attempts = [{ snapshot_id: legacyPin.snapshot_id }];
    archived.output = {
      research: {
        facts: [
          {
            snapshot_id: history.snapshot_id,
            quote: 'independent frozen original website evidence',
          },
        ],
      },
    };
    store.save(archived);
    const expired = snapshot('old-unreferenced', old);
    const overflow = snapshot('overflow', '2030-01-31T22:00:00.000Z');
    const latest = snapshot('latest', '2030-01-31T23:00:00.000Z');
    await store.prunePageSnapshots({ now });
    assert.equal(store.snapshotById(inFlight.snapshot_id).content, inFlight.content);
    assert.equal(store.snapshotById(history.snapshot_id).content, history.content);
    assert.equal(store.snapshotById(legacyPin.snapshot_id).body_pruned, true);
    assert.equal(store.snapshotById(legacyPin.snapshot_id).content, undefined);
    assert.equal(store.snapshotById(expired.snapshot_id), null);
    assert.equal(store.snapshotById(overflow.snapshot_id), null);
    assert.equal(store.snapshotById(latest.snapshot_id).content, latest.content);
    const explicitlyRefetched = snapshot('archive-unquoted', old, active.id);
    assert.equal(explicitlyRefetched.snapshot_id, legacyPin.snapshot_id);
    assert.equal(store.snapshotById(legacyPin.snapshot_id).content, legacyPin.content);
  } finally {
    store.close();
  }
});

async function runWebsiteJob(base, target = 3, key = 'isolated-websites', researchBudget) {
  return settledAcquisitionJob(base, await startWebsiteJob(base, target, key, researchBudget));
}

async function startWebsiteJob(base, target, key, researchBudget) {
  const api = base + '/api/v1';
  const response = await fetch(api + '/acquisition/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({
      ...input,
      product: 'window coverings',
      product_scope: 'all',
      target_count: target,
      ...(researchBudget ? { research_budget: researchBudget } : {}),
    }),
  });
  assert.equal(response.status, 202);
  return (await response.json()).id;
}

async function settledAcquisitionJob(base, id) {
  const api = base + '/api/v1';
  let job;
  for (let n = 0; n < 400; n++) {
    job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
    if (job.status !== 'running') return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`隔离任务 ${id} 未结束（已研究 ${job.researched} 家）`);
}

function mockOfficialSites(t, html) {
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '23.37.80.10', family: 4 }]);
  t.mock.method(https, 'request', (url, { headers }, respond) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([
        Buffer.from(html(new URL(url.pathname, `https://${headers.Host}`).href)),
      ]);
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html; charset=utf-8' };
      respond(response);
    };
    return request;
  });
  syncBuiltinESMExports();
}

function damageSnapshot(path, snapshotId) {
  const db = new DatabaseSync(path);
  try {
    const changed = db
      .prepare(
        `UPDATE acquisition_page_snapshots
       SET data=json_set(data,'$.content',json_extract(data,'$.content') || '<!-- altered -->')
       WHERE id=?`,
      )
      .run(snapshotId);
    assert.equal(changed.changes, 1);
  } finally {
    db.close();
  }
}

test('正常官网任务忽略 Places 环境配置，重启后可读回两个网站档案和缺证结果', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'website-only-acquisition-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { app, atlas, beacon, cedar, html } = officialSitesFixture({
    webResults: ({ atlas, beacon, cedar }) => [atlas, cedar, beacon],
  });
  app.nativeImpl.close();
  let placesCalls = 0;
  const options = {
    env: {
      ...app.env,
      GOOGLE_PLACES_API_KEY: 'fixture-places-key',
      GOOGLE_PLACES_IDS_ONLY: 'true',
      BATCH_DB_PATH: join(directory, 'jobs.sqlite'),
      ACQUISITION_DB_PATH: join(directory, 'acquisition.sqlite'),
    },
    fetchImpl: (url, options) => {
      if (new URL(url).hostname === 'places.googleapis.com') placesCalls++;
      return app.fetchImpl(url, options);
    },
  };
  mockOfficialSites(t, html);
  let completedId;
  await withApp(options, async (base) => {
    const job = await runWebsiteJob(base, 3, 'isolated-websites', 3);
    assert.equal(placesCalls, 0);
    assert.equal(job.status, 'partial');
    assert.equal(job.inserted, 2);
    assert.equal(job.mapComparison, undefined);
    assert.ok(job.searchStats.every(({ maps }) => maps === undefined));
    assert.deepEqual(
      job.rows.map(({ source_url, result }) => [source_url, result]),
      [
        [atlas, 'inserted'],
        [beacon, 'inserted'],
        [cedar, 'review'],
      ],
    );
    completedId = job.id;
  });
  const previous = new DatabaseSync(options.env.BATCH_DB_PATH);
  try {
    const old = JSON.parse(
      previous.prepare('SELECT data FROM jobs WHERE id=?').get(completedId).data,
    );
    old.id = 'historical-places-run';
    old.mapComparisonVersion = 1;
    old.rows[0].discovery_sources = [{ kind: 'maps', reference: 'legacy-showroom-7' }];
    previous
      .prepare('INSERT INTO jobs VALUES(?,?,?,?)')
      .run(old.id, old.id, 'legacy', JSON.stringify(old));
  } finally {
    previous.close();
  }
  await withApp(
    { ...options, fetchImpl: async (url) => assert.fail(`档案读回发起了请求 ${url}`) },
    async (base) => {
      const api = base + '/api/v1';
      const resumed = await (await fetch(api + '/acquisition/jobs/' + completedId)).json();
      assert.equal(resumed.inserted, 2);
      assert.equal(resumed.rows.find(({ source_url }) => source_url === cedar)?.result, 'review');
      const historical = await (
        await fetch(api + '/acquisition/jobs/historical-places-run')
      ).json();
      assert.equal(historical.rows[0].discovery_sources[0].reference, 'legacy-showroom-7');
      assert.equal(historical.inserted, 2);
      const { leads } = await (await fetch(api + '/leads/real/list')).json();
      assert.deepEqual(leads.map(({ name }) => name).sort(), [
        'Atlas Shades Limited',
        'Beacon Shades Limited',
      ]);
      for (const { id, name } of leads) {
        const { lead } = await (await fetch(api + '/leads/real/' + id)).json();
        assert.deepEqual(
          lead.acquisitionSources.map(({ source_kind, source_url }) => [source_kind, source_url]),
          [['web', name === 'Atlas Shades Limited' ? atlas : beacon]],
        );
      }
    },
  );
});

test('共享身份快照损坏时两个市场均暂停自动入库，重启不重放并保留原档案', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2030-01-01T08:59:45Z') });
  const directory = mkdtempSync(join(tmpdir(), 'acquisition-identity-integrity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let compare = false;
  const { app, atlas, beacon, cedar, html } = officialSitesFixture({
    webResults: ({ atlas, beacon, cedar, query }) =>
      !compare ? [cedar, atlas] : [/Canada/i.test(query) ? beacon : atlas],
  });
  app.nativeImpl.close();
  mockOfficialSites(t, html);
  const canadaEnteredModel = Promise.withResolvers();
  const releaseCanadaModel = Promise.withResolvers();
  const options = {
    env: {
      TAVILY_API_KEY: env.TAVILY_API_KEY,
      DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
      DEEPSEEK_MODEL: env.DEEPSEEK_MODEL,
      BATCH_DB_PATH: join(directory, 'jobs.sqlite'),
      ACQUISITION_DB_PATH: join(directory, 'acquisition.sqlite'),
      SCHEDULE_DB_PATH: join(directory, 'schedules.sqlite'),
    },
    async fetchImpl(url, request) {
      if (compare && url === 'https://api.tavily.com/search' && /United States/.test(request.body))
        await canadaEnteredModel.promise;
      if (
        compare &&
        url === 'https://api.deepseek.com/responses' &&
        request.body.includes(beacon)
      ) {
        canadaEnteredModel.resolve();
        await releaseCanadaModel.promise;
      }
      return app.fetchImpl(url, request);
    },
  };
  const schedules = '/api/v1/acquisition/schedules';
  const jobs = '/api/v1/acquisition/jobs';
  let ids;
  let recordId;
  let originalId;
  let reviewIndex;
  await withApp(options, async (base) => {
    const original = await runWebsiteJob(base, 2, 'identity-seed-atlas', 2);
    assert.equal(original.inserted, 1);
    reviewIndex = original.rows.findIndex(
      ({ source_url, result }) => source_url === cedar && result === 'review',
    );
    assert.ok(reviewIndex >= 0);
    originalId = original.id;
    const captured = original.rows.find(({ result }) => result === 'inserted');
    recordId = captured.record_id;
    const { snapshot_id } = captured.collection_attempts.find(({ status }) => status === 'ok');
    damageSnapshot(options.env.ACQUISITION_DB_PATH, snapshot_id);
    for (const country of ['United States', 'Canada']) {
      const response = await fetch(base + schedules, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': `identity-plan-${country.replaceAll(' ', '-')}`,
        },
        body: JSON.stringify({
          name: `Identity ${country}`,
          input: {
            ...input,
            country,
            product: 'window coverings',
            product_scope: 'all',
            search_query: `window coverings ${country}`,
            target_count: 1,
            research_budget: 1,
          },
          timing: { repeat: 'once', startDate: '2030-01-01', times: ['09:00'], timezone: 'UTC' },
        }),
      });
      assert.equal(response.status, 201, JSON.stringify(await response.json()));
    }
    compare = true;
    t.mock.timers.tick(15000);
    const { schedules: triggered } = await (await fetch(base + schedules)).json();
    const usa = triggered.find(({ input }) => input.country === 'United States');
    const canada = triggered.find(({ input }) => input.country === 'Canada');
    assert.equal(usa.runs, 1);
    assert.equal(canada.runs, 1);
    ids = [usa.lastJobId, canada.lastJobId];
    let detected;
    try {
      detected = await settledAcquisitionJob(base, ids[0]);
    } finally {
      releaseCanadaModel.resolve();
    }
    const independent = await settledAcquisitionJob(base, ids[1]);
    assert.deepEqual(
      [detected, independent].map(({ status, reason, inserted }) => [status, reason, inserted]),
      [
        ['paused', 'identity_integrity', 0],
        ['paused', 'identity_integrity', 0],
      ],
      JSON.stringify([detected, independent].map(({ rows }) => rows.map(({ result }) => result))),
    );
  });
  const external = [];
  let manualReview = false;
  await withApp(
    {
      ...options,
      fetchImpl: async (url, request) => {
        if (manualReview) return options.fetchImpl(url, request);
        external.push(url);
        throw new Error('仅从本地数据库读回');
      },
    },
    async (base) => {
      assert.equal((await fetch(base + '/api/health')).status, 200);
      for (const id of ids) {
        const job = await settledAcquisitionJob(base, id);
        assert.deepEqual(
          [job.status, job.reason, job.inserted],
          ['paused', 'identity_integrity', 0],
        );
        const resume = await fetch(`${base}${jobs}/${id}/resume`, { method: 'POST' });
        assert.equal(resume.status, 409);
        assert.match((await resume.json()).error, /共享身份核验/);
      }
      const { leads } = await (await fetch(base + '/api/v1/leads/real/list')).json();
      assert.deepEqual(
        leads.map(({ id, name }) => [id, name]),
        [[recordId, 'Atlas Shades Limited']],
      );
      const detail = await fetch(base + '/api/v1/leads/real/' + recordId);
      assert.equal(detail.status, 200);
      const { lead } = await detail.json();
      assert.deepEqual(lead.emailChecks, []);
      assert.deepEqual(
        lead.acquisitionSources.map(({ source_url }) => source_url),
        [atlas],
      );
      assert.deepEqual(external, []);
      manualReview = true;
      const review = await fetch(`${base}${jobs}/${originalId}/reviews/${reviewIndex}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'identity-manual-review',
        },
        body: JSON.stringify({ source_url: beacon, actor: 'Test reviewer' }),
      });
      assert.equal(review.status, 200);
      const { resolution } = await review.json();
      assert.equal(resolution.status, 'inserted', JSON.stringify(resolution));
      const archive = await (
        await fetch(base + '/api/v1/leads/real/' + resolution.record_id)
      ).json();
      assert.deepEqual(
        archive.lead.acquisitionSources.map(({ source_url, mode }) => [source_url, mode]),
        [[beacon, 'manual']],
      );
      assert.equal((await settledAcquisitionJob(base, ids[1])).reason, 'identity_integrity');
    },
  );
});

test('续跑引用超出缓存期限的损坏身份快照时暂停原操作', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2030-01-01T00:00:00Z') });
  const directory = mkdtempSync(join(tmpdir(), 'acquisition-identity-resume-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { app, html } = officialSitesFixture();
  app.nativeImpl.close();
  mockOfficialSites(t, html);
  const modelEntered = Promise.withResolvers();
  const releaseModel = Promise.withResolvers();
  const env = {
    ...app.env,
    FEISHU_APP_ID: '',
    BATCH_DB_PATH: join(directory, 'jobs.sqlite'),
    ACQUISITION_DB_PATH: join(directory, 'acquisition.sqlite'),
  };
  const server = createApp({
    env,
    fetchImpl: async (url, request) => {
      if (url === 'https://api.deepseek.com/responses') {
        const body = JSON.parse(request.body);
        if (body.text.format.name === 'acquisition_search_queries')
          return fixtureResearchReply(body, { queries: [] });
        modelEntered.resolve();
        await releaseModel.promise;
      }
      return app.fetchImpl(url, request);
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let id;
  let snapshotId;
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    id = await startWebsiteJob(base, 1, 'identity-pinned-snapshot');
    await modelEntered.promise;
    const job = await (await fetch(`${base}/api/v1/acquisition/jobs/${id}`)).json();
    snapshotId = job.currentProgress.collection_attempts.find(
      ({ status }) => status === 'ok',
    ).snapshot_id;
    const shutdown = server.shutdown();
    releaseModel.resolve();
    await shutdown;
  } finally {
    releaseModel.resolve();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  damageSnapshot(env.ACQUISITION_DB_PATH, snapshotId);
  t.mock.timers.setTime(Date.now() + 25 * 60 * 60 * 1000);
  await withApp({ env, fetchImpl: app.fetchImpl }, async (base) => {
    const url = `${base}/api/v1/acquisition/jobs/${id}`;
    for (let attempt = 0; attempt < 200; attempt++) {
      const job = await (await fetch(url)).json();
      if (job.reason !== 'checkpointed' && job.status !== 'running') {
        assert.deepEqual(
          [job.status, job.reason, job.inserted],
          ['paused', 'identity_integrity', 0],
        );
        assert.equal(job.current.operation_id, `${id}-1`);
        const { leads } = await (await fetch(base + '/api/v1/leads/real/list')).json();
        assert.deepEqual(leads, []);
        return;
      }
      await delay(10);
    }
    assert.fail('同一操作未恢复到身份核验暂停');
  });
});

async function withWebsiteCustodyJob(candidates, pages, target, verify) {
  const researched = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search')
      return json({
        results: [...candidates].map(([url, { name, identity }]) => ({
          url,
          title: identity || name,
        })),
      });
    if (url === 'https://api.tavily.com/extract') return json({ results: [] });
    if (url === 'https://api.deepseek.com/responses') {
      const request = JSON.parse(options.body);
      if (request.text.format.name === 'acquisition_search_queries')
        return fixtureResearchReply(request, { queries: [] });
      const { pages, sources } = fixtureResearchInput(request);
      const source = pages?.find(({ source_url }) => candidates.has(source_url))?.source_url;
      const extraction = () => {
        researched.push(source);
        const { name, identity, supply } = candidates.get(source);
        const evidence = (value, quote) => ({ value, quote, source_url: source });
        return {
          company_name: evidence(name, identity),
          entity_type: evidence('business', supply),
          admission_facts: [evidence('complete_supply', supply)],
          products: [{ ...evidence('blinds', supply), window_use: 'window_covering' }],
        };
      };
      return fixtureResearchReply(
        request,
        sources
          ? {
              result: 'relevant',
              sources: sources.map(({ i }) => i),
              reason: '当前文案描述供应窗饰',
            }
          : extraction(),
      );
    }
    throw new Error('非隔离端点 ' + url);
  };
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl,
    readPage: async ({ href }) => ({ html: pages.get(href) || '' }),
    readScraplingPage: async () => ({ final_url: null, status: 'unavailable' }),
  });
  await withApp({ env, fetchImpl, nativeImpl }, async (base) => {
    const job = await runWebsiteJob(base, target, 'website-custody');
    const { leads } = await (await fetch(base + '/api/v1/leads/real/list')).json();
    verify(job, leads, researched);
  });
}

test('自然搜索中的承包商目录商家档案保持待核实，客户库没有官网错绑', async () => {
  const root = 'https://www.excellentcontractor.com/';
  const profile = root + '71004/window-products-awning-blind-shade-company';
  const name = 'Window Products Awning, Blind & Shade Company';
  const title = name + ' Awning, Blind & Shade Company | Custom Blinds & Awnings in Branford, CT';
  const supply =
    'Our expertise spans blinds, shades, shutters, draperies, and exterior solar solutions, serving residential and commercial clients across the state.';
  const profileHtml = `<title>${title}</title><h1>Custom Window Coverings & Awnings in Branford, CT</h1>
    <p>${supply}</p><a href="/contact?business_id=71004">Contact</a>
    <a href="https://www.windowproductsct.com" rel="nofollow">${name}</a>
    <button data-modal="/modals/review.php?business_id=71004&amp;review_id=0">Write a Review</button>
    <a data-modal="/modals/business-menu.php?business_id=71004">Update<span> Listing</span></a>
    <div>Get in touch with local recommended door and window contractors</div>`;
  const homeHtml = `<title>Compare Local Construction Contractors Near You</title>
    <h1>Compare Local Construction Contractors</h1>
    <p>Browse construction contractor profiles to see which building services are offered locally.
    Examine company details, read customer experiences and contact suitable contractors to discuss your construction project and request an estimate.</p>`;
  const candidates = new Map([[profile, { name, identity: title, supply }]]);
  const pages = new Map([
    [profile, profileHtml],
    [root, homeHtml],
  ]);
  await withWebsiteCustodyJob(candidates, pages, 1, (job, leads, researched) => {
    assert.deepEqual(
      leads.map(({ website }) => website),
      [],
    );
    assert.equal(job.inserted, 0);
    assert.deepEqual(
      job.rows.map(({ source_url, result }) => [source_url, result]),
      [[profile, 'review']],
    );
    assert.match(job.rows[0].reason, /第三方.*独立官网/);
    assert.deepEqual(researched, []);
    assert.deepEqual(
      job.rows[0].collection_attempts
        .filter(({ status }) => status === 'ok')
        .map(({ requested_url }) => requested_url),
      [root, profile],
    );
  });
});

test('协会会员页的产品与名称不能绑定到协会域名', async () => {
  const profile = 'https://members.example.org/members/north/';
  const name = 'North Window Products';
  const supply = 'We supply custom roller blinds for residential windows and commercial buildings.';
  const candidates = new Map([[profile, { name, identity: name, supply }]]);
  const pages = new Map([
    [
      profile,
      '<h1>Member Profile</h1><h2>' +
        name +
        '</h2><p>' +
        supply +
        '</p><a href="/members/">Back to member directory</a>',
    ],
  ]);
  await withWebsiteCustodyJob(candidates, pages, 1, (job, leads) => {
    assert.deepEqual(
      leads.map((l) => l.website),
      [],
    );
    assert.equal(job.rows[0].result, 'review');
  });
});

test('经营目录及采购档案待核实，独立官网和带数字与评价的自营产品页分别入库', async () => {
  const directoryRoot = 'https://www.contractorsup.com/';
  const directory = directoryRoot + '140956/';
  const procurement = 'https://buy.nsw.gov.au/supplier/profile/12468764';
  const localDirectoryRoot = 'https://yourlocalbiz.com.au/';
  const localDirectory =
    localDirectoryRoot +
    'business/perth-metropolitan-region/perth/sola-shade-indoor-outdoor-shutters-blinds/';
  const solaOfficial = 'https://solashade.com.au/';
  const officialRoot = 'https://www.windowproductsct.com/';
  const official = officialRoot + 'window-products-contact/';
  const productRoot = 'https://shadeatelier.example.org/';
  const product = productRoot + '71004/roller-blind';
  const directoryName = 'Directory Fixture Shades';
  const officialName = 'Window Products, Awning, Blind & Shade Company';
  const productName = 'Shade Atelier';
  const generalSupply =
    'We supply custom roller blinds for residential windows and commercial buildings.';
  const officialSupply = `${officialName} is your source for custom blinds, shades, sheer shades, shutters, draperies, awnings, and more.`;
  // Directory excerpts from AU-1-B row 50.
  const localDirectorySupply =
    'Sola Shade Pty Ltd has supplied and installed superior quality indoor and outdoor blinds, shutters, awnings, and shade systems in Perth since 1987.';
  const candidates = new Map([
    [directory, { name: directoryName, identity: directoryName, supply: generalSupply }],
    [procurement, { name: 'PAMIDO PTY LTD' }],
    [
      localDirectory,
      { name: 'Sola Shade Pty Ltd', identity: 'Sola Shade Pty Ltd', supply: localDirectorySupply },
    ],
    [official, { name: officialName, identity: officialName, supply: officialSupply }],
    [product, { name: productName, identity: productName, supply: generalSupply }],
  ]);
  const pages = new Map([
    [directory, `<h1>${directoryName}</h1><p>${generalSupply}</p>`],
    [
      directoryRoot,
      `<h1>Looking for Remodeling Contractors Near You?</h1>
      <p>Explore remodeling businesses in your area offering home renovations, interior upgrades and property improvements.
      Read customer feedback, check which projects each provider handles and reach out to contractors about estimates and availability.</p>
      <a href="/signup">Add Your Business</a>`,
    ],
    [
      procurement,
      '<h1>PAMIDO PTY LTD</h1><p>This supplier has self-identified in the following products and services.</p>',
    ],
    [
      localDirectory,
      `<h1>Sola Shade | Indoor &amp; Outdoor Shutters &amp; Blinds</h1><p>${localDirectorySupply}</p>
      <a href="${solaOfficial}">Website</a><a href="/add-listing/">Add Listing</a>`,
    ],
    [
      localDirectoryRoot,
      '<h1>Australian Business Directory</h1><h2>New businesses listings!</h2><a href="/add-listing/">Add Your Business</a>',
    ],
    [
      official,
      `<h1>Contact Window Products Awning Blind &amp; Shade Co Branford CT</h1>
      <p>Our new address: 3 Research Drive, Unit 9, Branford CT 06405</p><p>${officialSupply}</p>`,
    ],
    [
      product,
      `<h1>${productName}</h1><p>${generalSupply}</p>
      <button data-review="/products/review?business_id=71004">Write a Review</button>
      <p>Customer review: Explore independent contractor profiles at your local trade fair.</p>`,
    ],
    [
      productRoot,
      `<h1>${productName}</h1><p>Explore our custom roller blind profiles.</p>
      <p>Find us in the Australian Business Directory.</p>
      <a href="${localDirectoryRoot}add-listing/">Add Your Business</a>`,
    ],
  ]);
  await withWebsiteCustodyJob(candidates, pages, 2, (job, leads, researched) => {
    assert.deepEqual(
      leads.map(({ name, website }) => [name, website]).sort(),
      [
        [productName, siteOrigin(product)],
        [officialName, siteOrigin(official)],
      ],
      JSON.stringify(
        job.rows.map(({ source_url, result, reason }) => [source_url, result, reason]),
      ),
    );
    assert.equal(job.inserted, 2);
    assert.deepEqual(researched, [official, product]);
    assert.deepEqual(
      job.rows.map(({ source_url, result }) => [source_url, result]),
      [
        [directory, 'review'],
        [procurement, 'review'],
        [localDirectory, 'review'],
        [official, 'inserted'],
        [product, 'inserted'],
      ],
    );
    const directoryRow = job.rows.find(({ source_url }) => source_url === localDirectory);
    assert.match(directoryRow.reason, /第三方.*独立官网/);
    assert.equal(directoryRow.record_id, undefined);
    assert.ok(
      directoryRow.collection_attempts.some(
        ({ final_url, status }) => final_url === localDirectoryRoot && status === 'ok',
      ),
    );
  });
});

test('任务在遗留供应商注入存在时只采纳官网查询结果', async () => {
  const fixture = officialSitesFixture();
  let calls = 0;
  const nativeImpl = new NativeAcquisition({
    env,
    fetchImpl: fixture.app.fetchImpl,
    readPage: fixture.app.nativeImpl.readPage,
    mapsProvider: {
      name: 'retired',
      search: async () => {
        calls++;
        return { places: [] };
      },
    },
  });
  await withApp({ ...fixture.app, nativeImpl }, async (base) => {
    const job = await runWebsiteJob(base, 1);
    assert.equal(calls, 0);
    assert.equal(job.mapComparison, undefined);
    assert.deepEqual(
      job.rows.map((row) => row.source_url),
      [fixture.beacon],
    );
  });
});

test('官网拒绝无法从原文核对的模型身份引文', async () => {
  const { app } = officialSitesFixture({
    fakeIdentity: true,
    webResults: ({ atlas, beacon, cedar }) => [atlas, beacon, cedar],
  });
  await withApp(app, async (base) => {
    const job = await runWebsiteJob(base);
    assert.equal(job.inserted, 0);
    assert.deepEqual(
      job.rows.filter(({ source_url }) => source_url).map(({ result }) => result),
      ['review', 'review', 'review'],
    );
    const { leads } = await (await fetch(base + '/api/v1/leads/real/list')).json();
    assert.deepEqual(leads, []);
  });
});

test('全球目标跨过六小时和两百家批次，末位只确认一次且读回同一任务', async (t) => {
  const start = Date.parse('2030-01-03T08:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  const directory = mkdtempSync(join(tmpdir(), 'unified-batch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const isolated = {
    ...env,
    BATCH_DB_PATH: join(directory, 'jobs.sqlite'),
    ACQUISITION_DB_PATH: join(directory, 'acquisition.sqlite'),
  };
  const sites = Array.from({ length: 207 }, (_, index) => {
    const name = 'Sample Window Business ' + (index + 100);
    const url = 'https://sample-' + (index + 100) + '.example.org/';
    const retailer = index === 19;
    const country = index === 0 ? 'Canada' : 'United States';
    const quote =
      index === 2
        ? name + ' is my personal blog about choosing roller blinds for the windows in my own home.'
        : name +
          (retailer
            ? ' is a window covering retailer. We sell and install '
            : ' imports and distributes ') +
          'made-to-measure roller blinds for building windows' +
          ' across ' +
          country +
          '.';
    return { url, name, quote, country, retailer, individual: index === 2 };
  });
  const fixtureByUrl = new Map(sites.map((row) => [row.url, row]));
  const f = fixture();
  let offset = 0;
  const paidQueries = [];
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      paidQueries.push(JSON.parse(options.body).query);
      const next = sites.slice(offset, offset + 19);
      if (offset) next.unshift(sites[0]);
      offset += 19;
      return json({ results: next.map(({ url, name }) => ({ url, title: name })) });
    }
    if (url === 'https://api.deepseek.com/responses') {
      const request = JSON.parse(options.body);
      const { pages, sources } = fixtureResearchInput(request);
      if (sources)
        return fixtureResearchReply(request, {
          result: 'relevant',
          sources: sources.map(({ i }) => i),
          reason: 'fixture',
        });
      const source = fixtureByUrl.get(pages[0].source_url);
      const evidence = (value) => ({ value, quote: source.quote, source_url: source.url });
      if (source === sites[0]) t.mock.timers.setTime(start + 6 * 60 * 60 * 1000);
      return fixtureResearchReply(
        request,
        {
          company_name: evidence(source.name),
          entity_type: evidence(source.individual ? 'individual' : 'business'),
          actual_country: source.country ? evidence(source.country) : null,
          customer_type: evidence(source.retailer ? 'retailer' : 'distributor'),
          admission_facts: source.individual ? [] : [evidence('complete_supply')],
          products: [{ ...evidence('roller blinds'), window_use: 'window_covering' }],
        },
        {
          usage: {
            input_tokens: 20,
            output_tokens: 7,
            input_tokens_details: { cached_tokens: 11 },
            total_tokens: 27,
          },
        },
      );
    }
    return f.fetchImpl(url, options);
  };
  const make = () =>
    f.make({
      env: isolated,
      fetchImpl,
      readPage: async ({ href }) => ({ html: '<p>' + fixtureByUrl.get(href)?.quote + '</p>' }),
    });
  const payload = {
    ...input,
    country: 'worldwide',
    product: 'window coverings',
    product_scope: 'all',
    customer_types: ['manufacturer'],
    target_count: 203,
  };
  let jobId;
  const firstService = make();
  let finalWrites = 0;
  await withApp({ env: isolated, nativeImpl: firstService, fetchImpl }, async (origin) => {
    const archive = firstService.feishu;
    const write = archive.write.bind(archive);
    archive.write = async (...args) => {
      const result = await write(...args);
      if (args[4]?.source_url === sites[203].url && ++finalWrites === 1)
        throw new Error('最后一家已写入，响应丢失');
      return result;
    };
    const api = origin + '/api/v1/acquisition/jobs';
    const submit = () =>
      fetch(api, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cross-batch-target' },
        body: JSON.stringify(payload),
      });
    const acknowledgments = await Promise.all([submit(), submit()]);
    assert.deepEqual(
      acknowledgments.map((response) => response.status),
      [202, 202],
    );
    const [firstId, replayId] = await Promise.all(
      acknowledgments.map(async (response) => (await response.json()).id),
    );
    assert.equal(firstId, replayId);
    jobId = firstId;
    assert.equal((await (await submit()).json()).id, jobId);
    let job;
    for (let attempt = 0; attempt < 1200; attempt++) {
      ({
        jobs: [job],
      } = await (await fetch(api + '?summary=1')).json());
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.deepEqual(
      [job.id, job.status, job.reason, job.inserted, job.pending, job.batch.number],
      [jobId, 'paused', 'write_uncertain', 202, 1, 3],
      '最后一家写入尝试次数：' + finalWrites,
    );
    assert.equal(
      (await (await fetch(origin + '/api/v1/leads/real/list')).json()).leads.length,
      203,
    );
  });
  await withApp({ env: isolated, nativeImpl: make(), fetchImpl }, async (origin) => {
    const api = origin + '/api/v1';
    const url = api + '/acquisition/jobs/' + jobId;
    const continueJob = () => fetch(url + '/resume', { method: 'POST' });
    await Promise.all([continueJob(), continueJob()]);
    let job;
    for (let attempt = 0; attempt < 200; attempt++) {
      job = await (await fetch(url)).json();
      if (job.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      job.status,
      'completed',
      JSON.stringify({ reason: job.reason, inserted: job.inserted, first: job.rows.slice(0, 3) }),
    );
    assert.deepEqual(
      [job.target, job.inserted, job.remainingTarget, job.confirmedInserted, job.reason],
      [203, 203, 0, 203, 'target_reached'],
    );
    assert.equal(job.admissionVersion, 'website-admission-v1');
    assert.equal(job.identityVersion, 'registered-operator-v1');
    assert.equal(job.batch.number, 3);
    assert.deepEqual(job.coverage.languages.slice(0, 2), ['en', 'de']);
    assert.ok(job.coverage.countries.includes('Canada'));
    assert.match(paidQueries[0], /manufacturer/);
    assert.ok(paidQueries.some((query) => /Deutschland/.test(query)));
    assert.equal(job.rows.filter((row) => row.result === 'rejected').length, 1);
    assert.equal(
      new Set(job.rows.filter((row) => row.capture).map((row) => row.capture.record_id)).size,
      203,
    );
    assert.equal(job.researchUsage.input_cached_tokens, 2244);
    assert.equal(job.researchUsage.total_tokens, 5508);
    assert.equal(finalWrites, 1);
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    const expected = sites.slice(0, 204).filter(({ individual }) => !individual);
    assert.deepEqual(
      leads.map(({ website }) => website).sort(),
      expected.map(({ url }) => siteOrigin(url)).sort(),
    );
    assert.equal(
      leads.find(({ website }) => website === siteOrigin(sites[0].url)).market,
      'Canada',
    );
    assert.equal(
      leads.find(({ website }) => website === siteOrigin(sites[19].url)).market,
      'United States',
    );
  });
});

test('全球到期任务按官网证据入库，指定市场保留地域准入规则', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setInterval'],
    now: Date.parse('2030-01-01T08:59:50+08:00'),
  });
  const fixtures = new Map([
    [
      'https://mesa-window.example.org/',
      {
        name: 'Mesa Window Supply',
        country: 'United States',
        quote:
          'Mesa Window Supply imports and supplies complete outdoor zip screens for building windows to dealers across the United States.',
      },
    ],
    [
      'https://perth-window.example.org/',
      {
        name: 'Perth Window Supply',
        country: 'Australia',
        quote:
          'Perth Window Supply imports and supplies complete outdoor zip screens for building windows to dealers across Australia.',
      },
    ],
    ...[
      ['shenzhen', 'Mainland China'],
      ['taipei', '中国台湾'],
      ['kowloon', '中国香港'],
      ['macau', null],
      ['lyon', 'France'],
      ['unlocated', null],
      ['conflicting', 'United States'],
      ['china-address', null],
    ].map(([region, country]) => [
      `https://${region}-window.example.org/`,
      {
        name: region + ' Window Supply',
        country,
        quote:
          `${region} Window Supply supplies complete outdoor zip screens for building windows${country ? ' in ' + country : ''}.` +
          ({
            conflicting: ' Showroom: 1 Sample Road, Shenzhen.',
            shenzhen: ' Our head office is in Mainland China.',
            taipei: ' 本公司總部位於臺灣。',
            kowloon: ' Our registered office is in Kowloon, Hong Kong SAR, China.',
            macau: ' 本公司的註冊地址位於澳門。',
            lyon: ' Our headquarters are in France. We have an outlet in Hong Kong.',
          }[region] || ''),
      },
    ]),
    [
      'https://coast-tours.example.org/',
      {
        name: 'Coast Tours',
        quote: 'Coast Tours offers guided hiking holidays and coach tours along the coast.',
      },
    ],
  ]);
  const localEnv = { TAVILY_API_KEY: 'fixture-search', DEEPSEEK_API_KEY: 'fixture-model' };
  const restrictedHosts = ['shenzhen', 'taipei', 'kowloon', 'macau', 'china-address'];
  const domesticAndUnknown = ['China', 'Taiwan', 'Hong Kong', 'Macao', 'China']
    .map((country) => countryFor(country).name)
    .concat('待核实');
  const expectedByScope = [
    [
      'worldwide',
      'Asia/Shanghai',
      ['Australia', 'France', 'United States', '待核实', ...domesticAndUnknown].sort(),
      '"zip screens" supplier United States',
    ],
    [
      'United States',
      'America/New_York',
      ['Australia', 'France', 'United States', '待核实'],
      '"zip screens" supplier United States',
    ],
  ];
  for (const [country, timezone, expected, firstQuery] of expectedByScope) {
    const utcTime = timezone === 'Asia/Shanghai' ? '01:00' : '14:00';
    t.mock.timers.setTime(Date.parse(`2030-01-01T${utcTime}:00Z`) - 10000);
    const queries = [];
    const fetchImpl = async (url, options) => {
      const request = JSON.parse(options.body);
      if (url === 'https://api.tavily.com/search') {
        queries.push(request.query);
        const links = [...fixtures.keys()];
        const control = links.pop();
        return json({ results: [control, ...links].map((url) => ({ url })) });
      }
      if (url === 'https://api.tavily.com/extract') return json({ results: [] });
      assert.equal(url, 'https://api.deepseek.com/responses');
      if (request.text?.format?.name === 'acquisition_search_queries')
        return fixtureResearchReply(request, { queries: [] });
      const payload = fixtureResearchInput(request);
      let output;
      if (payload.sources) {
        output = {
          result: 'relevant',
          sources: payload.sources.map(({ i }) => i),
          reason: '窗饰供货',
        };
      } else {
        const source_url = payload.pages[0].source_url;
        const { name, country, quote } = fixtures.get(source_url);
        assert.ok(payload.pages[0].text.includes(quote));
        const fact = (value) => ({ value, quote, source_url });
        output = {
          company_name: fact(name),
          entity_type: fact('business'),
          actual_country: country ? fact(country) : null,
          address:
            name === 'conflicting Window Supply'
              ? {
                  value: {
                    street: '1 Sample Road',
                    city: 'Shenzhen',
                    country: null,
                    region: null,
                    postal_code: null,
                  },
                  quote: '1 Sample Road, Shenzhen',
                  source_url,
                }
              : null,
          customer_type: fact('distributor'),
          production_model: fact('no_own_factory'),
          operating_model: fact('beyond_local'),
          main_product_preference: fact('户外窗用卷帘'),
          products:
            name === 'Coast Tours'
              ? []
              : [{ ...fact('zip screens'), window_use: 'window_covering' }],
          admission_facts: [
            fact(name === 'Coast Tours' ? 'unrelated_operator' : 'complete_supply'),
          ],
        };
      }
      return fixtureResearchReply(request, output);
    };
    const native = new NativeAcquisition({
      env: localEnv,
      fetchImpl,
      readPage: async (url) => ({
        html:
          `<p>${fixtures.get(url.href).quote}</p>` +
          (/^(conflicting|china-address)-window/.test(url.hostname)
            ? '<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","address":{"@type":"PostalAddress","streetAddress":"1 Sample Road","addressLocality":"Shenzhen","addressCountry":"CN"}}</script>'
            : /^(lyon)-window/.test(url.hostname)
              ? '<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","address":{"@type":"PostalAddress","streetAddress":"2 Sample Road","addressLocality":"Taipei","addressCountry":"TW"}}</script>'
              : /^(unlocated)-window/.test(url.hostname)
                ? '<script type="application/ld+json">{"@context":"https://schema.org","@type":"LocalBusiness","name":"Taipei Parts Supplier","address":{"@type":"PostalAddress","streetAddress":"3 Sample Road","addressLocality":"Taipei","addressCountry":"TW"}}</script>'
                : ''),
      }),
    });
    if (country === 'worldwide') {
      const previousTarget = { country, product: 'zip screens', query_mode: 'auto' };
      native.store.insertExclusion(
        exclusionConditionsKey(previousTarget, { legacyWorldwide: true }),
        'shenzhen-window.example.org',
        {
          id: 'old-worldwide-country-exclusion',
          createdAt: new Date().toISOString(),
          output: { reason: '经营主体位于中国大陆、香港、澳门或台湾，不在获客范围内' },
        },
      );
    }
    await withApp({ env: localEnv, nativeImpl: native, fetchImpl }, async (base) => {
      const request = async (path, body) => {
        const response = await fetch(
          base + path,
          body && {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'scope-once-2030' },
            body: JSON.stringify(body),
          },
        );
        const data = await response.json();
        assert.ok(response.ok, JSON.stringify(data));
        return data;
      };
      const schedulesPath = '/api/v1/acquisition/schedules';
      const archivePath = '/api/v1/leads/real/list';
      const { leads: before } = await request(archivePath);
      assert.deepEqual(before, []);
      const saved = await request(schedulesPath, {
        name: 'Scope test',
        input: {
          country,
          product: 'zip screens',
          query_mode: 'auto',
          target_count: 10,
        },
        timing: { repeat: 'once', startDate: '2030-01-01', times: ['09:00'], timezone },
      });
      const {
        schedules: [plan],
      } = await request(schedulesPath + '?summary=1');
      assert.equal(plan.id, saved.id);
      assert.equal(plan.input.country, country);
      if (country === 'worldwide') assert.equal(plan.input.search_query, '"zip screens" supplier');
      assert.deepEqual(
        plan.input.market_countries,
        country === 'worldwide' ? [] : ['United States'],
      );
      assert.equal(plan.timing.timezone, timezone);
      assert.equal(plan.nextRunAt, `2030-01-01T${utcTime}:00.000Z`);
      assert.deepEqual(queries, []);
      t.mock.timers.tick(15000);
      const {
        schedules: [triggered],
      } = await request(schedulesPath + '?summary=1');
      assert.equal(triggered.runs, 1);
      assert.equal(triggered.status, 'completed');
      let job;
      const deadline = performance.now() + 60_000;
      while (performance.now() < deadline) {
        job = await request('/api/v1/acquisition/jobs/' + triggered.lastJobId);
        if (job.status !== 'running') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(job.status, country === 'worldwide' ? 'completed' : 'partial');
      assert.equal(job.input.country, country);
      assert.equal(job.reason, country === 'worldwide' ? 'target_reached' : 'exhausted');
      assert.equal(job.remainingTarget, 10 - expected.length);
      assert.equal(job.admissionVersion, 'website-admission-v1');
      assert.equal(job.inserted, expected.length, JSON.stringify(job.rows));
      assert.equal(job.searchStats[0].query, firstQuery);
      assert.equal(queries[0], firstQuery);
      if (country === 'worldwide') {
        for (const region of ['lyon', 'unlocated'])
          assert.equal(
            job.rows.find(({ source_url }) => source_url.includes(region)).result,
            'inserted',
          );
        assert.ok(queries.every((query) => !/worldwide|所有国家/i.test(query)));
      }
      assert.equal(
        job.rows.find(({ source_url }) => source_url.includes('conflicting')).result,
        country === 'worldwide' ? 'inserted' : 'review',
      );
      for (const region of restrictedHosts) {
        const row = job.rows.find(({ source_url }) => source_url.includes(region));
        if (country === 'worldwide') assert.equal(row.result, 'inserted', region);
        else
          assert.deepEqual(
            [row.result, row.reason],
            ['rejected', '经营主体位于中国大陆、香港、澳门或台湾，不在获客范围内'],
          );
      }
      assert.equal(
        job.rows.find(({ source_url }) => source_url?.includes('coast-tours')).result,
        'rejected',
      );
      const { leads } = await request(archivePath);
      assert.deepEqual(leads.map((lead) => lead.market).sort(), expected);
      assert.deepEqual(
        leads.map(({ name, website }) => [name, website]).sort(),
        [...fixtures]
          .filter(
            ([, { name }]) =>
              (country === 'worldwide' && name !== 'Coast Tours') ||
              [
                'Mesa Window Supply',
                'Perth Window Supply',
                'lyon Window Supply',
                'unlocated Window Supply',
              ].includes(name),
          )
          .map(([url, { name }]) => [name, siteOrigin(url)])
          .sort(),
      );
    });
  }
});

test('两个到期任务等待浏览器时，官网直读任务独立完成并保留各自新增归属', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2030-01-01T00:59:50Z') });
  const localEnv = {
    ACQUISITION_SCRAPLING_ENABLED: 'true',
    TAVILY_API_KEY: 'fixture-search',
    DEEPSEEK_API_KEY: 'fixture-model',
  };
  const fixtures = [
    {
      country: 'United States',
      name: 'Mesa Window Supply',
      url: 'https://mesa-browser.example.org/',
    },
    {
      country: 'Canada',
      name: 'Harbour Window Supply',
      url: 'https://harbour-browser.example.org/',
    },
    {
      country: 'Australia',
      name: 'Canyon Window Supply',
      url: 'https://canyon-direct.example.org/',
      direct: true,
    },
  ];
  const quote = ({ country, name }) =>
    name +
    ' distributes and installs complete roller blinds for building windows in ' +
    country +
    '.';
  const html = (source) => '<p>' + quote(source) + '</p>';
  const byUrl = new Map(fixtures.map((source) => [source.url, source]));
  const fetchImpl = async (url, options) => {
    const request = JSON.parse(options.body);
    if (url === 'https://api.tavily.com/search') {
      const source = fixtures.find(({ country }) => request.query.includes(country));
      return json({ results: source ? [{ url: source.url, title: source.name }] : [] });
    }
    if (url === 'https://api.tavily.com/extract') return json({ results: [] });
    assert.equal(url, 'https://api.deepseek.com/responses');
    const { pages, sources } = fixtureResearchInput(request);
    let result;
    if (sources)
      result = { result: 'relevant', sources: sources.map(({ i }) => i), reason: 'fixture' };
    else {
      const source = byUrl.get(pages[0].source_url);
      const fact = (value) => ({ value, quote: quote(source), source_url: source.url });
      result = {
        company_name: fact(source.name),
        entity_type: fact('business'),
        actual_country: fact(source.country),
        admission_facts: [fact('complete_supply')],
        products: [{ ...fact('roller blinds'), window_use: 'window_covering' }],
      };
    }
    return fixtureResearchReply(request, result);
  };
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let memory = 2 * 1024 ** 3;
  const browserReads = [];
  const native = new NativeAcquisition({
    env: localEnv,
    fetchImpl,
    readPage: async ({ href }) => ({
      html: byUrl.get(href).direct
        ? html(byUrl.get(href))
        : '<noscript>Enable JavaScript</noscript>',
    }),
    readScraplingPage: async (url, options) => {
      // Exercise the real queue while supplying rendered proof in place of a worker process.
      const probe = await collectScraplingPage(url, {
        ...options,
        python: process.execPath,
        availableMemoryImpl: () => memory,
        async readResourceImpl() {
          browserReads.push(url);
          if (browserReads.length === 1) await held;
          return { status: 503 };
        },
      });
      if (probe.failure_reason !== 'document_read_failed') return probe;
      return {
        status: 'ok',
        final_url: url,
        content: html(byUrl.get(url)),
        resource_wait: probe.resource_wait,
      };
    },
  });
  await withApp({ env: localEnv, nativeImpl: native, fetchImpl }, async (origin) => {
    const api = origin + '/api/v1';
    try {
      for (const { country, name } of fixtures) {
        const response = await fetch(api + '/acquisition/schedules', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': 'collector-' + country.replace(' ', '-'),
          },
          body: JSON.stringify({
            name,
            input: { country, product: 'roller blinds', query_mode: 'auto', target_count: 1 },
            timing: {
              repeat: 'once',
              startDate: '2030-01-01',
              times: ['09:00'],
              timezone: 'Asia/Shanghai',
            },
          }),
        });
        assert.equal(response.status, 201);
      }
      t.mock.timers.tick(15000);
      const waitJobs = async (condition) => {
        for (let attempt = 0; attempt < 160; attempt++) {
          const { jobs } = await (await fetch(api + '/acquisition/jobs')).json();
          if (condition(jobs)) return jobs;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail('未达到任务预期状态');
      };
      const whileQueued = await waitJobs(
        (jobs) =>
          jobs.some(({ collectionWait }) => collectionWait?.reason === 'browser_busy') &&
          jobs.some(({ input, status }) => input.country === 'Australia' && status === 'completed'),
      );
      const direct = whileQueued.find(({ input }) => input.country === 'Australia');
      assert.deepEqual(
        direct.rows[0].collection_attempts.map(({ method }) => method),
        ['node'],
      );
      assert.equal(browserReads.length, 1);
      memory = 0;
      release();
      const scarce = await waitJobs((jobs) =>
        jobs.some(({ collectionWait }) => collectionWait?.reason === 'low_memory'),
      );
      const delayed = scarce.find(({ collectionWait }) => collectionWait?.reason === 'low_memory');
      assert.equal(browserReads.length, 1);
      memory = 2 * 1024 ** 3;
      const finished = await waitJobs(
        (jobs) => jobs.length === 3 && jobs.every(({ status }) => status === 'completed'),
      );
      assert.equal(browserReads.length, 2);
      const recovered = finished.find(({ id }) => id === delayed.id);
      assert.equal(
        recovered.rows[0].collection_attempts.find(({ method }) => method === 'scrapling')
          .resource_wait.reason,
        'low_memory',
      );
      assert.ok(
        finished.every(({ id, rows, inserted }) => inserted === 1 && rows[0].capture.job_id === id),
      );
      assert.deepEqual(
        (await (await fetch(api + '/leads/real/list')).json()).leads.map(({ name }) => name).sort(),
        fixtures.map(({ name }) => name).sort(),
      );
    } finally {
      memory = 2 * 1024 ** 3;
      release();
    }
  });
});

for (const [name, quote, result] of [
  ['Simulation Studio', 'We sell a Roller Blinds asset pack for virtual worlds.', 'unrelated'],
  [
    'Exhibit Studio',
    'Our Pergola collection is a line of scale models for tabletop games.',
    'unrelated',
  ],
  [
    'East Shades',
    'The Guild lists East Shades among member suppliers of Roller Blinds.',
    'unrelated',
  ],
  [
    'Vista Studio',
    'A portfolio site showcases Vista Studio and its Roller Blinds work.',
    'unrelated',
  ],
  ['Catalog Studio', 'Our new collection is called Pergola.', 'uncertain'],
]) {
  test('独立模型复核阻止入库：' + name, async () => {
    const identity = name + ' is a distributor serving clients in Malaysia.';
    const f = fixture({
      pageText: identity + ' ' + quote,
      automaticAssessment: true,
      modelOverrides: {
        company_name: policyFact(name, identity),
        entity_type: policyFact('business', identity),
        products: [policyFact(quote.includes('Roller') ? 'Roller Blinds' : 'Pergola', quote)],
      },
      activityDecision: {
        result,
        sources: result === 'uncertain' ? [] : [0],
        reason: '未证实经营建筑窗饰',
      },
    });
    const svc = f.make();
    try {
      await svc.research(
        {
          ...input,
          country: 'Malaysia',
          market_countries: ['Malaysia'],
          product_scope: 'all',
          product: 'window coverings',
          query_mode: 'auto',
        },
        { source_url: site, operation_id: 'activity-proof' },
      );
      assert.equal(f.records.length, 0);
      const check = f.calls.find((c) => c.body?.text?.format?.schema?.properties?.sources);
      const { company } = JSON.parse(check.body.input[1].content);
      assert.equal(company.name, name);
      assert.equal(company.website, site);
      assert.ok(company.identity_evidence.some((e) => e.quote === identity));
      assert.ok(company.homepage.includes(quote));
    } finally {
      svc.close();
    }
  });
}

for (const [name, catalog, expected, pageContext = ''] of [
  [
    'Mumtaz Energy',
    [
      [
        'Line Blanks (Spectacle Blinds, Spades, Spacers)',
        'We offer a comprehensive range of line blanks, including Spectacle Blinds (Figure-8 Blanks), Spades and Spacers.',
      ],
    ],
    null,
  ],
  [
    'Wildlife Supply',
    [
      [
        'Observation blinds',
        'We supply observation blinds for wildlife photographers and professional ornithologists.',
      ],
    ],
    null,
  ],
  [
    'Optical Supply',
    [['Shutters', 'Our beam shutters control exposure in laboratory instruments.']],
    null,
  ],
  [
    'Caravan Awning Supplier',
    [
      [
        'Caravan and RV awnings, including rollout awnings and cassette awnings',
        'Specialising in Awnings, Annexes, and a comprehensive range of Caravan and RV components and accessories',
      ],
    ],
    null,
  ],
  [
    'Industrial Track Supplier',
    [
      [
        'Industrial curtain tracks',
        'We supply industrial curtain tracks and hardware for factory partitions.',
      ],
    ],
    null,
  ],
  [
    'Mixed Awning Supplier',
    [
      ['Cassette awnings', 'Our cassette awnings are made for caravans and motorhomes.'],
      ['Patio awnings', 'We install folding arm patio awnings for residential patios.'],
    ],
    'Patio awnings',
  ],
  ['Room Decor', [['Blinds', 'We fit made-to-measure blinds for bedroom windows.']], 'Blinds'],
  [
    'Accessory Dealer',
    [['Awning spare parts', 'Awning Spare Parts 43 Products']],
    null,
    'We specialise in equipment for caravans and motorhomes.',
  ],
  [
    'Healthcare Window Supplier',
    [
      [
        'Window treatments and window draperies',
        'We supply hospital cubicle curtains, window treatments and other textile decorative products.',
      ],
    ],
    'Window treatments and window draperies',
  ],
  [
    'Mixed Supply',
    [
      ['Spectacle Blinds', 'We supply spectacle blinds for industrial piping.'],
      ['Roman blinds', 'We install Roman blinds for residential windows.'],
    ],
    'Roman blinds',
  ],
]) {
  test('按产品用途核实获客并读回客户档案：' + name, async () => {
    const identity = name + ' is an independent distributor serving customers across Malaysia.';
    const f = fixture({
      pageText: [identity, pageContext, ...catalog.map(([, quote]) => quote)].join(' '),
      automaticAssessment: true,
      modelOverrides: {
        company_name: policyFact(name, identity),
        entity_type: policyFact('business', identity),
        products: catalog.map(([value, quote]) => policyFact(value, quote)),
      },
    });
    const svc = f.make();
    try {
      const output = await svc.research(
        {
          ...input,
          country: 'Malaysia',
          market_countries: ['Malaysia'],
          product_scope: 'all',
          product: 'window coverings',
          query_mode: 'auto',
        },
        { source_url: site, operation_id: 'verify-window-application' },
      );
      assert.equal(f.records.length, expected ? 1 : 0, output.reason);
      if (expected) {
        assert.equal(f.records[0].fields.客户名称, name);
        assert.deepEqual(
          svc
            .assessmentHistory(f.records[0].record_id)
            .assessment.opportunities.map((o) => o.product),
          [expected],
        );
      }
    } finally {
      svc.close();
    }
  });
}

test('独立企业保留，目录的根域名及子域名在研究前过滤', () => {
  const hosts = [
    'cdn.canpages.ca',
    'mobile.yp.ca',
    'loc8nearme.com',
    'ottawa.infoisinfo-ca.com',
    'go4worldbusiness.com',
    'sarabella.ca',
    'notcanpages.ca',
  ];
  const selected = selectWebsiteCandidates(hosts.map((host) => ({ url: `https://${host}/` })));
  assert.equal(selected.filtered_sources.length, 5);
  assert.deepEqual(
    selected.candidates.map((item) => item.domain),
    ['sarabella.ca', 'notcanpages.ca'],
  );
});

test('精简后的中部经营证据贯通研究、初评、模拟写入及读回，统计实际节省字符', async () => {
  const f = fixture({
    pageText:
      '<nav>' +
      '<p>Home Products About Contact</p>'.repeat(500) +
      '</nav><p>' +
      sourceText +
      '</p><footer>' +
      '<p>Cookie settings and website policy information.</p>'.repeat(450) +
      '</footer>',
    modelOverrides: { actual_country: policyFact('United States', sourceText) },
    automaticAssessment: true,
  });
  const svc = f.make();
  try {
    const result = await svc.research(input, {
      source_url: site,
      operation_id: 'compacted-insert',
    });
    assert.equal(result.新增, 1);
    assert.equal(result.research.company_name, 'Acme Screens');
    assert.equal(result.research.product_match, 'matched');
    assert.equal(result.research.actual_country, 'United States');
    assert.equal(f.records.length, 1);
    assert.equal(f.records[0].fields.邮箱, 'sales@acme.example.org');
    const op = svc.store.get('compacted-insert');
    const sent = JSON.parse(
      f.calls.find((call) => call.url.includes('deepseek')).body.input[1].content,
    ).pages;
    assert.deepEqual(sent, op.research_pages);
    assert.ok(result.research_usage.original_chars > 30000);
    assert.ok(result.research_usage.compacted_chars > 30000);
    const review = f.calls.find((call) => call.body?.text?.format?.schema?.properties?.sources);
    assert.ok(result.research_usage.input_chars - review.body.input[1].content.length < 1500);
    assert.ok(result.research_usage.input_chars < result.research_usage.original_chars / 10);
    assert.ok(result.assessment || op.assessment);
  } finally {
    svc.close();
  }
});

test('门店页补足邮箱和所有公开电话，同页不重复读取且不进入模型', async () => {
  const f = fixture({
    pageText:
      '<p>' +
      sourceText +
      '</p><footer><a href="/showrooms/">Showrooms</a>' +
      '<a href="/showrooms/?utm_source=footer">Locations</a>' +
      '<a href="https://www.instagram.com/acmescreens">Instagram</a></footer>',
    modelOverrides: { actual_country: policyFact('United States', sourceText) },
  });
  const svc = f.make({ admissionVersion: websiteAdmissionVersion });
  const reads = [];
  svc.readPage = async (url) => {
    reads.push(url.href);
    if (url.pathname !== '/showrooms/') return f.readPage(url);
    return {
      html:
        '<section><h2>Sales Department</h2><p>Unique showroom marker</p><a href="mailto:store@acme.example.org">Store</a>' +
        ['2025550111', '2025550122', '2025550133', '2025550144']
          .map((phone) => `<a href="tel:+1${phone}">+1 ${phone}</a>`)
          .join('') +
        '</section>',
    };
  };
  try {
    const operationId = 'published-showroom-contacts';
    const result = await svc.research(input, { source_url: site, operation_id: operationId });
    assert.equal(result.新增, 1);
    const saved = f.records[0].fields;
    assert.deepEqual(saved.邮箱.split('\n'), ['sales@acme.example.org', 'store@acme.example.org']);
    assert.deepEqual(saved.电话.split('\n'), [
      '+1 2025550111',
      '+1 2025550122',
      '+1 2025550133',
      '+1 2025550144',
    ]);
    assert.deepEqual(reads, [site, site + 'contact', site + 'showrooms/']);
    const model = f.calls.filter((call) => call.url.endsWith('/responses'));
    assert.equal(model.length, 2);
    assert.doesNotMatch(JSON.stringify(model), /Unique showroom marker|store@acme/);
    const op = svc.store.get(operationId);
    assert.ok(op.evidence.checked_urls.includes(site + 'showrooms/'));
    assert.ok(!op.checked_urls.includes(site + 'showrooms/'));
    assert.equal(
      op.evidence.contacts.find(({ value }) => value === 'store@acme.example.org')
        .responsibilities[0].title,
      '销售部',
    );
    const restored = await svc.collect(site, {
      unified: true,
      op,
      operationId,
      restoring: true,
      previousAttempts: op.collection_attempts,
    });
    assert.ok(
      restored.collection_attempts.every((attempt) => attempt.reason !== 'contact_supplement'),
    );
    assert.ok(
      (await restored.collectContacts('United States')).contacts.some(
        ({ value }) => value === 'store@acme.example.org',
      ),
    );
    assert.deepEqual(reads, [site, site + 'contact', site + 'showrooms/']);
  } finally {
    svc.close();
  }
});

for (const [product_scope, country] of [
  ['all', 'United States'],
  ['specific', 'United States'],
  ['all', 'Japan'],
  ['specific', 'Brazil'],
]) {
  test(`${country} 的 ${product_scope} 范围内，相关企业国家未知仍入库，核实后归入实际市场`, async () => {
    const modelOverrides = { actual_country: null };
    const f = fixture({ modelOverrides, automaticAssessment: true });
    const svc = f.make();
    const target = { ...input, country, product_scope, query_mode: 'auto' };
    try {
      const output = await svc.research(target, {
        source_url: site,
        operation_id: `unknown-country-${product_scope}`,
      });
      assert.equal(output.新增, 1);
      assert.equal(output.outcome, 'completed');
      assert.equal(output.research.actual_country, null);
      assert.equal(output.research.country_match, 'unknown');
      assert.equal(f.records[0].fields.国家, undefined);
      assert.equal(mapFeishuRecord(f.records[0]).market, '待核实');

      modelOverrides.actual_country = policyFact('United States', sourceText);
      svc.readPage = async (url) => {
        const page = await f.readPage(url);
        return { ...page, html: page.html + '<p>Our operating country is United States.</p>' };
      };
      const refreshed = await svc.research(target, {
        source_url: site,
        target_record_id: 'rec-native',
        operation_id: `confirmed-country-${product_scope}`,
      });
      assert.equal(refreshed.更新, 1);
      assert.equal(refreshed.新增, 0);
      assert.equal(f.records.length, 1);
      assert.equal(mapFeishuRecord(f.records[0]).market, 'United States');
    } finally {
      svc.close();
    }
  });
}

test('两个市场同时遇到同一官网时，只有一个写入和一次新增', async () => {
  const f = fixture();
  const svc = f.make();
  try {
    const [first, second] = await Promise.all([
      svc.research(input, { source_url: site, operation_id: 'shared-company-us' }),
      svc.research(
        { ...input, country: 'Canada', query_mode: 'auto' },
        { source_url: site, operation_id: 'shared-company-ca' },
      ),
    ]);
    assert.equal(first.新增, 1);
    assert.equal(second.outcome, 'no_new_candidates');
    assert.equal(f.records.length, 1);
    assert.equal(f.calls.filter((call) => call.url.endsWith('/responses')).length, 2);
  } finally {
    svc.close();
  }
});

test('客户已入库但最新评估保存失败时可恢复，恢复不重复研究或写客户', async () => {
  const f = fixture({ automaticAssessment: true });
  const svc = f.make();
  const save = svc.assessments.save.bind(svc.assessments);
  let failOnce = true;
  svc.assessments.save = (...args) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('storage unavailable');
    }
    return save(...args);
  };
  const item = { source_url: site, operation_id: 'current-assessment-recovery-1' };
  try {
    await assert.rejects(() => svc.research(input, item), /最新评估保存待核对/);
    const settled = await svc.status(item.operation_id);
    assert.equal(settled.settled, true);
    assert.equal(settled.output.新增, 1);
    assert.equal(svc.assessmentHistory('rec-native').assessments.length, 1);
    assert.equal(f.calls.filter((call) => call.url.endsWith('/responses')).length, 2);
    assert.equal(
      f.calls.filter((call) => call.method === 'POST' && call.url.includes('/records')).length,
      1,
    );
  } finally {
    svc.close();
  }
});

test('仅有T2也能完成自动评分和入库，评估只存后台最新值且不访问历史表', async () => {
  const f = fixture({ automaticAssessment: true });
  const svc = f.make();
  const item = { source_url: site, operation_id: 'current-assessment-only-1' };
  try {
    const result = await svc.research(input, item);
    assert.equal(result.新增, 1);
    assert.ok(f.records[0].fields.用户评级);
    const current = svc.assessmentHistory('rec-native');
    assert.equal(current.assessments.length, 1);
    assert.equal(current.assessment.id, result.assessment.id);
    assert.equal(current.assessment.sync, undefined);
    assert.equal(result.assessment.matchLevel, current.assessment.matchLevel);
    assert.deepEqual(result.assessment.prioritySignals, current.assessment.prioritySignals);
    const dossier = svc.decorateLeads({ leads: [mapFeishuRecord(f.records[0])] }).leads[0];
    assert.equal(dossier.assessment.matchLevel, current.assessment.matchLevel);
    assert.deepEqual(dossier.assessment.prioritySignals, current.assessment.prioritySignals);
    assert.equal(svc.assessmentInfo().assessmentStorage, 'latest_only');
    assert(
      f.calls
        .filter((call) => call.url.includes('/bitable/'))
        .every((call) => call.url.includes('/tables/test-table/')),
    );
    assert.equal(
      f.calls.filter((call) => call.method === 'POST' && call.url.includes('/records')).length,
      1,
    );
    const before = f.calls.length;
    assert.deepEqual(await svc.research(input, item), result);
    assert.equal(f.calls.length, before);
  } finally {
    svc.close();
  }
});

test('新名称字段贯通研究、飞书写入读回和持久身份资料', async () => {
  const f = fixture({ companyNameField: '公司名称' });
  const svc = f.make();
  try {
    const output = await svc.research(input, {
      source_url: site,
      operation_id: 'company-name-renamed-01',
    });
    assert.equal(output.新增, 1);
    assert.equal(f.records[0].fields['公司名称'], 'Acme Screens');
    assert.equal(f.records[0].fields['客户名称'], undefined);
    const identity = svc.store.companyIdentity('rec-native', site, 'Acme Screens');
    assert.equal(identity.website_name, 'Acme Screens');
    assert.equal(identity.legal_name, null);
  } finally {
    svc.close();
  }
});

for (const [scenarioIndex, scenario] of [
  {
    name: '个人装修求购账号，即使有公司名也淘汰',
    text: 'I am John Smith, a homeowner looking for zip screens for my own house. This is a personal consumer account, not a trading business.',
    fields: {
      entity_type: 'individual',
      production_model: 'unknown',
      operating_model: 'unknown',
      audience: 'C',
    },
    code: 'individual_consumer',
  },
  {
    name: '同属窗饰行业但目标品类不符',
    text: 'Acme Screens imports Roman blinds from other factories and sells them nationwide. We do not own a factory.',
    fields: {},
    products: ['Roman blinds'],
    productMismatch: true,
  },
  { name: '缺少主体证据', fields: { entity_type: null }, code: 'entity_unknown' },
].entries()) {
  test('明确硬冲突不新增飞书：' + scenario.name, async () => {
    const quote = scenario.text || sourceText;
    const facts = Object.fromEntries(
      Object.entries({
        entity_type: 'business',
        production_model: 'no_own_factory',
        operating_model: 'beyond_local',
        ...scenario.fields,
      }).map(([key, value]) => [key, value === null ? null : policyFact(value, quote)]),
    );
    const f = fixture({
      pageText: quote,
      modelOverrides: {
        ...facts,
        company_name: policyFact('Acme Screens', quote),
        products: (scenario.products || ['zip screens']).map((p) => policyFact(p, quote)),
        manufactured_products: [],
        profile_tags: ['trade'].map((p) => policyFact(p, quote)),
      },
    });
    const svc = f.make();
    try {
      const output = await svc.research(
        { ...input, ...scenario.target },
        { source_url: site, operation_id: 'policy-blocked-' + scenarioIndex },
      );
      assert.equal(output.新增, 0);
      assert.equal(output.更新, 0);
      assert.equal(output.research.ok, false);
      if (scenario.code === 'entity_unknown') {
        assert.equal(output.outcome, 'review');
        assert.equal(output.research.eligibility.code, scenario.code);
      } else {
        assert.equal(output.outcome, 'rejected');
        assert.ok(output.research.eligibility || output.research.product_match === 'not_matched');
        const stored = svc.store.get('policy-blocked-' + scenarioIndex);
        assert.equal(stored.input.item.source_url, site);
        assert.equal(stored.research_pages, undefined);
        assert.equal(stored.research_response, undefined);
      }
      assert.equal(
        f.calls.some((c) => c.url.includes('/records') && ['POST', 'PUT'].includes(c.method)),
        false,
      );
    } finally {
      svc.close();
    }
  });
}

test('工厂、本地服务和经营范围未知不再构成全局淘汰', async () => {
  for (const [index, scenario] of [
    {
      text: 'Acme Screens manufactures zip screens in our own factory and supplies dealers in the United States.',
      fields: { production_model: 'own_factory', customer_type: 'manufacturer' },
      manufactured: ['zip screens'],
    },
    {
      text: 'Acme Screens installs imported zip screens for local homeowners in Florida, United States.',
      fields: { operating_model: 'local_only', customer_type: 'service_provider', audience: 'C' },
    },
    { text: sourceText, fields: { production_model: null, operating_model: null } },
  ].entries()) {
    const facts = Object.fromEntries(
      Object.entries({
        entity_type: 'business',
        production_model: 'no_own_factory',
        operating_model: 'beyond_local',
        ...scenario.fields,
      }).map(([key, value]) => [key, value === null ? null : policyFact(value, scenario.text)]),
    );
    const f = fixture({
      pageText: scenario.text,
      modelOverrides: {
        ...facts,
        company_name: policyFact('Acme Screens', scenario.text),
        products: [policyFact('zip screens', scenario.text)],
        manufactured_products: (scenario.manufactured || []).map((p) =>
          policyFact(p, scenario.text),
        ),
      },
    });
    const svc = f.make();
    try {
      const output = await svc.research(input, {
        source_url: site,
        operation_id: 'eligible-business-' + index,
      });
      assert.equal(output.research.eligibility.status, 'eligible');
      assert.equal(output.新增, 1);
    } finally {
      svc.close();
    }
  }
});

test('C 端经营企业可以入库：全国销售、进口渠道、兼营本地安装与个人经营账号', async () => {
  for (const text of [
    'Acme Screens imports zip screens from independent factories and sells to homeowners nationwide in the United States. We do not own a factory.',
    'I operate Acme Screens, importing zip screens from other manufacturers for homeowners nationwide in the United States. I install locally too, without my own factory.',
  ]) {
    const f = fixture({
      pageText: text,
      modelOverrides: {
        company_name: policyFact('Acme Screens', text),
        entity_type: policyFact('business', text),
        production_model: policyFact('no_own_factory', text),
        operating_model: policyFact('beyond_local', text),
        audience: policyFact('C', text),
        products: [policyFact('zip screens', text)],
      },
    });
    const svc = f.make();
    try {
      const output = await svc.research(input, {
        source_url: site,
        operation_id: 'eligible-c-business',
      });
      assert.equal(output.research.eligibility.status, 'eligible');
      assert.equal(output.新增, 1);
      assert.equal(f.records[0].fields.来源链接, site);
      assert.equal(f.records[0].fields.服务客群, 'C端');
    } finally {
      svc.close();
    }
  }
});

test('自产成品但明确采购目标配件的工厂可入库，不等同于同品类配件制造同行', async () => {
  const text =
    'Acme Screens manufactures outdoor zip screens in our own factory for dealers nationwide in the United States. We are seeking suppliers of zip screen motors.';
  const f = fixture({
      pageText: text,
      modelOverrides: {
        company_name: policyFact('Acme Screens', text),
        entity_type: policyFact('business', text),
        production_model: policyFact('own_factory', text),
        operating_model: policyFact('beyond_local', text),
        customer_type: policyFact('manufacturer', text),
        products: [policyFact('outdoor zip screens', text)],
        manufactured_products: [policyFact('outdoor zip screens', text)],
        demand_products: [
          policyFact('zip screen motors', 'We are seeking suppliers of zip screen motors.'),
        ],
      },
    }),
    svc = f.make();
  try {
    const out = await svc.research(
      { ...input, product: 'outdoor blinds awnings components and parts' },
      {
        source_url: site,
        operation_id: 'eligible-component-buyer',
      },
    );
    assert.equal(out.research.product_match, 'matched');
    assert.equal(out.research.eligibility.status, 'eligible');
    assert.equal(out.新增, 1);
    assert.match(f.records[0].fields.需求产品, /zip screen motors/);
  } finally {
    svc.close();
  }
});

test('经营卷帘的企业可作为潜在面料配件客户收录，采购与自产未证实仍保留缺项', async () => {
  const text =
    'Acme Screens sells roller shades to homeowners in the United States. Our company offers window coverings for residential customers.';
  const f = fixture({
    pageText: text,
    modelOverrides: {
      company_name: policyFact('Acme Screens', text),
      entity_type: policyFact('business', text),
      products: [policyFact('roller shades', text)],
      production_model: null,
      operating_model: null,
      demand_products: [],
    },
  });
  const svc = f.make();
  try {
    const result = await svc.research(
      { ...input, product: 'blind components, roller blind fabric' },
      { source_url: site, operation_id: 'potential-input-buyer' },
    );
    assert.equal(result.新增, 1);
    assert.equal(result.research.product_relation.kind, 'potential_input');
    assert.deepEqual(result.research.demand_products, []);
    assert.equal(result.research.production_model, 'unknown');
  } finally {
    svc.close();
  }
});

test('伪造、缺失或其他 URL 的准入证据不允许放行', async () => {
  for (const badFact of [
    policyFact('business', 'invented business evidence'),
    { ...policyFact('business', sourceText), source_url: 'https://other.example.org/' },
    policyFact('business', sourceText + '\nThis invented policy fact must not be accepted.'),
  ]) {
    const f = fixture({ modelOverrides: { entity_type: badFact } }),
      svc = f.make();
    try {
      const out = await svc.research(input, {
        source_url: site,
        operation_id: 'invalid-policy-evidence',
      });
      assert.equal(out.research.eligibility.code, 'entity_unknown');
      assert.equal(out.新增, 0);
      assert.equal(
        f.calls.some((c) => c.url.includes('/records') && ['POST', 'PUT'].includes(c.method)),
        false,
      );
    } finally {
      svc.close();
    }
  }
});

test('已移除市场不能绕过 API 直接搜索、研究或使用旧搜索计划', async () => {
  const f = fixture(),
    svc = f.make();
  try {
    for (const country of ['Southeast Asia', 'Unsupported market']) {
      await assert.rejects(
        svc.discover({ ...input, country }, { country, query: 'zip screens' }),
        /支持的国家/,
      );
      await assert.rejects(
        svc.research({ ...input, country }, { source_url: site, operation_id: 'retired-market' }),
        /支持的国家/,
      );
    }
    await assert.rejects(
      svc.discover(input, { country: 'Singapore', query: 'zip screens' }),
      /市场范围/,
    );
    await assert.rejects(
      svc.research({ ...input, product: '' }, { source_url: site, operation_id: 'empty-product' }),
      /product.*不能为空/,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    svc.close();
  }
});

test('直连候选排除目录、社媒、招聘、私网、已收录域名，按官网去重', () => {
  const r = selectWebsiteCandidates(
    [
      { url: 'https://facebook.com/company' },
      { url: 'https://www.etsy.com/ca/market/roller_blind_fabric' },
      { url: 'https://tracxn.com/d/companies/hanaro-one-way/profile' },
      { url: 'https://www.ctvnews.ca/health/article/fabric-roller-blinds-recalled-in-canada' },
      { url: 'https://127.0.0.1/' },
      { url: 'https://local.internal/' },
      { url: 'https://www.yellowpages.com/company' },
      { url: 'https://company.example.org/jobs/' },
      { url: site },
      { url: site + 'contact' },
      { url: 'https://old.example.org/' },
    ],
    ['old.example.org'],
  );
  assert.equal(r.candidates.length, 1);
  assert.equal(r.skipped_existing_count, 1);
});

test('Feishu 直连缓存令牌并完整遍历分页；重复游标报错', async () => {
  let auth = 0,
    page = 0;
  const urls = [];
  const client = new FeishuClient({
    env,
    fetchImpl: async (url) => {
      if (url.includes('/auth/')) {
        auth++;
        return json({ code: 0, tenant_access_token: 'token', expire: 7200 });
      }
      urls.push(url);
      page++;
      return json({
        code: 0,
        data: {
          items: [{ record_id: 'r' + page }],
          has_more: page === 1,
          page_token: page === 1 ? 'next' : '',
        },
      });
    },
  });
  assert.equal((await client.records()).length, 2);
  page = 0;
  assert.equal((await client.records(undefined, undefined, 200)).length, 2);
  assert(urls.at(-2).includes('page_size=200'));
  assert.equal(auth, 1);
  const bad = new FeishuClient({
    env,
    fetchImpl: async (url) =>
      url.includes('/auth/')
        ? json({ code: 0, tenant_access_token: 'token', expire: 7200 })
        : json({ code: 0, data: { items: [], has_more: true, page_token: 'repeat' } }),
  });
  await assert.rejects(bad.records(), /分页不完整/);
});

test('HTTP 首页失败后从 Tavily 正文发现联系页，仍限制同域与五页预算', async () => {
  const f = fixture(),
    reads = [];
  const svc = f.make({
    readPage: async (url) => {
      reads.push(url.href);
      if (url.href === site) throw new Error('blocked HTTP');
      return { html: '<p>Contact team</p><a href="mailto:public@acme.example.org">Email</a>' };
    },
    fetchImpl: async (url, options) => {
      if (url === 'https://api.tavily.com/extract')
        return json({
          results: [
            { url: site, raw_content: sourceText + '\n[Contact](' + site + 'contact)' },
            { url: 'https://other.example.org/', raw_content: 'Unrelated company evidence' },
          ],
        });
      return f.fetchImpl(url, options);
    },
  });
  try {
    const page = await svc.collect(site);
    assert.ok(reads.includes(site + 'contact'));
    assert.ok(page.website_metadata.contacts.some((c) => c.value === 'public@acme.example.org'));
    assert.ok(page.research_pages.every((p) => p.source_url.startsWith(site)));
    assert.ok(reads.length <= 5);
  } finally {
    svc.close();
  }
});

test('HTTP 200 空壳经 basic、advanced 补采后以有效正文研究，保留完整 HTML 联系证据', async () => {
  const f = fixture(),
    extractions = [];
  const svc = f.make({
    readPage: async () => ({
      html: '<div>Loading</div><a href="mailto:public@acme.example.org"></a>',
    }),
    fetchImpl: async (url, options) => {
      if (url === 'https://api.tavily.com/extract') {
        const body = JSON.parse(options.body);
        extractions.push(body.extract_depth);
        return json({
          results: [
            { url: site, raw_content: body.extract_depth === 'basic' ? 'Loading' : sourceText },
          ],
          usage: { credits: 1 },
        });
      }
      return f.fetchImpl(url, options);
    },
  });
  try {
    const out = await svc.research(input, { source_url: site, operation_id: 'shell-upgrade-e2e' });
    assert.equal(out.新增, 1, out.reason);
    assert.deepEqual(extractions, ['basic', 'advanced']);
    const operation = svc.store.get('shell-upgrade-e2e');
    const sentPages = JSON.parse(
      f.calls.find((c) => c.url.includes('deepseek')).body.input[1].content,
    ).pages;
    assert.deepEqual(sentPages, operation.research_pages);
    assert.deepEqual(sentPages, [{ source_url: site, text: sourceText }]);
    assert.deepEqual(operation.web_usage, { web_extract_calls: 2, web_extract_credits: 2 });
    assert.equal(f.records[0].fields.邮箱, 'public@acme.example.org');
  } finally {
    svc.close();
  }
});

test('补采超出正文预算的引文不能用于企业准入', async () => {
  const omittedQuote = 'Acme Screens is a separately registered business entity.';
  const f = fixture({ modelOverrides: { entity_type: policyFact('business', omittedQuote) } });
  const svc = f.make({
    readPage: async () => ({ html: '<p>Loading...</p>' }),
    fetchImpl: async (url, options) => {
      if (url === 'https://api.tavily.com/extract')
        return json({
          results: [
            {
              url: site,
              raw_content: sourceText + 'x'.repeat(12000) + omittedQuote + 'y'.repeat(12000),
            },
          ],
        });
      return f.fetchImpl(url, options);
    },
  });
  try {
    const out = await svc.research(input, {
      source_url: site,
      operation_id: 'extract-quote-budget',
    });
    const sent = JSON.parse(
      f.calls.find((c) => c.url.includes('deepseek')).body.input[1].content,
    ).pages;
    assert.ok(!sent[0].text.includes(omittedQuote));
    assert.equal(out.research.eligibility.code, 'entity_unknown');
    assert.equal(out.新增, 0);
    assert.equal(f.records.length, 0);
  } finally {
    svc.close();
  }
});

test('缺少直连凭证时禁止运行，但允许查看历史', async () => {
  let calls = 0;
  const app = createApp({
    env: {},
    fetchImpl: async () => {
      calls++;
      throw new Error('must not call');
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + app.address().port + '/api/v1/acquisition';
  try {
    const status = await (await fetch(root + '/status')).json();
    assert.equal(status.configured, false);
    assert.ok(!status.missing.includes('FEISHU_APP_SECRET'));
    assert.equal((await fetch(root + '/jobs')).status, 200);
    assert.equal(
      (
        await fetch(root + '/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      503,
    );
    assert.equal(calls, 0);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('原生研究贯通官网补全、来源校验、飞书写入及读回；幂等操作不重复调用', async () => {
  const f = fixture(),
    svc = f.make();
  const item = { source_url: site, operation_id: 'native-success-01' };
  try {
    const output = await svc.research(input, item);
    assert.equal(output.新增, 1);
    assert.equal(output.明细[0].record_id, 'rec-native');
    assert.equal(f.records[0].fields.邮箱, 'sales@acme.example.org');
    assert.equal(f.records[0].fields.国家, 'United States');
    assert.equal(f.records[0].fields.客户等级, undefined);
    const count = f.calls.length;
    assert.deepEqual(await svc.research(input, item), output);
    assert.equal(f.calls.length, count);
    await assert.rejects(svc.research({ ...input, product: 'changed' }, item), /不能更换/);
    assert.ok(
      f.calls.every((c) =>
        ['open.feishu.cn', 'api.tavily.com', 'api.deepseek.com'].includes(new URL(c.url).hostname),
      ),
    );
    const modelCall = f.calls.find((c) => c.url.includes('deepseek'));
    assert.equal(modelCall.body.text.format.type, 'json_schema');
    assert.equal(modelCall.body.model, 'deepseek-flash');
    assert.ok(modelCall.body.input[1].content.includes('Contact our team'));
  } finally {
    svc.close();
  }
});

test('仅发现候选不调用 AI 或写入；平台错误不暴露响应正文', async () => {
  const f = fixture(),
    svc = f.make();
  try {
    assert.equal((await svc.discover(input, { query: input.search_query })).candidates.length, 1);
    assert.equal(
      f.calls.some((c) => c.url.includes('deepseek') || c.method === 'PUT'),
      false,
    );
  } finally {
    svc.close();
  }
  const bad = fixture({ tavilyError: true }),
    service = bad.make();
  try {
    await assert.rejects(
      service.discover(input, { query: input.search_query }),
      (e) => /HTTP 401/.test(e.message) && !e.message.includes('test-secret'),
    );
  } finally {
    service.close();
  }
});

test('已有客户与研究期间新收录的企业均跳过，重复域名转人工核对', async () => {
  for (const options of [
    { initial: [{ record_id: 'rec-old', fields: { 来源链接: site } }] },
    { lateDuplicate: true },
    { initial: ['rec-a', 'rec-b'].map((record_id) => ({ record_id, fields: { 来源链接: site } })) },
  ]) {
    const f = fixture(options),
      svc = f.make();
    try {
      const output = await svc.research(input, {
        source_url: site,
        operation_id: 'duplicate-test',
      });
      assert.equal(output.新增, 0);
      assert.ok(output.skipped_existing_count || output.待人工查重);
      assert.equal(
        f.calls.some((c) => c.url.includes('client_token=')),
        false,
      );
    } finally {
      svc.close();
    }
  }
});

test('定向复核只更新原记录的采集字段，保留人工跟进状态和首次发现时间', async () => {
  const f = fixture({
      initial: [
        {
          record_id: 'rec-old',
          fields: {
            来源链接: site,
            客户名称: 'Old',
            开发状态: '已联系',
            负责人: 'Sales',
            备注: '人工备注',
            首次发现时间: 1000,
            customer_id: 'old-customer',
          },
        },
      ],
    }),
    svc = f.make();
  try {
    const output = await svc.research(input, {
      source_url: site,
      operation_id: 'update-target-01',
      target_record_id: 'rec-old',
    });
    assert.equal(output.更新, 1);
    const write = f.calls.find((c) => c.method === 'PUT');
    for (const field of ['开发状态', '负责人', '备注', '首次发现时间', 'customer_id'])
      assert.equal(write.body.fields[field], undefined);
    assert.equal(f.records[0].fields.备注, '人工备注');
  } finally {
    svc.close();
  }
});

test('写请求响应丢失后按域名核对结果；重复请求及重启不再次新增', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'native-write-'));
  const path = join(folder, 'operations.sqlite'),
    f = fixture({ loseWrite: true });
  let svc = f.make({ store: new AcquisitionStore(path) });
  const item = { source_url: site, operation_id: 'uncertain-write-01' };
  try {
    await assert.rejects(svc.research(input, item), /待核对/);
    const recovered = await svc.status(item.operation_id);
    assert.equal(recovered.settled, true);
    assert.equal(recovered.output.新增, 1);
    svc.close();
    svc = f.make({ store: new AcquisitionStore(path) });
    const repeated = await svc.research(input, item);
    assert.equal(repeated.新增, 1);
    assert.equal(f.records.length, 1);
    assert.equal(
      f.calls.filter((c) => c.method === 'POST' && c.url.includes('client_token=')).length,
      1,
    );
  } finally {
    svc.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('已返回记录编号后读回短暂中断，由受控重试完成且不重复写入', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'native-read-'));
  const path = join(folder, 'operations.sqlite'),
    f = fixture({ loseReadback: true });
  let svc = f.make({ store: new AcquisitionStore(path) });
  try {
    const first = await svc.research(input, {
      source_url: site,
      operation_id: 'readback-recovery-01',
    });
    assert.equal(first.新增, 1);
    svc.close();
    svc = f.make({ store: new AcquisitionStore(path) });
    const result = await svc.status('readback-recovery-01');
    assert.equal(result.settled, true);
    assert.equal(result.output.新增, 1);
    assert.equal(f.records.length, 1);
  } finally {
    svc.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('本地档案多选字段读回一致时可确认写入', async () => {
  const record = {
    record_id: 'local-test',
    fields: { 官网链接: { link: site }, 客户类型: ['零售商', '工厂'] },
  };
  const service = { feishu: { localFirst: true, record: async () => record } };
  const operation = {
    recordId: record.record_id,
    source_url: site,
    fields: { 官网链接: { link: site }, 客户类型: ['零售商', '工厂'] },
  };
  assert.equal(await NativeAcquisition.prototype.verify.call(service, operation), true);
  record.fields.客户类型 = ['零售商'];
  assert.equal(await NativeAcquisition.prototype.verify.call(service, operation), false);
});

test('旧版准备写入的香港或澳门候选恢复时转待核实', async () => {
  const svc = fixture().make();
  svc.feishu.write = assert.fail;
  try {
    for (const [index, text] of [
      'Our registered office is in Hong Kong.',
      '本公司的註冊地址位於澳門。',
    ].entries()) {
      const id = 'old-location-' + index;
      const { operation } = svc.store.begin(id, {
        input,
        item: { source_url: site, operation_id: id },
      });
      Object.assign(operation, {
        stage: 'persist',
        action: 'insert',
        source_url: site,
        fields: {},
        research: { acquisition_location_checked: true },
        research_pages: [{ source_url: site, text }],
      });
      const result = await svc.writePreparedAssessment(operation);
      assert.equal(result.outcome, 'review');
      assert.equal(svc.store.get(id).output.reason, result.reason);
    }
  } finally {
    svc.close();
  }
});

test('重启核对仅把未写入的抓取中断标为可重试', async () => {
  const f = fixture(),
    svc = f.make();
  try {
    const { operation: beforeWrite } = svc.store.begin('interrupted-before-write', {
      input,
      item: { source_url: site, operation_id: 'interrupted-before-write' },
    });
    beforeWrite.stage = 'extract';
    beforeWrite.source_url = site;
    svc.store.save(beforeWrite);
    const recovered = await svc.status(beforeWrite.id);
    assert.equal(recovered.settled, true);
    assert.equal(recovered.output.outcome, 'failed');
    assert.equal(recovered.output.retryable_before_write, true);
    assert.equal((await svc.status(beforeWrite.id)).output.retryable_before_write, true);
    const { operation: writeIntent } = svc.store.begin('interrupted-write-intent', {
      input,
      item: { source_url: site, operation_id: 'interrupted-write-intent' },
    });
    writeIntent.stage = 'persist';
    writeIntent.action = 'update';
    writeIntent.source_url = site;
    svc.store.save(writeIntent);
    const pending = await svc.status(writeIntent.id);
    assert.equal(pending.settled, false);
  } finally {
    svc.close();
  }
});

test('不存在的操作返回结构化缺失状态，不依赖中文原因判断', async () => {
  const f = fixture(),
    svc = f.make();
  try {
    const missing = await svc.status('missing-operation-status');
    assert.equal(missing.settled, false);
    assert.equal(missing.missing, true);
  } finally {
    svc.close();
  }
});

test('读回字段不一致不宣称成功；跨域跳转与缺少正文不调用模型', async () => {
  const f = fixture({ corruptReadback: true }),
    svc = f.make();
  try {
    await assert.rejects(
      svc.research(input, {
        source_url: site,
        operation_id: 'corrupt-readback-01',
      }),
      /待核对/,
    );
    assert.equal((await svc.status('corrupt-readback-01')).settled, false);
  } finally {
    svc.close();
  }
  const redirected = fixture(),
    service = redirected.make({
      readPage: async () => ({ redirect: 'https://other.example.org/' }),
    });
  try {
    const out = await service.research(input, {
      source_url: site,
      operation_id: 'redirect-test-01',
    });
    assert.equal(out.新增, 0);
    assert.equal(
      redirected.calls.some((c) => c.url.includes('deepseek')),
      false,
    );
  } finally {
    service.close();
  }
});

test('迁移后旧引擎的暂停任务无法交给新引擎继续', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'native-provider-')),
    path = join(folder, 'jobs.sqlite');
  let manager = new BatchJobs({ path, schedule: false, provider: 'retired', scope: 'table' });
  const job = manager.create({ ...input, target_count: 1 }, 'provider-switch-test');
  manager.close();
  manager = new BatchJobs({ path, schedule: false, provider: 'native', scope: 'table' });
  try {
    await assert.rejects(manager.resume(job.id), /其他执行引擎/);
  } finally {
    manager.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('统一获客接口以 native 引擎完成单家批量任务，仅使用官方接口且不泄露凭证', async () => {
  const windowEvidence = 'We supply zip screens as window coverings for homes and offices.';
  const f = fixture({
    pageText: `${sourceText} ${windowEvidence}`,
    modelOverrides: {
      actual_country: policyFact('United States', sourceText),
      products: [{ ...policyFact('zip screens', windowEvidence), window_use: 'window_covering' }],
    },
  });
  const svc = f.make({ admissionVersion: websiteAdmissionVersion });
  const app = createApp({ env, fetchImpl: f.fetchImpl, nativeImpl: svc });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + app.address().port + '/api/v1/acquisition';
  try {
    const status = await (await fetch(root + '/status')).json();
    assert.equal(status.configured, true);
    assert.equal(status.provider, 'native');
    assert.equal(JSON.stringify(status).includes('test-secret'), false);
    const response = await fetch(root + '/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'native-batch-01' },
      body: JSON.stringify({ ...input, target_count: 1 }),
    });
    assert.equal(response.status, 202);
    const created = await response.json();
    let final;
    for (let n = 0; n < 100; n++) {
      final = await (await fetch(root + '/jobs/' + created.id)).json();
      if (final.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(final.status, 'completed', JSON.stringify(final.rows));
    assert.equal(final.inserted, 1);
    assert.equal(final.countPolicy, 'broad-business-v1');
    assert.equal(final.provider, 'native');
    assert.ok(
      f.calls.every((c) =>
        ['open.feishu.cn', 'api.tavily.com', 'api.deepseek.com'].includes(new URL(c.url).hostname),
      ),
    );
    const history = await (await fetch(root + '/jobs')).json();
    assert.equal(history.jobs.find((job) => job.id === created.id).status, 'completed');
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('本轮再度出现的既有企业优先排除，客户库超过搜索服务上限仍可补找', async () => {
  for (const [country, fresh] of [
    ['Canada', 'maple'],
    ['Australia', 'wattle'],
    ['United States', null],
  ]) {
    const initial = Array.from({ length: 160 }, (_, index) => ({
      record_id: 'rec' + index,
      fields: { 来源链接: 'https://known' + index + '.com/' },
    }));
    const svc = fixture({ initial }).make();
    const calls = [];
    svc.providers.web.search = async ({ exclude_domains }) => {
      calls.push(exclude_domains);
      const url = !exclude_domains.includes('known0.com')
        ? 'https://known0.com/'
        : fresh
          ? 'https://' + fresh + '.example.org/'
          : null;
      return { results: url ? [{ url }] : [] };
    };
    const leads = [];
    const manager = new BatchJobs({
      schedule: false,
      discover: svc.discover.bind(svc),
      readLeads: async () => leads,
      research: async (_input, item) => {
        leads.push({ id: 'rec-new', website: item.source_url });
        return {
          新增: 1,
          明细: [{ source_url: item.source_url, result: 'inserted', record_id: 'rec-new' }],
        };
      },
    });
    try {
      const job = manager.create(
        { ...input, country, search_query: 'zip screens ' + country, target_count: 1 },
        'recent-known-test',
      );
      await manager.work(job.id);
      assert.equal(calls[1].at(-1), 'known0.com');
      assert.ok(calls.every((domains) => domains.length <= 150));
      assert.equal(manager.get(job.id).inserted, fresh ? 1 : 0);
      assert.deepEqual(
        leads.map((lead) => lead.website),
        fresh ? ['https://' + fresh + '.example.org/'] : [],
      );
    } finally {
      manager.close();
      svc.close();
    }
  }
});
test('官网浏览器补抓默认停用，正文空壳继续尝试外部提取', async () => {
  const { make } = fixture();
  const svc = make({
    env: { ...env, ACQUISITION_SCRAPLING_ENABLED: undefined },
    readPage: async () => ({ html: '<noscript>Enable JavaScript</noscript>' }),
    readScraplingPage: async () => assert.fail('浏览器停用时派发了补抓'),
  });
  svc.providers.web.extract = async ({ urls, extract_depth }) => {
    assert.deepEqual(urls, [site]);
    assert.equal(extract_depth, 'basic');
    return { results: [{ url: site, raw_content: sourceText }] };
  };
  try {
    const result = await svc.collect(site, { unified: true });
    assert.match(result.page_text, /Acme Screens imports zip screens/);
    assert.deepEqual(
      result.collection_attempts.map(({ method, status }) => [method, status]),
      [
        ['node', 'empty'],
        ['external', 'ok'],
      ],
    );
  } finally {
    svc.close();
  }
});

test('native acquisition reuses a rendered snapshot and preserves the original attempt evidence', async () => {
  const { make } = fixture();
  const rendered = '<p>' + sourceText + '</p>';
  const svc = make({
    readPage: async () => ({
      html: '<noscript>Enable JavaScript to run the application.</noscript>',
    }),
    readScraplingPage: async (url) => ({
      requested_url: url,
      final_url: site,
      acquired_at: '2026-11-27T02:03:04.000Z',
      method: 'scrapling',
      status: 'ok',
      content: rendered,
      raw_content: '<noscript>Enable JavaScript to run the application.</noscript>',
    }),
  });
  try {
    const first = await svc.collect(site, {
      unified: true,
      now: Date.parse('2026-11-27T02:04:00Z'),
    });
    assert.match(first.page_text, /Acme Screens imports zip screens/);
    assert.deepEqual(
      first.collection_attempts.map((a) => [a.method, a.status, a.reason]),
      [
        ['node', 'empty', 'initial_read'],
        ['scrapling', 'ok', 'missing_page_body'],
      ],
    );
    assert.equal(first.collection_attempts[1].requested_url, site);
    assert.equal(first.collection_attempts[1].final_url, site);
    assert.match(first.collection_attempts[1].content_hash, /^[a-f0-9]{64}$/);
    const second = await svc.collect(site, {
      unified: true,
      now: Date.parse('2026-11-27T02:04:01Z'),
    });
    assert.equal(second.page_text, first.page_text);
    assert.deepEqual(second.collection_attempts, [
      { ...first.collection_attempts[1], reused: true },
    ]);
    assert.equal(
      svc.store.snapshotById(first.collection_attempts[1].snapshot_id).raw_content,
      '<noscript>Enable JavaScript to run the application.</noscript>',
    );
  } finally {
    svc.close();
  }
});

test('官网直读 403 后经 Scrapling Fetcher 兜底正文重新进入研究', async () => {
  const { make } = fixture();
  const recovered = '<p>' + sourceText + '</p>';
  const svc = make({
    readPage: async () => ({ html: '', http_status: 403 }),
    readScraplingPage: async (url) => ({
      requested_url: url,
      final_url: site,
      acquired_at: '2026-12-08T02:03:04.000Z',
      method: 'scrapling',
      status: 'ok',
      content: recovered,
      raw_content: '',
    }),
  });
  try {
    const result = await svc.collect(site, {
      unified: true,
      now: Date.parse('2026-12-08T02:04:00Z'),
    });
    assert.match(result.page_text, /Acme Screens imports zip screens/);
    assert.deepEqual(
      result.collection_attempts.map((a) => [a.method, a.status, a.reason]),
      [
        ['node', 'blocked', 'initial_read'],
        ['scrapling', 'ok', 'missing_page_body'],
      ],
    );
  } finally {
    svc.close();
  }
});
test('获客任务按官网证据收录两家，空壳与参展商待核实，主办方排除', async () => {
  // Minimal frozen official excerpts plus a generated exhibitor profile and empty page.
  const hillarys = 'https://www.hillarys.co.uk/terms-conditions/';
  const vision = 'https://www.visiondecor.com.au/products/';
  const organizer =
    'https://www.galabau-messe.com/en/press/press-releases/2026/09/galabau-2026-opens-its-gates';
  const exhibitor = 'https://www.fair-preview.example.org/exhibitors/oakleaf';
  const empty = 'https://empty-shades.example.org/';
  const hillarysIdentity =
    'We are Hunter Douglas UK Retail Limited a company registered in England and Wales, trading as Hillarys Blinds.';
  const hillarysSupply = 'made-to-measure blinds, curtains and shutters';
  const visionIdentity =
    'Vision Decor are innovators in providing stylish and unique interior decorating solutions in Perth';
  const visionSupply = 'Our Range of Blinds, Curtains & Shutters in Perth';
  const organizerIdentity = 'NürnbergMesse is the organiser of the event.';
  const exhibitorIdentity =
    'Oakleaf Shade is listed as an exhibitor showing outdoor roller blinds.';
  const shell = '<noscript>Enable JavaScript to run the application.</noscript>';
  const html = (...parts) => parts.map((text) => '<p>' + text + '</p>').join('');
  const cases = new Map([
    [
      hillarys,
      {
        name: 'Hunter Douglas UK Retail Limited',
        identity: hillarysIdentity,
        supply: hillarysSupply,
        fact: 'complete_supply',
        path: 'scrapling',
        product: 'blinds',
      },
    ],
    [
      vision,
      {
        name: 'Vision Decor',
        identity: visionIdentity,
        supply: visionSupply,
        fact: 'complete_supply',
        path: 'external',
        product: 'Curtains',
      },
    ],
    [empty, { name: 'Empty Shades', path: 'empty' }],
    [
      organizer,
      {
        name: 'NürnbergMesse',
        identity: organizerIdentity,
        fact: 'trade_show_operator',
        path: 'node',
      },
    ],
    [
      exhibitor,
      {
        name: 'Oakleaf Shade',
        identity: exhibitorIdentity,
        fact: 'third_party_profile',
        path: 'node',
      },
    ],
  ]);
  const f = fixture();
  const siteFetch = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      const { exclude_domains } = JSON.parse(options.body);
      return json({
        results: [...cases]
          .filter(
            ([href]) => !exclude_domains.includes(new URL(href).hostname.replace(/^www\./, '')),
          )
          .map(([href, data]) => ({ url: href, title: data.name })),
      });
    }
    if (url === 'https://api.tavily.com/extract') {
      const { urls } = JSON.parse(options.body);
      return json({
        results: urls.includes(vision)
          ? [{ url: vision, raw_content: html(visionIdentity, visionSupply) }]
          : [],
      });
    }
    if (url === 'https://api.deepseek.com/responses') {
      const request = JSON.parse(options.body);
      const { pages, sources } = fixtureResearchInput(request);
      if (sources)
        return fixtureResearchReply(request, {
          result: 'relevant',
          sources: sources.map((s) => s.i),
          reason: '官网确认供应窗饰',
        });
      const source = pages.find((p) => cases.has(p.source_url)).source_url;
      const data = cases.get(source);
      const evidence = (value, quote) => ({ value, quote, source_url: source });
      return fixtureResearchReply(request, {
        company_name: evidence(data.name, data.identity),
        legal_company_name: source === hillarys ? evidence(data.name, data.identity) : null,
        entity_type: evidence('business', data.identity),
        admission_facts: [evidence(data.fact, data.supply || data.identity)],
        products: data.product
          ? [{ ...evidence(data.product, data.supply), window_use: 'window_covering' }]
          : [],
      });
    }
    return f.fetchImpl(url, options);
  };
  const svc = f.make({
    fetchImpl: siteFetch,
    readPage: async (url) => {
      const data = cases.get(url.href);
      return { html: data?.path === 'node' ? html(data.identity) : shell };
    },
    readScraplingPage: async (url) =>
      url === hillarys
        ? {
            final_url: url,
            status: 'ok',
            content: html(hillarysIdentity, hillarysSupply),
            raw_content: shell,
          }
        : { final_url: null, status: 'unavailable' },
  });
  const app = createApp({ env, fetchImpl: siteFetch, nativeImpl: svc });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port + '/api/v1';
  try {
    const response = await fetch(base + '/acquisition/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'website-admission-regression',
      },
      body: JSON.stringify({
        ...input,
        product: 'window coverings',
        product_scope: 'all',
        target_count: 3,
      }),
    });
    assert.equal(response.status, 202);
    const created = await response.json();
    let job;
    for (let n = 0; n < 100; n++) {
      job = await (await fetch(base + '/acquisition/jobs/' + created.id)).json();
      if (job.status !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(job.admissionVersion, 'website-admission-v1');
    assert.equal(job.inserted, 2);
    assert.deepEqual(
      job.rows.map((row) => row.result),
      ['inserted', 'inserted', 'review', 'rejected', 'review'],
    );
    assert.ok(
      job.rows[0].collection_attempts.some((a) => a.method === 'scrapling' && a.status === 'ok'),
    );
    assert.ok(
      job.rows[1].collection_attempts.some((a) => a.method === 'external' && a.status === 'ok'),
    );
    assert.ok(job.rows[2].collection_attempts.every((a) => a.status !== 'ok'));
    const list = await (await fetch(base + '/leads/real/list')).json();
    assert.deepEqual(list.leads.map(({ name, website }) => [name, website]).sort(), [
      ['Hunter Douglas UK Retail Limited', siteOrigin(hillarys)],
      ['Vision Decor', siteOrigin(vision)],
    ]);
    const raw = svc.store.snapshotById(
      job.rows[0].collection_attempts.find(
        ({ method, status, final_url }) =>
          method === 'scrapling' && status === 'ok' && final_url === hillarys,
      ).snapshot_id,
    );
    assert.match(raw.content, /Hunter Douglas UK Retail Limited/);
    assert.equal(raw.raw_content, shell);
    const organizerResult = await svc.status(job.rows[3].operation_id);
    assert.equal(organizerResult.output.research.eligibility.code, 'trade_show_operator');
    assert.equal(
      organizerResult.output.research.facts.find((f) => f.field === 'admission_facts').quote,
      organizerIdentity,
    );
    const exhibitorResult = await svc.status(job.rows[4].operation_id);
    assert.equal(exhibitorResult.output.research.eligibility.code, 'official_site_missing');
    const review = await (
      await fetch(base + '/acquisition/jobs/' + created.id + '/reviews/4')
    ).json();
    assert.equal(review.resolution, null);
    assert.deepEqual(review.evidence.collection_attempts, job.rows[4].collection_attempts);
    assert.equal(
      review.evidence.facts.find((fact) => fact.field === 'admission_facts').quote,
      exhibitorIdentity,
    );
    assert.equal(
      review.evidence.facts.find((fact) => fact.field === 'admission_facts').snapshot_id,
      job.rows[4].collection_attempts.find(({ status }) => status === 'ok').snapshot_id,
    );
    assert.ok(
      review.evidence.collection_attempts.every(
        (attempt) => !Object.hasOwn(attempt, 'raw_content'),
      ),
    );
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});
test('正常官网任务跟进经营页链接并将证据归给实际经营者', async () => {
  const origin = 'https://restrepoinnovations.com';
  const spotlight = origin + '/blog/workroom-services-group-spotlight.html';
  const source = spotlight.replace('https://', 'https://www.');
  const servicePage = origin + '/residential/motorized-shades.html';
  const studio = 'https://brook-studio.example.org';
  const studioSource = studio + '/news/project-launch.html';
  const studioLegal = studio + '/company/legal-notice';
  const studioService = studio + '/services/motorized-shading.html';
  const theater = 'https://theater-store.example.org';
  const theaterProfile = theater + '/partners/4517';
  const theaterListing = theater + '/products/8862';
  // Restrepo excerpts from US-1-B row 8 and its linked public product page.
  const beneficiary =
    'Workroom Services handles the complete trade sequence for custom window and wall treatments.';
  const scenarios = new Map([
    [
      source,
      {
        name: 'Restrepo Innovations LLC',
        identity: '© 2026 Restrepo Innovations LLC. All rights reserved.',
        identityUrl: spotlight,
        supply: 'The same team that designs the system installs it, programs it, and services it.',
        offering: 'Every motorized shades project we run follows the same six steps',
        product: 'motorized shades',
        service: servicePage,
      },
    ],
    [
      studioSource,
      {
        name: 'Brook Studio LLC',
        identity: 'This website is operated by Brook Studio LLC.',
        identityUrl: studioLegal,
        supply:
          'We custom-build and supply complete motorized roller shades for residential windows.',
        offering: 'Our motorized roller shades are custom fitted to residential windows.',
        product: 'motorized roller shades',
        service: studioService,
      },
    ],
    [
      theaterProfile,
      {
        name: 'Theater Store LLC',
        identity: 'This website is operated by Theater Store LLC.',
        identityUrl: theaterProfile,
      },
    ],
  ]);
  const restrepo = scenarios.get(source);
  const brook = scenarios.get(studioSource);
  const site = new Map([
    [
      spotlight,
      `<p>${restrepo.identity}</p><p>${beneficiary}</p><a href="https://www.workroomservices.com/about">Workroom Services</a>`,
    ],
    [
      origin + '/',
      '<a href="about.html">About</a><a href="contact.html">Contact</a><a href="residential/motorized-shades.html">Motorized Shades</a>',
    ],
    [origin + '/about.html', '<p>About Restrepo Innovations</p>'],
    [origin + '/contact.html', '<p>Contact us to schedule a consultation.</p>'],
    [
      servicePage,
      `<p>Lutron Sivoia and Palladiom integrated with lighting, climate, and time of day.</p><p>${restrepo.offering}</p><p>${restrepo.supply}</p>`,
    ],
    [
      studioSource,
      '<p>Read about our showroom opening.</p><a href="/contact">Contact</a><a href="/contact/team">Our team</a><a href="/about">About us</a>',
    ],
    [
      studio + '/',
      '<p>Home automation design in Oregon.</p><a href="/company/legal-notice">Legal notice</a><a href="/services/motorized-shading.html">Motorized shading</a>',
    ],
    [studioLegal, `<p>${brook.identity}</p>`],
    [studioService, `<p>${brook.offering}</p><p>${brook.supply}</p>`],
    [studio + '/contact', '<p>Request an appointment with our design team.</p>'],
    [studio + '/contact/team', '<p>Meet our showroom team.</p>'],
    [studio + '/about', '<p>We design home automation projects in Oregon.</p>'],
    [
      theaterProfile,
      `<p>${scenarios.get(theaterProfile).identity}</p><p>Our business sells audio and video equipment.</p><a href="${theaterListing}">Partner spotlight</a>`,
    ],
    [
      theater + '/',
      `<p>We sell home cinema equipment.</p><a href="${theaterListing}">Partner spotlight</a><a href="${studioService}">Independent shades supplier</a>`,
    ],
    [theaterListing, '<p>Brook Studio supplies complete motorized roller shades.</p>'],
  ]);
  const f = fixture();
  const evidence = (value, quote, source_url) => ({ value, quote, source_url });
  const scenarioByHost = new Map(
    [...scenarios].map(([url, scenario]) => [
      new URL(url).hostname.replace(/^www\./, ''),
      scenario,
    ]),
  );
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      const { query, exclude_domains = [] } = JSON.parse(options.body);
      if (query.startsWith('site:')) return json({ results: [] });
      return json({
        results: [...scenarios].flatMap(([url, scenario]) =>
          exclude_domains.includes(new URL(url).hostname.replace(/^www\./, ''))
            ? []
            : [{ url, title: scenario.name }],
        ),
      });
    }
    if (url !== 'https://api.deepseek.com/responses') return f.fetchImpl(url, options);
    const request = JSON.parse(options.body);
    const { pages, sources } = fixtureResearchInput(request);
    const scenario =
      pages && scenarioByHost.get(new URL(pages[0].source_url).hostname.replace(/^www\./, ''));
    const id = pages?.find(
      (page) => page.source_url === scenario.identityUrl && page.text.includes(scenario.identity),
    );
    const operating = pages?.find((page) => page.source_url === scenario.service);
    const identity = (value) =>
      id ? evidence(value, scenario.identity, scenario.identityUrl) : null;
    const data = sources
      ? { result: 'relevant', sources: sources.map(({ i }) => i), reason: '官网确认经营' }
      : {
          company_name: identity(scenario.name),
          legal_company_name: identity(scenario.name),
          entity_type: identity('business'),
          admission_facts: operating?.text.includes(scenario.supply)
            ? [evidence('complete_supply', scenario.supply, scenario.service)]
            : [],
          products: operating?.text.includes(scenario.offering)
            ? [
                {
                  ...evidence(scenario.product, scenario.offering, scenario.service),
                  window_use: 'window_covering',
                },
              ]
            : [],
        };
    return fixtureResearchReply(request, data);
  };
  const readUrls = [];
  const nativeImpl = f.make({
    fetchImpl,
    readPage: async ({ href }) => {
      readUrls.push(href);
      if (href === source) return { redirect: spotlight };
      if (href === new URL(source).origin + '/') return { redirect: origin + '/' };
      assert.ok(site.has(href), href);
      return { html: site.get(href) };
    },
    readScraplingPage: async () => ({ status: 'unavailable' }),
  });
  await withApp({ env, fetchImpl, nativeImpl }, async (url) => {
    const api = url + '/api/v1';
    const response = await fetch(api + '/acquisition/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'linked-operating-pages' },
      body: JSON.stringify({
        ...input,
        product: 'window coverings',
        product_scope: 'all',
        target_count: 3,
        research_budget: 3,
      }),
    });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    let job;
    for (let n = 0; n < 200; n++) {
      job = await (await fetch(api + '/acquisition/jobs/' + id)).json();
      if (job.status !== 'running') break;
      await delay(10);
    }
    assert.equal(job.admissionVersion, 'website-admission-v1');
    const bySite = new Map(job.rows.map((row) => [row.source_url, row]));
    assert.equal(job.rows.length, 3);
    assert.deepEqual(
      [source, studioSource, theaterProfile].map((website) => bySite.get(website)?.result),
      ['inserted', 'inserted', 'review'],
      JSON.stringify(
        job.rows.map(({ reason, collection_attempts }) => ({
          reason,
          attempts: collection_attempts?.map(({ method, status, requested_url }) => [
            method,
            status,
            requested_url,
          ]),
        })),
      ),
    );
    const [restrepoRow, studioRow, control] = [source, studioSource, theaterProfile].map(
      (website) => bySite.get(website),
    );
    assert.deepEqual(
      restrepoRow.collection_attempts
        .filter(({ final_url, method }) => final_url === spotlight && method === 'node')
        .map(({ requested_url }) => requested_url),
      [source],
    );
    assert.equal(job.inserted, 2);
    assert.equal(control.record_id, undefined);
    assert.ok(!readUrls.includes(theaterListing));
    assert.ok(
      !control.collection_attempts.some(({ requested_url }) => requested_url === studioService),
    );
    for (const [row, scenario] of [
      [restrepoRow, restrepo],
      [studioRow, brook],
    ]) {
      const nodePages = row.collection_attempts.filter(
        ({ method, reason }) => method === 'node' && reason !== 'contact_supplement',
      );
      const urls = new Set(nodePages.map(({ final_url }) => final_url));
      assert.ok(
        urls.size <= 5 && urls.has(scenario.identityUrl) && urls.has(scenario.service),
        JSON.stringify(nodePages.map(({ final_url, reason }) => [final_url, reason])),
      );
      assert.ok(
        new Set(
          nodePages
            .filter(({ reason }) => reason === 'initial_read')
            .map(({ requested_url }) => requested_url),
        ).size <= 3,
      );
      assert.ok(!row.paid_requests?.some(({ kind }) => kind === 'web_search'));
      assert.ok(
        row.collection_attempts
          .filter(({ reason }) => reason === 'contact_supplement')
          .every(
            ({ requested_url }) =>
              row === studioRow && requested_url.startsWith(studio + '/contact'),
          ),
      );
      const { lead } = await (await fetch(api + '/leads/real/' + row.record_id)).json();
      assert.equal(lead.name, scenario.name);
      assert.equal(lead.companyIdentity.legal_name, scenario.name);
      assert.equal(
        lead.companyIdentity.evidence.find(({ field }) => field === 'legal_company_name')
          ?.source_url,
        scenario.identityUrl,
      );
      const products = lead.facts.filter(({ field }) => field === 'products');
      assert.deepEqual(
        products.map(({ value, source_url, snapshot_id }) => [value, source_url, snapshot_id]),
        [
          [
            scenario.product,
            scenario.service,
            nodePages.find(({ final_url }) => final_url === scenario.service)?.snapshot_id,
          ],
        ],
      );
      assert.ok(products[0].quote.includes(scenario.offering));
    }
    const { leads } = await (await fetch(api + '/leads/real/list')).json();
    assert.deepEqual(leads.map(({ name }) => name).sort(), [brook.name, restrepo.name]);
  });
});
test('正常任务按营业登记主体区分同域企业，补证、并发核对和版本复用均只认原主库归属', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-02-01T12:00:00Z') });
  const north = 'https://shade-hub.example.org/north/';
  const south = 'https://shade-hub.example.org/south/';
  const alias = 'https://north-showroom.example.org/';
  const collision = 'https://similar-shade.example.org/';
  const corrected = 'https://central-shade.example.org/';
  const incomplete = 'https://unconfirmed-shade.example.org/';
  const automaticCorrection = 'https://west-shade.example.org/';
  const canopy = 'https://shade-hub.example.org/canopy/';
  const canopyVenue = 'https://canopy-showroom.example.org/';
  const registeredOffice = {
    country: 'New Zealand',
    region: 'Auckland',
    city: 'Auckland',
    street: '72 Sample Way',
    postal_code: '1010',
  };
  const fixtures = new Map([
    [north, { name: 'North Shade Limited', registration: '07123456' }],
    [south, { name: 'South Shade Limited', registration: '07987654', browser: true }],
    [alias, { name: 'North Shade Limited', registration: '07123456' }],
    [collision, { name: 'North Shade Limited' }],
    [corrected, { name: 'Central Shade Limited', registration: '07555555', manual: true }],
    [incomplete, { name: 'West Shade', omitActivity: true }],
    [automaticCorrection, { name: 'West Shade Limited', registration: '07666666', hidden: true }],
    [canopy, { name: 'Canopy Shade Limited', registeredOffice }],
    [canopyVenue, { name: 'Canopy Shade Limited', registeredOffice }],
  ]);
  const identity = ({ name, registration }) =>
    registration
      ? `This website is operated by ${name}, registered in England and Wales, company number ${registration}.`
      : name === 'Canopy Shade Limited'
        ? `This website is operated by ${name}.`
        : `Welcome to ${name}, your window coverings specialist.`;
  const office = ({ name, registeredOffice }) =>
    registeredOffice
      ? `Registered office of ${name}: ${registeredOffice.street}, ${registeredOffice.city} ${registeredOffice.postal_code}, ${registeredOffice.country}.`
      : '';
  const supply =
    'We supply made-to-measure roller blinds for residential windows and commercial buildings.';
  const html = (data) =>
    `<p>${identity(data)}</p><p>${data.updatedSupply || supply}</p><p>${office(data)}</p>`;
  const fixtureService = fixture();
  const paidRequests = [];
  const siteFetch = async (url, options) => {
    if (url === 'https://api.tavily.com/search') {
      const { exclude_domains } = JSON.parse(options.body);
      return json({
        results: [...fixtures].flatMap(([href, data]) =>
          data.manual || data.hidden || exclude_domains.includes(new URL(href).hostname)
            ? []
            : [{ url: href, title: data.name }],
        ),
      });
    }
    if (url === 'https://api.tavily.com/extract') return json({ results: [] });
    if (url === 'https://api.deepseek.com/responses') {
      const request = JSON.parse(options.body);
      if (request.text?.format?.name === 'acquisition_search_queries')
        return fixtureResearchReply(request, { queries: [] });
      const { pages, sources } = fixtureResearchInput(request);
      paidRequests.push(request);
      if (sources)
        return fixtureResearchReply(request, {
          result: 'relevant',
          sources: sources.map(({ i }) => i),
          reason: '官网原文确认经营',
        });
      const source = pages[0].source_url;
      const data = fixtures.get(source);
      const evidence = (value, quote) => ({ value, quote, source_url: source });
      const currentSupply = data.updatedSupply || supply;
      return fixtureResearchReply(request, {
        company_name: evidence(data.name, identity(data)),
        legal_company_name:
          data.registration || data.registeredOffice ? evidence(data.name, identity(data)) : null,
        address: data.registeredOffice ? evidence(data.registeredOffice, office(data)) : null,
        actual_country: data.registeredOffice
          ? evidence(data.registeredOffice.country, office(data))
          : data.registration
            ? evidence('United Kingdom', identity(data))
            : null,
        entity_type: evidence('business', identity(data)),
        admission_facts:
          data.manual || data.omitActivity ? [] : [evidence('complete_supply', currentSupply)],
        products:
          data.manual || data.omitActivity
            ? []
            : [{ ...evidence('roller blinds', currentSupply), window_use: 'window_covering' }],
      });
    }
    throw new Error('镜像离线');
  };
  const service = fixtureService.make({
    fetchImpl: siteFetch,
    readPage: async ({ href }) => {
      const data = fixtures.get(href);
      return {
        html: data && !data.browser ? html(data) : '<noscript>Enable JavaScript</noscript>',
      };
    },
    readScraplingPage: async (url) =>
      url === south
        ? { final_url: url, status: 'ok', content: html(fixtures.get(south)) }
        : { final_url: null, status: 'unavailable' },
  });
  const app = createApp({ env, fetchImpl: siteFetch, nativeImpl: service });
  const archive = service.feishu;
  const archiveWrite = archive.write.bind(archive);
  let writes = 0;
  archive.write = async (...args) => {
    const result = await archiveWrite(...args);
    if (args[4]?.source_url === north && ++writes === 1) throw new Error('SQLite 写入应答丢失');
    return result;
  };
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port + '/api/v1';
  const startJob = async (key) => {
    const response = await fetch(base + '/acquisition/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({
        ...input,
        country: 'worldwide',
        product: 'window coverings',
        product_scope: 'all',
        target_count: 4,
      }),
    });
    assert.equal(response.status, 202);
    return (await response.json()).id;
  };
  const readJob = async (id, stopAfterRows) => {
    const deadline = performance.now() + 30_000;
    let job;
    do {
      const response = await fetch(base + '/acquisition/jobs/' + id);
      assert.equal(response.status, 200);
      job = await response.json();
      if (['completed', 'partial', 'paused'].includes(job.status)) return job;
      if (
        stopAfterRows &&
        job.status === 'running' &&
        job.rows.length >= stopAfterRows &&
        job.searchStats.some(({ queued, researched }) => queued > 0 && researched >= queued) &&
        !job.current
      )
        await fetch(base + '/acquisition/jobs/' + id + '/stop', { method: 'POST' });
      await new Promise((resolve) => setTimeout(resolve, 10));
    } while (performance.now() < deadline);
    assert.fail(
      `隔离任务 ${id} 在 30 秒内未结束或暂停（${job.status}，已搜索 ${job.searches} 次）`,
    );
  };
  try {
    const jobId = await startJob('subject-credit-fixture');
    const paused = await readJob(jobId);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.pending, 1);
    assert.equal(paused.inserted, 0);
    const { leads: committed } = await (await fetch(base + '/leads/real/list')).json();
    assert.deepEqual(
      committed.map(({ name }) => name),
      ['North Shade Limited'],
    );
    const resume = () => fetch(base + `/acquisition/jobs/${jobId}/resume`, { method: 'POST' });
    const resumed = await Promise.all([resume(), resume()]);
    assert.ok(resumed.some(({ status }) => status === 200));
    const job = await readJob(jobId, 7);
    assert.equal(writes, 1);
    assert.equal(
      job.inserted,
      3,
      JSON.stringify({
        status: job.status,
        reason: job.reason,
        rows: job.rows.map(({ result, reason }) => ({ result, reason })),
      }),
    );
    assert.deepEqual(
      job.rows.map(({ source_url, result }) => [source_url, result]),
      [
        [north, 'inserted'],
        [south, 'inserted'],
        [alias, 'duplicate'],
        [collision, 'review'],
        [incomplete, 'review'],
        [canopy, 'inserted'],
        [canopyVenue, 'duplicate'],
      ],
    );
    assert.equal(job.rows[0].record_id, job.rows[2].record_id);
    assert.equal(job.rows[2].research_trace[0].stage, 'known_subject');
    assert.equal(job.rows[5].record_id, job.rows[6].record_id);
    assert.notEqual(job.rows[0].record_id, job.rows[1].record_id);
    assert.ok(job.rows[1].collection_attempts.some(({ method }) => method === 'scrapling'));
    assert.deepEqual(
      job.rows[0].research_trace.map(({ stage, reused }) => [stage, reused]),
      [
        ['extraction', false],
        ['activity', false],
      ],
    );
    assert.ok(job.rows[0].capture.confirmed_at);
    const { leads } = await (await fetch(base + '/leads/real/list')).json();
    assert.deepEqual(leads.map(({ name, website }) => [name, website]).sort(), [
      ['Canopy Shade Limited', siteOrigin(canopy)],
      ['North Shade Limited', siteOrigin(north)],
      ['South Shade Limited', siteOrigin(south)],
    ]);
    const { lead } = await (await fetch(base + '/leads/real/' + job.rows[0].record_id)).json();
    assert.deepEqual(
      lead.acquisitionSources.map(({ source_url, registration }) => [source_url, registration.key]),
      [
        [north, 'gb-company:07123456'],
        [alias, 'gb-company:07123456'],
      ],
    );
    assert.equal(
      lead.acquisitionSources[0].registration.evidence.snapshot_id,
      job.rows[0].collection_attempts.find(({ status }) => status === 'ok').snapshot_id,
    );
    assert.equal(
      (await (await fetch(base + '/leads/real/list?page=1')).json()).sync.pendingWrites,
      3,
    );

    const firstPaid = paidRequests.length;
    const repeated = await readJob(await startJob('subject-credit-repeat'), 2);
    assert.equal(repeated.inserted, 0);
    assert.equal(paidRequests.length, firstPaid);
    assert.deepEqual(
      repeated.rows[1].research_trace.map(({ stage, reused }) => [stage, reused]),
      [
        ['extraction', true],
        ['activity', true],
      ],
    );
    t.mock.timers.tick(25 * 60 * 60 * 1000);
    fixtures.get(north).updatedSupply =
      'We supply made-to-measure roller blinds for commercial buildings. We also cover residential windows.';
    const changed = await readJob(await startJob('subject-credit-changed'), 2);
    assert.equal(changed.inserted, 0);
    assert.equal(changed.rows[0].record_id, job.rows[0].record_id);
    assert.equal(paidRequests.length - firstPaid, 2);
    assert.notEqual(
      changed.rows[0].research_trace[0].request_key,
      job.rows[0].research_trace[0].request_key,
    );
    assert.equal(changed.rows[1].research_trace[0].reused, true);
    const reviewPath = base + `/acquisition/jobs/${job.id}/reviews/3`;
    const submission = {
      source_url: corrected,
      actor: '林销售',
      decision: {
        company_name: 'Central Shade Limited',
        identity_quote: identity(fixtures.get(corrected)),
        source_url: corrected,
        operating_quote: supply,
        product: 'roller blinds',
        admission_fact: 'complete_supply',
        reason: '官网条款确认法人，产品介绍确认住宅和商业建筑供货',
      },
    };
    const postReview = (body, key, path = reviewPath) =>
      fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      });
    const invalid = {
      ...submission,
      decision: { ...submission.decision, operating_quote: '不存在的官网段落' },
    };
    const unsupported = await postReview(invalid, 'manual-invalid-quote');
    assert.equal((await unsupported.json()).resolution.status, 'review');
    assert.equal((await postReview(submission, 'manual-invalid-quote')).status, 409);
    const reviewResponse = await postReview(submission, 'manual-subject-ruling');
    assert.equal(reviewResponse.status, 200);
    const { resolution } = await reviewResponse.json();
    assert.equal(resolution.status, 'inserted');
    assert.equal(resolution.actor, '林销售');
    assert.equal(resolution.decision.reason, submission.decision.reason);
    assert.ok(Date.parse(resolution.capture.confirmed_at));
    assert.deepEqual(
      (await (await postReview(submission, 'manual-subject-ruling')).json()).resolution,
      resolution,
    );
    const refreshed = await (await fetch(base + '/acquisition/jobs/' + job.id)).json();
    assert.equal(refreshed.inserted, 3);
    assert.equal(refreshed.manualInserted, 1);
    assert.equal(refreshed.confirmedInserted, 4);
    const previous = (await (await fetch(reviewPath)).json()).attempts;
    assert.deepEqual(
      previous.map(({ status }) => status),
      ['review', 'inserted'],
    );
    assert.equal(previous[1].original_source_url, collision);
    const automaticReview = await postReview(
      { source_url: automaticCorrection, actor: '周销售' },
      'automatic-url-correction',
      base + `/acquisition/jobs/${job.id}/reviews/4`,
    );
    const { resolution: verified } = await automaticReview.json();
    assert.equal(verified.status, 'inserted');
    assert.equal(verified.actor, '周销售');
    assert.equal(verified.original_source_url, incomplete);
    assert.ok(verified.decided_at);
    t.mock.timers.tick(1000);
    const overview = await (await fetch(base + '/overview?period=7d')).json();
    assert.equal(
      overview.metrics.newCompanies,
      5,
      JSON.stringify({ captures: overview.captures, range: overview.range }),
    );
    assert.deepEqual(overview.captures.map(({ name, mode, jobId }) => [name, mode, jobId]).sort(), [
      ['Canopy Shade Limited', 'automatic', job.id],
      ['Central Shade Limited', 'manual', job.id],
      ['North Shade Limited', 'automatic', job.id],
      ['South Shade Limited', 'automatic', job.id],
      ['West Shade Limited', 'manual', job.id],
    ]);
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('缺少主营供货引文时补抓，保留直接取得的主体与经营原文', async () => {
  const note = 'We sell complete outdoor zip screens as a core product line.';
  const f = fixture();
  const svc = f.make({
    readPage: async () => ({ html: '<p>' + sourceText + '</p>' }),
    readScraplingPage: async (url) => ({
      final_url: url,
      status: 'ok',
      content: '<p>' + note + '</p>',
    }),
  });
  const research = svc.providers.model.research.bind(svc.providers.model);
  svc.providers.model.research = async (request) => {
    const { pages } = JSON.parse(request.messages[1].content);
    const result = await research(request);
    if (!pages || !request.schema.properties.admission_facts) return result;
    const entry = (result.body || result).output[0].content[0];
    const data = JSON.parse(entry.text);
    data.admission_facts = pages.some((page) => page.text.includes(note))
      ? [policyFact('complete_supply', note)]
      : [];
    entry.text = JSON.stringify(data);
    return result;
  };
  try {
    const result = await svc.research(
      input,
      { source_url: site, operation_id: 'missing-supply-evidence' },
      { admissionVersion: 'website-admission-v1' },
    );
    assert.equal(result.新增, 1);
    assert.equal(result.research.company_name, 'Acme Screens');
    assert.equal(result.research.eligibility.code, 'complete_supply');
    assert.deepEqual(
      result.collection_attempts.map((a) => [a.method, a.reason]),
      [
        ['node', 'initial_read'],
        ['scrapling', 'missing_operating_evidence'],
      ],
    );
    const evidence = result.research.facts.filter((f) =>
      ['company_name', 'admission_facts'].includes(f.field),
    );
    assert.deepEqual(
      evidence.map((f) => [f.quote, f.snapshot_id]),
      [
        [sourceText, result.collection_attempts[0].snapshot_id],
        [note, result.collection_attempts[1].snapshot_id],
      ],
    );
  } finally {
    svc.close();
  }
});
test('建筑窗饰与舞台和医用目录混售时只采信独立成品证据', async () => {
  for (const [name, architecture, specialization, shouldInsert] of [
    [
      'North Drapery Co',
      'Custom Drapery and window treatments for commercial buildings.',
      'Stage Curtains & Rigging. Cubicle Curtains.',
      true,
    ],
    [
      'South Shade Supply',
      'We supply window treatments for government and military facilities.',
      'Stage Curtains. Cubicle Curtains.',
      true,
    ],
    [
      'Stage Only Supply',
      'We supply stage curtains to theaters across the United States.',
      'Stage Curtains. Cubicle Curtains.',
      false,
    ],
  ]) {
    const identity = name + ' is a wholesale supplier based in the United States.';
    const catalog = (value) => ({ ...policyFact(value, value), window_use: 'window_covering' });
    const f = fixture({
      pageText: [identity, architecture, 'Roller Shades', 'Horizontal Blinds', specialization].join(
        '\n',
      ),
      modelOverrides: {
        company_name: policyFact(name, identity),
        entity_type: policyFact('business', identity),
        actual_country: policyFact('United States', identity),
        admission_facts: [policyFact('complete_supply', architecture)],
        products: [
          catalog('Roller Shades'),
          catalog('Horizontal Blinds'),
          catalog('Stage Curtains'),
        ],
      },
    });
    const svc = f.make({ readScraplingPage: async () => ({ status: 'unavailable' }) });
    try {
      const result = await svc.research(
        { ...input, product_scope: 'all', query_mode: 'auto' },
        { source_url: site, operation_id: 'mixed-catalog-admission' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(f.records.length, shouldInsert ? 1 : 0, result.reason);
      assert.equal(
        result.research.facts.find((fact) => fact.value === 'Stage Curtains').window_use,
        'unknown',
      );
      if (shouldInsert) {
        assert.equal(result.新增, 1);
        assert.equal(f.records[0].fields.客户名称, name);
        assert.equal(result.research.product_match, 'matched');
      }
    } finally {
      svc.close();
    }
  }
});

test('复核批准同一条自产原文可支持成品入库，产品和引文必须相同', async () => {
  for (const [label, approvedKind, differingQuote, shouldInsert] of [
    ['制造证据等同', 'manufactured_products', false, true],
    ['原产品证据', 'products', false, true],
    ['仅有采购证据', 'demand_products', false, false],
    ['不同原文', 'manufactured_products', true, false],
  ]) {
    const identity = 'Acme Screens is a wholesale supplier based in the United States.';
    const sale = 'We manufacture and supply roller shades for office windows.';
    const other = 'We also manufacture roller shades for bedroom windows.';
    const demand = 'We are purchasing roller shades for residential windows.';
    const fact = (quote) => ({
      ...policyFact('roller shades', quote),
      window_use: 'window_covering',
    });
    const f = fixture({
      pageText: [identity, sale, other, demand].join(' '),
      activityDecision: (sources) => ({
        result: 'relevant',
        reason: label,
        sources: [sources.find((s) => s.kind === approvedKind).i],
      }),
      modelOverrides: {
        company_name: policyFact('Acme Screens', identity),
        entity_type: policyFact('business', identity),
        actual_country: policyFact('United States', identity),
        admission_facts: [policyFact('complete_supply', sale)],
        products: [fact(sale)],
        manufactured_products: [fact(differingQuote ? other : sale)],
        demand_products: [fact(demand)],
      },
    });
    const svc = f.make({ readScraplingPage: async () => ({ status: 'unavailable' }) });
    try {
      const result = await svc.research(
        { ...input, product_scope: 'all', query_mode: 'auto' },
        { source_url: site, operation_id: 'approved-manufactured-catalog' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(f.records.length, shouldInsert ? 1 : 0, label + ' ' + result.reason);
      assert.equal(result.research.product_match, shouldInsert ? 'matched' : 'unknown', label);
      if (shouldInsert) assert.equal(f.records[0].fields.客户名称, 'Acme Screens');
    } finally {
      svc.close();
    }
  }
});

test('新版获客只经营配件不写库，兼营成品仍可写入并读回', async () => {
  const replacementParts = 'replacement parts and string for blinds and shades';
  for (const [code, component, includesFinished, shouldInsert] of [
    ['component_resale', replacementParts, false, false],
    ['component_manufacture_only', replacementParts, false, false],
    ['complete_supply', replacementParts, false, false],
    ['complete_supply', 'controllers for roller shades', false, false],
    ['complete_supply', 'drapery poles', false, false],
    ['complete_supply', replacementParts, true, true],
  ]) {
    const identity = 'Acme Screens supplies customers in the United States.';
    const material = 'We supply ' + component + '.';
    const finished = 'We supply custom roller shades for residential windows.';
    const facts = [
      {
        ...policyFact(component, material),
        window_use: 'window_covering',
      },
      ...(includesFinished
        ? [{ ...policyFact('roller shades', finished), window_use: 'window_covering' }]
        : []),
    ];
    const f = fixture({
      pageText: [identity, material, ...(includesFinished ? [finished] : [])].join(' '),
      modelOverrides: {
        company_name: policyFact('Acme Screens', identity),
        entity_type: policyFact('business', identity),
        actual_country: policyFact('United States', identity),
        products: facts,
        admission_facts: [policyFact(code, includesFinished ? finished : material)],
      },
    });
    const svc = f.make({ readScraplingPage: async () => ({ status: 'unavailable' }) });
    try {
      const result = await svc.research(
        { ...input, product_scope: 'all', query_mode: 'auto' },
        { source_url: site, operation_id: 'accessory-only-supply' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(f.records.length, shouldInsert ? 1 : 0, code + ' ' + result.reason);
      if (shouldInsert) assert.equal(f.records[0].fields.客户名称, 'Acme Screens');
    } finally {
      svc.close();
    }
  }
});

test('新版官网采集记录跨站和非公网来源，禁止交给外部补采', async () => {
  const { make, calls } = fixture();
  const overseas = 'https://other-domain.example.org/';
  const redirects = [
    ['https://site-redirect.example.org/', 'off_site_redirect', overseas],
    ['https://private-source.example.org/', 'non_public_source', null],
  ];
  const svc = make({
    readPage: async (url) => {
      if (url.hostname === 'site-redirect.example.org') return { redirect: overseas };
      throw Object.assign(new Error('非公网来源'), { code: 'WEBSITE_NOT_PUBLIC' });
    },
    readScraplingPage: async () => assert.fail('blocked source was sent to the browser'),
  });
  try {
    for (const [url, reason, redirect] of redirects) {
      const result = await svc.research(
        input,
        { source_url: url, operation_id: new URL(url).hostname.split('.')[0] },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(result.outcome, 'review');
      assert.deepEqual(
        result.collection_attempts.map((a) => [a.status, a.reason, a.final_url]),
        [['blocked', reason, redirect || url]],
      );
    }
    assert.ok(calls.every((call) => !/tavily.com\/extract|deepseek.com/.test(call.url)));
  } finally {
    svc.close();
  }
});
test('主办方官网从法律声明取得身份后排除，参展与匿名对照保持待核实', async () => {
  const role = 'Become an exhibitor at GaLaBau';
  const roleForVendor = 'Oakleaf Shade is listed as an exhibitor showing outdoor roller blinds.';
  for (const [domain, noticePath, exhibitor, outcome] of [
    ['www.galabau-messe.com', '/en/legal-notice', false, 'rejected'],
    ['event-owner.example.org', '/imprint', false, 'rejected'],
    ['www.galabau-messe.com', '/en/legal-notice', true, 'review'],
    ['event-unverified.example.org', '', false, 'review'],
  ]) {
    const origin = 'https://' + domain;
    const source = origin + (exhibitor ? '/en/exhibitors/oakleaf' : '/en/exhibit');
    const imprint = origin + noticePath;
    const name = domain.startsWith('www.galabau') ? 'NürnbergMesse GmbH' : 'Arc Event Owner GmbH';
    const quote = noticePath === '/imprint' ? 'Copyright ' + name : name;
    const mainText = exhibitor ? roleForVendor : role;
    const { make, fetchImpl } = fixture();
    const native = make({
      readPage: async (url) => ({
        html:
          url.href === source
            ? [
                '<p>' + mainText + '</p>',
                '<a href="/en/contact">Contact</a><a href="/en/contact/partners">Sales partners</a>',
                '<a href="/en/about">About</a>',
                noticePath ? '<a href="' + noticePath + '"><span>Imprint</span></a>' : '',
              ].join('')
            : noticePath && url.href === imprint
              ? '<h1>Imprint</h1><p>' + quote + '</p>'
              : '<p>Information for visitors.</p>',
      }),
      fetchImpl: async (url, options) => {
        if (url !== 'https://api.deepseek.com/responses') return fetchImpl(url, options);
        const request = JSON.parse(options.body);
        const { pages } = fixtureResearchInput(request);
        const notice =
          noticePath &&
          pages.find((page) => page.source_url === imprint && page.text.includes(quote));
        const evidence = (value, quote, source_url = source) => ({ value, quote, source_url });
        return json({
          status: 'completed',
          output: [
            {
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({
                    company_name: notice ? evidence(name, quote, imprint) : null,
                    legal_company_name: notice ? evidence(name, quote, imprint) : null,
                    entity_type: evidence('business', mainText),
                    admission_facts: [
                      evidence(exhibitor ? 'third_party_profile' : 'trade_show_operator', mainText),
                    ],
                  }),
                },
              ],
            },
          ],
        });
      },
    });
    try {
      const result = await native.research(
        { ...input, product_scope: 'all', product: 'window coverings' },
        { source_url: source, operation_id: 'legal-notice-selection' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(result.outcome, outcome, source);
      assert.equal(result.新增, 0, source);
      if (noticePath)
        assert.equal(
          result.collection_attempts.find((attempt) => attempt.requested_url === imprint)?.status,
          'ok',
          source,
        );
      if (outcome === 'rejected') {
        assert.equal(result.research.company_name, name, source);
        assert.equal(
          result.research.facts.find((fact) => fact.field === 'legal_company_name').source_url,
          imprint,
        );
      }
    } finally {
      native.close();
    }
  }
});
test('官网研究正文解码法人名称和标点，保留数值字符与短页原文', async () => {
  const { make } = fixture();
  const pages = new Map([
    ['https://organizer.example.org/', ['<p>N&uuml;rnbergMesse GmbH</p>', 'NürnbergMesse GmbH']],
    [
      'https://dealer.example.org/',
      ['<p>Dealer&rsquo;s blinds &#x2013; &#x1f31e;</p>', 'Dealer’s blinds – 🌞'],
    ],
    ['https://plain.example.org/', ['<p>Plain Blinds</p>', 'Plain Blinds']],
  ]);
  const native = make({
    readPage: async (url) => ({ html: pages.get(url.href)[0] }),
  });
  try {
    for (const [url, [, expected]] of pages) {
      const collected = await native.collect(url, { unified: true });
      assert.equal(collected.page_text, expected, url);
    }
  } finally {
    native.close();
  }
});
test('供应商档案发现后保留待核实，只有独立官网写入主库', async () => {
  const nsw = 'https://buy.nsw.gov.au/supplier/profile/12468764';
  const second = 'https://tender-network.example.org/companies/913';
  const official = 'https://wattle-shade.example.org/supplier/profile';
  const sites = new Map([
    [
      nsw,
      [
        'PAMIDO PTY LTD',
        'A NSW Government website. This supplier has self-identified in the following products and services.',
        'At Pamido, we manufacture premium window furnishings.',
      ],
    ],
    [
      second,
      [
        'Wattle Shade Pty Ltd',
        'Supplier directory. Further information on this supplier is available to registered buyers.',
        'Wattle Shade Pty Ltd supplies custom roller blinds for building windows.',
      ],
    ],
    [
      official,
      [
        'Wattle Shade Pty Ltd',
        'About our company: Wattle Shade Pty Ltd.',
        'Wattle Shade Pty Ltd supplies custom roller blinds for building windows.',
      ],
    ],
  ]);
  const requests = [];
  const { make } = fixture();
  const fetchImpl = async (url, options) => {
    if (url === 'https://api.tavily.com/search')
      return json({ results: [...sites].map(([url, [title]]) => ({ url, title })) });
    if (url !== 'https://api.deepseek.com/responses') assert.fail('Unexpected external request');
    const request = JSON.parse(options.body);
    if (request.text.format.name === 'acquisition_search_queries')
      return fixtureResearchReply(request, { queries: [] });
    const payload = fixtureResearchInput(request);
    const source =
      payload.pages?.find(({ source_url }) => sites.has(source_url))?.source_url ||
      payload.company?.website;
    requests.push(source);
    if (payload.sources)
      return fixtureResearchReply(request, {
        result: 'relevant',
        sources: payload.sources.map((s) => s.i),
        reason: '经营窗饰',
      });
    const [name, , productQuote] = sites.get(source);
    const evidence = (value, quote) => ({ value, quote, source_url: source });
    return fixtureResearchReply(request, {
      company_name: evidence(name, name),
      entity_type: evidence('business', name),
      products: [
        {
          ...evidence(source === nsw ? 'window furnishings' : 'roller blinds', productQuote),
          window_use: 'window_covering',
        },
      ],
      admission_facts: [evidence('complete_supply', productQuote)],
    });
  };
  const native = make({
    env: { TAVILY_API_KEY: 'fixture-search', DEEPSEEK_API_KEY: 'fixture-model' },
    fetchImpl,
    readPage: async (url) => {
      const values = sites.get(url.href);
      if (!values) return { html: '<p>Welcome</p>' };
      const [name, identity, quote] = values;
      return { html: '<h1>' + name + '</h1><p>' + identity + '</p><p>' + quote + '</p>' };
    },
  });
  await withApp(
    {
      env: { TAVILY_API_KEY: 'fixture-search', DEEPSEEK_API_KEY: 'fixture-model' },
      nativeImpl: native,
      fetchImpl,
    },
    async (base) => {
      const jobs = base + '/api/v1/acquisition/jobs';
      const created = await fetch(jobs, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'supplier-profile-custody',
        },
        body: JSON.stringify({
          country: 'Australia',
          product_scope: 'all',
          query_mode: 'auto',
          target_count: 4,
          research_budget: sites.size,
        }),
      });
      assert.equal(created.status, 202);
      const { id } = await created.json();
      const job = await settledAcquisitionJob(base, id);
      assert.deepEqual(
        job.rows.map((row) => [row.source_url, row.result]),
        [
          [nsw, 'review'],
          [second, 'review'],
          [official, 'inserted'],
        ],
      );
      const archive = await (await fetch(base + '/api/v1/leads/real/list')).json();
      // 企业官网已规范为根域（origin），深链仅保留在来源字段。
      assert.deepEqual(
        archive.leads.map(({ website, name }) => [website, name]),
        [['https://wattle-shade.example.org', 'Wattle Shade Pty Ltd']],
      );
      assert.deepEqual(requests, [official, official]);
    },
  );
});

test('官网公开存档沿用自动准入和写入，保留未知国家并拦截无B端证据及弱来源', async () => {
  for (const [name, disposition, country, shouldInsert] of [
    ['North Archive Shades', 'commercial', 'United States', true],
    ['South Archive Shades', 'shipping', null, true],
    ['Household Only Shades', 'residential', null, false],
    ['Foreign Archive Shades', 'commercial', 'Canada', true],
    ['Stale Archive Shades', 'stale', null, false],
    ['Redirect Archive Shades', 'offsite', null, false],
  ]) {
    const identity = name + ' supplies made-to-measure roller shades for building windows.';
    const usage =
      disposition === 'residential'
        ? 'We supply roller shades to homeowners for residential windows.'
        : 'We supply commercial roller shades to property managers for office windows.';
    const location = country
      ? name + ' is based in ' + country + '.'
      : disposition === 'shipping'
        ? 'We ship anywhere in the United States.'
        : '';
    const evidence = (value, quote) => ({ value, quote, source_url: site });
    const fixturePage =
      '<h1>' +
      name +
      '</h1><p>' +
      identity +
      '</p><p>' +
      usage +
      '</p><p>' +
      location +
      '</p><p>Email sales@acme.example.org or call (704) 555-0178.</p>';
    const f = fixture({
      pageText: [identity, usage, location].join('\n'),
      modelOverrides: {
        company_name: evidence(name, identity),
        entity_type: evidence('business', identity),
        actual_country: location ? evidence(country || 'United States', location) : null,
        audience: evidence(disposition === 'residential' ? 'C' : 'B', usage),
        products: [{ ...evidence('roller shades', usage), window_use: 'window_covering' }],
        admission_facts: [
          evidence(
            disposition === 'residential' ? 'complete_supply' : 'commercial_custom_supply',
            usage,
          ),
        ],
      },
    });
    let archiveCalls = 0;
    const svc = f.make({
      env: { ...env, ACQUISITION_ARCHIVE_FALLBACK: 'true' },
      readPage: async () =>
        disposition === 'offsite'
          ? { redirect: 'https://unrelated.example.org/' }
          : { html: '', http_status: 403 },
      readScraplingPage: async () => ({ status: 'blocked' }),
      readWebsiteArchive: async (url) => {
        archiveCalls++;
        assert.equal(url, site);
        return {
          content: fixturePage,
          status: 'ok',
          archive: {
            provider: 'common_crawl',
            collection: 'fixture',
            captured_at:
              disposition === 'stale' ? '2000-01-01T00:00:00Z' : new Date().toISOString(),
          },
        };
      },
    });
    try {
      const output = await svc.research(
        { ...input, product_scope: 'all', query_mode: 'auto', auto_first_touch: false },
        { source_url: site, operation_id: 'official-archive-admission' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(archiveCalls, disposition === 'offsite' ? 0 : 1, disposition);
      assert.equal(f.records.length, shouldInsert ? 1 : 0, name + ' ' + output.reason);
      if (shouldInsert) {
        assert.equal(f.records[0].fields.客户名称, name);
        assert.equal(output.research.actual_country, country);
        assert.equal(f.records[0].fields.电话, undefined);
        assert.equal(f.records[0].fields.邮箱, undefined);
        assert.equal(output.新增, 1);
        const attempt = output.collection_attempts.find(({ method }) => method === 'archive');
        assert.equal(attempt.status, 'ok');
        assert.equal(attempt.final_url, site);
        assert.equal(attempt.archive.provider, 'common_crawl');
        assert.ok(attempt.archive.captured_at);
      }
    } finally {
      svc.close();
    }
  }
});

test('AnySearch auto admission uses first-party B2B evidence and preserves unverified country', async () => {
  for (const [name, mode, shouldInsert] of [
    ['First Commercial Shades', 'blocked', true],
    ['Second Commercial Shades', 'timeout', true],
    ['Rejected Source Shades', 'offsite', false],
  ]) {
    const intro = name + ' supplies and installs roller shades for office windows.';
    const shipping = 'Orders ship anywhere in the United States.';
    const evidence = (value, quote) => ({ value, quote, source_url: site });
    const f = fixture({
      modelOverrides: {
        company_name: evidence(name, intro),
        entity_type: evidence('business', intro),
        actual_country: evidence('United States', shipping),
        audience: evidence('B', intro),
        products: [{ ...evidence('roller shades', intro), window_use: 'window_covering' }],
        admission_facts: [evidence('commercial_custom_supply', intro)],
      },
    });
    let calls = 0;
    const svc = f.make({
      env: { ...env, ACQUISITION_ANYSEARCH_FALLBACK: 'true' },
      readPage: async () => {
        if (mode === 'offsite') return { redirect: 'https://other.example.org/' };
        if (mode === 'timeout') throw new DOMException('fixture timeout', 'TimeoutError');
        return { html: '', http_status: 403 };
      },
      readAnySearchEvidence: async (urls) => {
        calls++;
        assert.deepEqual(urls, [site]);
        return [
          {
            url: site,
            status: 'ok',
            content:
              '<h1>' +
              name +
              '</h1><p>' +
              intro +
              '</p><p>' +
              shipping +
              '</p><p>sales@acme.example.org</p>',
          },
        ];
      },
      readScraplingPage: async () => {
        throw new Error('browser should not run for this case');
      },
    });
    try {
      const out = await svc.research(
        { ...input, product_scope: 'all', query_mode: 'auto', auto_first_touch: false },
        { source_url: site, operation_id: 'anysearch-approved-website-evidence' },
        { admissionVersion: 'website-admission-v1' },
      );
      assert.equal(calls, shouldInsert ? 1 : 0);
      assert.equal(f.records.length, shouldInsert ? 1 : 0, out.reason);
      if (shouldInsert) {
        assert.equal(out.新增, 1);
        assert.equal(out.research.actual_country, null);
        assert.equal(f.records[0].fields.邮箱, undefined);
        assert.ok(
          out.collection_attempts.some((a) => a.method === 'anysearch' && a.status === 'ok'),
        );
      }
    } finally {
      svc.close();
    }
  }
});

test('链接规范化：官网存根域，社媒/名录主页只存首级地址', () => {
  assert.equal(
    websiteOrigin('https://acme.example.org/us/products?utm_source=x#top'),
    'https://acme.example.org',
  );
  assert.equal(
    profileFirstLevelPath('https://facebook.com/sunsetinteriorsnz/posts/123?utm_source=share#frag'),
    'https://facebook.com/sunsetinteriorsnz',
  );
  assert.equal(
    profileFirstLevelPath('https://directory.example.org/company/acme-123?tracking=1'),
    'https://directory.example.org/company',
  );
});

test('档案身份判定逐字命中公司名+属地+品类，评级 B/C', () => {
  const strong = profileIdentityMatch({
    text: 'Sunset Interiors supplies roller blinds and curtains across New Zealand.',
    name: 'Sunset Interiors',
    country: 'New Zealand',
  });
  assert.equal(strong.grade, 'B');
  const weak = profileIdentityMatch({
    text: 'Sunset Interiors supplies blinds across New Zealand.',
    name: 'Sunset Interiors',
    country: 'New Zealand',
  });
  assert.equal(weak.grade, 'C');
  assert.equal(
    profileIdentityMatch({
      text: 'Acme Co sells blinds in New Zealand.',
      name: 'Sunset Interiors',
      country: 'New Zealand',
    }),
    null,
  );
  assert.equal(
    profileIdentityMatch({
      text: 'Sunset Interiors supplies roller blinds across the United Kingdom.',
      name: 'Sunset Interiors',
      country: 'New Zealand',
    }),
    null,
  );
});

test('档案身份属地判定接受 USA/US 等常见缩写逐字命中', () => {
  const strong = profileIdentityMatch({
    text: 'Sunset Interiors supplies roller blinds and curtains across the USA.',
    name: 'Sunset Interiors',
    country: 'United States',
  });
  assert.equal(strong.grade, 'B');
  const short = profileIdentityMatch({
    text: 'Sunset Interiors supplies blinds across the US.',
    name: 'Sunset Interiors',
    country: 'United States',
  });
  assert.equal(short.grade, 'C');
  assert.equal(
    profileIdentityMatch({
      text: 'Sunset Interiors supplies roller blinds in France.',
      name: 'Sunset Interiors',
      country: 'United States',
    }),
    null,
  );
});

test('档案身份客户读回为无官网档案，主页链接规范化、深链保留在来源', () => {
  const lead = mapFeishuRecord({
    record_id: 'rec-profile',
    fields: {
      公司名称: 'Sunset Interiors',
      国家: 'New Zealand',
      来源链接: 'https://facebook.com/sunsetinteriorsnz/posts/123?utm_source=share',
      画像JSON: JSON.stringify({
        identity_source: 'profile',
        profile_url: 'https://facebook.com/sunsetinteriorsnz',
      }),
    },
  });
  assert.equal(lead.website, '');
  assert.equal(lead.identitySource, 'profile');
  assert.equal(lead.profileUrl, 'https://facebook.com/sunsetinteriorsnz');
  assert.equal(lead.source, 'https://facebook.com/sunsetinteriorsnz/posts/123?utm_source=share');
  assert.equal(lead.domain, '');
});

const profileIdentityFeishu = () => {
  const writes = [];
  const records = new Map();
  const definitions = [
    { field_name: '公司名称', type: 1 },
    { field_name: '国家', type: 1 },
    { field_name: '来源链接', type: 1 },
    { field_name: '画像JSON', type: 1 },
    { field_name: '用户评级', type: 3 },
    { field_name: '评级依据', type: 1 },
    { field_name: '开发状态', type: 1 },
    { field_name: '首次发现时间', type: 5 },
    { field_name: '最近研究时间', type: 5 },
  ];
  return {
    writes,
    feishu: {
      localFirst: true,
      records: async () => [...records.values()],
      fields: async () => definitions,
      write: async (action, fields, recordId) => {
        const id = recordId || 'rec-' + writes.length;
        const record = { record_id: id, fields };
        records.set(id, record);
        writes.push({ action, fields });
        return record;
      },
      record: async (id) => records.get(id),
      persist: () => {},
    },
  };
};

test('无官网候选按档案身份入库，评级 B，不自动首发，深链仅存来源', async () => {
  const profileUrl = 'https://facebook.com/sunsetinteriorsnz/posts/123?utm_source=share';
  const { writes, feishu } = profileIdentityFeishu();
  const service = new NativeAcquisition({
    env,
    feishu,
    readPage: async () => ({
      html: '<h1>Sunset Interiors</h1><p>Sunset Interiors supplies roller blinds and curtains across the United States.</p>',
    }),
    providers: {
      web: { extract: async () => assert.fail('no fallback extract') },
      model: { research: async () => assert.fail('no model research') },
    },
  });
  try {
    const result = await service.research(input, {
      source_url: profileUrl,
      third_party_profile_url: profileUrl,
      source_title: 'Sunset Interiors',
      operation_id: 'profile-identity-basic',
    });
    assert.equal(result.outcome, 'completed');
    assert.equal(result.identity_source, 'profile');
    assert.equal(result.assessment.grade, 'B');
    const written = writes[0].fields;
    assert.equal(
      written['画像JSON'],
      JSON.stringify({
        identity_source: 'profile',
        profile_url: 'https://facebook.com/sunsetinteriorsnz',
      }),
    );
    assert.equal(written['企业官网'], undefined);
    assert.equal(written['来源链接'], profileUrl);
    assert.equal(written['用户评级'], 'B');
  } finally {
    service.close();
  }
});

test('档案身份证据较弱时评级 C', async () => {
  const profileUrl = 'https://facebook.com/sunsetinteriorsnz';
  const { writes, feishu } = profileIdentityFeishu();
  const service = new NativeAcquisition({
    env,
    feishu,
    readPage: async () => ({
      html: '<h1>Sunset Interiors</h1><p>Sunset Interiors supplies blinds across the United States.</p>',
    }),
    providers: {
      web: { extract: async () => assert.fail('no fallback extract') },
      model: { research: async () => assert.fail('no model research') },
    },
  });
  try {
    const result = await service.research(input, {
      source_url: profileUrl,
      third_party_profile_url: profileUrl,
      source_title: 'Sunset Interiors',
      operation_id: 'profile-identity-weak',
    });
    assert.equal(result.outcome, 'completed');
    assert.equal(result.identity_source, 'profile');
    assert.equal(result.assessment.grade, 'C');
    assert.equal(writes[0].fields['用户评级'], 'C');
  } finally {
    service.close();
  }
});

test('待核实重放复用单企业研究：已存第三方主页 source_url 走档案身份，不触发搜索', async () => {
  const profileUrl = 'https://facebook.com/sunsetinteriorsnz/posts/123';
  const { writes, feishu } = profileIdentityFeishu();
  const service = new NativeAcquisition({
    env,
    feishu,
    readPage: async () => ({
      html: '<h1>Sunset Interiors</h1><p>Sunset Interiors supplies roller blinds and curtains across the United States.</p>',
    }),
    providers: {
      web: {
        search: async () => assert.fail('重放不应重新搜索'),
        extract: async () => assert.fail('重放档案身份不应补抓'),
      },
      model: { research: async () => assert.fail('重放档案身份不应触发模型研究') },
    },
  });
  try {
    const result = await service.research(
      input,
      {
        source_url: profileUrl,
        discovery_profile_url: profileUrl,
        source_title: 'Sunset Interiors',
        operation_id: 'replay-profile-identity',
      },
      { bypassExclusion: true, admissionVersion: websiteAdmissionVersion },
    );
    assert.equal(result.outcome, 'completed');
    assert.equal(result.identity_source, 'profile');
    assert.equal(writes[0].fields['用户评级'], 'B');
    assert.equal(
      writes[0].fields['画像JSON'],
      JSON.stringify({
        identity_source: 'profile',
        profile_url: 'https://facebook.com/sunsetinteriorsnz',
      }),
    );
  } finally {
    service.close();
  }
});

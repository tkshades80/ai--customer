import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { seedCustomers } from '../tests/helpers/customer-library.mjs';

export const demoKey = 'hunter-local-acceptance';
export const demoApolloKey = 'apollo-local-acceptance';
export const demoGatewayKey = 'gateway-local-acceptance';
export const gatewayBase = 'https://gateway.example.net/v1';
export const secondHunterKey = 'hunter-second-local-acceptance';
const accounts = [
  { id: 'harbour', company: 'Harbour Blinds', domain: 'harbour.example.net', country: 'Australia' },
  { id: 'cove', company: 'Cove Awnings', domain: 'cove.example.net', country: 'New Zealand' },
  { id: 'plain', company: 'Plain Shades', domain: 'plain.example.net', country: 'Canada' },
];

const acquisitionAccounts = [
  ...accounts.map((customer) => ({ ...customer, country: 'Australia', grade: 'A' })),
  {
    id: 'low',
    company: 'Summit Shades',
    domain: 'summit.example.net',
    country: 'Australia',
    grade: 'B',
  },
  {
    id: 'quota',
    company: 'Willow Awnings',
    domain: 'willow.example.net',
    country: 'Australia',
    grade: 'A',
  },
  {
    id: 'existing',
    company: 'Existing Screens',
    domain: 'existing.example.net',
    country: 'Australia',
    grade: 'A',
  },
];
const fixtureRows = (customers) =>
  customers.map(({ id, company, domain, country, grade }) => ({
    record_id: id,
    fields: {
      公司名称: company,
      企业官网: 'https://' + domain + '/',
      国家: country,
      企业经营产品: 'roller blinds',
      初评结果: grade || 'B',
    },
  }));

const pages = {
  'https://harbour.example.net/':
    '<footer><a href="/contact">Contact</a><a href="https://wa.me/61293744000">Company WhatsApp</a></footer>',
  'https://harbour.example.net/contact':
    '<article><h2>Alex Reeves</h2><p>Procurement Director</p><a href="mailto:alex@harbour.example.net">alex@harbour.example.net</a><a href="https://wa.me/61412345678">WhatsApp Alex Reeves</a></article>',
  'https://cove.example.net/': '<footer><a href="/team">Team</a></footer>',
  'https://cove.example.net/team':
    '<article><h2>Morgan Wilson</h2><p>Head of Procurement</p><a href="mailto:morgan@cove.example.net">morgan@cove.example.net</a></article>',
  'https://plain.example.net/':
    '<article><h2>Customer Service</h2><a href="mailto:info@plain.example.net">info@plain.example.net</a></article>',
};

export async function startHunterAcceptance(
  port = 0,
  firstCoveFailure = true,
  acquisition = false,
) {
  const tmp = await mkdtemp(join(tmpdir(), 'hunter-acceptance-'));
  const env = {
    PORT: String(port),
    ...(acquisition
      ? {
          TAVILY_API_KEY: 'fixture-search',
          DEEPSEEK_API_KEY: 'fixture-model',
          HUNTER_API_KEY: demoKey,
        }
      : {}),
    LEAD_LIBRARY_DB_PATH: join(tmp, 'customers.sqlite'),
    CONNECTIONS_PATH: join(tmp, 'connections.json'),
    BATCH_DB_PATH: join(tmp, 'jobs.sqlite'),
    ACQUISITION_DB_PATH: join(tmp, 'research.sqlite'),
    CUSTOMER_BUSINESS_DB_PATH: join(tmp, 'business.sqlite'),
    BRANDING_CACHE_PATH: join(tmp, 'brand.sqlite'),
  };
  seedCustomers(
    env,
    fixtureRows(acquisition ? acquisitionAccounts.filter(({ id }) => id === 'existing') : accounts),
  );
  const calls = [];
  const apolloCalls = [];
  const hunterKeys = [];
  const gatewayCalls = [];
  const app = createApp({
    env,
    ...(acquisition
      ? {
          nativeImpl: {
            async discover() {
              return {
                candidates: acquisitionAccounts
                  .filter(({ id }) => id !== 'existing')
                  .map(({ domain }) => ({ source_url: 'https://' + domain + '/' })),
                skipped_existing: [{ url: 'https://existing.example.net/', record_id: 'existing' }],
              };
            },
            async research(_input, item) {
              const account = acquisitionAccounts.find(({ domain }) => domain === item.domain);
              if (!account || account.id === 'existing')
                throw Error('Unexpected acquisition fixture candidate');
              seedCustomers(env, fixtureRows([account]));
              return {
                新增: 1,
                明细: [{ source_url: item.source_url, result: 'inserted', record_id: account.id }],
                assessment: { grade: account.grade, score: 80, status: '优先开发' },
                handoff: {
                  identity_verified: true,
                  ready: true,
                  contact_verified: true,
                  reasons: [],
                },
              };
            },
            status: async () => ({ settled: false }),
            decorateLeads(data) {
              return {
                ...data,
                leads: data.leads.map((lead) =>
                  lead.id !== 'cove'
                    ? lead
                    : {
                        ...lead,
                        contactEvidence: [
                          {
                            kind: 'email',
                            value: 'morgan@cove.example.net',
                            source_url: 'https://cove.example.net/team',
                            quote: 'Morgan Wilson — Head of Procurement — morgan@cove.example.net',
                            responsibilities: [
                              {
                                name: 'Morgan Wilson',
                                group: 'procurement',
                                source_url: 'https://cove.example.net/team',
                                original_title: 'Head of Procurement',
                              },
                            ],
                          },
                        ],
                      },
                ),
              };
            },
          },
        }
      : {}),
    brandingOptions: { discover: async () => ({ candidates: [] }) },
    readContactWebsite: async (url) => ({ html: pages[url.href] || '' }),
    contactGatewayRequest: async (url, { apiKey, payload }) => {
      if (url.hostname !== 'gateway.example.net' || apiKey !== demoGatewayKey)
        return { status: 401 };
      if (url.pathname === '/v1/health' && !payload) return { status: 200, data: { ok: true } };
      if (
        url.pathname !== '/v1/search' ||
        !payload.jobTitles.includes('CEO') ||
        payload.limit !== 5
      )
        return { status: 400 };
      const { domain } = payload;
      gatewayCalls.push(domain);
      const contacts =
        domain === 'harbour.example.net'
          ? [
              {
                name: 'Alex Reeves',
                title: 'Procurement Director',
                email: 'alex@harbour.example.net',
                verification: 'valid',
              },
            ]
          : domain === 'cove.example.net'
            ? [
                {
                  name: 'Morgan Wilson',
                  title: 'Head of Procurement',
                  email: 'morgan@cove.example.net',
                  verification: 'valid',
                },
              ]
            : [];
      return { status: 200, data: { domain, contacts } };
    },
    fetchImpl: async (url, options) => {
      if (url.hostname === 'api.apollo.io') {
        if (options.headers['X-API-KEY'] !== demoApolloKey)
          return Response.json({}, { status: 401 });
        const entries = [
          {
            id: '100000000000000000000001',
            name: 'Alex Reeves',
            title: 'Procurement Director',
            email: 'alex@harbour.example.net',
            domain: 'harbour.example.net',
          },
          {
            id: '100000000000000000000002',
            name: 'Morgan Wilson',
            title: 'Head of Procurement',
            email: 'morgan@cove.example.net',
            domain: 'cove.example.net',
          },
          {
            id: '100000000000000000000003',
            name: 'Wrong Employer',
            title: 'CEO',
            email: 'wrong@harbour.example.net',
            domain: 'unrelated.example.net',
          },
        ];
        if (url.pathname.endsWith('/api_search')) {
          const domain = url.searchParams.get('q_organization_domains_list[]');
          apolloCalls.push(domain);
          if (domain === 'willow.example.net') return Response.json({}, { status: 402 });
          if (
            !url.searchParams.getAll('person_titles[]').includes('CEO') ||
            options.method !== 'POST'
          )
            throw Error('Unexpected Apollo search parameters');
          const people = entries.filter(
            (entry) =>
              entry.domain === domain ||
              (domain === 'harbour.example.net' && entry.name === 'Wrong Employer'),
          );
          return Response.json({ people: people.map(({ id, title }) => ({ id, title })) });
        }
        if (url.pathname.endsWith('/bulk_match')) {
          if (
            url.searchParams.get('reveal_personal_emails') !== 'false' ||
            url.searchParams.get('reveal_phone_number') !== 'false'
          )
            throw Error('Unexpected Apollo reveal parameters');
          const { details } = JSON.parse(options.body);
          return Response.json({
            status: 'success',
            matches: details.map(({ id }) => {
              const { domain, ...person } = entries.find((entry) => entry.id === id);
              return {
                ...person,
                email_status: 'verified',
                organization: { primary_domain: domain },
              };
            }),
          });
        }
        throw Error('Unexpected Apollo fixture request');
      }
      if (url.hostname !== 'api.hunter.io') throw Error('Unexpected fixture request');
      const key = options.headers['X-API-KEY'];
      if (key !== demoKey && key !== secondHunterKey)
        return Response.json({ errors: [{ id: 'unauthorized' }] }, { status: 401 });
      if (url.pathname === '/v2/account')
        return Response.json({
          data: { plan_name: 'Hunter', requests: { credits: { remaining: 50 } } },
        });
      if (url.pathname !== '/v2/domain-search') throw Error('Unexpected Hunter fixture path');
      const domain = url.searchParams.get('domain');
      calls.push(domain);
      hunterKeys.push(key);
      await delay(100);
      if (domain === 'willow.example.net' && calls.filter((value) => value === domain).length === 1)
        return Response.json({ errors: [{ id: 'quota_exceeded' }] }, { status: 429 });
      if (domain === 'cove.example.net' && firstCoveFailure) {
        firstCoveFailure = false;
        return Response.json({ errors: [{ id: 'rate_limited' }] }, { status: 429 });
      }
      const emails =
        domain === 'harbour.example.net'
          ? [
              {
                first_name: 'Alex',
                last_name: 'Reeves',
                position: 'Procurement Director',
                value: 'alex@harbour.example.net',
                phone_number: '+61 2 8888 5555',
                verification: { status: 'valid' },
                sources: [{ uri: 'https://harbour.example.net/contact' }],
              },
              {
                first_name: 'Jamie',
                last_name: 'Clark',
                position: 'CEO',
                value: 'jamie@harbour.example.net',
                provenance: 'inferred',
                verification: { status: 'accept_all' },
              },
              {
                first_name: 'Wrong',
                last_name: 'Company',
                position: 'CEO',
                value: 'wrong@cove.example.net',
              },
            ]
          : domain === 'cove.example.net'
            ? [
                {
                  first_name: 'Morgan',
                  last_name: 'Wilson',
                  position: 'Head of Procurement',
                  value: 'morgan@cove.example.net',
                  verification: { status: 'valid' },
                  sources: [{ uri: 'https://cove.example.net/team' }],
                },
              ]
            : [];
      return Response.json({
        data: { domain, emails: emails.map((row) => ({ type: 'personal', ...row })) },
      });
    },
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(port, '127.0.0.1', resolve);
  });
  env.PORT = String(app.address().port);
  return {
    url: 'http://127.0.0.1:' + env.PORT,
    calls,
    apolloCalls,
    gatewayCalls,
    hunterKeys,
    close: async () => {
      await app.shutdown();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const acquisition = process.argv.includes('--acquisition');
  const app = await startHunterAcceptance(
    Number(process.argv[2] || (acquisition ? 54976 : 54975)),
    true,
    acquisition,
  );
  console.log('Hunter 本地验收：' + app.url);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void app.close();
    });
  }
}

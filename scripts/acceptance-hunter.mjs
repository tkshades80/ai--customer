import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server/app.mjs';
import { seedCustomers } from '../tests/helpers/customer-library.mjs';

export const demoKey = 'hunter-local-acceptance';
const accounts = [
  { id: 'harbour', company: 'Harbour Blinds', domain: 'harbour.example.net', country: 'Australia' },
  { id: 'cove', company: 'Cove Awnings', domain: 'cove.example.net', country: 'New Zealand' },
  { id: 'plain', company: 'Plain Shades', domain: 'plain.example.net', country: 'Canada' },
];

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

export async function startHunterAcceptance(port = 0, firstCoveFailure = true) {
  const tmp = await mkdtemp(join(tmpdir(), 'hunter-acceptance-'));
  const env = {
    PORT: String(port),
    LEAD_LIBRARY_DB_PATH: join(tmp, 'customers.sqlite'),
    CONNECTIONS_PATH: join(tmp, 'connections.json'),
    BATCH_DB_PATH: join(tmp, 'jobs.sqlite'),
    ACQUISITION_DB_PATH: join(tmp, 'research.sqlite'),
    CUSTOMER_BUSINESS_DB_PATH: join(tmp, 'business.sqlite'),
    BRANDING_CACHE_PATH: join(tmp, 'brand.sqlite'),
  };
  seedCustomers(
    env,
    accounts.map(({ id, company, domain, country }) => ({
      record_id: id,
      fields: {
        公司名称: company,
        企业官网: 'https://' + domain + '/',
        国家: country,
        企业经营产品: 'roller blinds',
        初评结果: 'B',
      },
    })),
  );
  const calls = [];
  const app = createApp({
    env,
    brandingOptions: { discover: async () => ({ candidates: [] }) },
    readContactWebsite: async (url) => ({ html: pages[url.href] || '' }),
    fetchImpl: async (url, options) => {
      if (url.hostname !== 'api.hunter.io') throw Error('Unexpected fixture request');
      const key = options.headers['X-API-KEY'];
      if (key !== demoKey)
        return Response.json({ errors: [{ id: 'unauthorized' }] }, { status: 401 });
      if (url.pathname === '/v2/account')
        return Response.json({
          data: { plan_name: 'Hunter', requests: { credits: { remaining: 50 } } },
        });
      if (url.pathname !== '/v2/domain-search') throw Error('Unexpected Hunter fixture path');
      const domain = url.searchParams.get('domain');
      calls.push(domain);
      await delay(100);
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
    close: async () => {
      await app.shutdown();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const app = await startHunterAcceptance(Number(process.argv[2] || 54973));
  console.log('Hunter 本地验收：' + app.url);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void app.close();
    });
  }
}

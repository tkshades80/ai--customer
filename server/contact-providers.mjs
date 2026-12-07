import { directoryChannel, sourceLink } from './contact-directory.mjs';
import { domainKey } from './website-identity.mjs';

const api = 'https://api.hunter.io/v2/';
const titles =
  'Procurement Director,Head of Procurement,Chief Procurement Officer,Procurement Manager,Purchasing Director,Head of Purchasing,Purchasing Manager,Head of Sourcing,Strategic Sourcing Director,CEO,Managing Director,General Manager';
const procurement = /\b(procurement|purchasing|sourcing)\b/i;
const executive = /\b(ceo|chief executive officer|managing director|general manager)\b/i;
const fail = (status, message) => Object.assign(new Error(message), { status });
const short = (value) => (typeof value === 'string' ? value.trim().slice(0, 320) : '');

async function hunterRequest(key, path, params, fetchImpl) {
  if (!key?.trim()) throw fail(409, '请先在 API 连接中配置 Hunter API Key');
  if (key === 'test-api-key') throw fail(400, '请使用 Hunter 账户中的 API Key');
  let response;
  try {
    const url = new URL(path, api);
    url.search = new URLSearchParams(params).toString();
    response = await fetchImpl(url, {
      headers: { 'X-API-KEY': key },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw fail(502, 'Hunter 暂时无法连接，请稍后重试');
  }
  if (response.status === 401 || response.status === 403)
    throw fail(409, 'Hunter 认证失败，请检查 API Key 和账户权限');
  if (response.status === 402 || response.status === 429) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 402 || body.errors?.some((item) => item.id === 'quota_exceeded'))
      throw fail(429, 'Hunter 额度不足，请补充额度后重试');
    throw fail(429, 'Hunter 请求受限，请稍后重试失败的公司');
  }
  if (!response.ok) throw fail(502, 'Hunter 查询失败，请稍后重试');
  const body = await response.json().catch(() => null);
  if (!body?.data) throw fail(502, 'Hunter 返回的数据暂时无法读取');
  return body.data;
}

async function checkHunter(key, fetchImpl) {
  const account = await hunterRequest(key, 'account', {}, fetchImpl);
  return {
    plan: short(account.plan_name),
    credits: account.requests?.credits?.remaining ?? null,
    searches: account.requests?.searches?.remaining ?? null,
  };
}

function candidates(data, host, market) {
  if (data.domain === null && Array.isArray(data.emails) && !data.emails.length) return [];
  if (typeof data.domain !== 'string' || domainKey('https://' + data.domain) !== host)
    throw fail(502, 'Hunter 返回的公司域名与档案不一致');
  if (!Array.isArray(data.emails)) throw fail(502, 'Hunter 返回的联系人格式无法读取');
  const found = new Map();
  for (const row of data.emails) {
    const name = [short(row.first_name), short(row.last_name)].filter(Boolean).join(' ');
    const title = short(row.position_raw || row.position);
    const email = directoryChannel('email', row.value, market)?.value;
    const purchasing = procurement.test(title);
    if (!name || !email || row.type !== 'personal' || (!purchasing && !executive.test(title)))
      continue;
    if (email.split('@').at(-1) !== host) continue;
    const verification = short(row.verification?.status);
    const item = {
      name,
      title,
      email,
      purchasing,
      verification,
      inferred: row.provenance === 'inferred',
      phone: directoryChannel('phone', row.phone_number, market)?.value,
      linkedin: directoryChannel('linkedin', row.linkedin, market)?.value,
      sources: [
        ...new Set(
          (Array.isArray(row.sources) ? row.sources : [])
            .map((source) => sourceLink(source.uri))
            .filter(Boolean),
        ),
      ].slice(0, 5),
    };
    if (!found.has(email)) found.set(email, item);
  }
  return [...found.values()]
    .sort((a, b) => Number(b.purchasing) - Number(a.purchasing))
    .slice(0, 5);
}

const apolloBase = 'https://api.apollo.io/api/v1/';
const apolloEmailStatus = new Map([
  ['verified', 'valid'],
  ['unverified', 'unknown'],
  ['catch_all', 'accept_all'],
  ['unavailable', 'unknown'],
]);

async function apolloRequest(key, path, fetchImpl, { query = {}, body } = {}) {
  const url = new URL(path, apolloBase);
  for (const [name, values] of Object.entries(query))
    for (const value of Array.isArray(values) ? values : [values])
      url.searchParams.append(name, value);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'X-API-KEY': key, Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw fail(502, 'Apollo 暂时无法连接，请稍后重试');
  }
  if (response.status === 401) throw fail(409, 'Apollo 认证失败，请检查 API Key');
  if (response.status === 403)
    throw fail(409, 'Apollo 拒绝此操作，请检查账户套餐及联系人搜索和补全权限');
  if (response.status === 402) throw fail(429, 'Apollo 额度不足，请补充额度后重试');
  if (response.status === 429) throw fail(429, 'Apollo 请求受限，请稍后重试失败的公司');
  if (!response.ok) throw fail(502, 'Apollo 查询失败，请稍后重试');
  const data = await response.json().catch(() => null);
  if (!data || data.error_code || (data.status && data.status !== 'success'))
    throw fail(502, 'Apollo 返回的数据暂时无法读取');
  return data;
}

async function apolloSearch(key, domain, fetchImpl, limit) {
  const data = await apolloRequest(key, 'mixed_people/api_search', fetchImpl, {
    query: {
      'q_organization_domains_list[]': domain,
      'person_titles[]': titles.split(','),
      include_similar_titles: false,
      per_page: limit,
    },
  });
  if (!Array.isArray(data.people)) throw fail(502, 'Apollo 返回的联系人列表无法读取');
  return data.people;
}

async function apolloCandidates(key, { domain, market }, fetchImpl) {
  const search = await apolloSearch(key, domain, fetchImpl, 10);
  const ids = [
    ...new Set(
      search
        .filter(
          (row) =>
            typeof row?.id === 'string' &&
            /^[\da-f]{24}$/i.test(row.id) &&
            (procurement.test(row.title || '') || executive.test(row.title || '')),
        )
        .sort((a, b) => Number(procurement.test(b.title)) - Number(procurement.test(a.title)))
        .map(({ id }) => id),
    ),
  ].slice(0, 5);
  if (!ids.length) return [];
  const result = await apolloRequest(key, 'people/bulk_match', fetchImpl, {
    query: { reveal_personal_emails: false, reveal_phone_number: false },
    body: { details: ids.map((id) => ({ id })) },
  });
  if (!Array.isArray(result.matches)) throw fail(502, 'Apollo 返回的补全结果无法读取');
  const found = new Map();
  for (const person of result.matches) {
    if (!person || !ids.includes(person.id) || ['none', 'low'].includes(person.match_confidence))
      continue;
    const domainProvided = short(person.organization?.primary_domain);
    if (!domainProvided || domainKey('https://' + domainProvided) !== domain) continue;
    const name =
      short(person.name) ||
      [short(person.first_name), short(person.last_name)].filter(Boolean).join(' ');
    const title = short(person.title);
    const purchasing = procurement.test(title);
    if (!name || (!purchasing && !executive.test(title))) continue;
    const address = directoryChannel('email', person.email, market)?.value;
    const email = address?.split('@').at(-1) === domain ? address : '';
    const linkedin = directoryChannel('linkedin', person.linkedin_url, market)?.value;
    const verification = email ? apolloEmailStatus.get(person.email_status) || 'unknown' : '';
    const key = email || linkedin || person.id;
    if (!found.has(key))
      found.set(key, {
        name,
        title,
        email,
        purchasing,
        linkedin,
        verification,
        inferred: false,
        sources: [],
      });
  }
  return [...found.values()].sort((a, b) => Number(b.purchasing) - Number(a.purchasing));
}

// Adapters own credentials and translate provider responses into contact candidates.
export const contactProviders = {
  apollo: {
    label: 'Apollo',
    fields: [['APOLLO_API_KEY', 'Apollo API Key', true]],
    configured: (env) => Boolean(env.APOLLO_API_KEY?.trim()),
    async check(env, fetchImpl) {
      await apolloSearch(env.APOLLO_API_KEY, 'apollo.io', fetchImpl, 1);
      return { plan: '', credits: null, searches: null };
    },
    search: (env, company, fetchImpl) => apolloCandidates(env.APOLLO_API_KEY, company, fetchImpl),
  },
  hunter: {
    label: 'Hunter',
    fields: [['HUNTER_API_KEY', 'Hunter API Key', true]],
    configured: (env) => Boolean(env.HUNTER_API_KEY?.trim()),
    check: (env, fetchImpl) => checkHunter(env.HUNTER_API_KEY, fetchImpl),
    async search(env, { domain, market }, fetchImpl) {
      const data = await hunterRequest(
        env.HUNTER_API_KEY,
        'domain-search',
        {
          domain,
          type: 'personal',
          job_titles: titles,
          limit: '10',
        },
        fetchImpl,
      );
      return candidates(data, domain, market);
    },
  },
};

export const defaultContactProvider = 'hunter';
export const contactProviderSetting = 'CONTACT_LOOKUP_PROVIDER';
export const activeContactProvider = (env) =>
  env[contactProviderSetting]?.trim() || defaultContactProvider;
export const contactProviderName = (id) =>
  Object.hasOwn(contactProviders, id) ? contactProviders[id].label : id;

export function contactProviderStatus(env) {
  const provider = activeContactProvider(env);
  return {
    provider,
    configured:
      Object.hasOwn(contactProviders, provider) && contactProviders[provider].configured(env),
  };
}

export function requireContactProvider(env, id = activeContactProvider(env)) {
  if (!Object.hasOwn(contactProviders, id)) throw fail(409, '此联系人查询服务商暂不可用');
  const adapter = contactProviders[id];
  if (!adapter.configured(env)) throw fail(409, '请先在 API 连接中配置 ' + adapter.label);
  return adapter;
}

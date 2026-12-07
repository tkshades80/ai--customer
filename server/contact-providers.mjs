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

// Adapters own credentials and translate provider responses into contact candidates.
export const contactProviders = {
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

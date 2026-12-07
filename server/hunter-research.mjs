import { randomUUID } from 'node:crypto';
import { contactHandoffFormat } from '../src/domain/contact-directory.mjs';
import { ContactDirectory, directoryChannel, sourceLink } from './contact-directory.mjs';
import { domainKey } from './website-identity.mjs';

const api = 'https://api.hunter.io/v2/';
const titles =
  'Procurement Director,Head of Procurement,Chief Procurement Officer,Procurement Manager,Purchasing Director,Head of Purchasing,Purchasing Manager,Head of Sourcing,Strategic Sourcing Director,CEO,Managing Director,General Manager';
const procurement = /\b(procurement|purchasing|sourcing)\b/i;
const executive = /\b(ceo|chief executive officer|managing director|general manager)\b/i;
export const hunterBatchLimit = 100;
const fail = (status, message) => Object.assign(new Error(message), { status });
const nameKey = (name) =>
  String(name || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();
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

export async function checkHunter(key, fetchImpl) {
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

function asHandoff(lead, people, website) {
  const results = [];
  for (const person of people) {
    const matches = (website?.entries || []).filter(
      (entry) =>
        entry.owner?.kind === 'person' && nameKey(entry.owner.name) === nameKey(person.name),
    );
    const email = matches.find((entry) => entry.type === 'email' && entry.value === person.email);
    const channels =
      email && !['invalid', 'undeliverable', 'disposable'].includes(person.verification)
        ? [email]
        : [];
    const linkedWhatsapp = (website?.whatsapp || []).filter(
      (entry) => entry.owner && nameKey(entry.owner) === nameKey(person.name),
    );
    const identities = new Map(matches.map((entry) => [nameKey(entry.owner.title), entry.owner]));
    const owner = email?.owner || (identities.size === 1 ? [...identities.values()][0] : undefined);
    if (owner) {
      for (const entry of linkedWhatsapp) {
        channels.push({
          type: 'whatsapp',
          value: entry.value,
          source_url: entry.source_url,
          quote: entry.quote,
          purpose: owner.purpose,
        });
      }
    }
    const base = {
      customer_id: lead.id,
      company_name: lead.name,
      company_website: lead.website,
      name: person.name,
      title: person.title,
    };
    results.push(
      channels.length
        ? {
            ...base,
            ...owner,
            status: 'found',
            channels,
          }
        : {
            ...base,
            status: 'insufficient_evidence',
            source_url: person.sources[0],
            note: 'Hunter 找到候选。请独立核实任职及联系方式归属，再录入客户档案。',
          },
    );
  }
  const company = (website?.whatsapp || []).filter(({ company }) => company);
  if (company.length)
    results.push({
      customer_id: lead.id,
      company_name: lead.name,
      company_website: lead.website,
      status: 'found',
      kind: 'company',
      channels: company,
    });
  if (!people.length)
    results.push({
      customer_id: lead.id,
      company_name: lead.name,
      company_website: lead.website,
      status: 'no_result',
    });
  return results;
}

export class HunterResearch {
  constructor(library, { key, fetchImpl, reviewWebsite, isMaintaining }) {
    this.directory = new ContactDirectory(library);
    this.db = library.db;
    this.scope = library.scope;
    this.key = key;
    this.fetchImpl = fetchImpl;
    this.reviewWebsite = reviewWebsite;
    this.isMaintaining = isMaintaining;
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS hunter_contact_jobs(scope TEXT, id TEXT, created_at TEXT, pending INTEGER, data TEXT, PRIMARY KEY(scope,id));' +
        'CREATE INDEX IF NOT EXISTS hunter_contact_jobs_queue ON hunter_contact_jobs(scope, pending, created_at);' +
        'CREATE INDEX IF NOT EXISTS hunter_contact_jobs_history ON hunter_contact_jobs(scope, created_at);',
    );
  }

  get(id) {
    const row = this.db
      .prepare('SELECT data FROM hunter_contact_jobs WHERE scope=? AND id=?')
      .get(this.scope, id);
    if (!row) throw fail(404, '没有找到这次联系人查询');
    return JSON.parse(row.data);
  }

  exists(id) {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM hunter_contact_jobs WHERE scope=? AND id=?')
        .get(this.scope, id),
    );
  }

  summaries(ids) {
    return new Map(
      this.db
        .prepare(
          `SELECT id, json_extract(data,'$.items[0].status') AS status,
        json_extract(data,'$.items[0].message') AS message
      FROM hunter_contact_jobs WHERE scope=? AND id IN (SELECT value FROM json_each(?))`,
        )
        .all(this.scope, JSON.stringify(ids))
        .map(({ id, status, message }) => [id, { status, message }]),
    );
  }

  list(customer) {
    return this.db
      .prepare(
        "SELECT data FROM hunter_contact_jobs WHERE scope=? AND (?='' OR EXISTS (SELECT 1 FROM json_each(data,'$.items') WHERE json_extract(value,'$.id')=?)) ORDER BY created_at DESC,id DESC LIMIT 20",
      )
      .all(this.scope, customer || '', customer || '')
      .map(({ data }) => JSON.parse(data))
      .map(({ id, created_at, items, confirmed }) => ({
        id,
        created_at,
        confirmed: Boolean(confirmed),
        companies: items.slice(0, 3).map(({ name }) => name),
        total: items.length,
        completed: items.filter(({ status }) => status !== 'queued').length,
      }));
  }

  write(job) {
    this.db
      .prepare(
        'INSERT INTO hunter_contact_jobs(scope,id,created_at,pending,data) VALUES(?,?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET pending=excluded.pending,data=excluded.data',
      )
      .run(
        this.scope,
        job.id,
        job.created_at,
        Number(job.items.some(({ status }) => status === 'queued')),
        JSON.stringify(job),
      );
  }

  submit(ids, scope, id = randomUUID()) {
    if (scope !== undefined && scope !== this.scope)
      throw fail(409, '客户库已切换，请刷新客户页面后重试');
    if (!this.key()?.trim()) throw fail(409, '请先在 API 连接中配置 Hunter API Key');
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > hunterBatchLimit ||
      ids.some((id) => typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id))
    )
      throw fail(400, '请选择 1 至 100 家客户');
    const items = [...new Set(ids)].map((id) => {
      const lead = this.directory.lead(id);
      return { id, name: lead.name, website: lead.website || '', status: 'queued' };
    });
    const job = { id, created_at: new Date().toISOString(), items };
    this.write(job);
    this.wake();
    return job;
  }

  retry(id) {
    if (!this.key()?.trim()) throw fail(409, '请先在 API 连接中配置 Hunter API Key');
    const job = this.get(id);
    if (job.confirmed || job.items.some(({ status }) => status === 'queued'))
      throw fail(409, '请在批次执行结束、确认前重试');
    for (const item of job.items) {
      if (item.status === 'failed') {
        item.status = 'queued';
        delete item.message;
      }
    }
    this.write(job);
    this.wake();
    return job;
  }

  preview(id) {
    const job = this.get(id);
    const results = job.items.flatMap((item) => item.results || []);
    if (job.confirmed) return job.confirmed;
    if (job.items.some(({ status }) => status === 'queued'))
      throw fail(409, '请等所有公司查询完成后再核对结果');
    if (!results.length) throw fail(409, '本批没有可核对的联系人结果');
    return this.directory.preview(
      { format: contactHandoffFormat, results },
      { websiteWhatsApp: true },
    );
  }

  confirm(id, token) {
    const job = this.get(id);
    if (job.confirmed) return job.confirmed;
    if (job.items.some(({ status }) => status === 'queued'))
      throw fail(409, '请等所有公司查询完成后再核对结果');
    const results = job.items.flatMap((item) => item.results || []);
    job.confirmed = this.directory.confirm({ format: contactHandoffFormat, results }, token, {
      websiteWhatsApp: true,
    });
    this.write(job);
    return job.confirmed;
  }

  wake() {
    if (this.running || this.isMaintaining()) return;
    const row = this.db
      .prepare(
        'SELECT data FROM hunter_contact_jobs WHERE scope=? AND pending=1 ORDER BY created_at LIMIT 1',
      )
      .get(this.scope);
    if (!row) return;
    this.running = this.run(JSON.parse(row.data))
      .catch((error) => {
        console.error('Hunter 联系人任务未能保存：' + (error.code || 'unknown'));
      })
      .finally(() => {
        this.running = null;
      });
  }

  async run(job) {
    for (const item of job.items) {
      if (this.isMaintaining()) return;
      if (item.status !== 'queued') continue;
      try {
        const lead = this.directory.lead(item.id);
        const host = domainKey(lead.website);
        if (
          !host ||
          lead.website !== item.website ||
          this.directory.read(lead).former_website !== undefined
        ) {
          item.status = 'skipped';
          item.message = '公司官网缺失或已变更，请核实官网后重新发起查询';
        } else {
          const key = this.key();
          const data = await hunterRequest(
            key,
            'domain-search',
            {
              domain: host,
              type: 'personal',
              job_titles: titles,
              limit: '10',
            },
            this.fetchImpl,
          );
          const people = candidates(data, host, lead.market);
          let website;
          try {
            website = await this.reviewWebsite(
              lead,
              people.map(({ name }) => name),
            );
          } catch {
            item.message = '官网暂时无法读取，Hunter 结果可继续核对';
          }
          item.people = people;
          item.whatsapp = website?.whatsapp || [];
          item.results = asHandoff(lead, people, website);
          item.status = people.length ? 'found' : 'no_result';
        }
      } catch (error) {
        item.status = 'failed';
        item.message = error.status ? error.message : '查询未完成，请稍后重试';
      }
      this.write(job);
    }
  }
}

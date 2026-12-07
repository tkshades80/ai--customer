import { randomUUID } from 'node:crypto';
import { contactHandoffFormat } from '../src/domain/contact-directory.mjs';
import { ContactDirectory } from './contact-directory.mjs';
import { contactProviderName } from './contact-providers.mjs';
import { resolveContactConnection } from './contact-connections.mjs';
import { domainKey } from './website-identity.mjs';

const batchLimit = 100;
const legacyProvider = 'hunter';
const fail = (status, message) => Object.assign(new Error(message), { status });
const nameKey = (name) =>
  String(name || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase();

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
            note: '查询找到候选。请独立核实任职及联系方式归属，再录入客户档案。',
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

// Earlier records all used Hunter; successful empty responses count as an actual lookup.
function legacyAttempt(selected, { status, message }) {
  return !selected &&
    (['found', 'no_result'].includes(status) ||
      (status === 'failed' && message?.startsWith('Hunter')))
    ? legacyProvider
    : '';
}

function describeJob(job) {
  return {
    ...job,
    providerName: job.providerName || contactProviderName(job.provider || legacyProvider),
  };
}

export class ContactResearch {
  constructor(library, { getEnv, fetchImpl, gatewayRequest, reviewWebsite, isMaintaining }) {
    this.directory = new ContactDirectory(library);
    this.db = library.db;
    this.scope = library.scope;
    this.getEnv = getEnv;
    this.fetchImpl = fetchImpl;
    this.gatewayRequest = gatewayRequest;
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
    return describeJob(JSON.parse(row.data));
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
        json_extract(data,'$.items[0].message') AS message,
        json_extract(data,'$.items[0].provider') AS attempted,
        json_extract(data,'$.provider') AS selected,
        json_extract(data,'$.providerName') AS providerName,
        json_extract(data,'$.connectionName') AS connectionName
      FROM hunter_contact_jobs WHERE scope=? AND id IN (SELECT value FROM json_each(?))`,
        )
        .all(this.scope, JSON.stringify(ids))
        .map(({ id, status, message, attempted, selected, providerName, connectionName }) => {
          const provider = attempted || legacyAttempt(selected, { status, message });
          return [
            id,
            {
              status,
              message,
              ...(provider
                ? {
                    provider: [
                      providerName || contactProviderName(provider),
                      connectionName !== providerName && connectionName,
                    ]
                      .filter(Boolean)
                      .join(' · '),
                  }
                : {}),
            },
          ];
        }),
    );
  }

  list(customer) {
    return this.db
      .prepare(
        "SELECT data FROM hunter_contact_jobs WHERE scope=? AND (?='' OR EXISTS (SELECT 1 FROM json_each(data,'$.items') WHERE json_extract(value,'$.id')=?)) ORDER BY created_at DESC,id DESC LIMIT 20",
      )
      .all(this.scope, customer || '', customer || '')
      .map(({ data }) => JSON.parse(data))
      .map(({ id, created_at, items, confirmed, provider, providerName, connectionName }) => ({
        provider: providerName || contactProviderName(provider || legacyProvider),
        connectionName,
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

  submit(ids, scope, id = randomUUID(), connectionId) {
    if (scope !== undefined && scope !== this.scope)
      throw fail(409, '客户库已切换，请刷新客户页面后重试');
    const connection = resolveContactConnection(this.getEnv(), connectionId);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > batchLimit ||
      ids.some((id) => typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id))
    )
      throw fail(400, '请选择 1 至 100 家客户');
    const items = [...new Set(ids)].map((id) => {
      const lead = this.directory.lead(id);
      return { id, name: lead.name, website: lead.website || '', status: 'queued' };
    });
    const job = {
      id,
      provider: connection.provider,
      providerName: connection.adapter.label,
      connectionId: connection.id,
      connectionName: connection.name,
      created_at: new Date().toISOString(),
      items,
    };
    this.write(job);
    this.wake();
    return describeJob(job);
  }

  retry(id) {
    const job = this.get(id);
    resolveContactConnection(this.getEnv(), job.connectionId, job.provider || legacyProvider);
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
    return describeJob(job);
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
        console.error('联系人查询任务未能保存：' + (error.code || 'unknown'));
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
          const { env, provider, adapter } = resolveContactConnection(
            this.getEnv(),
            job.connectionId,
            job.provider || legacyProvider,
          );
          item.provider = provider;
          this.write(job);
          const people = await adapter.search(
            env,
            { domain: host, market: lead.market },
            this.fetchImpl,
            this.gatewayRequest,
          );
          let website;
          try {
            website = await this.reviewWebsite(
              lead,
              people.map(({ name }) => name),
            );
          } catch {
            item.message = '官网暂时无法读取，联系人结果可继续核对';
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

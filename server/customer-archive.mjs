import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fieldText, mapFeishuRecord } from './feishu.mjs';
import {
  fieldValue,
  customerIdentitySource,
  customerProfileUrl,
  customerWebsite,
  encodeCustomerFields,
  resolveCustomerField,
  CUSTOMER_FIELD_ALIASES,
} from './customer-fields.mjs';
import { domainKey } from './website-identity.mjs';
import {
  acquisitionUrl,
  applyOperatorStatements,
  operatorEvidenceResolution,
  profileIdentityKey,
  subjectName,
  supportsOperatorFact,
} from './acquisition-subject.mjs';
import { checkMirrorMaintenance } from './mirror-maintenance.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
const sameFields = (record, fields) =>
  Object.entries(fields).every(
    ([name, value]) => fieldText(fieldValue(record.fields, name)) === fieldText(value),
  );

const companyName = (record) => fieldText(record.fields.公司名称 || record.fields.客户名称).trim();
const recordCustomerId = (record) => fieldText(record.fields.customer_id);
const unclearMirror = (record) =>
  fail(409, `客户「${companyName(record)}」的飞书经营主体归属不明确，请核对`);
const ownedMirror = (record) =>
  fail(409, `客户「${companyName(record)}」的飞书记录已属于另一份本地档案，请核对`);
const reportColumns = new Set(['评级依据摘要', '最近联系时间', '最近回复时间', '邮箱有效性']);
const legalKey = (value) =>
  value
    ?.normalize('NFKC')
    .toLowerCase()
    .replace(/\bltd\b/g, 'limited')
    .replace(/[^\p{L}\p{N}]+/gu, '');

function differentOperators(candidate, lead) {
  if (domainKey(lead.website) === domainKey(candidate.source_url)) return false;
  const previous = (candidate.comparisons || []).find(
    (comparison) =>
      comparison.record_id === lead.record_id &&
      domainKey(comparison.source_url) === domainKey(lead.website) &&
      [comparison.name, comparison.legal_name].some(
        (name) => subjectName(name) === subjectName(lead.name),
      ),
  );
  const priorLegal = previous?.legal_name || lead.legal_name;
  if (
    !candidate.legal_name ||
    !priorLegal ||
    (lead.legal_name && legalKey(lead.legal_name) !== legalKey(priorLegal)) ||
    legalKey(candidate.legal_name) === legalKey(priorLegal)
  )
    return false;
  const ownLegal = (facts, name, website) =>
    facts.some(
      (fact) => fact.field === 'legal_company_name' && supportsOperatorFact(fact, name, website),
    );
  return (
    ownLegal(candidate.operator_evidence || [], candidate.legal_name, candidate.source_url) &&
    ownLegal(
      previous?.evidence || JSON.parse(lead.operator_evidence || '[]'),
      priorLegal,
      lead.website,
    )
  );
}

function matchesMirrorInsert(record, fields, customerId) {
  const savedId = recordCustomerId(record);
  return fields && (!savedId || savedId === customerId) && sameFields(record, fields);
}

function firstLinkPatch(local, saved, fields) {
  const name = companyName(local);
  const conflict = (reason) =>
    fail(409, `客户「${name}」与飞书同官网记录冲突（${reason}），请核对`);
  if (!name || companyName(saved) !== name) throw conflict('公司名称');
  if (customerWebsite(local) !== customerWebsite(saved)) throw conflict('官网地址');
  const patch = {};
  const blocked = [];
  const progressTime = { 已回复: local.fields.最近回复时间, 已联系: local.fields.最近联系时间 };
  for (const [key, value] of Object.entries(fields)) {
    const current = fieldValue(saved.fields, key);
    if (fieldText(current) === fieldText(value)) continue;
    const empty = current == null || current === '' || (Array.isArray(current) && !current.length);
    if (
      (reportColumns.has(key) && empty) ||
      (key === '开发状态' && fieldText(current) === '待开发' && Number(progressTime[value]) > 0)
    )
      patch[key] = value;
    else blocked.push(key);
  }
  if (blocked.length) throw conflict(blocked.join('、'));
  return patch;
}

// Native acquisition uses local records; only this boundary knows Feishu record IDs.
export class CustomerArchive {
  constructor({ library, remote, decorate = (data) => data, isMaintaining = () => false }) {
    this.getLibrary = library;
    this.remote = remote;
    this.decorate = decorate;
    this.localFirst = true;
    this.isMaintaining = isMaintaining;
  }
  get library() {
    if (!this.currentLibrary) {
      this.currentLibrary = this.getLibrary();
      this.currentLibrary.db.function('acquisition_subject_name', subjectName);
      this.currentLibrary.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS archive_registered_operator
        ON customer_archive_sync(scope,json_extract(data,'$.acquisition.registration.key'))
        WHERE json_extract(data,'$.acquisition.registration.key') IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS archive_acquisition_owner
        ON customer_archive_sync(scope,json_extract(data,'$.acquisition.operation_id'))
        WHERE json_extract(data,'$.acquisition.operation_id') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS archive_confirmed_acquisition ON customer_archive_sync(scope)
        WHERE json_extract(data,'$.acquisition.confirmed_at') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS acquisition_archive_sources (
          scope TEXT NOT NULL, record_id TEXT NOT NULL, operation_id TEXT NOT NULL, data TEXT NOT NULL,
          PRIMARY KEY(scope,record_id,operation_id)
        ); CREATE INDEX IF NOT EXISTS acquisition_source_content ON acquisition_archive_sources
          (scope,json_extract(data,'$.content_key')) WHERE json_extract(data,'$.content_key') IS NOT NULL;`);
    }
    return this.currentLibrary;
  }
  entries() {
    return this.library.db
      .prepare('SELECT data FROM customer_archive_sync WHERE scope=?')
      .all(this.library.scope)
      .map((row) => JSON.parse(row.data));
  }
  entry(id) {
    const row = this.library.db
      .prepare('SELECT data FROM customer_archive_sync WHERE scope=? AND record_id=?')
      .get(this.library.scope, id);
    return row ? JSON.parse(row.data) : null;
  }
  put(entry) {
    this.library.db
      .prepare(
        `INSERT INTO customer_archive_sync VALUES(?,?,?)
        ON CONFLICT(scope,record_id) DO UPDATE SET data=excluded.data`,
      )
      .run(this.library.scope, entry.record.record_id, JSON.stringify(entry));
  }
  assertOpen() {
    if (this.closed) throw fail(503, '客户档案正在关闭');
  }
  fields() {
    // The local dossier keeps its complete fields even when the report has fewer columns.
    return [
      ...Object.values(CUSTOMER_FIELD_ALIASES)
        .filter((name) => name !== '初评结果')
        .map((field_name) => ({ field_name, type: 1 })),
      ...['联系人', '邮箱', '电话', '画像JSON', '评级依据', '主要供货机会', '待确认事项'].map(
        (field_name) => ({ field_name, type: 1 }),
      ),
      { field_name: '初评结果', type: 3 },
      { field_name: '最近研究时间', type: 5 },
    ];
  }
  async records() {
    this.assertOpen();
    const entries = new Map(this.entries().map((entry) => [entry.record.record_id, entry.record]));
    return this.library.snapshot(true).leads.map(
      (lead) =>
        entries.get(lead.id) || {
          record_id: lead.id,
          fields: lead.fields,
          created_time: lead.createdAt,
        },
    );
  }
  async record(id) {
    this.assertOpen();
    const { lead } = this.library.localDetail(id, { withMetadata: false });
    return (
      this.entry(id)?.record || { record_id: id, fields: lead.fields, created_time: lead.createdAt }
    );
  }
  persist(id) {
    const entry = this.entry(id);
    if (entry)
      this.library.upsert(this.decorate({ leads: [mapFeishuRecord(entry.record)] }).leads[0]);
  }
  acquisitionMatch(acquisition) {
    const { record_id, conflict } = this.probeAcquisitionIdentity(acquisition);
    return record_id ? { record_id } : conflict ? { conflict } : {};
  }
  probeAcquisitionIdentity(acquisition) {
    const proofAware = acquisition.identity_resolution === operatorEvidenceResolution;
    const resolved = proofAware ? applyOperatorStatements(acquisition) : acquisition;
    const {
      source_url,
      name,
      registration,
      legal_name,
      aliases = [],
      regional_operator,
    } = resolved;
    const ambiguous = (conflict, comparators = []) => ({
      status: 'ambiguous',
      conflict,
      comparators,
    });
    const sameSubject = (record_id) => ({ status: 'same', record_id, comparators: [] });
    if (resolved.operator_conflict) return ambiguous('官网法律声明中的经营主体或登记编号证据冲突');
    const url = acquisitionUrl(source_url);
    const normalizedName = subjectName(name);
    if (registration) {
      const owner = this.library.db
        .prepare(
          `SELECT record_id,json_extract(data,'$.acquisition.name') AS name,
          json_extract(data,'$.acquisition.legal_name') AS legal_name FROM customer_archive_sync
          WHERE scope=? AND json_extract(data,'$.acquisition.registration.key')=?`,
        )
        .get(this.library.scope, registration.key);
      if (owner) {
        return subjectName((proofAware && owner.legal_name) || owner.name) === normalizedName
          ? sameSubject(owner.record_id)
          : ambiguous('相同登记编号对应不同经营法人名称，主体待核实');
      }
    }
    const names = new Set([name, ...aliases].filter(Boolean).map(subjectName).filter(Boolean));
    const lookupNames = proofAware ? [...names] : [normalizedName];
    const potential = this.library.db
      .prepare(
        `SELECT c.record_id, json_extract(c.summary,'$.name') AS name,
        json_extract(c.summary,'$.website') AS website,
        json_extract(a.data,'$.acquisition.source_url') AS source_url,
        coalesce(json_extract(a.data,'$.acquisition.legal_name'),json_extract(a.data,'$.acquisition.registration.evidence.value')) AS legal_name,
        json_extract(a.data,'$.acquisition.aliases') AS aliases,
        json_extract(a.data,'$.acquisition.registration.key') AS registration_key,
        json_extract(a.data,'$.acquisition.registration.kind') AS registration_kind,
        json_extract(a.data,'$.acquisition.operator_evidence') AS operator_evidence
      FROM lead_library_customers c LEFT JOIN customer_archive_sync a
        ON a.scope=c.scope AND a.record_id=c.record_id
      WHERE c.scope=? AND (json_extract(c.summary,'$.domain')=?
        OR acquisition_subject_name(json_extract(c.summary,'$.name')) IN (SELECT value FROM json_each(?)))`,
      )
      .all(this.library.scope, domainKey(url), JSON.stringify(lookupNames));
    const differentLegal = (lead) =>
      Boolean(legal_name && lead.legal_name && legalKey(legal_name) !== legalKey(lead.legal_name));
    // 经营主体凭第一级路径区分地区经营主体（/us 与 /uk 同域不同主体），须按整条网址逐字比对。
    const provenParent = (lead) =>
      regional_operator?.record_id === lead.record_id &&
      acquisitionUrl(regional_operator.website) === acquisitionUrl(lead.website) &&
      regional_operator.archived_name === lead.name &&
      (!lead.legal_name ||
        subjectName(regional_operator.parent) === subjectName(lead.legal_name)) &&
      subjectName(regional_operator.legal_name) === subjectName(legal_name) &&
      registration?.kind === 'identifier' &&
      registration.key === regional_operator.registration?.key &&
      Boolean(registration.registry_evidence?.snapshot_id);
    const compatible = potential.filter(
      (lead) =>
        !provenParent(lead) &&
        (!registration || !lead.registration_key) &&
        (!differentLegal(lead) || domainKey(lead.website) === domainKey(url)),
    );
    const same = compatible.filter(
      (lead) =>
        !differentLegal(lead) &&
        domainKey(lead.website) === domainKey(url) &&
        !(
          (/^\/(?:emea\/)?(?:uk|gb)(?:[/-]|$)/i.test(new URL(url).pathname) &&
            /^\/(?:americas\/)?us(?:[/-]|$)/i.test(
              new URL(acquisitionUrl(lead.source_url || lead.website)).pathname,
            )) ||
          (/^\/(?:americas\/)?us(?:[/-]|$)/i.test(new URL(url).pathname) &&
            /^\/(?:emea\/)?(?:uk|gb)(?:[/-]|$)/i.test(
              new URL(acquisitionUrl(lead.source_url || lead.website)).pathname,
            ))
        ) &&
        [lead.name, ...JSON.parse(lead.aliases || '[]')].some((value) =>
          names.has(subjectName(value)),
        ),
    );
    if (same.length === 1) return sameSubject(same[0].record_id);
    const comparators = (proofAware ? potential : compatible).filter(
      (lead) =>
        !provenParent(lead) &&
        !(proofAware && differentOperators(resolved, lead)) &&
        !(
          proofAware &&
          registration?.kind === 'identifier' &&
          lead.registration_kind === 'identifier' &&
          lead.registration_key !== registration.key &&
          domainKey(lead.website) !== domainKey(url)
        ),
    );
    if (comparators.length)
      return ambiguous(
        '同域或名称相近的既有企业缺少可区分的登记依据，主体待核实',
        comparators.map(({ record_id, name, website, legal_name }) => ({
          record_id,
          name,
          website,
          legal_name,
        })),
      );
    if (
      potential.some(
        (lead) =>
          !provenParent(lead) &&
          !proofAware &&
          subjectName(lead.name) === normalizedName &&
          (lead.registration_kind === 'registered_office' ||
            registration?.kind === 'registered_office'),
      )
    )
      return ambiguous('同名企业的登记证据或注册地址不一致，主体待核实');
    return { status: 'distinct', comparators: [] };
  }
  acquisitionWrite(operationId) {
    return this.library.db
      .prepare(
        `SELECT record_id FROM customer_archive_sync
        WHERE scope=? AND json_extract(data,'$.acquisition.operation_id')=?`,
      )
      .get(this.library.scope, operationId)?.record_id;
  }
  confirmAcquisition(id, operationId) {
    const entry = this.entry(id);
    if (entry?.acquisition?.operation_id !== operationId)
      throw fail(409, '客户档案新增归属与原操作不一致');
    if (!entry.acquisition.confirmed_at) {
      entry.acquisition.confirmed_at = new Date().toISOString();
      this.put(entry);
    }
    return {
      record_id: id,
      operation_id: operationId,
      confirmed_at: entry.acquisition.confirmed_at,
      mode: entry.acquisition.mode,
      job_id: entry.acquisition.job_id,
    };
  }
  acquisitionCaptures() {
    return this.library.db
      .prepare(
        `SELECT record_id AS customerId,
      json_extract(data,'$.acquisition.source_url') AS url,
      json_extract(data,'$.acquisition.confirmed_at') AS capturedAt,
      coalesce(json_extract(data,'$.acquisition.job_id'),'') AS jobId,
      json_extract(data,'$.acquisition.mode') AS mode
      FROM customer_archive_sync WHERE scope=? AND json_extract(data,'$.acquisition.confirmed_at') IS NOT NULL`,
      )
      .all(this.library.scope)
      .map(({ url, ...row }) => ({ ...row, domain: domainKey(url) }));
  }
  acquisitionObservationPatch(id, fields, priorFields) {
    priorFields ??=
      (this.entry(id)?.record || this.library.localDetail(id, { withMetadata: false }).lead)
        .fields || {};
    const patch = {};
    const definitions = Object.keys(priorFields).map((field_name) => ({ field_name }));
    const storedKey = (name) => resolveCustomerField(definitions, name) || name;
    for (const key of ['国家', '主营产品偏好', '服务地区', '客户行业画像', '详细地址']) {
      const previousValue = fieldText(fieldValue(priorFields, key));
      if (
        (!previousValue || (key === '国家' && previousValue === '待核实')) &&
        fields[key] &&
        fields[key] !== previousValue
      )
        patch[storedKey(key)] = fields[key];
    }
    if (fields['相关产品']) {
      const old = fieldText(fieldValue(priorFields, '相关产品'));
      const products = [
        ...new Set([...old.split('\n'), ...fields['相关产品'].split('\n')].filter(Boolean)),
      ].join('\n');
      if (products !== old) patch[storedKey('相关产品')] = products;
    }
    return patch;
  }
  observeAcquisition(id, operationId, source, fields = {}) {
    const entry = this.entry(id);
    // Fill new evidence without changing the original owner, website or manually maintained values.
    const previous = entry?.record || this.library.localDetail(id, { withMetadata: false }).lead;
    const priorFields = previous.fields || {};
    const patch = this.acquisitionObservationPatch(id, fields, priorFields);
    const strengthen = entry?.acquisition && !entry.acquisition.registration && source.registration;
    const operatorEvidence =
      source.identity_resolution === operatorEvidenceResolution &&
      entry?.acquisition &&
      !entry.acquisition.legal_name &&
      source.legal_name &&
      (source.operator_evidence || []).filter(
        (fact) =>
          fact.field === 'legal_company_name' &&
          supportsOperatorFact(fact, source.legal_name, source.source_url),
      );
    if (Object.keys(patch).length || strengthen || operatorEvidence?.length) {
      const record = {
        ...(entry?.record || { record_id: id, created_time: previous.createdAt }),
        fields: { ...priorFields, ...patch },
      };
      const mirror = {
        ...entry,
        record,
        ...(strengthen || operatorEvidence?.length
          ? {
              acquisition: {
                ...entry.acquisition,
                ...(strengthen ? { registration: source.registration } : {}),
                legal_name: source.legal_name,
                aliases:
                  source.identity_resolution === operatorEvidenceResolution
                    ? [
                        ...new Set([
                          ...(entry.acquisition.aliases || []),
                          ...(source.aliases || []),
                        ]),
                      ]
                    : source.aliases,
                ...(operatorEvidence?.length ? { operator_evidence: operatorEvidence } : {}),
              },
            }
          : {}),
        fields: { ...entry?.fields, ...patch },
        remoteId: entry?.remoteId || (id.startsWith('local_') ? null : id),
        revision: (entry?.revision || 0) + 1,
        syncedRevision: entry?.syncedRevision || 0,
        error: '',
      };
      this.library.upsert(this.decorate({ leads: [mapFeishuRecord(record)] }).leads[0], { mirror });
    }
    this.library.db
      .prepare('INSERT OR IGNORE INTO acquisition_archive_sources VALUES(?,?,?,?)')
      .run(this.library.scope, id, operationId, JSON.stringify(source));
    const socialLink = source.social_post
      ? { path: '$.social_post.url', field: 'socialPostUrls' }
      : source.social_profile_url
        ? { path: '$.social_profile_url', field: 'socialProfileUrls' }
        : null;
    if (socialLink) {
      const rows = this.library.db
        .prepare(
          `SELECT DISTINCT json_extract(data,?) AS url
        FROM acquisition_archive_sources WHERE scope=? AND record_id=? AND json_type(data,?)='text' ORDER BY url`,
        )
        .all(socialLink.path, this.library.scope, id, socialLink.path);
      this.library.upsert({ id, [socialLink.field]: rows.map(({ url }) => url) });
    }
  }
  websiteDossiers(domain) {
    return this.library.db
      .prepare(
        "SELECT record_id AS id,json_extract(summary,'$.name') AS name,json_extract(summary,'$.website') AS website FROM lead_library_customers WHERE scope=? AND json_extract(summary,'$.domain')=? LIMIT 3",
      )
      .all(this.library.scope, domain);
  }
  acquisitionRegistration(id) {
    return this.entry(id)?.acquisition?.registration;
  }
  acquisitionSources(id) {
    return this.library.db
      .prepare(
        'SELECT data FROM acquisition_archive_sources WHERE scope=? AND record_id=? ORDER BY rowid',
      )
      .all(this.library.scope, id)
      .map(({ data }) => JSON.parse(data));
  }
  acquisitionSourcesByContent(key) {
    return this.library.db
      .prepare(
        `SELECT s.record_id, s.data FROM acquisition_archive_sources s
      JOIN customer_archive_sync a ON a.scope=s.scope AND a.record_id=s.record_id
      WHERE s.scope=? AND json_extract(s.data,'$.content_key')=?
      AND json_extract(a.data,'$.acquisition.confirmed_at') IS NOT NULL
      ORDER BY s.rowid LIMIT 8`,
      )
      .all(this.library.scope, key)
      .map(({ record_id, data }) => ({ record_id, ...JSON.parse(data) }));
  }
  async write(action, fields, recordId, clientToken, acquisition) {
    this.assertOpen();
    if (
      !['insert', 'update'].includes(action) ||
      !fields ||
      typeof fields !== 'object' ||
      Array.isArray(fields)
    )
      throw fail(400, '客户档案写入参数无效');
    if (action === 'insert' && !clientToken) throw fail(400, '新增客户需要稳定操作编号');
    if (acquisition?.identity_resolution === operatorEvidenceResolution)
      acquisition = applyOperatorStatements(acquisition);
    const id =
      action === 'insert'
        ? 'local_' + createHash('sha256').update(clientToken).digest('hex').slice(0, 40)
        : recordId;
    const prior = this.entry(id);
    const old = action === 'update' ? await this.record(id) : prior?.record;
    const record = {
      record_id: id,
      created_time: old?.created_time || Date.now(),
      fields: { ...old?.fields, ...fields },
    };
    const domain = domainKey(customerWebsite(record));
    const profileIdentity = customerIdentitySource(record.fields) === 'profile';
    if (action === 'insert' && !fieldText(record.fields.公司名称 || record.fields.客户名称).trim())
      throw fail(400, '客户档案缺少公司名称');
    if (action === 'insert' && !profileIdentity && !domain) throw fail(400, '客户档案缺少有效官网');
    if (action === 'insert' && profileIdentity && !customerProfileUrl(record.fields))
      throw fail(400, '客户档案缺少档案主页链接');
    if (action === 'insert' && acquisition) {
      if (acquisition.operation_id && prior?.acquisition?.operation_id === acquisition.operation_id)
        return old;
      const match = this.acquisitionMatch(acquisition);
      if (match.record_id) return { record_id: match.record_id, acquisition_duplicate: true };
      if (match.conflict) return { acquisition_conflict: match.conflict };
    }
    if (
      action === 'insert' &&
      !acquisition &&
      this.library.snapshot().leads.some((lead) => {
        if (lead.id === id) return false;
        return profileIdentity
          ? profileIdentityKey(lead.name, lead.market) ===
              profileIdentityKey(companyName(record), fieldText(fieldValue(record.fields, '国家')))
          : domainKey(lead.website) === domain;
      })
    )
      throw fail(
        409,
        profileIdentity
          ? '相同名称与国家的档案身份客户已存在'
          : '相同官网的客户已存在，请核对原档案',
      );
    const entry = {
      ...prior,
      record,
      remoteId: prior?.remoteId || (action === 'update' && !id.startsWith('local_') ? id : null),
      clientToken: prior?.clientToken || clientToken,
      fields: { ...prior?.fields, ...fields },
      revision: (prior?.revision || 0) + 1,
      syncedRevision: prior?.syncedRevision || 0,
      error: '',
      ...(acquisition ? { acquisition } : {}),
    };
    const lead = this.decorate({ leads: [mapFeishuRecord(record)] }).leads[0];
    try {
      this.library.upsert(lead, { mirror: entry });
    } catch (error) {
      if (action === 'insert' && acquisition && error.errcode === 2067) {
        const owner = this.acquisitionWrite(acquisition.operation_id);
        if (owner) return this.record(owner);
        const match = this.acquisitionMatch(acquisition);
        if (match.record_id) return { record_id: match.record_id, acquisition_duplicate: true };
        if (match.conflict) return { acquisition_conflict: match.conflict };
      }
      throw error;
    }
    return record;
  }
  remoteId(id) {
    return this.entry(id)?.remoteId || (id.startsWith('local_') ? null : id);
  }
  mirrorOwner(remoteId, id) {
    return this.library.db
      .prepare(
        `SELECT NULL AS registration_key FROM lead_library_customers WHERE scope=? AND record_id=?
        UNION ALL SELECT json_extract(data, '$.acquisition.registration.key') FROM customer_archive_sync
        WHERE scope=? AND json_extract(data, '$.remoteId')=? AND record_id<>? LIMIT 1`,
      )
      .get(this.library.scope, remoteId, this.library.scope, remoteId, id);
  }
  registeredMirror(queued, records, customerId) {
    const registration = queued.acquisition.registration.key;
    const stableMatches = records.filter((record) => recordCustomerId(record) === customerId);
    if (stableMatches.length > 1) throw unclearMirror(queued.record);
    if (stableMatches.length === 1) return stableMatches[0];
    const website = acquisitionUrl(customerWebsite(queued.record));
    const candidates = records.filter((record) => {
      if (acquisitionUrl(customerWebsite(record)) !== website) return false;
      const owner = this.mirrorOwner(record.record_id, queued.record.record_id);
      return !owner?.registration_key || owner.registration_key === registration;
    });
    if (
      candidates.length === 1 &&
      matchesMirrorInsert(candidates[0], queued.mirrorInsert, customerId)
    )
      return candidates[0];
    if (candidates.length) throw unclearMirror(queued.record);
    return null;
  }
  sync() {
    if (this.closed) return Promise.resolve();
    if (this.syncing) return this.syncing;
    this.syncing = this.synchronize().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }
  async synchronize() {
    let definitions;
    const pending = this.entries().filter((entry) => entry.revision > entry.syncedRevision);
    for (const [index, queued] of pending.entries()) {
      if (index % 8 === 0) await delay(15);
      checkMirrorMaintenance(this.isMaintaining);
      const id = queued.record.record_id;
      let insertingRegisteredMirror = false;
      try {
        definitions ??= await this.remote.fields();
        const projected = Object.fromEntries(
          Object.entries(queued.fields).filter(([name]) => resolveCustomerField(definitions, name)),
        );
        const fields = encodeCustomerFields(projected, definitions);
        const registration = queued.acquisition?.registration?.key;
        const customerId = registration && `web_${registration}`;
        let remoteId = queued.remoteId;
        if (!remoteId) {
          if (!customerWebsite(fields))
            throw fail(409, '飞书客户表缺少可写的官网字段，无法核对新增记录');
          // Reconcile every insert before creating, including responses lost across a restart.
          const records = await this.remote.records();
          if (registration) {
            if (!companyName({ fields }))
              throw fail(409, '飞书客户表缺少可写的公司名称，无法核对新增记录');
            remoteId = this.registeredMirror(queued, records, customerId)?.record_id;
          } else {
            const domain = domainKey(customerWebsite(queued.record));
            const matches = records.filter(
              (record) => domainKey(customerWebsite(record)) === domain,
            );
            if (matches.length > 1)
              throw fail(
                409,
                `客户「${companyName(queued.record)}」在飞书有多条同官网记录，请核对`,
              );
            remoteId = matches[0]?.record_id;
          }
        }
        let saved = remoteId ? await this.remote.record(remoteId) : null;
        if (
          saved &&
          domainKey(customerWebsite(queued.record)) &&
          domainKey(customerWebsite(saved)) !== domainKey(customerWebsite(queued.record))
        )
          throw fail(409, '飞书客户官网已变更，本地档案已保留，请核对客户身份');
        let patch = fields;
        if (!queued.remoteId && remoteId) {
          if (saved?.record_id !== remoteId) throw fail(409, '飞书候选记录已不存在，请重新核对');
          if (this.mirrorOwner(remoteId, id)) throw ownedMirror(queued.record);
          if (registration && matchesMirrorInsert(saved, queued.mirrorInsert, customerId)) {
            this.put({ ...this.entry(id), remoteId });
          } else {
            if (registration && recordCustomerId(saved) !== customerId)
              throw unclearMirror(queued.record);
            patch = firstLinkPatch(queued.record, saved, fields);
          }
        }
        if (!saved || !sameFields(saved, fields)) {
          if (registration && !remoteId) {
            if (queued.mirrorInsert)
              throw fail(409, `客户「${companyName(queued.record)}」的飞书新增结果待核对`);
            // Preserve the projected insert so a compact T2 row can be verified after a lost reply.
            this.put({ ...this.entry(id), mirrorInsert: fields });
            insertingRegisteredMirror = true;
          }
          const written = await this.remote.write(
            remoteId ? 'update' : 'insert',
            patch,
            remoteId,
            queued.clientToken,
          );
          insertingRegisteredMirror = false;
          if (registration && !remoteId && this.mirrorOwner(written.record_id, id))
            throw ownedMirror(queued.record);
          remoteId = written.record_id;
          this.put({ ...this.entry(id), remoteId });
          saved = await this.remote.record(remoteId);
        }
        if (!sameFields(saved, fields)) throw fail(502, '飞书读回与本地档案不一致');
        const { mirrorInsert, ...latest } = this.entry(id);
        this.put({
          ...latest,
          remoteId,
          syncedRevision: queued.revision,
          fields: latest.revision === queued.revision ? {} : latest.fields,
          error: '',
          syncedAt: new Date().toISOString(),
        });
      } catch (error) {
        this.put({
          ...this.entry(id),
          ...(insertingRegisteredMirror && error.writeNotApplied === true
            ? { mirrorInsert: undefined }
            : {}),
          error:
            error.status === 409
              ? error.message
              : '飞书同步未完成，本地档案已保存，稍后将自动核对重试',
        });
      }
    }
  }
  close() {
    this.closed = true;
    return this.syncing;
  }
}

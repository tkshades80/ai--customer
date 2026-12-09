import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { AcquisitionHunterDispatch } from './acquisition-hunter.mjs';
import { domainKey } from './website-identity.mjs';
import { webQuotaExhausted } from './research-providers.mjs';
import {
  productiveSearch,
  regionalSearchAfter,
  searchPlan,
  unifiedExecutionVersion,
  unifiedSearchPlan,
} from './search-plan.mjs';
import { recordsBusinessMismatch, searchOutcomes } from './search-outcomes.mjs';
import { queryHistoryWindow, recentSearchHistory } from './search-query-history.mjs';
import {
  assessSearchIteration,
  canDispatchTrial,
  rewriteQueryLimit,
  trialCandidates,
  websiteSearchesForMarket,
} from './search-query-iteration.mjs';
import { exclusionConditionsKey } from './exclusion-conditions.mjs';
import { countryTarget, validateCountryScope } from './search-target.mjs';
import {
  worldwideAcquisitionCountryNames,
  countryFor,
  WORLDWIDE_COUNTRY,
} from '../src/domain/country-catalog.ts';
import { websiteAdmissionVersion } from './customer-eligibility.mjs';
import { initPlatformFilters, readPlatformFilters } from './acquisition-platforms.mjs';
import {
  acquisitionEvidenceYieldCode,
  isAcquisitionResourceBudget,
  normalizeAcquisitionResourceLimits,
} from './acquisition-budget.mjs';
import { subjectEvidenceWorkflow } from './acquisition-workflow.mjs';
import {
  discoveryUrlKey,
  identityIntegrityCode,
  identityIntegrityMessage,
  profileIdentityKey,
} from './acquisition-subject.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
// 采集失败候选的自动重试上限与重试冷却。超过上限后进入人工待核实。
// 冷却沿用官网浏览器补抓的既有站点冷却，避免同一站点被连续重试。
const COLLECTION_RETRY_CAP = 3;
const COLLECTION_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
// 待核实队列重放：不重新搜索，按已存 source_url 重走采集→研究→准入，救回存量候选。
// 每个原因设重放重试上限；超过上限仍保持待核实并标记「已重放」。
const REPLAY_RETRY_CAP = 3;
const REPLAY_LANES = [
  'collection_failed',
  'missing_evidence',
  'third_party_profile',
  'subject_conflict',
];
// 经营主体归属或身份冲突/不唯一，重放不能自动区分，须跳过留人工判断。
const SUBJECT_CONFLICT_REASON =
  /经营主体归属待核实|经营主体证据不足或存在冲突|主体身份待核实|尚未证实档案所指经营主体|尚未核实该名录经营主体|对应记录不唯一/;
// 现有来源为第三方贸易/平台/名录档案，非企业独立官网 → 档案身份路径。
const THIRD_PARTY_REASON = /第三方|非官网|平台档案|名录档案/;
function discoveryPlanKey(input, plan, platformFilters, workflowVersion) {
  try {
    return createHash('sha256')
      .update(
        JSON.stringify([
          exclusionConditionsKey(input, { legacyWorldwide: true }),
          plan,
          ...(platformFilters ? [platformFilters] : []),
          ...(workflowVersion ? [workflowVersion] : []),
        ]),
      )
      .digest('hex');
  } catch (error) {
    // A retired target can still be stopped. Its backlog must not be inherited.
    if (error.status === 400) return null;
    throw error;
  }
}
const researchUsageKeys = [
  'model_calls',
  'repeat_model_calls',
  'cache_hits',
  'input_chars',
  'input_tokens',
  'model_calls_with_input_tokens',
  'input_cached_tokens',
  'output_tokens',
  'model_calls_with_output_tokens',
  'total_tokens',
  'omitted_pages',
  'truncated_pages',
];
function knownResearchUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const valid = (key) => Number.isSafeInteger(value[key]) && value[key] >= 0;
  if (!['model_calls', 'cache_hits', 'input_chars'].every(valid)) return null;
  return Object.fromEntries(researchUsageKeys.filter(valid).map((key) => [key, value[key]]));
}

function accountUsage(job, row, raw) {
  const usage = knownResearchUsage(raw);
  if (!usage) return;
  const total = { ...job.researchUsage };
  for (const [key, value] of Object.entries(usage))
    total[key] = (total[key] || 0) + value - (row.research_usage?.[key] || 0);
  job.researchUsage = total;
  row.research_usage = usage;
}
function accountResult(job, acceptedRow, usage, processedAt, updated = false) {
  const metric = job.searchStats?.find((entry) => entry.id === acceptedRow.search_id);
  if (metric) {
    metric.researched++;
    if (job.batch) metric.lastProcessedAt = processedAt;
    const key = {
      inserted: 'inserted',
      duplicate: job.identityVersion && !updated ? 'duplicates' : 'updated',
      rejected: 'rejected',
      review: 'review',
      failed: 'failed',
      collection_failed: 'collection_failed',
    }[acceptedRow.result];
    if (key && !(key === 'inserted' && acceptedRow.inserted_new === false)) metric[key]++;
    if (acceptedRow.result === 'inserted') {
      const grade = acceptedRow.assessment?.grade;
      const bucket = ['A', 'B', 'C'].includes(grade) ? grade : 'unrated';
      metric.ratings[bucket] = (metric.ratings[bucket] || 0) + 1;
    }
  }
  accountUsage(job, acceptedRow, usage);
}

export function validateCount(value = 20) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw fail(400, '本次新增客户目标必须是大于零的安全整数');
  return value;
}
export function validateAutoFirstTouch(value = false) {
  if (typeof value !== 'boolean') throw fail(400, '自动首发开关须为布尔值');
  return value;
}
export function validateResearchBudget(value, targetCount = 20) {
  if (value === undefined) return Math.min(1600, Math.max(12, validateCount(targetCount) * 8));
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1600)
    throw fail(400, '本轮研究预算必须是 1–1600 的整数');
  return value;
}
// 待核实重放原因分流：按存量 review 行的已存字段映射到重放路径。
// - 采集失败（review_kind=collection_failed / 带重试次数 / 全部采集尝试非 ok）→ 重采集 + L0 兜底
// - 主体消歧（经营主体归属/身份冲突或不唯一）→ 跳过
// - 仅第三方页面（存 discovery_profile_url / 第三方来源）→ 档案身份
// - 其余（产品线未核实 / 正文已取得但关联未核实）→ 补抓产品页 + 新判定
export function reviewReplayLane(row) {
  if (!row || row.result !== 'review') return null;
  const attempts = Array.isArray(row.collection_attempts) ? row.collection_attempts : [];
  if (
    row.review_kind === 'collection_failed' ||
    row.retry_count != null ||
    row.collection_retry_count != null ||
    (attempts.length > 0 && attempts.every((attempt) => attempt.status && attempt.status !== 'ok'))
  )
    return 'collection_failed';
  if (SUBJECT_CONFLICT_REASON.test(row.reason || '')) return 'subject_conflict';
  if (row.discovery_profile_url && !row.target_record_id) return 'third_party_profile';
  if (THIRD_PARTY_REASON.test(row.reason || '')) return 'third_party_profile';
  return 'missing_evidence';
}
const labels = {
  target_reached: '已达到新增目标',
  research_limit: '已达到研究次数上限',
  resource_limit: '任务资源额度已用尽，已保留执行进度',
  search_quota_exhausted: '本轮可用搜索连接的额度均已用尽，已有候选已处理',
  search_limit: '已达到搜索次数上限',
  time_limit: '已达到 6 小时运行上限',
  exhausted: '当前筛选条件下的候选已处理完',
  market_failures: '本轮结束，部分国家未完成抓取',
  failed: '本轮未完成抓取',
  unavailable: '本轮数据源不可用',
  stopped: '已停止，已入库客户保留',
  interrupted: '服务中断，继续前需核对当前企业',
  checkpointed: '已保存执行进度，等待继续',
  uncertain: '执行结果待确认，已暂停，未自动重复写入',
  write_uncertain: '主库写入结果待核对，已保留原操作编号',
  paid_uncertain: '供应商请求结果待核对，已保留原请求编号',
  identity_integrity: identityIntegrityMessage,
  manual_pause: '已人工暂停，保留执行进度',
  outreach_deleted: '关联触达计划已删除，自动首发已关闭；等待人工继续获客或删除来源',
  source_deleted: '来源任务已删除，执行历史保留',
};
const interruptedReason = (job) => (job.batch ? 'checkpointed' : 'interrupted');
const activeDiscoverySource = (item) =>
  [undefined, 'web', 'directory', 'social_post', 'social_profile'].includes(item?.source_kind);
const socialSourceUrl = (item) => item.social_post?.url || item.social_profile_url;
const uncertainReason = (job) => (job.batch ? 'write_uncertain' : 'uncertain');
const resourceBudget = (job) => job.resourceLimits && { jobId: job.id, limits: job.resourceLimits };
const pendingPaidRequest = (progress) =>
  progress?.requests?.some(({ status }) => ['pending', 'unknown'].includes(status));
const batchCapacity = 200;
const nextBatch = (job, reason) => ({
  number: (job.batch?.number || 0) + 1,
  insertedAtStart: job.inserted,
  searchedAtStart: job.searches,
  researchedAtStart: job.researched,
  elapsedAtStart: job.elapsedMs,
  ...(reason ? { previousBoundary: reason } : {}),
});

const executionRecordGroup = `CASE
  WHEN COALESCE(json_extract(data,'$.sourceDeletedAt'), '') <> '' THEN 'history'
  WHEN json_extract(data,'$.status') IN ('running','stopping') THEN 'running'
  WHEN json_extract(data,'$.status') = 'paused' THEN 'paused'
  ELSE 'history'
END`;
const overviewScope = "json_extract(data,'$.scope')";
const overviewPolicy = "json_extract(data,'$.countPolicy')='broad-business-v1'";
const overviewPriority =
  "CASE json_extract(data,'$.status') WHEN 'running' THEN 5 WHEN 'stopping' THEN 4 WHEN 'paused' THEN 3 WHEN 'partial' THEN 2 WHEN 'completed' THEN 1 ELSE 0 END";
const overviewCreated = "COALESCE(json_extract(data,'$.createdAt'),'')";
function executionPeriod(params, scope) {
  if (!params.has('from') && !params.has('to')) return { sql: '', values: [] };
  const start = Date.parse(params.get('from') || '');
  const end = Date.parse(params.get('to') || '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
    throw fail(400, '获客执行统计期间无效');
  return {
    sql: ` AND ${overviewScope}=? AND ${overviewPolicy} AND ${overviewCreated}>=? AND ${overviewCreated}<?`,
    values: [scope, new Date(start).toISOString(), new Date(end).toISOString()],
  };
}

const jobTimestamp =
  "COALESCE(NULLIF(json_extract(data,'$.updatedAt'),''), json_extract(data,'$.createdAt'))";
const overviewUpdated = `CASE WHEN ${jobTimestamp} GLOB '[0-9]*' THEN strftime('%Y-%m-%dT%H:%M:%fZ', ${jobTimestamp}) END`;
const overviewCard = `json_object(
        'id',id,'input',json_object('country',data -> '$.input.country','region',data -> '$.input.region',
          'market_countries',data -> '$.input.market_countries',
          'product',data -> '$.input.product','products',data -> '$.input.products','product_scope',data -> '$.input.product_scope'),
        'status',data -> '$.status','inserted',data -> '$.inserted',
        'target',data -> '$.target','updated',data -> '$.updated','pending',data -> '$.pending',
        'reason',data -> '$.reason','createdAt',data -> '$.createdAt','updatedAt',data -> '$.updatedAt'
      )`;
const executionRecordPageSize = 10;
const activeJobStatus = "json_extract(data,'$.status') IN ('running','stopping','paused')";
const runningJobStatus = "json_extract(data,'$.status') IN ('running','stopping')";
const firstTouchAuthorized = "json_extract(data,'$.input.auto_first_touch')=1";
const firstTouchProjection = `SELECT id,rowid,json_object(
  'id',id,'input',json_object('auto_follow_up',data -> '$.input.auto_follow_up'),
  'autoFirstTouchCancelled',data -> '$.autoFirstTouchCancelled',
  'autoFirstTouchPaused',data -> '$.autoFirstTouchPaused',
  'manualPaused',data -> '$.manualPaused','sourcePause',data -> '$.sourcePause',
  'outreachGeneration',data -> '$.outreachGeneration','scheduleId',data -> '$.scheduleId',
  'scope',data -> '$.scope','createdAt',data -> '$.createdAt',
  'customerIds',json((SELECT json_group_array(value ->> '$.record_id')
    FROM json_each(jobs.data, '$.rows') AS confirmed WHERE value ->> '$.stored'=1
    AND value ->> '$.profile_identity' IS NULL
    AND COALESCE(value ->> '$.record_id','') <> ''
    AND (COALESCE(value ->> '$.actual_country','') = ''
         OR json_extract(jobs.data,'$.input.country') = 'worldwide'
         OR value ->> '$.actual_country' = json_extract(jobs.data,'$.input.country')
         OR EXISTS (SELECT 1 FROM json_each(jobs.data,'$.input.market_countries') AS market
                    WHERE market.value = json_extract(confirmed.value,'$.actual_country')))))
) AS data FROM jobs`;
const interruptedReasons = [
  'interrupted',
  'uncertain',
  'checkpointed',
  'write_uncertain',
  'paid_uncertain',
];

export class BatchJobs {
  constructor({
    path = ':memory:',
    discover,
    generateSearchQueries,
    research,
    status,
    directoryFor,
    discoveryReady,
    operationProgress,
    readLeads,
    readLead,
    readAcquisitionCaptures = () => [],
    recordTargetCountry = () => {},
    now = Date.now,
    schedule = true,
    provider = 'native',
    scope = '',
    identityVersion,
    acquisitionWorkflowFor,
    assertAutomaticIdentityIntegrity = () => {},
    onOutreachChange = () => {},
    contactConnectionId = () => null,
    recoveryIntervalMs = 15000,
    isMaintaining = () => false,
  }) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, idem TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS one_active_job_per_country ON jobs(COALESCE(json_extract(data,'$.input.country'),'')) WHERE json_extract(data,'$.status') IN ('running','stopping','paused'); DROP INDEX IF EXISTS one_active_job;",
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS jobs_by_execution_group ON jobs(${executionRecordGroup})`,
    );
    // A reverse index walk preserves the existing newest-row tie break.
    this.db
      .exec(`CREATE INDEX IF NOT EXISTS jobs_overview_rank ON jobs(${overviewScope},${overviewPriority},${overviewCreated}) WHERE ${overviewPolicy};
      CREATE INDEX IF NOT EXISTS jobs_execution_period ON jobs(${overviewScope},${overviewCreated}) WHERE ${overviewPolicy};
      CREATE INDEX IF NOT EXISTS jobs_overview_updated ON jobs(${overviewScope},${overviewUpdated});
      CREATE INDEX IF NOT EXISTS jobs_overview_card ON jobs(id,${overviewScope},${overviewCard})`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS handoff_entities (
      scope TEXT NOT NULL, record_id TEXT NOT NULL, domain TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(scope,record_id), UNIQUE(scope,domain)
    ); CREATE TABLE IF NOT EXISTS handoff_baselines(scope TEXT PRIMARY KEY, created_at TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS discovery_progress (
      scope TEXT NOT NULL, provider TEXT NOT NULL, schedule_id TEXT NOT NULL, plan_key TEXT NOT NULL,
      cursor INTEGER NOT NULL, queue TEXT NOT NULL,
      PRIMARY KEY(scope,provider,schedule_id,plan_key)
    ); CREATE INDEX IF NOT EXISTS jobs_by_schedule ON jobs(json_extract(data,'$.scheduleId'))
       WHERE json_extract(data,'$.scheduleId') IS NOT NULL`);
    initPlatformFilters(this.db);
    this.discover = discover;
    this.generateSearchQueries = generateSearchQueries;
    this.research = research;
    this.remoteStatus = status;
    this.directoryFor = directoryFor;
    this.discoveryReady = discoveryReady;
    this.operationProgress = operationProgress;
    this.readLeads = readLeads;
    this.readLead = readLead;
    this.readAcquisitionCaptures = readAcquisitionCaptures;
    this.recordTargetCountry = recordTargetCountry;
    this.now = now;
    this.schedule = schedule;
    this.provider = provider;
    this.scope = scope || provider;
    this.hunterDispatch = new AcquisitionHunterDispatch(this.db, this.scope);
    this.contactConnectionId = contactConnectionId;
    this.identityVersion = identityVersion;
    this.acquisitionWorkflowFor = acquisitionWorkflowFor;
    this.assertAutomaticIdentityIntegrity = assertAutomaticIdentityIntegrity;
    this.onOutreachChange = onOutreachChange;
    this.isMaintaining = isMaintaining;
    this.working = new Set();
    this.workPromises = new Map();
    this.collecting = new Map();
    this.resuming = new Set();
    this.recoveringJobs = new Set();
    this.closed = false;
    for (const { id } of this.db
      .prepare(
        'SELECT id FROM jobs INDEXED BY one_active_job_per_country WHERE ' +
          activeJobStatus +
          ' AND ' +
          runningJobStatus +
          ' ORDER BY rowid DESC',
      )
      .all()) {
      const job = this.get(id);
      job.status = 'paused';
      job.reason = interruptedReason(job);
      job.pending = job.current ? 1 : 0;
      delete job.collectionWait;
      for (const metric of job.searchStats || [])
        if (metric.status === 'running') {
          metric.status = 'interrupted';
          metric.completedAt = new Date(this.now()).toISOString();
        }
      this.save(job);
    }
    if (this.schedule && this.provider === 'native') {
      this.recoveryTimer = setInterval(() => void this.recoverInterrupted(), recoveryIntervalMs);
      this.recoveryTimer.unref();
      void this.recoverInterrupted();
    }
  }
  save(job, { outreachControl = false } = {}) {
    const stored = this.db.prepare('SELECT data FROM jobs WHERE id=?').get(job.id);
    const latest = stored && JSON.parse(stored.data);
    if (latest?.stopRequested) {
      job.stopRequested = true;
      if (job.status === 'running') job.status = 'stopping';
    }
    // A checkpoint may finish after a newer source-control decision.
    if ((latest?.sourceControlRevision || 0) > (job.sourceControlRevision || 0)) {
      for (const key of [
        'sourceControlRevision',
        'sourceResumeRevision',
        'outreachGeneration',
        'outreachAuthorizationRevision',
        'manualPaused',
        'sourcePause',
        'sourceDeletedAt',
        'status',
        'reason',
      ])
        job[key] = latest[key];
      job.input.auto_first_touch = latest.input.auto_first_touch;
      job.input.auto_follow_up = latest.input.auto_follow_up;
      job.autoFirstTouchPaused = latest.autoFirstTouchPaused;
    }
    if (job.manualPaused && ['running', 'stopping', 'paused'].includes(job.status)) {
      job.status = 'paused';
      job.reason = job.sourcePause?.outreachPlanId ? 'outreach_deleted' : 'manual_pause';
    }
    if (job.sourceDeletedAt) {
      job.status = 'partial';
      job.reason = 'source_deleted';
    }
    // Research checkpoints must not overwrite a newer pause from the user.
    if (job.input.auto_first_touch && !outreachControl && latest) {
      job.autoFirstTouchPaused =
        latest.autoFirstTouchPaused === true || latest.autoFirstTouchPaused === 1;
      job.autoFirstTouchCancelled =
        latest.autoFirstTouchCancelled === true || latest.autoFirstTouchCancelled === 1;
    }
    job.updatedAt = new Date(this.now()).toISOString();
    this.db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(job), job.id);
    if (latest?.input?.auto_first_touch || job.input.auto_first_touch)
      this.markOutreachJobChanged(job.id);
    return job;
  }
  get(id) {
    const r = this.db.prepare('SELECT data FROM jobs WHERE id=?').get(id);
    if (!r) throw fail(404, '任务不存在');
    return JSON.parse(r.data);
  }
  list() {
    return this.db
      .prepare('SELECT data FROM jobs ORDER BY rowid DESC LIMIT 100')
      .all()
      .map((r) => JSON.parse(r.data));
  }
  countExecutionRecords(params) {
    const period = executionPeriod(params, this.scope);
    return this.db
      .prepare(`SELECT count(*) AS total FROM jobs WHERE 1=1${period.sql}`)
      .get(...period.values).total;
  }
  executionRecords(params) {
    const period = executionPeriod(params, this.scope);
    const selectedId = params.get('job');
    const selected = selectedId
      ? this.db
          .prepare(
            `SELECT rowid, ${executionRecordGroup} AS recordGroup FROM jobs WHERE id=?${period.sql}`,
          )
          .get(selectedId, ...period.values)
      : null;
    const inGroup = `FROM jobs WHERE ${executionRecordGroup}=?${period.sql}`;
    const count = this.db.prepare(`SELECT COUNT(*) AS total ${inGroup}`);
    const rows = this.db.prepare(`SELECT json_object(
      'id', id,
      'summary', json('true'),
      'input', json_object(
        'country', data -> '$.input.country',
        'region', data -> '$.input.region',
        'product', data -> '$.input.product',
        'products', data -> '$.input.products',
        'product_scope', data -> '$.input.product_scope',
        'environment_preference', data -> '$.input.environment_preference'
      ),
      'status', data -> '$.status',
      'manualPaused', data -> '$.manualPaused',
      'sourceControlRevision', data -> '$.sourceControlRevision',
      'sourceDeletedAt', data -> '$.sourceDeletedAt',
      'inserted', data -> '$.inserted',
      'target', data -> '$.target',
      'createdAt', data -> '$.createdAt',
      'updatedAt', data -> '$.updatedAt'
    ) AS record ${inGroup} ORDER BY rowid DESC LIMIT ? OFFSET ?`);
    const groups = {};
    for (const group of ['running', 'paused', 'history']) {
      const { total } = count.get(group, ...period.values);
      let page = Number(params.get(group));
      if (!Number.isSafeInteger(page) || page < 1) page = 1;
      if (selected?.recordGroup === group) {
        const newer = this.db.prepare(`SELECT COUNT(*) AS total ${inGroup} AND rowid>?`);
        page =
          Math.floor(
            newer.get(group, ...period.values, selected.rowid).total / executionRecordPageSize,
          ) + 1;
      }
      page = Math.min(page, Math.max(1, Math.ceil(total / executionRecordPageSize)));
      groups[group] = {
        total,
        page,
        items: rows
          .all(
            group,
            ...period.values,
            executionRecordPageSize,
            (page - 1) * executionRecordPageSize,
          )
          .map(({ record }) => JSON.parse(record)),
      };
    }
    return { groups, pageSize: executionRecordPageSize, selectedFound: Boolean(selected) };
  }
  async overview(schedules = []) {
    await yieldToRequests();
    // The persisted identity ledger is the source of confirmed new companies.
    // Neither the last 100 jobs nor a customer's last research time can replace it.
    const entities = this.db
      .prepare('SELECT record_id,domain,data FROM handoff_entities WHERE scope=?')
      .all(this.scope)
      .map((row) => ({ ...row, data: JSON.parse(row.data) }));
    const jobs = this.db
      .prepare(
        `SELECT (SELECT ${overviewCard} FROM jobs INDEXED BY jobs_overview_card WHERE id=ranked.id) AS summary
      FROM jobs AS ranked WHERE ${overviewScope}=? AND ${overviewPolicy}
      ORDER BY ${overviewPriority} DESC, ${overviewCreated} DESC, rowid DESC LIMIT 6`,
      )
      .all(this.scope)
      .map(({ summary }) => {
        const job = JSON.parse(summary);
        return { ...job, message: labels[job.reason] || '' };
      });
    const jobsUpdatedAt = this.db
      .prepare(
        `SELECT max(${overviewUpdated}) AS stamp
      FROM jobs WHERE ${overviewScope}=?`,
      )
      .get(this.scope).stamp;
    const legacyIds = schedules
      .filter((plan) => !plan.scope && plan.lastJobId)
      .map((plan) => plan.lastJobId);
    const legacyJobIds = legacyIds.length
      ? this.db
          .prepare(
            `SELECT jobs.id FROM json_each(?) AS refs
      CROSS JOIN jobs INDEXED BY jobs_overview_card ON jobs.id=refs.value WHERE ${overviewScope}=?`,
          )
          .all(JSON.stringify(legacyIds), this.scope)
          .map((row) => row.id)
      : [];
    const captures = entities
      .filter(
        (row) =>
          row.data.count_policy === 'broad-business-v1' &&
          Number.isFinite(Date.parse(row.data.captured_at)),
      )
      .map((row) => ({
        customerId: row.record_id,
        domain: row.domain,
        capturedAt: row.data.captured_at,
        jobId: row.data.created_job || '',
      }));
    const uniqueCaptures = new Map(captures.map((capture) => [capture.customerId, capture]));
    for (const capture of this.readAcquisitionCaptures())
      if (!uniqueCaptures.has(capture.customerId)) uniqueCaptures.set(capture.customerId, capture);
    return {
      jobs,
      jobsUpdatedAt,
      schedules,
      legacyJobIds,
      captures: [...uniqueCaptures.values()],
      scope: this.scope,
    };
  }
  get busy() {
    return this.working.size > 0 || this.resuming.size > 0;
  }
  activeJobTargets() {
    return this.db
      .prepare(
        `SELECT id, COALESCE(json_extract(data,'$.input.country'),'') AS country,
          data -> '$.input.market_countries' AS markets
        FROM jobs INDEXED BY one_active_job_per_country WHERE ${activeJobStatus} ORDER BY rowid DESC`,
      )
      .all()
      .flatMap(({ id, country, markets }) => {
        const values = markets && JSON.parse(markets);
        return (values?.length > 1 ? values : [country]).map((market) => ({ id, country: market }));
      });
  }
  activeJobs() {
    return this.db
      .prepare('SELECT data FROM jobs WHERE ' + activeJobStatus + ' ORDER BY rowid DESC')
      .all()
      .map((row) => JSON.parse(row.data));
  }
  hasRunningJobs() {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM jobs WHERE ' + activeJobStatus + ' AND ' + runningJobStatus + ' LIMIT 1',
        )
        .get(),
    );
  }
  active() {
    return this.activeJobs()[0];
  }
  connectionBlocker({ includePaused }) {
    const recovering = this.recoveringJobs.values().next().value;
    const resuming = this.resuming.values().next().value;
    const working = this.working.values().next().value ?? this.workPromises.keys().next().value;
    const runningId = recovering ?? resuming ?? working;
    const projection = `SELECT id, json_extract(data,'$.input.country') AS country,
      json_extract(data,'$.status') AS status FROM jobs`;
    const job = runningId
      ? this.db.prepare(projection + ' WHERE id=?').get(runningId)
      : this.db
          .prepare(
            projection +
              ' INDEXED BY one_active_job_per_country WHERE ' +
              activeJobStatus +
              (includePaused ? '' : ' AND ' + runningJobStatus) +
              ' ORDER BY rowid DESC LIMIT 1',
          )
          .get();
    if (!job) return;
    const state = recovering
      ? '正在核对中断请求'
      : resuming
        ? '正在恢复'
        : working && !['running', 'stopping'].includes(job.status)
          ? '仍有请求或收尾工作在途'
          : { running: '运行中', stopping: '停止中', paused: '已暂停' }[job.status];
    return `获客轮次${job.country ? ' ' + job.country : ''}（${job.id}）${state}`;
  }
  blockingJob(country) {
    const row = this.db
      .prepare(
        'SELECT data FROM jobs WHERE ' +
          activeJobStatus +
          " AND (COALESCE(json_extract(data,'$.input.country'),'')=? OR EXISTS(SELECT 1 FROM json_each(data,'$.input.market_countries') WHERE value=?)) ORDER BY rowid DESC LIMIT 1",
      )
      .get(country ?? '', country ?? '');
    return row ? JSON.parse(row.data) : undefined;
  }
  findByKey(key) {
    const row = this.db.prepare('SELECT data FROM jobs WHERE idem=?').get(key);
    return row ? JSON.parse(row.data) : null;
  }
  markOutreachJobChanged(id) {
    this.outreachChanges?.add(id);
  }
  outreachJobs() {
    if (!this.outreachRows) {
      const read = this.db.prepare(`${firstTouchProjection} WHERE ${firstTouchAuthorized}`);
      read.setReadBigInts(true);
      this.outreachRows = new Map(
        read.all().map(({ id, rowid, data }) => [id, { rowid, job: JSON.parse(data) }]),
      );
      this.outreachChanges = new Set();
    } else {
      if (!this.outreachChanges.size) return this.outreachSnapshot;
      const read = this.db.prepare(
        `${firstTouchProjection} WHERE id=? AND ${firstTouchAuthorized}`,
      );
      read.setReadBigInts(true);
      for (const id of this.outreachChanges) {
        const row = read.get(id);
        if (row) this.outreachRows.set(id, { rowid: row.rowid, job: JSON.parse(row.data) });
        else this.outreachRows.delete(id);
      }
      this.outreachChanges.clear();
    }
    this.outreachSnapshot = [...this.outreachRows.values()]
      .sort((a, b) => (a.rowid < b.rowid ? -1 : 1))
      .map(({ job }) => job);
    return this.outreachSnapshot;
  }
  controlOutreach(
    id,
    enabled,
    { sourceControlRevision, fromSchedule = false, notify = true } = {},
  ) {
    if (typeof enabled !== 'boolean') throw fail(400, '请明确选择开启或暂停自动首发');
    const job = this.get(id);
    if (job.sourceDeletedAt) throw fail(409, '来源已删除');
    if (job.scheduleId && !fromSchedule) throw fail(409, '请在所属获客计划中管理自动首发');
    if (job.autoFirstTouchCancelled) throw fail(409, '自动首发已取消，不能恢复');
    if (job.sourcePause?.outreachPlanId) {
      const revision = job.sourceControlRevision || 0;
      if (sourceControlRevision !== revision) {
        if (
          enabled &&
          job.input.auto_first_touch &&
          job.outreachAuthorizationRevision === sourceControlRevision
        )
          return job;
        throw fail(409, '来源已更新，请刷新后重新保存自动首发授权');
      }
      if (enabled && !job.input.auto_first_touch) {
        job.outreachGeneration = (job.outreachGeneration || 0) + 1;
        job.outreachAuthorizationRevision = revision;
      }
      if (!enabled || !job.input.auto_first_touch) job.input.auto_follow_up = false;
      job.input.auto_first_touch = enabled;
      job.sourceControlRevision = revision + 1;
      job.autoFirstTouchPaused = !enabled;
    } else {
      if (!job.input.auto_first_touch) throw fail(409, '该任务未授权自动首发');
      job.autoFirstTouchPaused = !validateAutoFirstTouch(enabled);
    }
    this.save(job, { outreachControl: true });
    if (notify) this.onOutreachChange();
    return job;
  }
  cancelOutreach(id, confirmed) {
    if (confirmed !== true) throw fail(400, '请确认取消本轮自动首发');
    const job = this.get(id);
    if (!job.input.auto_first_touch || job.scheduleId)
      throw fail(409, '请在所属获客计划中管理自动首发');
    if (job.autoFirstTouchCancelled) return job;
    job.autoFirstTouchCancelled = true;
    this.save(job, { outreachControl: true });
    this.onOutreachChange();
    return job;
  }
  create(input, key, { scheduleId } = {}) {
    validateCountryScope(input);
    if (!['web', 'tavily_web', undefined].includes(input.acquisition_channel))
      throw fail(400, '该获客渠道已停用');
    input = { ...input, target_count: validateCount(input.target_count) };
    validateAutoFirstTouch(input.auto_first_touch);
    validateAutoFirstTouch(input.auto_follow_up);
    const researchBudget = validateResearchBudget(input.research_budget, input.target_count);
    const resourceLimits = normalizeAcquisitionResourceLimits(input.resource_budget);
    if (typeof key !== 'string' || !/^[\w-]{8,100}$/.test(key))
      throw fail(400, '无效的 Idempotency-Key');
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const old = this.db.prepare('SELECT * FROM jobs WHERE idem=?').get(key);
    if (old) {
      if (old.hash !== hash) throw fail(409, '同一请求编号不能使用不同参数');
      return JSON.parse(old.data);
    }
    this.assertAutomaticIdentityIntegrity();
    const countries = input.market_countries?.length ? input.market_countries : [input.country];
    const multi = countries.length > 1;
    if (multi && input.target_count > batchCapacity)
      throw fail(400, '多国任务每个国家的目标必须在 1–200 家之间');
    if (countries.some((country) => this.blockingJob(country)))
      throw fail(409, '该获客范围已有未结束任务，请先继续或停止该任务');
    const executionVersion = this.identityVersion && unifiedExecutionVersion;
    const workflowVersion = !multi && executionVersion && this.acquisitionWorkflowFor?.(input);
    if (resourceLimits && workflowVersion !== subjectEvidenceWorkflow)
      throw fail(400, '资源额度适用于本版美国和澳大利亚单国网页获客任务');
    const { disabledPostPlatforms, domainRules } = readPlatformFilters(this.db);
    const activeRules = domainRules.filter(({ active }) => active);
    const platformFilters =
      disabledPostPlatforms.length || activeRules.length
        ? { disabledPostPlatforms, domainRules: activeRules }
        : undefined;
    const adaptive = Boolean(
      executionVersion &&
        this.generateSearchQueries &&
        (input.query_mode === 'auto' || !input.search_query),
    );
    const startInput = countryTarget(input, input.country);
    const { queryPlan, planKey, progress } = this.discoveryPlan(startInput, {
      adaptive,
      executionVersion,
      platformFilters,
      scheduleId,
      workflowVersion,
    });
    const queue = progress ? JSON.parse(progress.queue) : [];
    const job = {
      id: randomUUID(),
      provider: this.provider,
      scope: this.scope,
      ...(scheduleId ? { scheduleId } : {}),
      input,
      status: 'running',
      reason: '',
      createdAt: new Date(this.now()).toISOString(),
      elapsedMs: 0,
      target: input.target_count * countries.length,
      ...(multi && {
        countryResults: countries.map((country) => ({ country, status: 'queued', count: 0 })),
      }),
      queryPlan,
      ...(adaptive ? { queryGeneration: {} } : {}),
      inserted: 0,
      countPolicy: 'broad-business-v1',
      admissionVersion: websiteAdmissionVersion,
      ...(this.identityVersion ? { identityVersion: this.identityVersion } : {}),
      ...(executionVersion ? { executionVersion } : {}),
      ...(workflowVersion ? { workflowVersion } : {}),
      ...(resourceLimits ? { resourceLimits } : {}),
      ...(platformFilters ? { platformFilters } : {}),
      updated: 0,
      skipped: 0,
      rejected: 0,
      failed: 0,
      collection_failed: 0,
      pending: 0,
      searches: 0,
      researched: 0,
      review: 0,
      searchStats: [],
      cursor: progress?.cursor ?? this.historicalCursor(scheduleId, planKey, queryPlan),
      queue,
      carriedCandidates: queue.length,
      seen: queue.map((item) =>
        this.identityVersion
          ? discoveryUrlKey(item.source_url, socialSourceUrl(item) || item.discovery_profile_url)
          : item.domain,
      ),
      skippedDomains: [],
      collectionRetries: [],
      rows: [],
      current: null,
      limits: {
        research: researchBudget,
        searches: Math.max(20, Math.min(input.target_count, batchCapacity) * 3),
        timeMs: 21600000,
      },
    };
    if (multi) this.startMarket(job, job.countryResults[0]);
    if (executionVersion) job.batch = nextBatch(job);
    this.db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(job.id, key, hash, JSON.stringify(job));
    if (input.auto_first_touch) this.markOutreachJobChanged(job.id);
    this.kick(job.id);
    if (input.auto_first_touch) this.onOutreachChange();
    return job;
  }
  discoveryPlan(
    input,
    { adaptive, executionVersion, platformFilters, scheduleId, workflowVersion },
  ) {
    const queryPlan = executionVersion
      ? unifiedSearchPlan(input, platformFilters, { adaptive })
      : searchPlan(input);
    const planKey = discoveryPlanKey(input, queryPlan, platformFilters, workflowVersion);
    const progressForPlan = this.db.prepare(
      'SELECT cursor,queue FROM discovery_progress WHERE scope=? AND provider=? AND schedule_id=? AND plan_key=?',
    );
    let progress = progressForPlan.get(this.scope, this.provider, scheduleId || '', planKey);
    if (!progress && adaptive) {
      const previousPlan = unifiedSearchPlan(input, platformFilters);
      const previousKey = discoveryPlanKey(input, previousPlan, platformFilters, workflowVersion);
      const previous = progressForPlan.get(
        this.scope,
        this.provider,
        scheduleId || '',
        previousKey,
      );
      if (previous && previousPlan.length) {
        const nextIndex = previous.cursor % previousPlan.length;
        const indices = new Map(queryPlan.map(({ query }, index) => [query, index]));
        const next = previousPlan
          .slice(nextIndex)
          .concat(previousPlan.slice(0, nextIndex))
          .find(({ query }) => indices.has(query));
        progress = { ...previous, cursor: next ? indices.get(next.query) : 0 };
      }
    }
    return { queryPlan, planKey, progress };
  }
  startMarket(job, market) {
    const input = countryTarget(job.input, market.country);
    const { queryPlan, planKey, progress } = this.discoveryPlan(input, {
      adaptive: Boolean(job.queryGeneration),
      executionVersion: job.executionVersion,
      platformFilters: job.platformFilters,
      scheduleId: job.scheduleId,
    });
    const queue = progress ? JSON.parse(progress.queue) : [];
    market.status = 'running';
    delete job.nextKeyword;
    delete job.pendingMetricId;
    Object.assign(job, {
      queryPlan,
      cursor: progress?.cursor ?? this.historicalCursor(job.scheduleId, planKey, queryPlan),
      queue,
      carriedCandidates:
        (job.countryResults?.some((entry) => entry !== market && entry.status !== 'queued')
          ? job.carriedCandidates
          : 0) + queue.length,
      seen: queue.map((item) =>
        job.identityVersion
          ? discoveryUrlKey(item.source_url, socialSourceUrl(item) || item.discovery_profile_url)
          : item.domain,
      ),
      skippedDomains: [],
      searchSignatures: [],
      pendingSearch: null,
      marketStart: {
        inserted: job.inserted,
        researched: job.researched,
        searches: job.searches,
        failed: job.failed,
        elapsedMs: job.elapsedMs,
      },
      marketRecordIds: [],
    });
  }
  marketProgress(job) {
    const market = job.countryResults?.find((entry) => entry.status === 'running');
    return { market, input: countryTarget(job.input, market?.country ?? job.input.country) };
  }
  initialSearchQueries(job, input) {
    const country = countryFor(input.country);
    const now = this.now();
    const previous = this.db
      .prepare(
        `SELECT data -> '$.input' AS input, data -> '$.searchStats' AS metrics,
                data ->> '$.countPolicy' AS countPolicy
         FROM jobs WHERE ${overviewScope}=? AND ${overviewUpdated}>=? AND id<>?
         ORDER BY ${overviewUpdated} DESC`,
      )
      .iterate(job.scope, new Date(now - queryHistoryWindow).toISOString(), job.id);
    return this.generateSearchQueries(input, {
      operationId: job.id + ':search-query-initial:' + country.code,
      jobId: job.id,
      resourceBudget: resourceBudget(job),
      ...recentSearchHistory(previous, input, now),
    });
  }
  rewriteSearchQueries(job, input, rewrite) {
    return this.generateSearchQueries(input, {
      operationId:
        job.id + ':search-query-rewrite:' + countryFor(input.country).code + ':' + rewrite.round,
      jobId: job.id,
      resourceBudget: resourceBudget(job),
      feedback: rewrite.feedback,
      limit: rewriteQueryLimit,
    });
  }
  async prepareMarketQueries(job, input, checkpoint) {
    if (!job.queryGeneration || !countryFor(input.country) || job.pendingSearch || job.nextKeyword)
      return false;
    const generation = (job.queryGeneration[input.country] ||= {});
    if (!generation.initial && this.generateSearchQueries) {
      const result = await this.initialSearchQueries(job, input);
      if (!result?.deferred) generation.initial = result || { queries: [] };
      checkpoint(job);
      return true;
    }
    return this.assessMarketRewrite(job, input, checkpoint);
  }
  async assessMarketRewrite(job, input, checkpoint) {
    const generation = job.queryGeneration?.[input.country];
    if (!generation?.initial || job.pendingSearch || job.nextKeyword || !this.generateSearchQueries)
      return false;
    const searches = websiteSearchesForMarket(job, input.country);
    const rewrites = generation.rewrites || [];
    const activeRewrite = rewrites.at(-1);
    if (activeRewrite && !activeRewrite.result) {
      const result = await this.rewriteSearchQueries(job, input, activeRewrite);
      if (!result?.deferred) activeRewrite.result = result || { queries: [] };
      checkpoint(job);
      return true;
    }
    const assessment = assessSearchIteration(job, input, searches, generation.evaluatedThrough);
    if (!assessment) return false;
    generation.evaluatedThrough = assessment.through;
    if (!assessment.reason || activeRewrite?.result?.pending) return false;
    generation.rewrites = [
      ...rewrites,
      {
        round: rewrites.length + 1,
        afterSearch: searches.length,
        reason: assessment.reason,
        feedback: assessment.feedback,
      },
    ];
    checkpoint(job);
    return true;
  }
  selectTrialSearch(job, input, unusedSearch) {
    const rewrites = job.queryGeneration?.[input.country]?.rewrites;
    if (
      !rewrites?.length ||
      !canDispatchTrial(websiteSearchesForMarket(job, input.country), rewrites[0])
    )
      return;
    return rewrites.slice().reverse().flatMap(trialCandidates).find(unusedSearch);
  }
  rememberMarket(job, input) {
    const planKey =
      job.queryPlan?.length &&
      discoveryPlanKey(input, job.queryPlan, job.platformFilters, job.workflowVersion);
    if (job.scope !== this.scope || job.provider !== this.provider || !planKey) return;
    const deferred = [...(job.deferredEvidence || [])];
    for (const { item } of job.budgetDeferred || []) {
      const progress = this.operationProgress?.(item.operation_id);
      if (pendingPaidRequest(progress)) (job.pendingCandidates ||= []).push({ item, progress });
      else deferred.push(item);
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO discovery_progress
        (scope,provider,schedule_id,plan_key,cursor,queue) VALUES(?,?,?,?,?,?)`,
      )
      .run(
        job.scope,
        job.provider,
        job.scheduleId || '',
        planKey,
        Math.max(
          0,
          job.globalKeyword?.cursor ??
            job.cursor -
              ((job.nextKeyword || job.pendingSearch) &&
              !(job.nextKeyword || job.pendingSearch).searchRegion
                ? 1
                : 0),
        ),
        JSON.stringify([
          ...(job.collectionRetries || []).map(({ operation_id, job_id, ...item }) => item),
          ...deferred.map(({ operation_id, job_id, ...item }) => item),
          ...job.queue,
        ]),
      );
  }
  closeMarket(job, reason, error) {
    const { market, input } = this.marketProgress(job);
    const next = job.countryResults?.find((entry) => entry.status === 'queued');
    if (!market || !next) {
      this.finish(job, reason, error);
      return false;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.rememberMarket(job, input);
      this.setMarketResult(job, market, reason, error);
      this.startMarket(job, next);
      if (job.batch) job.batch = nextBatch(job, reason);
      this.save(job);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setMarketResult(job, market, reason, error) {
    const searches = job.searchStats.filter(
      (item) => item.country === market.country && !item.directory_id,
    );
    const failedSearch = searches.findLast(
      (item) => item.status === 'failed' || item.status === 'uncertain',
    );
    if (
      !market.count &&
      failedSearch &&
      !searches.some((item) => item.status === 'completed') &&
      ['exhausted', 'search_limit'].includes(reason)
    ) {
      market.status = failedSearch.paid_requests?.some(({ http_status }) =>
        [402, 503].includes(http_status),
      )
        ? 'unavailable'
        : 'failed';
      market.error = failedSearch.error || '该国家的搜索未完成';
      return;
    }
    if (reason === 'failed' || reason === 'unavailable') {
      market.status = reason;
      market.error = error;
    } else if (reason === 'stopped') {
      market.status = 'stopped';
      market.error = labels[reason];
    } else if (reason === 'time_limit') {
      market.status = 'failed';
      market.error = labels[reason];
    } else if (
      !market.count &&
      job.failed > job.marketStart.failed &&
      job.failed - job.marketStart.failed === job.researched - job.marketStart.researched
    ) {
      market.status = 'failed';
      market.error = '本国候选均未完成采集或研究';
    } else {
      market.status = 'completed';
      if (reason === 'research_limit' || reason === 'search_limit') market.error = labels[reason];
    }
  }
  historicalCursor(scheduleId, planKey, queryPlan) {
    if (!scheduleId) return 0;
    // Earlier releases discarded their queue, but retained the exact plan and cursor.
    const row = this.db
      .prepare(
        `SELECT json_extract(data,'$.input') AS input,
        json_extract(data,'$.queryPlan') AS plan, json_extract(data,'$.cursor') AS cursor,
        json_extract(data,'$.platformFilters') AS filters
      FROM jobs WHERE json_extract(data,'$.scope')=? AND json_extract(data,'$.provider')=?
        AND json_extract(data,'$.scheduleId')=? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(this.scope, this.provider, scheduleId);
    if (
      row?.plan !== JSON.stringify(queryPlan) ||
      !Number.isSafeInteger(row.cursor) ||
      row.cursor < 0
    )
      return 0;
    return discoveryPlanKey(JSON.parse(row.input), queryPlan, JSON.parse(row.filters)) === planKey
      ? row.cursor
      : 0;
  }
  kick(id) {
    if (this.schedule && !this.closed)
      setImmediate(() => {
        if (this.closed) return;
        if (this.isMaintaining()) {
          const j = this.get(id);
          if (j.status === 'stopping') {
            this.finish(j, 'stopped');
          } else if (j.status === 'running') {
            j.status = 'paused';
            j.reason = j.current ? uncertainReason(j) : interruptedReason(j);
            j.pending = j.current ? 1 : 0;
            this.save(j);
          }
          return;
        }
        if (this.workPromises.has(id)) return;
        const work = this.work(id)
          .catch(() => {
            if (this.closed) return;
            const j = this.get(id);
            j.status = 'paused';
            j.reason = uncertainReason(j);
            this.save(j);
          })
          .finally(() => this.workPromises.delete(id));
        this.workPromises.set(id, work);
      });
  }
  finish(job, reason, error) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { market, input } = this.marketProgress(job);
      this.rememberMarket(job, input);
      if (market) this.setMarketResult(job, market, reason, error);
      for (const entry of job.countryResults || []) {
        if (entry.status !== 'queued') continue;
        entry.status = 'stopped';
        entry.error = labels[reason];
      }
      if (
        market &&
        reason !== 'stopped' &&
        job.countryResults.some((entry) => ['failed', 'unavailable'].includes(entry.status))
      )
        reason = 'market_failures';
      if (market && reason === 'target_reached' && job.inserted < job.target) reason = 'exhausted';
      const awaiting =
        ['exhausted', 'research_limit', 'search_quota_exhausted'].includes(reason) &&
        (job.pendingCandidates?.length || job.searchStats?.some((metric) => metric.pendingQuery));
      job.reason = awaiting ? 'paid_uncertain' : reason;
      job.status = reason === 'target_reached' ? 'completed' : 'partial';
      job.completedAt = new Date(this.now()).toISOString();
      job.queue = [];
      if (!awaiting) {
        job.seen = [];
        job.skippedDomains = [];
        job.searchSignatures = [];
      }
      job.pendingSearch = null;
      job.current = null;
      delete job.resourceWait;
      delete job.deferredEvidence;
      delete job.budgetDeferred;
      delete job.yieldedForEvidence;
      delete job.collectionRetries;
      this.save(job);
      this.db.exec('COMMIT');
      return job;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  parkCandidate(job) {
    (job.pendingCandidates ||= []).push({
      item: job.current,
      progress: this.operationProgress?.(job.current.operation_id),
    });
    job.current = null;
    job.pending = 0;
    delete job.collectionWait;
  }
  hasPendingPayment(job) {
    return Boolean(
      job.pendingCandidates?.length ||
        Object.values(job.queryGeneration || {}).some(
          ({ initial, rewrites }) =>
            initial?.pending || rewrites?.some(({ result }) => result?.pending),
        ) ||
        job.searchStats?.some((metric) => metric.pendingQuery) ||
        [...(job.searchStats || []), ...job.rows].some((item) =>
          item.paid_requests?.some((r) => ['unknown', 'pending'].includes(r.status)),
        ),
    );
  }
  async auditFinishedRequests(job, { searchOnly = false } = {}) {
    const pending = (requests) =>
      requests?.some(({ status }) => ['unknown', 'pending'].includes(status));
    const operations = new Set(
      [
        ...job.searchStats
          .filter((metric) => metric.pendingQuery || pending(metric.paid_requests))
          .map((metric) => metric.discoveryRequestId),
        ...(searchOnly
          ? []
          : [
              ...job.rows
                .filter((row) => pending(row.paid_requests))
                .map((row) => row.operation_id),
              ...(job.pendingCandidates || []).map((candidate) => candidate.item.operation_id),
              ...Object.values(job.queryGeneration || {})
                .flatMap(({ initial, rewrites }) => [
                  initial,
                  ...(rewrites || []).map(({ result }) => result),
                ])
                .filter((result) => result?.pending)
                .map(({ operationId }) => operationId),
            ]),
      ].filter(Boolean),
    );
    const confirmed = new Map();
    for (const id of operations) {
      if (await this.discoveryReady(id)) {
        const progress = this.operationProgress(id);
        if (progress?.requests?.length && !pending(progress.requests)) confirmed.set(id, progress);
      }
    }
    if (!confirmed.size) throw fail(409, '供应商尚未确认原请求，未重新派发');
    const current = this.get(job.id);
    if (this.generateSearchQueries && !this.isMaintaining()) {
      for (const [country, generation] of Object.entries(current.queryGeneration || {})) {
        const input = countryTarget(current.input, country);
        if (confirmed.has(generation.initial?.operationId)) {
          const result = await this.initialSearchQueries(current, input);
          if (result && !result.deferred) generation.initial = result;
        }
        for (const rewrite of generation.rewrites || []) {
          if (!confirmed.has(rewrite.result?.operationId)) continue;
          const result = await this.rewriteSearchQueries(current, input, rewrite);
          if (result && !result.deferred) rewrite.result = result;
        }
      }
    }
    for (const metric of current.searchStats) {
      const progress = confirmed.get(metric.discoveryRequestId);
      if (!progress) continue;
      metric.paid_requests = progress.requests;
      const searches = progress.requests.filter(
        (r) => r.kind === 'web_search' && r.status === 'completed',
      );
      metric.usage =
        searches.length && searches.every((r) => Number.isFinite(r.usage?.credits))
          ? { credits: searches.reduce((sum, r) => sum + r.usage.credits, 0) }
          : null;
      metric.status = 'reconciled';
      delete metric.error;
      delete metric.pendingQuery;
    }
    for (const row of current.rows) {
      const progress = confirmed.get(row.operation_id);
      if (progress) {
        row.paid_requests = progress.requests;
        row.web_usage = progress.web_usage;
        accountUsage(current, row, progress.research_usage);
      }
    }
    current.pendingCandidates = (current.pendingCandidates || []).filter(({ item }) => {
      const progress = confirmed.get(item.operation_id);
      if (!progress) return true;
      current.rows.push({
        ...item,
        result: 'review',
        review_kind: 'missing_evidence',
        reason: '供应商已对账，任务已结束，候选尚待核实',
        paid_requests: progress.requests,
      });
      const row = current.rows.at(-1);
      row.web_usage = progress.web_usage;
      row.collection_attempts = progress.collection_attempts;
      accountResult(current, row, progress.research_usage, new Date(this.now()).toISOString());
      current.review = (current.review || 0) + 1;
      return false;
    });
    if (current.reason === 'paid_uncertain' && !this.hasPendingPayment(current))
      current.reason = 'research_limit';
    this.save(current);
    return current;
  }
  async reconcile(job) {
    if (job.queryGeneration && this.generateSearchQueries && !this.isMaintaining()) {
      let changed = false;
      for (const [country, generation] of Object.entries(job.queryGeneration)) {
        const target = countryTarget(job.input, country);
        if (generation.initial?.pending) {
          const result = await this.initialSearchQueries(job, target);
          if (result && !result.deferred) {
            generation.initial = result;
            changed = true;
          }
        }
        for (const rewrite of generation.rewrites || []) {
          if (!rewrite.result?.pending) continue;
          const result = await this.rewriteSearchQueries(job, target, rewrite);
          if (result && !result.deferred) {
            rewrite.result = result;
            changed = true;
          }
        }
      }
      if (changed) this.save(job);
    }
    if (
      job.status === 'partial' &&
      job.reason === 'paid_uncertain' &&
      !job.current &&
      !job.pendingSearch
    ) {
      for (const candidate of job.pendingCandidates || []) {
        const result = await this.remoteStatus(candidate.item.operation_id);
        if (!result?.resumeSafe && !result?.settled) continue;
        job.current = candidate.item;
        job.pendingCandidates = job.pendingCandidates.filter((item) => item !== candidate);
        this.save(job);
        return;
      }
      if (job.input.research_budget !== undefined && job.researched >= job.input.research_budget) {
        await this.auditFinishedRequests(job, { searchOnly: true });
        return;
      }
      for (const metric of job.searchStats) {
        if (!metric.pendingQuery || !(await this.discoveryReady(metric.discoveryRequestId)))
          continue;
        job.pendingSearch = metric.pendingQuery;
        job.pendingMetricId = metric.id;
        this.save(job);
        return;
      }
      throw fail(409, '供应商尚未确认原请求，未重新派发');
    }
    if (job.batch && job.pendingSearch && this.discoveryReady) {
      const metric = job.pendingMetricId
        ? job.searchStats.find((item) => item.id === job.pendingMetricId)
        : job.searchStats.at(-1);
      const id = metric?.discoveryRequestId;
      const retired =
        job.input.country === WORLDWIDE_COUNTRY &&
        !worldwideAcquisitionCountryNames.includes(job.pendingSearch.country);
      if (!id && !retired) throw fail(409, '当前搜索缺少请求编号，等待核对');
      if (id && !(await this.discoveryReady(id))) {
        metric.pendingQuery = job.pendingSearch;
        metric.paid_requests = this.operationProgress?.(id)?.requests || metric.paid_requests;
        metric.status = 'uncertain';
        job.pendingSearch = null;
        delete job.pendingMetricId;
        this.save(job);
      }
    }
    if (!job.current) return;
    const result = await this.remoteStatus(job.current.operation_id);
    if (job.batch && (result?.resumeSafe || result?.missing)) return;
    if (job.batch && result?.paidUnknown) {
      this.parkCandidate(job);
      this.save(job);
      return;
    }
    if (!result?.settled)
      throw fail(
        409,
        result?.paidUnknown ? result.reason : '尚未确认当前企业的执行结果，请稍后继续；未重复执行',
      );
    await this.accept(job, result.output);
  }
  async initializeBaseline() {
    if (this.db.prepare('SELECT 1 FROM handoff_baselines WHERE scope=?').get(this.scope)) return;
    const leads = await this.readLeads();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT 1 FROM handoff_baselines WHERE scope=?').get(this.scope)) {
        const insert = this.db.prepare('INSERT OR IGNORE INTO handoff_entities VALUES(?,?,?,?)');
        for (const lead of leads) {
          const domain = domainKey(lead.website);
          if (lead.id && domain)
            insert.run(this.scope, lead.id, domain, JSON.stringify({ baseline: true }));
        }
        this.db
          .prepare('INSERT INTO handoff_baselines VALUES(?,?)')
          .run(this.scope, new Date(this.now()).toISOString());
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  claimCapture(job, item, row, identityKey) {
    if (job.identityVersion)
      return row.capture?.operation_id === item.operation_id &&
        row.capture.record_id === row.record_id &&
        row.capture.mode === 'automatic' &&
        row.capture.job_id === job.id &&
        row.capture.confirmed_at
        ? { newRecord: true, reason: 'new_business_record' }
        : { newRecord: false, reason: 'already_in_lead_library' };
    // Count a company only once across all jobs in the customer library.
    const dedupKey = identityKey || item.domain;
    const existing = this.db
      .prepare('SELECT * FROM handoff_entities WHERE scope=? AND (record_id=? OR domain=?)')
      .all(this.scope, row.record_id, dedupKey);
    if (existing.length) return { newRecord: false, reason: 'already_in_lead_library' };
    this.db.prepare('INSERT INTO handoff_entities VALUES(?,?,?,?)').run(
      this.scope,
      row.record_id,
      dedupKey,
      JSON.stringify({
        created_job: job.id,
        created_operation: item.operation_id,
        count_policy: 'broad-business-v1',
        captured_at: new Date(this.now()).toISOString(),
      }),
    );
    return { newRecord: true, reason: 'new_business_record' };
  }
  async resume(id, { automatic = false, sourceControlRevision, resourceLimits } = {}) {
    if (this.closed) throw fail(409, '服务已关闭');
    const current = this.get(id);
    if (
      !automatic &&
      current.sourcePause?.outreachPlanId &&
      sourceControlRevision !== (current.sourceControlRevision || 0) &&
      !(
        sourceControlRevision !== undefined &&
        sourceControlRevision === current.sourceResumeRevision &&
        !current.manualPaused &&
        ['running', 'completed', 'partial'].includes(current.status)
      )
    )
      throw fail(409, '来源控制已变化，请刷新后继续');
    if (
      current.sourcePause?.outreachPlanId &&
      !current.sourceDeletedAt &&
      !current.manualPaused &&
      ['running', 'completed', 'partial'].includes(current.status)
    )
      return current;
    if (this.working.has(id) || this.resuming.has(id) || (this.recoveringJobs.size && !automatic))
      throw fail(409, '当前企业仍在处理中');
    this.resuming.add(id);
    try {
      let job = this.get(id);
      if (job.sourceDeletedAt) throw fail(409, '来源任务已删除，不能继续');
      if (automatic && job.manualPaused) return job;
      const revision = job.sourceControlRevision || 0;
      const spentSearchBudget =
        job.input.research_budget !== undefined &&
        job.researched >= job.input.research_budget &&
        !job.pendingCandidates?.length;
      const resumePending =
        job.status === 'partial' && job.reason === 'paid_uncertain' && !spentSearchBudget;
      const auditOnly =
        ['completed', 'partial'].includes(job.status) &&
        !resumePending &&
        this.hasPendingPayment(job);
      if (job.status !== 'paused' && !resumePending && !auditOnly)
        throw fail(409, '只有暂停任务或等待对账的任务可以继续');
      if (
        resumePending &&
        (job.input.market_countries?.length
          ? job.input.market_countries
          : [job.input.country]
        ).some((country) => this.blockingJob(country))
      )
        throw fail(409, '请等待该获客范围内的任务结束');
      if (job.scope !== this.scope) throw fail(409, '任务所属客户库已变化，请切回原客户库再继续');
      if (!['web', 'tavily_web', undefined].includes(job.input.acquisition_channel))
        throw fail(409, '该获客渠道已停用');
      if (job.provider !== this.provider)
        throw fail(409, '该任务由其他执行引擎创建，已停止支持，请核对历史结果');
      if (automatic && this.isMaintaining()) return job;
      if (auditOnly) return await this.auditFinishedRequests(job);
      const updatedLimits = normalizeAcquisitionResourceLimits(resourceLimits);
      const raised = new Set();
      if (
        updatedLimits &&
        (!job.resourceWait ||
          Object.entries(updatedLimits).some(
            ([lane, maximum]) =>
              job.resourceLimits?.[lane] === undefined || maximum < job.resourceLimits[lane],
          ))
      )
        throw fail(400, '仅可为额度暂停任务提高原有资源上限');
      for (const [lane, maximum] of Object.entries(updatedLimits || {}))
        if (maximum > job.resourceLimits[lane]) raised.add(lane);
      const exhaustedLanes = job.budgetDeferred?.length
        ? job.budgetDeferred.map(({ lane }) => lane)
        : [job.resourceWait?.lane];
      if (job.resourceWait && !exhaustedLanes.some((lane) => raised.has(lane)))
        throw fail(409, '请先提高已耗尽的资源额度再继续');
      this.assertAutomaticIdentityIntegrity();
      await this.reconcile(job);
      if (automatic && (this.closed || this.isMaintaining())) return job;
      job = this.get(id);
      if ((job.sourceControlRevision || 0) !== revision)
        throw fail(409, '来源控制已变化，请刷新后继续');
      // Reconcile any prior write first, then forbid new work in retired markets.
      validateCountryScope(job.input);
      if (job.input.country === WORLDWIDE_COUNTRY) {
        if (
          job.pendingSearch &&
          !worldwideAcquisitionCountryNames.includes(job.pendingSearch.country)
        ) {
          const metric = job.searchStats.at(-1);
          if (metric) {
            metric.status = 'failed';
            metric.error = '该搜索已超出当前获客范围，未再次派发';
            metric.completedAt ||= new Date(this.now()).toISOString();
          }
          job.pendingSearch = null;
        }
        if (
          job.queryPlan?.some(({ country }) => !worldwideAcquisitionCountryNames.includes(country))
        ) {
          job.queryPlan = job.batch
            ? unifiedSearchPlan(job.input, job.platformFilters, {
                adaptive: Boolean(job.queryGeneration),
              })
            : searchPlan(job.input);
          job.cursor = 0;
        }
      }
      if (resumePending && this.blockingJob(job.input.country))
        throw fail(409, '请等待该获客范围内的任务结束');
      delete job.completedAt;
      delete job.resourceWait;
      job.status = job.stopRequested ? 'stopping' : 'running';
      job.reason = '';
      if (updatedLimits) job.resourceLimits = { ...job.resourceLimits, ...updatedLimits };
      if (job.budgetDeferred?.length) {
        const ready = job.budgetDeferred.filter(({ lane }) => raised.has(lane));
        if (ready.length) {
          (job.deferredEvidence ||= []).push(...ready.map(({ item }) => item));
          job.budgetDeferred = job.budgetDeferred.filter(({ lane }) => !raised.has(lane));
        }
      }
      job.manualPaused = false;
      job.sourceResumeRevision = revision;
      job.sourceControlRevision = revision + 1;
      this.save(job, { outreachControl: true });
      if (automatic && this.isMaintaining()) {
        job.status = 'paused';
        job.reason = interruptedReason(job);
        return this.save(job);
      }
      if (job.input.auto_first_touch) this.onOutreachChange();
      this.kick(id);
      return job;
    } finally {
      this.resuming.delete(id);
    }
  }
  recoverInterrupted() {
    if (this.closed || this.recovering || this.isMaintaining()) return this.recoveryPromise;
    this.recovering = true;
    const recovery = this.resumeInterrupted()
      .catch(() => {})
      .finally(() => {
        this.recovering = false;
        if (this.recoveryPromise === recovery) this.recoveryPromise = undefined;
      });
    this.recoveryPromise = recovery;
    return recovery;
  }
  async resumeInterrupted() {
    const candidates = this.db
      .prepare(
        `SELECT id FROM jobs INDEXED BY one_active_job_per_country WHERE ${activeJobStatus}
      AND json_extract(data,'$.status')='paused'
      AND json_extract(data,'$.provider')=? AND json_extract(data,'$.scope')=?
      AND json_extract(data,'$.reason') IN (${interruptedReasons.map(() => '?').join(',')})
      ORDER BY rowid DESC`,
      )
      .all(this.provider, this.scope, ...interruptedReasons);
    const work = [];
    for (const { id } of candidates) {
      if (this.closed || this.isMaintaining()) break;
      if (this.working.has(id) || this.resuming.has(id)) continue;
      this.recoveringJobs.add(id);
      work.push(
        Promise.resolve()
          .then(() => this.resumeJob(this.get(id)))
          .catch(() => {})
          .finally(() => this.recoveringJobs.delete(id)),
      );
      await yieldToRequests();
    }
    await Promise.all(work);
  }
  async resumeJob(job) {
    if (
      this.closed ||
      this.isMaintaining() ||
      this.working.has(job.id) ||
      this.resuming.has(job.id) ||
      this.provider !== 'native' ||
      job.status !== 'paused' ||
      !interruptedReasons.includes(job.reason) ||
      job.provider !== this.provider ||
      job.scope !== this.scope
    )
      return;
    if (job.current) {
      const result = await this.remoteStatus(job.current.operation_id);
      if (this.closed || this.isMaintaining()) return;
      const latest = this.get(job.id);
      if (
        latest.status !== 'paused' ||
        latest.reason !== job.reason ||
        latest.current?.operation_id !== job.current.operation_id
      )
        return;
      if (latest.batch && (result?.resumeSafe || result?.missing || result?.paidUnknown)) {
        await this.resume(job.id, { automatic: true });
        return;
      }
      if (result?.missing === true) {
        await this.accept(latest, {
          stage: 'status',
          outcome: 'failed',
          reason: result.reason || '操作记录不存在，未重放当前企业',
        });
      } else {
        if (!result?.settled || !result.output) return;
        if (
          result.output.retryable_before_write === true &&
          result.output.outcome === 'failed' &&
          ['extract', 'research'].includes(result.output.stage) &&
          (latest.current.interruptionRetries || 0) < 1 &&
          (latest.batch
            ? latest.input.research_budget === undefined ||
              latest.researched < latest.input.research_budget
            : latest.researched < latest.limits.research)
        ) {
          latest.queue.unshift({
            ...latest.current,
            interruptionRetries: (latest.current.interruptionRetries || 0) + 1,
          });
          this.save(latest);
        }
        await this.accept(latest, result.output);
      }
    }
    if (this.closed || this.isMaintaining()) return;
    await this.resume(job.id, { automatic: true });
  }
  stop(id) {
    const j = this.get(id);
    if (j.status === 'paused' && j.current) throw fail(409, '当前写入待确认，请先核对后再停止');
    if (j.input.auto_first_touch && !j.scheduleId) {
      j.autoFirstTouchPaused = true;
      this.save(j, { outreachControl: true });
    }
    if (['running', 'stopping'].includes(j.status)) {
      j.status = 'stopping';
      if (j.batch) j.stopRequested = true;
      this.save(j);
      this.collecting.get(id)?.abort('stopped');
    } else if (j.status === 'paused') this.finish(j, 'stopped');
    if (j.input.auto_first_touch) this.onOutreachChange();
    return this.get(id);
  }
  pause(id, { outreachPlanId, reason = '人工暂停', disableFirstTouch = false } = {}) {
    const job = this.get(id);
    if (job.sourceDeletedAt) throw fail(409, '来源任务已删除');
    if (
      job.manualPaused &&
      job.sourcePause?.outreachPlanId === outreachPlanId &&
      (!disableFirstTouch || !job.input.auto_first_touch)
    )
      return job;
    job.manualPaused = true;
    if (outreachPlanId || !job.sourcePause?.outreachPlanId)
      job.sourcePause = { outreachPlanId, reason };
    job.sourceControlRevision = (job.sourceControlRevision || 0) + 1;
    if (disableFirstTouch) job.input.auto_first_touch = false;
    if (disableFirstTouch) job.autoFirstTouchPaused = true;
    this.save(job, { outreachControl: true });
    this.collecting.get(id)?.abort();
    this.onOutreachChange();
    return this.get(id);
  }
  delete(id) {
    const job = this.get(id);
    if (job.sourceDeletedAt) return job;
    job.sourceDeletedAt = new Date(this.now()).toISOString();
    job.sourceControlRevision = (job.sourceControlRevision || 0) + 1;
    job.input.auto_first_touch = false;
    job.autoFirstTouchPaused = true;
    this.save(job, { outreachControl: true });
    this.collecting.get(id)?.abort();
    this.onOutreachChange();
    return this.get(id);
  }
  recordMarketCustomer(job, customerId, country) {
    if (!customerId || !country) return;
    const market = job.countryResults?.find((entry) => entry.country === country);
    if (market?.status === 'running' && job.marketRecordIds.includes(customerId)) return;
    this.recordTargetCountry(customerId, country);
    if (market?.status === 'running') {
      job.marketRecordIds.push(customerId);
      market.count++;
    }
  }
  async accept(job, output) {
    let item = job.current;
    if (!item) return;
    const stored = this.get(job.id);
    // A settled operation can be replayed by resume/status or a stale caller.
    // Restore the saved checkpoint instead of recounting either result or usage.
    if (item.operation_id && stored.rows.some((row) => row.operation_id === item.operation_id)) {
      Object.assign(job, stored);
      return;
    }
    const resolution = job.workflowVersion && output?.subject_source;
    const resolvedDomain = resolution && domainKey(resolution.website_url);
    if (resolvedDomain && resolution.original_url === (item.source_url || null)) {
      item = {
        ...item,
        discovery_source_url: item.source_url || null,
        source_url: resolution.website_url,
        domain: resolvedDomain,
      };
    }
    const rows = output?.明细 || [];
    const profileIdentity =
      output?.identity_source === 'profile' || output?.research?.identity_source === 'profile';
    const row = profileIdentity
      ? rows.find((r) => r.record_id)
      : rows.find((r) => domainKey(r.source_url) === item.domain);
    const written =
      row?.record_id &&
      ((output?.新增 === 1 && row.result === 'inserted') ||
        (output?.更新 === 1 && row.result === 'updated'));
    let record;
    if (written) {
      const leads =
        job.identityVersion && this.readLead
          ? [await this.readLead(row.record_id)]
          : await this.readLeads();
      const records = leads.filter((lead) =>
        profileIdentity
          ? lead.id === row.record_id
          : lead.id === row.record_id && domainKey(lead.website) === item.domain,
      );
      if (records.length !== 1) throw new Error('飞书读回核验失败');
      record = records[0];
    }
    const known = output?.skipped_existing?.find((entry) => entry.domain === item.domain);
    if (written || known?.record_id) {
      const country =
        item.target_country ||
        job.searchStats?.find((entry) => entry.id === item.search_id)?.country;
      this.recordMarketCustomer(job, written ? row.record_id : known.record_id, country);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const latestBeforeAccept = this.get(job.id);
      if (
        item.operation_id &&
        latestBeforeAccept.rows.some((row) => row.operation_id === item.operation_id)
      ) {
        this.db.exec('COMMIT');
        Object.assign(job, latestBeforeAccept);
        return;
      }
      if (output?.新增 === 1 && row?.result === 'inserted' && row.record_id) {
        // A target is the number of genuinely new, deduplicated company records.
        // Handoff readiness and completeness remain detail fields, not admission gates.
        const claim = this.claimCapture(
          job,
          item,
          row,
          profileIdentity
            ? profileIdentityKey(record.name, record.market || record.customerCountry)
            : undefined,
        );
        if (claim.newRecord) job.inserted++;
        else job.skipped++;
        job.rows.push({
          ...item,
          result: claim.newRecord ? 'inserted' : 'duplicate',
          record_id: row.record_id,
          name: record.name,
          executionId: output.execution_id,
          assessment: output.assessment || null,
          handoff: output.handoff || null,
          inserted_new: claim.newRecord,
          qualification_reason: claim.reason,
          ...(row.capture ? { capture: row.capture } : {}),
        });
      } else if (output?.更新 === 1 || output?.skipped_existing_count > 0) {
        job.skipped++;
        if (output?.更新 === 1) job.updated++;
        job.rows.push({
          ...item,
          result: 'duplicate',
          record_id: row?.record_id || known?.record_id,
          reason: output.reason,
          assessment: output.assessment || null,
          handoff: output.handoff || null,
          inserted_new: false,
          qualification_reason: 'already_in_lead_library',
          ...(output.research?.company_name ? { name: output.research.company_name } : {}),
        });
      } else if (output?.outcome === 'collection_failed') {
        // 未取得有效正文的候选进入独立“采集失败”状态，带重试次数。
        // 超过重试上限前按站点冷却隔轮重试，超限后转为人工待核实。
        const retryCount = (item.collection_retry_count || 0) + 1;
        const retryable =
          !item.target_record_id &&
          !item.discovery_profile_url &&
          retryCount <= COLLECTION_RETRY_CAP;
        const row = {
          ...item,
          result: retryable ? 'collection_failed' : 'review',
          retry_count: retryCount,
          reason: output.reason,
        };
        if (retryable) job.collection_failed = (job.collection_failed || 0) + 1;
        else job.review = (job.review || 0) + 1;
        job.rows.push(row);
        if (retryable) {
          (job.collectionRetries ||= []).push({
            ...item,
            collection_retry_count: retryCount,
            retry_after: this.now() + COLLECTION_RETRY_COOLDOWN_MS,
          });
        }
      } else if (
        output?.outcome === 'review' ||
        (output?.outcome !== 'rejected' && output?.research?.review_required)
      ) {
        job.review = (job.review || 0) + 1;
        job.rows.push({
          ...item,
          result: 'review',
          reason: output.reason,
        });
      } else if (
        output?.outcome === 'rejected' ||
        (output?.research &&
          (['rejected', 'insufficient_evidence'].includes(output.research.eligibility?.status) ||
            ['product_match', 'country_match', 'customer_type_match', 'profile_match'].some((key) =>
              ['not_matched', 'unknown'].includes(output.research[key]),
            )))
      ) {
        job.rejected++;
        job.rows.push({
          ...(item.social_post
            ? { source_kind: 'social_post', social_post: item.social_post }
            : {}),
          ...(item.social_profile_url
            ? { source_kind: 'social_profile', social_profile_url: item.social_profile_url }
            : {}),
          ...(output.collection_attempts?.length
            ? {
                source_url: item.source_url,
                domain: item.domain,
                name: output.research?.company_name || item.source_title,
              }
            : {}),
          search_id: item.search_id,
          operation_id: item.operation_id,
          result: 'rejected',
          reason: output.outcome === 'rejected' ? output.reason : '不符合本次筛选条件',
        });
      } else if (output?.outcome === 'failed' && output.stage !== 'persist') {
        job.failed++;
        job.rows.push({ ...item, result: 'failed', reason: output.reason });
      } else {
        throw new Error('写入结果无法确认');
      }
      const acceptedRow = job.rows.at(-1);
      if (profileIdentity) acceptedRow.profile_identity = true;
      if (output.collection_attempts) acceptedRow.collection_attempts = output.collection_attempts;
      if (acceptedRow.result === 'collection_failed') {
        acceptedRow.review_kind = 'collection_failed';
      } else if (acceptedRow.result === 'review') {
        const attempts = output.collection_attempts || [];
        acceptedRow.review_kind =
          attempts.length && attempts.every((attempt) => attempt.status !== 'ok')
            ? 'collection_failed'
            : 'missing_evidence';
      }
      if (acceptedRow.result === 'rejected' && output.research)
        acceptedRow.business_mismatch = recordsBusinessMismatch(output.research);
      if (output.collection_gaps) acceptedRow.collection_gaps = output.collection_gaps;
      if (output.research_trace) acceptedRow.research_trace = output.research_trace;
      if (written) {
        acceptedRow.stored = true;
        const country = countryFor(output.research?.actual_country) || countryFor(record.market);
        if (country) acceptedRow.actual_country = country.name;
      }
      this.hunterDispatch.capture(job, acceptedRow, this.contactConnectionId);
      if (output.paid_requests?.length) acceptedRow.paid_requests = output.paid_requests;
      if (output.web_usage && (job.batch || output.web_usage.web_extract_calls))
        acceptedRow.web_usage = output.web_usage;
      const latest = this.get(job.id);
      job.researchUsage = latest.researchUsage;
      accountResult(
        job,
        acceptedRow,
        output?.research_usage,
        new Date(this.now()).toISOString(),
        output?.更新 === 1,
      );
      if (latest.status === 'stopping') job.status = 'stopping';
      job.current = null;
      job.pending = 0;
      delete job.collectionWait;
      this.save(job);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (job.input.auto_first_touch) this.onOutreachChange();
  }
  async work(id) {
    if (this.working.has(id)) return;
    this.working.add(id);
    let tick = this.now();
    const stamp = (j) => {
      const t = this.now();
      j.elapsedMs += Math.max(0, t - tick);
      tick = t;
    };
    const checkpoint = (j) => {
      stamp(j);
      this.save(j);
    };
    try {
      const initial = this.get(id);
      if (!initial.identityVersion) await this.initializeBaseline();
      while (true) {
        if (initial.batch) await yieldToRequests();
        const j = this.get(id);
        stamp(j);
        if (!['running', 'stopping'].includes(j.status)) {
          this.save(j);
          return;
        }
        if (!j.current && (j.inserted || 0) >= j.target) {
          this.finish(j, 'target_reached');
          return;
        }
        if (j.status === 'stopping') {
          this.finish(j, j.inserted >= j.target ? 'target_reached' : 'stopped');
          return;
        }
        this.assertAutomaticIdentityIntegrity();
        validateCountryScope(j.input);
        const { market, input } = this.marketProgress(j);
        const batch = j.executionVersion === unifiedExecutionVersion && j.batch;
        const candidateBudgetReached =
          batch && j.input.research_budget !== undefined && j.researched >= j.input.research_budget;
        const freshCandidates = !candidateBudgetReached && j.queue.length;
        if (batch && this.isMaintaining()) {
          j.status = 'paused';
          j.reason = interruptedReason(j);
          j.pending = j.current ? 1 : 0;
          checkpoint(j);
          return;
        }
        if (
          !j.current &&
          !freshCandidates &&
          !j.deferredEvidence?.length &&
          j.budgetDeferred?.length
        ) {
          j.status = 'paused';
          j.reason = 'resource_limit';
          j.resourceWait = { lane: j.budgetDeferred[0].lane };
          j.pending = j.budgetDeferred.length;
          checkpoint(j);
          return;
        }
        if (market && !j.current) {
          const start = j.marketStart;
          const limit =
            j.inserted - start.inserted >= j.input.target_count
              ? 'target_reached'
              : j.elapsedMs - start.elapsedMs >= j.limits.timeMs
                ? 'time_limit'
                : j.researched - start.researched >= j.limits.research
                  ? 'research_limit'
                  : !j.queue.length && j.searches - start.searches >= j.limits.searches
                    ? 'search_limit'
                    : '';
          if (limit) {
            if (this.closeMarket(j, limit)) continue;
            return;
          }
        } else if (batch && !j.current) {
          if (candidateBudgetReached && !j.deferredEvidence?.length) {
            this.finish(j, 'research_limit');
            return;
          }
          const boundary =
            j.elapsedMs - batch.elapsedAtStart >= j.limits.timeMs
              ? 'time_limit'
              : j.inserted - batch.insertedAtStart >= batchCapacity
                ? 'batch_capacity'
                : j.researched - batch.researchedAtStart >= j.limits.research
                  ? 'research_limit'
                  : !j.queue.length && j.searches - batch.searchedAtStart >= j.limits.searches
                    ? 'search_limit'
                    : '';
          if (boundary) {
            j.batch = nextBatch(j, boundary);
          }
        } else if (!batch && !market) {
          const limit =
            j.elapsedMs >= j.limits.timeMs
              ? 'time_limit'
              : j.researched >= j.limits.research
                ? 'research_limit'
                : !j.queue.length && j.searches >= j.limits.searches
                  ? 'search_limit'
                  : '';
          if (limit) {
            this.finish(j, limit);
            return;
          }
        }
        if (!j.current && !j.queue.length && !j.deferredEvidence?.length) {
          const exhaustedProviders = new Set();
          for (const metric of j.searchStats || []) {
            for (const receipt of metric.paid_requests || []) {
              if (
                receipt.kind === 'web_search' &&
                receipt.status === 'failed' &&
                webQuotaExhausted(receipt.provider, receipt.http_status)
              )
                exhaustedProviders.add(receipt.connection_id || receipt.provider);
            }
          }
          if (
            !j.pendingSearch &&
            exhaustedProviders.has('anysearch') &&
            exhaustedProviders.has('deepseek')
          ) {
            if (market) {
              if (this.closeMarket(j, 'unavailable', labels.search_quota_exhausted)) continue;
            } else this.finish(j, 'search_quota_exhausted');
            return;
          }
          if (await this.prepareMarketQueries(j, input, checkpoint)) continue;
          const generation = j.queryGeneration?.[input.country];
          const plan = j.queryPlan || searchPlan(input);
          j.searchSignatures ||= [];
          const unusedSearch = (candidate) => {
            if (!candidate || !activeDiscoverySource(candidate)) return;
            const signature = createHash('sha256')
              .update(
                JSON.stringify(
                  batch
                    ? j.queryGeneration
                      ? [
                          candidate.country,
                          candidate.query
                            .normalize('NFKC')
                            .trim()
                            .replace(/\s+/gu, ' ')
                            .toLowerCase(),
                        ]
                      : candidate.query
                    : [candidate, j.seen.slice(-150)],
                ),
              )
              .digest('hex');
            if (j.searchSignatures.includes(signature)) return;
            j.searchSignatures.push(signature);
            return candidate;
          };
          const cursorBeforeSearch = j.cursor;
          let search =
            j.pendingSearch ||
            j.nextKeyword ||
            j.globalKeyword?.search ||
            this.selectTrialSearch(j, input, unusedSearch) ||
            unusedSearch(
              (market && j.searchStats.at(-1)?.country !== market.country) ||
                j.searchStats.at(-1)?.iteration
                ? undefined
                : regionalSearchAfter(market ? { ...j, input } : j),
            ) ||
            generation?.initial?.queries?.find(unusedSearch) ||
            (batch && productiveSearch(j, plan, unusedSearch));
          // Revisit a query only when excluded domains have changed. This can
          // discover >100 companies without repeating an identical paid search.
          for (let i = 0; !search && i < plan.length; i++) {
            search = unusedSearch(plan[j.cursor++ % plan.length]);
          }
          if (!search) {
            if (this.closeMarket(j, 'exhausted')) continue;
            return;
          }
          if (
            j.queryGeneration &&
            input.country === WORLDWIDE_COUNTRY &&
            !j.pendingSearch &&
            !j.nextKeyword &&
            (!search.source_kind || search.source_kind === 'web')
          ) {
            const target = countryTarget(input, search.country);
            if (
              await this.prepareMarketQueries(j, target, (job) => {
                // Save the selected market while its query generation uses the model.
                job.globalKeyword ||= {
                  search,
                  cursor: j.cursor > cursorBeforeSearch ? j.cursor - 1 : j.cursor,
                };
                checkpoint(job);
              })
            )
              continue;
            delete j.globalKeyword;
            search =
              this.selectTrialSearch(j, target, unusedSearch) ||
              j.queryGeneration[target.country]?.initial?.queries?.find(unusedSearch) ||
              search;
          }
          j.searchStats ||= [];
          if (!activeDiscoverySource(search)) {
            j.pendingSearch = null;
            delete j.pendingMetricId;
            delete j.nextKeyword;
            checkpoint(j);
            continue;
          }
          if (batch && !j.pendingSearch) {
            const directory = this.directoryFor?.(input, search.country, j.searchStats);
            if (directory) {
              j.nextKeyword = search;
              search = {
                country: search.country,
                query: directory,
                source_kind: 'directory',
                directory_id: directory,
              };
            } else delete j.nextKeyword;
          }
          const previous =
            batch &&
            j.pendingSearch &&
            (j.pendingMetricId
              ? j.searchStats.find((metric) => metric.id === j.pendingMetricId)
              : j.searchStats.at(-1));
          if (!previous?.discoveryRequestId) j.searches++;
          j.pendingSearch = search;
          const metric = previous?.discoveryRequestId
            ? previous
            : {
                id: `${j.id}:search:${j.searches}`,
                query: search.query,
                ...(search.directory_id ? { directory_id: search.directory_id } : {}),
                country: search.country,
                ...(batch ? { batch: j.batch.number, language: search.language || 'en' } : {}),
                ...(search.searchRegion ? { searchRegion: search.searchRegion } : {}),
                ...(search.product ? { product: search.product } : {}),
                ...(search.iteration ? { iteration: search.iteration } : {}),
                source_kind: search.source_kind || 'web',
                family: search.family,
                ...(search.dispatchEvidence ? { dispatchEvidence: search.dispatchEvidence } : {}),
                startedAt: new Date(this.now()).toISOString(),
                status: 'running',
                discovered: 0,
                filtered: 0,
                filterReasons: {},
                filteredSources: [],
                duplicates: 0,
                queued: 0,
                researched: 0,
                inserted: 0,
                updated: 0,
                rejected: 0,
                review: 0,
                failed: 0,
                collection_failed: 0,
                ratings: { A: 0, B: 0, C: 0, unrated: 0 },
              };
          if (!previous?.discoveryRequestId) {
            if (batch && this.discoveryReady) metric.discoveryRequestId = metric.id + ':request';
            j.searchStats.push(metric);
          }
          metric.status = 'running';
          delete metric.pendingQuery;
          delete metric.error;
          checkpoint(j);
          let found;
          try {
            found = await this.discover(input, search, j.seen, {
              exhaustedProviders,
              platformFilters: j.platformFilters,
              ...(j.workflowVersion ? { workflowVersion: j.workflowVersion } : {}),
              ...(j.resourceLimits ? { resourceBudget: resourceBudget(j) } : {}),
              admissionVersion: j.admissionVersion || 'legacy',
              ...(j.identityVersion ? { identityVersion: j.identityVersion } : {}),
              ...(metric.discoveryRequestId
                ? { discoveryRequestId: metric.discoveryRequestId }
                : {}),
            });
          } catch (error) {
            if (isAcquisitionResourceBudget(error)) {
              if (this.get(id).status === 'stopping') {
                this.finish(j, 'stopped');
                return;
              }
              metric.status = 'deferred';
              j.status = 'paused';
              j.reason = 'resource_limit';
              j.resourceWait = { lane: error.lane };
              checkpoint(j);
              return;
            }
            metric.status = error.code === 'ACQUISITION_PAID_UNKNOWN' ? 'uncertain' : 'failed';
            if (error.paidRequest) metric.paid_requests = error.paidRequests || [error.paidRequest];
            metric.error =
              error.status || error.code?.startsWith('ACQUISITION_PAID')
                ? error.message
                : '本次搜索未取得结果';
            metric.completedAt = new Date(this.now()).toISOString();
            if (error.code === 'WEB_SEARCH_QUOTA_EXHAUSTED') {
              j.pendingSearch = null;
              delete j.pendingMetricId;
              if (market) {
                if (this.closeMarket(j, 'unavailable', metric.error)) continue;
              } else this.finish(j, 'search_quota_exhausted');
              return;
            }
            if (search.directory_id) {
              metric.error = '名录读取失败，本市场继续关键词搜索';
              j.pendingSearch = null;
              checkpoint(j);
              continue;
            }
            if (
              metric.discoveryRequestId &&
              ['ACQUISITION_PAID_FAILED', 'ACQUISITION_PAID_UNKNOWN'].includes(error.code)
            ) {
              if (metric.status === 'uncertain') metric.pendingQuery = search;
              j.pendingSearch = null;
              delete j.pendingMetricId;
              checkpoint(j);
              continue;
            }
            checkpoint(j);
            if (j.status === 'stopping') {
              this.finish(j, 'stopped');
              return;
            }
            if (market) {
              const unavailable =
                error.status === 503 ||
                ['COUNTRY_UNAVAILABLE', 'WEB_SEARCH_UNAVAILABLE'].includes(error.code);
              const reason = unavailable ? 'unavailable' : 'failed';
              if (this.closeMarket(j, reason, metric.error)) continue;
              return;
            }
            throw error;
          }
          if (market)
            for (const match of found.skipped_existing || [])
              this.recordMarketCustomer(j, match.record_id, market.country);
          metric.status = 'completed';
          metric.completedAt = new Date(this.now()).toISOString();
          metric.usage = found.usage || null;
          if (found.paid_requests) metric.paid_requests = found.paid_requests;
          delete j.pendingMetricId;
          j.pendingSearch = null;
          for (const c of found.review_candidates || []) {
            const socialUrl = socialSourceUrl(c);
            if (socialUrl) {
              if (j.seen.includes(socialUrl)) continue;
              j.seen.push(socialUrl);
            }
            j.review++;
            metric.review++;
            j.rows.push({
              ...c,
              result: 'review',
              search_id: metric.id,
              target_country: market?.country,
              search_query: search.query,
            });
          }
          metric.discovered =
            (found.candidates || []).length +
            (found.skipped_existing || []).length +
            (found.review_candidates || []).length +
            (found.filtered_sources || []).length;
          metric.filtered = (found.filtered_sources || []).length;
          metric.filteredSources = (found.filtered_sources || []).map((item) => ({
            domain: domainKey(item.url),
            reason: item.reason,
          }));
          for (const item of found.filtered_sources || [])
            metric.filterReasons[item.reason] = (metric.filterReasons[item.reason] || 0) + 1;
          const fresh = this.get(id);
          j.status = fresh.status;
          for (const c of found.skipped_existing || []) {
            metric.duplicates++;
            const d = j.identityVersion
              ? discoveryUrlKey(c.url, c.discovery_profile_url)
              : domainKey(c.url);
            if (d && !j.skippedDomains.includes(d)) {
              j.skippedDomains.push(d);
              j.skipped++;
              if (j.input.hunter_grades?.length && c.record_id) {
                j.rows.push({
                  result: 'duplicate',
                  domain: domainKey(c.url),
                  source_url: c.url,
                  record_id: c.record_id,
                  name: c.name || c.company_name,
                  search_id: metric.id,
                  target_country: market?.country,
                });
              }
            }
          }
          for (const c of found.candidates || []) {
            const domain = domainKey(c.source_url);
            const socialUrl = socialSourceUrl(c);
            const urlKey = j.identityVersion
              ? discoveryUrlKey(c.source_url, socialUrl || c.discovery_profile_url)
              : domain;
            const candidate =
              c.directory_id && urlKey
                ? JSON.stringify([c.directory_id, c.directory_name, urlKey])
                : j.workflowVersion && c.directory_id && c.directory_name
                  ? JSON.stringify([c.directory_id, c.directory_name])
                  : urlKey;
            if (candidate && !j.seen.includes(candidate)) {
              j.seen.push(candidate);
              if (socialUrl && !j.seen.includes(socialUrl)) j.seen.push(socialUrl);
              j.queue.push({
                ...c,
                source_kind: c.social_profile_url
                  ? 'social_profile'
                  : c.social_post
                    ? 'social_post'
                    : c.directory_id
                      ? 'directory'
                      : 'web',
                domain,
                source_url: c.source_url,
                source_title: c.source_title || '',
                search_id: metric.id,
                target_country: market?.country,
                search_query: search.query,
              });
              metric.queued++;
            } else if (domain) {
              metric.duplicates++;
            }
          }
          // Give the domains just returned by search priority in its bounded exclusion list.
          const repeated = new Set(
            (found.skipped_existing || [])
              .map((c) =>
                j.identityVersion
                  ? discoveryUrlKey(c.url, c.discovery_profile_url)
                  : domainKey(c.url),
              )
              .filter(Boolean),
          );
          if (repeated.size)
            j.seen = [...j.seen.filter((domain) => !repeated.has(domain)), ...repeated];
          checkpoint(j);
          continue;
        }
        const deferred = !j.current && (candidateBudgetReached || !j.queue.length);
        let item = j.current || (deferred ? j.deferredEvidence.shift() : j.queue.shift());
        // Restored collection retries still observe their site cooldown.
        if (!j.current && item?.retry_after && item.retry_after > this.now()) {
          (j.collectionRetries ||= []).push(item);
          item = undefined;
        }
        if (!item) {
          j.current = null;
          checkpoint(j);
          continue;
        }
        if (!activeDiscoverySource(item)) {
          j.current = null;
          checkpoint(j);
          continue;
        }
        // Keeping one operation in flight per job reserves its final slot until readback.
        if (!j.current) {
          if (deferred) j.current = item;
          else {
            j.current = {
              ...item,
              operation_id: `${j.id}-${j.researched + 1}`,
              ...(j.identityVersion ? { job_id: j.id } : {}),
            };
            j.researched++;
          }
          checkpoint(j);
        }
        const controller = batch ? new AbortController() : null;
        if (controller) this.collecting.set(id, controller);
        try {
          const output = await this.research(input, j.current, {
            admissionVersion: j.admissionVersion || 'legacy',
            ...(j.identityVersion ? { identityVersion: j.identityVersion } : {}),
            ...(j.workflowVersion
              ? { workflowVersion: j.workflowVersion, platformFilters: j.platformFilters }
              : {}),
            ...(j.resourceLimits ? { resourceBudget: resourceBudget(j) } : {}),
            ...(batch && j.workflowVersion === subjectEvidenceWorkflow
              ? {
                  yieldForEvidence: () =>
                    Boolean(
                      !candidateBudgetReached &&
                        j.queue.length &&
                        !j.yieldedForEvidence?.includes(j.current.operation_id) &&
                        !controller.signal.aborted &&
                        !pendingPaidRequest(this.operationProgress?.(j.current.operation_id)),
                    ),
                }
              : {}),
            ...(batch
              ? {
                  executionVersion: j.executionVersion,
                  isMaintaining: this.isMaintaining,
                  signal: controller.signal,
                }
              : {}),
            onCollectionQueue: (state, url) => {
              if (this.closed) return;
              const current = this.get(id);
              if (current.current?.operation_id !== j.current?.operation_id) return;
              if (state) current.collectionWait = { ...state, url };
              else delete current.collectionWait;
              this.save(current);
            },
          });
          const latest = this.get(id);
          j.status = latest.status;
          stamp(j);
          await this.accept(j, output);
        } catch (error) {
          if (error.code === acquisitionEvidenceYieldCode) {
            (j.deferredEvidence ||= []).push(j.current);
            (j.yieldedForEvidence ||= []).push(j.current.operation_id);
            j.current = null;
            j.pending = 0;
            delete j.collectionWait;
            checkpoint(j);
            continue;
          }
          if (isAcquisitionResourceBudget(error)) {
            (j.budgetDeferred ||= []).push({ item: j.current, lane: error.lane });
            j.current = null;
            j.pending = 0;
            delete j.collectionWait;
            if (this.get(id).status === 'stopping') {
              this.finish(j, 'stopped');
              return;
            }
            checkpoint(j);
            continue;
          }
          if (batch && error.code === 'ACQUISITION_PAID_UNKNOWN') {
            this.parkCandidate(j);
            checkpoint(j);
            continue;
          }
          if (error.code === 'ACQUISITION_INTERRUPTED' && this.get(id).status === 'stopping') {
            this.finish(j, 'stopped');
            return;
          }
          j.status = 'paused';
          j.reason =
            error.code === identityIntegrityCode
              ? 'identity_integrity'
              : error.code === 'ACQUISITION_INTERRUPTED'
                ? interruptedReason(j)
                : error.code === 'ACQUISITION_PAID_UNKNOWN'
                  ? 'paid_uncertain'
                  : uncertainReason(j);
          j.pending = 1;
          delete j.collectionWait;
          checkpoint(j);
          return;
        } finally {
          this.collecting.delete(id);
        }
      }
    } catch (error) {
      const j = this.get(id);
      j.status = 'paused';
      j.reason =
        error.code === identityIntegrityCode
          ? 'identity_integrity'
          : error.code === 'ACQUISITION_PAID_UNKNOWN'
            ? 'paid_uncertain'
            : j.current
              ? uncertainReason(j)
              : interruptedReason(j);
      j.pending = j.current ? 1 : 0;
      checkpoint(j);
    } finally {
      this.working.delete(id);
    }
  }
  view(job, { summary = false } = {}) {
    const coverage = job.batch && {
      countries: [...new Set(job.searchStats.map(({ country }) => country).filter(Boolean))],
      languages: [...new Set(job.searchStats.map(({ language }) => language).filter(Boolean))],
    };
    const outcomes = !summary && job.searchStats?.length ? searchOutcomes(job) : undefined;
    const searchQueryGenerations =
      !summary &&
      Object.entries(job.queryGeneration || {}).flatMap(([country, generation]) => {
        const activity = ({ queries = [], requests, usage, pending } = {}) => ({
          queryCount: queries.length,
          requests,
          usage,
          pending,
        });
        return [
          ...(generation.initial ? [{ country, round: 0, ...activity(generation.initial) }] : []),
          ...(generation.rewrites || []).map(({ round, reason, result }) => ({
            country,
            round,
            reason,
            ...activity(result),
            ...(result ? {} : { generating: true }),
          })),
        ];
      });
    return {
      ...job,
      ...(summary
        ? {
            summary: true,
            rows: [],
            queryPlan: undefined,
            searchStats: undefined,
            current: undefined,
            pendingSearch: undefined,
          }
        : {}),
      ...(outcomes
        ? {
            searchStats: job.searchStats.map((metric) => ({
              ...metric,
              outcome: outcomes.get(metric.id),
            })),
          }
        : {}),
      queryGeneration: undefined,
      globalKeyword: undefined,
      ...(searchQueryGenerations?.length ? { searchQueryGenerations } : {}),
      pendingPayment: !summary && this.hasPendingPayment(job),
      pendingCandidates: summary
        ? undefined
        : job.pendingCandidates?.map(({ item, progress }) => ({ ...item, progress })),
      deferredEvidence: undefined,
      budgetDeferred: undefined,
      yieldedForEvidence: undefined,
      collectionRetries: undefined,
      queue: undefined,
      seen: undefined,
      skippedDomains: undefined,
      searchSignatures: undefined,
      ...(job.batch
        ? {
            coverage,
            remainingTarget: Math.max(0, job.target - job.inserted),
            insertedPerHour: job.elapsedMs ? (job.inserted * 3600000) / job.elapsedMs : null,
          }
        : {}),
      message: labels[job.reason] || '正在搜索与研究客户',
      queued:
        job.queue.length + (job.deferredEvidence?.length || 0) + (job.budgetDeferred?.length || 0),
    };
  }
  // 待核实队列重放的选库范围：按任务（jobId）、按市场（country）或全库（均缺省）。
  replayJobs({ jobId, country } = {}) {
    const rows = jobId
      ? [this.db.prepare('SELECT data FROM jobs WHERE id=?').get(jobId)].filter(Boolean)
      : this.db.prepare('SELECT data FROM jobs ORDER BY rowid ASC').all();
    return rows
      .map((row) => JSON.parse(row.data))
      .filter((job) => {
        if (!country) return true;
        if (job.input?.country === country) return true;
        if (job.input?.market_countries?.includes(country)) return true;
        return Boolean(job.searchStats?.some((metric) => metric.country === country));
      });
  }
  replayCandidates({ jobId, country, lane } = {}) {
    const candidates = [];
    for (const job of this.replayJobs({ jobId, country })) {
      for (let index = 0; index < (job.rows || []).length; index++) {
        const row = job.rows[index];
        if (row?.result !== 'review' || row.replayed) continue;
        const matched = reviewReplayLane(row);
        if (!matched) continue;
        if (lane && lane !== matched) continue;
        candidates.push({ jobId: job.id, index, lane: matched });
      }
    }
    return candidates;
  }
  replaySummary({ jobId, country } = {}) {
    const resolved = new Set(['recovered', 'duplicate', 'dropped']);
    const byLane = Object.fromEntries(
      REPLAY_LANES.map((lane) => [lane, { total: 0, recovered: 0 }]),
    );
    const remaining = Object.fromEntries(REPLAY_LANES.map((lane) => [lane, 0]));
    let total = 0;
    let recovered = 0;
    for (const job of this.replayJobs({ jobId, country })) {
      for (const row of job.rows || []) {
        if (row.result !== 'review') continue;
        const lane = row.replay_lane || reviewReplayLane(row);
        if (!lane || !REPLAY_LANES.includes(lane)) continue;
        total++;
        byLane[lane].total++;
        if (row.replay_result === 'recovered') {
          recovered++;
          byLane[lane].recovered++;
          continue;
        }
        if (resolved.has(row.replay_result)) continue;
        remaining[lane]++;
      }
    }
    return {
      total,
      recovered,
      byLane: Object.fromEntries(
        REPLAY_LANES.map((lane) => [
          lane,
          {
            total: byLane[lane].total,
            recovered: byLane[lane].recovered,
            recoveryRate: byLane[lane].total ? byLane[lane].recovered / byLane[lane].total : 0,
          },
        ]),
      ),
      remaining,
    };
  }
  async replayReviews({ jobId, country, lane, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw fail(400, '重放配额必须是大于零的安全整数');
    const candidates = this.replayCandidates({ jobId, country, lane });
    let dispatched = 0;
    for (const candidate of candidates) {
      if (dispatched >= limit) break;
      const job = this.get(candidate.jobId);
      const row = job.rows[candidate.index];
      if (!row || row.result !== 'review' || row.replayed) continue;
      const currentLane = reviewReplayLane(row) || candidate.lane;
      if (currentLane === 'subject_conflict') {
        row.replay_lane = currentLane;
        row.replay_result = 'skipped';
        row.replayed = true;
        row.replayed_at = new Date(this.now()).toISOString();
        this.save(job);
        continue;
      }
      const retryCount = row.replay_retry_count || 0;
      if (retryCount >= REPLAY_RETRY_CAP) {
        row.replay_lane = currentLane;
        row.replay_retry_count = retryCount;
        row.replay_result = 'cap_exceeded';
        row.replayed = true;
        row.replayed_at = new Date(this.now()).toISOString();
        this.save(job);
        continue;
      }
      dispatched++;
      await this.#replayReviewRow(job, row, candidate.index, currentLane, retryCount);
    }
    return this.replaySummary({ jobId, country });
  }
  async #replayReviewRow(job, row, index, lane, retryCount) {
    // 旧任务的 input 可能仍带已废弃的筛选字段（服务客群/补充要求/必需条件）
    // 和手动搜索词；新版研究入口会直接拒绝。重放只按已存链接重新研究，
    // 这些旧筛选不再适用，进入研究前先行剥离，避免整行秒败。
    const stored = { ...(job.input || {}) };
    delete stored.audience;
    delete stored.preferred_requirements;
    delete stored.required_requirements;
    if (stored.query_mode !== 'auto') {
      delete stored.query_mode;
      delete stored.search_query;
    }
    const input = countryTarget(
      stored,
      row.target_country ||
        job.searchStats?.find((metric) => metric.id === row.search_id)?.country ||
        job.input.country,
    );
    // 断点续跑：操作编号按行确定性生成，崩溃后按原编号对账，不重复入库。
    const operationId =
      'replay-' +
      createHash('sha256')
        .update(JSON.stringify([this.scope, job.id, index, row.source_url]))
        .digest('hex');
    const item = {
      ...row,
      source_url: row.source_url,
      domain: row.domain || domainKey(row.source_url),
      source_title: '',
      operation_id: operationId,
      ...(this.identityVersion ? { job_id: job.id } : {}),
    };
    job.current = item;
    let output;
    try {
      output = await this.research(input, item, {
        bypassExclusion: true,
        admissionVersion: websiteAdmissionVersion,
        ...(job.identityVersion ? { identityVersion: job.identityVersion } : {}),
        ...(job.executionVersion
          ? { executionVersion: job.executionVersion, isMaintaining: this.isMaintaining }
          : {}),
        ...(job.workflowVersion
          ? { workflowVersion: job.workflowVersion, platformFilters: job.platformFilters }
          : {}),
        ...(job.resourceLimits ? { resourceBudget: resourceBudget(job) } : {}),
      });
    } catch (error) {
      const latest = this.get(job.id);
      const target = latest.rows[index];
      if (target) {
        target.replay_lane = lane;
        target.replay_retry_count = retryCount + 1;
        target.replay_result = 'error';
        target.replay_error = error.message;
        target.replayed_at = new Date(this.now()).toISOString();
        this.save(latest);
      }
      return { recovered: false, result: 'error' };
    }
    // 仍待核实或仍采集失败：不在原行外再落一条 review 行，直接累计重放次数。
    if (output?.outcome === 'review' || output?.outcome === 'collection_failed') {
      const latest = this.get(job.id);
      const target = latest.rows[index];
      if (target) {
        target.replay_lane = lane;
        target.replay_retry_count = retryCount + 1;
        target.replayed_at = new Date(this.now()).toISOString();
        if (retryCount + 1 >= REPLAY_RETRY_CAP) {
          target.replayed = true;
          target.replay_result = 'cap_exceeded';
        } else {
          target.replay_result = 'still_review';
        }
        this.save(latest);
      }
      return { recovered: false, result: output.outcome };
    }
    await this.accept(job, output);
    const latest = this.get(job.id);
    const accepted = latest.rows.at(-1);
    const target = latest.rows[index];
    const recovered =
      accepted?.result === 'inserted' && accepted?.inserted_new !== false && accepted?.stored;
    if (target) {
      target.replay_lane = lane;
      target.replay_retry_count = retryCount + 1;
      target.replayed_at = new Date(this.now()).toISOString();
      if (recovered) {
        target.replayed = true;
        target.replay_result = 'recovered';
        target.replay_record_id = accepted.record_id;
      } else if (accepted?.result === 'duplicate') {
        target.replayed = true;
        target.replay_result = 'duplicate';
      } else if (accepted?.result === 'rejected') {
        target.replayed = true;
        target.replay_result = 'dropped';
      } else if (retryCount + 1 >= REPLAY_RETRY_CAP) {
        target.replayed = true;
        target.replay_result = 'cap_exceeded';
      } else {
        target.replay_result = 'still_review';
      }
      this.save(latest);
    }
    return { recovered, result: accepted?.result || 'review' };
  }
  abortCollectors() {
    for (const controller of this.collecting.values()) controller.abort();
  }
  close() {
    if (this.closed) return this.closePromise;
    this.closed = true;
    clearInterval(this.recoveryTimer);
    this.abortCollectors();
    const pending = [this.recoveryPromise, ...this.workPromises.values()].filter(Boolean);
    if (pending.length) {
      this.closePromise = Promise.allSettled(pending).finally(() => this.db.close());
      return this.closePromise;
    }
    this.db.close();
  }
}

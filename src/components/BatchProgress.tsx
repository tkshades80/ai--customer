import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, ClipboardCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  AcquisitionJob,
  AcquisitionPaidRequest,
  AcquisitionReviewDecision,
  SearchMetric,
  WebsiteCollectionAttempt,
} from '../domain/types';
import { countryFor, WORLDWIDE_COUNTRY, WORLDWIDE_LABEL } from '../domain/country-catalog';
import { acquisitionApi } from '../services/acquisition';
import { Badge, Modal } from './ui';
import './BatchProgress.css';

const states = {
  running: '正在收录',
  stopping: '正在停止',
  paused: '已暂停 · 执行结果待确认',
  completed: '目标已完成',
  partial: '部分完成',
};
const contactLookupResults = {
  queued: '等待补查',
  skipped: '已跳过',
  failed: '补查失败',
  found: '找到候选联系人',
  no_result: '查无目标联系人',
};

const resultNames: Record<string, string> = {
  inserted: '已新增',
  duplicate: '重复或既有',
  rejected: '不符合条件',
  review: '待核实',
  failed: '失败',
};
const metricState: Record<string, string> = {
  reconciled: '供应商已对账',
  running: '处理中',
  completed: '搜索完成',
  failed: '搜索失败',
  interrupted: '服务中断',
  uncertain: '供应商请求待核对',
};
const recordedCount = (value?: number | null) => value ?? '未知';
function SearchOutcome({ outcome }: { outcome?: SearchMetric['outcome'] }) {
  if (!outcome) return null;
  const { usage } = outcome;
  return (
    <>
      <small>
        业务不匹配 {recordedCount(outcome.businessMismatch)} · 经营证据不足{' '}
        {recordedCount(outcome.missingEvidence)}
      </small>
      <small>
        官网已取得正文 {recordedCount(outcome.collectionSucceeded)} · 官网抓取失败{' '}
        {recordedCount(outcome.collectionFailed)}
      </small>
      <small>
        超时 {recordedCount(outcome.collectionTimeout)} · HTTP 403{' '}
        {recordedCount(outcome.collectionForbidden)} · 供应商失败请求{' '}
        {recordedCount(outcome.providerFailed)}
      </small>
      <details>
        <summary>实际消耗</summary>
        <small>
          搜索点数 {recordedCount(usage.searchCredits)} · 外部提取{' '}
          {recordedCount(usage.extractCalls)} 次 / {recordedCount(usage.extractCredits)} 点
        </small>
        <small>
          研究模型 {recordedCount(usage.modelCalls)} 次 · 输入{' '}
          {recordedCount(usage.modelInputTokens)} / 输出 {recordedCount(usage.modelOutputTokens)}{' '}
          token
        </small>
      </details>
    </>
  );
}
const countryStates = {
  queued: '待执行',
  running: '抓取中',
  completed: '已完成',
  failed: '抓取失败',
  unavailable: '数据源不可用',
  stopped: '未完成',
};
const beijingTime = (value: string) =>
  new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
function safeUrl(value?: string | null) {
  try {
    const url = new URL(value || '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
type ReviewRow = AcquisitionJob['rows'][number];
function needsBrowser(row: ReviewRow) {
  if (row.review_resolution?.verification_url) return row.review_resolution.verification_url;
  const blocked = row.collection_attempts?.filter(
    (a) =>
      a.failure_reason === 'human_verification' ||
      (a.http_status === 403 &&
        a.requested_url === row.source_url &&
        row.review_kind === 'collection_failed'),
  );
  return (
    blocked?.find((a) => a.requested_url === row.source_url)?.requested_url ||
    blocked?.[0]?.requested_url
  );
}
type ReviewResolution = NonNullable<ReviewRow['review_resolution']>;
const recordedReview = (resolution?: ReviewResolution) =>
  ['inserted', 'updated', 'duplicate'].includes(resolution?.status || '');
type HandoffContact = NonNullable<NonNullable<ReviewRow['handoff']>['contacts']>[number];
function HandoffContacts({ contacts = [] }: { contacts?: HandoffContact[] }) {
  const presented: { contact: HandoffContact; href: string }[] = [];
  const forms = new Map<string, { id?: string; sources: Set<string> }>();
  for (const contact of contacts) {
    const href = safeUrl(contact.source_url);
    if (!href) continue;
    if (contact.kind !== 'form') {
      presented.push({ contact, href });
      continue;
    }
    const key = contact.form_id ? new URL(href).origin + ':' + contact.form_id : 'legacy';
    const group = forms.get(key) || { id: contact.form_id, sources: new Set<string>() };
    group.sources.add(href);
    forms.set(key, group);
  }
  return (
    <>
      {presented.map(({ contact, href }, index) => (
        <small key={`${contact.kind}-${contact.value}-${index}`}>
          <a href={href} target="_blank" rel="noopener noreferrer">
            {contact.kind === 'email' ? '邮箱' : '电话'}：{contact.value}
          </a>
        </small>
      ))}
      {forms.size > 0 && (
        <details className="handoff-forms">
          <summary>业务联系表单</summary>
          {[...forms.values()].map((group, index) => (
            <div key={index}>
              <small>{group.id ? `表单编号 ${group.id}` : '来源页（未保存表单编号）'}</small>
              {[...group.sources].map((href) => (
                <small key={href}>
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {new URL(href).hostname}
                    {new URL(href).pathname}
                    {new URL(href).search}
                    {new URL(href).hash}
                  </a>
                </small>
              ))}
            </div>
          ))}
        </details>
      )}
    </>
  );
}
const collectionMethods: Record<string, string> = {
  human_browser: '人工验证后的官网正文',
  node: '官网直读',
  scrapling: '浏览器补抓',
  external: '外部提取',
  archive: '官网公开存档',
  anysearch: 'AnySearch 官网正文',
};
const collectionStatuses: Record<string, string> = {
  ok: '已取得正文',
  navigation: '用于发现证据页',
  empty: '无有效正文',
  blocked: '已拦截',
  unavailable: '暂不可用',
  deferred: '已延后',
  timeout: '超时',
  memory_limit: '已达内存上限',
  unknown: '供应商结果待核对',
  failed: '读取失败',
};
const collectionReasons: Record<string, string> = {
  manual_verification: '人工完成网页验证',
  human_verification: '官网要求人机验证',
  off_site_redirect: '跨站跳转',
  non_public_source: '非公网来源',
  missing_page_body: '补正文',
  missing_company_identity: '补主体证据',
  missing_operating_evidence: '补经营证据',
  archive_after_live_failure: '实时读取失败后查存档',
  anysearch_after_live_failure: '实时读取失败后提取官网正文',
};
const collectionWaitReasons: Record<string, string> = {
  browser_busy: '等待其他任务释放浏览器',
  low_memory: '等待可用内存恢复',
  queue_full: '浏览器队列已满',
  queue_timeout: '等待超时',
  aborted: '等待已取消',
};
const collectionFailures: Record<string, string> = {
  ...collectionWaitReasons,
  worker_crashed: '浏览器工作进程退出',
  worker_failed: '浏览器工作进程失败',
  worker_timeout: '工作进程响应超时',
  site_cooldown: '该官网连续超时或受阻，等待冷却',
  site_browser_budget: '该官网补抓预算已用尽',
  round_browser_budget: '本轮补抓预算已用尽',
  page_timeout: '单页超时',
  worker_memory_limit: '内存超限',
  worker_isolation_unavailable: '资源隔离暂不可用',
  provider_request_unknown: '外部提取结果待核对',
  provider_extract_failed: '外部提取失败',
  origin_access_denied: '官网明确拒绝访问',
  snapshot_capacity: '快照存储空间不足',
  archive_no_recent_capture: '没有近期同网址存档',
  archive_unavailable: '存档服务暂不可用',
  archive_invalid_record: '存档来源或正文校验未通过',
  anysearch_no_body: 'AnySearch 未取得正文',
  anysearch_unverified_source: 'AnySearch 正文的官网归属未核实',
  anysearch_unavailable: 'AnySearch 暂不可用',
  anysearch_quota: 'AnySearch 额度或连接受限',
};
const acquisitionStages: Record<string, string> = {
  select: '搜索或准备候选',
  extract: '采集官网',
  research: '研究及核对官网证据',
  prepare: '核对主体并准备保存',
  persist: '保存客户档案并读回',
  assessment: '保存并核对评估',
};
const paidKinds: Record<string, string> = {
  model_search_queries: '搜索词生成与改写',
  web_search: '网页搜索',
  model_social_post: '核实原帖产品介绍',
  web_extract: '外部提取',
  model_extraction: '模型取证',
  model_activity: '模型复核经营证据',
};
const searchSourceLabels = {
  web: '官网搜索',
  directory: '行业名录',
  social_post: '社媒帖子搜索',
  social_profile: '社媒企业主页搜索',
};
const paidStatuses = {
  pending: '等待应答',
  completed: '已取得应答',
  failed: '已确认失败',
  unknown: '结果待供应商核对',
};
const batchBoundaries: Record<string, string> = {
  batch_capacity: '上一批已新增 200 家',
  time_limit: '上一批运行已满 6 小时',
  research_limit: '上一批已达到研究次数上限',
  search_limit: '上一批已达到搜索次数上限',
};
const languageNames = new Intl.DisplayNames('zh-CN', { type: 'language' });
function CollectionAttempts({ attempts }: { attempts?: WebsiteCollectionAttempt[] }) {
  if (!attempts?.length) return null;
  return (
    <details>
      <summary>官网采集记录（{attempts.length}）</summary>
      {attempts.map((attempt, index) => (
        <small key={attempt.snapshot_id + index}>
          {collectionMethods[attempt.method] || attempt.method} ·{' '}
          {collectionStatuses[attempt.status] || attempt.status}
          {attempt.http_status && <> · HTTP {attempt.http_status}</>}
          {attempt.reused ? ' · 已复用' : ''}
          {collectionReasons[attempt.reason] ? ' · ' + collectionReasons[attempt.reason] : ''}
          {attempt.failure_reason && collectionFailures[attempt.failure_reason]
            ? ' · ' + collectionFailures[attempt.failure_reason]
            : ''}
          {attempt.resource_wait && (
            <>
              {' '}
              · {collectionWaitReasons[attempt.resource_wait.reason]} · 等待{' '}
              {(attempt.resource_wait.wait_ms / 1000).toFixed(1)} 秒
              {attempt.resource_wait.end && (
                <> · {collectionWaitReasons[attempt.resource_wait.end]}</>
              )}
            </>
          )}
          {attempt.archive && <> · 存档抓取于 {beijingTime(attempt.archive.captured_at)}</>}
          {' · ' + beijingTime(attempt.acquired_at) + ' · '}
          {safeUrl(attempt.final_url || attempt.requested_url) ? (
            <a
              href={safeUrl(attempt.final_url || attempt.requested_url)}
              target="_blank"
              rel="noopener noreferrer"
            >
              来源
            </a>
          ) : (
            '来源不可打开'
          )}
        </small>
      ))}
    </details>
  );
}
const requestErrors: Record<string, string> = {
  insufficient_balance: '余额不足',
  rate_limit: '供应商限流',
  timeout: '请求超时',
  connection_interrupted: '连接中断',
  server_error: '供应商服务端错误',
  http_rejection: '供应商拒绝请求',
  response_unreadable: '应答无法解析',
  transport_unknown: '网络错误原因未知',
  response_unknown: '应答未知',
};
const rewriteReason = {
  market_fit: '收窄业务词',
  duplicates: '探索未收录的企业',
  productive: '延伸有效词',
  low_yield: '探索新组合',
};

function PaidRequests({ requests }: { requests?: AcquisitionPaidRequest[] }) {
  if (!requests?.length) return null;
  return (
    <details>
      <summary>供应商请求（{requests.length}）</summary>
      {requests.map(
        ({
          id,
          kind,
          provider,
          status,
          usage,
          error_category,
          duration_ms,
          http_status,
          upstream_request_id,
        }) => (
          <small key={id}>
            {paidKinds[kind] || kind} · {provider} · {paidStatuses[status]}
            {error_category && <> · {requestErrors[error_category] || error_category}</>}
            {http_status && <> · HTTP {http_status}</>}
            {duration_ms !== undefined && <> · {duration_ms} ms</>}
            {upstream_request_id && <> · 上游编号 {upstream_request_id}</>}
            {status === 'unknown' && !usage && ' · 用量未知'}
            {usage && <> · {usage.credits} 额度</>} · <code>{id}</code>
          </small>
        ),
      )}
    </details>
  );
}
function ReviewAction({
  jobId,
  index,
  row,
  onResolved,
}: {
  jobId: string;
  index: number;
  row: ReviewRow;
  onResolved: (index: number, resolution: ReviewResolution) => void;
}) {
  const [sourceUrl, setSourceUrl] = useState(
    row.review_resolution?.source_url || row.source_url || '',
  );
  const [resolution, setResolution] = useState(row.review_resolution);
  const [evidence, setEvidence] =
    useState<Awaited<ReturnType<typeof acquisitionApi.reviewEvidence>>['evidence']>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
  const key = useRef(row.review_resolution?.key || '');
  useEffect(() => {
    if (!row.review_resolution) return;
    setResolution(row.review_resolution);
    key.current = row.review_resolution.key || '';
    setSourceUrl(row.review_resolution.source_url);
  }, [
    row.review_resolution?.key,
    row.review_resolution?.status,
    row.review_resolution?.updated_at,
  ]);
  const uncertain = resolution?.status === 'pending' || resolution?.status === 'uncertain';
  const recorded = recordedReview(resolution);
  async function loadEvidence() {
    if (evidence || busy) return;
    try {
      const result = await acquisitionApi.reviewEvidence(jobId, index);
      setEvidence(result.evidence);
      if (result.resolution) {
        if (result.resolution.status === 'dismissed') return onResolved(index, result.resolution);
        setResolution(result.resolution);
        key.current = result.resolution.key || '';
        setSourceUrl(result.resolution.source_url);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '核实依据读取失败');
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || recorded) return;
    setBusy(true);
    setError('');
    if (!uncertain) key.current = crypto.randomUUID();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    const field = (name: string) => String(form.get(name) || '').trim();
    const actor = uncertain ? resolution?.actor : field('actor');
    const decision: AcquisitionReviewDecision | undefined = uncertain
      ? resolution?.decision
      : manual
        ? {
            source_url: field('evidence_url') || sourceUrl,
            company_name: field('company_name'),
            identity_quote: field('identity_quote'),
            operating_quote: field('operating_quote'),
            product: field('product'),
            admission_fact: field('admission_fact'),
            reason: field('reason'),
          }
        : undefined;
    try {
      const result = await acquisitionApi.reviewCandidate(
        jobId,
        index,
        uncertain ? resolution!.source_url : sourceUrl,
        key.current,
        actor,
        decision,
      );
      setResolution(result.resolution);
      onResolved(index, result.resolution);
      const latest = await acquisitionApi.reviewEvidence(jobId, index).catch(() => null);
      if (latest) setEvidence(latest.evidence);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '核实失败');
      const latest = await acquisitionApi.reviewEvidence(jobId, index).catch(() => null);
      if (latest?.resolution) {
        if (latest.resolution.status === 'dismissed') return onResolved(index, latest.resolution);
        setResolution(latest.resolution);
        key.current = latest.resolution.key || '';
      }
    } finally {
      setBusy(false);
    }
  }
  async function verifyInBrowser() {
    if (busy || recorded || uncertain || !row.source_url) return;
    const open = (
      window as Window & {
        openAcquisitionVerification?: (
          url: string,
        ) => Promise<{ url: string; text: string } | { failure: string }>;
      }
    ).openAcquisitionVerification;
    if (!open) {
      setError('请在项目目录运行 npm run acquisition:browser，在打开的项目窗口进入本条待办。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const snapshot = await open(needsBrowser(row) || row.source_url).catch(() => ({
        failure: 'unreadable',
      }));
      if ('failure' in snapshot) {
        const { resolution } = await acquisitionApi.browserFailure(jobId, index, snapshot.failure);
        setResolution(resolution);
        onResolved(index, resolution);
        return;
      }
      key.current = crypto.randomUUID();
      const result = await acquisitionApi.reviewCandidate(
        jobId,
        index,
        row.source_url,
        key.current,
        undefined,
        undefined,
        snapshot,
      );
      setResolution(result.resolution);
      onResolved(index, result.resolution);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '验证未完成，待办已保留');
      const latest = await acquisitionApi.reviewEvidence(jobId, index).catch(() => null);
      if (latest?.resolution) onResolved(index, latest.resolution);
    } finally {
      setBusy(false);
    }
  }
  async function dismiss() {
    if (busy || uncertain || recorded || !window.confirm('确认无关并删除这条待核实记录？')) return;
    setBusy(true);
    setError('');
    try {
      const { resolution } = await acquisitionApi.dismissCandidate(jobId, index);
      onResolved(index, resolution);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '待核实记录删除失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className="batch-review-action"
      onToggle={(event) => event.currentTarget.open && void loadEvidence()}
    >
      <summary>
        <ClipboardCheck size={15} aria-hidden="true" />
        {recorded
          ? '查看核实结果'
          : needsBrowser(row)
            ? '网页验证与核实结果'
            : '查看证据与人工复核'}
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      {needsBrowser(row) && !recorded && !uncertain && (
        <button
          type="button"
          className="btn secondary"
          onClick={() => void verifyInBrowser()}
          disabled={busy}
        >
          {busy ? '正在等待验证及入库结果' : '打开官网并自动核实'}
        </button>
      )}
      {evidence ? (
        <div>
          <small>
            官网名称：{evidence.company_name || '未核实'} · 身份：{evidence.identity_status}
          </small>
          <small>
            窗饰产品：{evidence.product_match} · {evidence.products.join('、') || '未核实'}
          </small>
          {evidence.facts.map((fact, i) => (
            <small key={`${fact.field}-${i}`}>
              {fact.field === 'products'
                ? `产品依据${fact.value ? `（${fact.value}）` : ''}：`
                : `${fact.field === 'admission_facts' ? '经营准入' : ['company_name', 'legal_company_name'].includes(fact.field) ? '名称' : '主体'}依据：`}
              {fact.quote}（
              {safeUrl(fact.source_url) ? (
                <a href={safeUrl(fact.source_url)} target="_blank" rel="noopener noreferrer">
                  来源
                </a>
              ) : (
                '来源不可打开'
              )}
              ）
            </small>
          ))}
          {resolution && <CollectionAttempts attempts={evidence.collection_attempts} />}
        </div>
      ) : (
        <small>
          第三方平台或目录页请替换为企业独立官网；无已保存证据时重新采集。本操作独立补录，不改变原任务统计。
        </small>
      )}
      {resolution?.reason && <small>{resolution.reason}</small>}
      {resolution?.actor && (
        <small>
          操作者 {resolution.actor} ·{' '}
          {resolution.decided_at
            ? new Date(resolution.decided_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
            : '结果待确认'}
        </small>
      )}
      {resolution?.decision && <small>人工依据 {resolution.decision.reason}</small>}
      {recorded ? (
        <small>
          {resolution?.record_id ? (
            <Link to={`/leads?lead=${encodeURIComponent(resolution.record_id)}`}>查看客户档案</Link>
          ) : (
            '该企业已在客户库，可按官网查找档案'
          )}
        </small>
      ) : (
        <form className="website-correction-form" onSubmit={(event) => void submit(event)}>
          <label>
            企业独立官网
            <input
              type="url"
              required
              value={uncertain ? resolution!.source_url : sourceUrl}
              disabled={busy || uncertain}
              placeholder="https://企业官网/"
              onChange={(event) => setSourceUrl(event.target.value)}
            />
          </label>
          {!uncertain && (
            <>
              <label>
                操作者
                <input
                  name="actor"
                  required
                  maxLength={100}
                  defaultValue={resolution?.actor === '未署名' ? '' : resolution?.actor}
                />
              </label>
              <label>
                <span>
                  <input
                    type="checkbox"
                    checked={manual}
                    onChange={(event) => setManual(event.target.checked)}
                  />{' '}
                  提交人工裁定依据
                </span>
              </label>
              {manual && (
                <fieldset className="acquisition-review-evidence">
                  <legend>官网原文</legend>
                  <label>
                    证据页面（留空使用企业官网）
                    <input type="url" name="evidence_url" />
                  </label>
                  <label>
                    经营主体名称
                    <input name="company_name" required maxLength={200} />
                  </label>
                  <label>
                    经营主体原文
                    <textarea name="identity_quote" required maxLength={1500} />
                  </label>
                  <label>
                    窗饰产品
                    <input name="product" required maxLength={300} />
                  </label>
                  <label>
                    主营供货原文
                    <textarea name="operating_quote" required maxLength={1500} />
                  </label>
                  <label>
                    供货方式
                    <select name="admission_fact">
                      <option value="complete_supply">经营合格完整窗饰或户外遮阳</option>
                      <option value="commercial_custom_supply">承接商业窗饰定制供货</option>
                    </select>
                  </label>
                  <label>
                    裁定理由
                    <textarea name="reason" required maxLength={500} />
                  </label>
                </fieldset>
              )}
            </>
          )}
          <button type="submit" className="btn secondary" disabled={busy}>
            {busy ? '核实中…' : uncertain ? '核对上次结果' : '核实并尝试入库'}
          </button>
          {!uncertain && (
            <button
              type="button"
              className="btn secondary"
              disabled={busy}
              onClick={() => void dismiss()}
            >
              删除待核实记录
            </button>
          )}
        </form>
      )}
      {error && (
        <small role="alert" className="error-message">
          {error}
        </small>
      )}
    </details>
  );
}
function DetailRows({
  rows,
  jobId,
  onResolved,
}: {
  rows: { row: ReviewRow; index: number }[];
  jobId: string;
  onResolved: (index: number, resolution: ReviewResolution) => void;
}) {
  return (
    <ul className="batch-company-list">
      {rows.map(({ row, index }) => {
        const url = safeUrl(row.source_url);
        const profileUrl = safeUrl(row.social_profile_url);
        const domain = row.domain || (url ? new URL(url).hostname : '');
        const name = row.name || domain || '待核实企业';
        const resolution = row.review_resolution?.status;
        const recorded = recordedReview(row.review_resolution);
        const result =
          resolution === 'inserted' || resolution === 'updated'
            ? '核实后已入库'
            : resolution === 'duplicate'
              ? '已在客户库'
              : resolution === 'pending' || resolution === 'uncertain'
                ? '核实结果待确认'
                : resolution === 'rejected'
                  ? '复核后排除'
                  : resultNames[row.result] || row.result;
        return (
          <li key={index}>
            <div className="batch-company-head">
              <div>
                <strong>
                  {url ? (
                    <a href={url} target="_blank" rel="noopener noreferrer">
                      {name}
                    </a>
                  ) : (
                    name
                  )}
                </strong>
                {domain && domain !== name && <small>{domain}</small>}
              </div>
              <Badge
                tone={
                  recorded || row.result === 'inserted'
                    ? 'green'
                    : row.result === 'review'
                      ? 'amber'
                      : 'neutral'
                }
              >
                {result}
                {row.assessment &&
                  ` · ${row.assessment.grade || row.assessment.status || '未定级'}`}
              </Badge>
            </div>
            {(row.review_kind || row.reason) && (
              <p className="batch-company-reason">
                {row.review_kind &&
                  (row.review_kind === 'collection_failed' ? '采集失败' : '候选缺证')}
                {row.review_kind && row.reason && ' · '}
                {row.reason}
              </p>
            )}
            {row.contactLookup && (
              <p className="batch-company-reason">
                联系人补查 · {contactLookupResults[row.contactLookup.status]}
                {row.contactLookup.provider && ' · 服务商 ' + row.contactLookup.provider}
                {row.contactLookup.message && ' · ' + row.contactLookup.message}{' '}
                {row.contactLookup.jobId && row.contactLookup.status !== 'queued' && (
                  <Link
                    to={'/leads?contactLookupJob=' + encodeURIComponent(row.contactLookup.jobId)}
                  >
                    查看补查结果
                  </Link>
                )}
              </p>
            )}
            <div className="batch-company-evidence">
              {row.social_post && safeUrl(row.social_post.url) && (
                <small>
                  <a href={safeUrl(row.social_post.url)} target="_blank" rel="noopener noreferrer">
                    查看社媒原帖
                  </a>
                </small>
              )}
              {profileUrl && (
                <small>
                  <a href={profileUrl} target="_blank" rel="noopener noreferrer">
                    查看社媒企业主页
                  </a>
                </small>
              )}
              {row.discovery_sources?.some(({ kind }) => kind === 'maps') && (
                <small>
                  {row.discovery_sources.some(({ kind }) => kind === 'web') && '官网搜索 · '}
                  地图地点{' '}
                  {row.discovery_sources.flatMap(({ reference }) => reference || []).join('、')}
                </small>
              )}
              {!!row.unverified_map_sources?.length && (
                <small>
                  待核实的地图地点{' '}
                  {row.unverified_map_sources.map(({ reference }) => reference).join('、')}
                </small>
              )}
              {row.handoff && (
                <small>
                  {row.handoff.contact_verified
                    ? '已找到有来源的公司级联系入口'
                    : '本轮未找到官网公司级联系入口，暂不能邮件联系'}
                </small>
              )}
              {row.search_query && <small>发现词：{row.search_query}</small>}
              <HandoffContacts contacts={row.handoff?.contacts} />
              <CollectionAttempts attempts={row.collection_attempts} />
              <PaidRequests requests={row.paid_requests} />
            </div>
            {row.result === 'review' && (
              <ReviewAction jobId={jobId} index={index} row={row} onResolved={onResolved} />
            )}
          </li>
        );
      })}
    </ul>
  );
}
function AutomaticFirstTouchProgress({ job }: { job: AcquisitionJob }) {
  const [paused, setPaused] = useState(job.autoFirstTouchPaused === true);
  const [cancelled, setCancelled] = useState(job.autoFirstTouchCancelled === true);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setPaused(job.autoFirstTouchPaused === true), [job.id, job.autoFirstTouchPaused]);
  useEffect(
    () => setCancelled(job.autoFirstTouchCancelled === true),
    [job.id, job.autoFirstTouchCancelled],
  );
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      const updated = (await acquisitionApi.setAutomaticFirstTouch(
        'jobs',
        job.id,
        paused,
      )) as AcquisitionJob;
      setPaused(updated.autoFirstTouchPaused === true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '自动首发设置失败');
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    setBusy(true);
    setError('');
    try {
      const updated = await acquisitionApi.cancelAutomaticFirstTouch(job.id);
      setCancelled(updated.autoFirstTouchCancelled === true);
      setConfirming(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '自动首发取消失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="result-actions">
      <span>
        获客后自动首发{cancelled ? ' · 已取消' : !job.scheduleId && paused ? ' · 已暂停' : ''}
      </span>
      <Link to={`/inbox?tab=campaigns&campaignId=acquisition-${job.id}`}>查看首发进度与缺项</Link>
      {job.scheduleId ? (
        <Link to="/automation?tab=schedules">管理获客计划</Link>
      ) : !cancelled ? (
        <>
          <button className="btn secondary" disabled={busy} onClick={() => void toggle()}>
            {paused ? '恢复自动首发' : '暂停自动首发'}
          </button>
          <button className="btn danger" disabled={busy} onClick={() => setConfirming(true)}>
            取消自动首发
          </button>
        </>
      ) : null}
      {confirming && (
        <Modal title="取消本轮自动首发" onClose={() => !busy && setConfirming(false)}>
          <div className="modal-body">
            <p>
              确认永久取消本轮自动首发？未发送安排和后续追信会停止；已发送记录保留，取消后不能恢复。
            </p>
            {error && (
              <p role="alert" className="error-message">
                {error}
              </p>
            )}
            <div className="result-actions">
              <button
                className="btn secondary"
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                保留自动首发
              </button>
              <button className="btn danger" disabled={busy} onClick={() => void cancel()}>
                {busy ? '正在取消…' : '确认取消自动首发'}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {error && !confirming && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
    </div>
  );
}

function SourceFirstTouchAuthorization({ job }: { job: AcquisitionJob }) {
  const [enabled, setEnabled] = useState(job.input.auto_first_touch === true);
  const [saved, setSaved] = useState(job);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setSaved(job);
    setEnabled(job.input.auto_first_touch === true);
  }, [job.id, job.sourceControlRevision]);
  async function save() {
    setBusy(true);
    setError('');
    try {
      setSaved(
        (await acquisitionApi.setAutomaticFirstTouch(
          'jobs',
          job.id,
          enabled,
          saved.sourceControlRevision || 0,
        )) as AcquisitionJob,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <label>
        <input
          type="checkbox"
          checked={enabled}
          disabled={busy || !!job.sourceDeletedAt || !!job.scheduleId}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        获客后自动首发
      </label>
      {!job.scheduleId && (
        <button
          className="btn secondary"
          disabled={
            busy || !!job.sourceDeletedAt || enabled === (saved.input.auto_first_touch === true)
          }
          onClick={() => void save()}
        >
          保存自动首发设置
        </button>
      )}
      <p className="muted">
        直接继续仅获客。重新勾选并保存后建立新触达安排；来源暂停时等待人工继续。
        {job.scheduleId ? '请在所属定时计划中保存授权。' : ''}
      </p>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

type BatchProgressProps = {
  job: AcquisitionJob | { id: string; updatedAt?: string | null; summary: true };
  control: (action: 'stop' | 'resume' | 'pause' | 'delete') => void;
  busy: boolean;
};

export function BatchProgress(props: BatchProgressProps) {
  const { job } = props;
  const [detail, setDetail] = useState<AcquisitionJob | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!job.summary) return;
    let alive = true;
    const controller = new AbortController();
    void acquisitionApi.job(job.id, controller.signal).then(
      (value) => {
        if (alive) {
          setDetail(value);
          setError('');
        }
      },
      (cause: unknown) => {
        if (alive) setError(cause instanceof Error ? cause.message : '读取执行详情失败');
      },
    );
    return () => {
      alive = false;
      controller.abort();
    };
  }, [job.id, job.updatedAt, job.summary, revision]);
  const value = job.summary ? (detail?.id === job.id ? detail : null) : job;
  const hunterPending = value?.rows.some((row) => row.contactLookup?.status === 'queued');
  useEffect(() => {
    if (!job.summary || !hunterPending) return;
    const timer = setTimeout(() => setRevision((n) => n + 1), 2500);
    return () => clearTimeout(timer);
  }, [job.id, job.summary, hunterPending, revision]);
  return (
    <>
      {error && job.summary && (
        <p className="error-message" role="alert">
          {error}
          <button className="btn secondary" onClick={() => setRevision((n) => n + 1)}>
            重新读取详情
          </button>
        </p>
      )}
      {value ? (
        <BatchProgressDetail key={value.id} {...props} job={value} />
      ) : !error ? (
        <p className="muted" role="status">
          正在读取执行详情…
        </p>
      ) : null}
    </>
  );
}

const detailPageSize = 50;

function BatchDetailSection<T>({
  title,
  items,
  open,
  review,
  pageSize = detailPageSize,
  children,
}: {
  title: string;
  items: T[];
  open?: boolean;
  review?: boolean;
  pageSize?: number;
  children: (page: T[]) => ReactNode;
}) {
  const [pageIndex, setPageIndex] = useState(0);
  const totalPages = Math.ceil(items.length / pageSize);
  const currentPage = Math.min(pageIndex, Math.max(0, totalPages - 1));
  const start = currentPage * pageSize;
  return (
    <details
      className={review ? 'batch-details batch-review-details' : 'batch-details'}
      open={open}
    >
      <summary>
        {title}
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <Fragment key={currentPage}>{children(items.slice(start, start + pageSize))}</Fragment>
      {totalPages > 1 && (
        <div className="batch-details-pagination" role="group" aria-label={title + '分页'}>
          <button
            className="btn secondary"
            type="button"
            disabled={currentPage === 0}
            onClick={() => setPageIndex(currentPage - 1)}
          >
            上一页
          </button>
          <span aria-live="polite">
            第 {currentPage + 1} / {totalPages} 页
          </span>
          <button
            className="btn secondary"
            type="button"
            disabled={currentPage + 1 === totalPages}
            onClick={() => setPageIndex(currentPage + 1)}
          >
            下一页
          </button>
        </div>
      )}
    </details>
  );
}

function BatchProgressDetail({
  job: snapshot,
  control,
  busy,
}: Omit<BatchProgressProps, 'job'> & { job: AcquisitionJob }) {
  const [reviewedJob, setReviewedJob] = useState<AcquisitionJob | null>(null);
  const [reviewUpdates, setReviewUpdates] = useState<Record<number, ReviewResolution>>({});
  const job =
    reviewedJob?.id === snapshot.id && (reviewedJob.updatedAt || '') >= (snapshot.updatedAt || '')
      ? reviewedJob
      : snapshot;
  const rows = job.rows.map((row, index) => {
    const update = reviewUpdates[index];
    const resolution =
      update && update.updated_at >= (row.review_resolution?.updated_at || '')
        ? update
        : row.review_resolution;
    const legacyReview =
      row.result === 'rejected' && row.reason === '官网所在国家与目标市场不符' && resolution;
    return {
      index,
      row: {
        ...row,
        ...(legacyReview && {
          result: 'review',
          source_url: row.source_url || resolution.source_url,
          reason: resolution.reason || row.reason,
        }),
        review_resolution: resolution,
      } as ReviewRow,
    };
  });
  const pendingReviewRows = rows.filter(
    ({ row: { result, review_resolution } }) =>
      result === 'review' &&
      review_resolution?.status !== 'dismissed' &&
      review_resolution?.status !== 'rejected' &&
      !recordedReview(review_resolution),
  );
  const browserRows = pendingReviewRows.filter(({ row }) => needsBrowser(row));
  const evidenceRows = pendingReviewRows.filter(({ row }) => !needsBrowser(row));
  const resolvedReviewRows = rows.filter(
    ({ row }) => row.result === 'review' && recordedReview(row.review_resolution),
  );
  function refreshReview(index: number, resolution: ReviewResolution) {
    setReviewUpdates((previous) => ({ ...previous, [index]: resolution }));
    if (resolution.status !== 'dismissed')
      void acquisitionApi.job(job.id).then(setReviewedJob, () => {});
  }
  const insertedRows = rows.filter(({ row }) => row.result === 'inserted');
  const insertedBySource = new Map<string, Set<string | number>>();
  for (const { row, index } of insertedRows) {
    const sources = new Set(
      [row.source_kind, ...(row.discovery_sources || []).map((source) => source.kind)].filter(
        (source) => source !== undefined,
      ),
    );
    for (const source of sources.size ? sources : ['unattributed' as const]) {
      const label =
        source === 'unattributed'
          ? '未标注来源'
          : source === 'maps'
            ? '地图'
            : searchSourceLabels[source];
      const ids = insertedBySource.get(label) || new Set();
      ids.add(row.record_id || index);
      insertedBySource.set(label, ids);
    }
  }
  const otherRows = rows.filter(
    ({ row }) =>
      !['inserted', 'review'].includes(row.result) || row.review_resolution?.status === 'rejected',
  );
  const searchStats = job.searchStats ?? [];
  const filteredPlatforms = searchStats.flatMap((metric) =>
    (metric.filteredSources || [])
      .filter((source) => source.reason === '第三方平台或目录')
      .map((source) => ({ ...source, query: metric.query })),
  );
  const usage = job.researchUsage;
  const progress = job.currentProgress;
  const reportedTokens =
    usage?.total_tokens ??
    (!job.executionVersion && usage?.input_tokens !== undefined && usage.output_tokens !== undefined
      ? usage.input_tokens + usage.output_tokens
      : undefined);
  return (
    <section className="batch-progress" aria-label="批量任务进度">
      <div className="batch-summary">
        <div className="result-title">
          <strong>
            {job.sourceDeletedAt
              ? '来源已删除'
              : job.manualPaused && job.status === 'paused'
                ? '已人工暂停'
                : states[job.status]}
          </strong>
          <span>{beijingTime(job.createdAt)}</span>
        </div>
        <div role="status" aria-live="polite">
          <h3>
            去重后新增收录 {job.inserted} / {job.target} 家
          </h3>
          <progress max={job.target} value={job.inserted} aria-label="去重后新增收录进度" />
        </div>
        <p>{job.message}</p>
      </div>
      {!!job.countryResults?.length && (
        <section aria-label="各国抓取结果">
          <h3>各国抓取结果</h3>
          <div className="acq-country-result-list">
            <table>
              <thead>
                <tr>
                  <th scope="col">国家或地区</th>
                  <th scope="col">抓取状态</th>
                  <th scope="col">结果企业</th>
                </tr>
              </thead>
              <tbody>
                {job.countryResults.map((result) => (
                  <tr key={result.country}>
                    <th scope="row">{countryFor(result.country)?.zh || result.country}</th>
                    <td>
                      {result.status === 'completed' && !result.count
                        ? '已完成 · 无结果'
                        : countryStates[result.status]}
                      {result.error && <small>{result.error}</small>}
                    </td>
                    <td>{result.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <dl className="batch-metrics">
        {[
          ['确认新增合计', job.confirmedInserted ?? job.inserted],
          ['人工补录新增', job.manualInserted || 0],
          ['待核实', pendingReviewRows.length],
          ['更新', job.updated],
          ['重复或既有', job.skipped],
          ['不符合条件', job.rejected],
          ['失败', job.failed],
          [job.batch ? '执行待确认' : '写入待确认', job.pending],
        ].map(([label, count]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
      {job.pendingCandidates?.map((candidate) => (
        <div key={candidate.operation_id}>
          外部请求待确认 · {candidate.source_url}
          <PaidRequests requests={candidate.progress?.requests} />
        </div>
      ))}
      {job.collectionWait && (
        <p role="status">{collectionWaitReasons[job.collectionWait.reason]}</p>
      )}
      {progress && (
        <div>
          <p className="muted">
            当前步骤 · {acquisitionStages[progress.stage] || progress.stage}
            {!!progress.research_usage?.model_calls && (
              <> · 模型请求 {progress.research_usage.model_calls} 次</>
            )}
            {!!progress.web_usage?.web_extract_calls && (
              <> · 外部提取 {progress.web_usage.web_extract_calls} 次</>
            )}
          </p>
          <CollectionAttempts attempts={progress.collection_attempts} />
          <PaidRequests requests={progress.requests} />
        </div>
      )}
      {job.sourcePause && (
        <p role="status">
          {job.sourcePause.reason}。当前企业完成保存或核对后暂停，剩余队列与进度保留。
          {job.sourcePause.outreachPlanId && (
            <Link
              to={`/inbox?tab=campaigns&campaignId=${encodeURIComponent(job.sourcePause.outreachPlanId)}`}
            >
              查看原触达计划
            </Link>
          )}
        </p>
      )}
      {job.sourcePause?.outreachPlanId && <SourceFirstTouchAuthorization job={job} />}
      {job.input.auto_first_touch && <AutomaticFirstTouchProgress job={job} />}
      {job.countPolicy === 'sales-handoff-v1' && (
        <p className="muted">
          历史任务按原交接口径结束；此处保留实际新增档案数，企业最新初评级见客户库。
        </p>
      )}
      <details className="batch-details batch-diagnostics">
        <summary>
          执行统计与用量
          <ChevronDown size={15} aria-hidden="true" />
        </summary>
        <p className="muted">
          已搜索 {job.searches} 次 · 已研究 {job.researched} 家
          {!!job.carriedCandidates && <> · 承接往轮候选 {job.carriedCandidates} 家</>}
        </p>
        {job.batch && (
          <p className="muted">
            剩余 {job.remainingTarget} 家 · 已执行至第 {job.batch.number} 批
            {job.insertedPerHour != null && (
              <>
                {' '}
                · 平均{' '}
                {job.insertedPerHour.toLocaleString('zh-CN', {
                  maximumFractionDigits: 1,
                })}{' '}
                家/小时
              </>
            )}
            {job.batch.previousBoundary && <> · {batchBoundaries[job.batch.previousBoundary]}</>}
          </p>
        )}
        {!!job.coverage?.languages.length && (
          <p className="muted">
            实际搜索语言 {job.coverage.languages.map((lang) => languageNames.of(lang)).join('、')}
            {!!job.coverage.countries.length && (
              <>
                {' '}
                · 检索地区{' '}
                {job.coverage.countries
                  .map((country) => countryFor(country)?.zh || country)
                  .join('、')}
              </>
            )}
          </p>
        )}
        {job.researchUsage && (
          <p className="muted" title="模型请求按尝试统计；Token 仅累计供应商返回值。">
            模型请求 {job.researchUsage.model_calls} 次 · 结果复用 {job.researchUsage.cache_hits} 次
            {job.researchUsage.repeat_model_calls !== undefined && (
              <> · 同条件同域名再次请求 {job.researchUsage.repeat_model_calls} 次</>
            )}
            {(job.researchUsage.input_tokens !== undefined ||
              job.researchUsage.output_tokens !== undefined ||
              job.researchUsage.total_tokens !== undefined ||
              job.researchUsage.input_cached_tokens !== undefined) && (
              <>
                {' '}
                · Token 输入 {job.researchUsage.input_tokens ?? '未返回'} / 输出{' '}
                {job.researchUsage.output_tokens ?? '未返回'}
                {job.researchUsage.input_cached_tokens !== undefined && (
                  <> · 服务商缓存命中 {job.researchUsage.input_cached_tokens} token</>
                )}
                {reportedTokens !== undefined && <> · 总计 {reportedTokens} token</>}
                {job.inserted > 0 && reportedTokens !== undefined && (
                  <>
                    {' '}
                    · 每新增一家已报告 {Math.round(
                      reportedTokens / job.inserted,
                    ).toLocaleString()}{' '}
                    token
                  </>
                )}
              </>
            )}
          </p>
        )}
      </details>
      <div className="result-actions">
        {!job.scheduleId &&
          !job.sourceDeletedAt &&
          ['completed', 'partial'].includes(job.status) && (
            <Link className="btn secondary" to={`/automation?rerun=${encodeURIComponent(job.id)}`}>
              重新执行
            </Link>
          )}
        {job.status === 'running' && (
          <button
            type="button"
            className="btn secondary"
            disabled={busy}
            onClick={() => control('pause')}
          >
            暂停并保留进度
          </button>
        )}
        {job.status === 'running' && (
          <button
            type="button"
            className="btn secondary"
            disabled={busy}
            onClick={() => control('stop')}
          >
            停止任务
          </button>
        )}
        {((job.status === 'partial' && job.reason === 'paid_uncertain') ||
          (['completed', 'partial'].includes(job.status) && job.pendingPayment)) &&
          !job.sourceDeletedAt && (
            <button
              type="button"
              className="btn secondary"
              disabled={busy}
              onClick={() => control('resume')}
            >
              {job.reason === 'paid_uncertain' ? '核对原请求并继续' : '核对原请求'}
            </button>
          )}
        {job.status === 'paused' && !job.sourceDeletedAt && (
          <>
            <button
              type="button"
              className="btn secondary"
              disabled={busy}
              onClick={() => control('resume')}
            >
              {job.manualPaused ? '继续获客' : '确认执行结果并继续'}
            </button>
            <button
              type="button"
              className="btn subtle"
              disabled={busy}
              onClick={() => control('stop')}
            >
              结束任务
            </button>
          </>
        )}
        {!job.sourceDeletedAt && (
          <button
            type="button"
            className="btn subtle"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm('删除来源任务将结束后续执行并关闭自动首发，执行历史保留。确认删除？')
              )
                control('delete');
            }}
          >
            删除来源任务
          </button>
        )}
        <Link className="btn secondary" to="/leads?dataset=real">
          查看客户库
        </Link>
      </div>
      {browserRows.length > 0 && (
        <BatchDetailSection
          title={`待人工验证（${browserRows.length}）`}
          items={browserRows}
          review
          open
          pageSize={10}
        >
          {(page) => <DetailRows rows={page} jobId={job.id} onResolved={refreshReview} />}
        </BatchDetailSection>
      )}
      <BatchDetailSection
        title={`待核实客户（${evidenceRows.length}）`}
        items={evidenceRows}
        open
        review
        pageSize={10}
      >
        {(page) =>
          page.length ? (
            <DetailRows rows={page} jobId={job.id} onResolved={refreshReview} />
          ) : (
            <p className="batch-review-empty">本轮暂无待核实客户</p>
          )
        }
      </BatchDetailSection>
      {resolvedReviewRows.length > 0 && (
        <BatchDetailSection
          title={`已核实客户（${resolvedReviewRows.length}）`}
          items={resolvedReviewRows}
        >
          {(page) => <DetailRows rows={page} jobId={job.id} onResolved={refreshReview} />}
        </BatchDetailSection>
      )}
      {!!job.searchQueryGenerations?.length && (
        <BatchDetailSection
          title={`搜索词生成与改写（${job.searchQueryGenerations.length} 次）`}
          items={job.searchQueryGenerations}
          pageSize={20}
        >
          {(page) => (
            <ul>
              {page.map(
                ({ country, round, reason, queryCount, requests, usage, pending, generating }) => (
                  <li key={country + ':' + round}>
                    {country} · {round ? `第 ${round} 轮改词` : '生成首批搜索词'}
                    {reason && <> · {rewriteReason[reason]}</>}
                    {' · '}
                    {generating
                      ? '正在生成'
                      : pending
                        ? '应答待核对，沿用现有搜索词'
                        : queryCount
                          ? `${queryCount} 条可用`
                          : '沿用现有搜索词'}
                    {!!usage?.model_calls && (
                      <small>
                        {' '}
                        模型请求 {usage.model_calls} · 输入 token{' '}
                        {recordedCount(usage.input_tokens)} · 输出 token{' '}
                        {recordedCount(usage.output_tokens)}
                      </small>
                    )}
                    <PaidRequests requests={requests} />
                  </li>
                ),
              )}
            </ul>
          )}
        </BatchDetailSection>
      )}
      {searchStats.length > 0 && (
        <BatchDetailSection
          title={`查看实际搜索词与产出（${searchStats.length} 次）`}
          items={searchStats}
        >
          {(page) => (
            <>
              <div className="table-scroll">
                <table className="keyword-effect-table">
                  <thead>
                    <tr>
                      <th>实际搜索词</th>
                      <th>发现</th>
                      <th>重复</th>
                      <th>已研究</th>
                      <th>新增收录数</th>
                      <th>开发优先级</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.map((metric) => (
                      <tr key={metric.id}>
                        <td>
                          {metric.query}
                          <small>
                            {metric.directory_id
                              ? '行业名录 · ' + metric.directory_id
                              : searchSourceLabels[metric.source_kind ?? 'web']}{' '}
                            ·{' '}
                            {metric.country ||
                              (job.input.country === WORLDWIDE_COUNTRY
                                ? WORLDWIDE_LABEL
                                : job.input.country)}{' '}
                            · {metricState[metric.status] || metric.status}
                            {metric.language && <> · {languageNames.of(metric.language)}</>}
                            {metric.batch && <> · 第 {metric.batch} 批</>}
                            {metric.error ? ` · ${metric.error}` : ''}
                          </small>
                          {metric.iteration && (
                            <small>
                              自动试跑第 {metric.iteration.round} 轮 ·{' '}
                              {rewriteReason[metric.iteration.reason]}
                            </small>
                          )}
                          <PaidRequests requests={metric.paid_requests} />
                        </td>
                        <td>
                          {metric.discovered}
                          {!!metric.filtered && (
                            <small>
                              来源过滤 {metric.filtered} ·{' '}
                              {Object.entries(metric.filterReasons || {})
                                .map(([reason, count]) => `${reason} ${count}`)
                                .join(' · ')}
                            </small>
                          )}
                        </td>
                        <td>{metric.duplicates}</td>
                        <td>
                          {metric.researched} / {metric.queued}
                          <small>
                            待核实 {metric.review} · 排除 {metric.rejected} · 失败 {metric.failed}
                          </small>
                          <SearchOutcome outcome={metric.outcome} />
                        </td>
                        <td>
                          {recordedCount(metric.outcome?.confirmedInserted ?? metric.inserted)}
                        </td>
                        <td>
                          A {metric.ratings.A || 0} · B {metric.ratings.B || 0} · C{' '}
                          {metric.ratings.C || 0}
                          <small>未定级 {metric.ratings.unrated || 0}</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted">
                企业归入第一次发现它的搜索词，后续再次发现计入重复。未知表示缺少可归属的记录。
              </p>
              <p className="muted">
                新增目标只统计去重后实际写入并由客户主库读回确认的企业。A/B/C 表示初始开发顺序，
                不表示企业已采购、会回复或资料完整。
              </p>
            </>
          )}
        </BatchDetailSection>
      )}
      {filteredPlatforms.length > 0 && (
        <BatchDetailSection
          title={`第三方平台已过滤 ${filteredPlatforms.length} 条`}
          items={filteredPlatforms}
        >
          {(page) => (
            <div
              className="table-scroll"
              role="region"
              aria-label="第三方平台过滤明细"
              tabIndex={0}
            >
              <table className="keyword-effect-table">
                <thead>
                  <tr>
                    <th>域名</th>
                    <th>搜索词</th>
                    <th>过滤原因</th>
                  </tr>
                </thead>
                <tbody>
                  {page.map((source, index) => (
                    <tr key={`${source.domain}-${source.query}-${index}`}>
                      <td>{source.domain}</td>
                      <td>{source.query}</td>
                      <td>{source.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </BatchDetailSection>
      )}
      {insertedBySource.size > 0 && (
        <details>
          <summary>各渠道发现的新客户</summary>
          <p>同一客户可能由多个渠道发现。各渠道数量按本轮已记录的来源统计。</p>
          <dl className="batch-metrics">
            {[...insertedBySource].map(([label, ids]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{ids.size}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {insertedRows.length > 0 && (
        <BatchDetailSection title={`本轮新增（${insertedRows.length}）`} items={insertedRows}>
          {(page) => (
            <div
              className="batch-result-list"
              role="region"
              aria-label="本轮新增结果列表"
              tabIndex={0}
            >
              <DetailRows rows={page} jobId={job.id} onResolved={refreshReview} />
            </div>
          )}
        </BatchDetailSection>
      )}
      {otherRows.length > 0 && (
        <BatchDetailSection title={`其他处理结果（${otherRows.length}）`} items={otherRows}>
          {(page) => (
            <div
              className="batch-result-list"
              role="region"
              aria-label="其他处理结果列表"
              tabIndex={0}
            >
              <DetailRows rows={page} jobId={job.id} onResolved={refreshReview} />
            </div>
          )}
        </BatchDetailSection>
      )}
    </section>
  );
}

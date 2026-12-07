import { SectionWorkspace } from '../components/SectionWorkspace';
import { lazy, useEffect, useRef, useState } from 'react';
import * as ToggleGroup from '@radix-ui/react-toggle-group';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  CalendarDays,
  Filter,
  History,
  Zap,
  CheckCircle2,
  ChevronDown,
  ListChecks,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { PageHeading } from '../components/PageHeading';
import { PlatformFilters } from './PlatformFilters';
import { ProductPicker } from '../components/ProductPicker';
import { useWorkspace } from '../app/WorkspaceProvider';
import { acquisitionApi, type ActiveAcquisitionJob } from '../services/acquisition';
import {
  countryFor,
  isCountryScope,
  marketTimeZone,
  worldwideAcquisitionCountryNames,
  WORLDWIDE_COUNTRY,
  WORLDWIDE_LABEL,
} from '../domain/country-catalog';
import { AcquisitionCountryPicker } from '../components/AcquisitionCountryPicker';
import { Modal } from '../components/ui';
import type {
  AcquisitionSchedule,
  DiscoveryQuery,
  IntegrationStatus,
  ProductSelection,
  ScheduleTiming,
  WorkflowInput,
} from '../domain/types';
import {
  ALL_PRODUCTS_LABEL,
  ALL_PRODUCTS_VALUE,
  builtinProducts,
  directionLabels,
  isAllProductScope,
} from '../domain/acquisition-products.mjs';
import acquisition from '../data/acquisition.json' with { type: 'json' };
import {
  weekdays,
  scheduleRepeatLabel,
  scheduleDate,
  scheduleZoneLabel,
  validateTiming,
  nextOccurrence,
} from '../domain/schedule-timing.mjs';
import { formatBeijingTime } from '../domain/date-time.mjs';
import { ScheduledAcquisition } from './ScheduledAcquisition';
import { ExecutionRecords } from './ExecutionRecords';

import { LiveSourceOptions } from '../components/CustomsShipments';
import { defaultConfig, labels, type Source } from '../domain/acquisition-sources';
const localDemo = import.meta.env?.DEV && import.meta.env?.MODE === 'local-sources';
const SourceOptions = localDemo
  ? lazy(() => import('../demo/SourcePanels').then((m) => ({ default: m.DemoSourceOptions })))
  : LiveSourceOptions;
const SourceResults = localDemo
  ? lazy(() => import('../demo/SourcePanels').then((m) => ({ default: m.SourceResults })))
  : null;
type Submission = {
  key: string;
  input: WorkflowInput;
  target: number;
  mode: string;
  name: string;
  timing: ScheduleTiming;
};
const submissionStorage = 'shadeflow:pending-acquisition-v2';
const hunterGrades = ['A', 'B', 'C'] as const;
const acquisitionOnly = { auto_first_touch: false, auto_follow_up: false };
const initialInput: WorkflowInput = {
  query_mode: 'auto',
  ...acquisitionOnly,
  customer_types: [],
  country: '',
  region: '',
  product_scope: 'all',
  environment_preference: 'all',
  product: ALL_PRODUCTS_VALUE,
  products: [],
  acquisition_channel: 'web',
  search_query: '',
};
function countrySelection(countries: string[]) {
  return {
    country: countries[0] || '',
    market_countries: countries.length > 1 ? countries : undefined,
    region: '',
  };
}
function editableInput(saved: WorkflowInput & { target_markets?: string[] }) {
  const { target_markets, ...fields } = saved;
  return {
    ...fields,
    ...countrySelection(
      isCountryScope(saved)
        ? saved.market_countries?.length
          ? saved.market_countries
          : [saved.country]
        : [],
    ),
  };
}
function readSubmission(): Submission | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(submissionStorage) || 'null');
    return value &&
      typeof value.key === 'string' &&
      value.input &&
      ['web', 'tavily_web'].includes(value.input.acquisition_channel) &&
      typeof value.target === 'number' &&
      ['now', 'scheduled'].includes(value.mode) &&
      value.timing
      ? value
      : null;
  } catch {
    return null;
  }
}
function remember(value: Submission | null) {
  try {
    if (value) sessionStorage.setItem(submissionStorage, JSON.stringify(value));
    else sessionStorage.removeItem(submissionStorage);
  } catch {
    /* Restricted browsers retain pending requests in memory. */
  }
}
const DirectoryPrototype =
  import.meta.env?.DEV && import.meta.env?.MODE === 'acquisition-channel-prototype'
    ? lazy(() => import('./DirectoryPrototype'))
    : null;

export function Automation({
  customsSettingsOpen = false,
}: { customsSettingsOpen?: boolean } = {}) {
  const { notify } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const editId = params.get('edit');
  const rerunId = params.get('rerun');
  const requestedTab = params.get('tab');
  const tab =
    requestedTab === 'schedules' ||
    requestedTab === 'runs' ||
    requestedTab === 'platforms' ||
    (DirectoryPrototype && requestedTab === 'directories')
      ? requestedTab
      : 'new';
  const location = useLocation();
  const draft = localDemo
    ? (location.state?.sourceDraft as
        | { config: typeof defaultConfig; input: WorkflowInput; targetCount: number }
        | undefined)
    : undefined;
  const [config, setConfig] = useState(draft?.config || defaultConfig);
  const [customsConnected, setCustomsConnected] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<Partial<Record<Source, boolean>>>({});
  const [restored] = useState(readSubmission);
  const [input, setInput] = useState<WorkflowInput>({
    ...initialInput,
    ...draft?.input,
    ...(restored ? editableInput(restored.input) : {}),
  });
  const [runMode, setRunMode] = useState(
    restored?.mode || (params.get('mode') === 'scheduled' ? 'scheduled' : 'now'),
  );
  const [targetCount, setTargetCount] = useState(draft?.targetCount || restored?.target || 20);
  const [name, setName] = useState<string | null>(restored?.name ?? null);
  const [timing, setTiming] = useState<ScheduleTiming>(
    restored?.timing || {
      repeat: 'weekly',
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startDate: scheduleDate(),
      times: ['09:00'],
      timezone: 'Asia/Shanghai',
    },
  );
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  const [catalog, setCatalog] = useState<ProductSelection[]>(builtinProducts);
  const [catalogError, setCatalogError] = useState('');
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<DiscoveryQuery[]>([]);
  const [totalQueries, setTotalQueries] = useState(0);
  const [previewError, setPreviewError] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [activeJobs, setActiveJobs] = useState<ActiveAcquisitionJob[]>([]);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<Submission | null>(restored);
  const [sendConfirmation, setSendConfirmation] = useState<'submit' | 'retry' | null>(null);
  const [editing, setEditing] = useState<AcquisitionSchedule | null>(null);
  const [editError, setEditError] = useState('');
  const editPlan = editing?.id === editId ? editing : null;
  const previousEditId = useRef<string | null>(null);
  const locked = submitting || (!!pending && !editId);
  const submissionRef = useRef(false);
  const specificProductsRef = useRef(restored?.input.products || []);
  const patch = (changes: Partial<WorkflowInput>) =>
    setInput((current) => ({ ...current, ...changes }));
  const allProductScope = isAllProductScope(input);
  const selected = input.products || [];
  const hasProductSelection =
    allProductScope ||
    selected.length > 0 ||
    (input.product_scope === undefined && !!input.product.trim());
  const environmentPreference = input.environment_preference || 'all';
  const marketCountries = input.market_countries || (input.country ? [input.country] : []);
  const marketNames = marketCountries.map((country) => countryFor(country)?.zh || country);
  const marketCount = marketCountries.length;
  const multiCountry = marketCount > 1;
  const marketLabel = multiCountry
    ? `${marketCount} 个国家或地区`
    : input.country === WORLDWIDE_COUNTRY
      ? WORLDWIDE_LABEL
      : marketNames[0] || '请选择国家';
  const runTarget = targetCount * (marketCount || 1);
  const environmentLabels = {
    all: '室内室外均可',
    indoor: '优先室内窗饰',
    outdoor: '优先室外遮阳',
  };
  useEffect(() => {
    if (!rerunId || editId) return;
    let alive = true;
    setEditError('正在读取原任务…');
    acquisitionApi
      .job(rerunId)
      .then((job) => {
        if (!alive) return;
        if (job.sourceDeletedAt || job.scheduleId || !['completed', 'partial'].includes(job.status))
          throw new Error('只有已结束的单次来源可以重新执行');
        setInput({ ...editableInput(job.input), ...acquisitionOnly, hunter_grades: [] });
        setTargetCount(job.target);
        setRunMode('now');
        setEditError('');
      })
      .catch((cause) => {
        if (alive) setEditError(cause instanceof Error ? cause.message : '读取原任务失败');
      });
    return () => {
      alive = false;
    };
  }, [rerunId, editId]);
  useEffect(() => {
    if (!pending && params.get('mode') === 'scheduled') setRunMode('scheduled');
  }, [params.get('mode'), pending]);
  useEffect(() => {
    if (!editId) {
      if (previousEditId.current) {
        setInput({ ...initialInput, ...(restored ? editableInput(restored.input) : {}) });
        setTargetCount(restored?.target || 20);
        setName(restored?.name ?? null);
        setTiming(
          restored?.timing || {
            repeat: 'weekly',
            weekdays: [1, 2, 3, 4, 5, 6, 7],
            startDate: scheduleDate(),
            times: ['09:00'],
            timezone: 'Asia/Shanghai',
          },
        );
        setRunMode(restored?.mode || 'now');
        specificProductsRef.current = restored?.input.products || [];
        setError('');
      }
      previousEditId.current = null;
      setEditing(null);
      return;
    }
    previousEditId.current = editId;
    let alive = true;
    setEditError('');
    acquisitionApi
      .schedules()
      .then(({ schedules }) => {
        if (!alive) return;
        const plan = schedules.find((item) => item.id === editId);
        if (!plan || !['enabled', 'paused'].includes(plan.status))
          throw new Error('该计划已结束或不存在');
        setEditing(plan);
        setInput(editableInput(plan.input));
        setTargetCount(plan.input.target_count);
        setName(plan.name);
        setTiming(plan.timing);
        setRunMode('scheduled');
        specificProductsRef.current = plan.input.products || [];
      })
      .catch((cause) => {
        if (alive) setEditError(cause instanceof Error ? cause.message : '读取计划失败');
      });
    return () => {
      alive = false;
    };
  }, [editId]);
  useEffect(() => {
    if (tab !== 'new') return;
    let alive = true;
    acquisitionApi
      .status()
      .then((s) => {
        if (alive) {
          setStatus(s);
          setStatusError('');
        }
      })
      .catch((e) => {
        if (alive) setStatusError(e.message);
      });
    acquisitionApi
      .products()
      .then((data) => {
        if (alive) {
          setCatalog(data.products);
          setCatalogError('');
        }
      })
      .catch((e) => {
        if (alive) setCatalogError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [revision, tab]);
  useEffect(() => {
    if (tab !== 'new') return;
    let alive = true;
    const load = () =>
      acquisitionApi
        .activeJobs()
        .then((data) => {
          if (alive) setActiveJobs(data.jobs);
        })
        .catch(() => {});
    void load();
    const timer = setInterval(() => void load(), 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [tab]);
  useEffect(() => {
    if (tab !== 'new') return;
    const controller = new AbortController();
    setPreview([]);
    setTotalQueries(0);
    setPreviewError('');
    if (!hasProductSelection || !input.country) {
      setPreviewLoading(false);
      return () => controller.abort();
    }
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      acquisitionApi
        .searchPreview(input, controller.signal)
        .then((data) => {
          if (!controller.signal.aborted) {
            setPreview(data.queries);
            setTotalQueries(data.totalQueries ?? data.queries.length);
          }
        })
        .catch((e) => {
          if (!controller.signal.aborted) setPreviewError(e.message);
        })
        .finally(() => {
          if (!controller.signal.aborted) setPreviewLoading(false);
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [JSON.stringify(input), revision, tab]);
  const active = activeJobs.find(
    (job) => job.country === input.country || marketCountries.includes(job.country),
  );
  const scheduleName =
    name?.trim() ??
    `${multiCountry ? `${marketNames[0]}等 ${marketCount} 个市场` : input.country} · ${allProductScope ? ALL_PRODUCTS_LABEL : selected[0]?.label || input.product}`.slice(
      0,
      80,
    );
  let timingError = '';
  let nextRunAt: string | null = null;
  const zoneLabel = scheduleZoneLabel(timing.timezone);
  const countryZone = marketTimeZone(input.country);
  const effectiveTiming =
    editPlan || timing.repeat === 'once'
      ? timing
      : { ...timing, startDate: scheduleDate(timing.timezone, now) };
  function changeZone(timezone: string) {
    setTiming({
      ...timing,
      timezone,
      startDate: timing.repeat === 'once' ? timing.startDate : scheduleDate(timezone, now),
    });
  }
  if (runMode === 'scheduled') {
    try {
      nextRunAt = nextOccurrence(validateTiming(effectiveTiming, now), now);
    } catch (error) {
      timingError = (error as Error).message;
    }
  }
  const weeklyRuns = (timing.weekdays?.length ?? 0) * timing.times.length;
  const sourceError = !localDemo
    ? !config.sources.length
      ? '至少选择一种获客来源'
      : config.sources.some((s) => s === 'fair' || s === 'directory')
        ? '展会和行业名录暂不可加入任务。取消勾选后可运行官网获客。'
        : !config.sources.includes('web')
          ? '海关提单可在上方查询。提交自动获客任务请勾选官网。'
          : ''
    : config.sources.includes('customs') && !customsConnected
      ? '请先配置海关数据并测试连接'
      : !config.sources.length
        ? '至少选择一种获客来源'
        : config.sources.some((s) => unconfirmed[s])
          ? '请确认或取消正在预览的名录'
          : config.sources.some((s) => (s === 'fair' || s === 'directory') && !config[s].length)
            ? '请为选中的名录上传文件并确认导入'
            : config.sources.includes('customs') &&
                (!config.query.term.trim() ||
                  (config.query.start && config.query.end && config.query.start > config.query.end))
              ? '请检查海关查询词和日期'
              : '';
  const productFilters = allProductScope
    ? []
    : selected.flatMap((p) => [p.value, p.label, ...(p.aliases || [])]);
  const canSubmit =
    !sourceError &&
    status?.configured &&
    !statusError &&
    !previewError &&
    !previewLoading &&
    !!input.country &&
    hasProductSelection &&
    Number.isSafeInteger(targetCount) &&
    targetCount >= 1 &&
    (!multiCountry || targetCount <= 200) &&
    !timingError &&
    (runMode !== 'scheduled' || !!scheduleName) &&
    !(runMode === 'now' && active) &&
    (!editId || (!!editPlan && !editError)) &&
    (!rerunId || !editError);
  async function submit(retry = false, confirmedSending = false) {
    if (submissionRef.current || (!retry && (!canSubmit || locked))) return;
    if (localDemo) {
      submissionRef.current = true;
      setSubmitting(true);
      setError('');
      try {
        const { readStore, runTask, saveStore } = await import('../demo/sourceModel');
        const state = await runTask(
          readStore(),
          config,
          input.country,
          productFilters,
          scheduleName,
          targetCount,
        );
        saveStore(state);
        setParams({ tab: 'runs', job: state.runs[0].id });
      } catch (e) {
        setError('任务未保存：' + (e as Error).message);
      } finally {
        submissionRef.current = false;
        setSubmitting(false);
      }
      return;
    }
    const request = retry
      ? pending
      : {
          key: crypto.randomUUID(),
          input: input.auto_first_touch ? input : { ...input, ...acquisitionOnly },
          target: targetCount,
          mode: runMode,
          name: scheduleName,
          timing: effectiveTiming,
        };
    if (!request) return;
    if (!retry && request.mode === 'scheduled') {
      try {
        validateTiming(request.timing, Date.now());
      } catch (error) {
        setNow(Date.now());
        setError((error as Error).message);
        return;
      }
    }
    if (request.input.auto_first_touch && !confirmedSending) {
      setSendConfirmation(retry ? 'retry' : 'submit');
      return;
    }
    submissionRef.current = true;
    setSubmitting(true);
    setError('');
    if (!editPlan) {
      setPending(request);
      remember(request);
    }
    try {
      if (editPlan) {
        await acquisitionApi.updateSchedule(
          editPlan.id,
          request.name,
          request.input,
          request.target,
          request.timing,
          editPlan.sourceControlRevision || 0,
          confirmedSending,
        );
        notify('定时计划已更新');
        setParams({ tab: 'schedules' });
      } else if (request.mode === 'scheduled') {
        await acquisitionApi.createSchedule(
          request.name,
          request.input,
          request.target,
          request.timing,
          request.key,
          confirmedSending,
        );
        setPending(null);
        remember(null);
        patch(acquisitionOnly);
        notify('定时计划已创建并启用');
        setParams({ tab: 'schedules' });
      } else {
        const job = await acquisitionApi.createJob(
          request.input,
          request.target,
          request.key,
          confirmedSending,
        );
        setPending(null);
        remember(null);
        patch(acquisitionOnly);
        setActiveJobs((jobs) => [
          { id: job.id, country: job.input.country },
          ...jobs.filter((previous) => previous.id !== job.id),
        ]);
        notify('获客任务已开始');
        setParams({ tab: 'runs', job: job.id });
      }
    } catch (e) {
      const problem = e as Error & { status?: number };
      if (
        !editPlan &&
        problem.status &&
        [400, 403, 404, 409, 413, 415, 429, 503].includes(problem.status)
      ) {
        setPending(null);
        remember(null);
      }
      setError(problem.message || '提交结果待核对');
    } finally {
      setSubmitting(false);
      submissionRef.current = false;
    }
  }
  const summary = (
    <aside className="panel acq-summary" aria-label="任务摘要">
      <div className="acq-summary-heading">
        <span className="acq-step-number">
          <CheckCircle2 size={17} />
        </span>
        <div>
          <h2>任务摘要</h2>
          <p>确认这次要寻找的企业</p>
        </div>
      </div>
      <div className="acq-summary-block">
        <h3>目标客户</h3>
        <p>
          <strong>{marketLabel}</strong>
        </p>
        {input.country === WORLDWIDE_COUNTRY && (
          <p className="muted">
            搜索 {worldwideAcquisitionCountryNames.length}{' '}
            个可选市场。官网核实企业和产品后自动入库，属地查不到可留空。
          </p>
        )}
        {multiCountry && (
          <details className="acq-selected-markets">
            <summary>查看已选名单</summary>
            <p>{marketNames.join('、')}</p>
          </details>
        )}
        {allProductScope ? (
          <p>
            {ALL_PRODUCTS_LABEL}
            <small>{environmentLabels[environmentPreference]}</small>
          </p>
        ) : selected.length ? (
          <div className="acq-summary-products">
            {selected.slice(0, 3).map((p) => (
              <span key={p.value}>
                {p.label}
                <small>{directionLabels[p.direction]}</small>
              </span>
            ))}
            {selected.length > 3 && (
              <details>
                <summary>
                  共 {selected.length} 项产品 · 展开其余 {selected.length - 3} 项
                </summary>
                {selected.slice(3).map((p) => (
                  <span key={p.value}>
                    {p.label}
                    <small>{directionLabels[p.direction]}</small>
                  </span>
                ))}
              </details>
            )}
          </div>
        ) : (
          <p>{input.product || '尚未选择产品'}</p>
        )}
        <p>
          {input.customer_types?.length
            ? acquisition.customerTypes
                .filter((t) => input.customer_types!.includes(t.value))
                .map((t) => t.label)
                .join('、')
            : '不限搜索角色'}
        </p>
      </div>
      <div className="acq-summary-block">
        <h3>执行安排</h3>
        <p>
          每轮新增目标{' '}
          <strong className="acq-summary-count">
            {Number.isFinite(runTarget) ? runTarget : '—'}
          </strong>{' '}
          家
          {multiCountry && (
            <small>
              {marketCount} 个国家或地区，每个目标{' '}
              {Number.isFinite(targetCount) ? targetCount : '—'} 家
            </small>
          )}
        </p>
        {runMode === 'now' ? (
          <p>
            立即执行一轮
            {!localDemo && <small>离开页面后，服务端继续运行</small>}
          </p>
        ) : (
          <>
            <p>
              {scheduleRepeatLabel(timing)} · {timing.times.join('、')}
              <small>
                {timing.repeat === 'once' ? `${timing.startDate} · ` : ''}
                {zoneLabel}
              </small>
            </p>
            {timing.repeat !== 'once' && !timingError && (
              <p>
                完整一周 {weeklyRuns} 轮
                <small>
                  新增目标合计 {Number.isFinite(runTarget) ? weeklyRuns * runTarget : '—'}{' '}
                  家；实际收录可能少于目标
                </small>
              </p>
            )}
            <p>
              <small>下次执行（北京时间）</small>
              {timingError ? '请完善定时设置' : formatBeijingTime(nextRunAt)}
            </p>
            {timing.repeat !== 'once' && <small>持续执行，直到暂停或关闭</small>}
            <small>
              {timing.waitForPrevious
                ? '到期后等待上一轮结束，按原时点补跑'
                : '错过的时点跳过，不补跑'}
            </small>
          </>
        )}
      </div>
      <div className="acq-summary-block">
        <h3>获客后处理</h3>
        <p className={input.auto_first_touch ? 'acq-summary-sending' : ''}>
          <strong>{input.auto_first_touch ? '获客后自动首发' : '仅获客'}</strong>
          <small>
            {input.auto_first_touch
              ? '符合条件的未首发客户自动发送；无可用商务邮箱跳过本次'
              : '仅收录客户和研究资料'}
          </small>
          {!!input.hunter_grades?.length && (
            <small>自动补查联系人 · {input.hunter_grades.join('、')} 级</small>
          )}
          {input.auto_first_touch && input.auto_follow_up && (
            <small>首封未回复时按邮件中心的跟进序列执行</small>
          )}
        </p>
      </div>
      <div className="acq-summary-block">
        <h3>获客来源</h3>
        <p>
          {config.sources
            .filter((s) => localDemo || s === 'web')
            .map((s) => labels[s])
            .join('、') || '尚未选择'}
        </p>
        {!localDemo && config.sources.includes('customs') && config.sources.includes('web') && (
          <small>提单查询结果在「海关查询」中查看。</small>
        )}
        {sourceError && <small>{sourceError}</small>}
      </div>
      <button
        className="btn primary acq-submit"
        form="acquisition-create"
        type="submit"
        disabled={!canSubmit || locked}
      >
        {submitting ? (
          <LoaderCircle className="spin" size={17} />
        ) : runMode === 'scheduled' ? (
          <CalendarDays size={17} />
        ) : (
          <Play size={17} />
        )}
        {submitting
          ? '正在提交…'
          : editPlan
            ? '保存计划修改'
            : runMode === 'scheduled'
              ? '创建并启用计划'
              : '开始获客'}
        <ArrowRight size={16} />
      </button>
      {active && (
        <Link className="acq-active-link" to={'/automation?tab=runs&job=' + active.id}>
          {marketLabel}已有未结束任务 · 查看进度 <ArrowRight size={14} />
        </Link>
      )}
    </aside>
  );
  const taskViews = [
    { id: 'new', label: editPlan ? '编辑计划' : '新建任务', icon: Plus },
    { id: 'schedules', label: '定时计划', icon: CalendarDays },
    { id: 'runs', label: '执行记录', icon: History },
    { id: 'platforms', label: '平台过滤', icon: Filter },
    ...(DirectoryPrototype ? [{ id: 'directories', label: '行业名录', icon: ListChecks }] : []),
  ];
  return (
    <SectionWorkspace
      title="获客任务"
      icon={Zap}
      selected={tab}
      onSelect={(value) => {
        if (value === 'new' && tab !== 'new' && !pending) patch(acquisitionOnly);
        setParams(value === 'new' ? {} : { tab: value });
      }}
      sections={[{ items: taskViews }]}
    >
      <div className="acq-page section-page">
        {sendConfirmation && (
          <Modal title="确认自动发信" onClose={() => setSendConfirmation(null)}>
            <p>获客后，系统会向符合条件的客户自动发送首封开发邮件。</p>
            {(sendConfirmation === 'retry' ? pending?.input : input)?.auto_follow_up && (
              <p>首封未回复时，系统也会按跟进序列发送邮件。</p>
            )}
            <div className="modal-actions">
              <button className="btn secondary" onClick={() => setSendConfirmation(null)}>
                返回修改
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  setSendConfirmation(null);
                  void submit(sendConfirmation === 'retry', true);
                }}
              >
                确认授权自动发信
              </button>
            </div>
          </Modal>
        )}
        {tab === 'new' && (
          <PageHeading
            eyebrow="ACQUISITION"
            title={taskViews.find((view) => view.id === tab)!.label}
          >
            <button className="btn secondary" onClick={() => setRevision((n) => n + 1)}>
              <RefreshCw size={15} />
              刷新
            </button>
          </PageHeading>
        )}

        {tab === 'schedules' ? (
          <ScheduledAcquisition />
        ) : tab === 'runs' ? (
          SourceResults ? (
            <SourceResults />
          ) : (
            <ExecutionRecords selectedId={params.get('job') || undefined} />
          )
        ) : tab === 'directories' && DirectoryPrototype ? (
          <DirectoryPrototype />
        ) : tab === 'platforms' ? (
          <PlatformFilters key={revision} />
        ) : (
          <>
            {(statusError || (status && !status.configured)) && (
              <div className="acq-notice" role="status">
                <strong>{statusError || '请先配置获客服务连接'}</strong>
                <Link to="/settings">
                  前往API连接 <ArrowRight size={14} />
                </Link>
              </div>
            )}
            {catalogError && !allProductScope && (
              <div className="acq-notice">
                常用产品目录读取失败，当前可使用内置产品。
                <button type="button" onClick={() => setRevision((n) => n + 1)}>
                  重新读取
                </button>
              </div>
            )}
            {(editId && (editing?.id !== editId || editError)) || (rerunId && editError) ? (
              <div className="acq-notice" role="status">
                {editError || '正在读取计划…'}
                {editError && <Link to="/automation?tab=schedules">返回定时计划</Link>}
              </div>
            ) : null}
            {editPlan && (
              <div className="acq-notice" role="status">
                正在编辑“{editPlan.name}”。修改将在后续轮次生效，已开始的任务沿用原设置。
                <Link to="/automation?tab=schedules">取消编辑</Link>
              </div>
            )}
            {!editPlan && pending && !submitting && (
              <div className="acq-notice" role="status">
                <span>上次提交结果待核对，配置已保留。</span>
                <button className="btn secondary" onClick={() => void submit(true)}>
                  核对本次提交
                </button>
              </div>
            )}
            {error && (
              <p className="error-message" role="alert">
                {error}
              </p>
            )}
            <div
              className="acq-create-layout"
              style={editId && !editPlan ? { display: 'none' } : undefined}
            >
              <form
                id="acquisition-create"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit();
                }}
              >
                <fieldset className="acq-form-fields" disabled={locked}>
                  <SourceOptions
                    config={config}
                    update={setConfig}
                    onCustomsConnectionChange={setCustomsConnected}
                    settingsState={{
                      sourceTask: {
                        pathname: '/automation',
                        search: location.search,
                        state: { sourceDraft: { config, input, targetCount } },
                      },
                    }}
                    country={input.country}
                    countries={marketCountries}
                    customsSettingsOpen={customsSettingsOpen}
                    products={productFilters}
                    pending={(s, b) => setUnconfirmed((v) => ({ ...v, [s]: b }))}
                  />
                  <section className="panel acq-config-section">
                    <header>
                      <span className="acq-step-number">01</span>
                      <div>
                        <h2>目标客户</h2>
                        <p>选择国家、产品和搜索角色</p>
                      </div>
                    </header>
                    <AcquisitionCountryPicker
                      selected={marketCountries}
                      onChange={(countries) => {
                        patch(countrySelection(countries));
                        if (timing.timezone !== 'Asia/Shanghai')
                          changeZone(
                            countries.length === 1
                              ? (marketTimeZone(countries[0]) ?? 'Asia/Shanghai')
                              : 'Asia/Shanghai',
                          );
                      }}
                    />
                    {editPlan && !marketCount && !isCountryScope(editPlan.input) && (
                      <p className="acq-preference-help" role="status">
                        原获客范围
                        {`（${[editPlan.input.country, editPlan.input.region].filter(Boolean).join(' / ')}）`}
                        已停用，请重新选择目标国家或地区。
                      </p>
                    )}
                    <div className="acq-field-label">产品范围</div>
                    <div className="acq-scope-options" role="radiogroup" aria-label="产品范围">
                      <label className={allProductScope ? 'selected' : ''}>
                        <input
                          type="radio"
                          name="product-scope"
                          value="all"
                          checked={allProductScope}
                          onChange={() => {
                            specificProductsRef.current = selected;
                            patch({
                              product_scope: 'all',
                              products: [],
                              product: ALL_PRODUCTS_VALUE,
                            });
                          }}
                        />
                        <span>
                          {ALL_PRODUCTS_LABEL}
                          <small>日常广泛获客，系统自动扩展相关品类</small>
                        </span>
                      </label>
                      <label className={!allProductScope ? 'selected' : ''}>
                        <input
                          type="radio"
                          name="product-scope"
                          value="specific"
                          checked={!allProductScope}
                          onChange={() => {
                            const products = specificProductsRef.current;
                            patch({
                              product_scope: 'specific',
                              products,
                              product: products.map((product) => product.value).join(', '),
                            });
                          }}
                        />
                        <span>
                          指定产品
                          <small>用于专项开发，已选产品会限制本次获客范围</small>
                        </span>
                      </label>
                    </div>
                    {!allProductScope && (
                      <>
                        <p className="acq-preference-help">
                          选择本次要开发的产品，满足其中任意一种即可；成品、材料配件均可选择。
                        </p>
                        <ProductPicker
                          catalog={catalog}
                          selected={selected}
                          disabled={locked}
                          onSaved={(product) =>
                            setCatalog((current) => [
                              ...current.filter(
                                (item) => item.value.toLowerCase() !== product.value.toLowerCase(),
                              ),
                              product,
                            ])
                          }
                          onChange={(products) => {
                            specificProductsRef.current = products;
                            patch({
                              product_scope: 'specific',
                              products,
                              product: products.map((product) => product.value).join(', '),
                            });
                          }}
                        />
                        {!hasProductSelection && (
                          <p className="acq-preference-help">请至少选择一个产品后开始获客。</p>
                        )}
                      </>
                    )}
                    {allProductScope && (
                      <>
                        <div className="acq-field-label">
                          产品偏好<span>选填 · 调整寻找重点</span>
                        </div>
                        <div
                          className="acq-environment-options"
                          role="radiogroup"
                          aria-label="产品偏好"
                        >
                          {(['all', 'indoor', 'outdoor'] as const).map((value) => (
                            <label
                              key={value}
                              className={environmentPreference === value ? 'selected' : ''}
                            >
                              <input
                                type="radio"
                                name="environment-preference"
                                value={value}
                                checked={environmentPreference === value}
                                onChange={() => patch({ environment_preference: value })}
                              />
                              {environmentLabels[value]}
                            </label>
                          ))}
                        </div>
                      </>
                    )}
                    <div className="acq-field-label">
                      搜索角色<span>可多选。按官网核实实际经营角色。</span>
                    </div>
                    <div className="acq-role-options">
                      {acquisition.customerTypes
                        .filter((t) => t.value !== 'other')
                        .map((type) => (
                          <label
                            className={input.customer_types?.includes(type.value) ? 'selected' : ''}
                            key={type.value}
                          >
                            <input
                              type="checkbox"
                              value={type.value}
                              checked={!!input.customer_types?.includes(type.value)}
                              onChange={(e) =>
                                patch({
                                  customer_types: e.target.checked
                                    ? [...(input.customer_types || []), type.value]
                                    : input.customer_types?.filter((v) => v !== type.value),
                                })
                              }
                            />
                            {type.label}
                          </label>
                        ))}
                    </div>
                  </section>
                  <section className="panel acq-config-section">
                    <header>
                      <span className="acq-step-number">02</span>
                      <div>
                        <h2>执行安排</h2>
                        <p>确定每轮数量，以及何时开始运行</p>
                      </div>
                    </header>
                    <label className="acq-block-label">
                      {multiCountry ? '每个国家或地区的新增企业目标' : '每轮新增企业目标'}
                      <div className="acq-quantity">
                        <input
                          aria-label="本次新增客户目标"
                          type="number"
                          min={1}
                          max={multiCountry ? 200 : undefined}
                          step={1}
                          required
                          value={Number.isNaN(targetCount) ? '' : targetCount}
                          onChange={(e) => setTargetCount(e.target.valueAsNumber)}
                        />
                        <span>家</span>
                      </div>
                    </label>
                    <p className="acq-preference-help">
                      {multiCountry
                        ? `每轮依次运行 ${marketCount} 个国家或地区，每国目标 1–200 家，按去重后实际新增收录计数。`
                        : '按去重后实际新增收录计数，每个执行时间点各运行一轮。'}
                    </p>
                    <div className="acq-quantity-presets">
                      {[5, 10, 20, 50, 100, 200].map((n) => (
                        <button
                          type="button"
                          className={targetCount === n ? 'selected' : ''}
                          key={n}
                          onClick={() => setTargetCount(n)}
                        >
                          {n} 家
                        </button>
                      ))}
                    </div>
                    {!editPlan && (
                      <div className="acq-run-mode" role="radiogroup" aria-label="执行方式">
                        {[
                          ['now', '立即获客'],
                          ['scheduled', '定时获客'],
                        ].map(([value, label]) => (
                          <label className={runMode === value ? 'selected' : ''} key={value}>
                            <input
                              type="radio"
                              name="run-mode"
                              value={value}
                              disabled={localDemo && value === 'scheduled'}
                              checked={runMode === value}
                              onChange={() => setRunMode(value)}
                            />
                            {value === 'now' ? <Play size={17} /> : <CalendarDays size={17} />}
                            {label}
                          </label>
                        ))}
                      </div>
                    )}
                    {runMode === 'scheduled' && (
                      <div className="acq-schedule-config">
                        <div className="acq-field-label">
                          <CalendarDays size={16} />
                          定时设置<span>{zoneLabel}</span>
                        </div>
                        <label className="acq-block-label">
                          排程时区
                          <select
                            value={timing.timezone}
                            onChange={(e) => changeZone(e.target.value)}
                          >
                            <option value="Asia/Shanghai">北京时间</option>
                            {countryZone && countryZone !== 'Asia/Shanghai' && (
                              <option value={countryZone}>{scheduleZoneLabel(countryZone)}</option>
                            )}
                            {timing.timezone !== 'Asia/Shanghai' &&
                              timing.timezone !== countryZone && (
                                <option value={timing.timezone}>{zoneLabel}</option>
                              )}
                          </select>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={Boolean(timing.waitForPrevious)}
                            onChange={(e) =>
                              setTiming({ ...timing, waitForPrevious: e.target.checked })
                            }
                          />
                          到期后排队补跑
                        </label>
                        <div className="acq-run-mode" role="radiogroup" aria-label="重复方式">
                          {(
                            [
                              ['once', '仅执行一次'],
                              ['weekly', '重复执行'],
                            ] as const
                          ).map(([value, label]) => (
                            <label
                              className={timing.repeat === value ? 'selected' : ''}
                              key={value}
                            >
                              <input
                                type="radio"
                                name="schedule-repeat"
                                value={value}
                                checked={timing.repeat === value}
                                onChange={() =>
                                  setTiming({
                                    ...timing,
                                    repeat: value,
                                    times:
                                      value === 'once' ? timing.times.slice(0, 1) : timing.times,
                                  })
                                }
                              />
                              {label}
                            </label>
                          ))}
                        </div>
                        {timing.repeat !== 'once' && (
                          <div className="acq-weekday-field">
                            <div className="acq-field-label" id="acq-weekday-label">
                              每周执行日<span>可多选</span>
                            </div>
                            <ToggleGroup.Root
                              type="multiple"
                              className="acq-weekdays"
                              aria-labelledby="acq-weekday-label"
                              value={(timing.weekdays ?? []).map(String)}
                              disabled={locked}
                              onValueChange={(values) =>
                                setTiming({
                                  ...timing,
                                  repeat: 'weekly',
                                  weekdays: values.map(Number).sort((a, b) => a - b),
                                })
                              }
                            >
                              {weekdays.map(({ value, label }) => (
                                <ToggleGroup.Item
                                  key={value}
                                  value={String(value)}
                                  aria-label={label}
                                >
                                  {label}
                                </ToggleGroup.Item>
                              ))}
                            </ToggleGroup.Root>
                          </div>
                        )}
                        {timing.repeat === 'once' && (
                          <label className="acq-block-label">
                            执行日期
                            <input
                              aria-label="执行日期"
                              type="date"
                              min={scheduleDate(timing.timezone, now)}
                              required
                              value={timing.startDate}
                              onChange={(e) => setTiming({ ...timing, startDate: e.target.value })}
                            />
                          </label>
                        )}
                        <div className="acq-time-list">
                          {timing.times.map((time, i) => (
                            <div key={i}>
                              <label>
                                {timing.repeat === 'once' ? '执行时间' : `执行时间 ${i + 1}`}
                                <input
                                  aria-label={`执行时间 ${i + 1}（${zoneLabel}）`}
                                  type="time"
                                  required
                                  value={time}
                                  onChange={(e) =>
                                    setTiming({
                                      ...timing,
                                      times: timing.times.map((t, index) =>
                                        index === i ? e.target.value : t,
                                      ),
                                    })
                                  }
                                />
                              </label>
                              {timing.repeat !== 'once' && (
                                <button
                                  type="button"
                                  aria-label={`删除执行时间 ${i + 1}`}
                                  disabled={timing.times.length === 1}
                                  onClick={() =>
                                    setTiming({
                                      ...timing,
                                      times: timing.times.filter((_, index) => index !== i),
                                    })
                                  }
                                >
                                  <X size={16} />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                        {timing.repeat !== 'once' && (
                          <button
                            type="button"
                            className="acq-text-button"
                            disabled={timing.times.length >= 24}
                            onClick={() => {
                              const available = Array.from(
                                { length: 24 },
                                (_, h) => `${String(h).padStart(2, '0')}:00`,
                              ).find((t) => !timing.times.includes(t));
                              if (available)
                                setTiming({ ...timing, times: [...timing.times, available] });
                            }}
                          >
                            <Plus size={15} />
                            添加执行时间
                          </button>
                        )}
                        <label className="acq-block-label">
                          计划名称
                          <input
                            aria-label="计划名称"
                            maxLength={80}
                            required
                            value={name ?? scheduleName}
                            onChange={(e) => setName(e.target.value)}
                          />
                        </label>
                        {timingError && (
                          <p className="error-message" role="alert">
                            {timingError}
                          </p>
                        )}
                      </div>
                    )}
                  </section>
                  <section className="panel acq-config-section">
                    <header>
                      <span className="acq-step-number">03</span>
                      <div>
                        <h2>获客后处理</h2>
                        <p>配置联系人补查和首封邮件</p>
                      </div>
                    </header>
                    <label className="acq-hunter-switch">
                      <input
                        type="checkbox"
                        checked={Boolean(input.hunter_grades?.length)}
                        disabled={
                          localDemo ||
                          (!status?.contactLookupConfigured && !input.hunter_grades?.length)
                        }
                        onChange={(event) =>
                          patch({ hunter_grades: event.target.checked ? ['A'] : [] })
                        }
                      />
                      自动补查联系人
                    </label>
                    {!status?.contactLookupConfigured && !localDemo && (
                      <p className="acq-preference-help">
                        请先在{' '}
                        <Link to="/settings?tab=contact-lookup" target="_blank" rel="noreferrer">
                          API 连接
                        </Link>{' '}
                        配置联系人查询服务。
                        <button
                          type="button"
                          className="acq-text-button"
                          onClick={() => setRevision((n) => n + 1)}
                        >
                          重新检查连接
                        </button>
                      </p>
                    )}
                    {!!input.hunter_grades?.length && (
                      <fieldset className="acq-hunter-grades">
                        <legend>适用评级</legend>
                        {hunterGrades.map((grade) => (
                          <label key={grade}>
                            <input
                              type="checkbox"
                              checked={input.hunter_grades?.includes(grade)}
                              disabled={
                                input.hunter_grades?.length === 1 &&
                                input.hunter_grades.includes(grade)
                              }
                              onChange={(event) => {
                                const current = input.hunter_grades || [];
                                const selected = event.target.checked
                                  ? [...current, grade]
                                  : current.filter((value) => value !== grade);
                                patch({
                                  hunter_grades: hunterGrades.filter((value) =>
                                    selected.includes(value),
                                  ),
                                });
                              }}
                            />{' '}
                            {grade} 级
                          </label>
                        ))}
                        <p className="acq-preference-help">
                          仅补查本轮新入库的客户。已有采购负责人及其商务邮箱时跳过，结果需人工确认。
                        </p>
                      </fieldset>
                    )}
                    <div className="acq-followup-options" role="radiogroup" aria-label="获客后处理">
                      <label className={!input.auto_first_touch ? 'selected' : ''}>
                        <input
                          type="radio"
                          name="acquisition-followup"
                          checked={!input.auto_first_touch}
                          onChange={() => patch(acquisitionOnly)}
                        />
                        <span>
                          <strong>仅获客</strong>
                          <small>收录企业和研究资料，由你后续处理。</small>
                        </span>
                      </label>
                      <label className={input.auto_first_touch ? 'selected' : ''}>
                        <input
                          type="radio"
                          name="acquisition-followup"
                          disabled={localDemo}
                          checked={input.auto_first_touch === true}
                          onChange={() => patch({ auto_first_touch: true })}
                        />
                        <span>
                          <strong>获客后自动首发</strong>
                          <small>
                            符合条件、尚未首发的客户自动发送；无可用商务邮箱跳过本次，其他缺项保留原因。
                          </small>
                        </span>
                      </label>
                    </div>
                    {input.auto_first_touch && (
                      <label>
                        <input
                          type="checkbox"
                          checked={input.auto_follow_up === true}
                          onChange={(event) => patch({ auto_follow_up: event.target.checked })}
                        />
                        首封未回复时按跟进序列执行（定时计划用于后续轮次）
                      </label>
                    )}
                    {input.auto_first_touch && (
                      <p className="acq-preference-help">
                        根据客户经营证据匹配最新已审核产品和可用邮箱。同一企业只安排一封首信。
                      </p>
                    )}
                  </section>
                </fieldset>
                <section className="panel acq-search-strategy">
                  <details>
                    <summary>
                      <span>
                        <Search size={17} />
                        搜索词与搜索策略
                      </span>
                      <span>
                        {previewLoading ? '正在生成…' : `${totalQueries} 条查询`}
                        <ChevronDown size={15} />
                      </span>
                    </summary>
                    <p className="muted">
                      系统根据产品、范围和搜索角色生成查询。执行记录显示实际查询及产出。
                    </p>
                    {totalQueries > preview.length && (
                      <p className="muted">预览展示其中 {preview.length} 条查询。</p>
                    )}
                    {previewError && (
                      <p className="error-message" role="alert">
                        {previewError}
                      </p>
                    )}
                    <ol>
                      {preview.map((q, i) => (
                        <li key={`${q.country}:${q.query}`}>
                          <small>
                            {i + 1} ·{' '}
                            {q.source_kind === 'social_post'
                              ? '社媒帖子搜索'
                              : q.source_kind === 'social_profile'
                                ? '社媒主页搜索'
                                : '官网搜索'}{' '}
                            · {q.country || WORLDWIDE_LABEL}
                          </small>
                          <span>{q.query}</span>
                        </li>
                      ))}
                    </ol>
                  </details>
                </section>
              </form>
              {summary}
            </div>
          </>
        )}
      </div>
    </SectionWorkspace>
  );
}

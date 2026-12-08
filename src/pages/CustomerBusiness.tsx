import { FollowupDetail } from '../components/FollowupDetail';
import { Fragment, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronDown, Mail, RefreshCw } from 'lucide-react';
import { PageHeading } from '../components/PageHeading';
import { MailReplyHistory } from '../components/MailReplyHistory';
import { MailMessageBody } from '../components/MailMessageBody';
import { DeskList, PriorityAction } from '../components/FollowupDesk';
import {
  customerBusinessApi,
  followupDeskApi,
  type DeskPage,
  type FollowupTaskDetail,
  type FollowupTaskPage,
  type FollowupTaskSummary,
} from '../services/customerBusiness';
import { mailFollowupsPath } from '../domain/outreach-page-paths.mjs';
import { formatBeijingTime } from '../domain/date-time.mjs';
import './CustomerBusiness.css';

const queues = [
  {
    id: 'all',
    label: '全部状态',
    description: '默认隐藏已停止的追信。暂停或关闭追信请进入所属发送计划。',
  },
  {
    id: 'scheduled',
    label: '待执行',
    description: '查看待执行或正在提交的追信。',
  },
  { id: 'completed', label: '已发出', description: '查看已发出的首封开发信和追信。' },
  { id: 'bounced', label: '已拒收', description: '查看原邮箱已确认的退信。' },
  {
    id: 'skipped',
    label: '已跳过',
    description: '核对跳过首封或追信的客户、所属计划及原始原因。',
  },
  {
    id: 'review',
    label: '待核实',
    description: '核对发送失败、被拒收或发送结果不确定的邮件。',
  },
  { id: 'upcoming', label: '近七天待执行', description: '核对未来七天已经排期的追信。' },
  { id: 'responded', label: '回信后停止', description: '核对客户回信和已停止的追信。' },
  {
    id: 'approval',
    label: '待审核',
    description: '核对 AI 回复草稿和需要人工处理的客户来信。',
  },
  { id: 'priority', label: '重点跟进', description: '查看业务员手动标记的客户。' },
] as const;
const statuses = {
  bounced: '已拒收',
  pending: '待执行',
  sending: '提交中',
  accepted: '已发出',
  unknown: '待核实',
  failed: '发送失败',
  skipped: '已跳过',
  cancelled: '已停止',
};
const mailKinds = {
  first: '首封开发信',
  sent: '追信邮件',
  prepared: '本次准备的追信',
  reply: '相关客户来信',
};
const errorText = (error: unknown) => (error instanceof Error ? error.message : '读取失败');
const statusLabel = (task: FollowupTaskSummary) =>
  task.replied ? '回信后停止' : statuses[task.status];
const when = (value?: string | null) => (value ? formatBeijingTime(value) : '—');
const stepLabel = (task: FollowupTaskSummary) => {
  if (task.mailType === 'followup') return `第 ${task.step} 次追信`;
  if (task.status === 'bounced') return '首封退信';
  if (task.status === 'skipped') return '首封已跳过';
  return '首封开发信';
};
const taskTime = (task: FollowupTaskSummary) =>
  task.status === 'bounced' ? task.dueAt : task.sentAt || task.dueAt || task.firstSentAt;
const taskTiming = (task: FollowupTaskSummary) => {
  if (task.recovery) return task.step === 1 ? '历史补发' : '第一封跟进发出后满 7 天';
  if (task.day != null) return `首封后第 ${task.day} 天`;
};
const channels = [
  { id: 'tasks', label: '跟进任务' },
  { id: 'replies', label: '来信跟进' },
  { id: 'approval', label: '待审核' },
  { id: 'priority', label: '重点跟进' },
];
const taskQueues = queues.filter((item) => !['approval', 'priority'].includes(item.id));

function TaskDetail({
  task,
  revision,
  refresh,
}: {
  task: FollowupTaskSummary;
  revision: number;
  refresh: () => void;
}) {
  const [result, setResult] = useState<{ detail?: FollowupTaskDetail; error?: string }>({});
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    customerBusinessApi.followup(task.id, controller.signal).then(
      (detail) => {
        if (!controller.signal.aborted) setResult({ detail });
      },
      (error) => {
        if (!controller.signal.aborted) setResult({ error: errorText(error) });
      },
    );
    return () => controller.abort();
  }, [task.id, task.status, task.reason, revision]);
  if (result.error) return <p role="alert">{result.error}</p>;
  const detail = result.detail;
  if (!detail) return <p role="status">正在读取任务详情…</p>;
  const latest = detail.messages.at(-1);
  const mail = detail.messages.find((m) => m.id === selected) || latest;
  return (
    <FollowupDetail
      id={'detail-' + task.id}
      title={task.customerName + ' · ' + stepLabel(task)}
      subtitle={
        <Link
          to={'/inbox?' + new URLSearchParams({ tab: 'campaigns', campaignId: task.campaignId })}
        >
          {task.campaignName || '查看所属计划'}
        </Link>
      }
      actions={
        <>
          {' '}
          <PriorityAction id={task.customerId} refresh={refresh} />
          <Link className="btn secondary" to={'/leads?lead=' + encodeURIComponent(task.customerId)}>
            客户档案
          </Link>
          {detail.thread && (
            <Link
              className="btn secondary"
              to={
                '/inbox?' +
                new URLSearchParams({
                  tab: 'inbox',
                  thread: detail.thread,
                  mailboxId: detail.originalMailboxId || task.mailboxId,
                  customerId: task.customerId,
                })
              }
            >
              查看原会话
            </Link>
          )}
        </>
      }
      events={
        <>
          {' '}
          <dl>
            <dt>
              {task.mailType === 'first' && task.sentAt
                ? '首封发送时间（北京）'
                : '计划时间（北京）'}
            </dt>
            <dd>{when(taskTime(task))}</dd>
            {detail.attemptedAt && (
              <>
                <dt>提交时间</dt>
                <dd>{when(detail.attemptedAt)}</dd>
              </>
            )}
            {detail.sentAt && (
              <>
                <dt>服务商接受时间</dt>
                <dd>{when(detail.sentAt)}</dd>
              </>
            )}
            <dt>最新状态</dt>
            <dd>
              <strong>{statusLabel(task)}</strong>
              {detail.recordedAt && ' · ' + when(detail.recordedAt)}
            </dd>
          </dl>
          {task.reason && <p>{task.reason}</p>}
          {task.replied && !detail.messages.some((m) => m.kind === 'reply') && (
            <p>当前记录没有可核对的来信原文。</p>
          )}
          {!detail.thread && <p>当前记录尚未关联原会话。</p>}
          {(detail.day != null || detail.instruction) && (
            <details>
              <summary>
                本步规则{detail.policyRevision ? ' · V' + detail.policyRevision : ''}
              </summary>
              {detail.policyName && <p>{detail.policyName}</p>}
              {taskTiming(task) && <p>{taskTiming(task)}</p>}
              {detail.instruction && <p>{detail.instruction}</p>}
            </details>
          )}
        </>
      }
    >
      {' '}
      <div className="followup-mail-tabs" aria-label="关联邮件">
        {detail.messages.map((m) => (
          <button
            className="btn secondary"
            key={m.id}
            aria-pressed={m.id === mail?.id}
            onClick={() => setSelected(m.id)}
          >
            {mailKinds[m.kind]}
          </button>
        ))}
      </div>
      {!mail && task.status === 'skipped' && (
        <article>
          <h3>跳过原因</h3>
          <p>{task.reason || '记录未保存具体原因。'}</p>
        </article>
      )}
      {mail && (
        <article>
          <h3>{mail.subject || '（无主题）'}</h3>
          <div className="followup-mail-meta">
            发件人 {mail.from} · 收件人 {mail.to}
            <br />
            {when(mail.at)}
          </div>
          {mail.bodyText || mail.bodyHtml || mail.bodyUnavailable ? (
            <MailMessageBody key={mail.id} message={mail} collapseQuotes />
          ) : (
            <p>原始记录暂未保存邮件正文。</p>
          )}
        </article>
      )}
    </FollowupDetail>
  );
}

export function CustomerBusiness({
  mailboxes = [],
}: { mailboxes?: { id: string; email: string }[] } = {}) {
  const [params, setParams] = useSearchParams();
  const replies = params.get('view') === 'replies';
  const state = params.get('state');
  const legacyQueue =
    (
      { candidate: 'completed', attention: 'review', pending: 'scheduled' } as Record<
        string,
        string
      >
    )[state || ''] || state;
  const queue = queues.find((q) => q.id === (params.get('queue') || legacyQueue)) || queues[0];
  const [refresh, setRefresh] = useState(0),
    [opened, setOpened] = useState(params.get('task')?.replace(/^task_/, '') || '');
  const extra = queue.id === 'approval' || queue.id === 'priority';
  const channel = replies ? 'replies' : extra ? queue.id : 'tasks';
  const mailboxId = params.get('mailboxId') || 'all';
  const mailType = params.get('mailType') || 'all';
  const key = params.toString();
  const [desk, setDesk] = useState<{ key: string; data?: DeskPage; error?: string }>();
  const requestedQuery = params.get('q') || '';
  const [query, setQuery] = useState(requestedQuery);
  const [result, setResult] = useState<{ key: string; data?: FollowupTaskPage; error?: string }>();
  function update(values: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(values)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
  }
  useEffect(() => {
    if (replies) return;
    const c = new AbortController();
    let busy = false;
    async function load() {
      if (busy) return;
      busy = true;
      try {
        const filters = new URLSearchParams(key);
        if (extra) {
          const data = await followupDeskApi.list(filters, c.signal);
          if (!c.signal.aborted) {
            setDesk({ key, data });
            setResult({ key });
          }
        } else {
          const data = await customerBusinessApi.followups(filters, c.signal);
          if (!c.signal.aborted) setResult({ key, data });
        }
      } catch (error) {
        if (!c.signal.aborted) setResult({ key, error: errorText(error) });
      } finally {
        busy = false;
      }
    }
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 30000);
    return () => {
      clearInterval(timer);
      c.abort();
    };
  }, [key, refresh, replies, extra]);
  const selectedTask = params.get('task');
  useEffect(() => setOpened(selectedTask?.replace(/^task_/, '') || ''), [selectedTask]);
  useEffect(() => setQuery(requestedQuery), [requestedQuery]);
  const shown = result?.key === key ? result : undefined,
    data = shown?.data;
  const deskData = desk?.key === key ? desk.data : undefined;
  const pagination = extra ? deskData : data;
  const scoped = params.has('customerId') || params.has('campaignId');
  const title = replies ? '邮箱来信跟进' : queue.id === 'all' ? '跟进任务' : queue.label;
  const taskIsOpen = (task: FollowupTaskSummary) =>
    opened === task.id ||
    (!!selectedTask && task.id.startsWith('bounce-') && opened === 'candidate-' + task.id.slice(7));
  return (
    <section role="tabpanel" aria-labelledby="outreach-tab-followups">
      <div className="business-page">
        <PageHeading
          eyebrow="AUTOMATIC FOLLOW-UP"
          title={title}
          description={replies ? '按原会话查看客户来信与回复。' : queue.description}
        >
          <button type="button" className="btn secondary" onClick={() => setRefresh((n) => n + 1)}>
            <RefreshCw size={15} />
            刷新
          </button>
        </PageHeading>
        <nav className="followup-mail-tabs" aria-label="跟进工作区">
          {channels.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="btn secondary"
              aria-pressed={id === channel}
              onClick={() => {
                setOpened('');
                update({
                  view: id === 'replies' ? 'replies' : '',
                  queue: ['approval', 'priority'].includes(id) ? id : '',
                  state: '',
                  task: '',
                  page: '',
                  q: '',
                  bucket: '',
                  asOf: '',
                  mailType: '',
                });
              }}
            >
              {label}
            </button>
          ))}
        </nav>
        {replies ? (
          <MailReplyHistory
            key={key}
            revision={refresh}
            initialBusinessKind={params.get('businessKind') || 'all'}
            initialKind={params.get('kind') || ''}
            initialMailboxId={mailboxId}
            customerId={params.get('customerId') || ''}
            threadId={params.get('thread') || ''}
          />
        ) : (
          <>
            <form
              className="business-filters"
              onSubmit={(e) => {
                e.preventDefault();
                setOpened('');
                update({ q: query.trim(), page: '', task: '' });
              }}
            >
              {channel === 'tasks' && (
                <>
                  <label>
                    状态
                    <select
                      aria-label="状态"
                      value={queue.id}
                      onChange={(event) => {
                        setOpened('');
                        update({
                          queue: event.target.value === 'all' ? '' : event.target.value,
                          state: '',
                          bucket: '',
                          asOf: '',
                          task: '',
                          page: '',
                          mailType: '',
                        });
                      }}
                    >
                      {taskQueues.map(({ id, label }) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {queue.id === 'completed' && (
                    <label>
                      邮件类型
                      <select
                        aria-label="邮件类型"
                        value={['first', 'followup'].includes(mailType) ? mailType : 'all'}
                        onChange={(event) => {
                          setOpened('');
                          update({
                            mailType: event.target.value === 'all' ? '' : event.target.value,
                            page: '',
                            task: '',
                          });
                        }}
                      >
                        <option value="all">全部邮件类型</option>
                        <option value="first">首封开发信</option>
                        <option value="followup">追信</option>
                      </select>
                    </label>
                  )}
                </>
              )}
              {channel !== 'priority' && (mailboxes.length > 0 || mailboxId !== 'all') && (
                <label>
                  {channel === 'approval' ? '收件邮箱' : '发件邮箱'}
                  <select
                    aria-label={channel === 'approval' ? '收件邮箱' : '发件邮箱'}
                    value={mailboxId}
                    onChange={(event) => {
                      setOpened('');
                      update({
                        mailboxId: event.target.value === 'all' ? '' : event.target.value,
                        page: '',
                        task: '',
                      });
                    }}
                  >
                    <option value="all">全部邮箱</option>
                    {mailboxes.map(({ id, email }) => (
                      <option key={id} value={id}>
                        {email}
                      </option>
                    ))}
                    {mailboxId !== 'all' && !mailboxes.some(({ id }) => id === mailboxId) && (
                      <option value={mailboxId}>原邮箱（未配置）</option>
                    )}
                  </select>
                </label>
              )}
              <label>
                搜索客户、邮箱或计划{' '}
                <input
                  type="search"
                  maxLength={160}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <button className="btn secondary">搜索</button>
              {(scoped ||
                params.has('task') ||
                params.has('bucket') ||
                params.has('state') ||
                params.has('q') ||
                params.has('mailboxId') ||
                params.has('mailType')) && (
                <Link to={mailFollowupsPath({ queue: queue.id === 'all' ? '' : queue.id })}>
                  清除筛选
                </Link>
              )}
            </form>
            {extra && !shown?.error && (
              <DeskList
                key={key}
                queue={queue.id}
                data={deskData}
                refresh={() => setRefresh((n) => n + 1)}
              />
            )}
            {shown?.error && <p role="alert">{shown.error}</p>}
            {!extra && !shown && <p role="status">正在读取任务…</p>}
            {!extra && data && data.items.length === 0 && (
              <div className="followup-empty" role="status">
                <Mail size={24} />
                <strong>
                  {queue.id === 'completed'
                    ? '该筛选范围暂无已发出的邮件'
                    : scoped
                      ? '该筛选范围暂无追信任务'
                      : '暂无符合条件的追信任务'}
                </strong>
                <p>可以调整搜索词或切换任务队列。</p>
              </div>
            )}
            {!extra && !!data?.items.length && (
              <div className="followup-list">
                <div className="followup-columns followup-list-head" aria-hidden="true">
                  <span>客户 / 收件邮箱</span>
                  <span>跟进步骤</span>
                  <span>时间（北京）</span>
                  <span>执行状态</span>
                  <span />
                </div>
                {data.items.map((task) => (
                  <Fragment key={task.id}>
                    <button
                      type="button"
                      className="followup-columns followup-row"
                      aria-expanded={taskIsOpen(task)}
                      aria-controls={taskIsOpen(task) ? 'detail-' + task.id : undefined}
                      onClick={() => setOpened(taskIsOpen(task) ? '' : task.id)}
                    >
                      <span className="followup-name">
                        <strong>{task.customerName || task.customerId}</strong>
                        <small>{task.recipient}</small>
                      </span>
                      <span>
                        {stepLabel(task)}
                        {task.status === 'skipped' && <small>{task.reason}</small>}
                        {taskTiming(task) && <small>{taskTiming(task)}</small>}
                      </span>
                      <span className="followup-time">
                        <time dateTime={taskTime(task) || undefined}>{when(taskTime(task))}</time>
                        <small>
                          {task.status === 'bounced'
                            ? '退信记录'
                            : task.sentAt
                              ? '发送时间'
                              : task.status === 'skipped'
                                ? '跳过记录'
                                : '计划执行'}
                        </small>
                      </span>
                      <span className={'followup-status ' + task.status}>{statusLabel(task)}</span>
                      <ChevronDown size={15} />
                    </button>
                    {taskIsOpen(task) && (
                      <TaskDetail
                        task={task}
                        revision={refresh}
                        refresh={() => setRefresh((n) => n + 1)}
                      />
                    )}
                  </Fragment>
                ))}
              </div>
            )}
            {pagination?.total != null &&
              pagination.page != null &&
              pagination.pageSize != null &&
              pagination.total > pagination.pageSize && (
                <nav className="business-page-controls" aria-label="追信任务分页">
                  <button
                    className="btn secondary"
                    disabled={pagination.page === 1}
                    onClick={() => update({ page: String(pagination.page! - 1) })}
                  >
                    上一页
                  </button>
                  <span>
                    第 {pagination.page} / {Math.ceil(pagination.total / pagination.pageSize)} 页 ·
                    共 {pagination.total} 条
                  </span>
                  <button
                    className="btn secondary"
                    disabled={pagination.page * pagination.pageSize >= pagination.total}
                    onClick={() => update({ page: String(pagination.page! + 1) })}
                  >
                    下一页
                  </button>
                </nav>
              )}
          </>
        )}
      </div>
    </section>
  );
}

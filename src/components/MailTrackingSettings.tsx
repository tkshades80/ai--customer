import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { outreachApi } from '../outreachApi';
import { formatBeijingTime } from '../domain/date-time.mjs';
import { Modal } from './ui';
import './MailReturnFlow.css';

const path = '/api/v1/connections/mail-tracking';
type Status = { requested: boolean; enabled: boolean; origin: string; hasSecret: boolean };
type RecipientOptions = { recipients: string[]; recipientVersion: number };
type Verification = {
  id: string;
  number: string;
  state: 'sending' | 'waiting' | 'verified' | 'failed' | 'unknown' | 'no_signal';
  sender: string;
  mailboxId: string;
  recipient: string;
  opened: number;
  clicked: number;
  note: string;
  to: string | null;
};
type Settings = Status &
  RecipientOptions & {
    source: 'workspace' | 'environment';
    keySource: 'workspace' | 'environment' | 'none';
    allowedOrigins: string[];
    retiring: { origin: string; until: string; routed: boolean }[];
    keyRetirements: string[];
    routeMissing: boolean;
    retentionMissing: boolean;
    version: number;
    failed: boolean;
    retentionDays: number;
    senders: { id: string; email: string }[];
    target: string;
    verification: Verification | null;
  };
const statusNames: Record<Verification['state'], string> = {
  sending: '正在发送验证邮件',
  waiting: '验证邮件已发出，等待打开与点击',
  verified: '受控回流验证成功',
  failed: '验证邮件发送失败，可重试',
  unknown: '验证邮件发送结果待核实',
  no_signal: '尚未收到完整回流信号，可重试',
};
const sourceNames = { workspace: '工作区保存值', environment: '运行环境默认值', none: '未配置' };
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '操作未完成，请重试';

async function request<T>(suffix = '', init: RequestInit = {}) {
  const response = await fetch(path + suffix, init);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw Object.assign(new Error(data?.error || '邮件回流操作未完成，请重试'), {
      status: response.status,
    });
  return data as T;
}

function stateText(data: Settings) {
  if (data.failed) return '签名密钥暂时无法读取';
  if (!data.requested) return '追踪未启用';
  if (!data.enabled) return '追踪配置未完整';
  return data.verification ? statusNames[data.verification.state] : '公网回流已配置，待验证';
}

export function MailTrackingSettings() {
  const [data, setData] = useState<Settings>();
  const [restricted, setRestricted] = useState<Status>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [origin, setOrigin] = useState('');
  const [retainPreviousOrigin, setRetainPreviousOrigin] = useState(false);
  const [rotate, setRotate] = useState(false);
  const [mailboxId, setMailboxId] = useState('');
  const [selectedRecipient, setRecipient] = useState('');
  const [recipientDraft, setRecipientDraft] = useState<RecipientOptions>();
  const [newAddress, setNewAddress] = useState('');
  const [recipientError, setRecipientError] = useState('');
  const recipient = data?.recipients.includes(selectedRecipient) ? selectedRecipient : '';
  const nonce = useRef<{ requestId: string; mailboxId: string; recipient: string } | null>(null);

  function setForm(value: Settings) {
    setData(value);
    setRecipient((current) => (value.recipients.includes(current) ? current : ''));
    setEnabled(value.requested);
    setOrigin(value.origin);
    setRetainPreviousOrigin(false);
  }
  async function load(signal?: AbortSignal) {
    setLoading(true);
    setError('');
    try {
      const value = await request<Settings>('', { signal });
      if (!signal?.aborted) setForm(value);
    } catch (error) {
      if (signal?.aborted) return;
      setError(errorText(error));
      if ([401, 403, 503].includes((error as { status?: number }).status || 0)) {
        setData(undefined);
        try {
          const current = await outreachApi<Status>('/mail-return/status', { signal });
          if (!signal?.aborted) setRestricted(current);
        } catch {}
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, []);
  const attemptState = data?.verification?.state;
  useEffect(() => {
    if (
      busy ||
      loading ||
      !attemptState ||
      !['waiting', 'sending', 'unknown'].includes(attemptState)
    )
      return;
    const controller = new AbortController();
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending || document.hidden) return;
      pending = true;
      request<Settings>('', { signal: controller.signal })
        .then((value) => {
          if (!controller.signal.aborted)
            setData((current) =>
              current?.version === value.version &&
              current.recipientVersion <= value.recipientVersion
                ? value
                : current,
            );
        })
        .catch(() => {})
        .finally(() => {
          pending = false;
        });
    }, 3000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [attemptState, busy, loading]);

  const changingOrigin = !!data?.origin && data.hasSecret && origin.trim() !== data.origin;
  const needsRetention = changingOrigin && !retainPreviousOrigin;
  async function save(generateKey = false) {
    if (!data || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const value = await request<Settings>('', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: data.version,
          enabled,
          origin,
          retainPreviousOrigin,
          generateKey,
        }),
      });
      setForm(value);
      setRotate(false);
      setNotice(generateKey ? '新签名密钥已保存' : '邮件回流配置已保存');
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function saveRecipients() {
    if (!recipientDraft || busy) return;
    setBusy(true);
    setRecipientError('');
    setNotice('');
    try {
      const value = await request<RecipientOptions>('/recipients', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(recipientDraft),
      });
      setData((current) => current && { ...current, ...value });
      setRecipient((current) => (value.recipients.includes(current) ? current : ''));
      setRecipientDraft(undefined);
      setNotice('受控收件地址已保存');
    } catch (error) {
      setRecipientError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!data?.enabled || !recipient || busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    if (
      !nonce.current ||
      nonce.current.mailboxId !== mailboxId ||
      nonce.current.recipient !== recipient
    )
      nonce.current = { requestId: crypto.randomUUID(), mailboxId, recipient };
    try {
      const verification = await request<Verification>('/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nonce.current),
      });
      setData({ ...data, verification });
      nonce.current = null;
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status && status < 500) nonce.current = null;
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mail-return">
      <h1>邮件回流</h1>
      {error && <p role="alert">{error}</p>}
      {loading && !data && <p role="status">正在读取追踪配置…</p>}
      {!data && restricted && (
        <p role="status">{restricted.enabled ? '追踪已启用' : '追踪未启用'}</p>
      )}
      {data && (
        <>
          <p role="status">{stateText(data)}</p>
          <form
            className="mail-tracking-settings"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <label className="mail-tracking-switch">
              <input
                type="checkbox"
                checked={enabled}
                disabled={busy}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              启用新邮件追踪
            </label>
            <label className="mail-tracking-origin">
              公网 HTTPS 回流地址
              <input
                aria-label="公网 HTTPS 回流地址"
                type="url"
                list="mail-tracking-origins"
                value={origin}
                maxLength={1500}
                placeholder="https://mail.example.com"
                disabled={busy}
                onChange={(event) => {
                  setOrigin(event.target.value);
                  setRetainPreviousOrigin(false);
                }}
              />
            </label>
            <datalist id="mail-tracking-origins">
              {data.allowedOrigins.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
            <p className="muted">
              工作区保存值优先于运行环境默认值，关闭后停止为新邮件加签。当前配置来自
              {sourceNames[data.source]}。
            </p>
            <p>签名密钥：{data.hasSecret ? '已配置 · ' + sourceNames[data.keySource] : '未配置'}</p>
            {!!data.keyRetirements.length && (
              <ul aria-label="旧签名密钥保留期限">
                {data.keyRetirements.map((until, index) => (
                  <li key={until + index}>旧签名可验证至 {formatBeijingTime(until)}</li>
                ))}
              </ul>
            )}
            {(data.routeMissing || data.retentionMissing || !data.allowedOrigins.length) && (
              <p role="alert">请联系运维登记并保持当前及保留期限内的公网回调路由。</p>
            )}
            {!!data.retiring.length && (
              <ul aria-label="旧回流地址保留期限">
                {data.retiring.map(({ origin, until, routed }) => (
                  <li key={origin}>
                    {origin} · 保留至 {formatBeijingTime(until)} ·{' '}
                    {routed ? '已登记路由' : '缺少路由登记'}
                  </li>
                ))}
              </ul>
            )}
            {changingOrigin && (
              <label className="mail-tracking-switch">
                <input
                  type="checkbox"
                  checked={retainPreviousOrigin}
                  disabled={busy}
                  onChange={(event) => setRetainPreviousOrigin(event.target.checked)}
                />
                我已保留旧地址的 DNS、HTTPS 与回调路由至少 {data.retentionDays} 天
              </label>
            )}
            <div className="mail-return-actions">
              <button
                type="submit"
                className="btn primary"
                disabled={busy || loading || needsRetention || data.failed}
              >
                保存配置
              </button>
              {!rotate && (
                <button
                  type="button"
                  className="btn secondary"
                  disabled={busy || needsRetention || data.failed}
                  onClick={() => (data.hasSecret ? setRotate(true) : void save(true))}
                >
                  {data.hasSecret ? '轮换签名密钥' : '生成签名密钥'}
                </button>
              )}
              {rotate && (
                <>
                  <p>新邮件将使用新签名。旧签名继续验证 {data.retentionDays} 天，请保留原地址。</p>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy || needsRetention}
                    onClick={() => void save(true)}
                  >
                    确认轮换
                  </button>
                  <button type="button" className="btn secondary" onClick={() => setRotate(false)}>
                    取消轮换
                  </button>
                </>
              )}
            </div>
          </form>
          <section className="mail-tracking-settings" aria-label="受控回流验证">
            <h2>受控回流验证</h2>
            <p>在选定的受控收件箱打开图片并点击验证链接，再核对同一编号的两个回流信号。</p>
            {!data.enabled && <p role="status">启用并完成邮件追踪配置后即可发送验证邮件。</p>}
            {!data.senders.length && <p role="status">请先在邮件中心验证发件邮箱。</p>}
            {!data.recipients.length && (
              <p role="status">暂无受控收件地址。请先添加并保存测试邮箱。</p>
            )}
            {!data.target && <p role="status">服务器尚未配置有效的验证链接。</p>}
            <form
              className="mail-return-filters"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <label>
                发件邮箱
                <select
                  aria-label="验证发件邮箱"
                  value={mailboxId}
                  disabled={busy || !data.senders.length}
                  onChange={(event) => setMailboxId(event.target.value)}
                >
                  <option value="">请选择发件邮箱</option>
                  {data.senders.map(({ id, email }) => (
                    <option key={id} value={id}>
                      {email}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                受控收件地址
                <select
                  aria-label="受控收件地址"
                  value={recipient}
                  disabled={busy || !data.recipients.length}
                  onChange={(event) => setRecipient(event.target.value)}
                >
                  <option value="">请选择受控地址</option>
                  {data.recipients.map((email) => (
                    <option key={email} value={email}>
                      {email}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn secondary"
                disabled={busy || loading}
                onClick={() => {
                  setNewAddress('');
                  setRecipientError('');
                  setRecipientDraft({
                    recipients: data.recipients,
                    recipientVersion: data.recipientVersion,
                  });
                }}
              >
                管理收件地址
              </button>
              <button
                className="btn primary"
                disabled={
                  busy ||
                  loading ||
                  !data.enabled ||
                  !mailboxId ||
                  !recipient ||
                  !data.target ||
                  attemptState === 'sending' ||
                  (attemptState === 'unknown' &&
                    data.verification?.mailboxId === mailboxId &&
                    data.verification.recipient === recipient)
                }
              >
                {attemptState === 'failed' || attemptState === 'no_signal'
                  ? '重试验证邮件'
                  : '发送验证邮件'}
              </button>
            </form>
            {recipientDraft && (
              <Modal title="管理收件地址" onClose={() => !busy && setRecipientDraft(undefined)}>
                <div className="modal-body mail-tracking-recipient-editor">
                  <p>仅可使用尚未接入邮件中心的测试邮箱。保存后更新验证邮件的收件地址。</p>
                  <form
                    className="mail-return-filters"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const address = newAddress.trim().toLowerCase();
                      if (!address) return;
                      if (recipientDraft.recipients.includes(address)) {
                        setRecipientError(`${address} 已在受控收件地址列表中`);
                        return;
                      }
                      setRecipientDraft({
                        ...recipientDraft,
                        recipients: [...recipientDraft.recipients, address],
                      });
                      setNewAddress('');
                      setRecipientError('');
                    }}
                  >
                    <label>
                      测试邮箱
                      <input
                        type="email"
                        autoComplete="off"
                        maxLength={254}
                        disabled={busy}
                        value={newAddress}
                        onChange={(event) => {
                          setNewAddress(event.target.value);
                          setRecipientError('');
                        }}
                      />
                    </label>
                    <button className="btn secondary" disabled={busy || !newAddress.trim()}>
                      添加
                    </button>
                  </form>
                  {recipientError && <p role="alert">{recipientError}</p>}
                  {recipientDraft.recipients.length ? (
                    <ul aria-label="测试邮箱列表">
                      {recipientDraft.recipients.map((email) => (
                        <li key={email}>
                          <span>{email}</span>
                          <button
                            type="button"
                            className="btn secondary"
                            aria-label={`移除 ${email}`}
                            disabled={busy}
                            onClick={() => {
                              setRecipientDraft({
                                ...recipientDraft,
                                recipients: recipientDraft.recipients.filter(
                                  (address) => address !== email,
                                ),
                              });
                              setRecipientError('');
                            }}
                          >
                            移除
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p role="status">列表为空。保存后将无法选择收件地址或发送验证邮件。</p>
                  )}
                  <div className="modal-actions">
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={busy}
                      onClick={() => setRecipientDraft(undefined)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy || !!newAddress.trim()}
                      onClick={() => void saveRecipients()}
                    >
                      {busy ? '正在保存…' : '保存收件地址'}
                    </button>
                  </div>
                </div>
              </Modal>
            )}
            {data.verification && (
              <div className="mail-return-actions">
                <span>
                  验证编号 {data.verification.number} · {data.verification.sender} →{' '}
                  {data.verification.recipient}
                </span>
                {data.verification.note && <span>{data.verification.note}</span>}
                <span>
                  打开请求 {data.verification.opened} 次 · 点击请求 {data.verification.clicked} 次
                </span>
                {data.verification.to && <Link to={data.verification.to}>查看验证邮件回流</Link>}
              </div>
            )}
          </section>
        </>
      )}
      {notice && <p role="status">{notice}</p>}
      <div className="mail-return-actions">
        <button className="btn secondary" disabled={busy || loading} onClick={() => void load()}>
          刷新状态
        </button>
        <Link className="btn secondary" to="/inbox?tab=return-flow">
          返回回流分析
        </Link>
      </div>
    </section>
  );
}

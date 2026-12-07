import { connectionRequest } from '../services/socialConnections';
import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { WhatsAppAttachment } from './WhatsAppAttachment';
import { WhatsAppProjectEditor } from './WhatsAppProjectEditor';
import { WhatsAppReplyPreview } from './WhatsAppReplyPreview';
import { MailKnowledgeScope } from '../components/MailKnowledgeScope';
import {
  ArrowLeft,
  Building2,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Facebook,
  Globe2,
  History,
  Inbox as InboxIcon,
  Instagram,
  Linkedin,
  LockKeyhole,
  MessageCircle,
  MessagesSquare,
  PanelRight,
  Phone,
  Plus,
  Search,
  Send,
  Settings2,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import {
  channelIds,
  channels,
  isInbox,
  isConversation,
  isMessageList,
  type Message,
  statuses,
  type Channel,
  type Conversation,
  type Inbox,
  type Status,
  type WhatsAppProject,
  type WhatsAppThread,
  type WhatsAppDraftSource,
} from './socialCommunication';
import './SocialCommunicationPrototype.css';

const listShareKey = 'shadeflow.social.listShare';

function ConversationDivider({
  share,
  onChange,
}: {
  share: number;
  onChange: (share: number, save: boolean) => void;
}) {
  const drag = useRef<{ startX: number; width: number; next: number } | null>(null);
  function resize(divider: HTMLElement, width: number) {
    const workspace = divider.parentElement;
    if (!workspace) return share;
    const style = getComputedStyle(workspace);
    const total =
      workspace.clientWidth -
      parseFloat(style.getPropertyValue('--social-nav-width')) -
      parseFloat(style.getPropertyValue('--social-details-width'));
    const min = parseFloat(style.getPropertyValue('--social-list-min'));
    const max = total - parseFloat(style.getPropertyValue('--social-thread-min'));
    if (!Number.isFinite(min + max) || max < min) return share;
    return Math.min(max, Math.max(min, width)) / total;
  }
  return (
    <div
      className="social-divider"
      role="separator"
      tabIndex={0}
      aria-label="调整会话列表宽度"
      aria-orientation="vertical"
      aria-valuenow={Math.round(share * 100)}
      title="拖动调整会话列表宽度"
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        const divider = event.currentTarget;
        const width = divider.previousElementSibling?.getBoundingClientRect().width ?? 0;
        drag.current = { startX: event.clientX, width, next: share };
        divider.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        current.next = resize(event.currentTarget, current.width + event.clientX - current.startX);
        onChange(current.next, false);
      }}
      onLostPointerCapture={() => {
        if (drag.current) onChange(drag.current.next, true);
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const width =
          event.currentTarget.previousElementSibling?.getBoundingClientRect().width ?? 0;
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? Infinity
              : width + (event.key === 'ArrowLeft' ? -24 : 24);
        onChange(resize(event.currentTarget, next), true);
      }}
    />
  );
}

const channelIcons = {
  whatsapp: Phone,
  facebook: Facebook,
  linkedin: Linkedin,
  x: null,
  instagram: Instagram,
};
type DialogState = {
  channel?: Channel;
  ticket?: string;
  inbox?: Inbox;
  reauthorize?: Inbox;
  linked?: Inbox;
};
const reauthorizationKey = 'shadeflow.social.reauthorization';
function reauthorizationTarget(channel: Channel) {
  try {
    const target: unknown = JSON.parse(sessionStorage.getItem(reauthorizationKey) ?? 'null');
    return isInbox(target) && target.channel === channel ? target : undefined;
  } catch {
    return undefined;
  }
}
function clearReauthorization() {
  try {
    sessionStorage.removeItem(reauthorizationKey);
  } catch {
    /* Restricted browsers may disable tab storage. */
  }
}

function ChannelIcon({ channel }: { channel: Channel }) {
  const Icon = channelIcons[channel];
  return (
    <span className="social-channel-icon" data-channel={channel} aria-hidden="true">
      {Icon ? <Icon size={14} strokeWidth={2.2} /> : '𝕏'}
    </span>
  );
}

function Avatar({ conversation, brand }: { conversation: Conversation; brand?: Channel }) {
  const [failedUrl, setFailedUrl] = useState('');
  const avatarUrl = conversation.avatarUrl;
  return (
    <span className="social-avatar" data-tone={conversation.tone} aria-hidden="true">
      {avatarUrl && avatarUrl !== failedUrl ? (
        <img
          src={avatarUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(avatarUrl)}
        />
      ) : (
        conversation.name
          .split(' ')
          .slice(0, 2)
          .map((part) => part[0])
          .join('')
      )}
      {brand && <ChannelIcon channel={brand} />}
    </span>
  );
}

function ContactAliasEditor({
  conversation,
  onSave,
}: {
  conversation: Conversation;
  onSave: (changes: Pick<Conversation, 'name' | 'contactAlias'>) => void;
}) {
  const [value, setValue] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    if (value === undefined || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await connectionRequest('threads/' + conversation.id + '/contact-name', {
        name: value,
      });
      if (typeof result.name !== 'string' || typeof result.contactAlias !== 'string')
        throw new Error('无法确认备注名是否已保存。');
      onSave({ name: result.name, contactAlias: result.contactAlias });
      setValue(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法保存备注名，请重试。');
    } finally {
      setBusy(false);
    }
  }

  if (value === undefined)
    return (
      <button
        type="button"
        className="social-button"
        onClick={() => setValue(conversation.contactAlias ?? '')}
      >
        {conversation.contactAlias ? '编辑备注名' : '设置备注名'}
      </button>
    );

  return (
    <form className="social-contact-alias" onSubmit={save}>
      <label>
        联系人备注名
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={100}
          disabled={busy}
          autoFocus
        />
      </label>
      <small>留空可恢复默认显示。</small>
      {error && <small role="alert">{error}</small>}
      <div className="social-whatsapp-actions">
        <button type="submit" className="social-button social-primary" disabled={busy}>
          保存备注名
        </button>
        <button
          type="button"
          className="social-button"
          disabled={busy}
          onClick={() => {
            setError('');
            setValue(undefined);
          }}
        >
          取消
        </button>
      </div>
    </form>
  );
}

function Empty({ title, description }: { title: string; description: string }) {
  return (
    <div className="social-empty">
      <span>
        <MessagesSquare size={23} />
      </span>
      <strong>{title}</strong>
      <p>{description}</p>
    </div>
  );
}

type Asset = {
  id: string;
  name: string;
  account: string;
  register?: boolean;
  coexistence?: boolean;
};
const whatsappMethods = { meta: 'Meta Cloud API', baileys: 'Baileys 扫码（非官方）' } as const;
type WhatsAppMethod = keyof typeof whatsappMethods;
const providers = {
  whatsapp: { label: 'WhatsApp Business' },
  facebook: {
    label: 'Facebook',
    detail: '登录管理公共主页的 Facebook 账号，授权 Messenger 消息权限。',
  },
  instagram: { label: 'Instagram', detail: '登录 Instagram 专业账号并授权私信访问。' },
  linkedin: { label: 'LinkedIn', detail: '通过 Oktopost Inbox 连接已授权的 LinkedIn 公司主页。' },
  x: { label: 'X', detail: '使用 X 账号授权读取和发送私信。' },
};
function InboxDialog({
  state,
  projects,
  onClose,
  onSave,
}: {
  state: DialogState;
  projects: WhatsAppProject[];
  onClose: () => void;
  onSave: (inbox: Inbox) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [channel, setChannel] = useState(
    state.inbox?.channel ?? state.linked?.channel ?? state.channel,
  );
  const [name, setName] = useState(
    state.inbox?.name ?? state.linked?.name ?? state.reauthorize?.name ?? '',
  );
  const [manual, setManual] = useState(false);
  const methods: WhatsAppMethod[] = state.reauthorize ? ['meta'] : ['meta', 'baileys'];
  const [enabledMethods, setEnabledMethods] = useState<WhatsAppMethod[]>([]);
  const [method, setMethod] = useState<WhatsAppMethod>('meta');
  const whatsappAvailable = enabledMethods.includes(method);
  const [link, setLink] = useState<{ id: string } | undefined>(state.linked);
  const baileys = Boolean(link) || method === 'baileys';
  const [linkInfo, setLinkInfo] = useState<{
    status: string;
    qr?: string;
    issue?: string;
    inbox?: Inbox;
  }>();
  const [project, setProject] = useState(state.inbox?.projectId ?? null);
  const [mode, setMode] = useState(state.inbox?.mode ?? 'draft');
  const [override, setOverride] = useState(typeof state.inbox?.instruction === 'string');
  const [instruction, setInstruction] = useState(state.inbox?.instruction ?? '');
  const [materialIds, setMaterialIds] = useState(state.inbox?.materialIds ?? null);
  const [handoffText, setHandoffText] = useState(state.inbox?.handoffText ?? '');
  const [eligibility, setEligibility] = useState('');
  const [checkingEligibility, setCheckingEligibility] = useState(false);
  const eligibilityRequest = useRef<AbortController | null>(null);
  const whatsappSettings = state.inbox?.transport !== undefined;
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ticket, setTicket] = useState(state.ticket ?? '');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selected, setSelected] = useState('');
  const selectedAsset = assets.find((asset) => asset.id === selected);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => {
      pending.current?.abort();
      eligibilityRequest.current?.abort();
    };
  }, []);
  async function checkEligibility() {
    if (!state.inbox || checkingEligibility) return;
    const controller = new AbortController();
    eligibilityRequest.current = controller;
    setCheckingEligibility(true);
    setEligibility('');
    try {
      const result = await connectionRequest(
        'inboxes/' + encodeURIComponent(state.inbox.id) + '/agent-eligibility',
        undefined,
        controller.signal,
      );
      setEligibility(
        result.eligible === true
          ? '此号码符合 Meta Business Agent 资格。'
          : result.eligible === false
            ? `此号码暂不符合资格。${result.reason || ''}`
            : result.reason,
      );
    } catch (e) {
      if (!controller.signal.aborted)
        setEligibility(e instanceof Error ? e.message : '资格查询失败，请重试。');
    } finally {
      if (!controller.signal.aborted) setCheckingEligibility(false);
    }
  }
  useEffect(() => {
    if (!channel || state.inbox || link) return;
    const controller = new AbortController();
    setReady(false);
    setError('');
    if (channel === 'whatsapp' && !ticket) {
      setEnabledMethods([]);
      setMethod('meta');
    }
    void connectionRequest(
      ticket ? 'sessions/' + encodeURIComponent(ticket) + '/assets' : channel + '/availability',
      undefined,
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        if (ticket) {
          if (
            data.channel !== channel ||
            !Array.isArray(data.assets) ||
            !data.assets.every(
              (a: Asset) =>
                a &&
                typeof a.id === 'string' &&
                a.id &&
                typeof a.name === 'string' &&
                typeof a.account === 'string',
            )
          )
            throw new Error('无法读取授权账号。');
          const target = state.reauthorize;
          const choices = target
            ? data.assets.filter((asset: Asset) => asset.account === target.account)
            : data.assets;
          setAssets(choices);
          setSelected(choices[0]?.id ?? '');
          setName(target?.name ?? choices[0]?.name ?? '');
          if (!choices.length)
            throw new Error(target ? '授权结果不包含原收件箱账号。' : '此授权下没有可接入的账号。');
        } else if (channel === 'whatsapp') {
          const enabled = (Object.keys(whatsappMethods) as WhatsAppMethod[]).filter(
            (key) => data[key] === true && (key === 'meta' || !state.reauthorize),
          );
          setEnabledMethods(enabled);
          setMethod(enabled[0] ?? 'meta');
        } else if (data.available !== true) {
          throw new Error('该渠道尚未配置。');
        }
        setReady(true);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message || '连接失败。');
      });
    return () => controller.abort();
  }, [channel, ticket, attempt, state.inbox, state.reauthorize, link]);

  useEffect(() => {
    if (!link) return;
    const controller = new AbortController();
    const path = 'whatsapp/baileys/' + encodeURIComponent(link.id);
    let wait: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const result = await connectionRequest(path, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setLinkInfo(result);
        setError('');
        if (result.status !== 'connected') wait = setTimeout(update, 1500);
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : '读取扫码状态失败。');
          wait = setTimeout(update, 2500);
        }
      }
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(wait);
    };
  }, [link, attempt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!channel || busy) return;
    if (!state.inbox && !ready && !link) return;
    if (channel === 'whatsapp' && !state.inbox && !link && !ticket && !whatsappAvailable) return;
    const form = event.currentTarget;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      if (state.inbox) {
        const { inbox } = await connectionRequest(
          'inboxes/' + encodeURIComponent(state.inbox.id),
          {
            name: name.trim(),
            ...(whatsappSettings && {
              version: state.inbox.version,
              projectId: project,
              mode: project ? mode : 'draft',
              instruction: override ? instruction.trim() : null,
              materialIds,
              handoffText,
            }),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (!isInbox(inbox) || inbox.id !== state.inbox.id || inbox.channel !== channel)
          throw new Error('无法确认收件箱保存结果。');
        onSave(inbox);
        return;
      }
      if (baileys && !ticket) {
        if (linkInfo?.status === 'connected' && link) {
          if (
            !isInbox(linkInfo.inbox) ||
            linkInfo.inbox.id !== link.id ||
            linkInfo.inbox.transport !== 'baileys'
          )
            throw new Error('无法确认已关联的号码。');
          onSave(linkInfo.inbox);
          return;
        }
        if (link) {
          setLinkInfo(
            await connectionRequest('whatsapp/baileys/' + link.id, {}, controller.signal),
          );
          setAttempt((n) => n + 1);
        } else {
          const result = await connectionRequest(
            'whatsapp/baileys',
            { name: name.trim() },
            controller.signal,
          );
          if (typeof result.id !== 'string' || !/^baileys-[a-f0-9-]{36}$/.test(result.id))
            throw new Error('无法确认扫码会话。');
          setLinkInfo(result);
          setLink({ id: result.id });
        }
      } else if (ticket) {
        const result = await connectionRequest(
          'sessions/' + encodeURIComponent(ticket) + '/bind',
          {
            assetId: selected,
            name: name.trim(),
            pin: new FormData(form).get('pin'),
            ...(state.reauthorize?.transport === 'meta' && {
              inboxId: state.reauthorize.id,
              inboxVersion: state.reauthorize.version,
            }),
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const inbox = result.inbox;
        if (
          !isInbox(inbox) ||
          inbox.channel !== channel ||
          (state.reauthorize && inbox.id !== state.reauthorize.id)
        )
          throw new Error('无法确认账号接入结果。');
        onSave(inbox);
      } else if (
        channel === 'whatsapp' ||
        channel === 'linkedin' ||
        (channel === 'facebook' && manual)
      ) {
        const result = await connectionRequest(
          channel + '/verify',
          Object.fromEntries(new FormData(form)),
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (typeof result.session !== 'string' || !result.session)
          throw new Error('账号验证失败，请核对凭据。');
        form.reset();
        setTicket(result.session);
      } else {
        const result = await connectionRequest(
          channel + '/start',
          { returnPath: '/social?view=settings' },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        const target = new URL(result.authorizationUrl);
        const allowed = {
          facebook: ['www.facebook.com'],
          instagram: ['www.instagram.com'],
          linkedin: ['www.linkedin.com'],
          x: ['x.com', 'twitter.com'],
        };
        if (
          target.protocol !== 'https:' ||
          !allowed[channel].includes(target.hostname) ||
          target.username ||
          target.password
        )
          throw new Error('平台授权地址无效。');
        if (state.reauthorize)
          sessionStorage.setItem(reauthorizationKey, JSON.stringify(state.reauthorize));
        else clearReauthorization();
        window.location.assign(target.href);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '连接失败。');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog
      className={whatsappSettings ? 'social-dialog social-project-editor' : 'social-dialog'}
      ref={dialog}
      onClose={() => {
        if (link && !state.linked && linkInfo?.status !== 'connected')
          void connectionRequest('whatsapp/baileys/' + link.id + '/cancel', {}).catch(() => {});
        onClose();
      }}
      aria-labelledby="social-inbox-dialog-title"
    >
      <header>
        <h2 id="social-inbox-dialog-title">
          {channel && <ChannelIcon channel={channel} />}
          {state.inbox
            ? '编辑收件箱'
            : ticket
              ? '选择授权账号'
              : link
                ? '扫描 WhatsApp 二维码'
                : channel
                  ? '连接 ' + channels[channel].name
                  : '添加收件箱'}
        </h2>
        <button
          className="social-icon-button"
          aria-label="关闭"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
      </header>
      {!channel ? (
        <div className="social-dialog-options">
          {channelIds.map((id) => (
            <button
              key={id}
              onClick={() => {
                setChannel(id);
                setManual(false);
              }}
            >
              <ChannelIcon channel={id} />
              <span>
                <strong>{channels[id].name}</strong>
                <small>{channels[id].mode}</small>
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        </div>
      ) : (
        <form onSubmit={submit}>
          <div className="social-dialog-fields">
            {state.inbox ? (
              <div className="social-setup-channel">
                <ChannelIcon channel={channel} />
                <strong>{state.inbox.account}</strong>
              </div>
            ) : link ? (
              <div className="social-whatsapp-qr">
                {linkInfo?.status === 'connected' ? (
                  <p role="status">
                    {linkInfo.inbox?.account} 已连接。完成后可绑定项目并设置回复方式。
                  </p>
                ) : (
                  <>
                    <p>在手机 WhatsApp 打开「已关联设备」，选择「关联设备」后扫描二维码。</p>
                    {linkInfo?.qr?.startsWith('data:image/png;base64,') ? (
                      <img
                        src={linkInfo.qr}
                        width={208}
                        height={208}
                        alt="WhatsApp 关联设备二维码"
                      />
                    ) : (
                      <p role="status">
                        {linkInfo?.status === 'disconnected'
                          ? linkInfo.issue || '连接已中断，请重新连接。'
                          : '正在等待有效二维码…'}
                      </p>
                    )}
                  </>
                )}
              </div>
            ) : ticket ? (
              <label>
                已授权账号
                <select
                  value={selected}
                  onChange={(e) => {
                    setSelected(e.target.value);
                    setName(assets.find((a) => a.id === e.target.value)?.name ?? '');
                  }}
                >
                  {assets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {a.account}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <>
                {channel !== 'whatsapp' && (
                  <p>
                    {channel === 'facebook' && manual
                      ? '使用具有 Messenger 消息权限的公共主页令牌。'
                      : providers[channel].detail}
                  </p>
                )}
                {channel === 'whatsapp' && !ready && !error && (
                  <p role="status">正在检查接入方式…</p>
                )}
                {channel === 'whatsapp' &&
                  (ready || error) &&
                  (methods.length > 1 ? (
                    <label>
                      接入方式
                      <select
                        disabled={busy}
                        value={method}
                        onChange={(e) => {
                          setMethod(e.target.value as WhatsAppMethod);
                          if (ready) setError('');
                        }}
                      >
                        {methods.map((key) => (
                          <option key={key} value={key}>
                            {whatsappMethods[key]}
                            {ready && !enabledMethods.includes(key) ? '（未配置）' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <p>{whatsappMethods[method]}</p>
                  ))}
                {channel === 'whatsapp' && ready && !whatsappAvailable && (
                  <p role="status">
                    {method === 'meta'
                      ? '管理员尚未配置 Meta Cloud API。'
                      : '管理员尚未配置 Baileys 扫码。'}
                  </p>
                )}
                {channel === 'facebook' && (
                  <label>
                    接入方式
                    <select
                      disabled={busy}
                      value={manual ? 'manual' : 'login'}
                      onChange={(e) => {
                        setManual(e.target.value === 'manual');
                        if (ready) setError('');
                      }}
                    >
                      <option value="login">Facebook 管理员登录</option>
                      <option value="manual">主页令牌接入</option>
                    </select>
                  </label>
                )}
                {channel === 'facebook' && manual && (
                  <>
                    <label>
                      公共主页 ID
                      <input required pattern="[0-9]+" name="pageId" autoComplete="off" />
                    </label>
                    <label>
                      Page Access Token
                      <input type="password" required name="accessToken" autoComplete="off" />
                    </label>
                  </>
                )}
                {channel === 'linkedin' && (
                  <>
                    <label>
                      Oktopost 数据中心
                      <select name="region">
                        <option value="us">美国</option>
                        <option value="eu">欧洲</option>
                      </select>
                    </label>
                    <label>
                      Oktopost Account ID
                      <input required name="accountId" autoComplete="off" />
                    </label>
                    <label>
                      Oktopost API Key
                      <input required type="password" name="apiKey" autoComplete="off" />
                    </label>
                  </>
                )}
                {channel === 'whatsapp' && ready && method === 'meta' && (
                  <>
                    <p>
                      先在 Meta 开通 Cloud API。希望保留手机 Business App
                      时，请先确认号码已开通同号共存。
                    </p>
                    <label>
                      WhatsApp Business Account ID
                      <input
                        name="businessAccountId"
                        required
                        inputMode="numeric"
                        pattern="[0-9]+"
                        autoComplete="off"
                        disabled={!whatsappAvailable || busy}
                      />
                    </label>
                    <label>
                      电话号码 ID
                      <input
                        name="phoneNumberId"
                        required
                        inputMode="numeric"
                        pattern="[0-9]+"
                        autoComplete="off"
                        disabled={!whatsappAvailable || busy}
                      />
                    </label>
                    <label>
                      系统用户访问令牌
                      <input
                        name="accessToken"
                        type="password"
                        required
                        autoComplete="off"
                        disabled={!whatsappAvailable || busy}
                      />
                    </label>
                  </>
                )}
                {channel === 'whatsapp' && ready && method === 'baileys' && (
                  <p>
                    用普通 WhatsApp 或 Business App 关联设备。该通道依赖 WhatsApp
                    Web，可能断线或需要重新扫码。
                  </p>
                )}
              </>
            )}
            {ticket && assets.find((a) => a.id === selected)?.register && (
              <label>
                号码两步验证 PIN
                <input
                  required
                  name="pin"
                  type="password"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  inputMode="numeric"
                />
              </label>
            )}
            {typeof selectedAsset?.coexistence === 'boolean' && (
              <p role="status">
                {selectedAsset.coexistence
                  ? 'Meta 已确认此号码启用同号共存。接入后请核对手机和页面两端。'
                  : 'Meta 显示此号码仅开通 Cloud API。手机 App 同号收发需要开通共存。'}
              </p>
            )}
            {(state.inbox || ticket || (ready && method === 'baileys' && !link)) && (
              <label>
                收件箱名称
                <input
                  value={name}
                  required
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                  disabled={channel === 'whatsapp' && !state.inbox && !ticket && !whatsappAvailable}
                />
              </label>
            )}
            {whatsappSettings && (
              <>
                <label>
                  所属项目
                  <select
                    value={project ?? ''}
                    onChange={(e) => {
                      setProject(Number(e.target.value) || null);
                      setMaterialIds(null);
                    }}
                  >
                    <option value="">未绑定项目</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                {!project ? (
                  <p>绑定项目后启用 AI 起草。{!projects.length && '请先在渠道设置添加项目。'}</p>
                ) : (
                  <>
                    <label>
                      AI 回复方式
                      <select
                        value={mode}
                        onChange={(e) => setMode(e.target.value as 'draft' | 'auto')}
                      >
                        <option value="draft">AI 写草稿</option>
                        {state.inbox?.pilotAllowed && state.inbox.status === 'connected' && (
                          <option value="auto">自动回复常规问题</option>
                        )}
                      </select>
                    </label>
                    {!state.inbox?.pilotAllowed && <p>该号码尚未指定为自动回复试点。</p>}
                    {mode === 'auto' && <p>资料明确的常规问题会自动回复，其他问题转人工处理。</p>}
                    <label>
                      回复语气
                      <select
                        aria-label="回复语气"
                        value={override ? 'number' : 'project'}
                        onChange={(e) => setOverride(e.target.value === 'number')}
                      >
                        <option value="project">沿用项目默认语气</option>
                        <option value="number">自定义此号码的语气</option>
                      </select>
                    </label>
                    {override && (
                      <label>
                        号码回复语气
                        <textarea
                          rows={3}
                          maxLength={4000}
                          required
                          value={instruction}
                          onChange={(e) => setInstruction(e.target.value)}
                        />
                      </label>
                    )}
                    <label>
                      引用素材
                      <select
                        aria-label="引用素材"
                        value={materialIds === null ? 'project' : 'number'}
                        onChange={(e) =>
                          setMaterialIds(
                            e.target.value === 'project'
                              ? null
                              : [...(projects.find((p) => p.id === project)?.materialIds ?? [])],
                          )
                        }
                      >
                        <option value="project">沿用项目素材</option>
                        <option value="number">单独选择此号码的素材</option>
                      </select>
                    </label>
                    {materialIds !== null && (
                      <fieldset>
                        <legend>此号码的素材</legend>
                        <MailKnowledgeScope
                          ids={materialIds}
                          onChange={setMaterialIds}
                          subject="此号码"
                        />
                      </fieldset>
                    )}
                    <label>
                      转人工提示（可选）
                      <textarea
                        rows={2}
                        maxLength={500}
                        value={handoffText}
                        placeholder="例如：我帮您确认一下，稍后由同事继续回复您。"
                        onChange={(e) => setHandoffText(e.target.value)}
                      />
                    </label>
                  </>
                )}
                {state.inbox?.projectId !== project && (
                  <p>保存后，该号码的对话访问权限和引用素材将按所选项目更新。</p>
                )}
                {state.inbox?.transport === 'meta' && state.inbox.status !== 'disconnected' && (
                  <div>
                    <button
                      type="button"
                      className="social-button"
                      disabled={checkingEligibility}
                      onClick={() => void checkEligibility()}
                    >
                      {checkingEligibility ? '正在查询…' : '检查 Meta Business Agent 资格'}
                    </button>
                    {eligibility && <p role="status">{eligibility}</p>}
                  </div>
                )}
              </>
            )}
            {error && (
              <div role="status" className="social-connection-status">
                {error}{' '}
                {!ready && (
                  <button
                    type="button"
                    className="social-button"
                    onClick={() => {
                      setAttempt((n) => n + 1);
                      if (ticket) {
                        setTicket('');
                        setSelected('');
                        setName('');
                      }
                    }}
                  >
                    {ticket ? '重新连接' : '重试'}
                  </button>
                )}
              </div>
            )}
          </div>
          <footer>
            <button type="button" className="social-button" onClick={() => dialog.current?.close()}>
              取消
            </button>
            {(channel !== 'whatsapp' || state.inbox || link || ticket || ready) && (
              <button
                className="social-button social-primary"
                disabled={
                  busy ||
                  (link
                    ? !['disconnected', 'connected'].includes(linkInfo?.status || '')
                    : state.inbox
                      ? !name.trim() || (Boolean(project) && override && !instruction.trim())
                      : !ready ||
                        (!!ticket && (!selected || !name.trim())) ||
                        (!ticket && channel === 'whatsapp' && !whatsappAvailable) ||
                        (!ticket && method === 'baileys' && !name.trim()))
                }
              >
                {busy
                  ? '处理中…'
                  : link
                    ? linkInfo?.status === 'connected'
                      ? '完成'
                      : '重新连接'
                    : state.inbox
                      ? '保存'
                      : ticket
                        ? '接入账号'
                        : channel === 'linkedin'
                          ? '读取公司主页'
                          : channel === 'facebook' && manual
                            ? '验证公共主页'
                            : channel === 'whatsapp' && baileys
                              ? '生成扫码二维码'
                              : channel === 'whatsapp'
                                ? '验证商务号码'
                                : '前往 ' + providers[channel].label + ' 授权'}
              </button>
            )}
          </footer>
        </form>
      )}
    </dialog>
  );
}

export default function SocialCommunicationPrototype() {
  const [params, setParams] = useSearchParams();
  const settings = params.get('view') === 'settings' || params.get('add') === '1';
  const [inboxes, setInboxes] = useState<Inbox[]>([]);
  const [projects, setProjects] = useState<WhatsAppProject[]>([]);
  const [editProject, setEditProject] = useState<WhatsAppProject | 'new' | null>(null);
  const [deletingProject, setDeletingProject] = useState<number | null>(null);
  const [projectDeleteError, setProjectDeleteError] = useState('');
  const [canManage, setCanManage] = useState(true);
  const [serverFilters, setServerFilters] = useState(false);
  const [total, setTotal] = useState(0);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [scope, setScope] = useState('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [status, setStatus] = useState<Status | 'all' | 'default'>('default');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mobilePane, setMobilePane] = useState<'list' | 'thread' | 'details'>('list');
  const [showDetails, setShowDetails] = useState(true);
  const [listShare, setListShare] = useState(0.29);
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(listShareKey));
      if (saved > 0 && saved < 1) setListShare(saved);
    } catch {
      // Storage can be unavailable in a restricted browser session.
    }
  }, []);
  const [dialog, setDialog] = useState<DialogState | null>(() => {
    const ticket = params.get('session');
    const channel = params.get('channel') as Channel;
    if (ticket && channelIds.includes(channel))
      return { channel, ticket, reauthorize: reauthorizationTarget(channel) };
    return params.get('add') === '1' ? {} : null;
  });
  useEffect(() => {
    if (!settings) setDialog(null);
  }, [settings]);
  const [feedback, setFeedback] = useState(params.get('connectionError') || '');
  const [workspaceError, setWorkspaceError] = useState('');
  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [revision, setRevision] = useState(0);
  const [sending, setSending] = useState(false);
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    id: number;
    messages: Message[];
    whatsapp?: WhatsAppThread;
  } | null>(null);
  const [workingAI, setWorkingAI] = useState(false);
  const [previewInbox, setPreviewInbox] = useState<Inbox | null>(null);
  const draftRequest = useRef<AbortController | null>(null);
  const replyInput = useRef<HTMLTextAreaElement>(null);
  const [draftFeedback, setDraftFeedback] = useState<{
    id: number;
    text: string;
    busy?: boolean;
  }>();
  const [historySync, setHistorySync] = useState<{
    id: number;
    busy: boolean;
    feedback?: string;
  }>();
  const requests = useRef(new Map<string, string>());
  const [offsets, setOffsets] = useState([0]);
  const [moreConversations, setMoreConversations] = useState(false);
  const offset = settings ? 0 : offsets.at(-1)!;
  const filterQuery = new URLSearchParams({ offset: String(offset) });
  if (settings) filterQuery.set('settings', '1');
  if (serverFilters && !settings) {
    filterQuery.set('scope', scope);
    filterQuery.set('status', status === 'default' ? 'all' : status);
    if (projectFilter) filterQuery.set('project', projectFilter);
    if (query.trim()) filterQuery.set('q', query.trim());
  }
  const workspacePath = 'workspace?' + filterQuery;
  const deferSearch = serverFilters && query.trim() !== '' && !settings;
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const page = await connectionRequest(workspacePath, undefined, controller.signal);
        if (
          !Array.isArray(page.inboxes) ||
          !page.inboxes.every(isInbox) ||
          !Array.isArray(page.conversations) ||
          typeof page.more !== 'boolean' ||
          (page.more && !page.conversations.length)
        )
          throw new Error('收件箱响应格式有误。');
        const inboxIds = new Set(page.inboxes.map((item: Inbox) => item.id));
        if (
          !page.conversations.every(
            (item: unknown) => isConversation(item) && inboxIds.has(item.inbox),
          )
        )
          throw new Error('会话列表响应格式有误。');
        if (!controller.signal.aborted) {
          setInboxes(page.inboxes);
          setConversations(page.conversations);
          setProjects(Array.isArray(page.projects) ? page.projects : []);
          setCanManage(page.canManage !== false);
          setServerFilters(page.filtersOnServer === true);
          setTotal(typeof page.total === 'number' ? page.total : page.conversations.length);
          setMoreConversations(page.more);
          setWorkspaceError('');
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setConversations([]);
          setInboxes([]);
          setDetail(null);
          setMoreConversations(false);
          setWorkspaceError(e instanceof Error ? e.message : '无法读取收件箱。');
        }
      }
      if (!controller.signal.aborted) {
        setLoadingWorkspace(false);
        if (!settings && (serverFilters || offset === 0))
          timer = setTimeout(refresh, serverFilters ? 6000 : 15000);
      }
    }
    if (deferSearch) timer = setTimeout(refresh, 180);
    else void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [offset, revision, settings, workspacePath, deferSearch, serverFilters]);

  const [editingMessage, setEditingMessage] = useState<
    Record<
      number,
      { text: string; note: boolean; target?: number | null; sources?: WhatsAppDraftSource[] }
    >
  >({});
  const threadScroll = useRef<HTMLDivElement>(null);

  const selectedInbox = inboxes.find((inbox) => inbox.id === scope);
  const selectedChannel = selectedInbox?.channel ?? channelIds.find((channel) => channel === scope);
  const scopeTitle =
    selectedInbox?.name ?? (selectedChannel ? channels[selectedChannel].name : '全部会话');
  const searchText = query.trim().toLowerCase();
  const inScope = (conversation: Conversation, value: string) =>
    value === 'all' ||
    conversation.inbox === value ||
    inboxes.some((inbox) => inbox.channel === value && conversation.inbox === inbox.id);
  const scopeCount = (value: string) =>
    serverFilters
      ? inboxes.reduce(
          (count, inbox) =>
            count +
            (value === 'all' || value === inbox.channel || value === inbox.id
              ? (inbox.conversationCount ?? 0)
              : 0),
          0,
        )
      : conversations.filter((item) => item.status === 'open' && inScope(item, value)).length;
  const displayStatus = status === 'default' ? (serverFilters ? 'all' : 'open') : status;
  const filtered = serverFilters
    ? conversations
    : conversations.filter(
        (item) =>
          inScope(item, scope) &&
          (displayStatus === 'all' || item.status === displayStatus) &&
          (!searchText ||
            [
              item.name,
              item.company,
              item.handle,
              ...item.messages.map((message) => message.text),
            ].some((value) => value.toLowerCase().includes(searchText))),
      );
  const visible = serverFilters ? filtered : filtered.sort((a, b) => b.activity - a.activity);
  const summary = visible.find((item) => item.id === selectedId) ?? visible[0];
  const activeId = summary?.id;
  const selected =
    summary && detail?.id === summary.id ? { ...summary, messages: detail.messages } : summary;
  const [history, setHistory] = useState<{ id: number; pages: number }>();
  const historyPages = history?.id === activeId ? (history?.pages ?? 1) : 1;
  const [historyResult, setHistoryResult] = useState<{
    id: number;
    pages: number;
    more: boolean;
  }>();
  const moreMessages = historyResult?.id === activeId && historyResult?.more;
  useEffect(() => {
    if (!activeId || settings) return;
    const controller = new AbortController();
    async function refresh() {
      try {
        let messages: Message[] = [],
          more = false,
          whatsapp: WhatsAppThread | undefined;
        for (let i = 1; i <= historyPages; i++) {
          const page = await connectionRequest(
            'threads/' + activeId + '?page=' + i,
            undefined,
            controller.signal,
          );
          if (!isMessageList(page.messages) || typeof page.more !== 'boolean')
            throw new Error('会话内容响应格式有误。');
          messages = [...page.messages, ...messages];
          more = !!page.more;
          if (i === 1) whatsapp = page.whatsapp;
          if (!more) break;
        }
        if (!controller.signal.aborted) {
          setDetail({ id: activeId!, messages, whatsapp });
          setHistoryResult({ id: activeId, pages: historyPages, more });
        }
      } catch (e) {
        if (!controller.signal.aborted)
          setFeedback(e instanceof Error ? e.message : '无法读取会话。');
      }
    }
    void refresh();
    return () => controller.abort();
  }, [activeId, settings, summary?.activity, summary?.revision, revision, historyPages]);

  const messageCount = selected?.messages.length;
  const activeInbox = inboxes.find((inbox) => inbox.id === selected?.inbox);
  const draft = selected ? editingMessage[selected.id] : undefined;
  const whatsapp = detail && detail.id === activeId ? detail.whatsapp : undefined;
  const draftStatus = draftFeedback?.id === activeId ? draftFeedback : undefined;
  const draftSources =
    !draft?.note && draft?.text && draft.target === whatsapp?.pendingId ? draft.sources : undefined;
  const draftBlocked = !activeInbox?.projectId
    ? '绑定项目后，AI 会使用该项目的素材起草回复。'
    : activeInbox.status === 'disconnected'
      ? '重新连接号码后可继续起草。'
      : !whatsapp
        ? '正在读取会话…'
        : !whatsapp.pendingId || selected?.status === 'resolved'
          ? '这段会话暂无需要起草的来信。'
          : '';

  useEffect(() => {
    setDraftFeedback(undefined);
    return () => draftRequest.current?.abort();
  }, [activeId, settings]);

  function cancelDraft() {
    draftRequest.current?.abort();
    setDraftFeedback(undefined);
  }

  async function generateDraft() {
    if (!activeId || draftStatus?.busy) return;
    if (draftBlocked) {
      setDraftFeedback({ id: activeId, text: draftBlocked });
      return;
    }
    const controller = new AbortController();
    draftRequest.current = controller;
    setDraftFeedback({ id: activeId, text: '正在起草…', busy: true });
    try {
      const path = 'threads/' + activeId;
      const job = await connectionRequest(path + '/draft', {}, controller.signal);
      const deadline = Date.now() + 180000;
      while (!controller.signal.aborted && Date.now() < deadline) {
        const page = await connectionRequest(path, undefined, controller.signal);
        if (controller.signal.aborted) return;
        const result = (page.whatsapp as WhatsAppThread | undefined)?.draft;
        if (page.whatsapp?.pendingId !== job.target || result?.revision !== job.revision)
          throw new Error('会话或资料已更新，请再点一次 AI 起草。');
        if (result?.state === 'ready' && result.body) {
          setEditingMessage((value) => ({
            ...value,
            [activeId]: {
              text: result.body,
              note: false,
              target: job.target,
              sources: result.sources,
            },
          }));
          setDraftFeedback(undefined);
          replyInput.current?.focus();
          return;
        }
        if (result?.state !== 'queued')
          throw new Error(result?.reason || '暂时无法起草回复，请重试。');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!controller.signal.aborted) throw new Error('起草暂未完成，请重试。');
    } catch (e) {
      if (!controller.signal.aborted)
        setDraftFeedback({
          id: activeId,
          text: e instanceof Error ? e.message : '起草失败，请重试。',
        });
    } finally {
      if (draftRequest.current === controller) draftRequest.current = null;
    }
  }

  useEffect(() => {
    const thread = threadScroll.current;
    if (thread && historyPages === 1) thread.scrollTop = thread.scrollHeight;
  }, [activeId, messageCount, mobilePane, settings]);

  function selectScope(value: string) {
    setFeedback('');
    setScope(value);
    setStatus('default');
    setProjectFilter('');
    setQuery('');
    setSelectedId(null);
    setMobilePane('list');
    if (offsets.length > 1 || serverFilters) changePage([0]);
    setParams({});
  }

  function changePage(nextOffsets: number[]) {
    setLoadingWorkspace(true);
    setConversations([]);
    setMoreConversations(false);
    setDetail(null);
    setHistory(undefined);
    setHistoryResult(undefined);
    setSelectedId(null);
    setOffsets(nextOffsets);
  }

  function updateConversation(id: number, changes: Partial<Conversation>) {
    setConversations((items) =>
      items.map((item) => (item.id === id ? { ...item, ...changes } : item)),
    );
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = draft?.text.trim();
    if (!selected || !draft || !text || sending) return;
    const id = selected.id,
      note = draft.note,
      target = !note && activeInbox?.transport ? (draft.target ?? null) : undefined,
      operation = JSON.stringify([id, note, text, target]);
    const key = requests.current.get(operation) ?? crypto.randomUUID();
    requests.current.set(operation, key);
    setSending(true);
    try {
      const result = await connectionRequest('threads/' + id + (note ? '/note' : '/reply'), {
        message: text,
        clientId: key,
        ...(target !== undefined && { replyTo: target }),
      });
      if (result.status === 'failed') {
        requests.current.delete(operation);
        throw new Error(result.reason || '平台拒绝了这条消息。');
      }
      if (result.status === 'unknown' || result.status === 'sending') {
        setFeedback('提交结果待确认，请核对会话记录。');
        return;
      }
      if (!(note ? ['saved'] : ['accepted', 'sent', 'delivered', 'read']).includes(result.status))
        throw new Error('无法确认提交结果，请核对会话记录。');
      setFeedback(note ? '备注已保存' : '平台已接受回复');
      setEditingMessage((v) =>
        v[id]?.text === draft.text && v[id]?.note === draft.note
          ? { ...v, [id]: { ...draft, text: '' } }
          : v,
      );
      requests.current.delete(operation);
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '发送失败。');
    } finally {
      setSending(false);
      setRevision((n) => n + 1);
    }
  }
  async function runThreadAction(action: 'reconcile' | 'resume') {
    if (!selected || workingAI) return;
    if (
      action === 'reconcile' &&
      !window.confirm('请先核对手机和会话记录。确认上一条回复未发出后，可以解除待确认并重新发送。')
    )
      return;
    setWorkingAI(true);
    try {
      await connectionRequest(
        'threads/' + selected.id + '/' + action,
        action === 'reconcile' ? { messageId: whatsapp?.uncertainId, confirmed: true } : {},
      );
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '操作失败，请重试。');
    } finally {
      setWorkingAI(false);
      setRevision((n) => n + 1);
    }
  }
  async function syncThreadHistory() {
    if (!selected || historySync?.busy) return;
    const id = selected.id;
    setHistorySync({ id, busy: true });
    let feedback;
    try {
      const result = await connectionRequest('threads/' + id + '/history', {});
      if (result.status !== 'requested') throw new Error('无法确认历史消息请求。');
      feedback = '已向 WhatsApp 请求更早的消息。收到后会显示在会话中。';
    } catch (e) {
      feedback = e instanceof Error ? e.message : '无法同步历史消息，请重试。';
    }
    setHistorySync({ id, busy: false, feedback });
  }
  async function changeStatus(item: Conversation, next: Status) {
    try {
      const result = await connectionRequest('threads/' + item.id + '/status', { status: next });
      if (result.status !== next) throw new Error('无法确认会话状态。');
      updateConversation(item.id, { status: next });
      setFeedback('会话状态已更新');
      setRevision((n) => n + 1);
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '状态更新失败。');
    }
  }
  function saveInbox(inbox: Inbox) {
    setInboxes((items) =>
      items.some((item) => item.id === inbox.id)
        ? items.map((item) => (item.id === inbox.id ? inbox : item))
        : [...items, inbox],
    );
    if (dialog?.reauthorize) clearReauthorization();
    setDialog(null);
    if (params.has('add') || params.has('session'))
      setParams({ view: 'settings' }, { replace: true });
    if (inbox.transport) setRevision((n) => n + 1);
    setFeedback(dialog?.reauthorize ? '已更新授权' : dialog?.inbox ? '已保存设置' : '已添加收件箱');
  }

  async function disconnectInbox(inbox: Inbox) {
    if (
      disconnecting ||
      !window.confirm(`断开「${inbox.name}」的连接？会话记录会保留，重新接入前暂停收发及自动回复。`)
    )
      return;
    setDisconnecting(inbox.id);
    try {
      const result = await connectionRequest(
        'inboxes/' + encodeURIComponent(inbox.id) + '/disconnect',
        {
          version: inbox.version,
        },
      );
      if (
        !isInbox(result.inbox) ||
        result.inbox.id !== inbox.id ||
        result.inbox.status !== 'disconnected'
      )
        throw new Error('无法确认收件箱已断开，请刷新后核对。');
      setInboxes((items) => items.map((item) => (item.id === inbox.id ? result.inbox : item)));
      setFeedback(result.inbox.issue || '号码已断开连接');
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : '断开连接失败，请重试。');
    } finally {
      setDisconnecting(null);
      setRevision((n) => n + 1);
    }
  }

  async function deleteProject(project: WhatsAppProject) {
    if (
      deletingProject !== null ||
      !window.confirm(`删除「${project.name}」？项目配置和成员授权将被移除。`)
    )
      return;
    setProjectDeleteError('');
    setDeletingProject(project.id);
    try {
      await connectionRequest('projects/' + project.id + '/delete', { version: project.version });
      setProjects((items) => items.filter((item) => item.id !== project.id));
      setProjectFilter((filter) => (filter === String(project.id) ? '' : filter));
      setFeedback('已删除项目');
    } catch (e) {
      setProjectDeleteError(e instanceof Error ? e.message : '删除项目失败，请重试。');
    } finally {
      setDeletingProject(null);
      setRevision((n) => n + 1);
    }
  }

  return (
    <div className="social-page">
      <div
        className="social-workspace"
        style={
          {
            '--social-list-share': listShare,
          } as CSSProperties
        }
        data-settings={settings}
        data-mobile-pane={mobilePane}
        data-show-details={showDetails}
      >
        <nav className="social-section-nav" aria-label="社媒沟通二级导航">
          <div className="social-nav-top">
            <div className="social-nav-caption">会话</div>
            <button
              className={'social-nav-item ' + (!settings && scope === 'all' ? 'active' : '')}
              aria-current={!settings && scope === 'all' ? 'page' : undefined}
              onClick={() => selectScope('all')}
            >
              <span className="social-nav-inbox">
                <InboxIcon size={16} />
              </span>
              <span>全部会话</span>
              <small>{scopeCount('all')}</small>
            </button>
          </div>
          <div className="social-nav-channels">
            <div className="social-nav-caption">
              <span>渠道收件箱</span>
              {canManage && (
                <button
                  type="button"
                  className="social-icon-button"
                  aria-label="添加渠道收件箱"
                  onClick={() => {
                    setParams({ view: 'settings' });
                    setDialog({});
                  }}
                >
                  <Plus size={16} />
                </button>
              )}
            </div>
            {channelIds.map((channel) => (
              <div className="social-nav-group" key={channel}>
                <button
                  className={
                    'social-nav-item ' + (!settings && selectedChannel === channel ? 'active' : '')
                  }
                  aria-current={!settings && scope === channel ? 'page' : undefined}
                  aria-expanded={!settings && selectedChannel === channel}
                  onClick={() => selectScope(channel)}
                >
                  <ChannelIcon channel={channel} />
                  <span>{channels[channel].name}</span>
                  <small>{scopeCount(channel)}</small>
                </button>
                {!settings && selectedChannel === channel && (
                  <div className="social-nav-accounts">
                    {inboxes
                      .filter((inbox) => inbox.channel === channel)
                      .map((inbox) => (
                        <button
                          key={inbox.id}
                          className={scope === inbox.id ? 'active' : ''}
                          aria-current={scope === inbox.id ? 'page' : undefined}
                          onClick={() => selectScope(inbox.id)}
                        >
                          <span>{inbox.name}</span>
                          {serverFilters && <small>{scopeCount(inbox.id)}</small>}
                        </button>
                      ))}
                  </div>
                )}
              </div>
            ))}
          </div>
          {canManage && (
            <div className="social-nav-footer">
              <button
                className={'social-nav-item ' + (settings ? 'active' : '')}
                aria-current={settings ? 'page' : undefined}
                onClick={() => setParams({ view: 'settings' })}
              >
                <Settings2 size={16} />
                <span>渠道设置</span>
              </button>
            </div>
          )}
        </nav>
        {settings ? (
          <section className="social-settings" aria-label="渠道设置">
            <header>
              <h2>收件箱管理</h2>
            </header>
            {canManage && (
              <div className="social-platforms" aria-label="可添加的渠道">
                {channelIds.map((channel) => (
                  <button key={channel} onClick={() => setDialog({ channel })}>
                    <ChannelIcon channel={channel} />
                    <span>
                      <strong>{channels[channel].name}</strong>
                      <small>{channels[channel].mode}</small>
                    </span>
                    <Plus size={15} />
                  </button>
                ))}
              </div>
            )}
            <div className="social-settings-list">
              <div className="social-table-title">
                <h3>现有收件箱</h3>
                <span>{loadingWorkspace ? '读取中…' : inboxes.length + ' 个'}</span>
              </div>
              {!inboxes.length && (
                <div className="social-settings-empty">
                  <InboxIcon size={18} />
                  {loadingWorkspace
                    ? '正在读取收件箱…'
                    : workspaceError || '还没有接入账号，请在上方选择渠道。'}
                  {workspaceError && (
                    <button className="social-button" onClick={() => setRevision((n) => n + 1)}>
                      重新加载
                    </button>
                  )}
                </div>
              )}
              {inboxes.map((inbox) => (
                <div className="social-settings-row" key={inbox.id}>
                  <ChannelIcon channel={inbox.channel} />
                  <div>
                    <strong>{inbox.name}</strong>
                    <small>
                      {channels[inbox.channel].name} · {inbox.account}
                      {inbox.transport &&
                        ' · ' +
                          (inbox.transport === 'baileys'
                            ? 'Baileys 扫码'
                            : inbox.coexistence
                              ? 'Meta Cloud API · 同号共存'
                              : 'Meta Cloud API')}
                      {inbox.transport && ' · ' + (inbox.projectName || '未绑定项目')}
                      {inbox.projectId && ' · ' + (inbox.mode === 'auto' ? '自动回复' : 'AI 草稿')}
                      {inbox.status !== 'disconnected' &&
                        inbox.transport === 'meta' &&
                        inbox.coexistence &&
                        (inbox.hasPhoneEcho ? ' · 已收到手机回传' : ' · 待核对手机回传')}
                      {inbox.issue && ' · ' + inbox.issue}
                    </small>
                  </div>
                  {canManage && (
                    <div className="social-number-actions">
                      {inbox.transport && inbox.projectId && (
                        <button
                          className="social-button"
                          aria-label={'试聊 ' + inbox.name}
                          onClick={() => setPreviewInbox(inbox)}
                        >
                          试聊
                        </button>
                      )}
                      {inbox.transport === 'baileys' &&
                        (inbox.status === 'authorization_required' ||
                          inbox.status === 'disconnected') && (
                          <button
                            className="social-button"
                            onClick={() => setDialog({ channel: 'whatsapp', linked: inbox })}
                          >
                            {inbox.status === 'disconnected' ? '重新连接' : '扫码连接'}
                          </button>
                        )}
                      {inbox.transport === 'meta' &&
                        (inbox.status === 'authorization_required' ||
                          inbox.status === 'disconnected') && (
                          <button
                            className="social-button"
                            onClick={() => setDialog({ channel: 'whatsapp', reauthorize: inbox })}
                          >
                            重新授权
                          </button>
                        )}
                      <button
                        className="social-button"
                        aria-label={
                          (!inbox.transport && inbox.status === 'authorization_required'
                            ? '重新授权 '
                            : '编辑 ') + inbox.name
                        }
                        onClick={() =>
                          setDialog(
                            !inbox.transport && inbox.status === 'authorization_required'
                              ? { channel: inbox.channel, reauthorize: inbox }
                              : { inbox },
                          )
                        }
                      >
                        {!inbox.transport && inbox.status === 'authorization_required'
                          ? '重新授权'
                          : '编辑'}
                      </button>
                      {inbox.transport && inbox.status !== 'disconnected' && (
                        <button
                          className="social-button"
                          aria-label={'断开连接 ' + inbox.name}
                          disabled={disconnecting !== null}
                          onClick={() => void disconnectInbox(inbox)}
                        >
                          {disconnecting === inbox.id ? '正在断开…' : '断开连接'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {canManage && serverFilters && (
              <div className="social-settings-list social-projects" aria-label="WhatsApp 项目">
                <div className="social-table-title">
                  <h3>WhatsApp 项目</h3>
                  <button className="social-button" onClick={() => setEditProject('new')}>
                    <Plus size={15} /> 添加项目
                  </button>
                </div>
                {projectDeleteError && (
                  <p className="social-project-error" role="alert">
                    {projectDeleteError}
                  </p>
                )}
                {!projects.length && (
                  <p className="social-settings-empty">添加项目后可选择引用素材和协作成员。</p>
                )}
                {projects.map((item) => (
                  <div className="social-settings-row" key={item.id}>
                    <Building2 size={17} />
                    <div>
                      <strong>{item.name}</strong>
                      <small>
                        {item.materialIds?.length ?? 0} 份素材 · {item.members?.length ?? 0}{' '}
                        位协作成员
                      </small>
                    </div>
                    <div className="social-project-actions">
                      <button
                        className="social-button"
                        aria-label={'编辑项目 ' + item.name}
                        disabled={deletingProject === item.id}
                        onClick={() => setEditProject(item)}
                      >
                        编辑
                      </button>
                      <button
                        className="social-button"
                        aria-label={'删除项目 ' + item.name}
                        disabled={deletingProject !== null}
                        onClick={() => void deleteProject(item)}
                      >
                        {deletingProject === item.id ? '正在删除…' : '删除'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : (
          <>
            <section className="social-list" aria-label="会话列表">
              <header className="social-list-heading">
                <h2>{scopeTitle}</h2>
                <span>
                  {!serverFilters && (offset || moreConversations) ? '本页 ' : ''}
                  {serverFilters ? total : visible.length} 个会话
                </span>
              </header>
              <div className="social-filters">
                <label className="social-search">
                  <Search size={15} />
                  <input
                    type="search"
                    aria-label="搜索会话"
                    placeholder="搜索会话…"
                    value={query}
                    maxLength={200}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      if (serverFilters) changePage([0]);
                    }}
                  />
                </label>
                <label className="social-select">
                  <select
                    aria-label="会话状态筛选"
                    value={displayStatus}
                    onChange={(e) => {
                      setStatus(e.target.value as Status | 'all');
                      if (serverFilters) changePage([0]);
                    }}
                  >
                    <option value="all">全部状态</option>
                    {Object.entries(statuses).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={13} />
                </label>
              </div>
              {serverFilters && (projects.length > 0 || (canManage && inboxes.length > 0)) && (
                <div className="social-project-filter">
                  <label className="social-select">
                    <select
                      aria-label="按项目筛选"
                      value={projectFilter}
                      onChange={(e) => {
                        setProjectFilter(e.target.value);
                        setMobilePane('list');
                        changePage([0]);
                      }}
                    >
                      <option value="">全部项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                      {canManage && <option value="unbound">未绑定项目</option>}
                    </select>
                    <ChevronDown size={13} />
                  </label>
                </div>
              )}
              <div className="social-list-scroll">
                {visible.map((item) => {
                  const inbox = inboxes.find((box) => box.id === item.inbox)!;
                  const preview = [...item.messages]
                    .reverse()
                    .find((message) => message.kind !== 'note');
                  return (
                    <button
                      key={item.id}
                      className={`social-conversation ${item.id === activeId ? 'active' : ''}`}
                      aria-current={item.id === activeId ? 'true' : undefined}
                      onClick={() => {
                        setSelectedId(item.id);
                        setMobilePane('thread');
                        updateConversation(item.id, { unread: 0 });
                      }}
                    >
                      <Avatar conversation={item} brand={inbox.channel} />
                      <span className="social-conversation-copy">
                        <span className="social-conversation-top">
                          <strong>{item.name}</strong>
                          <time>{preview?.time}</time>
                        </span>
                        <small>
                          {inbox.transport
                            ? [
                                inbox.name,
                                inbox.projectName || '未绑定项目',
                                statuses[item.status],
                              ].join(' · ')
                            : channels[inbox.channel].name + ' · ' + item.company}
                        </small>
                        <span className="social-conversation-last">
                          <span>{preview?.text}</span>
                          {item.unread > 0 && (
                            <b aria-label={`${item.unread} 条未读`}>{item.unread}</b>
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })}
                {loadingWorkspace && <p role="status">正在读取会话…</p>}
                {!loadingWorkspace && !workspaceError && !visible.length && (
                  <Empty
                    title={offset || moreConversations ? '本页没有找到会话' : '没有找到会话'}
                    description={
                      offset || moreConversations
                        ? '可翻页继续查找。'
                        : '试试切换收件箱、状态或搜索词。'
                    }
                  />
                )}
                {(offsets.length > 1 || moreConversations) && (
                  <nav className="social-list-pages" aria-label="会话分页">
                    <button
                      className="social-button"
                      disabled={offsets.length === 1 || loadingWorkspace}
                      onClick={() => changePage(offsets.slice(0, -1))}
                    >
                      上一页会话
                    </button>
                    <button
                      className="social-button"
                      disabled={!moreConversations || loadingWorkspace}
                      onClick={() => changePage([...offsets, offset + conversations.length])}
                    >
                      下一页会话
                    </button>
                  </nav>
                )}
              </div>
            </section>
            <ConversationDivider
              share={listShare}
              onChange={(value, save) => {
                setListShare(value);
                if (save) {
                  try {
                    localStorage.setItem(listShareKey, String(value));
                  } catch {
                    /* Resizing remains available for this session. */
                  }
                }
              }}
            />
            <section className="social-thread" aria-label="会话内容">
              {selected && activeInbox ? (
                <>
                  <header className="social-thread-heading">
                    <button
                      className="social-icon-button social-mobile-back"
                      aria-label="返回会话列表"
                      onClick={() => setMobilePane('list')}
                    >
                      <ArrowLeft size={18} />
                    </button>
                    <Avatar conversation={selected} />
                    <div className="social-thread-identity">
                      <h2>{selected.name}</h2>
                      <div
                        className={
                          activeInbox.transport ? 'social-thread-whatsapp-account' : undefined
                        }
                      >
                        <ChannelIcon channel={activeInbox.channel} />
                        <span>
                          {channels[activeInbox.channel].name} · {activeInbox.name}
                          {activeInbox.transport && ' · ' + activeInbox.account}
                          {activeInbox.transport &&
                            ' · ' + (activeInbox.projectName || '未绑定项目')}
                        </span>
                      </div>
                    </div>
                    <div className="social-thread-actions">
                      <button
                        className="social-button social-resolve"
                        onClick={() =>
                          changeStatus(
                            selected,
                            selected.status === 'resolved' ? 'open' : 'resolved',
                          )
                        }
                      >
                        {selected.status === 'resolved' ? (
                          <ArrowLeft size={15} />
                        ) : (
                          <Check size={16} />
                        )}
                        <span>{selected.status === 'resolved' ? '重新打开' : '解决'}</span>
                      </button>
                      <button
                        className="social-icon-button social-detail-wide"
                        aria-label={showDetails ? '收起联系人详情' : '展开联系人详情'}
                        aria-expanded={showDetails}
                        onClick={() => setShowDetails(!showDetails)}
                      >
                        <PanelRight size={18} />
                      </button>
                      <button
                        className="social-icon-button social-detail-small"
                        aria-label="打开联系人详情"
                        onClick={() => setMobilePane('details')}
                      >
                        <PanelRight size={18} />
                      </button>
                    </div>
                  </header>
                  <div className="social-thread-scroll" ref={threadScroll}>
                    {moreMessages && (
                      <button
                        className="social-button"
                        disabled={historyResult?.pages !== historyPages}
                        onClick={() => setHistory({ id: selected.id, pages: historyPages + 1 })}
                      >
                        加载更早消息
                      </button>
                    )}
                    {!moreMessages &&
                      activeInbox.transport === 'baileys' &&
                      activeInbox.status === 'connected' &&
                      whatsapp && (
                        <div className="social-history-sync">
                          <button
                            type="button"
                            className="social-button"
                            disabled={historySync?.busy}
                            onClick={() => void syncThreadHistory()}
                          >
                            <History size={14} />
                            {historySync?.id === selected.id && historySync.busy
                              ? '正在请求…'
                              : '同步更早消息'}
                          </button>
                          {historySync?.id === selected.id && historySync.feedback && (
                            <span role="status">{historySync.feedback}</span>
                          )}
                        </div>
                      )}
                    {selected.messages.map((message, index) => (
                      <div
                        className="social-message"
                        data-kind={message.kind}
                        key={message.media ? 'media-' + message.media.id : index}
                      >
                        {message.kind === 'incoming' && <Avatar conversation={selected} />}
                        <div>
                          <div className="social-bubble">
                            {message.kind === 'note' && (
                              <strong>
                                <LockKeyhole size={13} /> 私密备注
                              </strong>
                            )}
                            {message.media && (
                              <WhatsAppAttachment
                                thread={selected.id}
                                media={message.media}
                                connected={activeInbox.status === 'connected'}
                                linked={activeInbox.transport === 'baileys'}
                                onRetry={() => setRevision((n) => n + 1)}
                              />
                            )}
                            {message.media?.state === 'ready'
                              ? message.text.replace(/^(图片|视频|文件|语音|贴纸)( · |$)/u, '')
                              : message.text}
                          </div>
                          <small>
                            {message.author && message.author + ' · '}
                            {message.time}
                            {message.kind === 'reply' &&
                              (['delivered', 'read'].includes(message.status || '') ? (
                                <CheckCheck size={14} aria-label="已送达" />
                              ) : (
                                {
                                  accepted: '已提交',
                                  sent: '已发送',
                                  failed: '发送失败',
                                  sending: '提交中',
                                  unknown: '结果待确认',
                                }[message.status || ''] || ''
                              ))}
                          </small>
                        </div>
                      </div>
                    ))}
                  </div>
                  <form
                    className="social-composer"
                    data-channel={activeInbox.channel}
                    data-note={draft?.note || false}
                    onSubmit={send}
                  >
                    <div className="social-composer-mode">
                      <button
                        type="button"
                        aria-pressed={!draft?.note}
                        onClick={() =>
                          setEditingMessage((value) => ({
                            ...value,
                            [selected.id]: {
                              text: draft?.text ?? '',
                              note: false,
                              target: draft?.note ? whatsapp?.pendingId : draft?.target,
                            },
                          }))
                        }
                      >
                        <MessageCircle size={15} /> 回复
                      </button>
                      <button
                        type="button"
                        aria-pressed={!!draft?.note}
                        onClick={() => {
                          cancelDraft();
                          setEditingMessage((value) => ({
                            ...value,
                            [selected.id]: { text: draft?.text ?? '', note: true },
                          }));
                        }}
                      >
                        <LockKeyhole size={14} /> 私密备注
                      </button>
                      {activeInbox.transport && !draft?.note && (
                        <button
                          type="button"
                          className="social-ai-entry"
                          disabled={draftStatus?.busy}
                          onClick={() => void generateDraft()}
                        >
                          <Sparkles size={15} /> AI 起草
                        </button>
                      )}
                    </div>
                    {activeInbox.transport && (
                      <div className="social-whatsapp-tools">
                        {whatsapp?.handoffReason && (
                          <div className="social-whatsapp-handoff" role="status">
                            <strong>已转人工，自动回复已暂停</strong>
                            {activeInbox.mode === 'auto' &&
                              !whatsapp.pendingId &&
                              !whatsapp.uncertainId && (
                                <button
                                  type="button"
                                  className="social-button"
                                  disabled={workingAI}
                                  onClick={() => void runThreadAction('resume')}
                                >
                                  恢复自动回复
                                </button>
                              )}
                          </div>
                        )}
                        {activeInbox.projectId === null && canManage && (
                          <p>
                            <button
                              type="button"
                              className="social-button"
                              onClick={() => setParams({ view: 'settings' })}
                            >
                              前往渠道设置
                            </button>
                          </p>
                        )}
                        {activeInbox.status === 'disconnected' ? (
                          <p role="status">
                            WhatsApp 收件号码 {activeInbox.account}{' '}
                            已断开，该号码下的所有会话已暂停收发。
                            {canManage ? (
                              <button
                                type="button"
                                className="social-button"
                                onClick={() => setParams({ view: 'settings' })}
                              >
                                前往渠道设置重新连接
                              </button>
                            ) : (
                              '请联系管理员重新连接。'
                            )}
                          </p>
                        ) : (
                          whatsapp?.issue && <p role="status">{whatsapp.issue}</p>
                        )}
                        {draft?.text &&
                          !draft.note &&
                          whatsapp &&
                          draft.target !== whatsapp.pendingId && (
                            <p role="status">
                              会话有更新。核对记录后，可使用当前输入回复。
                              <button
                                type="button"
                                className="social-button"
                                onClick={() =>
                                  setEditingMessage((value) => ({
                                    ...value,
                                    [selected.id]: { ...draft, target: whatsapp.pendingId },
                                  }))
                                }
                              >
                                使用当前输入
                              </button>
                            </p>
                          )}
                        {whatsapp?.uncertainId && (
                          <p>
                            <button
                              type="button"
                              className="social-button"
                              disabled={workingAI}
                              onClick={() => void runThreadAction('reconcile')}
                            >
                              解除发送待确认
                            </button>
                          </p>
                        )}
                      </div>
                    )}
                    <textarea
                      ref={replyInput}
                      aria-label={draft?.note ? '私密备注内容' : '回复内容'}
                      placeholder={draft?.note ? '输入私密备注…' : '输入回复内容…'}
                      rows={activeInbox.channel === 'whatsapp' && !draft?.note ? 1 : undefined}
                      maxLength={2000}
                      value={draft?.text ?? ''}
                      onChange={(e) => {
                        cancelDraft();
                        setEditingMessage((value) => ({
                          ...value,
                          [selected.id]: {
                            text: e.target.value,
                            note: draft?.note ?? false,
                            target: draft?.text ? draft.target : whatsapp?.pendingId,
                            sources: draft?.sources,
                          },
                        }));
                      }}
                    />
                    {draftStatus && (
                      <p className="social-compose-hint" role="status">
                        {draftStatus.text}
                      </p>
                    )}
                    {!!draftSources?.length && (
                      <details className="social-compose-hint">
                        <summary>起草依据（{draftSources.length}）</summary>
                        <ul>
                          {draftSources.map((source, i) => (
                            <li key={i}>{[source.file, source.ref].filter(Boolean).join(' · ')}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    <div className="social-composer-footer">
                      <span>
                        {draft?.note
                          ? '私密备注'
                          : activeInbox.transport
                            ? '使用 ' + activeInbox.account + ' 回复'
                            : `回复至 ${channels[activeInbox.channel].name}`}
                      </span>
                      <button
                        className="social-button social-primary"
                        type="submit"
                        disabled={
                          sending ||
                          !draft?.text.trim() ||
                          Boolean(
                            activeInbox.transport &&
                              !draft?.note &&
                              (!whatsapp?.canSend || draft?.target !== whatsapp.pendingId),
                          )
                        }
                      >
                        {draft?.note ? '添加备注' : '发送回复'} <Send size={14} />
                      </button>
                    </div>
                  </form>
                </>
              ) : inboxes.length || !canManage ? (
                <Empty title="暂无会话" description="有匹配的对话时，会显示在这里。" />
              ) : (
                <div className="social-empty">
                  <span>
                    <InboxIcon size={24} />
                  </span>
                  <strong>连接第一个社媒账号</strong>
                  <p>接入后，在这里查看和回复客户私信。</p>
                  <button
                    type="button"
                    className="social-button social-primary"
                    onClick={() => setParams({ view: 'settings' })}
                  >
                    <Plus size={15} />
                    添加收件箱
                  </button>
                </div>
              )}
            </section>
            {selected && activeInbox && (
              <aside className="social-contact" aria-label="联系人详情">
                <header>
                  <h2>联系人详情</h2>
                  <button
                    className="social-icon-button social-detail-small"
                    aria-label="返回对话"
                    onClick={() => setMobilePane('thread')}
                  >
                    <X size={18} />
                  </button>
                </header>
                <div className="social-contact-person">
                  <Avatar conversation={selected} />
                  <strong>{selected.name}</strong>
                  {activeInbox.transport ? (
                    <ContactAliasEditor
                      key={selected.id}
                      conversation={selected}
                      onSave={(changes) => {
                        updateConversation(selected.id, changes);
                        setRevision((value) => value + 1);
                      }}
                    />
                  ) : (
                    <span>{selected.company}</span>
                  )}
                </div>
                <dl className="social-contact-fields">
                  {activeInbox.transport ? (
                    <>
                      <div>
                        <dt>
                          <Building2 size={15} /> 所属项目
                        </dt>
                        <dd>{activeInbox.projectName || '未绑定项目'}</dd>
                      </div>
                      <div>
                        <dt>
                          <Phone size={15} /> 收件号码
                        </dt>
                        <dd>{activeInbox.account}</dd>
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <dt>
                          <Building2 size={15} /> 公司
                        </dt>
                        <dd>{selected.company || '—'}</dd>
                      </div>
                      <div>
                        <dt>
                          <Globe2 size={15} /> 地区
                        </dt>
                        <dd>{selected.region || '—'}</dd>
                      </div>
                    </>
                  )}
                  <div>
                    <dt>
                      <ChannelIcon channel={activeInbox.channel} /> 平台账号
                    </dt>
                    <dd>{selected.handle}</dd>
                  </div>
                </dl>
                <section className="social-contact-actions">
                  <h3>会话处理</h3>
                  <label>
                    当前状态
                    <span className="social-select">
                      <select
                        aria-label="设置会话状态"
                        value={selected.status}
                        onChange={(e) => changeStatus(selected, e.target.value as Status)}
                      >
                        {Object.entries(statuses).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={13} />
                    </span>
                  </label>
                  {selected.label && (
                    <div className="social-tags">
                      <span>标签</span>
                      <span>
                        <Tag size={12} /> {selected.label}
                      </span>
                    </div>
                  )}
                </section>
                <footer>会话 #{selected.id}</footer>
              </aside>
            )}
          </>
        )}
      </div>
      {settings && canManage && dialog && (
        <InboxDialog
          state={dialog}
          projects={projects}
          onClose={() => {
            if (dialog.reauthorize) clearReauthorization();
            setDialog(null);
            if (params.has('add') || params.has('session'))
              setParams({ view: 'settings' }, { replace: true });
            if (serverFilters) setRevision((n) => n + 1);
          }}
          onSave={saveInbox}
        />
      )}
      {settings && canManage && editProject && (
        <WhatsAppProjectEditor
          project={editProject === 'new' ? undefined : editProject}
          onClose={() => setEditProject(null)}
          onSave={() => {
            setEditProject(null);
            setFeedback('已保存项目设置');
            setRevision((n) => n + 1);
          }}
        />
      )}
      {previewInbox && (
        <WhatsAppReplyPreview inbox={previewInbox} onClose={() => setPreviewInbox(null)} />
      )}
      {(feedback || (workspaceError && !settings)) && (
        <div className="social-feedback" role="status">
          <Check size={16} />
          {feedback || workspaceError}
          <button
            className="social-icon-button"
            aria-label="关闭提示"
            onClick={() => {
              setFeedback('');
              if (workspaceError) setWorkspaceError('');
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  );
}

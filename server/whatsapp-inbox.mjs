import { queueMedia, downloadNextMedia } from './whatsapp-media.mjs';
import { randomUUID } from 'node:crypto';
import {
  WhatsAppStore,
  replyWindowMs,
  text,
  threadStatuses,
  workspaceUser,
} from './whatsapp-store.mjs';
import { whatsappCredentials } from './whatsapp-credentials.mjs';
import { baileysRuntime, WhatsAppLinkedDevice } from './whatsapp-baileys.mjs';
import {
  graphId,
  messageId,
  validGraphVersion,
  whatsappApi,
  whatsappError,
  whatsappEvent,
} from './whatsapp-api.mjs';
import { prepareWhatsAppReply, replyEvidence } from './whatsapp-replies.mjs';

const allowedUpdates = new Set([
  'PARTNER_REMOVED',
  'PARTNER_APP_UNINSTALLED',
  'ACCOUNT_OFFBOARDED',
  'DISABLED_UPDATE',
]);
const statusRank = {
  sending: 0,
  unknown: 0,
  accepted: 1,
  sent: 2,
  failed: 2,
  delivered: 3,
  read: 4,
};
const format = {
  view_once: '一次性消息',
  image: '图片',
  audio: '语音',
  video: '视频',
  document: '文件',
  sticker: '贴纸',
  location: '位置',
  contact: '联系人',
  contacts: '联系人',
};
const maxLagMs = 15000;
const recoveryMs = 120000;
const draftMaxAge = 180000;
const clientKey = (v) => typeof v === 'string' && /^[\w-]{8,100}$/.test(v);
const array = (v) => (Array.isArray(v) ? v : []);
const handoffNotice = (number, question) =>
  number.handoff_text ||
  (/\p{Script=Han}/u.test(question)
    ? '我帮您确认一下，稍后由同事继续回复您。'
    : 'Let me check that for you. Someone from our team will follow up here.');
export const metaAvailable = (env) =>
  graphId(env.SOCIAL_WHATSAPP_APP_ID) &&
  Boolean(env.SOCIAL_WHATSAPP_APP_SECRET) &&
  (env.SOCIAL_WHATSAPP_WEBHOOK_TOKEN?.length ?? 0) > 8 &&
  validGraphVersion(env.SOCIAL_META_API_VERSION || 'v27.0');
export const whatsappConfigured = (env) =>
  (env.SOCIAL_GATEWAY_TOKEN?.length ?? 0) >= 32 &&
  /^[0-9a-f]{64}$/i.test(env.WHATSAPP_CREDENTIAL_KEY || '') &&
  String(env.WHATSAPP_ADMIN_USERS || '')
    .split(',')
    .some((s) => workspaceUser(s.trim()));

export class WhatsAppInbox {
  constructor({
    env,
    fetchImpl,
    knowledge,
    getDraftModel,
    isMaintaining,
    now = Date.now,
    pollMs = 1000,
    autoDelayMs = 15000,
    loadBaileys,
  }) {
    Object.assign(this, { env, knowledge, getDraftModel, isMaintaining, now, pollMs, autoDelayMs });
    this.store = new WhatsAppStore(env.OUTREACH_DB_PATH || ':memory:', env);
    this.db = this.store.db;
    this.meta = whatsappApi(env, fetchImpl);
    this.credentials = whatsappCredentials(env.WHATSAPP_CREDENTIAL_KEY);
    this.links = new WhatsAppLinkedDevice({
      store: this.store,
      credentials: this.credentials,
      now,
      loadSdk:
        loadBaileys ?? baileysRuntime(env.WHATSAPP_BAILEYS_RUNTIME, env.WHATSAPP_BAILEYS_PROXY_URL),
      onMessages: (id, messages, live, historical) =>
        this.db &&
        this.db.isOpen &&
        this.store.atomic(() => {
          const account = this.store.number(id);
          if (!account?.display || account.disconnected) return;
          const imported = historical ? new Set() : null;
          for (const event of messages) {
            if (event.name)
              this.store.saveLinkedContact(
                id,
                event.address,
                event.name,
                undefined,
                event.nameRank,
              );
            this.ingest(id, event, event.outgoing, live, imported);
          }
          if (imported)
            for (const thread of imported)
              this.store.refresh(thread, this.now(), false, false, true);
        }),
      onReceipt: (id, provider, status) =>
        this.store.atomic(() => this.receipt(id, provider, status)),
    });
    this.verifications = new Map();
    this.disconnecting = new Set();
    this.db
      .prepare(
        `UPDATE wa_messages SET status='unknown',error='服务重启，发送结果待确认'
      WHERE status='sending'`,
      )
      .run();
  }

  start() {
    if (this.timer) return;
    this.links.recover();
    let suspended = false;
    this.timer = setInterval(() => {
      if (this.isMaintaining()) {
        if (!suspended) this.links.suspend();
        suspended = true;
        return;
      }
      if (suspended) this.links.recover();
      suspended = false;
      if (!this.mediaWork)
        this.mediaWork = downloadNextMedia(this)
          .catch(() => console.error('WhatsApp 附件保存失败'))
          .finally(() => {
            this.mediaWork = null;
          });
      if (this.work) return;
      this.work = this.runNext()
        .catch(() => console.error('WhatsApp 草稿处理异常，请查看收件箱状态'))
        .finally(() => {
          this.work = null;
        });
    }, this.pollMs);
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    await Promise.allSettled([this.links.close(), this.work, this.mediaWork]);
    this.db.close();
  }

  async verify(input, user) {
    if (!metaAvailable(this.env)) throw whatsappError(503, 'Meta Cloud API 尚未配置');
    const { businessAccountId, phoneNumberId } = input ?? {};
    const token = text(input?.accessToken, 8192, true);
    if (!graphId(businessAccountId) || !graphId(phoneNumberId))
      throw whatsappError(400, '请填写有效的 WhatsApp 商业账号和电话号码 ID');
    const asset = await this.meta.verify(businessAccountId, phoneNumberId, token);
    for (const [key, session] of this.verifications)
      if (session.expires <= this.now() || session.owner === user.name)
        this.verifications.delete(key);
    const session = randomUUID();
    this.verifications.set(session, { asset, owner: user.name, expires: this.now() + 600000 });
    return { session };
  }

  async agentEligibility(id) {
    const number = this.store.number(id);
    if (!number?.display) throw whatsappError(404, '号码不存在');
    if (number.transport !== 'meta' || number.disconnected || !metaAvailable(this.env))
      return { eligible: null, reason: '请先通过 Meta Cloud API 连接号码，再检查资格。' };
    let token;
    try {
      token = this.credentials.open(number.secret, 'meta:' + id);
    } catch {
      throw whatsappError(409, '号码凭据无法读取，请重新授权');
    }
    return this.meta.agentEligibility(id, token);
  }

  async preview(id, user, input) {
    const question = text(input?.question, 4000, true);
    const read = () => {
      const number = this.store.number(id);
      if (!number?.display || !this.store.permitted(number.project, user))
        throw whatsappError(404, '号码不存在或无权访问');
      const project = this.store.project(number.project);
      if (!project) throw whatsappError(409, '请在渠道设置为号码绑定项目');
      return { number, project };
    };
    const { number, project } = read();
    const messages = [{ body: question, type: 'text' }];
    const context = this.replyContext(number, project, messages);
    const result = await prepareWhatsAppReply(
      this.getDraftModel(),
      context.evidence,
      context.writing,
      false,
    );
    const current = read();
    if (this.replyContext(current.number, current.project, messages).stamp !== context.stamp)
      throw whatsappError(409, '号码或引用素材已更新，请重新试聊');
    if (!result.reason) return { outcome: 'reply', body: result.body, sources: result.sources };
    const unavailable = result.unavailable;
    return {
      outcome: unavailable ? 'unavailable' : 'handoff',
      body: unavailable ? '' : handoffNotice(number, question),
      reason: result.reason,
      sources: result.sources,
    };
  }

  verification(id, user) {
    const session = this.verifications.get(id);
    if (session?.owner !== user.name || session.expires <= this.now())
      throw whatsappError(404, '验证已过期，请重新验证号码');
    return session;
  }

  assets(id, user) {
    const { asset } = this.verification(id, user);
    return {
      channel: 'whatsapp',
      assets: [
        {
          id: asset.id,
          name: asset.name,
          account: asset.display,
          coexistence: asset.coexistence,
        },
      ],
    };
  }

  async bind(id, input, user) {
    const session = this.verification(id, user);
    const asset = session.asset,
      name = text(input?.name, 60, true);
    const version = this.store.number(asset.id)?.version;
    if (input.assetId !== asset.id || (input.inboxId != null && input.inboxId !== asset.id))
      throw whatsappError(400, '请选择本次已验证的号码');
    const verifyNew = () => {
      const match = this.db.prepare('SELECT id FROM wa_numbers WHERE display=?').get(asset.display);
      const existing = this.store.number(asset.id);
      if (existing?.version !== version || (existing && input.inboxVersion !== version))
        throw whatsappError(409, '号码连接状态已更新，请重新打开渠道设置');
      if (
        (match && match.id !== asset.id) ||
        (existing &&
          (input.inboxId !== existing.id ||
            existing.waba !== asset.waba ||
            existing.display !== asset.display))
      )
        throw whatsappError(409, '该号码已接入，请在原收件箱重新授权');
    };
    verifyNew();
    if (session.binding) throw whatsappError(409, '该号码正在接入');
    session.binding = true;
    try {
      await this.meta.subscribe(asset.waba, asset.token);
      return this.store.atomic(() => {
        verifyNew();
        this.db
          .prepare(
            `INSERT INTO wa_numbers(id,waba,display,name,secret,coexistence)
          VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,secret=excluded.secret,
          coexistence=excluded.coexistence,disconnected=0,issue='',echo_at=0,auto_since=?,version=version+1`,
          )
          .run(
            asset.id,
            asset.waba,
            asset.display,
            name,
            this.credentials.seal(asset.token, 'meta:' + asset.id),
            Number(asset.coexistence),
            this.now(),
          );
        this.verifications.delete(id);
        this.db.prepare('UPDATE wa_threads SET version=version+1 WHERE phone=?').run(asset.id);
        const row = this.store.number(asset.id);
        return this.store.publicNumber(
          { ...row, project_name: this.store.project(row.project)?.name },
          true,
        );
      });
    } finally {
      session.binding = false;
    }
  }

  async addLinkedNumber(input) {
    if (!this.links.available) throw whatsappError(503, 'Baileys 运行环境未配置');
    const name = text(input?.name, 60, true);
    const id = 'baileys-' + randomUUID();
    this.db
      .prepare(
        `INSERT INTO wa_numbers(id,waba,display,name,secret,coexistence,transport,issue)
      VALUES(?,'','',?,'',1,'baileys','等待扫码')`,
      )
      .run(id, name);
    await this.links.connect(id).catch(() => {});
    return { id, ...this.links.status(id) };
  }

  async cancelLinkedNumber(id) {
    if (this.store.number(id)?.display) return { cancelled: false };
    // disconnect removes the socket from the session map before it can receive an open event.
    const stopping = this.links.disconnect(id);
    this.store.atomic(() => {
      this.db.prepare('DELETE FROM wa_baileys_auth WHERE phone=?').run(id);
      this.db.prepare("DELETE FROM wa_numbers WHERE id=? AND display=''").run(id);
    });
    await stopping;
    return { cancelled: true };
  }

  async connectLinkedNumber(id) {
    if (this.disconnecting.has(id)) throw whatsappError(409, '号码正在断开连接，请稍后重试');
    if (!this.links.available) throw whatsappError(503, 'Baileys 运行环境未配置');
    this.db
      .prepare(
        `UPDATE wa_numbers SET disconnected=0,issue='等待扫码',version=version+1
      WHERE id=? AND disconnected=1`,
      )
      .run(id);
    return this.links.connect(id);
  }

  async disconnectNumber(id, version) {
    const current = this.store.number(id);
    if (!current?.display) throw whatsappError(404, '号码不存在');
    if (this.disconnecting.has(id)) throw whatsappError(409, '号码正在断开连接');
    const saved = () => {
      const row = this.store.number(id);
      return {
        inbox: this.store.publicNumber(
          { ...row, project_name: this.store.project(row.project)?.name },
          true,
        ),
      };
    };
    if (current.disconnected) return saved();
    if (version !== current.version) throw whatsappError(409, '号码配置已更新，请重新读取');
    this.disconnecting.add(id);
    try {
      const hadDevice = this.store.atomic(() => {
        const auth = this.db
          .prepare(
            `SELECT 1 FROM wa_baileys_auth WHERE phone=? AND category='creds' AND key='main'`,
          )
          .get(id);
        const changed = this.db
          .prepare(
            `UPDATE wa_numbers SET disconnected=1,secret='',mode='draft',
          issue='号码已断开连接',echo_at=0,version=version+1 WHERE id=? AND version=?`,
          )
          .run(id, version);
        if (!changed.changes) throw whatsappError(409, '号码配置已更新，请重新读取');
        this.db.prepare('DELETE FROM wa_baileys_auth WHERE phone=?').run(id);
        this.db
          .prepare(
            `UPDATE wa_drafts SET allow_auto=0,revision=revision+1,
          state=CASE state WHEN 'scheduled' THEN 'ready' WHEN 'queued' THEN 'review' ELSE state END,
          reason=CASE state WHEN 'queued' THEN '号码已断开连接' ELSE reason END
          WHERE thread IN (SELECT id FROM wa_threads WHERE phone=?)`,
          )
          .run(id);
        this.db.prepare('UPDATE wa_threads SET version=version+1 WHERE phone=?').run(id);
        return Boolean(auth);
      });
      if (current.transport === 'baileys' && !(await this.links.disconnect(id)) && hadDevice)
        this.db
          .prepare('UPDATE wa_numbers SET issue=? WHERE id=?')
          .run('号码已断开连接，请在手机的「已关联设备」中解除旧关联', id);
      return saved();
    } finally {
      this.disconnecting.delete(id);
    }
  }

  receive(payload) {
    if (payload?.object !== 'whatsapp_business_account')
      throw whatsappError(400, 'Webhook 类型无效');
    this.store.atomic(() => {
      for (const entry of array(payload.entry)) {
        if (!graphId(entry?.id)) continue;
        for (const change of array(entry.changes)) {
          const value = change?.value;
          if (change?.field === 'account_update' && allowedUpdates.has(value?.event)) {
            const phoneId = value?.metadata?.phone_number_id ?? value?.phone_number_id;
            this.db
              .prepare(
                `UPDATE wa_numbers SET issue=?,echo_at=0,version=version+1
              WHERE transport='meta' AND disconnected=0 AND waba=? AND (? IS NULL OR id=?)`,
              )
              .run(
                'Meta 号码连接发生变化，请重新核对授权',
                graphId(value.waba_info?.waba_id) ? value.waba_info.waba_id : entry.id,
                graphId(phoneId) ? phoneId : null,
                graphId(phoneId) ? phoneId : null,
              );
          }
          const phone = value?.metadata?.phone_number_id;
          const number = graphId(phone) && this.store.number(phone);
          if (!number || number.waba !== entry.id) continue;
          if (change.field === 'messages') {
            for (const raw of number.disconnected ? [] : array(value.messages)) {
              const event = whatsappEvent(value, raw, false);
              if (event) this.ingest(phone, event, false, true);
            }
            for (const status of array(value.statuses)) {
              if (messageId(status?.id))
                this.receipt(phone, status.id, status.status, status.biz_opaque_callback_data);
            }
          }
          if (change.field === 'smb_message_echoes' && number.coexistence && !number.disconnected) {
            for (const raw of array(value.message_echoes)) {
              const event = whatsappEvent(value, raw, true);
              if (event) this.ingest(phone, event, true, true);
            }
          }
        }
      }
    });
  }

  ingest(phone, event, outgoing, live, imported = null) {
    const now = this.now();
    const existing = this.db
      .prepare('SELECT * FROM wa_messages WHERE phone=? AND provider=?')
      .get(phone, event.provider);
    if (existing) {
      if (
        existing.edited === 0 &&
        existing.kind === (outgoing ? 'reply' : 'incoming') &&
        existing.type === event.type &&
        event.media &&
        queueMedia(this, existing.id, event)
      ) {
        this.db
          .prepare('UPDATE wa_messages SET body=? WHERE id=?')
          .run([format[event.type], event.body].filter(Boolean).join(' · '), existing.id);
        this.store.refresh(existing.thread, now, false, false, true);
      }
      if (outgoing && existing.kind === 'reply' && ['sending', 'unknown'].includes(existing.status))
        this.receipt(phone, event.provider, 'sent');
      return;
    }
    const thread = this.store.findCustomer(
      phone,
      event.customer,
      event.bsuid,
      event.name,
      event.address,
    );
    if (!thread) {
      this.db.prepare('UPDATE wa_numbers SET delayed_at=? WHERE id=?').run(now, phone);
      return;
    }
    const changed = event.type === 'edit' || event.type === 'revoke';
    const expired = now - event.time > maxLagMs || event.time > now + maxLagMs;
    if (live && expired)
      this.db.prepare('UPDATE wa_numbers SET delayed_at=? WHERE id=?').run(now, phone);
    if (outgoing && !changed && !expired && live)
      this.db.prepare('UPDATE wa_numbers SET echo_at=? WHERE id=?').run(now, phone);
    if (changed && event.target) {
      if (event.type === 'revoke')
        this.db
          .prepare(
            'DELETE FROM wa_media WHERE message=(SELECT id FROM wa_messages WHERE thread=? AND phone=? AND provider=?)',
          )
          .run(thread, phone, event.target);
      this.db
        .prepare(
          `UPDATE wa_messages SET body=?,edited=? WHERE thread=? AND provider=? AND edited<>2`,
        )
        .run(
          event.type === 'revoke' ? '消息已撤回' : event.body,
          event.type === 'revoke' ? 2 : 1,
          thread,
          event.target,
        );
    }
    const body =
      event.type === 'text'
        ? event.body
        : changed
          ? event.type === 'edit'
            ? '有消息被编辑'
            : '有消息被撤回'
          : [format[event.type] || '其他消息', event.body, !event.media && '请在手机查看']
              .filter(Boolean)
              .join(' · ');
    const inserted = this.db
      .prepare(
        `INSERT INTO wa_messages(phone,thread,provider,kind,type,body,time,received,
      author,status,target,source,edited) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        phone,
        thread,
        event.provider,
        changed ? 'note' : outgoing ? 'reply' : 'incoming',
        event.type,
        body,
        event.time,
        now,
        outgoing ? '手机 / 关联设备' : null,
        outgoing && !changed ? 'sent' : null,
        event.target,
        outgoing ? 'phone' : null,
        Number(changed),
      );
    if (event.media) queueMedia(this, inserted.lastInsertRowid, event);
    if (imported) imported.add(thread);
    else
      this.store.refresh(
        thread,
        now,
        !outgoing,
        live && !outgoing && !changed && phone === this.store.pilotNumber,
      );
  }

  receipt(phone, provider, status, client) {
    if (!['sent', 'delivered', 'read', 'failed'].includes(status)) return;
    const existing = this.db
      .prepare(
        `SELECT * FROM wa_messages WHERE phone=?
      AND (provider=? OR (provider IS NULL AND client=?)) AND kind='reply'`,
      )
      .get(phone, provider, clientKey(client) ? client : null);
    if (
      !existing ||
      statusRank[status] < statusRank[existing.status] ||
      (existing.status === 'failed' && status === 'sent')
    )
      return;
    if (existing.status === status && existing.provider === provider) return;
    this.db
      .prepare(`UPDATE wa_messages SET provider=?,status=?,error=? WHERE id=?`)
      .run(provider, status, status === 'failed' ? 'WhatsApp 报告消息发送失败' : '', existing.id);
    this.store.refresh(existing.thread, this.now());
  }

  setStatus(id, user, state) {
    if (!threadStatuses.includes(state)) throw whatsappError(400, '会话状态无效');
    return this.store.atomic(() => {
      this.store.authorizedThread(id, user);
      this.db.prepare('UPDATE wa_threads SET status=?,version=version+1 WHERE id=?').run(state, id);
      this.db
        .prepare(
          `UPDATE wa_drafts SET allow_auto=0,state=CASE state WHEN 'scheduled'
        THEN 'ready' ELSE state END WHERE thread=?`,
        )
        .run(id);
      return { status: state };
    });
  }

  resumeThread(id, user) {
    return this.store.atomic(() => {
      const row = this.store.authorizedThread(id, user);
      if (!row.handoff_reason) return { resumed: true };
      if (row.pending_id || this.store.uncertain(id))
        throw whatsappError(409, '请先处理客户消息并确认回复结果');
      this.db
        .prepare("UPDATE wa_threads SET handoff_reason='',version=version+1 WHERE id=?")
        .run(id);
      return { resumed: true };
    });
  }

  retryDraft(id, user) {
    return this.store.atomic(() => {
      const row = this.store.authorizedThread(id, user);
      const number = this.store.number(row.phone);
      if (number.disconnected) throw whatsappError(409, '号码已断开连接');
      if (number.project === null) throw whatsappError(409, '请在渠道设置为号码绑定项目');
      if (!row.pending_id || row.status === 'resolved')
        throw whatsappError(409, '没有需要起草的来信');
      const previous = this.store.draft(id);
      if (previous?.state === 'queued' && !previous.allow_auto)
        return { status: 'queued', revision: previous.revision, target: previous.target };
      this.db
        .prepare(
          `UPDATE wa_threads SET version=version+1,
        status=CASE WHEN handoff_reason<>'' THEN 'review' ELSE 'open' END WHERE id=?`,
        )
        .run(id);
      const current = this.store.thread(id);
      this.store.enqueue(current, this.store.message(row.pending_id), this.now(), false);
      return { status: 'queued', revision: current.version, target: row.pending_id };
    });
  }

  async syncThreadHistory(id, user, attachment) {
    const thread = this.store.authorizedThread(id, user);
    const number = this.store.number(thread.phone);
    if (number.transport !== 'baileys' || number.disconnected)
      throw whatsappError(409, '仅已连接的 WhatsApp 扫码会话支持请求更早记录');
    // WhatsApp sends messages preceding the anchor. For an old attachment start at its next message.
    const target =
      attachment &&
      this.db
        .prepare(
          `SELECT time,id FROM wa_messages WHERE thread=? AND id=? AND edited=0
      AND type IN ('image','audio','video','document','sticker') AND NOT EXISTS (SELECT 1 FROM wa_media WHERE message=wa_messages.id)`,
        )
        .get(id, attachment);
    if (attachment && !target) throw whatsappError(404, '该附件无需补取');
    const anchor = this.db
      .prepare(
        `SELECT provider,kind,time FROM wa_messages
      WHERE thread=? AND (time,id)>(?,?) AND provider IS NOT NULL AND kind IN ('incoming','reply')
      AND (kind='incoming' OR status IN ('sent','delivered','read')) ORDER BY time,id LIMIT 1`,
      )
      .get(id, target?.time ?? 0, target?.id ?? 0);
    if (attachment && !anchor)
      throw whatsappError(422, '需要这条消息之后的聊天记录才能补取，请先在手机查看。');
    await this.links.requestHistory(number.id, thread.address, anchor);
    return { status: 'requested' };
  }

  clearUncertain(id, user, input) {
    return this.store.atomic(() => {
      const row = this.store.authorizedThread(id, user);
      if (
        !Number.isSafeInteger(input?.messageId) ||
        this.store.uncertain(id)?.id !== input.messageId ||
        input?.confirmed !== true
      )
        throw whatsappError(409, '发送结果已变化，请刷新会话');
      const state = this.db
        .prepare(
          `UPDATE wa_messages SET status='failed',error='人工核对后解除待确认'
        WHERE thread=? AND id=? AND status='unknown'`,
        )
        .run(id, input.messageId);
      if (!state.changes) throw whatsappError(409, '发送结果已变化，请刷新会话');
      this.store.refresh(row.id, this.now());
      return { status: 'cleared' };
    });
  }

  async send(id, user, input, automatic = false) {
    const body = text(input?.message, 2000, true);
    const key = input.clientId,
      expected = input.replyTo ?? null,
      note = input.note === true;
    if (!clientKey(key) || (expected !== null && !Number.isSafeInteger(expected)))
      throw whatsappError(400, '回复编号无效');
    let deliver;
    const reservation = this.store.atomic(() => {
      const thread = this.store.authorizedThread(id, user);
      const number = this.store.number(thread.phone);
      const previous = this.db.prepare('SELECT * FROM wa_messages WHERE client=?').get(key);
      if (previous) {
        if (
          previous.thread !== id ||
          previous.body !== body ||
          previous.kind !== (note ? 'note' : 'reply') ||
          previous.author !== user.name ||
          (this.store.message(expected)?.provider ?? null) !== previous.target
        )
          throw whatsappError(409, '同一提交编号不能用于不同的回复');
        return previous;
      }
      if (note) {
        this.db
          .prepare(
            `INSERT INTO wa_messages(phone,thread,client,kind,body,time,received,author,status)
          VALUES(?,?,?,'note',?,?,?,?,'saved')`,
          )
          .run(number.id, id, key, body, this.now(), this.now(), user.name);
        this.db.prepare('UPDATE wa_threads SET version=version+1 WHERE id=?').run(id);
        return { status: 'saved' };
      }
      if (this.isMaintaining()) throw whatsappError(503, '系统正在维护，请稍后重试');
      this.sendable(thread, number);
      if (thread.pending_id !== expected)
        throw whatsappError(409, '有新消息或已经有人回复，请核对会话记录');
      let handoff = '';
      if (automatic) {
        const draft = this.store.draft(id);
        if (
          draft?.state !== 'scheduled' ||
          draft.target !== expected ||
          draft.body !== body ||
          this.automaticIssue(thread, number, draft) ||
          draft.basis !== this.basis(thread, number)?.stamp
        )
          throw whatsappError(409, '发送前复核未通过，请人工确认');
        handoff = draft.reason;
      }
      const target = this.store.message(expected)?.provider ?? null;
      let provider = null;
      if (number.transport === 'baileys') {
        const request = this.links.prepare(number.id, thread.address);
        provider = request.provider;
        deliver = () => request.send(body);
      } else {
        let token;
        try {
          token = this.credentials.open(number.secret, 'meta:' + number.id);
        } catch {
          throw whatsappError(503, '号码凭据无法读取，请重新授权');
        }
        deliver = () =>
          this.meta.send({
            phone: number.id,
            token,
            customer: thread.customer,
            bsuid: thread.bsuid,
            body,
            replyTo: target,
            clientId: key,
          });
      }
      const record = this.db
        .prepare(
          `INSERT INTO wa_messages(phone,thread,provider,client,kind,
        body,time,received,author,status,target,source) VALUES(?,?,?,?,'reply',?,?,?,?,'sending',?,?)`,
        )
        .run(
          number.id,
          id,
          provider,
          key,
          body,
          this.now(),
          this.now(),
          user.name,
          target,
          handoff ? 'handoff' : automatic ? 'ai' : 'page',
        );
      if (handoff)
        this.db
          .prepare("UPDATE wa_threads SET handoff_reason=?,status='review' WHERE id=?")
          .run(handoff, id);
      this.store.refresh(id, this.now());
      return { id: Number(record.lastInsertRowid), phone: number.id, status: 'sending' };
    });
    const present = ({ status, error }) => ({ status, reason: error || '' });
    if (!deliver) return present(reservation);
    let sent, issue;
    try {
      sent = await deliver();
    } catch (error) {
      issue = error;
    }
    return this.store.atomic(() => {
      const current = this.store.message(reservation.id);
      if (current.status === 'sending' || (current.status === 'unknown' && sent)) {
        const status = sent ? 'accepted' : issue?.uncertain ? 'unknown' : 'failed';
        this.db
          .prepare(
            `UPDATE wa_messages SET provider=COALESCE(?,provider),status=?,error=? WHERE id=?`,
          )
          .run(
            sent ?? null,
            status,
            issue?.status ? issue.message : issue ? '回复发送失败' : '',
            current.id,
          );
        this.store.refresh(id, this.now());
      }
      if (issue?.authorization)
        this.db
          .prepare('UPDATE wa_numbers SET issue=?,echo_at=0 WHERE id=? AND disconnected=0')
          .run(issue.message, current.phone);
      return present(this.store.message(reservation.id));
    });
  }

  sendable(thread, number) {
    if (number.disconnected) throw whatsappError(409, '号码已断开连接');
    const issue =
      number.transport === 'baileys'
        ? this.links.numberIssue(number.id)
        : !metaAvailable(this.env)
          ? 'Meta Cloud API 尚未配置'
          : number.issue;
    if (issue) throw whatsappError(409, issue);
    if (this.store.uncertain(thread.id))
      throw whatsappError(409, '上一条回复结果待确认，请核对手机和会话记录');
    if (
      number.transport === 'meta' &&
      (!thread.last_in || this.now() - thread.last_in >= replyWindowMs)
    )
      throw whatsappError(409, '网页的 24 小时回复窗口未开启或已结束，请在手机端处理');
  }

  basis(thread, number) {
    if (number.disconnected) return;
    const project = this.store.project(number.project);
    if (!project || !thread.pending_id) return;
    return this.replyContext(number, project, this.store.unanswered(thread.id).reverse());
  }

  replyContext(number, project, messages) {
    const materials = number.material_ids ?? project.material_ids;
    const evidence = replyEvidence(this.knowledge(), materials, messages, this.now());
    const writing = number.instruction ?? project.instruction;
    return {
      evidence,
      writing,
      stamp: JSON.stringify([
        project.id,
        materials,
        writing,
        number.handoff_text,
        evidence.fingerprint,
      ]),
    };
  }

  mayAutoReply(thread, number, job) {
    return (
      job.allow_auto &&
      number.id === this.store.pilotNumber &&
      number.mode === 'auto' &&
      job.received >= number.auto_since &&
      thread.status === 'open' &&
      !thread.handoff_reason
    );
  }

  automaticIssue(thread, number, job) {
    if (!this.mayAutoReply(thread, number, job)) return '本条回复留作草稿';
    const now = this.now();
    if (
      now - job.received > draftMaxAge ||
      (number.delayed_at && now - number.delayed_at < recoveryMs)
    )
      return '消息同步延迟，请人工确认是否已回复';
    if (number.transport === 'baileys' && !this.links.status(number.id).synchronized)
      return '扫码通道正在同步，请在手机确认是否已回复';
    if (
      number.transport === 'meta' &&
      number.coexistence &&
      (!number.echo_at || now - number.echo_at > replyWindowMs)
    )
      return '近期未收到手机回复同步，请在手机确认是否已回复';
    if (
      this.db
        .prepare(
          `SELECT 1 FROM wa_messages o JOIN wa_messages i ON i.thread=o.thread
      AND i.time=o.time WHERE o.thread=? AND o.kind='reply' AND o.source='phone'
      AND o.target IS NULL AND i.id=? LIMIT 1`,
        )
        .get(thread.id, job.target)
    )
      return '手机回复与客户消息的时间相同，请人工确认对应关系';
    try {
      this.sendable(thread, number);
    } catch (error) {
      return error.message;
    }
    return '';
  }

  updateDraft(job, state, output, basis = '', handoff = '') {
    return this.store.atomic(() => {
      const result = this.db
        .prepare(
          `UPDATE wa_drafts SET state=?,body=?,reason=?,sources=?,basis=?,due=?
        WHERE thread=? AND target=? AND revision=? AND state=?`,
        )
        .run(
          state,
          output.body,
          output.reason,
          JSON.stringify(output.sources),
          basis,
          Math.max(this.now(), job.received + this.autoDelayMs),
          job.thread,
          job.target,
          job.revision,
          job.state,
        );
      if (result.changes)
        this.db
          .prepare(
            `UPDATE wa_threads SET version=version+1,
        handoff_reason=CASE WHEN ?<>'' THEN ? ELSE handoff_reason END,
        status=CASE WHEN handoff_reason<>'' AND status='review' THEN 'review'
          WHEN status IN ('open','review') THEN ? ELSE status END WHERE id=?`,
          )
          .run(handoff, handoff, state === 'review' || handoff ? 'review' : 'open', job.thread);
    });
  }

  async runNext() {
    const job = this.db
      .prepare(
        `SELECT * FROM wa_drafts WHERE state IN ('queued','scheduled')
      AND due<=? ORDER BY due,thread LIMIT 1`,
      )
      .get(this.now());
    if (!job) return;
    const thread = this.store.thread(job.thread),
      number = this.store.number(thread.phone);
    const snapshot = this.basis(thread, number);
    if (!snapshot || thread.pending_id !== job.target) {
      this.db
        .prepare('DELETE FROM wa_drafts WHERE thread=? AND revision=?')
        .run(job.thread, job.revision);
      return;
    }
    const output =
      job.state === 'scheduled'
        ? {
            body: job.body,
            reason: job.reason,
            sources: JSON.parse(job.sources),
            automatic: true,
          }
        : await prepareWhatsAppReply(
            this.getDraftModel(),
            snapshot.evidence,
            snapshot.writing,
            Boolean(this.mayAutoReply(thread, number, job)),
          );
    const current = this.store.thread(job.thread),
      account = this.store.number(number.id);
    const active = this.store.draft(job.thread);
    if (
      active?.revision !== job.revision ||
      active.state !== job.state ||
      current.pending_id !== job.target
    )
      return;
    if (
      snapshot.stamp !== this.basis(current, account)?.stamp ||
      (job.state === 'scheduled' && job.basis !== snapshot.stamp)
    ) {
      this.updateDraft(job, 'review', {
        ...output,
        body: '',
        sources: [],
        reason: '项目素材或会话已更新，请重新起草',
      });
      return;
    }
    const handoff = output.reason;
    if ((output.automatic || handoff) && this.mayAutoReply(current, account, active)) {
      const reason = this.automaticIssue(current, account, active);
      if (reason) {
        this.updateDraft(job, 'review', { ...output, reason }, '', handoff);
        return;
      }
      if (job.state === 'queued') {
        const next = handoff
          ? { ...output, body: handoffNotice(account, snapshot.evidence.question) }
          : output;
        this.updateDraft(job, 'scheduled', next, snapshot.stamp);
        return;
      }
      let result;
      try {
        result = await this.send(
          job.thread,
          { name: 'AI', admin: true },
          {
            message: job.body,
            replyTo: job.target,
            clientId: 'whatsapp-ai-' + job.thread + '-' + job.revision,
          },
          true,
        );
      } catch (error) {
        result = { status: 'failed', reason: error.status ? error.message : '自动回复提交失败' };
      }
      if (['accepted', 'sent', 'delivered', 'read'].includes(result.status)) {
        if (handoff) this.updateDraft(job, 'review', { ...output, body: '' });
        return;
      }
      this.updateDraft(
        job,
        'review',
        {
          ...output,
          body: handoff ? '' : output.body,
          reason: result.reason || '自动发送结果待确认',
        },
        '',
        handoff,
      );
      return;
    }
    this.updateDraft(job, output.reason ? 'review' : 'ready', output);
  }
}

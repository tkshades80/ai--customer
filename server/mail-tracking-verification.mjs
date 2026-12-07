import { createHash, randomUUID } from 'node:crypto';
import { mailTrackingError as fail, publicHttps } from './mail-tracking-settings.mjs';
import { signaturePlainTextHtml } from '../src/domain/mail-signature.mjs';

const requestPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const errno = (message) => fail(409, message);
const signalWait = 15 * 60000;
const normalized = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const addressPattern = /^[a-z0-9.!#$%&'*+/=?^_{|}~-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u;
function validAddress(address) {
  if (address.length > 254 || !addressPattern.test(address)) return false;
  const [local, domain] = address.split('@');
  return (
    !local.startsWith('.') &&
    !local.endsWith('.') &&
    !local.includes('..') &&
    domain
      .split('.')
      .every((label) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'))
  );
}
const connectedAddresses = (mailboxes) => new Set(mailboxes.map(({ email }) => normalized(email)));
const defaultRecipients = (env) =>
  [
    ...new Set(
      String(env.EMAIL_TRACKING_TEST_RECIPIENTS || '')
        .split(',')
        .map(normalized),
    ),
  ].filter((address) => addressPattern.test(address));
const isVerifiedSender = (value) =>
  value?.configured === true && value.smtpStatus === 'connected' && !value.paused;
const stamp = (now) => new Date(now).toISOString();
const configFingerprint = ({ origin, key }) =>
  createHash('sha256')
    .update(JSON.stringify([origin, key]))
    .digest('hex');
const matches = (addresses, recipient) =>
  Array.isArray(addresses) &&
  addresses.some((item) => normalized(item?.address || item) === recipient);

export class MailTrackingVerification {
  constructor(flow) {
    this.flow = flow;
    this.service = flow.service;
    this.db = flow.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_tracking_verification (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, request_id TEXT NOT NULL, actor TEXT NOT NULL,
        fingerprint TEXT NOT NULL, mailbox_id TEXT NOT NULL, sender TEXT NOT NULL,
        recipient TEXT NOT NULL, subject TEXT NOT NULL, message_id TEXT NOT NULL,
        text TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, submitted_at TEXT,
        sent_at TEXT, UNIQUE (scope,request_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS mail_tracking_verification_nonce
        ON mail_tracking_verification(request_id);
      CREATE INDEX IF NOT EXISTS mail_tracking_verification_current
        ON mail_tracking_verification(scope,fingerprint,created_at DESC);
      CREATE INDEX IF NOT EXISTS mail_tracking_verification_sent
        ON mail_tracking_verification(scope,sent_at) WHERE state='accepted';
      CREATE INDEX IF NOT EXISTS mail_tracking_verification_msg
        ON mail_tracking_verification(mailbox_id,sender,message_id);
      UPDATE mail_tracking_verification SET state=CASE
        WHEN submitted_at IS NULL THEN 'failed' ELSE 'unknown' END WHERE state='sending';
    `);
  }

  options() {
    const env = this.flow.settings.environment(this.service.getEnv());
    const mailboxes = this.service.mailboxes.list();
    return {
      senders: mailboxes.filter(isVerifiedSender).map(({ id, email }) => ({ id, email })),
      ...this.recipientOptions(mailboxes, env),
      target: publicHttps(env.EMAIL_TRACKING_TEST_TARGET ?? 'https://example.com/', false),
    };
  }

  recipientOptions(mailboxes, env) {
    const saved = this.flow.settings.connections.mailTrackingRecipients;
    const internal = connectedAddresses(mailboxes);
    return {
      recipientVersion: saved?.version ?? 0,
      recipients: (saved?.addresses ?? defaultRecipients(env)).filter(
        (address) => !internal.has(address),
      ),
    };
  }

  saveRecipients(input) {
    const { connections } = this.flow.settings;
    if (!connections.path) throw fail(503, '服务器尚未设置 API 连接配置文件');
    if (!Array.isArray(input?.recipients) || !Number.isSafeInteger(input.recipientVersion))
      throw fail(400, '受控收件地址列表格式不正确');
    const saved = connections.mailTrackingRecipients;
    const version = saved?.version ?? 0;
    if (input.recipientVersion !== version)
      throw errno('收件地址列表已更新，请取消后刷新状态，再重新编辑');
    const internal = connectedAddresses(this.service.mailboxes.list());
    const addresses = new Set();
    const previous = new Set(
      saved?.addresses ?? defaultRecipients(this.flow.settings.environment(this.service.getEnv())),
    );
    for (const [index, value] of input.recipients.entries()) {
      const address = normalized(value);
      if (!validAddress(address) && !previous.has(address))
        throw fail(400, `第 ${index + 1} 个邮箱地址格式不正确`);
      if (internal.has(address)) throw fail(400, `${address} 已接入邮件中心，不能作为受控收件地址`);
      if (addresses.has(address)) throw fail(400, `${address} 已在受控收件地址列表中`);
      addresses.add(address);
    }
    const recipients = [...addresses];
    connections.saveMailTrackingRecipients({ version: version + 1, addresses: recipients });
    return { recipientVersion: version + 1, recipients };
  }

  isVerification(box, input) {
    const messageId =
      input.direction === 'outbound'
        ? input.messageId
        : input.inReplyTo || input.references?.at(-1);
    if (!messageId?.startsWith('<tracking-verification-')) return false;
    return !!this.db
      .prepare(
        `
      SELECT id FROM mail_tracking_verification WHERE mailbox_id=? AND sender=? AND message_id=?
    `,
      )
      .get(box.id, normalized(box.email), messageId);
  }

  counts(id) {
    const counts = this.db
      .prepare(
        `
      SELECT
        coalesce((SELECT n FROM mail_return_signal_counts WHERE token=h.token AND kind='open'),0) opened,
        coalesce((SELECT n FROM mail_return_signal_counts WHERE token=h.token AND kind='click'),0) clicked
      FROM mail_return_handles h WHERE h.kind='verification' AND h.source_id=?
    `,
      )
      .get(id);
    return counts || { opened: 0, clicked: 0 };
  }

  present(row) {
    if (!row) return null;
    const counts = this.counts(row.id);
    const receivedBoth = !!counts.opened && !!counts.clicked;
    const state =
      row.state === 'accepted' || row.state === 'unknown'
        ? receivedBoth
          ? 'verified'
          : row.state === 'unknown'
            ? 'unknown'
            : this.service.now() - Date.parse(row.sent_at) >= signalWait
              ? 'no_signal'
              : 'waiting'
        : row.state;
    const confirmed = row.state === 'accepted' || (row.state === 'unknown' && receivedBoth);
    const note =
      row.state === 'failed'
        ? row.submitted_at
          ? '邮箱服务商明确拒收，请核对受控地址后重试。'
          : '邮件未提交，请核对发件邮箱和追踪配置后重试。'
        : state === 'unknown'
          ? '提交结果待核实，系统保留本次编号。请先检查受控收件箱。'
          : '';
    const params = new URLSearchParams({
      tab: 'return-flow',
      kind: 'verification',
      mailboxId: row.mailbox_id,
      message: 'verification:' + row.id,
    });
    return {
      id: row.id,
      number: row.subject.split(' ').at(-1),
      state,
      sender: row.sender,
      mailboxId: row.mailbox_id,
      recipient: row.recipient,
      subject: row.subject,
      sentAt: confirmed ? row.sent_at || row.submitted_at : null,
      note,
      ...counts,
      to: confirmed ? '/inbox?' + params : null,
    };
  }

  latest() {
    const config = this.flow.config();
    if (!config.key || !config.origin) return null;
    return this.present(
      this.db
        .prepare(
          `SELECT * FROM mail_tracking_verification
      WHERE scope=? AND fingerprint=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,
        )
        .get(this.service.getScope(), configFingerprint(config)),
    );
  }

  read(id) {
    return this.db
      .prepare('SELECT * FROM mail_tracking_verification WHERE scope=? AND id=?')
      .get(this.service.getScope(), id);
  }

  async send(actor, input) {
    await this.flow.settings.ready;
    if (
      !input ||
      typeof input.mailboxId !== 'string' ||
      typeof input.recipient !== 'string' ||
      typeof input.requestId !== 'string' ||
      !requestPattern.test(input.requestId)
    )
      throw fail(400, '请选择验证邮箱和受控收件地址');
    const { mailboxId, requestId } = input;
    const recipient = normalized(input.recipient);
    const scope = this.service.getScope();
    const existing = this.db
      .prepare('SELECT * FROM mail_tracking_verification WHERE request_id=?')
      .get(requestId);
    if (existing) {
      if (
        existing.scope !== scope ||
        existing.mailbox_id !== mailboxId ||
        existing.recipient !== recipient
      )
        throw errno('本次请求已绑定另一个发件邮箱或受控地址，请刷新后重试');
      return this.present(existing);
    }
    const config = this.flow.config();
    if (!config.enabled) throw errno('请先保存并启用完整的回流配置');
    const { senders, recipients, target } = this.options();
    const box = senders.find(({ id }) => id === mailboxId);
    if (!box || !recipients.includes(recipient))
      throw fail(400, '请选择已验证发件邮箱及服务器许可的受控地址');
    if (!target) throw errno('受控验证链接尚未配置有效的公网 HTTPS 地址');
    const sender = normalized(box.email);
    const fingerprint = configFingerprint(config);
    const previous = this.db
      .prepare(
        `SELECT * FROM mail_tracking_verification
      WHERE scope=? AND mailbox_id=? AND sender=? AND recipient=? AND state IN ('sending','unknown')
      ORDER BY created_at DESC LIMIT 1`,
      )
      .get(scope, mailboxId, sender, recipient);
    if (previous && this.present(previous).state !== 'verified')
      throw errno('上次验证仍在发送或结果待核实，请先检查受控收件箱');
    const id = randomUUID();
    const number = id.slice(0, 13).replace('-', '').toUpperCase();
    const subject = '邮件回流受控验证 ' + number;
    const messageId = '<tracking-verification-' + id + '@' + sender.split('@')[1] + '>';
    const text = '回流验证编号 ' + number + '\n允许显示远程图片，然后点击验证链接：' + target;
    const created = stamp(this.service.now());
    this.db
      .prepare(
        `INSERT INTO mail_tracking_verification
      (id,scope,request_id,actor,fingerprint,mailbox_id,sender,recipient,subject,message_id,text,state,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'sending',?)`,
      )
      .run(
        id,
        scope,
        requestId,
        actor,
        fingerprint,
        mailboxId,
        sender,
        recipient,
        subject,
        messageId,
        text,
        created,
      );
    const raw = {
      to: recipient,
      subject,
      text,
      html:
        signaturePlainTextHtml('回流验证编号 ' + number) +
        '<br><a href="' +
        signaturePlainTextHtml(target) +
        '">验证链接</a>',
      messageId,
      expectedAccount: sender,
    };
    const payload = this.flow.outbound('verification', id, mailboxId, raw, scope);
    let submitted = false;
    let status = 'failed';
    let sentAt = null;
    try {
      if (payload === raw) throw errno('验证邮件未生成签名');
      const result = await this.service.mailboxes.send(mailboxId, payload, {
        beforeSend: () => {
          const current = this.flow.config();
          const liveBox = this.service.mailboxes.get(mailboxId);
          if (
            !current.enabled ||
            configFingerprint(current) !== fingerprint ||
            this.service.getScope() !== scope ||
            !isVerifiedSender(liveBox) ||
            normalized(liveBox.email) !== sender ||
            !this.options().recipients.includes(recipient)
          )
            throw errno('发送前配置或发件邮箱已变化，请刷新后重试');
          this.db
            .prepare('UPDATE mail_tracking_verification SET submitted_at=? WHERE id=?')
            .run(stamp(this.service.now()), id);
          submitted = true;
        },
      });
      if (
        submitted &&
        matches(result?.accepted, recipient) &&
        !matches(result?.rejected, recipient)
      ) {
        status = 'accepted';
        sentAt = stamp(this.service.now());
      } else if (submitted && !matches(result?.rejected, recipient)) status = 'unknown';
    } catch {
      status = submitted ? 'unknown' : 'failed';
    }
    this.db
      .prepare('UPDATE mail_tracking_verification SET state=?,sent_at=? WHERE id=?')
      .run(status, sentAt, id);
    if (scope !== this.service.getScope()) throw errno('所属工作区已切换，请刷新后核对发送结果');
    return this.present(this.read(id));
  }
}

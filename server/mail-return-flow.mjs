import { MailTrackingVerification } from './mail-tracking-verification.mjs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
import { signaturePlainTextHtml } from '../src/domain/mail-signature.mjs';
import { mailboxAccountKey } from './mail-conversations.mjs';

const paths = { open: '/api/v1/mail-return/open.gif', click: '/api/v1/mail-return/click' };
const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const dayMs = 86400000;
const beijingOffset = 8 * 3600000;
const pageSize = 25;
const messageIdPattern = /^<[^<>\s@]+@[^<>\s@]+>$/u;
const keyPattern = /^[0-9a-f-]{36}$/u;
const kinds = ['first', 'followup', 'manual', 'automatic', 'verification'];
const metrics = ['sent', 'tracked', 'opened', 'clicked', 'replied', 'bounced'];
const zeroes = () => Object.fromEntries(metrics.map((metric) => [metric, 0]));
const fail = (status, message) => Object.assign(new Error(message), { status });
const stamp = (ms) => new Date(ms).toISOString();
const address = (value) =>
  String(value || '')
    .trim()
    .toLowerCase();

function externalUrl(value) {
  if (!value || value.length > 3000 || /[\u0000-\u0020\u007f]/u.test(value)) return;
  const url = URL.parse(value);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password)
    return url;
}

function configuration(env) {
  const url = externalUrl(String(env.EMAIL_TRACKING_BASE_URL || '').trim());
  const origin = url?.protocol === 'https:' && url.href === url.origin + '/' ? url.origin : '';
  const key =
    typeof env.EMAIL_TRACKING_SECRET === 'string' &&
    Buffer.byteLength(env.EMAIL_TRACKING_SECRET.trim(), 'utf8') >= 32
      ? env.EMAIL_TRACKING_SECRET.trim()
      : '';
  return {
    enabled: env.EMAIL_TRACKING_ENABLED === '1' && !!origin && !!key,
    requested: env.EMAIL_TRACKING_ENABLED === '1',
    origin,
    key,
  };
}

const signature = (key, kind, token, target) =>
  createHmac('sha256', key)
    .update(JSON.stringify([kind, token, target]))
    .digest();

function trackedHtml(html, text, trackUrl, origin) {
  const doc = parseDocument(html || signaturePlainTextHtml(text || ''));
  const rewrite = (nodes) => {
    for (const node of [...nodes]) {
      if (node.name === 'a' && node.attribs) {
        const signed = trackUrl(node.attribs.href, origin);
        if (signed) node.attribs.href = signed;
      } else if (node.children && !['script', 'style'].includes(node.name)) {
        rewrite(node.children);
      } else if (node.type === 'text' && /https?:\/\//u.test(node.data || '')) {
        let cursor = 0;
        let fragment = '';
        for (const hit of node.data.matchAll(/https?:\/\/[^\s<>"']+/gu)) {
          const target = hit[0].replace(/[.,!?;:)\]]+$/u, '');
          const signed = trackUrl(target, origin);
          if (!signed) continue;
          fragment +=
            signaturePlainTextHtml(node.data.slice(cursor, hit.index)) +
            '<a href="' +
            signaturePlainTextHtml(signed) +
            '">' +
            signaturePlainTextHtml(target) +
            '</a>';
          cursor = hit.index + target.length;
        }
        if (cursor)
          DomUtils.replaceElement(
            node,
            parseDocument(
              '<span>' + fragment + signaturePlainTextHtml(node.data.slice(cursor)) + '</span>',
            ).children[0],
          );
      }
    }
  };
  rewrite(doc.children);
  return DomUtils.getOuterHTML(doc, { encodeEntities: 'utf8' });
}

const first = `SELECT 'first' AS kind,d.id AS source_id,d.data->>'mailboxId' mailbox_id,
 d.data->>'from' sender,d.data->>'to' recipient,d.data->>'customerId' customer_id,
 d.data->>'messageId' message_id,d.data->>'subject' subject,d.data->>'sentAt' sent_at,
 c.data->>'name' campaign,b.received_at bounce_at,b.diagnosis->>'noticeMessageId' bounce_notice
 FROM outreach_deliveries d INDEXED BY mail_return_first_sent JOIN outreach_campaigns c ON c.id=d.campaign_id
 LEFT JOIN outreach_delivery_bounces b ON b.delivery_id=d.id
 WHERE d.state='accepted' AND c.data->>'scope'=$scope AND d.data->>'mode'='production'
 AND c.data->>'mode'='production' AND json_extract(d.data,'$.sentAt') >= $from AND json_extract(d.data,'$.sentAt') < $to`;
const followup = `SELECT 'followup',f.id,f.data->>'mailboxId',f.data->>'from',f.data->>'to',
 f.data->>'customerId',f.data->>'messageId',f.data->>'subject',f.data->>'sentAt',c.data->>'name',NULL,NULL
 FROM outreach_followups f INDEXED BY mail_return_followup_sent JOIN outreach_deliveries d ON d.id=f.data->>'firstId'
 JOIN outreach_campaigns c ON c.id=d.campaign_id AND c.id=f.data->>'campaignId'
 WHERE f.state IN ('accepted','bounced') AND d.state='accepted' AND c.data->>'scope'=$scope
 AND c.data->>'mode'='production' AND coalesce(f.data->>'originalMailboxId', f.data->>'mailboxId')=d.data->>'mailboxId'
 AND f.data->>'customerId'=d.data->>'customerId'
 AND json_extract(f.data,'$.sentAt') >= $from AND json_extract(f.data,'$.sentAt') < $to`;
const replies = `SELECT o.data->>'origin',o.data->>'id',o.data->>'mailboxId',o.data->>'from',
 o.data->>'to',t.data->>'customerId',coalesce(o.data->>'smtpMessageId',o.data->>'messageId'),
 o.data->>'subject',o.data->>'sentAt',NULL,NULL,NULL
 FROM mail_reply_operations o JOIN mailbox_threads t ON t.id=o.conversation_id
 LEFT JOIN mail_reception r ON r.source_id=o.data->>'replyToMessageId' AND r.thread_id=t.id
 WHERE o.status='accepted' AND o.data->>'origin' IN ('manual','automatic')
 AND coalesce(o.data->>'scope',r.info->>'scope',$scope)=$scope
 AND t.account_key=mail_account_key(o.data->>'mailboxId',o.data->>'from')
 AND json_extract(o.data,'$.sentAt') >= $from AND json_extract(o.data,'$.sentAt') < $to`;
const verification = `SELECT 'verification',v.id,v.mailbox_id,v.sender,v.recipient,NULL,
 v.message_id,v.subject,coalesce(v.sent_at,v.submitted_at),NULL,NULL,NULL FROM mail_tracking_verification v
 WHERE v.scope=$scope AND (v.state='accepted' OR (
   v.state='unknown' AND v.submitted_at IS NOT NULL AND EXISTS (
     SELECT 1 FROM mail_return_handles h
     JOIN mail_return_signal_counts opens ON opens.token=h.token AND opens.kind='open' AND opens.n>0
     JOIN mail_return_signal_counts clicks ON clicks.token=h.token AND clicks.kind='click' AND clicks.n>0
     WHERE h.kind='verification' AND h.source_id=v.id AND h.scope=v.scope
     AND h.account_key=mail_account_key(v.mailbox_id,v.sender)
   )))
 AND coalesce(v.sent_at,v.submitted_at)>=$from AND coalesce(v.sent_at,v.submitted_at)<$to`;
const inbound = `h.account_key=m.account_key AND h.direction='inbound' AND h.source='imap'
 AND h.parent_id=m.message_id AND h.stamp>=m.sent_at
 AND ((h.classification='normal' AND h.sender=lower(m.recipient)) OR h.classification='hard_bounce')`;
const cohort = (sent) => `WITH sent(kind,source_id,mailbox_id,sender,recipient,
 customer_id,message_id,subject,sent_at,campaign,bounce_at,bounce_notice) AS (${sent}), scoped AS (
 SELECT *,mail_account_key(mailbox_id,sender) account_key FROM sent
 WHERE mail_account_key(mailbox_id,sender) IN (SELECT value FROM json_each($accounts))
 AND ($kind='' OR kind=$kind) AND ($id='' OR kind||':'||source_id=$id)
 AND ($message='' OR message_id=$message)
 AND CASE $business WHEN 'customer' THEN coalesce(customer_id,'')<>'' WHEN 'unlinked' THEN coalesce(customer_id,'')='' ELSE 1 END
 AND lower(recipient) NOT IN (SELECT value FROM json_each($internal))
 AND coalesce(recipient,'')<>'' AND coalesce(message_id,'')<>''
), facts AS (
 SELECT m.*, h.token,
   coalesce((SELECT n FROM mail_return_signal_counts WHERE token=h.token AND kind='open'),0) open_count,
   coalesce((SELECT n FROM mail_return_signal_counts WHERE token=h.token AND kind='click'),0) click_count,
   (SELECT count(*) FROM mailbox_reply_headers h WHERE ${inbound} AND h.classification='normal') reply_count,
   CASE WHEN m.bounce_at IS NOT NULL OR EXISTS (
     SELECT 1 FROM mailbox_reply_headers h WHERE ${inbound} AND h.classification='hard_bounce'
   ) THEN 1 ELSE 0 END bounced
 FROM scoped m LEFT JOIN mail_return_handles h ON h.kind=m.kind AND h.source_id=m.source_id
 AND h.scope=$scope AND h.account_key=m.account_key
), filtered AS (
 SELECT * FROM facts WHERE
 ($q='' OR instr(lower(concat_ws(' ',subject,sender,recipient,campaign)),$q)>0)
 AND CASE $signal WHEN 'opened' THEN open_count>0 WHEN 'clicked' THEN click_count>0
 WHEN 'replied' THEN reply_count>0 WHEN 'bounced' THEN bounced=1
 WHEN 'tracked' THEN token IS NOT NULL WHEN 'untracked' THEN token IS NULL WHEN 'awaiting' THEN token IS NOT NULL AND open_count=0 AND click_count=0
 ELSE 1 END
)`;
const sums = `count(*) sent,count(token) tracked,
 count(*) FILTER (WHERE open_count>0) opened,count(*) FILTER (WHERE click_count>0) clicked,
 count(*) FILTER (WHERE reply_count>0) replied,coalesce(sum(bounced),0) bounced`;
const rates = (row) => ({ ...row, openRate: row.tracked ? row.opened / row.tracked : null });
const visible = (row) => {
  const {
    kind,
    source_id,
    mailbox_id,
    sender,
    recipient,
    customer_id,
    message_id,
    subject,
    sent_at,
    campaign,
    token,
    open_count,
    click_count,
    reply_count,
    bounced,
  } = row;
  return {
    id: kind + ':' + source_id,
    kind,
    mailboxId: mailbox_id,
    sender,
    recipient,
    customerId: customer_id,
    messageId: message_id,
    subject,
    sentAt: sent_at,
    campaign,
    tracked: !!token,
    openCount: open_count,
    clickCount: click_count,
    replyCount: reply_count,
    bounced: !!bounced,
  };
};

export class MailReturnFlow {
  constructor(service) {
    this.service = service;
    this.db = service.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_return_handles (
        token TEXT PRIMARY KEY, kind TEXT NOT NULL, source_id TEXT NOT NULL, scope TEXT NOT NULL,
        account_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(kind,source_id)
      );
      CREATE TABLE IF NOT EXISTS mail_return_events (
        id INTEGER PRIMARY KEY, token TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, target TEXT
      );
      CREATE INDEX IF NOT EXISTS mail_return_event_timeline ON mail_return_events(token,at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS mail_return_signal_counts (
        token TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(token,kind)
      );
      CREATE TRIGGER IF NOT EXISTS mail_return_count_event AFTER INSERT ON mail_return_events BEGIN
        INSERT INTO mail_return_signal_counts VALUES(new.token,new.kind,1)
        ON CONFLICT(token,kind) DO UPDATE SET n=n+1;
      END;
      CREATE INDEX IF NOT EXISTS mail_return_inbound_parent ON mailbox_reply_headers(account_key,parent_id,stamp)
        WHERE direction='inbound' AND source='imap' AND parent_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS mail_return_first_sent ON outreach_deliveries(json_extract(data,'$.sentAt'))
        WHERE state='accepted';
      CREATE INDEX IF NOT EXISTS mail_return_followup_sent ON outreach_followups(json_extract(data,'$.sentAt'))
        WHERE state IN ('accepted','bounced');
      CREATE INDEX IF NOT EXISTS mail_return_reply_record ON mail_reply_operations(json_extract(data,'$.id'));
      CREATE INDEX IF NOT EXISTS mail_return_reply_sent ON mail_reply_operations(json_extract(data,'$.sentAt'))
        WHERE status='accepted';
    `);
    this.verification = new MailTrackingVerification(this);
  }

  config() {
    return (
      this.settings?.current(this.service.getEnv(), this.service.now()) ||
      configuration(this.service.getEnv())
    );
  }

  status() {
    const { enabled, requested, origin, key } = this.config();
    return { enabled, requested, origin, hasSecret: !!key };
  }

  outbound(kind, id, mailboxId, payload, scope = this.service.getScope()) {
    try {
      const { enabled, origin, key } = this.config();
      const boxes = this.service.mailboxes.list();
      const box = boxes.find((item) => item.id === mailboxId);
      if (
        !enabled ||
        !box ||
        address(box.email) !== address(payload.expectedAccount) ||
        !messageIdPattern.test(payload.messageId || '') ||
        !address(payload.to) ||
        boxes.some((item) => address(item.email) === address(payload.to))
      )
        return payload;
      const token = randomUUID();
      const link = (kind, target = '') => {
        const params = new URLSearchParams({
          t: token,
          s: signature(key, kind, token, target).toString('hex'),
        });
        if (target) params.set('u', Buffer.from(target).toString('base64url'));
        return origin + paths[kind] + '?' + params;
      };
      const createLink = (value) => {
        const url = externalUrl(value);
        return url && !(url.origin === origin && Object.values(paths).includes(url.pathname))
          ? link('click', value)
          : '';
      };
      const doc = trackedHtml(payload.html, payload.text, createLink, origin);
      const image =
        '<img src="' +
        signaturePlainTextHtml(link('open')) +
        '" alt="" width="1" height="1" style="display:block;border:0">';
      const html = /<\/body>/iu.test(doc)
        ? doc.replace(/<\/body>/iu, image + '</body>')
        : doc + image;
      this.db
        .prepare(
          `INSERT INTO mail_return_handles VALUES (?,?,?,?,?,?)
        ON CONFLICT(kind,source_id) DO UPDATE SET token=excluded.token,scope=excluded.scope,
          account_key=excluded.account_key,created_at=excluded.created_at`,
        )
        .run(token, kind, id, scope, mailboxAccountKey(box), stamp(this.service.now()));
      return { ...payload, html };
    } catch {
      // Tracking must not change SMTP certainty, retries, or the original stored message.
      return payload;
    }
  }

  verify(kind, params) {
    const config = this.config();
    const keys = config.verificationKeys || (config.key ? [config.key] : []);
    const token = params.get('t') || '';
    const sig = params.get('s') || '';
    const encoded = params.get('u') || '';
    if (
      !keys.length ||
      !keyPattern.test(token) ||
      !/^[a-f0-9]{64}$/u.test(sig) ||
      (kind === 'click' ? !/^[A-Za-z0-9_-]{1,16000}$/u.test(encoded) : !!encoded)
    )
      return null;
    const target = encoded ? Buffer.from(encoded, 'base64url').toString() : '';
    if (
      kind === 'click' &&
      (!externalUrl(target) || Buffer.from(target).toString('base64url') !== encoded)
    )
      return null;
    const received = Buffer.from(sig, 'hex');
    if (!keys.some((key) => timingSafeEqual(signature(key, kind, token, target), received)))
      return null;
    return { token, target };
  }

  callback(url, method, response) {
    const kind = Object.keys(paths).find((name) => paths[name] === url.pathname);
    const signed = method === 'GET' && this.verify(kind, url.searchParams);
    const handle =
      signed &&
      this.db.prepare('SELECT token FROM mail_return_handles WHERE token=?').get(signed.token);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (!handle) {
      response.writeHead(method === 'GET' ? 404 : 405).end();
      return;
    }
    try {
      this.db
        .prepare('INSERT INTO mail_return_events(token,kind,at,target) VALUES (?,?,?,?)')
        .run(signed.token, kind, stamp(this.service.now()), signed.target || null);
    } catch {
      // A valid link still serves its destination when the signal cannot be stored.
    }
    if (kind === 'open') response.writeHead(200, { 'Content-Type': 'image/gif' }).end(pixel);
    else response.writeHead(302, { Location: new URL(signed.target).href }).end();
  }

  originalHtml(html) {
    if (!Object.values(paths).some((path) => html?.includes(path))) return html;
    const doc = parseDocument(html);
    for (const node of DomUtils.findAll(
      (item) => item.name === 'img' || item.name === 'a',
      doc.children,
    )) {
      const url = URL.parse(node.attribs.src || node.attribs.href || '');
      if (!url) continue;
      if (node.name === 'img' && url.pathname === paths.open) DomUtils.removeElement(node);
      if (node.name === 'a' && url.pathname === paths.click) {
        const verified = this.verify('click', url.searchParams);
        if (verified) node.attribs.href = verified.target;
        else delete node.attribs.href;
      }
    }
    return DomUtils.getOuterHTML(doc, { encodeEntities: 'utf8' });
  }

  bindings(options, unrestricted = false) {
    const now = this.service.now();
    const box = options.mailboxId || 'all';
    const boxes = this.service.mailboxes.list();
    const selected = box === 'all' ? boxes : boxes.filter((item) => item.id === box);
    const from = options.from ? Date.parse(options.from) : now - 30 * dayMs;
    const to = options.to ? Date.parse(options.to) : now + 1;
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from > to ||
      (!unrestricted && to - from > 367 * dayMs)
    )
      throw fail(400, '请选择一天至一年的统计期间');
    return {
      scope: this.service.getScope(),
      from: stamp(from),
      to: stamp(to),
      accounts: JSON.stringify(selected.map(mailboxAccountKey)),
      internal: JSON.stringify(boxes.map((item) => address(item.email))),
      kind: kinds.includes(options.kind) ? options.kind : '',
      signal: options.signal || '',
      business: options.business || '',
      id: options.id || '',
      message: options.message || '',
      q: String(options.q || '')
        .trim()
        .toLowerCase()
        .slice(0, 160),
    };
  }

  query(sql, bindings, all = false) {
    let sources = bindings.kind === 'verification' ? [verification] : [first, followup, replies];
    const [kind, sourceId] = bindings.id.split(':', 2);
    if (kinds.includes(kind) && sourceId) {
      const [source, idColumn] =
        kind === 'first'
          ? [first, 'd.id']
          : kind === 'followup'
            ? [followup, 'f.id']
            : kind === 'verification'
              ? [verification, 'v.id']
              : [replies, "json_extract(o.data,'$.id')"];
      sources = [
        source.replace(/ INDEXED BY mail_return_\w+_sent/u, '') + ' AND ' + idColumn + '=$sourceId',
      ];
    }
    const stmt = this.db.prepare(cohort(sources.join(' UNION ALL ')) + sql);
    stmt.setAllowUnknownNamedParameters(true);
    const values = { ...bindings, sourceId: sourceId || '' };
    return all ? stmt.all(values) : stmt.get(values);
  }

  summary(options = {}, bindings = this.bindings(options)) {
    const rows = this.query(
      `
      SELECT date(sent_at,'+8 hours') day,${sums} FROM filtered GROUP BY day
    `,
      bindings,
      true,
    );
    const daily = [];
    const monthly = new Map();
    const map = new Map(rows.map(({ day, ...values }) => [day, values]));
    const totals = zeroes();
    const until = Date.parse(bindings.to) + beijingOffset;
    for (
      let ms = Math.floor((Date.parse(bindings.from) + beijingOffset) / dayMs) * dayMs;
      ms < until;
      ms += dayMs
    ) {
      const key = stamp(ms).slice(0, 10);
      const month = key.slice(0, 7);
      const values = map.get(key) || zeroes();
      daily.push(rates({ key, ...values }));
      if (!monthly.has(month)) monthly.set(month, { key: month, ...zeroes() });
      for (const metric of metrics) {
        monthly.get(month)[metric] += values[metric];
        totals[metric] += values[metric];
      }
    }
    return {
      from: bindings.from,
      to: bindings.to,
      totals: rates(totals),
      daily,
      monthly: [...monthly.values()].map(rates),
    };
  }

  list(options = {}) {
    const bindings = this.bindings(options);
    const statistics = this.summary(options, bindings);
    const total = statistics.totals.sent;
    const page = Math.max(
      1,
      Math.min(Math.ceil(total / pageSize), Math.trunc(Number(options.page)) || 1),
    );
    const items = this.query(
      'SELECT * FROM filtered ORDER BY sent_at DESC,kind,source_id LIMIT $limit OFFSET $offset',
      { ...bindings, limit: pageSize, offset: (page - 1) * pageSize },
      true,
    ).map(visible);
    return {
      ...statistics,
      items,
      page,
      pageSize,
      total,
      status: this.status(),
      mailboxes: this.service.mailboxes.list().map(({ id, email }) => ({ id, email })),
    };
  }

  detail(options) {
    const bindings = this.bindings({ from: '1900-01-01', to: '2200-01-01', ...options }, true);
    const rows = this.query('SELECT * FROM filtered LIMIT 2', bindings, true);
    if (rows.length !== 1) throw fail(404, '该邮箱没有这封发信记录');
    const row = rows[0];
    const events = this.db
      .prepare(
        `SELECT kind,at,target,NULL messageId,NULL threadId
      FROM mail_return_events WHERE token=$token
      UNION ALL SELECT CASE WHEN classification='hard_bounce' THEN 'bounce' ELSE 'reply' END,
      stamp,NULL,id,thread_id FROM mailbox_reply_headers h WHERE
      h.account_key=$account AND h.direction='inbound' AND h.source='imap' AND h.parent_id=$msg
      AND h.stamp>=$sent AND ((classification='normal' AND sender=lower($to)) OR classification='hard_bounce')
      ORDER BY at DESC LIMIT 200`,
      )
      .all({
        token: row.token,
        account: row.account_key,
        msg: row.message_id,
        sent: row.sent_at,
        to: row.recipient,
      });
    if (row.bounce_at && !events.some((event) => event.kind === 'bounce')) {
      const notice =
        row.bounce_notice &&
        this.db
          .prepare(
            `
        SELECT id messageId,thread_id threadId FROM mailbox_reply_headers
        WHERE account_key=? AND external_id=? AND direction='inbound' AND source='imap'
      `,
          )
          .get(row.account_key, row.bounce_notice);
      events.push({ kind: 'bounce', at: row.bounce_at, target: null, ...notice });
    }
    const thread = this.db
      .prepare('SELECT thread_id FROM mailbox_thread_links WHERE account_key=? AND external_id=?')
      .get(row.account_key, row.message_id)?.thread_id;
    const raw =
      row.kind === 'verification'
        ? { bodyText: this.verification.read(row.source_id)?.text }
        : row.kind === 'first'
          ? this.service.deliveryRecord(row.source_id)
          : row.kind === 'followup'
            ? this.service.followUps.get(row.source_id)
            : this.db
                .prepare("SELECT data FROM mail_reply_operations WHERE json_extract(data,'$.id')=?")
                .get(row.source_id);
    const original =
      row.kind === 'manual' || row.kind === 'automatic'
        ? JSON.parse(raw?.data || '{}').payload
        : raw;
    return {
      ...visible(row),
      threadId: thread,
      bodyText: original?.bodyText || original?.text || '',
      bodyHtml: this.originalHtml(original?.bodyHtml || original?.html || ''),
      events: [{ kind: 'sent', at: row.sent_at }, ...events].sort((a, b) =>
        a.at.localeCompare(b.at),
      ),
    };
  }
}

export const isMailReturnCallback = (path) => Object.values(paths).includes(path);
export const mailReturnFlowSummary = (service, options) => service.mailReturnFlow.summary(options);

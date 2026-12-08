import { overviewRange } from '../src/domain/overview-rules.mjs';
import { legacyFollowUpStep } from './outreach-sequence-policy.mjs';

const replyReason = '收到客户来信，结束本轮追信';
const replied = "status='cancelled' AND reason=$received";
const visibleByDefault = "status!='cancelled'";
const sent = 'sentAt IS NOT NULL';
const attention =
  "(status IN ('unknown','failed','bounced') OR (status='cancelled' AND (reason LIKE '%退信%' OR reason LIKE '%拒收%')) OR (status='pending' AND (reason LIKE '%待核实%' OR reason LIKE '%核对后%')))";
const queues = {
  scheduled: "status IN ('pending','sending')",
  completed: sent,
  bounced: "status='bounced'",
  skipped: "status='skipped'",
  upcoming: "status='pending' AND dueAt >= $now AND dueAt < $until",
  review: attention,
  responded: replied,
};
const taskSource = `SELECT f.id, f.state AS status, f.data->>'customerId' AS customerId,
  coalesce(nullif(f.data->>'companyName',''), d.data->>'companyName', f.data->>'to') AS customerName,
  f.data->>'to' AS recipient, f.data->>'from' AS account, f.data->>'mailboxId' AS mailboxId,
  f.data->>'dueAt' AS dueAt, CASE WHEN f.state IN ('accepted','bounced') THEN nullif(f.data->>'sentAt','') END AS sentAt,
  'followup' AS mailType,
  f.data->>'step' AS step, f.data->>'day' AS day, f.data->>'reason' AS reason,
  c.id AS campaignId, c.data->>'name' AS campaignName,NULL AS firstSentAt,
  f.data->>'recoveryBatch' IS NOT NULL AS recovery
  FROM outreach_followups f
  CROSS JOIN outreach_deliveries d ON d.id=json_extract(f.data,'$.firstId') AND d.state='accepted'
  JOIN outreach_campaigns c ON c.id=d.campaign_id AND c.id=json_extract(f.data,'$.campaignId')
  WHERE c.data->>'mode'='production' AND c.data->>'scope'=$scope
    AND f.data->>'customerId'=d.data->>'customerId'
    AND coalesce(f.data->>'originalMailboxId', f.data->>'mailboxId')=d.data->>'mailboxId'`;
// First emails are a read-only projection of delivery records. One delivery can be both sent and
// later rejected, so the bounce belongs on the existing row rather than creating a second entry.
const firstSource = `SELECT CASE
    WHEN b.delivery_id IS NOT NULL THEN 'bounce-'||d.id
    WHEN d.state='skipped' THEN 'skip-'||d.id ELSE 'candidate-'||d.id END AS id,
  CASE WHEN b.delivery_id IS NOT NULL THEN 'bounced' ELSE d.state END AS status,
  d.data->>'customerId' AS customerId,
  coalesce(nullif(d.data->>'companyName',''), d.data->>'to', d.data->>'customerId') AS customerName,
  d.data->>'to' AS recipient, d.data->>'from' AS account, d.data->>'mailboxId' AS mailboxId,
  coalesce(b.received_at, d.data->>'skippedAt', d.data->>'attemptedAt') AS dueAt,
  CASE WHEN d.state='accepted' THEN nullif(d.data->>'sentAt','') END AS sentAt,
  'first' AS mailType, NULL AS step, NULL AS day,
  CASE WHEN b.delivery_id IS NOT NULL THEN '原邮件已确认退信' ELSE d.data->>'reason' END AS reason,
  c.id AS campaignId, c.data->>'name' AS campaignName, d.data->>'sentAt' AS firstSentAt,
  0 AS recovery
  FROM outreach_campaigns c JOIN outreach_deliveries d ON d.campaign_id=c.id
  LEFT JOIN outreach_delivery_bounces b ON b.delivery_id=d.id
  WHERE c.data->>'mode'='production' AND c.data->>'scope'=$scope AND d.data->>'mode'='production'
    AND d.data->>'customerId'>'' AND (
      (d.state='accepted' AND d.data->>'sentAt'>'' AND d.data->>'to'>'' AND d.data->>'mailboxId'>'')
      OR d.state IN ('skipped','unknown','failed') OR b.delivery_id IS NOT NULL
    )`;
const fail = () => Object.assign(new Error('追信任务不存在'), { status: 404 });

export function listFollowupTasks(service, params, includeItems = true) {
  const now = service.now(),
    stamp = (ms) => new Date(ms).toISOString();
  const at = Date.parse(params.get('asOf') || '');
  const range = overviewRange('7d', Number.isFinite(at) ? at : now);
  const bindings = {
    scope: service.getScope(),
    now: stamp(now),
    until: stamp(now + 7 * 86400000),
    received: replyReason,
    customer: (params.get('customerId') || '').slice(0, 100),
    campaign: (params.get('campaignId') || '').slice(0, 100),
    mailbox: params.get('mailboxId') === 'all' ? '' : (params.get('mailboxId') || '').slice(0, 160),
    q: (params.get('q') || '').trim().toLowerCase().slice(0, 160),
    id: (params.get('task') || '').replace(/^task_/, '').slice(0, 200),
    mailType: params.get('mailType'),
    end: range.todayEnd,
    start: range.asOf,
  };
  const base = `WITH tasks AS (${taskSource}
    UNION ALL ${firstSource}), scoped AS (
    SELECT * FROM tasks WHERE ($customer='' OR customerId=$customer)
      AND ($campaign='' OR campaignId=$campaign) AND ($mailbox='' OR mailboxId=$mailbox))`;
  // Use the dashboard's Beijing-day links and the four queue predicates on the same read model.
  const status = {
    candidate: queues.completed,
    scheduled: "status IN ('pending','sending')",
    attention: "status IN ('unknown','failed')",
    bounced: "status='bounced'",
    pending: "status NOT IN ('accepted','skipped','cancelled')",
    completed: sent,
    skipped: "status='skipped'",
    cancelled: "status='cancelled'",
  };
  const periods = {
    today: 'dueAt >= $start AND dueAt < $end',
    overdue: 'dueAt < $start',
    due: 'dueAt < $end',
  };
  const queue = Object.hasOwn(queues, params.get('queue')) ? params.get('queue') : 'all';
  const filters = [
    "($id='' OR id=$id OR (id='bounce-'||substr($id,11) AND $id LIKE 'candidate-%'))",
    "($q='' OR instr(lower(concat_ws(' ',customerName,recipient,campaignName,CASE mailType WHEN 'first' THEN '首封开发信' ELSE '第 '||step||' 次追信' END)), $q)>0)",
    queues[queue],
    queue === 'all' && !bindings.id && params.get('state') !== 'cancelled' && visibleByDefault,
    (queue === 'completed' || ['candidate', 'completed'].includes(params.get('state'))) &&
      ['first', 'followup'].includes(bindings.mailType) &&
      'mailType=$mailType',
    Object.hasOwn(status, params.get('state')) && status[params.get('state')],
    Object.hasOwn(periods, params.get('bucket')) &&
      `status='pending' AND ${periods[params.get('bucket')]}`,
  ]
    .filter(Boolean)
    .join(' AND ');
  if (!includeItems) {
    const count = service.db.prepare(
      `${base} SELECT count(*) AS total FROM scoped WHERE ${filters}`,
    );
    count.setAllowUnknownNamedParameters(true);
    return count.get(bindings);
  }
  const count = service.db.prepare(`${base} SELECT count(*) FILTER (WHERE ${filters}) AS total,
    count(*) FILTER (WHERE ${visibleByDefault}) AS allCount,
    ${Object.entries(queues)
      .map(([key, condition]) => `count(*) FILTER (WHERE ${condition}) AS ${key}`)
      .join(',')}
    FROM scoped`);
  count.setAllowUnknownNamedParameters(true);
  const { total, allCount, ...counts } = count.get(bindings);
  const pageSize = 25,
    page = Math.max(
      1,
      Math.min(Math.ceil(total / pageSize), Math.trunc(Number(params.get('page'))) || 1),
    );
  const rows = service.db
    .prepare(`${base} SELECT *, (${replied}) AS replied FROM scoped WHERE ${filters}
    ORDER BY coalesce(${queue === 'completed' ? 'sentAt,' : ''}dueAt,sentAt,firstSentAt) ${queue === 'upcoming' ? 'ASC' : 'DESC'},id LIMIT $limit OFFSET $offset`);
  rows.setAllowUnknownNamedParameters(true);
  return {
    total,
    page,
    pageSize,
    counts: { all: allCount, ...counts },
    items: rows
      .all({ ...bindings, limit: pageSize, offset: (page - 1) * pageSize })
      .map(({ recovery, ...r }) => ({
        ...r,
        ...(recovery && { recovery: true }),
        day: r.day ?? legacyFollowUpStep(r.step)?.day,
        replied: !!r.replied,
      })),
  };
}

export function readFollowupTask(service, id) {
  const { db } = service;
  const deliveryPrefix = /^(?:candidate|bounce|skip)-/.exec(id);
  const sourceId = deliveryPrefix ? id.slice(deliveryPrefix[0].length) : id;
  const source = deliveryPrefix ? firstSource + ' AND d.id=$id' : taskSource + ' AND f.id=$id';
  const row = db.prepare(source).get({ scope: service.getScope(), id: sourceId });
  if (!row || (row.id !== id && !(id.startsWith('candidate-') && row.status === 'bounced')))
    throw fail();
  if (id.startsWith('skip-')) return { messages: [], recordedAt: row.dueAt };
  const task = deliveryPrefix ? null : service.followUps.get(id);
  const first = service.deliveryRecord(deliveryPrefix ? sourceId : task.firstId);
  if (!first) throw fail();
  const thread = db
    .prepare(
      `SELECT l.thread_id AS id FROM mailbox_thread_links l
    JOIN mailbox_threads t ON t.id=l.thread_id WHERE l.account_key=mail_account_key(?,?)
    AND l.external_id=? AND t.account_key=l.account_key
    AND coalesce(t.data->>'customerId','') IN ('',?)`,
    )
    .get(first.mailboxId, first.from, first.messageId, row.customerId)?.id;
  const messages = [];
  const mail = (item, kind, at) => ({
    id: item.id,
    kind,
    at,
    subject: item.subject || '',
    from: item.from || '',
    to: item.to || '',
    source: item.source || 'outreach',
    bodyFormatVersion: item.bodyFormatVersion,
    bodyText: item.bodyText || '',
    bodyHtml: item.bodyHtml || '',
    inlineImages: item.inlineImages,
    bodyUnavailable: item.bodyUnavailable,
  });
  messages.push(mail(first, 'first', first.sentAt || first.attemptedAt));
  if (deliveryPrefix)
    return {
      thread,
      messages,
      recordedAt: row.status === 'bounced' ? row.dueAt : undefined,
      attemptedAt: first.attemptedAt,
      sentAt: first.sentAt,
    };
  if (task.subject || task.bodyText || task.bodyHtml)
    messages.push(
      mail(task, task.status === 'accepted' ? 'sent' : 'prepared', task.sentAt || task.attemptedAt),
    );
  if (thread && task.status === 'cancelled' && task.reason === replyReason) {
    const evidence = db
      .prepare(
        `SELECT m.data FROM mailbox_reply_headers h JOIN mailbox_thread_messages m ON m.id=h.id
      WHERE h.thread_id=? AND h.direction='inbound' AND h.source='imap' AND h.classification='normal'
      AND h.sender=lower(?) AND h.stamp>=? AND h.stamp<=?
      ORDER BY h.stamp DESC,h.id LIMIT 1`,
      )
      .get(thread, first.to, first.sentAt, task.updatedAt);
    if (evidence) {
      const reply = JSON.parse(evidence.data);
      messages.push(mail(reply, 'reply', reply.receivedAt || reply.occurredAt));
    }
  }
  const step = legacyFollowUpStep(task.step);
  return {
    thread,
    ...(task.originalMailboxId && { originalMailboxId: task.originalMailboxId }),
    messages,
    recordedAt: task.updatedAt,
    attemptedAt: task.attemptedAt,
    sentAt: task.sentAt,
    day: task.day ?? step?.day,
    instruction: task.instruction ?? step?.instruction,
    policyRevision: task.policyRevision ?? (step ? 1 : undefined),
    policyName: task.policyName,
  };
}

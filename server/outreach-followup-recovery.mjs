import { createHash } from 'node:crypto';
import { siteAllowsProduct } from '../src/domain/mail-site.mjs';
import { followWritingRequirement } from './mail-writing-options.mjs';
import { eligibleOutreachFacts } from './outreach-content.mjs';
import { mailboxSequencePolicy } from './outreach-sequence-policy.mjs';

export const followupRecoveryGap = 7 * 86400000;

const fail = (status, message) => Object.assign(new Error(message), { status });
const viableStates = ['pending', 'skipped', 'cancelled'];
const historicalStop = /^(按授权批量取消已有自动跟进|原发件邮箱不存在，已停止本轮追信)/u;
const isKnownUnsent = (task) =>
  viableStates.includes(task.status) &&
  !task.stopReason &&
  !task.attemptedAt &&
  !task.messageId &&
  !task.sentAt &&
  (task.status === 'pending' ||
    (task.status === 'skipped' && task.reason === '超过原计划24小时补发期限') ||
    (task.status === 'cancelled' && historicalStop.test(task.reason || '')));

const accepted = (item) =>
  item.status === 'accepted' &&
  /^<[^<>\s@]+@[^<>\s@]+>$/u.test(item.messageId || '') &&
  Number.isFinite(Date.parse(item.sentAt));
const email = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/u;

export function followupCampaignRuns(campaign, item) {
  return (
    ['active', 'completed'].includes(campaign.status) ||
    (item.recoveryFromPausedCampaign === true &&
      campaign.status === 'paused' &&
      !campaign.acquisitionSource &&
      campaign.approvedRevision != null &&
      campaign.approvedRevision === campaign.revision)
  );
}

export function recoveryMailboxes(service, first, campaign) {
  const boxes = service.mailboxes.list();
  // The original account must remain readable so a fallback cannot bypass reply screening.
  const original = boxes.find(
    (box) => box.id === first.mailboxId && box.email.toLowerCase() === first.from?.toLowerCase(),
  );
  if (!original?.configured || typeof service.mailboxes.readMailbox !== 'function') return {};
  const product = service.products().find((p) => p.id === first.candidate?.productId);
  if (!product || !eligibleOutreachFacts(product, campaign, new Date(service.now())).length)
    return { original };
  const usable = (box) =>
    box.configured &&
    !box.paused &&
    box.smtpStatus === 'connected' &&
    box.productIds?.includes(product.id) &&
    siteAllowsProduct(product, box);
  const sameIdentity =
    !first.senderWebsite ||
    (first.senderWebsite === original.website && first.senderBrand === original.brandName);
  if (sameIdentity && usable(original)) return { original, sender: original };

  const fixedEmail = service.customerMailState(first.customerId).context?.fixedEmail;
  for (const box of boxes) {
    if (
      box.id === original.id ||
      !usable(box) ||
      (fixedEmail && fixedEmail.toLowerCase() !== box.email.toLowerCase())
    )
      continue;
    const policy = mailboxSequencePolicy(service, box.id);
    if (policy.ready && policy.steps[0]?.template && policy.steps[1]?.template)
      return { original, sender: box, policy };
  }
  return { original };
}

export function recoveryTaskForSender(task, { sender, policy }) {
  const originalWriting = task.recoveryOriginalWriting || {
    languageMode: task.languageMode,
    template: task.template,
    instruction: task.instruction,
    policyRevision: task.policyRevision,
    policyName: task.policyName,
  };
  if (task.recoveryOriginalWriting && task.mailboxId === sender.id && task.from === sender.email)
    return task;
  const step = policy?.steps[task.step - 1];
  return {
    ...task,
    mailboxId: sender.id,
    from: sender.email,
    recoveryOriginalWriting: originalWriting,
    ...(step
      ? {
          languageMode: policy.languageMode,
          template: step.template,
          instruction: followWritingRequirement(step.instruction, step.writing),
          policyRevision: policy.revision,
          policyName: policy.name,
        }
      : originalWriting),
  };
}

function historicalItems(service, cutoff) {
  return service.db
    .prepare(
      `SELECT f.data AS task, d.data AS first, c.data AS campaign
       FROM outreach_followups f
       JOIN outreach_deliveries d ON d.id=f.data->>'firstId'
       JOIN outreach_campaigns c ON c.id=d.campaign_id AND c.id=f.data->>'campaignId'
       WHERE d.state='accepted' AND d.data->>'mode'='production'
         AND c.data->>'mode'='production' AND c.data->>'scope'=?
         AND d.data->>'sentAt'<=?
         AND f.data->>'customerId'=d.data->>'customerId'
         AND coalesce(f.data->>'originalMailboxId', f.data->>'mailboxId')=d.data->>'mailboxId'
       ORDER BY d.data->>'sentAt' DESC, d.id, f.data->>'step'`,
    )
    .iterate(service.getScope(), cutoff);
}

function assess(service, cutoff) {
  const groups = new Map();
  for (const { task, first, campaign } of historicalItems(service, cutoff)) {
    const item = JSON.parse(task);
    if (!groups.has(item.firstId))
      groups.set(item.firstId, {
        first: JSON.parse(first),
        campaign: JSON.parse(campaign),
        tasks: [],
      });
    groups.get(item.firstId).tasks.push(item);
  }
  const candidates = [];
  const excluded = {};
  const seenCustomers = new Set();
  const seenRecipients = new Set();
  function exclude(reason) {
    excluded[reason] = (excluded[reason] || 0) + 1;
  }
  for (const { first, campaign, tasks } of groups.values()) {
    const customer = first.customerId;
    const recipient = first.to?.toLowerCase();
    if (
      !email.test(recipient || '') ||
      !customer ||
      seenCustomers.has(customer) ||
      seenRecipients.has(recipient)
    ) {
      exclude('sameCustomerOrRecipient');
      continue;
    }
    seenCustomers.add(customer);
    seenRecipients.add(recipient);
    const [initial, later] = tasks;
    if (
      !accepted(first) ||
      tasks.length !== 2 ||
      initial.step !== 1 ||
      later.step !== 2 ||
      !(Date.parse(initial.dueAt) <= Date.parse(cutoff)) ||
      tasks.some((task) => task.recoveryBatch || task.to?.toLowerCase() !== recipient) ||
      (!accepted(initial) && !isKnownUnsent(initial)) ||
      !isKnownUnsent(later)
    ) {
      exclude('evidenceOrPreviousOutcome');
      continue;
    }
    const recoveryFromPausedCampaign = campaign.status === 'paused' && !campaign.acquisitionSource;
    if (
      !campaign.followUpEnabled ||
      campaign.followUpPaused ||
      campaign.deleteRequestedAt ||
      !followupCampaignRuns(campaign, { recoveryFromPausedCampaign }) ||
      !service.acquisitionAllowed(campaign, true)
    ) {
      exclude('outreachDisabled');
      continue;
    }
    const mailboxes = recoveryMailboxes(service, first, campaign);
    if (!mailboxes.sender) {
      exclude(mailboxes.original ? 'noEligibleSender' : 'originalMailboxCannotBeChecked');
      continue;
    }
    const next = (accepted(initial) ? [later] : [initial, later]).map((task) =>
      recoveryTaskForSender(
        {
          ...task,
          status: 'pending',
          originalMailboxId: first.mailboxId,
          recoveryFromPausedCampaign,
        },
        mailboxes,
      ),
    );
    try {
      const candidate = next[0];
      const detail = service.followUps.detail(candidate, { importMail: false });
      if (service.followUps.guard(candidate, detail)) {
        exclude('replyOrContactRestriction');
        continue;
      }
    } catch (error) {
      if (error?.code !== 'ERR_ASSERTION' && error?.status !== 404) throw error;
      exclude('originalThreadCannotBeChecked');
      continue;
    }
    candidates.push({ initial, later, next });
  }
  return { candidates, excluded, inspected: groups.size };
}

export function recoverHistoricalFollowups(service, input) {
  const cutoff = input?.cutoff;
  const batch = input?.batch;
  if (
    typeof cutoff !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(cutoff) ||
    !Number.isFinite(Date.parse(cutoff)) ||
    Date.parse(cutoff) > service.now() ||
    typeof batch !== 'string' ||
    !/^[\w-]{8,80}$/u.test(batch)
  )
    throw fail(400, '请提供固定的历史截止时间与批次编号');
  service.conversations.importDeliveries();
  return service.transaction(() => {
    const existing = recoveryReport(service, batch);
    if (existing.items > 0) {
      if (existing.cutoff !== cutoff) throw fail(409, '该批次已经使用其他截止时间');
      return existing;
    }
    const { candidates, excluded, inspected } = assess(service, cutoff);
    const approval = createHash('sha256')
      .update(JSON.stringify([service.getScope(), batch, cutoff, candidates]))
      .digest('hex');
    const summary = {
      batch,
      cutoff,
      approval,
      inspected,
      excluded,
      initial: candidates.filter((item) => item.next.length === 2).length,
      later: candidates.length,
    };
    if (input.approval == null) return summary;
    if (input.approval !== approval) throw fail(409, '候选条件已变化，请重新预览批次');
    const stamp = new Date(service.now()).toISOString();
    for (const { initial, later, next } of candidates) {
      if (next.length === 2) {
        service.followUps.put(
          {
            ...next[0],
            recoveryBatch: batch,
            recoveryCutoff: cutoff,
            dueAt: stamp,
            retryAt: null,
            reason: '',
          },
          [initial.status],
        );
        service.followUps.put(
          {
            ...next[1],
            recoveryBatch: batch,
            recoveryCutoff: cutoff,
            status: 'cancelled',
            reason: '等待第一封补发成功后重新排期',
            retryAt: null,
          },
          [later.status],
        );
      } else {
        service.followUps.put(
          {
            ...next[0],
            recoveryBatch: batch,
            recoveryCutoff: cutoff,
            dueAt: new Date(
              Math.max(service.now(), Date.parse(initial.sentAt) + followupRecoveryGap),
            ).toISOString(),
            retryAt: null,
            reason: '',
          },
          [later.status],
        );
      }
    }
    return { ...summary, ...recoveryReport(service, batch) };
  });
}

export function recoveryReport(service, batch) {
  const rows = service.db
    .prepare(
      `SELECT f.data->>'step' AS step, f.data->>'recoveryCutoff' AS cutoff, f.state AS status,
         CASE WHEN f.state='cancelled' AND f.data->>'reason'='等待第一封补发成功后重新排期'
         THEN CASE WHEN EXISTS (
           SELECT 1 FROM outreach_followups prev WHERE json_extract(prev.data,'$.firstId')=f.data->>'firstId'
             AND json_extract(prev.data,'$.step')=1 AND prev.state IN ('pending','sending')
         ) THEN 'waiting' ELSE 'blockedByFirst' END
         ELSE f.state END AS outcome, count(*) AS count
       FROM outreach_followups f JOIN outreach_campaigns c ON c.id=f.data->>'campaignId'
       WHERE f.data->>'recoveryBatch'=? AND c.data->>'scope'=?
       GROUP BY 1,2,3,4 ORDER BY 1,3,4`,
    )
    .all(batch, service.getScope());
  return {
    batch,
    cutoff: rows[0]?.cutoff,
    items: rows.reduce((sum, row) => sum + row.count, 0),
    outcomes: rows.map(({ cutoff: _cutoff, ...row }) => row),
  };
}

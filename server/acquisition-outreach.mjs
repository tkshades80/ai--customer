const firstTouchDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hour12: false,
});

// Only read-back-confirmed records belong to automatic first outreach.
export function acquisitionOutreachSources(jobs, plans) {
  const schedules = new Map(plans.list().map((plan) => [plan.id, plan]));
  return jobs.outreachJobs().map((job) => {
    const plan = job.scheduleId ? schedules.get(job.scheduleId) : null;
    const cancelled =
      job.autoFirstTouchCancelled || (job.scheduleId && (!plan || plan.status === 'closed'));
    const paused =
      job.autoFirstTouchPaused ||
      (job.manualPaused && job.sourcePause?.outreachPlanId) ||
      (plan &&
        (!plan.input.auto_first_touch ||
          (plan.status === 'paused' && plan.sourcePause?.outreachPlanId)));
    const superseded = plan?.lastJobId && plan.lastJobId !== job.id;
    const created = new Date(job.createdAt);
    const status = cancelled
      ? 'cancelled'
      : superseded
        ? 'completed'
        : paused
          ? 'paused'
          : 'active';
    return {
      jobId: job.id,
      generation: job.outreachGeneration || 0,
      followUpEnabled: Boolean((plan?.input || job.input).auto_follow_up),
      scheduleId: job.scheduleId ?? undefined,
      scope: job.scope,
      name: `${plan?.name || '立即获客'} · ${Number.isNaN(created.getTime()) ? created.toString() : firstTouchDate.format(created)} · 自动首发`,
      status,
      acquisitionPaused: !!(job.manualPaused || plan?.status === 'paused'),
      followUpsAllowed: !cancelled && !paused,
      roundId: job.id,
      customerIds: [...new Set(job.customerIds)],
    };
  });
}

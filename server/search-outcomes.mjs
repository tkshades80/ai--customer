const known = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
const add = (total, value) => (total === null || known(value) === null ? null : total + value);

function failedRequests(requests) {
  return Array.isArray(requests)
    ? requests.filter(({ status }) => status === 'failed').length
    : null;
}

const responsePending = (requests) =>
  requests?.some(({ status }) => status === 'pending' || status === 'unknown') || false;

export function recordsBusinessMismatch(research) {
  return ['product_match', 'customer_type_match', 'profile_match'].some(
    (field) => research?.[field] === 'not_matched',
  );
}

// Join persisted discoveries to candidate outcomes by search ID, never by the displayed query.
export function searchOutcomes(job) {
  const bySearch = new Map();
  for (const metric of job.searchStats || []) {
    if (!metric.id) continue;
    const complete = metric.status === 'completed' && !responsePending(metric.paid_requests);
    bySearch.set(metric.id, {
      metric,
      researched: 0,
      categorized: 0,
      collectionRecorded: 0,
      collectionSucceeded: 0,
      collectionFailed: 0,
      collectionTimeout: 0,
      collectionForbidden: 0,
      businessMismatch: 0,
      missingEvidence: 0,
      providerFailed: failedRequests(metric.paid_requests),
      usage: {
        searchCredits: known(metric.usage?.credits),
        extractCalls: 0,
        extractCredits: 0,
        modelCalls: 0,
        modelInputTokens: 0,
        modelOutputTokens: 0,
      },
      complete,
    });
  }
  for (const row of job.rows || []) {
    const summary = bySearch.get(row.search_id);
    if (!summary) continue;
    const { usage } = summary;
    if (responsePending(row.paid_requests)) summary.complete = false;
    const attempts = row.collection_attempts?.filter(
      ({ status }) => typeof status === 'string' && !['deferred', 'unknown'].includes(status),
    );
    if (attempts?.length) {
      summary.collectionRecorded++;
      if (attempts.some(({ status }) => status === 'ok')) summary.collectionSucceeded++;
      else {
        summary.collectionFailed++;
        if (attempts.some(({ status }) => status === 'timeout')) summary.collectionTimeout++;
        if (attempts.some(({ http_status }) => http_status === 403)) summary.collectionForbidden++;
      }
    }
    if (row.business_mismatch === true) summary.businessMismatch++;
    if (row.result === 'review' && row.review_kind === 'missing_evidence')
      summary.missingEvidence++;
    if (row.operation_id) {
      summary.researched++;
      if (
        row.result === 'inserted' ||
        row.result === 'duplicate' ||
        row.result === 'failed' ||
        row.result === 'collection_failed' ||
        (row.result === 'review' && row.review_kind) ||
        (row.result === 'rejected' && typeof row.business_mismatch === 'boolean')
      )
        summary.categorized++;
      const extracts = row.web_usage;
      const models = row.research_usage;
      usage.extractCalls = add(usage.extractCalls, extracts?.web_extract_calls);
      usage.extractCredits = add(
        usage.extractCredits,
        extracts?.web_extract_calls === 0 ? 0 : extracts?.web_extract_credits,
      );
      usage.modelCalls = add(usage.modelCalls, models?.model_calls);
      usage.modelInputTokens = add(
        usage.modelInputTokens,
        models?.model_calls === 0
          ? 0
          : models?.model_calls === models?.model_calls_with_input_tokens
            ? models?.input_tokens
            : null,
      );
      usage.modelOutputTokens = add(
        usage.modelOutputTokens,
        models?.model_calls === 0
          ? 0
          : models?.model_calls === models?.model_calls_with_output_tokens
            ? models?.output_tokens
            : null,
      );
    }
    const failed = failedRequests(row.paid_requests);
    if (failed > 0) summary.providerFailed = (summary.providerFailed || 0) + failed;
  }

  return new Map(
    [...bySearch].map(([id, summary]) => {
      const { metric, complete, usage } = summary;
      const researched = known(metric.researched);
      const queued = known(metric.queued);
      const attributed = researched !== null && researched === summary.researched;
      const settled =
        complete && attributed && researched === queued && researched === summary.categorized;
      const researchCount = (count) => (count || settled ? count : null);
      const collectionCount = (count) =>
        count || (settled && summary.collectionRecorded === researched) ? count : null;
      if (!complete || !attributed || researched !== queued) {
        for (const field of Object.keys(usage)) {
          if (field !== 'searchCredits') usage[field] = null;
        }
      }
      return [
        id,
        {
          settled,
          sourcesFiltered: complete ? known(metric.filtered) : null,
          duplicates: complete ? known(metric.duplicates) : null,
          confirmedInserted: known(metric.inserted),
          businessMismatch: researchCount(summary.businessMismatch),
          missingEvidence: researchCount(summary.missingEvidence),
          collectionSucceeded: collectionCount(summary.collectionSucceeded),
          collectionFailed: collectionCount(summary.collectionFailed),
          collectionTimeout: collectionCount(summary.collectionTimeout),
          collectionForbidden: collectionCount(summary.collectionForbidden),
          providerFailed: summary.providerFailed,
          usage,
        },
      ];
    }),
  );
}

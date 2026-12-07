import { isCountryScope } from '../src/domain/country-catalog.ts';
import { isAllProductScope } from '../src/domain/acquisition-products.mjs';

export const queryHistoryWindow = 50 * 24 * 60 * 60 * 1000;
const ordered = (values) => [...new Set(values)].sort();
const normalize = (value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function conditions(input) {
  if (!input || typeof input.country !== 'string') return null;
  const broad = isAllProductScope(input);
  const products = broad
    ? []
    : input.products?.length
      ? input.products.map(
          ({ value, direction, aliases }) =>
            value &&
            JSON.stringify([
              normalize(value),
              direction || '',
              ordered((aliases || []).map(normalize)),
            ]),
        )
      : input.product?.split(',').map((value) => JSON.stringify([normalize(value), '', []]));
  if (!broad && !products?.some(Boolean)) return null;
  const customers = input.customer_types || (input.customer_type ? [input.customer_type] : []);
  return JSON.stringify([
    broad,
    ordered(products.filter(Boolean)),
    ordered(customers),
    input.customer_profile || 'all',
    input.environment_preference || 'all',
  ]);
}

function recordedOutcome(metric, countPolicy) {
  return (
    countPolicy === 'broad-business-v1' &&
    metric.id &&
    metric.status === 'completed' &&
    !metric.pendingQuery &&
    !metric.paid_requests?.some(({ status }) => ['unknown', 'pending'].includes(status)) &&
    count(metric.inserted) &&
    count(metric.queued) &&
    metric.queued === metric.researched &&
    metric.inserted <= metric.researched
  );
}

const duplicateOnly = (metric) =>
  !metric.inserted &&
  count(metric.discovered) &&
  count(metric.duplicates) &&
  metric.duplicates > 0 &&
  metric.duplicates >= metric.discovered - (metric.filtered || 0);

export function recentSearchHistory(jobs, input, now) {
  const expected = conditions(input);
  if (!expected) return { historicalQueries: [], history: [] };
  const cutoff = now - queryHistoryWindow;
  const byQuery = new Map();
  const references = new Map();
  for (const row of jobs) {
    if (conditions(JSON.parse(row.input || 'null')) !== expected) continue;
    const metrics = JSON.parse(row.metrics || 'null');
    if (!Array.isArray(metrics)) continue;
    for (const metric of metrics.reverse()) {
      if (metric.directory_id || (metric.source_kind && metric.source_kind !== 'web')) continue;
      const query = typeof metric.query === 'string' ? metric.query.trim() : '';
      if (!query || query.length > 128 || /[\r\n]/u.test(query)) continue;
      if (metric.country && !isCountryScope({ country: metric.country })) continue;
      const when = Date.parse(metric.lastProcessedAt || metric.completedAt);
      const language = typeof metric.language === 'string' ? metric.language : '';
      const fingerprint = normalize(query);
      if (references.size < 12 && !references.has(fingerprint)) {
        references.set(fingerprint, {
          query,
          ...(metric.country ? { country: metric.country } : {}),
          ...(language ? { language } : {}),
        });
      }
      if (
        metric.country !== input.country ||
        !language ||
        !(when >= cutoff && when <= now) ||
        !recordedOutcome(metric, row.countPolicy)
      )
        continue;
      const key = JSON.stringify([language, fingerprint]);
      const record = byQuery.get(key) || { metrics: [], inserted: 0 };
      record.metrics.push({ metric, when });
      record.inserted += metric.inserted;
      byQuery.set(key, record);
    }
  }
  const historicalQueries = [];
  for (const { metrics, inserted } of byQuery.values()) {
    if (!inserted) continue;
    const recent = metrics.sort((a, b) => b.when - a.when);
    if (recent.length >= 2 && recent.slice(0, 2).every(({ metric }) => duplicateOnly(metric)))
      continue;
    const { metric, when } = recent.find(({ metric }) => metric.inserted > 0);
    historicalQueries.push({
      country: input.country,
      language: metric.language,
      ...(metric.product ? { product: metric.product } : {}),
      query: metric.query.trim(),
      inserted,
      when,
    });
  }
  historicalQueries.sort((a, b) => b.inserted - a.inserted || b.when - a.when);
  return {
    historicalQueries: historicalQueries.map(({ inserted, when, ...query }) => query),
    history: [...references.values()],
  };
}

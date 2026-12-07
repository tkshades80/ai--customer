import { productTerms } from '../src/domain/acquisition-products.mjs';
import { searchOutcomes } from './search-outcomes.mjs';

export const rewriteSampleSize = 16;
export const rewriteQueryLimit = 5;
const comparableMeters = [
  'searchCredits',
  'extractCredits',
  'modelCalls',
  'modelInputTokens',
  'modelOutputTokens',
];

export function websiteSearchesForMarket(job, country) {
  return job.searchStats.filter(
    (metric) =>
      metric.country === country &&
      !metric.directory_id &&
      (!metric.source_kind || metric.source_kind === 'web'),
  );
}

export function canDispatchTrial(searches, firstRewrite) {
  if (!firstRewrite) return false;
  const subsequent = searches.slice(firstRewrite.afterSearch);
  const trialCount = subsequent.filter(({ iteration }) => iteration).length;
  return trialCount + 1 <= Math.floor((subsequent.length + 1) / 3);
}

function metricProduct(metric, products) {
  if (metric.product) return metric.product;
  if (products.length === 1) return products[0];
  const query = metric.query.toLowerCase();
  return products.find((product) => query.includes('"' + product.toLowerCase() + '"'));
}

function average(values) {
  return values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function comparableCost(baseline, trial) {
  const comparable = comparableMeters
    .map((meter) => [
      average(baseline.map(({ outcome }) => outcome.usage[meter])),
      average(trial.map(({ outcome }) => outcome.usage[meter])),
    ])
    .filter(([a, b]) => a !== null && b !== null);
  return comparable.some(([a, b]) => a > 0 && b > 0) &&
    comparable.every(([a, b]) => Math.max(a, b) <= 1.25 * Math.min(a, b))
    ? comparable
    : [];
}

function promisingTrials(settled, input) {
  const products = productTerms(input);
  const groups = new Map();
  for (const sample of settled) {
    const { metric } = sample;
    const product = metricProduct(metric, products);
    if (!product) continue;
    const requests = metric.paid_requests?.filter(
      ({ kind, status }) => kind === 'web_search' && status === 'completed',
    );
    const provider = requests?.at(-1)?.provider;
    if (!provider) continue;
    const key = JSON.stringify([product, provider]);
    const group = groups.get(key) || { baseline: [], trial: [] };
    (metric.iteration ? group.trial : group.baseline).push(sample);
    groups.set(key, group);
  }

  const preferred = [];
  for (const { baseline, trial } of groups.values()) {
    if (baseline.length < 3 || trial.length < 2) continue;
    const baselineYield = average(baseline.map(({ outcome }) => outcome.confirmedInserted));
    const trialYield = average(trial.map(({ outcome }) => outcome.confirmedInserted));
    if (!(baselineYield !== null && trialYield > 0)) continue;
    const cost = comparableCost(baseline, trial);
    if (!cost.length) continue;
    const cheaper =
      baselineYield > 0 &&
      cost.some(([a, b]) => b / trialYield < a / baselineYield) &&
      cost.every(([a, b]) => b / trialYield <= a / baselineYield);
    const similarYield =
      Math.abs(trialYield - baselineYield) <= 0.1 * Math.max(trialYield, baselineYield);
    if (!(trialYield > baselineYield * 1.1 || (similarYield && cheaper))) continue;
    for (const { metric, outcome } of trial) {
      if (outcome.confirmedInserted > 0) {
        preferred.push({
          product: metricProduct(metric, products),
          language: metric.language,
          query: metric.query,
        });
      }
    }
  }
  return preferred.slice(-rewriteQueryLimit);
}

export function assessSearchIteration(job, input, searches, evaluatedThrough = 0) {
  if (
    searches.filter(({ status }) => status === 'completed').length <
    evaluatedThrough + rewriteSampleSize
  )
    return null;
  const ids = new Set(searches.map(({ id }) => id));
  const outcomes = searchOutcomes({
    searchStats: searches,
    rows: job.rows.filter(({ search_id }) => ids.has(search_id)),
  });
  const settled = searches
    .filter(({ id }) => outcomes.get(id)?.settled)
    .map((metric) => ({ metric, outcome: outcomes.get(metric.id) }));
  if (settled.length < evaluatedThrough + rewriteSampleSize) return null;
  const recent = settled.slice(-rewriteSampleSize);
  const results = recent.map(({ metric, outcome }) => ({
    query: metric.query,
    language: metric.language,
    product: metric.product,
    discovered: metric.discovered,
    sourcesFiltered: outcome.sourcesFiltered,
    businessMismatch: outcome.businessMismatch,
    duplicates: outcome.duplicates,
    collectionFailed: outcome.collectionFailed,
    missingEvidence: outcome.missingEvidence,
    providerFailed: outcome.providerFailed,
    confirmedInserted: outcome.confirmedInserted,
  }));
  const totals = (field) => results.reduce((sum, result) => sum + (result[field] ?? 0), 0);
  const filtered = totals('sourcesFiltered');
  const seen = totals('discovered');
  const offTarget = filtered + totals('businessMismatch');
  const duplicate = totals('duplicates');
  const blockedOrUnverified = totals('collectionFailed') + totals('missingEvidence');
  const favored = promisingTrials(settled, input);
  const threshold = Math.max(4, Math.ceil(seen / 2));
  const failedEvidenceDominates =
    blockedOrUnverified >= threshold || totals('providerFailed') >= rewriteSampleSize / 2;
  const reason = failedEvidenceDominates
    ? null
    : offTarget >= threshold
      ? 'market_fit'
      : duplicate >= threshold
        ? 'duplicates'
        : favored.length
          ? 'productive'
          : !totals('confirmedInserted') && blockedOrUnverified === 0 && !totals('providerFailed')
            ? 'low_yield'
            : null;
  const direction = {
    market_fit: '收窄当地产品词或经营角色词，减少平台、目录和业务不匹配的结果。',
    duplicates: '保留业务范围，优先尝试不同经营角色、当地同义词或允许的同国地区。',
    productive: '围绕已经带来有效新增的当地表达生成不同但可比的查询。',
    low_yield: '在原业务范围内组合不同的当地行业词或经营角色，寻找其他企业官网。',
  }[reason];
  return {
    through: settled.length,
    ...(reason && { reason, feedback: { reason, direction, results, preferred: favored } }),
  };
}

export function trialCandidates(rewrite) {
  const queries = (rewrite.result?.queries || []).slice(0, rewriteQueryLimit);
  const favored = rewrite.feedback.preferred || [];
  const score = ({ product, language }) =>
    favored.some((trial) => trial.product === product && trial.language === language);
  return [...queries]
    .sort((a, b) => Number(score(b)) - Number(score(a)))
    .map((query) => ({
      ...query,
      iteration: { round: rewrite.round, reason: rewrite.reason },
    }));
}

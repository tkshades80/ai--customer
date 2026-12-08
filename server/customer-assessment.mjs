import { createHash } from 'node:crypto';
import { domainKey } from './website-identity.mjs';
import { customerProfileUrl, customerWebsite } from './customer-fields.mjs';
import {
  businessProductRelation,
  supportsWindowUse,
  windowProductDirections,
} from './relevance.mjs';

export const ASSESSMENT_RULE_VERSION = 'acquisition-v5.0';
export const directionNames = { finished: '成品', materials: '材料配件', samples: '样本展示' };
export const ASSESSMENT_HISTORY_FORMAT = 'evidence-v1';
export function assessmentRating(snapshot) {
  return ['A', 'B', 'C'].includes(snapshot?.grade) ? snapshot.grade : '';
}
const maximums = { P: 40, R: 30, D: 20, V: 10 };
const prioritySignalLabels = {
  core_product: '主营产品',
  secondary_product: '经营产品线',
  specialist_supply: '专业供货角色',
  general_supply: '供货角色',
  current_supply_process: '现有供货流程',
  custom_made: '定制服务',
  motorized_system: '电动系统',
  commercial_specification: '工程规格',
};
const compact = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const group = (score, facts, missing = '') => ({ score, maximum: 0, facts, missing });

export function assessmentId(scope, operationId) {
  return (
    'ev_' +
    createHash('sha256')
      .update(JSON.stringify([scope, operationId, ASSESSMENT_RULE_VERSION]))
      .digest('hex')
      .slice(0, 36)
  );
}

function dimensionScore(opportunity, at) {
  const facts = opportunity.facts || [];
  const of = (...kinds) => facts.filter((f) => kinds.includes(f.kind));
  const best = (tiers, missing) => {
    for (const [kind, score] of tiers) if (of(kind).length) return group(score, of(kind));
    return group(null, [], missing);
  };
  const P = best(
    [
      ['core_product', 40],
      ['secondary_product', 30],
      ['adjacent_product', 10],
      ['unrelated_product', 0],
    ],
    '产品主营/副线关联资料不足',
  );
  const R = best(
    [
      ['specialist_supply', 30],
      ['general_supply', 25],
      ['installation_only', 10],
      ['no_supply_role', 0],
    ],
    '该品类经营角色尚未取得充分依据',
  );
  const productConflict =
    of('unrelated_product').length &&
    of('core_product', 'secondary_product', 'adjacent_product').length;
  const roleConflict =
    (of('no_supply_role').length &&
      of('specialist_supply', 'general_supply', 'installation_only').length) ||
    (of('installation_only').length && of('specialist_supply', 'general_supply').length);
  if (productConflict)
    Object.assign(
      P,
      { conflict: true },
      group(
        null,
        of('core_product', 'secondary_product', 'adjacent_product', 'unrelated_product'),
        '同一产品的经营事实相互冲突，需核实',
      ),
    );
  if (roleConflict)
    Object.assign(
      R,
      { conflict: true },
      group(
        null,
        of('specialist_supply', 'general_supply', 'installation_only', 'no_supply_role'),
        '同一产品的供货角色相互冲突，需核实',
      ),
    );
  const D = group(null, [], '持续经营或当前供货流程资料不足');
  const current = of('current_supply_process');
  if (current.length) {
    const distinct = (kinds) => {
      const byName = new Map();
      for (const fact of of(...kinds)) if (fact.value) byName.set(compact(fact.value), fact);
      return [...byName.values()];
    };
    const outlets = distinct(['operating_outlet']);
    const dealers = distinct(['active_dealer']);
    const commercial = distinct(['completed_commercial_project']);
    const projects = distinct(['completed_project', 'completed_commercial_project']);
    const since = of('company_since').filter((f) => {
      // A year without month/day is only certain by its latest possible anniversary.
      const value = /^\d{4}$/.test(f.value) ? f.value + '-12-31' : f.value;
      const date = new Date(value + 'T00:00:00Z');
      if (!Number.isFinite(date.getTime()) || date.getTime() > at) return false;
      date.setUTCFullYear(date.getUTCFullYear() + 5);
      return date.getTime() <= at;
    });
    const years = of('company_years').filter((f) => Number(f.value) >= 5 && Number(f.value) < 200);
    if (outlets.length >= 5 || dealers.length >= 10 || commercial.length >= 3) {
      D.score = 20;
      D.facts = [
        ...current,
        ...(outlets.length >= 5 ? outlets : dealers.length >= 10 ? dealers : commercial),
      ];
    } else if (since.length || years.length || projects.length >= 2) {
      D.score = 15;
      D.facts = [...current, ...(since.length ? since : years.length ? years : projects)];
    } else {
      D.score = 5;
      D.facts = current;
    }
    D.missing = '';
  }
  const custom = of('custom_made');
  const advanced = of('motorized_system', 'commercial_specification');
  const V = group(
    custom.length || advanced.length ? (custom.length ? 5 : 0) + (advanced.length ? 5 : 0) : null,
    [...custom, ...advanced],
    custom.length || advanced.length ? '' : '定制/电动或工程配套特征尚未取得依据',
  );
  const dimensions = { P, R, D, V };
  for (const [key, dimension] of Object.entries(dimensions)) dimension.maximum = maximums[key];
  return dimensions;
}

function gradeOpportunity(opportunity, dimensions, research) {
  const { P, R } = dimensions;
  const supported = Object.values(dimensions).reduce((sum, d) => sum + (d.score ?? 0), 0);
  const has = (...kinds) => (opportunity.facts || []).some((f) => kinds.includes(f.kind));
  let grade = null,
    status;
  if (P.conflict || R.conflict || has('identity_conflict', 'mandatory_requirement')) {
    grade = 'C';
    status = '待核实';
  } else if (
    research.entity_type === 'individual' ||
    P.score === 0 ||
    R.score === 0 ||
    ['product_match', 'country_match', 'customer_type_match', 'profile_match'].some(
      (key) => research[key] === 'not_matched',
    ) ||
    research.eligibility?.status === 'rejected'
  )
    status = '暂不开发';
  else if (research.entity_type !== 'business') {
    grade = 'C';
    status = '待核实';
  } else if (research.review_required) {
    grade = 'C';
    status = '待核实';
  } else if (P.score === 40 && R.score >= 25) {
    grade = 'A';
    status = '优先开发';
  } else if (P.score >= 30 && R.score !== 10) {
    grade = 'B';
    status = '可开发';
  } else {
    grade = 'C';
    status = '低投入开发';
  }
  const matchLevel =
    status === '待核实'
      ? '待核实'
      : status === '暂不开发'
        ? '不匹配'
        : P.score >= 30
          ? '明确匹配'
          : '潜在匹配';
  const prioritySignals = [
    ...new Map(
      (opportunity.facts || [])
        .filter((fact) => prioritySignalLabels[fact.kind])
        .map((fact) => [
          fact.kind,
          {
            kind: fact.kind,
            label: prioritySignalLabels[fact.kind],
            quote: fact.quote,
            source_url: fact.source_url,
          },
        ]),
    ).values(),
  ];
  return { grade, status, matchLevel, prioritySignals, score: supported };
}

export function assessCompany({ research, target, at = Date.now(), id }) {
  let sourceOpportunities = research.assessment_opportunities || [];
  // A verified product catalog is enough for a regular initial priority when
  // richer role facts are unavailable. This does not assert input purchasing.
  if (!sourceOpportunities.length && research.entity_type === 'business') {
    const productFact = (research.facts || []).find(
      (fact) =>
        fact.field === 'products' &&
        typeof fact.value === 'string' &&
        fact.quote &&
        supportsWindowUse(fact) &&
        domainKey(fact.source_url) === domainKey(research.source_url) &&
        businessProductRelation([fact.value], target).status === 'matched' &&
        windowProductDirections(fact.value).length === 1,
    );
    if (productFact) {
      const relation = businessProductRelation([productFact.value], target);
      sourceOpportunities = [
        {
          direction: windowProductDirections(productFact.value)[0],
          product: productFact.value,
          relationship: relation.kind,
          facts: [{ ...productFact, kind: 'secondary_product' }],
        },
      ];
    }
  }
  const opportunities = sourceOpportunities.map((opportunity) => {
    const dimensions = dimensionScore(opportunity, at);
    const result = gradeOpportunity(opportunity, dimensions, research);
    const missing = Object.values(dimensions)
      .filter((d) => d.conflict)
      .map((d) => d.missing);
    if (research.entity_type !== 'business') missing.unshift('经营主体尚未核实');
    const requirements = (opportunity.facts || []).filter((f) =>
      ['identity_conflict', 'mandatory_requirement'].includes(f.kind),
    );
    return {
      ...opportunity,
      ...result,
      dimensions,
      missing,
      requirements,
      complete: Object.values(dimensions).every((d) => d.score !== null),
    };
  });
  // Invalid/blocked directions never outrank an eligible opportunity at this enterprise.
  const rank = (o) => (o.grade === 'A' ? 3 : o.grade === 'B' ? 2 : o.status === '暂不开发' ? 0 : 1);
  opportunities.sort((a, b) => rank(b) - rank(a));
  const best = opportunities[0];
  const relation =
    (best?.relationship === 'potential_input'
      ? { kind: 'potential_input', basis_product: best.product }
      : research.product_relation) ||
    businessProductRelation(
      research.products?.length
        ? research.products
        : opportunities.map((opportunity) => opportunity.product),
      target,
    );
  const websiteDemand = (research.facts || []).find(
    (fact) =>
      fact.field === 'demand_products' &&
      fact.method === 'verified_current_demand' &&
      businessProductRelation([fact.value], target).kind === 'catalog_related',
  );
  const supplyOpportunity =
    relation.kind === 'potential_input'
      ? {
          kind: 'potential_input',
          basisProduct: relation.basis_product || best?.product,
          targetProduct: target.product,
          procurementStatus: websiteDemand ? 'confirmed_website' : 'unconfirmed',
          note: websiteDemand
            ? '官网公开采购需求已有原文依据，采购规格、数量与负责人待沟通'
            : '相关成品经营已有证据；材料或配件采购方式、规格、数量与负责人待沟通',
        }
      : null;
  const snapshot = {
    id,
    ruleVersion: ASSESSMENT_RULE_VERSION,
    evaluatedAt: new Date(at).toISOString(),
    source: research.incomplete_reason ? 'research_incomplete' : 'verified_website_research',
    website: research.source_url,
    companyName: research.company_name,
    target: {
      product: target.product,
      country: target.country,
      ...(target.product_scope ? { product_scope: target.product_scope } : {}),
      ...(target.environment_preference
        ? { environment_preference: target.environment_preference }
        : {}),
    },
    grade:
      best?.grade ||
      (best?.status === '暂不开发' || research.entity_type === 'individual' ? null : 'C'),
    status: best?.status || (research.entity_type === 'individual' ? '暂不开发' : '待核实'),
    matchLevel: best?.matchLevel || (research.entity_type === 'individual' ? '不匹配' : '待核实'),
    prioritySignals: best?.prioritySignals || [],
    score: best?.score ?? 0,
    complete: best?.complete || false,
    direction: best?.direction || null,
    product: best?.product || target.product,
    dimensions:
      best?.dimensions ||
      Object.fromEntries(
        Object.entries(maximums).map(([key, maximum]) => [
          key,
          {
            score: null,
            maximum,
            facts: [],
            missing: '本轮未取得可用于规则评分的结构化证据',
          },
        ]),
      ),
    missing: best?.missing || [],
    opportunities,
    facts: research.facts || [],
    entityType: research.entity_type,
    checkedUrls: research.checked_urls || [],
    assumed: false,
    incompleteReason: research.incomplete_reason || null,
    supplyOpportunity,
  };
  snapshot.reason = formatAssessmentReason(snapshot);
  return snapshot;
}

function publicProcurementEvidence(snapshot) {
  return (snapshot.facts || [])
    .filter((fact) => fact.field === 'demand_products' && fact.method === 'verified_current_demand')
    .slice(0, 6)
    .map(
      (fact) =>
        '公开采购需求：' + fact.value + '\n原文：' + fact.quote + '\n来源：' + fact.source_url,
    );
}

export function formatAssessmentReason(snapshot) {
  const lines = [
    '[自动评估 ' + snapshot.id + ']',
    '规则版本：' + snapshot.ruleVersion,
    '评估时间：' + snapshot.evaluatedAt,
    '经营证据方向：' + (directionNames[snapshot.direction] || '待核实') + ' · ' + snapshot.product,
    '匹配等级：' + snapshot.matchLevel,
    '开发优先级：' + assessmentRating(snapshot),
    '优先线索：' +
      (snapshot.prioritySignals?.map((signal) => signal.label).join('、') || '暂无额外线索'),
    ...(snapshot.supplyOpportunity
      ? [
          '潜在供货机会：' +
            snapshot.supplyOpportunity.targetProduct +
            '；' +
            snapshot.supplyOpportunity.note,
        ]
      : []),
    ...publicProcurementEvidence(snapshot),
  ];
  if (snapshot.incompleteReason) lines.push('本轮研究限制：' + snapshot.incompleteReason);
  if (snapshot.missing?.length) lines.push('需要核实的冲突：' + snapshot.missing.join('；'));
  const facts = snapshot.opportunities[0]?.facts || [];
  const used = new Set();
  for (const fact of facts) {
    const key = fact.source_url + '\n' + fact.quote;
    if (used.has(key)) continue;
    used.add(key);
    lines.push(
      '依据：' +
        fact.quote +
        '\n来源：' +
        (fact.origin === 'manual'
          ? '人工确认 · ' +
            fact.confirmedBy +
            ' · ' +
            fact.confirmedAt +
            (fact.source_url ? '\n来源：' + fact.source_url : '')
          : fact.source_url),
    );
    if (used.size >= 18) break;
  }
  if (snapshot.opportunities.length > 1) {
    lines.push('其他方向（不与主方向拼分）：');
    for (const other of snapshot.opportunities.slice(1))
      lines.push(
        (directionNames[other.direction] || other.direction) +
          ' · ' +
          other.product +
          '：' +
          (other.grade || other.status),
      );
  }
  return lines.join('\n');
}

export function formatAssessmentEvidence(snapshot) {
  const factLabels = {
    core_product: '主营产品',
    secondary_product: '明确经营品类',
    adjacent_product: '邻近品类',
    unrelated_product: '不匹配依据',
    specialist_supply: '专业供货角色',
    general_supply: '综合供货角色',
    installation_only: '仅安装服务',
    no_supply_role: '无适用采购角色',
    current_supply_process: '当前供货流程',
    custom_made: '定制特征',
    motorized_system: '电动系统特征',
    commercial_specification: '工程规格特征',
    company_since: '企业经营起始',
    company_years: '企业持续经营',
    operating_outlet: '现营网点',
    active_dealer: '实际经销商',
    completed_project: '已交付项目',
    completed_commercial_project: '已交付商业项目',
    identity_conflict: '主体冲突',
    mandatory_requirement: '强制条件',
  };
  const lines = [];
  if (snapshot.incompleteReason) lines.push('研究限制：' + snapshot.incompleteReason);
  const seen = new Set();
  for (const opportunity of snapshot.opportunities || []) {
    lines.push(
      (directionNames[opportunity.direction] || opportunity.direction) +
        ' · ' +
        opportunity.product,
    );
    for (const fact of opportunity.facts || []) {
      const key = fact.kind + '\n' + fact.source_url + '\n' + fact.quote;
      if (seen.has(key) || seen.size >= 30) continue;
      seen.add(key);
      lines.push(
        (factLabels[fact.kind] || '业务事实') + '：' + fact.value,
        '原文：' + fact.quote,
        '来源：' +
          (fact.origin === 'manual'
            ? '人工确认 · ' +
              fact.confirmedBy +
              ' · ' +
              fact.confirmedAt +
              (fact.source_url ? '\n来源：' + fact.source_url : '')
            : fact.source_url),
      );
    }
  }
  if (!seen.size) lines.push('本轮未取得足以确定产品契合和供货角色的可验证依据。');
  lines.push(...publicProcurementEvidence(snapshot));
  if (snapshot.missing?.length)
    lines.push('待补充依据：' + [...new Set(snapshot.missing)].join('；'));
  return lines.join('\n');
}

export function readAssessmentSummary(value) {
  const reason = String(value || '');
  const id = reason.match(/^\[自动评估 (ev_[a-f0-9]{36})\]/)?.[1];
  if (!id) return null;
  const ruleVersion = reason.match(/(?:^|\n)规则版本：([^\n]+)/)?.[1];
  const evaluatedAt = reason.match(/(?:^|\n)评估时间：([^\n]+)/)?.[1];
  if (!ruleVersion) return null;
  if (ruleVersion !== ASSESSMENT_RULE_VERSION) return null;
  const priority = reason.match(/(?:^|\n)开发优先级：([^\n]+)/)?.[1];
  const matchLevel = reason.match(/(?:^|\n)匹配等级：([^\n]+)/)?.[1];
  if (!priority || !matchLevel) return null;
  return { id, ruleVersion, evaluatedAt, priority, matchLevel, score: null, assumed: false };
}

export function assertAssessmentIdentity(snapshot, record) {
  if (!snapshot.id || snapshot.assumed)
    throw Object.assign(new Error('评估与客户官网主体不一致，停止同步'), { status: 409 });
  if (snapshot.identity_source === 'profile') {
    const expected = snapshot.profileUrl || '';
    const actual = customerProfileUrl(record);
    if (!expected || expected !== actual)
      throw Object.assign(new Error('评估与客户档案身份主体不一致，停止同步'), { status: 409 });
    return;
  }
  const expected = domainKey(snapshot.website);
  const actual = domainKey(customerWebsite(record));
  if (!expected || !actual || expected !== actual)
    throw Object.assign(new Error('评估与客户官网主体不一致，停止同步'), { status: 409 });
}

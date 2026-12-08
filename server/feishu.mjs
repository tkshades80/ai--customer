import { mergeWebsiteSocial } from './website-metadata.mjs';
import { normalizePhone, normalizePhoneLines } from './phone-format.mjs';
import { formatRelatedProducts } from './product-format.mjs';
import { readAssessmentSummary } from './customer-assessment.mjs';
import { domainKey } from './website-identity.mjs';
import {
  customerIdentitySource,
  customerProfileUrl,
  customerSource,
  customerWebsite,
  fieldValue,
} from './customer-fields.mjs';
import { normalizeDevelopmentStatus } from './lead-development.mjs';

export const fieldText = (value) => {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(fieldText).filter(Boolean).join('\n');
  if (typeof value === 'object') return value.text || value.link || value.name || '';
  return String(value);
};
export function mapFeishuRecord(record) {
  const f = record.fields || {};
  let profile = {};
  try {
    profile = JSON.parse(fieldText(f['画像JSON']) || '{}');
  } catch {
    /* 原始字段仍可查看。 */
  }
  const read = (key) => fieldText(fieldValue(f, key));
  const createdAt =
    [read('首次发现时间'), record.created_time]
      .map(Number)
      .find((value) => Number.isFinite(value) && value > 0) ?? null;
  const grade = read('用户评级') || read('客户等级') || read('用户等级');
  const assessment = readAssessmentSummary(read('评级依据'));
  const contactEvidence = Array.isArray(profile.latest_research?.contact_evidence)
    ? profile.latest_research.contact_evidence
    : [];
  const values = (kind) =>
    [
      ...new Set(contactEvidence.filter((c) => c.kind === kind && c.value).map((c) => c.value)),
    ].join('\n');
  return {
    id: record.record_id,
    name: read('公司名称') || read('客户名称') || profile.company_name || '未命名公司',
    domain: domainKey(customerWebsite(record)) || profile.website_key || '',
    market: read('国家') || '待核实',
    type:
      {
        installer: '服务商',
        service_provider: '服务商',
        distributor: '经销商',
        wholesaler: '批发商',
        retailer: '零售商',
        contractor: '工程承包商',
        manufacturer: '工厂',
        other: '其他行业',
        unknown: '待核实',
      }[read('客户类型')] ||
      read('客户类型') ||
      '待核实',
    product: formatRelatedProducts(read('相关产品')),
    match: '',
    score: assessment?.score ?? null,
    assessment,
    grade: ['A', 'B', 'C'].includes(grade) ? grade : '未评级',
    ratingReason: read('评级依据'),
    status: normalizeDevelopmentStatus(read('开发状态')),
    region: read('州 / 城市'),
    city: '',
    address: read('详细地址'),
    serviceAreas: read('服务地区'),
    social: mergeWebsiteSocial(
      ['Facebook', 'Instagram', 'LinkedIn'].flatMap((platform) =>
        read(platform)
          .split('\n')
          .filter(Boolean)
          .map((url) => ({
            platform,
            url,
            source_url: read('来源链接'),
            quote: '官网公开链接',
          })),
      ),
      profile.website_metadata?.social,
    ),
    locationEvidence: [
      ...(profile.website_metadata?.addresses || []),
      ...(profile.website_metadata?.service_areas || []),
    ],
    contact: profile.manual_contacts?.contact?.value ?? read('联系人'),
    email: profile.manual_contacts?.email?.value ?? (read('邮箱') || values('email')),
    phone:
      profile.manual_contacts?.phone?.value ??
      normalizePhoneLines(read('电话') || values('phone'), read('国家')),
    website: customerWebsite(record),
    identitySource: customerIdentitySource(f) || (customerWebsite(record) ? 'website' : undefined),
    profileUrl: customerProfileUrl(f),
    source: customerSource(record) || customerProfileUrl(f),
    supplyOpportunity: read('主要供货机会'),
    pendingQuestions: read('待确认事项'),
    mainProductPreference: read('主营产品偏好'),
    demandProducts: read('需求产品'),
    industryProfile: read('客户行业画像'),
    audience: read('服务客群'),
    evidence: read('主营产品偏好') || '尚无主营产品分析',
    facts: profile.facts || [],
    contactEvidence: contactEvidence.flatMap((c) =>
      c.kind !== 'phone'
        ? [c]
        : (() => {
            const phone = normalizePhone(c.value, read('国家'));
            return phone ? [{ ...c, ...phone }] : [];
          })(),
    ),
    createdAt,
    updatedAt: Number(read('最近研究时间')) || profile.latest_research?.at || null,
    fields: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, fieldText(v)])),
  };
}

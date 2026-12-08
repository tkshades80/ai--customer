import {
  discoverSocialPost,
  discoverSocialProfile,
  socialCompanyProfile,
  socialCompanyProfileForPost,
  socialPermalink,
  confirmsPostAccount,
  postProductRequest,
} from './social-posts.mjs';
import { isSocialSearch } from './search-plan.mjs';
import {
  marketSearchLanguages,
  rewriteRegions,
  searchQueryRequest,
  validatedSearchQueries,
} from './search-query-generation.mjs';
import {
  configuredPlatformReason,
  isBuiltInWebsitePlatform,
  configuredPlatformMatch,
  socialPlatform,
} from './acquisition-platforms.mjs';
import { isAllProductScope, productTerms } from '../src/domain/acquisition-products.mjs';
import {
  applyRegionalOperator,
  archivedTradingName,
  ownedWebsiteLink,
  regionalParentStatement,
} from './acquisition-website-recovery.mjs';
import { approvedDirectories, nextDirectory, readDirectory } from './acquisition-directories.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { acquisitionConfig } from './acquisition-config.mjs';
import {
  fieldsForGap,
  isSubjectEvidenceWorkflow,
  researchSubjectEvidence,
  subjectEvidenceWorkflow,
  subjectReviewReason,
} from './acquisition-workflow.mjs';
import {
  acquisitionEvidenceYieldCode,
  createAcquisitionResourceGate,
  isAcquisitionResourceBudget,
} from './acquisition-budget.mjs';
import {
  resolveSubjectCandidate,
  selectSubjectCandidates,
} from './acquisition-subject-discovery.mjs';
import { createAcquisitionProof } from './acquisition-proof.mjs';
import { createAcquisitionEvidencePlan } from './acquisition-evidence-plan.mjs';
import {
  addModelTokens,
  createResearchProviders,
  webQuotaExhausted,
} from './research-providers.mjs';
import { canonicalJson, researchCacheKey } from './research-reuse.mjs';
import {
  acquisitionIdentityVersion,
  acquisitionUrl,
  applyOperatorStatements,
  discoveryUrlKey,
  identityIntegrityCode,
  operatorEvidenceResolution,
  subjectName,
  verificationUrlKey,
  verifiedOperatorStatements,
  verifiedRegistration,
} from './acquisition-subject.mjs';
import { activitySources, verifyCompanyActivity } from './activity-verification.mjs';
import { exclusionConditionsKey } from './exclusion-conditions.mjs';
import { boundedResearchPages } from './research-input.mjs';
import { compactResearchText, RESEARCH_GAP } from './research-text.mjs';
import { AcquisitionStore } from './acquisition-store.mjs';
import { FeishuClient, encodeResearchFields, recordsForDomain } from './feishu-direct.mjs';
import { fieldText } from './feishu.mjs';
import { updateLeadContacts, applyContactCorrections } from './lead-contacts.mjs';
import { LeadSupplementStore } from './lead-supplement-store.mjs';
import {
  saveLeadSupplement,
  decorateDossierConfirmations,
  resolveConfirmedPending,
} from './lead-supplement-service.mjs';
import { applySupplementsToResearch } from './lead-supplements.mjs';
import {
  businessDirectoryEvidence,
  domainKey,
  thirdPartyCompanySource,
  thirdPartySupplierProfile,
} from './website-identity.mjs';
import { calculateHandoffReadiness } from './handoff-readiness.mjs';
import {
  attributes,
  profileFirstLevelPath,
  readPublicHtml,
  websiteOrigin,
  websiteRedirectUrl,
  websiteUrl,
} from './branding.mjs';
import {
  planProductPages,
  planWebsiteContactPages,
  planWebsitePages,
  combineWebsiteEvidence,
  mergeWebsiteSocial,
  websiteOperatingPagePriority,
  websitePagePriority,
  websiteRegionPath,
  websiteScope,
} from './website-metadata.mjs';
import {
  researchPageText,
  hasUsableResearchText,
  humanVerificationPage,
} from './research-pages.mjs';
import { collectScraplingPage } from './scrapling-collector.mjs';
import { assignContactResponsibilities } from './contact-responsibilities.mjs';
import { websiteEmailChecks } from './website-email-links.mjs';
import { buildProductWebsiteEvidence } from './product-website-evidence.mjs';
import { createAnySearchEvidenceReader } from './anysearch-evidence.mjs';
import {
  commercialArchiveLink,
  createWebsiteArchiveReader,
  isRecentWebsiteArchive,
} from './website-archive.mjs';
import {
  acquisitionEvidenceVersion,
  selectAcquisitionEvidence,
} from './acquisition-evidence-selection.mjs';
import {
  companyResearchRequest,
  readResearchJson,
  companyResearchSchema,
  excludedCompanyHeadOffices,
  parseCompanyResearch,
  researchFields,
  mergeResearchFields,
  websiteAdmissionResearchSchema,
} from './company-research.mjs';
import {
  acquisitionLocationExclusionReason,
  acquisitionLocationReviewReason,
  acquisitionLocationVersion,
  isExcludedAcquisitionLocation,
  websiteAdmissionVersion,
} from './customer-eligibility.mjs';
import { distinctWindowCategoryHits, normalizeCountry, pageRelevance } from './relevance.mjs';
import { validateTarget } from './search-target.mjs';
import {
  acquisitionMarkets,
  worldwideAcquisitionCountryNames,
  countryFor,
  countryForms,
  WORLDWIDE_COUNTRY,
} from '../src/domain/country-catalog.ts';
import { unifiedExecutionVersion } from './search-plan.mjs';
import {
  assessCompany,
  assessmentId,
  assessmentRating,
  formatAssessmentEvidence,
  formatAssessmentReason,
  ASSESSMENT_RULE_VERSION,
} from './customer-assessment.mjs';
import { AssessmentService } from './assessment-service.mjs';
import {
  BUSINESS_SCHEMA_VERSION,
  assessmentSummaryFields,
  canonicalCustomerFields,
  customerProfileUrl,
  customerSource,
  customerWebsite,
  fieldValue,
  resolveCustomerField,
  encodeCustomerFields,
} from './customer-fields.mjs';

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
// 采集阶段从首页导航按规则补抓的产品/分类页上限。
const PRODUCT_PAGE_COLLECTION_LIMIT = 3;
const interrupted = () =>
  Object.assign(new Error('执行已在安全边界暂停'), { code: 'ACQUISITION_INTERRUPTED' });
const paidUnknown = () =>
  Object.assign(new Error('付费请求结果待供应商核对'), { code: 'ACQUISITION_PAID_UNKNOWN' });
const paidFailed = () =>
  Object.assign(new Error('已确认供应商请求失败'), { code: 'ACQUISITION_PAID_FAILED' });
const recoverySignal = (error) =>
  isAcquisitionResourceBudget(error) ||
  [
    'ACQUISITION_INTERRUPTED',
    'ACQUISITION_PAID_UNKNOWN',
    acquisitionEvidenceYieldCode,
    identityIntegrityCode,
  ].includes(error.code);
const blockedMedia = [
  'abc.net.au',
  'smh.com.au',
  'news.com.au',
  'dailytelegraph.com.au',
  'theguardian.com',
  '9news.com.au',
  '7news.com.au',
  'ctvnews.ca',
  'fginsight.com',
];
// Apply the same source qualification to discovery and queued/direct research.
// A third-party company profile is not the company's independently verified site.
function companyWebsiteSource(value, evidence = {}) {
  const url = websiteUrl(value);
  if (!url) return { url: null, reason: '网址无效或不安全' };
  if (thirdPartySupplierProfile({ ...evidence, url: url.href }))
    return { url: null, profileUrl: url, reason: '第三方供应商档案' };
  const domain = domainKey(url.href);
  if (isBuiltInWebsitePlatform(domain) || thirdPartyCompanySource({ ...evidence, url: url.href }))
    return { url: null, reason: '第三方平台或目录' };
  if (
    /gazette|herald|tribune|chronicle|newspaper|news\.co/i.test(url.hostname) ||
    blockedMedia.some((host) => domain === host || domain.endsWith('.' + host))
  )
    return { url: null, reason: '新闻媒体' };
  if (/\.(?:pdf|docx?|xlsx?|pptx?|zip|rar)$/i.test(url.pathname))
    return { url: null, reason: '非网页文件' };
  if (
    /\/(jobs?|careers?|vacanc[^/]*|employment|wiki|directory|listings?)(\/|$)/i.test(url.pathname)
  )
    return { url: null, reason: '招聘或目录页面' };
  const description = `${url.pathname} ${evidence.title || ''}`;
  if (
    /(?:^|\.)gov(?:\.[a-z]{2})?$/.test(url.hostname) &&
    /safety|regulat(?:ion|ory)|statistics?|census|classification|naics|guidance/i.test(
      description,
    ) &&
    !/procurement|tender|\brfp\b|solicitation|supplier registration/i.test(description)
  )
    return { url: null, reason: '监管或统计资料' };
  return { url };
}

function companyWebsiteSourceUrl(value, evidence = {}) {
  return companyWebsiteSource(value, evidence).url;
}

export function previewPlatformLink(value, filters) {
  const input = typeof value === 'string' && value.length <= 2048 ? value.trim() : '';
  const url = input && websiteUrl(input.includes('://') ? input : 'https://' + input);
  if (!url) throw Object.assign(new Error('请输入域名或有效的 HTTPS 链接'), { status: 400 });
  const match = configuredPlatformMatch(url.href, filters);
  const websiteRule = configuredPlatformMatch(url.href, filters, true);
  const source = companyWebsiteSource(url.href);
  const post = socialPermalink(url.href);
  const profile = socialCompanyProfile(url.href);
  const platform = socialPlatform(url.href);
  const discovery = match?.domain
    ? { allowed: false, title: '从企业发现排除', reason: match.domain + ' · 自定义规则' }
    : match?.platform
      ? { allowed: false, title: '来源已停用', reason: match.platform + ' · 社媒来源开关' }
      : post || profile
        ? {
            allowed: true,
            title: profile ? '作为企业主页发现' : '作为原帖发现',
            reason: '继续寻找独立官网并核实账号归属',
          }
        : source.url
          ? { allowed: true, title: '可用于网页发现', reason: '未命中发现排除规则' }
          : {
              allowed: false,
              title: platform ? '未识别到主页或原帖' : '从网页发现排除',
              reason: source.reason,
            };
  return {
    discovery,
    website:
      websiteRule || !source.url
        ? {
            allowed: false,
            title: '从官网候选排除',
            reason: websiteRule ? websiteRule.domain + ' · 自定义规则' : source.reason,
          }
        : { allowed: true, title: '可进入官网候选', reason: '仍需核实企业身份和目标产品' },
  };
}

// Keep legal suffixes when comparing a directory claim with an operator.
function profileName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// 正文逐字命中国家的常见形式：多词英文名按子串，短代码按整词，中文名按子串。
// 页面使用 USA/US/UK 等简称或本地语言名称时仍能命中，避免档案身份救回被属地误拒。
function countryBodyMatch(normalizedBody, country) {
  const tokens = normalizedBody.split(' ').filter(Boolean);
  const normalized = (form) =>
    String(form || '')
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  return countryForms(country).some((form) => {
    const value = normalized(form);
    if (!value) return false;
    if (/^[a-z]+$/.test(value)) return tokens.includes(value);
    return normalizedBody.includes(value);
  });
}

// 档案身份（无独立官网）判定：主页正文逐字命中公司名 + 属地/国家 + 窗饰品类别词。
// 仅作为受控兜底，不改变“官网优先”的准入哲学；命中后评级强制 B/C、默认不自动首发。
export function profileIdentityMatch({ text, name, country }) {
  const body = String(text || '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();
  const compact = (value) =>
    String(value || '')
      .normalize('NFKC')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  const normalizedBody = compact(body);
  const companyName = profileName(name);
  if (!body || !companyName) return null;
  if (!normalizedBody.includes(companyName)) return null;
  const countryLabel = normalizeCountry(country);
  if (!countryLabel || !countryBodyMatch(normalizedBody, country)) return null;
  const categoryHits = distinctWindowCategoryHits(body);
  if (categoryHits < 1) return null;
  return {
    name,
    country: countryLabel,
    categoryHits,
    grade: categoryHits >= 2 ? 'B' : 'C',
  };
}

function profileWebsite(result) {
  const profile = websiteUrl(result?.url);
  if (
    !profile ||
    !/\/(?:compan(?:y|ies)|suppliers?|profiles?)\/[^/]+(?:\/-?\d+)?\/?$/i.test(profile.pathname)
  )
    return null;
  const section = /\b(?:company profile|supplier directory|import records)\b/i;
  const titleParts = (result.title || '')
    .split(/\s+[-–—|]\s+/)
    .map((part) => part.replace(section, '').trim())
    .filter(Boolean);
  const name = titleParts[0];
  const ambiguous = { profile, name };
  if (!name) return null;
  const sites = new Set();
  const lines = [result.content, result.raw_content].filter(Boolean).join('\n').split('\n');
  for (const line of lines) {
    const statement =
      /^(?:Answer:\s*)?(.+?)(?:['’]s official website is| can be found on (?:their|its) website at)\s+(.+)$/i.exec(
        line.trim(),
      );
    if (!statement) continue;
    if (profileName(statement[1]) !== profileName(name)) return ambiguous;
    const match =
      /^(?:https:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[a-z0-9_~%/-]*)?)[,.]?(?:(?:,\s*|\s+and\s+|\s+)(?:and\s+)?LinkedIn(?:,\s+and Twitter\/X \(@[\w.]+\))?\.?)?$/i.exec(
        statement[2],
      );
    if (!match) return ambiguous;
    const site = companyWebsiteSourceUrl('https://' + match[1]);
    if (!site || domainKey(site.href) === domainKey(profile.href)) return ambiguous;
    sites.add(site.href);
  }
  if (!sites.size) {
    // On a company-record URL the title can identify a different publisher.
    // Its description of the subject cannot establish an independent website.
    const publisher = titleParts.at(-1);
    const publishedProfile =
      titleParts.length > 1 &&
      section.test(result.title) &&
      profileName(publisher) !== profileName(name);
    return publishedProfile ? ambiguous : null;
  }
  if (sites.size !== 1) return ambiguous;
  const [site] = sites;
  for (const line of lines) {
    if (
      /\b(?:incorrect|correction|instead|formerly|no longer|not (?:its|their|the|an?) (?:official )?(?:web)?site)\b/i.test(
        line,
      )
    )
      return ambiguous;
    if (
      /\b(?:compet(?:es|itors?)|alternatives to)\b/i.test(line) &&
      !/\b(?:website|official|https?:\/\/)/i.test(line)
    )
      continue;
    for (const link of line.matchAll(
      /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#][^\s,;()<>"']*)?/gi,
    )) {
      const address = link[0].replace(/[.!]+$/, '');
      const other = websiteUrl(/^https?:/i.test(address) ? address : 'https://' + address);
      if (!other || other.href !== site) return ambiguous;
    }
  }
  return { profile, name, site: websiteUrl(site) };
}

export function selectWebsiteCandidates(
  results,
  knownDomains = [],
  limit = 20,
  byUrl = false,
  retainSupplierProfiles = false,
  followProfileWebsites = false,
  retainWebsite = () => true,
) {
  const known = new Set(knownDomains),
    seen = new Set(),
    candidates = [],
    skipped = [],
    filtered = [];
  for (const result of results) {
    const source = companyWebsiteSource(result?.url, {
      title: result?.title,
      text: [result?.content, result?.raw_content].filter(Boolean).join(' '),
    });
    const official = followProfileWebsites && profileWebsite(result);
    const url =
      official?.site ||
      (official?.profile && companyWebsiteSourceUrl(result.url)) ||
      source.url ||
      (retainSupplierProfiles ? source.profileUrl : null);
    if (!url) {
      filtered.push({ url: result?.url || '', reason: source.reason });
      continue;
    }
    const unresolvedProfile = !official?.site && (official || source.profileUrl);
    if (!unresolvedProfile && !retainWebsite(url.href)) continue;
    const domain = domainKey(url.href);
    const profileUrl = official?.site ? result.url : undefined;
    const candidateKey = byUrl ? discoveryUrlKey(url.href, profileUrl) : domain;
    if (known.has(candidateKey)) {
      skipped.push({
        domain,
        url: url.href,
        ...(profileUrl ? { discovery_profile_url: profileUrl } : {}),
      });
      continue;
    }
    if (seen.has(candidateKey)) continue;
    seen.add(candidateKey);
    candidates.push({
      source_url: url.href,
      source_title: official?.site ? official.name : result.title || '',
      source_kind: 'website',
      domain,
      ...(official?.site
        ? {
            discovery_profile_url: result.url,
            discovery_profile_name: official.name,
            discovery_profile_title: result.title,
          }
        : unresolvedProfile
          ? { third_party_profile_url: url.href }
          : {}),
    });
    if (candidates.length >= limit) break;
  }
  return {
    candidates,
    skipped_existing: skipped,
    skipped_existing_count: skipped.length,
    filtered_sources: filtered,
  };
}

function admissionGap(research) {
  if (
    research.eligibility?.status === 'rejected' ||
    research.eligibility?.code === 'official_site_missing' ||
    [research.country_match, research.customer_type_match, research.profile_match].includes(
      'not_matched',
    )
  )
    return null;
  if (
    !research.company_identity?.name ||
    research.company_identity.status === 'identity_conflict' ||
    research.eligibility?.code === 'entity_unknown'
  )
    return 'missing_company_identity';
  if (research.eligibility?.status !== 'eligible' || research.product_match !== 'matched')
    return 'missing_operating_evidence';
  return null;
}

// Provider-reported billing only: an attempted call without valid usage makes
// the total unknown, rather than silently treating its missing credits as zero.
function webUsageCounter(operation) {
  let calls = 0,
    reported = 0,
    credits = 0;
  return {
    start() {
      calls++;
    },
    observe(response) {
      const value = response?.usage?.credits;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        reported++;
        credits += value;
      }
    },
    snapshot() {
      return {
        ['web_' + operation + '_calls']: calls,
        ...(calls > 0 && reported === calls && Number.isFinite(credits)
          ? { ['web_' + operation + '_credits']: credits }
          : {}),
      };
    },
  };
}
const paidRequestSummaries = (op) =>
  Object.values(op.paid_requests || {}).map(
    ({
      id,
      kind,
      provider,
      connection_id,
      status,
      started_at,
      usage,
      duration_ms,
      error_category,
      http_status,
      upstream_request_id,
    }) => ({
      id,
      kind,
      provider,
      ...(connection_id ? { connection_id } : {}),
      status,
      started_at,
      duration_ms,
      error_category,
      http_status,
      upstream_request_id,
      ...(usage === undefined ? {} : { usage }),
    }),
  );

export class NativeAcquisition {
  constructor({
    env,
    fetchImpl = fetch,
    readPage = readPublicHtml,
    readScraplingPage = collectScraplingPage,
    readWebsiteArchive,
    readAnySearchEvidence,
    feishu,
    store,
    assessments,
    providers,
    admissionVersion = websiteAdmissionVersion,
  } = {}) {
    this.env = env;
    this.fetch = fetchImpl;
    this.readPage = readPage;
    this.readScraplingPage = readScraplingPage;
    this.directories = approvedDirectories(env.ACQUISITION_DIRECTORY_FILE);
    this.readWebsiteArchive =
      env.ACQUISITION_ARCHIVE_FALLBACK === 'true'
        ? readWebsiteArchive || createWebsiteArchiveReader(fetchImpl)
        : null;
    this.readAnySearchEvidence =
      env.ACQUISITION_ANYSEARCH_FALLBACK === 'true'
        ? readAnySearchEvidence ||
          createAnySearchEvidenceReader({ fetchImpl, apiKey: env.ANYSEARCH_API_KEY })
        : null;
    this.admissionVersion = admissionVersion;
    this.requestHeaders = new Map();
    this.webExhaustedUntil = new Map();
    this.providers =
      providers ||
      createResearchProviders({
        env,
        fetchImpl,
        onResponseHeaders: (id, meta) => this.requestHeaders.get(id)?.(meta),
      });
    this.feishu = feishu || new FeishuClient({ env, fetchImpl });
    this.store =
      store ||
      new AcquisitionStore(
        env.ACQUISITION_DB_PATH || env.BATCH_DB_PATH || ':memory:',
        String(env.FEISHU_APP_TOKEN) + '/' + String(env.FEISHU_TABLE_ID),
      );
    this.active = new Set();
    this.researchByDomain = new Map();
    this.assessments = assessments || new AssessmentService({ env });
    this.supplements = new LeadSupplementStore(
      env.ACQUISITION_DB_PATH || env.BATCH_DB_PATH || ':memory:',
      String(env.FEISHU_APP_TOKEN) + '/' + String(env.FEISHU_TABLE_ID),
    );
  }
  assessmentInfo() {
    return {
      ruleVersion: ASSESSMENT_RULE_VERSION,
      markets: acquisitionMarkets,
      assessmentStorage: 'latest_only',
      businessSchemaVersion: BUSINESS_SCHEMA_VERSION,
    };
  }
  assertAutomaticIdentityIntegrity() {
    this.store.assertAutomaticIdentityIntegrity();
  }
  decorateLeads(data, { withResponsibilities = false } = {}) {
    return {
      ...data,
      leads: data.leads.map((lead) => {
        lead = applyContactCorrections(lead, this.store.contactCorrections(lead.id));
        const websiteEvidence = this.store.researchContactEvidence?.(lead.id, lead.website, {
          withResponsibilities,
          country: lead.market,
        });
        const currentEmails = new Set(
          String(lead.email || '')
            .split(/[\s,;，；、]+/u)
            .filter(Boolean)
            .map((value) => value.toLowerCase()),
        );
        const contactEvidence = [
          ...new Map(
            [...(lead.contactEvidence || []), ...(websiteEvidence?.contacts || [])]
              .filter(
                (contact) =>
                  contact.kind !== 'email' ||
                  currentEmails.has(String(contact.value).toLowerCase()),
              )
              .map((contact) => [
                JSON.stringify([contact.kind, contact.value, contact.source_url, contact.quote]),
                contact,
              ]),
          ).values(),
        ];
        lead = {
          ...lead,
          contactEvidence,
          social: mergeWebsiteSocial(lead.social, websiteEvidence?.social),
          companyIdentity: this.store.companyIdentity(lead.id, lead.website, lead.name),
          ...(withResponsibilities
            ? {
                emailChecks: websiteEmailChecks(websiteEvidence?.snapshots, lead.name).filter(
                  ({ value }) => currentEmails.has(value),
                ),
                websiteProductEvidence: buildProductWebsiteEvidence(
                  lead,
                  websiteEvidence?.snapshots,
                ),
              }
            : {}),
        };
        const stored = lead.assessment?.id
          ? this.assessments.summary(lead.assessment.id)
          : !lead.ratingReason
            ? this.assessments.latest(lead.id)
            : null;
        if (
          !stored ||
          stored.recordId !== lead.id ||
          domainKey(stored.website) !== domainKey(lead.website) ||
          (lead.ratingReason && stored.reason !== lead.ratingReason)
        )
          return decorateDossierConfirmations(
            lead,
            this.supplements.confirmations(lead.id, lead.website),
          );
        const readable = (fact) => ({
          ...fact,
          value:
            typeof fact.value === 'object' && fact.value !== null
              ? Object.values(fact.value).filter(Boolean).join(', ')
              : String(fact.value ?? ''),
        });
        const factSummary = (fact) => ({
          kind: fact.kind,
          value: readable(fact).value,
          quote: fact.quote,
          source_url: fact.source_url,
          ...(fact.origin === 'manual'
            ? {
                origin: 'manual',
                confirmationId: fact.confirmationId,
                confirmedBy: fact.confirmedBy,
                confirmedAt: fact.confirmedAt,
              }
            : {}),
        });
        const dimensionSummary = (dimensions) =>
          Object.fromEntries(
            Object.entries(dimensions || {}).map(([key, dimension]) => [
              key,
              {
                score: dimension.score,
                maximum: dimension.maximum,
                missing: dimension.missing,
                facts: (Array.isArray(dimension.facts) ? dimension.facts : []).map(factSummary),
                ...(dimension.conflict ? { conflict: true } : {}),
              },
            ]),
          );
        const facts = [
          ...stored.facts,
          ...stored.opportunities.flatMap((o) => o.facts.map((f) => ({ ...f, field: f.kind }))),
        ]
          .filter((fact) => fact.origin !== 'manual')
          .map(readable);
        const summaries = assessmentSummaryFields(stored);
        return decorateDossierConfirmations(
          {
            ...lead,
            supplyOpportunity: summaries['主要供货机会'],
            pendingQuestions: summaries['待确认事项'],
            score: stored.score,
            grade: stored.grade || '未评级',
            ratingReason: lead.ratingReason || stored.reason,
            facts,
            assessment: {
              id: stored.id,
              entityType: stored.entityType,
              ruleVersion: stored.ruleVersion,
              evaluatedAt: stored.evaluatedAt,
              score: stored.score,
              grade: stored.grade,
              status: stored.status,
              complete: stored.complete,
              matchLevel: stored.matchLevel,
              prioritySignals: stored.prioritySignals,
              product: stored.product,
              direction: stored.direction,
              supplyOpportunity: stored.supplyOpportunity,
              opportunities: stored.opportunities.map((o) => ({
                direction: o.direction,
                product: o.product,
                relationship: o.relationship,
                ...(o.relationship === 'potential_input'
                  ? {
                      basisProduct: o.product,
                      targetProduct:
                        stored.target?.product || stored.supplyOpportunity?.targetProduct,
                    }
                  : {}),
                grade: o.grade,
                status: o.status,
                matchLevel: o.matchLevel,
                prioritySignals: o.prioritySignals,
                facts: (o.facts || []).map(factSummary),
                dimensions: dimensionSummary(o.dimensions),
                missing: o.missing || [],
              })),
              evidenceReason: formatAssessmentEvidence(stored),
              incompleteReason: stored.incompleteReason,
              missing: stored.missing,
              dimensions: dimensionSummary(stored.dimensions),
            },
          },
          this.supplements.confirmations(lead.id, lead.website),
        );
      }),
    };
  }
  updateContacts(id, input) {
    return updateLeadContacts({ feishu: this.feishu, store: this.store, id, input });
  }
  supplementRecord(id, input, key, business) {
    return saveLeadSupplement({ engine: this, id, input, key, business });
  }
  async pendingSupplement(id) {
    const pending = this.supplements.pending(id);
    if (!pending) return { pending: null };
    const record = await this.feishu.record(id);
    if (domainKey(customerWebsite(record)) !== domainKey(pending.website)) {
      this.supplements.supersede(pending);
      return { pending: null };
    }
    return { pending: { input: pending.input, key: pending.key } };
  }
  async assessRecord(recordId, body, operationId) {
    const definitions = await this.feishu.fields();
    for (const [name, type] of [
      ['用户评级', 3],
      ['最近研究时间', 5],
    ])
      if (
        !definitions.some(
          (field) =>
            field.field_name === resolveCustomerField(definitions, name) && field.type === type,
        )
      )
        throw Object.assign(new Error('请先完成T2评分字段配置：' + name), { status: 503 });
    const record = await this.feishu.record(recordId);
    const countryValue = body.country || fieldText(fieldValue(record.fields, '国家'));
    const country = countryFor(countryValue)?.name;
    if (!country)
      throw Object.assign(new Error('请在研究评级表单中选择已支持的企业国家'), { status: 400 });
    const product =
      body.product ||
      fieldText(fieldValue(record.fields, '相关产品'))
        .split('\n')
        .filter(Boolean)
        .slice(0, 4)
        .join(', ');
    if (!product) throw Object.assign(new Error('请填写本次评价的具体产品'), { status: 400 });
    const input = validateTarget({
      country,
      region: '',
      product,
      customer_type: '',
      customer_profile: 'all',
      acquisition_channel: 'tavily_web',
    });
    const source_url = customerWebsite(record);
    return this.research(input, {
      source_url,
      operation_id: operationId,
      target_record_id: recordId,
    });
  }
  assessmentHistory(recordId) {
    const assessment = this.assessments.latest(recordId);
    // Keep the established read route compatible while returning only current data.
    return { assessment, assessments: assessment ? [assessment] : [] };
  }
  ensureConfigured() {
    const config = acquisitionConfig(this.env);
    if (!config.nativeReady)
      throw Object.assign(new Error('后端直连配置缺失：' + config.missing.join('、')), {
        status: 503,
      });
  }
  directoryFor(input, country, metrics) {
    return nextDirectory(this.directories, input, country, metrics);
  }
  async generateSearchQueries(
    input,
    {
      operationId,
      jobId,
      resourceBudget,
      feedback,
      history,
      historicalQueries = [],
      limit = 6,
      isMaintaining = () => false,
    },
  ) {
    const target = validateTarget(input);
    if (!operationId || target.country === WORLDWIDE_COUNTRY) return { queries: [] };
    const model = this.providers.model;
    if (isMaintaining()) return { queries: [], deferred: true };
    const existing = this.store.get(operationId);
    const conditions = exclusionConditionsKey(target);
    if (
      existing &&
      (existing.scope !== this.store.scope || existing.input.generation !== conditions)
    )
      throw conflict('搜索词生成编号与获客条件不匹配');
    if (existing?.state === 'completed') return existing.output;
    const languages =
      existing?.input.languages ||
      marketSearchLanguages(target.country, this.store.marketWebsiteLanguages(target.country));
    const reusable = existing
      ? existing.input.reusable || []
      : historicalQueries
          .filter(({ language }) => languages.includes(language))
          .sort((a, b) => languages.indexOf(a.language) - languages.indexOf(b.language))
          .slice(0, limit);
    const enoughReusable =
      reusable.length >= limit &&
      languages
        .filter((language, index) => index === 0 || language !== 'en')
        .every((language) => reusable.some((query) => query.language === language));
    if (!model) {
      const requests = existing ? paidRequestSummaries(existing) : [];
      return requests.some(({ status }) => ['unknown', 'pending'].includes(status))
        ? {
            operationId,
            queries: reusable,
            requests,
            usage: existing.research_usage,
            pending: true,
          }
        : { queries: reusable };
    }
    if (!existing && enoughReusable) return { queries: reusable };
    const ceiling = resourceBudget?.limits?.modelCalls;
    const alreadyDispatched = Object.keys(existing?.paid_requests || {}).length > 0;
    // A separate company extraction and product check must still be affordable.
    if (
      !alreadyDispatched &&
      ceiling !== undefined &&
      ceiling - (this.store.resourceUsage(jobId).modelCalls || 0) <= 2
    )
      return { queries: reusable };
    const regions = existing ? existing.input.regions : rewriteRegions(target, feedback);
    const request =
      existing?.input.request ||
      searchQueryRequest(target, { languages, limit, feedback, history, regions });
    const op =
      existing ||
      this.store.begin(operationId, {
        generation: conditions,
        languages,
        limit,
        request,
        reusable,
        regions,
      }).operation;
    if (resourceBudget) op.resourceBudget = resourceBudget;
    op.stage = 'search_query_generation';
    op.research_usage ||= { model_calls: 0, cache_hits: 0, input_chars: 0 };
    const summarize = (queries, pending = false) => {
      const unique = new Map();
      for (const query of [...reusable, ...queries]) {
        const signature = query.query.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
        if (!unique.has(signature)) unique.set(signature, query);
      }
      return {
        operationId,
        queries: [...unique.values()]
          .sort((a, b) => languages.indexOf(a.language) - languages.indexOf(b.language))
          .slice(0, op.input.limit),
        requests: paidRequestSummaries(op),
        usage: op.research_usage,
        ...(pending ? { pending } : {}),
      };
    };
    if (alreadyDispatched && !(await this.reconcilePaidRequests(op))) return summarize([], true);
    if (!alreadyDispatched && isMaintaining()) return { queries: [], deferred: true };
    let queries = [];
    const ask = () =>
      this.paidRequest(
        op,
        'model_search_queries',
        model,
        [model.cacheIdentity, request],
        () => {
          op.research_usage.model_calls++;
          op.research_usage.input_chars += request.messages[1].content.length;
        },
        (requestId) => model.research(request, { requestId }),
      );
    const savedAnswer = () =>
      Object.values(op.paid_requests || {}).find(({ status }) => status === 'completed');
    let response;
    try {
      if (alreadyDispatched) {
        const receipt = savedAnswer();
        if (receipt) {
          response = receipt.response;
          this.settlePaidBudget(op, receipt, response);
        }
      } else response = await ask();
    } catch (error) {
      if (error.paidRequest?.status === 'unknown') {
        if (!(await this.reconcilePaidRequests(op))) return summarize([], true);
        response = savedAnswer()?.response;
      } else if (!error.paidRequest && !isAcquisitionResourceBudget(error)) throw error;
    }
    if (response) {
      try {
        queries = validatedSearchQueries(target, readResearchJson(response), {
          languages,
          limit: op.input.limit,
          regions,
        });
      } catch {
        // An incomplete or invalid model answer falls back to the existing plan.
      }
    }
    return this.store.complete(op, summarize(queries)).output;
  }
  async discover(
    input,
    search,
    seen = [],
    {
      admissionVersion = this.admissionVersion,
      identityVersion,
      discoveryRequestId,
      exhaustedProviders = new Set(),
      platformFilters,
      workflowVersion,
      resourceBudget,
    } = {},
  ) {
    input = { ...input, ...validateTarget(input) };
    const conditionsKey = exclusionConditionsKey(input);
    this.store.backfillExclusions();
    const markets =
      input.country === WORLDWIDE_COUNTRY
        ? worldwideAcquisitionCountryNames
        : input.market_countries;
    if (
      (search?.country || input.country === WORLDWIDE_COUNTRY) &&
      !markets.includes(search?.country)
    )
      throw Object.assign(new Error('搜索国家不在当前支持的市场范围内'), { status: 400 });
    this.ensureConfigured();
    const filteredSources = [];
    const retainSource = (url, forWebsite = false) => {
      if (!configuredPlatformMatch(url, platformFilters, forWebsite)) return true;
      filteredSources.push({ url, reason: configuredPlatformReason });
      return false;
    };
    if (search.directory_id) {
      const found = readDirectory(this.directories, search);
      found.candidates = found.candidates.filter(({ source_url }) =>
        retainSource(source_url, true),
      );
      if (isSubjectEvidenceWorkflow(workflowVersion)) {
        for (const { name, directory_id } of found.review_candidates) {
          found.candidates.push({ name, directory_name: name, directory_id, source_title: name });
        }
        found.review_candidates = [];
      }
      return { ...found, filtered_sources: filteredSources };
    }
    const byUrl = identityVersion === acquisitionIdentityVersion;
    const known = byUrl
      ? []
      : (await this.feishu.records()).map((r) => domainKey(customerWebsite(r))).filter(Boolean);
    const recent = new Set(seen);
    const excluded = [...new Set(known.filter((domain) => !recent.has(domain))), ...recent];
    const query = search.query.slice(0, 395);
    const request = {
      query,
      search_depth: 'basic',
      max_results: isSocialSearch(search) ? 10 : 20,
      include_answer: false,
      include_raw_content: false,
      auto_parameters: false,
      exclude_domains: byUrl ? [] : excluded.slice(-150),
    };
    const { anySearch, web } = this.providers;
    const op = discoveryRequestId && this.store.begin(discoveryRequestId, { request }).operation;
    if (op && resourceBudget) op.resourceBudget = resourceBudget;
    const firstRequest = Object.values(op?.paid_requests || {})[0];
    const useAnySearch = firstRequest
      ? firstRequest.provider === 'anysearch'
      : !exhaustedProviders.has('anysearch') && web.provider === 'deepseek' && anySearch;
    let provider = useAnySearch ? anySearch : web;
    const send = (service) =>
      op
        ? this.paidRequest(op, 'web_search', service, request, null, (id) =>
            service.search(request, { requestId: id }),
          )
        : service.search(request);
    let data;
    try {
      if (this.providers.webConnections?.some(({ connectionId }) => connectionId)) {
        ({ response: data, provider } = await this.webRequest(op, 'search', request, {
          exhausted: exhaustedProviders,
        }));
      } else
        try {
          data = await send(provider);
        } catch (error) {
          const quotaRejected = error.paidRequest
            ? error.paidRequest.status === 'failed' && error.paidRequest.http_status === 402
            : error.upstreamStatus === 402;
          if (!useAnySearch || web.provider !== 'deepseek' || !quotaRejected) throw error;
          // An earlier unknown request may reconcile after the fallback also ran out.
          // Replay its saved response if present, but do not buy a new fallback request.
          if (
            exhaustedProviders.has(web.provider) &&
            !Object.values(op?.paid_requests || {}).some((entry) => entry.provider === web.provider)
          )
            throw error;
          provider = web;
          data = await send(provider);
        }
    } catch (error) {
      if (op && error.paidRequest) error.paidRequests = paidRequestSummaries(op);
      throw error;
    }
    const results = data.results.filter((row) => retainSource(row?.url));
    const socialResults =
      byUrl && admissionVersion === websiteAdmissionVersion
        ? new Map(
            results.flatMap((result) => {
              const post = socialPermalink(result?.url);
              const profile =
                socialCompanyProfile(result?.url) ||
                (search.source_kind === 'social_profile' && socialCompanyProfileForPost(post));
              if (profile) return [[result, { source: profile, discover: discoverSocialProfile }]];
              return post ? [[result, { source: post, discover: discoverSocialPost }]] : [];
            }),
          )
        : new Map();
    const websites = results.filter((row) => !socialResults.has(row));
    const selected = isSubjectEvidenceWorkflow(workflowVersion)
      ? selectSubjectCandidates(websites, {
          seen: excluded,
          classifySource: companyWebsiteSource,
          profileWebsite,
          retainWebsite: (url) => retainSource(url, true),
        })
      : selectWebsiteCandidates(
          websites,
          excluded,
          20,
          byUrl,
          admissionVersion === websiteAdmissionVersion,
          input.country === 'United States' &&
            byUrl &&
            admissionVersion === websiteAdmissionVersion,
          (url) => retainSource(url, true),
        );
    selected.filtered_sources.push(...filteredSources);
    if (socialResults.size) {
      selected.review_candidates = [];
      const visited = new Set(seen);
      const lookups = new Map();
      const lookup = async (account) => {
        if (lookups.has(account)) return lookups.get(account);
        const body = {
          ...request,
          query: `"${account}" ${search.country} official website`,
          max_results: 3,
        };
        try {
          const found = op
            ? await this.paidRequest(
                op,
                'web_search',
                provider,
                body,
                null,
                (id) => provider.search(body, { requestId: id }),
                account,
              )
            : await provider.search(body);
          lookups.set(account, found);
          return found;
        } catch (error) {
          // Keep the original post reviewable even when its optional website lookup fails.
          if (!error.paidRequest && !error.status) throw error;
          const empty = { results: [] };
          lookups.set(account, empty);
          return empty;
        }
      };
      for (const [result, { source, discover }] of [...socialResults].slice(
        0,
        request.max_results,
      )) {
        if (visited.has(source.url)) continue;
        visited.add(source.url);
        const found = await discover(result, source, {
          readPage: this.readPage,
          fetchImpl: this.fetch,
          qualify: (url) =>
            !configuredPlatformMatch(url, platformFilters, true) && companyWebsiteSourceUrl(url),
          lookup,
        });
        if (found.candidate) selected.candidates.push(found.candidate);
        else selected.review_candidates.push(found.review);
      }
      if (lookups.size) {
        const usages = [data, ...lookups.values()].map((r) => r.usage?.credits);
        data = {
          ...data,
          usage: usages.every(Number.isFinite)
            ? { credits: usages.reduce((a, b) => a + b, 0) }
            : undefined,
        };
      }
    }
    selected.candidates = selected.candidates.filter((candidate) => {
      const prior =
        admissionVersion === 'legacy' && this.store.exclusion(conditionsKey, candidate.source_url);
      if (!prior) return true;
      selected.filtered_sources.push({
        url: candidate.source_url,
        reason: `历史排除：${prior.reason}`,
        operation_id: prior.operation_id,
      });
      return false;
    });
    const result = {
      ...selected,
      stage: 'select',
      source: provider.provider,
      paid_requests: op ? paidRequestSummaries(op) : undefined,
      usage: data.usage,
    };
    return result;
  }
  async collect(
    sourceUrl,
    {
      unified = false,
      now,
      refresh = false,
      previousAttempts = [],
      restoring = false,
      onAttempt,
      onCollectionQueue,
      evidenceUrl,
      verifiedPage,
      target,
      subjectFlow = false,
      orchestrated = false,
      allowFallback = false,
      preferAdvanced = false,
      onRelatedWebsite,
      archiveName,
      op,
      operationId,
      signal,
      readDirect = (url, abort) => this.readPage(url, abort),
      isMaintaining = () => false,
      check = () => {},
    } = {},
  ) {
    const initial = websiteUrl(sourceUrl);
    if (!initial) throw new Error('官网地址无效，仅接受公网 HTTPS 企业网站');
    if (unified)
      await this.store.maintainPageSnapshots({
        isMaintaining: () => isMaintaining() || signal?.aborted === true,
      });
    const domain = domainKey(initial.href),
      pages = [],
      failures = new Set(),
      researchPages = new Map();
    const regionPath = unified ? websiteRegionPath(initial.href, subjectFlow) : undefined;
    const siteEntrance = initial.origin + (regionPath || '') + '/';
    const queue = [
        ...new Set([
          ...(subjectFlow ? [siteEntrance] : []),
          initial.href,
          ...(domainKey(evidenceUrl) === domain ? [evidenceUrl] : []),
        ]),
      ],
      planned = new Set(queue),
      visited = new Set();
    const webUsage = webUsageCounter('extract');
    const collection_attempts = [];
    const blocked = new Set();
    const diskDeferred = new Set();
    const browserVisited = new Set();
    const fallbackEligible = new Set();
    const archiveVisited = new Set();
    const archiveEnabled = unified && allowFallback && this.readWebsiteArchive;
    const anySearchEnabled = unified && allowFallback && this.readAnySearchEvidence;
    const fallbackMethod = (method) => method === 'archive' || method === 'anysearch';
    const validFallback = (attempt) =>
      (attempt.method !== 'external' || !humanVerificationPage(attempt.content || '')) &&
      (attempt.method !== 'anysearch' || anySearchEnabled) &&
      (attempt.method !== 'archive' ||
        (archiveEnabled && isRecentWebsiteArchive(attempt.archive?.captured_at, now)));
    const resolved = new Set();
    const matchedPages = new Set();
    const evidenceRegion = (url) => {
      const region = regionPath && websiteRegionPath(url, subjectFlow);
      return !region || region === regionPath;
    };
    const evidencePlan =
      orchestrated &&
      createAcquisitionEvidencePlan({
        seeds: queue,
        includes: (url) => domainKey(url) === domain && evidenceRegion(url),
        matchedPages,
      });
    const retainedUrls =
      evidencePlan && !refresh ? this.store.retainedAuthorityPageUrls(initial.href, { now }) : [];
    const enqueue = (url, content) => {
      const candidates = planWebsitePages(url, content, {
        includeProducts: unified,
        includeServiceDetails: subjectFlow,
        includeLanguageRegion: subjectFlow,
        target,
        matchedPages,
        regionPath,
        allEvidenceRoles: Boolean(evidencePlan),
      });
      if (evidencePlan) return evidencePlan.offer(candidates);
      if (unified) {
        const priority = (next) =>
          next === initial.href || next === evidenceUrl
            ? 9
            : websitePagePriority(next, true, matchedPages, regionPath);
        const pending = [...new Set([...queue, ...candidates])]
          .filter((next) => !visited.has(next) && !resolved.has(next))
          .sort((a, b) => priority(b) - priority(a));
        queue.splice(0, queue.length, ...pending.slice(0, Math.max(0, 5 - visited.size)));
        return;
      }
      for (const next of candidates) {
        if (planned.size >= 5) break;
        if (!planned.has(next)) {
          planned.add(next);
          queue.push(next);
        }
      }
    };
    let browsesProfiles = false,
      publishesListings = false,
      managesCandidateProfile = false;
    const isBusinessDirectory = () =>
      browsesProfiles && (publishesListings || managesCandidateProfile);
    const addPage = (url, content, snapshotId, requestedUrl = url, fromFallback = false) => {
      // Keep complete HTML for independent contact/metadata extraction, even on shells.
      pages.push({ url, content, fromFallback });
      if (unified) resolved.add(url);
      if (!fromFallback) enqueue(url, content);
      const text = researchPageText(content, content.length);
      if (!hasUsableResearchText(text, content)) return false;
      const custody = businessDirectoryEvidence(text);
      if (requestedUrl === initial.href) managesCandidateProfile ||= custody.manageProfile;
      // The candidate's description can be supplied by a listed business.
      if (requestedUrl !== initial.href || new URL(url).pathname === '/') {
        browsesProfiles ||= custody.browseProfiles;
        publishesListings ||= custody.publishListings;
      }
      if (unified) {
        const page = researchPages.get(url) || {
          source_url: url,
          text: '',
          selected: [],
          origins: [],
        };
        const selected = selectAcquisitionEvidence(url, content).text;
        if (!page.selected.includes(selected)) {
          page.text += text;
          page.selected.push(selected);
          page.origins.push({ text, snapshotId, fromFallback });
        }
        researchPages.set(url, page);
      } else researchPages.set(url, { source_url: url, text });
      return true;
    };
    const retain = ({ content, raw_content, links, ...attempt }, reused = false) => {
      if (reused && operationId) this.store.referencePageSnapshot(operationId, attempt.snapshot_id);
      if (attempt.status === 'ok' && evidenceRegion(attempt.final_url)) {
        if (attempt.reason === 'contact_supplement') {
          pages.push({
            url: attempt.final_url,
            content: raw_content || content,
            contactOnly: true,
          });
        } else {
          addPage(
            attempt.final_url,
            content,
            attempt.snapshot_id,
            attempt.requested_url,
            fallbackMethod(attempt.method),
          );
          if (raw_content && raw_content !== content)
            pages.push({
              url: attempt.final_url,
              content: raw_content,
              fromFallback: fallbackMethod(attempt.method),
            });
          if (links?.length)
            enqueue(attempt.final_url, links.map((url) => `[](${url})`).join('\n'));
        }
      }
      const trace = {
        ...attempt,
        evidence_version: acquisitionEvidenceVersion,
        reused,
      };
      collection_attempts.push(trace);
      evidencePlan && evidencePlan.observe(trace);
      onAttempt?.(trace);
    };
    const attempted = { basic: new Set(), advanced: new Set() };
    const pinned =
      restoring && operationId
        ? new Map(
            this.store.referencedPageSnapshots(operationId).map((page) => [page.snapshot_id, page]),
          )
        : new Map();
    for (const attempt of previousAttempts) {
      if (fallbackMethod(attempt.method) && attempt.status === 'ok' && !validFallback(attempt))
        continue;
      const stored =
        pinned.get(attempt.snapshot_id) ||
        this.store.snapshotById(attempt.snapshot_id, { verify: true });
      pinned.delete(attempt.snapshot_id);
      if (
        stored?.status === 'ok' &&
        validFallback(stored) &&
        domainKey(stored.final_url) === domain &&
        evidenceRegion(stored.final_url)
      ) {
        if (attempt.reason !== 'contact_supplement') visited.add(stored.requested_url);
        retain({ ...stored, reason: attempt.reason }, true);
      } else {
        collection_attempts.push(attempt);
        evidencePlan && evidencePlan.observe(attempt);
      }
      if (attempt.reason === 'contact_supplement') continue;
      if (
        attempt.method === 'node' &&
        attempt.requested_url === attempt.final_url &&
        (attempt.status === 'timeout' ||
          (attempt.status === 'blocked' && attempt.http_status === 403))
      )
        fallbackEligible.add(attempt.requested_url);
      if (
        attempt.method === 'archive' &&
        attempt.status === 'ok' &&
        stored &&
        validFallback(stored)
      )
        archiveVisited.add(attempt.requested_url);
      if (attempt.method === 'scrapling' && attempt.status !== 'deferred')
        browserVisited.add(attempt.requested_url);
      if (attempt.status === 'blocked') {
        blocked.add(attempt.requested_url);
        visited.add(attempt.requested_url);
      }
      if (
        evidencePlan &&
        attempt.method === 'node' &&
        ['failed', 'empty', 'timeout'].includes(attempt.status)
      ) {
        visited.add(attempt.requested_url);
        failures.add(attempt.requested_url);
      }
      if (attempt.extract_depth) attempted[attempt.extract_depth]?.add(attempt.requested_url);
    }
    for (const page of pinned.values()) {
      if (
        !validFallback(page) ||
        domainKey(page.final_url) !== domain ||
        !evidenceRegion(page.final_url)
      )
        continue;
      if (
        page.status === 'ok' &&
        evidenceRegion(page.final_url) &&
        page.reason !== 'contact_supplement'
      )
        visited.add(page.requested_url);
      retain(page, true);
    }
    const record = ({
      requested_url,
      final_url,
      method,
      status,
      reason,
      content = '',
      raw_content = content,
      acquired_at = new Date(now ?? Date.now()).toISOString(),
      links,
      versions,
      resource_wait,
      extract_depth,
      failure_reason,
      http_status,
      resources,
      paid_request_id,
      archive,
    }) => {
      const snapshot = this.store.savePageSnapshot(
        {
          requested_url,
          final_url,
          acquired_at,
          method,
          status,
          reason,
          content,
          raw_content,
          content_hash: content ? createHash('sha256').update(content).digest('hex') : null,
          evidence_version: acquisitionEvidenceVersion,
          gaps: status === 'ok' ? [] : ['page_body'],
          ...(links ? { links } : {}),
          ...(versions ? { versions } : {}),
          ...(resource_wait ? { resource_wait } : {}),
          ...(extract_depth ? { extract_depth } : {}),
          ...(failure_reason ? { failure_reason } : {}),
          ...(http_status ? { http_status } : {}),
          ...(resources ? { resources } : {}),
          ...(paid_request_id ? { paid_request_id } : {}),
          ...(archive ? { archive } : {}),
        },
        { operationId },
      );
      retain(snapshot);
      return snapshot.status;
    };
    if (verifiedPage) {
      const text = verifiedPage.text
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
      const status = record({
        requested_url: verifiedPage.requested_url,
        final_url: verifiedPage.url,
        method: 'human_browser',
        reason: 'manual_verification',
        status: 'ok',
        content: '<p>' + text.replaceAll('\n', '</p><p>') + '</p>',
      });
      if (status === 'ok') visited.add(verifiedPage.requested_url);
    }
    // Discover contact/about/service links from complete HTML before limiting AI input.
    const initialBudget = subjectFlow ? 3 : 5;
    let directDeferred;
    const readCached = (original, reason, contactOnly = false, exactAuthority = false) => {
      if (!unified || refresh) return false;
      const cached = this.store
        .pageSnapshots(original, { now })
        .filter(
          (page) =>
            validFallback(page) &&
            (contactOnly || page.reason !== 'contact_supplement') &&
            domainKey(page.final_url) === domain &&
            evidenceRegion(page.final_url) &&
            (!exactAuthority || websiteUrl(page.final_url)?.origin === new URL(original).origin),
        );
      if (!cached.length) return false;
      cached.forEach((page) =>
        retain(contactOnly || reason === 'targeted_search' ? { ...page, reason } : page, true),
      );
      return true;
    };
    const readPlanned = async (
      supplementUrl,
      limit = initialBudget,
      plannedReason = 'initial_read',
      evidenceQueue,
    ) => {
      const contactOnly = Boolean(supplementUrl);
      const pending = contactOnly ? [supplementUrl] : evidenceQueue || queue;
      const reason = contactOnly ? 'contact_supplement' : plannedReason;
      while (pending.length && (contactOnly || visited.size < limit)) {
        check();
        const original = pending.shift();
        if (visited.has(original) || resolved.has(original)) continue;
        if (!contactOnly) visited.add(original);
        if (blocked.has(original)) continue;
        if (evidencePlan && !contactOnly) evidencePlan.visit(original);
        let url = websiteUrl(original),
          content = '',
          status = 'failed';
        let httpStatus, deadline;
        if (readCached(original, reason, contactOnly)) continue;
        if (evidencePlan && (directDeferred || !evidencePlan.canDispatch(original))) continue;
        if (unified && !this.store.canPersistPageBodies()) {
          if (!contactOnly) {
            failures.add(original);
            diskDeferred.add(original);
          }
          record({
            requested_url: original,
            final_url: null,
            method: 'node',
            status: 'deferred',
            reason,
            failure_reason: 'snapshot_capacity',
          });
          continue;
        }
        if (preferAdvanced && !subjectFlow && !contactOnly && !attempted.advanced.has(original)) {
          await extractSelected([original], 'advanced', reason);
          if (researchPages.has(original) || blocked.has(original)) continue;
        }
        try {
          for (let hop = 0; hop < 4; hop++) {
            deadline = AbortSignal.timeout(12000);
            const response = await readDirect(
              url,
              signal ? AbortSignal.any([deadline, signal]) : deadline,
            );
            if (response.redirect) {
              const next = unified
                ? websiteRedirectUrl(response.redirect, url)
                : websiteUrl(response.redirect, url);
              if (!next || domainKey(next.href) !== domain || !evidenceRegion(next.href)) {
                if (unified) {
                  status = 'blocked';
                  blocked.add(original);
                  record({
                    requested_url: original,
                    final_url: next?.href ?? null,
                    method: 'node',
                    status,
                    reason: contactOnly
                      ? reason
                      : next && domainKey(next.href) === domain
                        ? 'other_region_redirect'
                        : 'off_site_redirect',
                  });
                }
                throw new Error('官网跳转到其他域名');
              }
              if (evidencePlan && !evidencePlan.canDispatch(next.href)) {
                status = 'blocked';
                blocked.add(original);
                record({
                  requested_url: original,
                  final_url: next.href,
                  method: 'node',
                  status,
                  reason,
                  failure_reason: 'website_access_stopped',
                });
                break;
              }
              url = next;
            } else {
              httpStatus = response.http_status;
              const verification =
                response.verification_required || humanVerificationPage(response.html || '');
              if (unified && (verification || [401, 403].includes(httpStatus))) {
                if (!contactOnly && (httpStatus === 403 || verification) && url.href === original)
                  fallbackEligible.add(original);
                status = 'blocked';
                blocked.add(original);
                if (!contactOnly) failures.add(original);
                record({
                  requested_url: original,
                  final_url: url.href,
                  method: 'node',
                  status,
                  reason,
                  failure_reason: verification ? 'human_verification' : 'origin_access_denied',
                  http_status: httpStatus,
                });
                if (!contactOnly) enqueue(url.href, '');
                break;
              }
              content = response.html || '';
              status =
                httpStatus >= 400
                  ? 'failed'
                  : (
                        contactOnly
                          ? Boolean(content.trim())
                          : hasUsableResearchText(
                              researchPageText(content, content.length),
                              content,
                            )
                      )
                    ? 'ok'
                    : 'empty';
              break;
            }
          }
          if (!unified && !addPage(url.href, content, undefined, original)) failures.add(original);
        } catch (error) {
          if (evidencePlan && isAcquisitionResourceBudget(error) && error.lane === 'directReads') {
            directDeferred ||= error;
            continue;
          }
          if (evidencePlan && recoverySignal(error)) throw error;
          if (!contactOnly) failures.add(original);
          if (unified && !signal?.aborted && (deadline?.aborted || error.name === 'TimeoutError'))
            status = 'timeout';
          if (unified && error.code === 'WEBSITE_NOT_PUBLIC') {
            status = 'blocked';
            blocked.add(original);
            record({
              requested_url: original,
              final_url: url?.href ?? null,
              method: 'node',
              status,
              reason: contactOnly ? reason : 'non_public_source',
            });
          }
        }
        if (unified && status !== 'blocked') {
          status = record({
            requested_url: original,
            final_url: url?.href ?? null,
            method: 'node',
            status,
            reason,
            content,
            http_status: httpStatus,
            failure_reason: status === 'timeout' ? 'page_timeout' : undefined,
          });
          if (status !== 'ok') {
            if (!contactOnly) {
              if (status === 'timeout' && url.href === original) fallbackEligible.add(original);
              failures.add(original);
              enqueue(url.href, content);
            }
          }
        }
      }
    };
    const rateLimited = (url) =>
      subjectFlow &&
      collection_attempts.some(
        (attempt) => attempt.requested_url === url && attempt.http_status === 429,
      );
    const recoverBrowser = async (original, reason) => {
      check();
      if (
        this.env.ACQUISITION_SCRAPLING_ENABLED !== 'true' ||
        browserVisited.size >= 2 ||
        (blocked.has(original) && !fallbackEligible.has(original)) ||
        browserVisited.has(original) ||
        diskDeferred.has(original) ||
        rateLimited(original) ||
        directDeferred ||
        (evidencePlan && !evidencePlan.canDispatch(original)) ||
        !this.store.canPersistPageBodies()
      )
        return false;
      browserVisited.add(original);
      const jobId = op?.input.item?.job_id;
      const reservation =
        jobId && this.store.reserveBrowser(jobId, domain, op.input.input.target_count || 1);
      if (reservation?.reason) {
        record({
          requested_url: original,
          final_url: null,
          method: 'scrapling',
          status: 'deferred',
          reason,
          failure_reason: reservation.reason,
        });
        return false;
      }
      const started = performance.now();
      const deadline = reservation && AbortSignal.timeout(reservation.remaining);
      const browserSignal =
        deadline && signal ? AbortSignal.any([deadline, signal]) : deadline || signal;
      let result = await this.readScraplingPage(original, {
        reason,
        python: this.env.SCRAPLING_PYTHON,
        signal: browserSignal,
        onQueue: onCollectionQueue && ((state) => onCollectionQueue(state, original)),
      }).catch(() => ({ status: 'failed', failure_reason: 'worker_failed' }));
      if (deadline?.aborted && !signal?.aborted)
        result = { status: 'timeout', failure_reason: 'page_timeout' };
      if (reservation)
        this.store.finishBrowser(
          reservation.id,
          Math.ceil(performance.now() - started),
          result.status,
        );
      const final = websiteUrl(result.final_url);
      const content = typeof result.content === 'string' ? result.content : '';
      const sameSite = final && domainKey(final.href) === domain && evidenceRegion(final.href);
      const status =
        result.status === 'ok'
          ? !sameSite
            ? 'blocked'
            : hasUsableResearchText(researchPageText(content, content.length), content)
              ? 'ok'
              : 'empty'
          : result.status;
      const storedStatus = record({
        ...result,
        requested_url: original,
        final_url: final?.href ?? null,
        method: 'scrapling',
        status,
        reason,
        content: sameSite ? content : '',
        raw_content: sameSite ? result.raw_content : '',
      });
      if (storedStatus === 'ok') failures.delete(original);
      if (storedStatus === 'blocked') blocked.add(original);
      return storedStatus === 'ok';
    };
    const recordExtract = (selected, depth, reason, extracted, failureReason, requestId) => {
      for (const url of selected) {
        const found = (extracted?.results || []).find((page) => websiteUrl(page.url)?.href === url);
        const variants = [found?.raw_content, found?.content].filter(
          (value) => typeof value === 'string',
        );
        const content = variants.find(
          (value) =>
            !humanVerificationPage(value) &&
            hasUsableResearchText(researchPageText(value, value.length), value),
        );
        const verification = !content && variants.some(humanVerificationPage);
        if (verification) {
          blocked.add(url);
          failures.add(url);
        }
        const status = record({
          requested_url: url,
          final_url: found ? url : null,
          method: 'external',
          status: content
            ? 'ok'
            : verification
              ? 'blocked'
              : found
                ? 'empty'
                : failureReason === 'provider_request_unknown'
                  ? 'unknown'
                  : 'failed',
          reason,
          extract_depth: depth,
          failure_reason: verification ? 'human_verification' : failureReason,
          paid_request_id: requestId,
          content: verification ? '' : (content ?? variants[0] ?? ''),
        });
        if (status === 'ok') {
          failures.delete(url);
          if (restoring) visited.add(url);
        }
      }
    };
    if (restoring) {
      for (const entry of Object.values(op.paid_requests || {})) {
        if (
          entry.kind !== 'web_extract' ||
          !entry.source ||
          entry.source.reason === 'regional_operator'
        )
          continue;
        const { urls, extract_depth, reason } = entry.source;
        if (!urls.every((url) => domainKey(url) === domain && evidenceRegion(url))) continue;
        for (const url of urls) attempted[extract_depth].add(url);
        const failure =
          entry.status === 'completed'
            ? undefined
            : entry.status === 'failed'
              ? 'provider_extract_failed'
              : 'provider_request_unknown';
        const missing = urls.filter(
          (url) =>
            !collection_attempts.some(
              (attempt) =>
                attempt.paid_request_id === entry.id &&
                attempt.requested_url === url &&
                (!entry.response || attempt.status !== 'unknown'),
            ),
        );
        if (missing.length)
          recordExtract(missing, extract_depth, reason, entry.response, failure, entry.id);
      }
    }
    const extractSelected = async (selected, depth, reason) => {
      check();
      if (op && selected.length > 1 && this.webExtractionNeedsSingleUrl()) {
        for (const url of selected) await extractSelected([url], depth, reason);
        return;
      }
      for (const url of selected) attempted[depth].add(url);
      if (unified && !this.store.canPersistPageBodies()) return;
      let extracted;
      let failureReason;
      let requestId;
      try {
        const request = {
          urls: selected,
          extract_depth: depth,
          format: 'markdown',
        };
        if (op) {
          ({ response: extracted } = await this.webRequest(op, 'extract', request, {
            onSend: (id) => {
              requestId = id;
            },
            source: { urls: selected, extract_depth: depth, reason },
          }));
        } else {
          webUsage.start();
          ({ response: extracted } = await this.webRequest(null, 'extract', request));
          webUsage.observe(extracted);
        }
      } catch (error) {
        // A lost extraction receipt stays reserved. Independently usable site
        // captures may still settle this candidate without replaying the request.
        if (evidencePlan && recoverySignal(error) && error.code !== 'ACQUISITION_PAID_UNKNOWN')
          throw error;
        failureReason =
          error.code === 'ACQUISITION_PAID_UNKNOWN'
            ? 'provider_request_unknown'
            : 'provider_extract_failed';
        extracted = { results: [] };
      }
      if (unified) {
        recordExtract(selected, depth, reason, extracted, failureReason, requestId);
      } else
        for (const p of extracted?.results || []) {
          const url = websiteUrl(p?.url);
          if (
            !url ||
            domainKey(url.href) !== domain ||
            !selected.includes(url.href) ||
            !planned.has(url.href)
          )
            continue;
          for (const content of [p.raw_content, p.content]) {
            if (typeof content !== 'string') continue;
            if (addPage(url.href, content)) {
              failures.delete(url.href);
              break;
            }
          }
        }
    };
    const canExtract = (url) =>
      !blocked.has(url) &&
      !diskDeferred.has(url) &&
      !rateLimited(url) &&
      !directDeferred &&
      (!evidencePlan || evidencePlan.canDispatch(url)) &&
      (!subjectFlow || (!attempted.advanced.has(url) && !attempted.basic.has(url)));
    const extractMissing = async (urls, reason) => {
      if (!subjectFlow || this.providers.web.provider !== 'tavily') return;
      const missing = [...urls].filter((url) => failures.has(url) && canExtract(url)).slice(0, 2);
      if (missing.length) await extractSelected(missing, 'advanced', reason);
    };
    const readEvidence = async (gap, limit, reason, { includeSeeds = false, searchUrls } = {}) => {
      const selected = [];
      const hasAvailablePage = (url) => !visited.has(url) && !resolved.has(url);
      const cached = evidencePlan.rank(gap, {
        urls: retainedUrls,
        includeSeeds,
        available: hasAvailablePage,
      });
      for (const url of cached) {
        if (!readCached(url, reason, false, true)) continue;
        evidencePlan.visit(url);
        visited.add(url);
        selected.push(url);
        if (selected.length >= limit) return selected;
      }
      let remaining = limit - selected.length;
      while (remaining > 0) {
        const [url] = evidencePlan.rank(gap, {
          includeSeeds,
          ...(searchUrls ? { urls: searchUrls, allowUnclassified: true } : {}),
          available: (candidate) =>
            !directDeferred && hasAvailablePage(candidate) && evidencePlan.canDispatch(candidate),
        });
        if (!url) break;
        selected.push(url);
        await readPlanned(undefined, visited.size + 1, reason, [url]);
        remaining--;
      }
      return selected;
    };
    if (evidencePlan) {
      const remaining = initialBudget - visited.size;
      if (remaining > 0)
        await readEvidence('missing_page_body', remaining, 'initial_read', {
          includeSeeds: true,
        });
    } else await readPlanned();
    if (!evidencePlan || !researchPages.size)
      await extractMissing(failures, 'initial_missing_body');
    check();
    const fallbackTargets = [...fallbackEligible].filter(
      (url) => !diskDeferred.has(url) && evidenceRegion(url),
    );
    if (
      anySearchEnabled &&
      fallbackTargets.length &&
      !researchPages.size &&
      !directDeferred &&
      this.store.canPersistPageBodies()
    ) {
      const deadline = AbortSignal.timeout(15_000);
      const anySearchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const liveTargets = evidencePlan
        ? fallbackTargets.filter((url) => evidencePlan.canDispatch(url))
        : fallbackTargets;
      const entries = liveTargets.length
        ? await this.readAnySearchEvidence(liveTargets, { signal: anySearchSignal })
        : [];
      check();
      for (const entry of entries) {
        if (
          domainKey(entry.url) !== domain ||
          !evidenceRegion(entry.url) ||
          (blocked.has(entry.url) && !fallbackEligible.has(entry.url))
        )
          continue;
        const { content = '' } = entry;
        const success =
          entry.status === 'ok' &&
          hasUsableResearchText(researchPageText(content, content.length), content);
        const status = record({
          requested_url: entry.url,
          final_url: success ? entry.url : null,
          method: 'anysearch',
          status: success ? 'ok' : entry.status === 'ok' ? 'empty' : entry.status,
          reason: 'anysearch_after_live_failure',
          failure_reason: success ? undefined : entry.failure_reason,
          content: success ? content : '',
        });
        if (status === 'ok') failures.delete(entry.url);
      }
    }
    // Look up prior public captures only after an observable live transport failure.
    if (
      archiveEnabled &&
      !researchPages.size &&
      !directDeferred &&
      this.store.canPersistPageBodies()
    ) {
      const targets = fallbackTargets;
      const archiveLimit = AbortSignal.timeout(18_000);
      const archiveSignal = signal ? AbortSignal.any([signal, archiveLimit]) : archiveLimit;
      const attemptArchive = async (url) => {
        if (
          archiveVisited.has(url) ||
          !evidenceRegion(url) ||
          (blocked.has(url) && !fallbackEligible.has(url)) ||
          archiveSignal.aborted
        )
          return;
        archiveVisited.add(url);
        const archived = await this.readWebsiteArchive(url, { now, signal: archiveSignal });
        check();
        const { content = '', archive } = archived;
        const success =
          archived.status === 'ok' &&
          isRecentWebsiteArchive(archive?.captured_at, now) &&
          hasUsableResearchText(researchPageText(content, content.length), content);
        const status = record({
          requested_url: url,
          final_url: success ? url : null,
          method: 'archive',
          status: success ? 'ok' : archived.status === 'ok' ? 'empty' : archived.status,
          reason: 'archive_after_live_failure',
          failure_reason: success ? undefined : archived.failure_reason,
          archive: success ? archive : undefined,
          content: success ? content : '',
        });
        if (status === 'ok') {
          failures.delete(url);
          return commercialArchiveLink(url, content, [...visited, ...archiveVisited]);
        }
      };
      const linked = await Promise.all(targets.slice(0, 2).map(attemptArchive));
      // The company's own navigation can point to its commercial business from a home capture.
      const supplementary = linked.find(Boolean);
      if (supplementary && researchPages.size < 2) await attemptArchive(supplementary);
    }
    check();
    const onlyFallbackPages = () =>
      researchPages.size > 0 &&
      collection_attempts.some(({ status }) => status === 'ok') &&
      collection_attempts
        .filter(({ status, reason }) => status === 'ok' && reason !== 'contact_supplement')
        .every(({ method }) => fallbackMethod(method));
    // Supplement failed or dynamically rendered pages, bounded to the same five URLs.
    while (
      !isBusinessDirectory() &&
      !onlyFallbackPages() &&
      (!evidencePlan || !researchPages.size)
    ) {
      if (unified) {
        for (const original of failures) {
          if (researchPages.size && /(?:^|\/)contact(?:-us)?\/?$/i.test(new URL(original).pathname))
            continue;
          if ((await recoverBrowser(original, 'missing_page_body')) && evidencePlan) break;
        }
        if (evidencePlan && researchPages.size) break;
        if (!evidencePlan && queue.length && visited.size < initialBudget) {
          await readPlanned();
          continue;
        }
      }
      if (preferAdvanced) break;
      const recoverable = [...failures].filter(canExtract);
      const depth = (
        !unified && this.providers.web.provider !== 'deepseek' ? ['basic', 'advanced'] : ['basic']
      ).find((level) => recoverable.some((url) => !attempted[level].has(url)));
      if (!depth) break;
      const selected = recoverable.filter((url) => !attempted[depth].has(url));
      await extractSelected(selected, depth, 'missing_page_body');
      await readPlanned();
    }
    check();
    const recoverEvidenceBodies = async (urls, reason) => {
      for (const url of urls) {
        if (failures.has(url) && (await recoverBrowser(url, reason))) return;
      }
      await extractMissing(urls, reason);
    };
    const searchPages = async (reason, ownerHints) => {
      const web = this.providers.web;
      if (!this.store.canPersistPageBodies()) return [];
      const terms = {
        missing_operating_evidence:
          'company about manufacturer made to measure blinds shutters curtains products',
        missing_company_identity: 'about company locations showroom legal registered office',
        missing_archive_identity: 'terms conditions trading as legal company business registration',
        missing_market_evidence: 'contact locations where we operate registered address',
        missing_page_body: 'company about manufacturer blinds shutters curtains products',
      };
      if (evidencePlan && !ownerHints) {
        const prior = collection_attempts.length;
        const found = () =>
          collection_attempts.slice(prior).some((attempt) => attempt.status === 'ok');
        const local = await readEvidence(reason, 2, 'targeted_search');
        if (found()) return local;
        if (directDeferred || !evidencePlan.canProbeAuthority(initial.href)) return [];
        const pending = evidencePlan
          .rank(reason, {
            urls: [...failures, ...local],
            includeVisited: true,
            available: (url) => evidencePlan.canDispatch(url),
          })
          .slice(0, 2);
        await recoverEvidenceBodies(pending, 'targeted_search');
        if (found()) return local;
      }
      const rank = (url) => {
        const path = new URL(url).pathname;
        if (reason === 'missing_company_identity')
          return /about|company|terms|legal|impressum|locations|showroom/.test(path) ? 2 : 0;
        if (reason === 'missing_market_evidence')
          return /contact|locations|showrooms|stores|terms/.test(path) ? 2 : 0;
        if (subjectFlow) return websiteOperatingPagePriority(url, matchedPages);
        return /\/(?:news|blog|local)\//.test(path)
          ? -2
          : /manufactur|\/(?:cat|collections?|products?)\/|about|product-range/.test(path)
            ? 2
            : 0;
      };
      const readSuggestions = async (urls) => {
        const savedQueue = subjectFlow ? [...queue] : [];
        for (const url of urls) planned.add(url);
        for (const url of urls) {
          if (visited.has(url)) continue;
          queue.splice(0, queue.length, url);
          await readPlanned(undefined, visited.size + 1, 'targeted_search');
          if (subjectFlow) savedQueue.push(...queue);
        }
        queue.splice(0, queue.length, ...new Set(savedQueue.filter((url) => !visited.has(url))));
        await extractMissing(urls, 'targeted_search');
      };
      if (subjectFlow && !evidencePlan && !ownerHints) {
        const linked = queue
          .filter((url) => !visited.has(url) && rank(url) > 0)
          .sort((a, b) => rank(b) - rank(a))
          .slice(0, 2);
        if (linked.length) {
          await readSuggestions(linked);
          if (linked.some((url) => researchPages.has(url))) return linked;
        }
      }
      if (!web.search) return [];
      const query = ownerHints
        ? '"' +
          initial.hostname.replace(/^www\./, '') +
          '" ' +
          ownerHints.join(' ') +
          ' official brand corporate owner group company'
        : 'site:' +
          domain +
          (regionPath || '') +
          ' ' +
          (reason === 'missing_company_identity' && archiveName ? '"' + archiveName + '" ' : '') +
          (evidencePlan ? evidencePlan.searchTerms(reason) : terms[reason]);
      const request = { query, search_depth: 'advanced', max_results: 8 };
      let response;
      try {
        ({ response } = await this.webRequest(op, 'search', request));
      } catch (error) {
        if (evidencePlan && recoverySignal(error)) throw error;
        check();
        return [];
      }
      const results = response.results || [];
      if (evidencePlan && ownerHints) {
        const identities = new Set(ownerHints.map(subjectName));
        return [
          ...new Set(
            results.flatMap(({ url, title, content, raw_content }) => {
              const excerpt = [content, raw_content].filter(Boolean).join('\n');
              const site = companyWebsiteSourceUrl(url, { title, text: excerpt });
              const host = domainKey(site?.href);
              if (!site || host === domain) return [];
              if (
                identities.has(subjectName(host.split('.')[0])) ||
                ownedWebsiteLink({ final_url: site.href, content: excerpt }, domain)
              )
                return [site.href];
              return [];
            }),
          ),
        ];
      }
      const urls = [...new Set(results.map(({ url }) => websiteUrl(url)?.href))].filter(
        (url) => url && companyWebsiteSourceUrl(url),
      );
      if (ownerHints) return urls.filter((url) => domainKey(url) !== domain);
      if (evidencePlan) {
        const sameSite = urls.filter((url) => domainKey(url) === domain && evidenceRegion(url));
        evidencePlan.offer(sameSite);
        const selected = await readEvidence(reason, 2, 'targeted_search', { searchUrls: sameSite });
        await recoverEvidenceBodies(selected, 'targeted_search');
        return selected;
      }
      const newPages = urls
        .filter(
          (url) =>
            domainKey(url) === domain &&
            evidenceRegion(url) &&
            !visited.has(url) &&
            !resolved.has(url),
        )
        .sort((a, b) => rank(b) - rank(a))
        .slice(0, subjectFlow ? 2 : 3);
      if (newPages.length) await readSuggestions(newPages);
      return newPages;
    };
    if (!researchPages.size && preferAdvanced && (allowFallback || onRelatedWebsite)) {
      await searchPages('missing_page_body');
      if (!researchPages.size && onRelatedWebsite && !directDeferred) {
        const hints = onRelatedWebsite.hints().filter((name) => subjectName(name));
        // An archived name can suggest an address. Only verified ownership on the other site accepts it.
        const guessed = (evidencePlan ? [] : hints)
          .slice(0, 1)
          .map(subjectName)
          .filter((slug) => /^[a-z][a-z0-9]{5,62}$/.test(slug))
          .map((slug) => 'https://www.' + slug + '.com/');
        const alternatives = [
          ...new Set([
            ...guessed,
            ...(evidencePlan && !hints.length ? [] : await searchPages('missing_page_body', hints)),
          ]),
        ].filter((url) => domainKey(url) !== domain);
        for (const url of alternatives.slice(0, 3)) {
          const related = await onRelatedWebsite.read(url, domain);
          if (related) return related;
        }
      }
    }
    if (!researchPages.size && directDeferred) throw directDeferred;
    if (!researchPages.size)
      throw Object.assign(
        new Error(
          collection_attempts.some((a) => a.failure_reason === 'human_verification')
            ? '官网要求人机验证，等待人工打开验证网页'
            : evidencePlan &&
                !evidencePlan.canProbeAuthority(initial.href) &&
                collection_attempts.some((a) => [401, 403].includes(a.http_status))
              ? '官网多个入口明确拒绝访问，已结束实时探查；尚无可核对的留存正文'
              : '官网页面均未取得有效正文，采集未完成，未调用模型或写入',
        ),
        {
          web_usage: op?.web_usage || webUsage.snapshot(),
          collection_attempts,
          incomplete_urls: [...failures],
        },
      );
    // 采集阶段按规则补抓产品/分类页：仅在全部窗饰业务范围，从首页导航/链接里
    // 挑出产品类链接，复用既有读取流程补抓最多 N 页并纳入研究输入，供模型提取产品事实。
    if (isAllProductScope(target)) {
      const homeEntry = pages.find((entry) => !entry.contactOnly && entry.content);
      if (homeEntry) {
        const budget = Math.max(0, initialBudget - visited.size);
        if (budget > 0) {
          const productPages = planProductPages(homeEntry.url, homeEntry.content, {
            limit: PRODUCT_PAGE_COLLECTION_LIMIT,
          })
            .filter((url) => !visited.has(url) && !resolved.has(url))
            .slice(0, budget);
          if (productPages.length)
            await readPlanned(
              undefined,
              visited.size + productPages.length,
              'product_page',
              productPages,
            );
        }
      }
    }
    const result = () => {
      const captured = [...researchPages.values()];
      const originalChars = captured.reduce((sum, page) => sum + page.text.length, 0);
      // Preserve the primary pages and make room within the same model budget for new proof.
      const supplemental = collection_attempts
        .filter(({ reason, status }) => reason === 'targeted_search' && status === 'ok')
        .reverse()
        .map(({ final_url }) => researchPages.get(final_url))
        .filter(Boolean);
      const ordered = [...new Set([...captured.slice(0, 2), ...supplemental, ...captured])];
      const compacted = ordered.map((page) => ({
        source_url: page.source_url,
        text: unified
          ? page.selected.join(RESEARCH_GAP)
          : compactResearchText(page.text, page.source_url),
      }));
      const bounded = boundedResearchPages(compacted);
      bounded.stats.originalChars = originalChars;
      bounded.stats.compactedChars =
        originalChars - compacted.reduce((sum, page) => sum + page.text.length, 0);
      const researchInputs = pages.filter(({ contactOnly }) => !contactOnly);
      const metadata = combineWebsiteEvidence(researchInputs);
      let contactPages = bounded.pages;
      if (researchInputs.some(({ fromFallback }) => fromFallback)) {
        const liveMetadata = combineWebsiteEvidence(
          researchInputs.filter(({ fromFallback }) => !fromFallback),
        );
        metadata.contacts = liveMetadata.contacts;
        metadata.social = liveMetadata.social;
        metadata.addresses = liveMetadata.addresses;
        contactPages = captured
          .map(({ source_url, origins }) => ({
            source_url,
            text: origins
              .filter(({ fromFallback }) => !fromFallback)
              .map(({ text }) => text)
              .join('\n'),
          }))
          .filter(({ text }) => text);
      }
      return {
        source_url: initial.href,
        research_pages: subjectFlow ? compacted : bounded.pages,
        contact_pages: contactPages,
        page_text: bounded.pages.map((page) => page.text).join('\n'),
        input_stats: bounded.stats,
        web_usage: op?.web_usage || webUsage.snapshot(),
        incomplete_urls: [...failures],
        website_metadata: metadata,
        is_business_directory: isBusinessDirectory(),
        fallback_only: onlyFallbackPages(),
        checked_urls: [...researchPages.keys()],
        ...(unified
          ? {
              collection_attempts: collection_attempts.filter(
                ({ reason }) => reason !== 'contact_supplement',
              ),
              evidence_by_url: researchPages,
            }
          : {}),
      };
    };
    const first = result();
    if (unified)
      first.collectContacts = async (country) => {
        // Contact-only captures are retained for auditing, outside the research/model input.
        const home = verificationUrlKey(initial.origin + (regionPath || '') + '/');
        const liveContactPages = () =>
          pages
            .filter(({ fromFallback }) => !fromFallback)
            .sort(
              (a, b) =>
                Number(verificationUrlKey(b.url) === home) -
                Number(verificationUrlKey(a.url) === home),
            );
        const alreadyRead = new Set(
          [
            ...visited,
            ...pages.map(({ url }) => url),
            ...collection_attempts.flatMap((attempt) =>
              attempt.reason === 'contact_supplement' ? [attempt.requested_url] : [],
            ),
          ].map(verificationUrlKey),
        );
        const previousCount = collection_attempts.filter(
          ({ reason }) => reason === 'contact_supplement',
        ).length;
        const readLinks = () =>
          liveContactPages()
            .flatMap(({ url, content }) => planWebsiteContactPages(url, content))
            .find((url) => evidenceRegion(url) && !alreadyRead.has(verificationUrlKey(url)));
        for (let count = previousCount; count < 4; count++) {
          const url = readLinks();
          if (!url) break;
          alreadyRead.add(verificationUrlKey(url));
          await readPlanned(url);
        }
        const sources = liveContactPages();
        const evidence = combineWebsiteEvidence(sources, country);
        return {
          ...evidence,
          contacts: assignContactResponsibilities(evidence.contacts, sources, country),
        };
      };
    if (unified)
      first.supplement = async (reason) => {
        if (preferAdvanced || subjectFlow) {
          const count = collection_attempts.length;
          await searchPages(reason);
          if (
            directDeferred &&
            !collection_attempts.slice(count).some(({ status }) => status === 'ok')
          )
            throw directDeferred;
          return result();
        }
        const preferredPath =
          reason === 'missing_company_identity'
            ? /about|contact|legal|terms|privacy|impressum/i
            : /products?|collections?|services?|blinds|shutters|curtains|awnings/i;
        const candidates = [...visited]
          .filter((url) => !blocked.has(url) && !browserVisited.has(url))
          .sort(
            (a, b) =>
              Number(preferredPath.test(new URL(b).pathname)) -
              Number(preferredPath.test(new URL(a).pathname)),
          );
        for (const url of candidates.slice(0, Math.max(0, 2 - browserVisited.size))) {
          const previousSize = researchPages.get(url)?.selected.length;
          if (
            !(await recoverBrowser(url, reason)) &&
            !blocked.has(url) &&
            !attempted.basic.has(url)
          )
            await extractSelected([url], 'basic', reason);
          await readPlanned();
          if (researchPages.get(url)?.selected.length !== previousSize) break;
        }
        return result();
      };
    return first;
  }

  output(operation, { research = {}, row, reason, outcome, skipped = [] } = {}) {
    const inserted = row?.result === 'inserted' ? 1 : 0;
    const updated = row?.result === 'updated' ? 1 : 0;
    operation.handoff = calculateHandoffReadiness({
      research,
      assessment: operation.assessment,
      contacts: operation.evidence?.contacts || [],
      researchPages: operation.research_pages || [],
    });
    return {
      outcome: outcome || (inserted || updated ? 'completed' : 'failed'),
      execution_id: 'native-' + operation.id,
      新增: inserted,
      更新: updated,
      失败: row?.result === 'failed' ? 1 : 0,
      待人工查重: row?.result === 'manual_review' ? 1 : 0,
      stage: operation.stage,
      reason: reason || research.reason || '企业未达到入库条件',
      skipped_existing_count: skipped.length,
      skipped_existing: skipped,
      research,
      handoff: operation.handoff,
      assessment: operation.assessment
        ? {
            id: operation.assessment.id,
            score: operation.assessment.score,
            grade: operation.assessment.grade,
            status: operation.assessment.status,
            matchLevel: operation.assessment.matchLevel,
            prioritySignals: operation.assessment.prioritySignals,
            complete: operation.assessment.complete,
            ruleVersion: operation.assessment.ruleVersion,
          }
        : null,
      checked_urls: research.checked_urls || [],
      ...(operation.subject_resolution?.status === 'website_candidate'
        ? {
            subject_source: {
              original_url: operation.input.item.source_url || null,
              website_url: operation.subject_resolution.item.source_url,
            },
          }
        : {}),
      ...(operation.research_usage ? { research_usage: operation.research_usage } : {}),
      ...(operation.web_usage ? { web_usage: operation.web_usage } : {}),
      ...(operation.paid_requests ? { paid_requests: paidRequestSummaries(operation) } : {}),
      ...(operation.collection_attempts
        ? { collection_attempts: operation.collection_attempts }
        : {}),
      ...(operation.collection_gaps?.length ? { collection_gaps: operation.collection_gaps } : {}),
      ...(operation.research_trace ? { research_trace: operation.research_trace } : {}),
      ...(operation.discovery_sources ? { discovery_sources: operation.discovery_sources } : {}),
      ...(operation.identity_source ? { identity_source: operation.identity_source } : {}),
      明细: row ? [row] : [],
    };
  }
  rejectNewCandidate(operation, reason) {
    const research = operation.research || {};
    if (isSubjectEvidenceWorkflow(operation.input.workflowVersion)) {
      const output = this.output(operation, {
        research: { ...research, ok: false, reason },
        outcome: 'rejected',
        reason,
      });
      return this.store.complete(operation, output).output;
    }
    const minimal = {
      id: operation.id,
      scope: operation.scope,
      stage: operation.stage,
      createdAt: operation.createdAt,
      input: {
        input: validateTarget(operation.input.input),
        item: { source_url: operation.input.item.source_url },
      },
      checked_urls: operation.checked_urls,
      incomplete_urls: operation.incomplete_urls,
      collection_complete: operation.collection_complete,
      collection_attempts: operation.collection_attempts,
      research_trace: operation.research_trace,
      admission_version: operation.admission_version,
      research_complete: operation.research_complete,
      research: Object.fromEntries(
        [
          'stage',
          'source_url',
          'entity_type',
          'product_match',
          'country_match',
          'customer_type_match',
          'profile_match',
          'review_required',
          'incomplete_reason',
          'actual_country',
        ]
          .filter((key) => research[key] !== undefined)
          .map((key) => [key, research[key]]),
      ),
      research_usage: operation.research_usage,
      web_usage: operation.web_usage,
    };
    if (research.relevance) minimal.research.relevance = { relevant: research.relevance.relevant };
    if (research.eligibility)
      minimal.research.eligibility =
        operation.admission_version === websiteAdmissionVersion
          ? research.eligibility
          : { status: research.eligibility.status };
    if (operation.admission_version === websiteAdmissionVersion) {
      minimal.research.company_name = research.company_name;
      minimal.research.facts = research.facts?.filter((fact) =>
        [
          'company_name',
          'legal_company_name',
          'admission_facts',
          'products',
          'actual_country',
          'address',
          'excluded_service_areas',
          'exclusive_service_areas',
        ].includes(fact.field),
      );
    }
    const output = this.output(minimal, {
      research: { ...minimal.research, ok: false, reason },
      outcome: 'rejected',
      reason,
    });
    return this.store.completeResearch(
      minimal,
      output,
      exclusionConditionsKey(operation.input.input),
      operation.input.item.source_url,
    );
  }
  stopForAcquisitionLocation(op, storedCountry) {
    if (op.input?.input?.country === WORLDWIDE_COUNTRY) return null;
    const research = op.research;
    const restricted = isExcludedAcquisitionLocation(research?.actual_country);
    const checked = research?.acquisition_location_checked === acquisitionLocationVersion;
    if (checked && restricted)
      return this.rejectNewCandidate(op, acquisitionLocationExclusionReason);
    if (
      research?.acquisition_location_review ||
      (!checked &&
        (restricted ||
          op.evidence?.addresses?.some(({ country }) => isExcludedAcquisitionLocation(country)) ||
          !excludedCompanyHeadOffices(op.research_pages || [], op.input?.item?.source_url).next()
            .done)) ||
      (!countryFor(research?.actual_country) && isExcludedAcquisitionLocation(storedCountry))
    ) {
      const pending = { ...research, review_required: true };
      return this.store.complete(
        op,
        this.output(op, {
          research: pending,
          outcome: 'review',
          reason: acquisitionLocationReviewReason,
        }),
      ).output;
    }
    return null;
  }
  async research(input, item, options) {
    const domain = domainKey(item.source_url);
    if (!domain) return this.researchDomain(input, item, options);
    const previous = this.researchByDomain.get(domain);
    const current = (async () => {
      await previous?.catch(() => {});
      return this.researchDomain(input, item, options);
    })();
    this.researchByDomain.set(domain, current);
    try {
      return await current;
    } finally {
      if (this.researchByDomain.get(domain) === current) this.researchByDomain.delete(domain);
    }
  }
  async researchDomain(
    input,
    item,
    {
      bypassExclusion = false,
      admissionVersion = item.target_record_id ? 'legacy' : this.admissionVersion,
      identityVersion,
      executionVersion,
      onCollectionQueue,
      isMaintaining,
      signal,
      verifiedPage,
      review,
      workflowVersion,
      platformFilters,
      resourceBudget,
      yieldForEvidence,
    } = {},
  ) {
    // Also validate restored tasks and callers that bypass HTTP validation.
    const target = validateTarget(input);
    input = { ...input, ...target };
    const subjectFlow =
      isSubjectEvidenceWorkflow(workflowVersion) &&
      admissionVersion === websiteAdmissionVersion &&
      !item.target_record_id;
    const orchestrated = subjectFlow && workflowVersion === subjectEvidenceWorkflow;
    const researchTarget =
      executionVersion === unifiedExecutionVersion && !subjectFlow
        ? { ...target, customer_types: [], customer_type: '', customer_profile: 'all' }
        : target;
    const conditionsKey = exclusionConditionsKey(input);
    this.ensureConfigured();
    const id = item.operation_id;
    if (typeof id !== 'string' || !/^[\w-]{8,150}$/.test(id)) throw conflict('研究操作编号无效');
    if (!review && !item.target_record_id) this.assertAutomaticIdentityIntegrity();
    const scopedIdentity = identityVersion === acquisitionIdentityVersion && this.feishu.localFirst;
    const { operation: op, existing } = this.store.begin(id, {
      input,
      item,
      ...(identityVersion ? { identityVersion } : {}),
      ...(executionVersion ? { executionVersion } : {}),
      ...(workflowVersion ? { workflowVersion } : {}),
      ...(review ? { review } : {}),
    });
    if (resourceBudget) op.resourceBudget = resourceBudget;
    const resumable = scopedIdentity && executionVersion === unifiedExecutionVersion;
    if (existing && !(resumable && this.beforeAcquisitionWrite(op) && !this.active.has(id))) {
      const settled = await this.status(id);
      if (settled.settled) return settled.output;
      throw conflict('该企业操作尚待确认，未重复研究或写入');
    }
    if (existing && !(await this.reconcilePaidRequests(op, { deferExternal: true })))
      throw paidUnknown();
    const unified = admissionVersion === websiteAdmissionVersion;
    if (resumable) op.recovery_version = 1;
    op.admission_version = admissionVersion;
    op.identity_version = identityVersion;
    op.research_usage ||= { model_calls: 0, cache_hits: 0, input_chars: 0 };
    const check = () => {
      if (resumable && (signal?.aborted || isMaintaining?.())) throw interrupted();
    };
    this.active.add(id);
    try {
      check();
      if (subjectFlow) {
        const resolution =
          op.subject_resolution ||
          (await resolveSubjectCandidate(item, {
            country: target.country,
            qualify: (url, evidence) =>
              !configuredPlatformMatch(url, platformFilters, true) &&
              companyWebsiteSourceUrl(url, evidence),
            search: async (query) => {
              const request = { query, search_depth: 'basic', max_results: 6 };
              const { response } = await this.webRequest(op, 'search', request, {
                source: { query, search_depth: 'basic', reason: 'resolve_operating_subject' },
              });
              return response;
            },
          }));
        op.subject_resolution = resolution;
        const discoveryUrl = item.discovery_profile_url || item.source_url;
        op.discovery_sources = discoveryUrl
          ? [
              {
                source_url: discoveryUrl,
                source_kind: item.source_kind || 'website',
                title: item.discovery_profile_title || item.source_title || '',
              },
            ]
          : [];
        this.store.save(op);
        if (resolution.status === 'unresolved') {
          // 主体查找未取得独立官网（含竞争官网、外部发布者介绍页）时保持人工待核实，
          // 不在此自动按档案身份入库：这类页面是第三方对企业的描述，不能充当身份载体。
          // 档案身份（无官网）救回仅适用于来源本身就是社媒主页/名录页的候选，
          // 由下方“来源不是独立官网”的入口处理。
          const reason =
            resolution.reason === 'competing_websites'
              ? '发现多个可能对应的官网，经营主体归属待核实'
              : '未找到能与候选经营主体核对的独立官网';
          const research = {
            source_url: item.source_url,
            review_required: true,
            eligibility: { status: 'insufficient_evidence', code: 'official_site_missing', reason },
          };
          op.research = research;
          return this.store.complete(op, this.output(op, { outcome: 'review', reason, research }))
            .output;
        }
        item = resolution.item;
      }
      const domain = domainKey(item.source_url);
      const candidateUrl = websiteUrl(item.source_url)?.href;
      if (!websiteScope(item.source_url) || !domain) throw new Error('企业网址无效');
      let matching = scopedIdentity ? [] : recordsForDomain(await this.feishu.records(), domain);
      if (
        matching.length > 1 ||
        (item.target_record_id &&
          (matching.length !== 1 || matching[0].record_id !== item.target_record_id))
      ) {
        const output = this.output(op, {
          outcome: 'review',
          reason: '官网对应记录不唯一或指定记录不匹配',
          row: { result: 'manual_review', source_url: item.source_url },
        });
        this.store.complete(op, output);
        return output;
      }
      if (
        item.third_party_profile_url === candidateUrl ||
        (item.discovery_profile_url && !item.discovery_profile_name) ||
        !companyWebsiteSourceUrl(item.source_url, { title: item.source_title })
      ) {
        if (unified && !item.target_record_id) {
          const profileIdentity = await this.ingestProfileIdentity(op, input, item, {
            check,
            signal,
          });
          if (profileIdentity) return profileIdentity;
        }
        const reason =
          '现有来源为第三方贸易/平台档案或其他非官网页面，不是企业官网；尚未核实企业独立官网，本轮不据此判定高等级';
        if (item.target_record_id)
          return await this.persistIncompleteAssessment(op, input, item, reason, []);
        const output = this.output(op, {
          outcome: 'review',
          reason,
          row: { result: 'manual_review', source_url: item.source_url },
        });
        this.store.complete(op, output);
        return output;
      }
      if (matching.length && !item.target_record_id) {
        const output = this.output(op, {
          outcome: 'no_new_candidates',
          reason: '该企业已在飞书收录',
          skipped: [{ domain, url: item.source_url, record_id: matching[0].record_id }],
        });
        this.store.complete(op, output);
        return output;
      }
      if (!unified && !item.target_record_id && !bypassExclusion) {
        const prior = this.store.exclusion(conditionsKey, item.source_url);
        if (prior) {
          const reason = `命中历史排除记录（原操作 ${prior.operation_id}）：${prior.reason}`;
          const output = this.output(op, {
            outcome: 'rejected',
            reason,
            research: {
              ok: false,
              stage: 'done',
              source_url: item.source_url,
              review_required: false,
              historical_exclusion: {
                operation_id: prior.operation_id,
                excluded_at: prior.excluded_at,
                summary: JSON.parse(prior.summary),
              },
            },
          });
          this.store.complete(op, output);
          return output;
        }
      }
      op.stage = 'extract';
      this.store.save(op);
      const preferAdvanced =
        unified &&
        !review &&
        !item.target_record_id &&
        this.env.ACQUISITION_SCRAPLING_ENABLED !== 'true' &&
        this.providers.web.provider === 'tavily' &&
        executionVersion === unifiedExecutionVersion;
      const dossiers =
        (preferAdvanced || orchestrated) && scopedIdentity
          ? this.feishu.websiteDossiers?.(domain)
          : null;
      const archiveName = dossiers?.length === 1 ? dossiers[0].name : undefined;
      const onAttempt = (attempt) => {
        const attempts = (op.collection_attempts ||= []);
        const index = attempts.findIndex(({ snapshot_id }) => snapshot_id === attempt.snapshot_id);
        if (index === -1) attempts.push(attempt);
        else attempts[index] = attempt;
        this.store.save(op);
      };
      const readDirect = this.operationDirectReader(op);
      const page = await this.collect(item.source_url, {
        target: researchTarget,
        subjectFlow,
        orchestrated,
        readDirect,
        unified,
        check,
        signal,
        isMaintaining,
        operationId: unified ? id : undefined,
        ...(resumable ? { op } : {}),
        refresh: bypassExclusion,
        evidenceUrl: review?.decision?.source_url,
        verifiedPage,
        preferAdvanced,
        archiveName,
        onRelatedWebsite:
          preferAdvanced &&
          scopedIdentity &&
          !item.social_post &&
          !item.social_profile_url &&
          !item.directory_id &&
          !item.discovery_profile_url
            ? {
                hints: () =>
                  this.feishu
                    .websiteDossiers?.(domain)
                    .map(({ name }) => name)
                    .slice(0, 2) || [],
                read: async (url, originalDomain) => {
                  // Extract providers may omit hyperlinks. Verify ownership in first-party HTML.
                  const base = new URL(url);
                  const checked = new Set();
                  let corporateHome;
                  const pending = [base.href];
                  let witness;
                  while (pending.length && checked.size < 3) {
                    const href = pending.shift();
                    if (checked.has(href)) continue;
                    checked.add(href);
                    let response;
                    try {
                      const deadline = AbortSignal.timeout(6000);
                      const remaining = signal ? AbortSignal.any([signal, deadline]) : deadline;
                      response = readDirect
                        ? await readDirect(new URL(href), remaining)
                        : await this.readPage(new URL(href), remaining);
                    } catch (error) {
                      if (orchestrated && recoverySignal(error)) throw error;
                      continue;
                    }
                    check();
                    if (response.http_status >= 400 || response.verification_required) continue;
                    if (response.redirect) {
                      const next = websiteRedirectUrl(response.redirect, href);
                      if (next && domainKey(next.href) === domainKey(base.href))
                        pending.unshift(next.href);
                      continue;
                    }
                    const content = response.html || '';
                    if (/\/home\/?$/i.test(new URL(href).pathname) && content) corporateHome = href;
                    const alias = ownedWebsiteLink({ final_url: href, content }, originalDomain);
                    if (alias) {
                      const snapshot = this.store.savePageSnapshot(
                        {
                          requested_url: href,
                          final_url: href,
                          status: 'ok',
                          method: 'node',
                          reason: 'brand_ownership',
                          content,
                          raw_content: content,
                          evidence_version: acquisitionEvidenceVersion,
                          acquired_at: new Date().toISOString(),
                          content_hash: createHash('sha256').update(content).digest('hex'),
                        },
                        { operationId: id },
                      );
                      if (snapshot.status !== 'ok') return null;
                      const { content: _, raw_content: __, ...trace } = snapshot;
                      onAttempt(trace);
                      witness = {
                        source_url: href,
                        snapshot_id: snapshot.snapshot_id,
                        alias,
                        quote: alias,
                      };
                      break;
                    }
                    for (const [tag] of content.matchAll(/<a\b[^>]*>/gi)) {
                      const next = websiteUrl(attributes(tag).href, href);
                      if (next) next.hash = '';
                      if (
                        next &&
                        domainKey(next.href) === domainKey(base.href) &&
                        !checked.has(next.href) &&
                        (/\/(?:home|brands?|our-brands|our-websites)\/?$/i.test(next.pathname) ||
                          subjectName(next.pathname.split('/').pop()) ===
                            originalDomain.split('.')[0])
                      )
                        if (
                          subjectName(next.pathname.split('/').pop()) ===
                          originalDomain.split('.')[0]
                        )
                          pending.unshift(next.href);
                        else pending.push(next.href);
                    }
                  }
                  if (orchestrated && !witness) return null;
                  let related;
                  try {
                    related = await this.collect(
                      (witness && corporateHome) || witness?.source_url || url,
                      {
                        target: researchTarget,
                        orchestrated,
                        readDirect,
                        unified,
                        check,
                        signal,
                        isMaintaining,
                        operationId: id,
                        op,
                        evidenceUrl: witness?.source_url,
                        preferAdvanced,
                        onAttempt,
                      },
                    );
                  } catch (error) {
                    if (!error.collection_attempts) throw error;
                    return null;
                  }
                  if (related.is_business_directory) return null;
                  if (witness) {
                    op.related_website = witness;
                    return related;
                  }
                  for (const attempt of related.collection_attempts) {
                    if (attempt.status !== 'ok') continue;
                    const alias = ownedWebsiteLink(
                      this.store.snapshotById(attempt.snapshot_id, { verify: true }),
                      originalDomain,
                    );
                    if (!alias) continue;
                    op.related_website = {
                      source_url: attempt.final_url,
                      snapshot_id: attempt.snapshot_id,
                      alias,
                      quote: alias,
                    };
                    return related;
                  }
                  return null;
                },
              }
            : undefined,
        allowFallback: !review && !item.target_record_id,
        onCollectionQueue,
        ...(resumable && existing
          ? { previousAttempts: op.collection_attempts || [], restoring: true }
          : {}),
        onAttempt,
      });
      page.admission_version = admissionVersion;
      page.source_title = item.source_title;
      op.web_usage = page.web_usage;
      op.incomplete_urls = page.incomplete_urls;
      op.research_usage.omitted_pages = page.input_stats?.omittedPages || 0;
      op.research_usage.truncated_pages = page.input_stats?.truncatedPages || 0;
      op.research_usage.original_chars = page.input_stats?.originalChars || 0;
      op.research_usage.compacted_chars = page.input_stats?.compactedChars || 0;
      op.stage = 'research';
      op.checked_urls = page.checked_urls;
      op.research_pages = page.research_pages;
      op.collection_complete = page.research_pages.length > 0;
      op.evidence = page.website_metadata;
      this.store.save(op);
      check();
      const reviewThirdParty = async () => {
        const reason = '采集正文表明当前页面为第三方档案、平台或目录，尚未取得企业独立官网';
        if (item.target_record_id)
          return await this.persistIncompleteAssessment(op, input, item, reason, page.checked_urls);
        const output = this.output(op, {
          outcome: 'review',
          reason,
          research: {
            source_url: item.source_url,
            checked_urls: page.checked_urls,
            review_required: true,
          },
        });
        this.store.complete(op, output);
        return output;
      };
      if (
        page.is_business_directory ||
        op.collection_attempts?.some(
          ({ requested_url, final_url }) =>
            requested_url === candidateUrl && thirdPartySupplierProfile({ url: final_url }),
        ) ||
        thirdPartyCompanySource({
          url: item.source_url,
          title: item.source_title,
          text: page.page_text,
        })
      )
        return await reviewThirdParty();
      if (item.social_post) {
        let post = item.social_post;
        if (review && (!post.account_url || !post.text)) {
          const permalink = socialPermalink(post.url);
          if (permalink) {
            const reread = await discoverSocialPost(item, permalink, {
              readPage: this.readPage,
              fetchImpl: this.fetch,
              qualify: companyWebsiteSourceUrl,
            });
            post = (reread.candidate || reread.review).social_post;
          }
        }
        const hold = (reason) =>
          this.store.complete(op, this.output(op, { outcome: 'review', reason })).output;
        if (
          !post.account_url ||
          !post.text ||
          !confirmsPostAccount(page.website_metadata.social, post.account_url)
        )
          return hold('官网尚未证实原帖发布账号属于该企业');
        const request = postProductRequest(post.text, productTerms(input));
        const answer = await this.paidRequest(
          op,
          'model_social_post',
          this.providers.model,
          request,
          () => {
            op.research_usage.model_calls++;
            op.research_usage.input_chars += request.messages[1].content.length;
          },
          (id) => this.providers.model.research(request, { requestId: id }),
          post.url,
        );
        let verdict;
        try {
          verdict = readResearchJson(answer);
        } catch {
          /* Missing evidence is reviewed. */
        }
        if (
          verdict?.result !== 'own_product' ||
          typeof verdict.quote !== 'string' ||
          !verdict.quote.trim() ||
          !post.text.includes(verdict.quote)
        )
          return hold('尚未确认原帖在介绍发布企业自身经营的目标产品');
        op.verified_post = { url: post.url, account_url: post.account_url, quote: verdict.quote };
      }
      if (
        item.social_profile_url &&
        (!socialCompanyProfile(item.social_profile_url) ||
          !confirmsPostAccount(page.website_metadata.social, item.social_profile_url))
      ) {
        return this.store.complete(
          op,
          this.output(op, {
            outcome: 'review',
            reason: '独立官网尚未证实该社媒主页属于同一经营主体',
          }),
        ).output;
      }
      if (
        scopedIdentity &&
        !review &&
        !item.social_post &&
        !item.social_profile_url &&
        !item.directory_id &&
        !item.discovery_profile_url
      ) {
        const known = this.previouslyVerifiedSubject(page, item, op, researchTarget);
        if (known) {
          check();
          return await this.finishAcquisitionMatch(op, { record_id: known });
        }
      }
      // Cheap keyword screen before the paid model call: keep only pages that
      // actually mention the target products or the window-shading industry.
      const relevance = pageRelevance(page.page_text, input);
      if (!unified && !relevance.relevant) {
        const incomplete = page.incomplete_urls.length > 0;
        if (item.target_record_id)
          return await this.persistIncompleteAssessment(
            op,
            input,
            item,
            '本轮官网正文未取得目标品类的评分依据',
            page.checked_urls,
          );
        const research = {
          ok: false,
          stage: 'done',
          reason: incomplete
            ? '官网部分页面未取得有效正文，采集未完成，待补充核实'
            : input.query_mode === 'auto'
              ? '本轮官网正文未取得目标品类依据，待补充核实'
              : '官网内容与目标产品不相关，已预筛排除',
          source_url: item.source_url,
          product_match: incomplete ? 'unknown' : 'not_matched',
          relevance,
          checked_urls: page.checked_urls,
          review_required: incomplete || input.query_mode === 'auto',
        };
        op.research = research;
        this.store.save(op);
        if (!research.review_required && research.product_match === 'not_matched')
          return this.rejectNewCandidate(op, research.reason);
        const output = this.output(op, { research, reason: research.reason, outcome: 'review' });
        return this.store.completeResearch(
          op,
          output,
          exclusionConditionsKey(input),
          item.source_url,
        );
      }
      const context = {
        input,
        researchTarget,
        item,
        domain,
        conditionsKey,
        admissionVersion,
        unified,
        bypassExclusion,
        identityVersion,
        review,
        subjectFlow,
        check,
      };
      if (preferAdvanced && scopedIdentity && !op.related_website) {
        op.regional_operator = await this.verifyRegionalOperator(op, item, onAttempt);
        check();
      }
      const study = (page, options) =>
        this.researchPageEvidence(page, op, { ...context, ...options });
      const resolveIdentity =
        orchestrated && scopedIdentity && this.feishu.probeAcquisitionIdentity
          ? (current, parsed, missing) => {
              if (
                parsed.eligibility?.status !== 'eligible' ||
                !parsed.company_identity?.name ||
                isExcludedAcquisitionLocation(parsed.actual_country) ||
                [parsed.country_match, parsed.customer_type_match, parsed.profile_match].includes(
                  'not_matched',
                )
              )
                return undefined;
              const acquisition = applyOperatorStatements(
                this.subjectAcquisitionIdentity(op, current, item, parsed, archiveName),
              );
              const match = this.resolveArchiveWithKnownComparison(acquisition);
              if (
                match.status === 'same' &&
                !missing.length &&
                !review &&
                !item.directory_id &&
                !item.discovery_profile_url &&
                !item.social_post &&
                !item.social_profile_url &&
                !op.related_website &&
                !current.fallback_only &&
                parsed.entity_type === 'business' &&
                parsed.product_match === 'matched' &&
                (op.resourceBudget?.limits?.modelCalls !== undefined ||
                  (this.feishu.acquisitionObservationPatch &&
                    !Object.keys(
                      this.feishu.acquisitionObservationPatch(
                        match.record_id,
                        researchFields(parsed, current.website_metadata || {}, {}, []),
                      ),
                    ).length))
              )
                return { outcome: { archiveMatch: { record_id: match.record_id }, acquisition } };
              if (match.status === 'ambiguous')
                return {
                  gap: 'missing_archive_identity',
                  comparators: match.comparators,
                  ...(!review
                    ? { unresolved: { archiveMatch: { conflict: match.conflict }, acquisition } }
                    : {}),
                };
            }
          : undefined;
      const evidence = subjectFlow
        ? await researchSubjectEvidence(page, {
            study: (page, options) => study(page, { ...options, extractOnly: true }),
            supplement: async (gap, identity) => {
              const result = await page.supplement(gap, identity);
              op.web_usage = result.web_usage;
              op.incomplete_urls = result.incomplete_urls;
              return result;
            },
            finish: (page, prior) => study(page, { prior }),
            onGaps: (gaps) => {
              op.collection_gaps = gaps;
              this.store.save(op);
            },
            assessIdentity: resolveIdentity,
            ...(orchestrated
              ? {
                  completedGaps: op.completed_subject_gaps,
                  onSupplementComplete: (gap) => {
                    (op.completed_subject_gaps ||= []).push(gap);
                    this.store.save(op);
                  },
                }
              : {}),
            beforeSupplement:
              orchestrated && !review && yieldForEvidence
                ? () => {
                    if (yieldForEvidence())
                      throw Object.assign(new Error('待继续补证，先处理未核验的候选'), {
                        code: acquisitionEvidenceYieldCode,
                      });
                  }
                : undefined,
          })
        : await study(page);
      if (evidence.directory) return await reviewThirdParty();
      if (evidence.archiveMatch) {
        op.research = evidence.parsed;
        op.identity_only = true;
        op.research_pages = page.research_pages;
        op.evidence = page.website_metadata;
        op.acquisition = evidence.acquisition;
        this.store.save(op);
        const stopped = this.stopForAcquisitionLocation(op);
        if (stopped) return stopped;
        if (evidence.archiveMatch.conflict)
          return await this.finishAcquisitionMatch(op, evidence.archiveMatch);
        const match = this.feishu.probeAcquisitionIdentity(op.acquisition);
        if (match.status === 'same' && match.record_id === evidence.archiveMatch.record_id)
          return await this.finishAcquisitionMatch(op, evidence.archiveMatch);
        // The archive may have changed while this job was waiting to settle.
        return await this.finishAcquisitionMatch(op, {
          conflict: '现有档案在核验期间发生变化，经营主体需重新核实',
        });
      }
      let { response, parsed, cacheKey, extractionFromCache } = evidence;
      if (unified && !subjectFlow) {
        const gapFor = () =>
          admissionGap(parsed) ||
          (archiveName &&
          !op.regional_operator &&
          !op.related_website &&
          parsed.eligibility?.status === 'eligible' &&
          ![parsed.company_identity?.name, ...(parsed.company_identity?.aliases || [])].some(
            (name) => subjectName(name) === subjectName(archiveName),
          )
            ? 'missing_company_identity'
            : null);
        const attemptedGaps = new Set();
        for (let gap = gapFor(); gap && !attemptedGaps.has(gap); gap = gapFor()) {
          attemptedGaps.add(gap);
          op.collection_gaps = [gap];
          const supplemented = await page.supplement(gap);
          op.web_usage = supplemented.web_usage;
          op.incomplete_urls = supplemented.incomplete_urls;
          if (supplemented.is_business_directory || supplemented.page_text !== page.page_text) {
            Object.assign(page, supplemented);
            op.research_pages = page.research_pages;
            op.checked_urls = page.checked_urls;
            op.evidence = page.website_metadata;
            if (page.is_business_directory) return await reviewThirdParty();
            this.store.save(op);
            ({ response, parsed, cacheKey, extractionFromCache } = await this.researchPageEvidence(
              page,
              op,
              context,
            ));
            op.collection_gaps = [admissionGap(parsed)].filter(Boolean);
          } else break;
          if (!preferAdvanced) break;
        }
      }
      op.research_response = response;
      this.store.save(op);
      check();
      const research = {
        ...parsed,
        checked_urls: page.checked_urls,
      };
      if (
        page.incomplete_urls.length &&
        research.product_match === 'not_matched' &&
        ![research.country_match, research.customer_type_match, research.profile_match].includes(
          'not_matched',
        ) &&
        research.eligibility?.status !== 'rejected'
      ) {
        research.product_match = 'unknown';
        research.product_relation = { ...research.product_relation, status: 'unknown' };
        research.review_required = true;
        research.reason = '官网部分页面未取得有效正文，采集未完成，待补充核实';
      }
      op.research = research;
      op.research_complete = true;
      op.evidence = page.website_metadata;
      op.research_pages = page.research_pages;
      op.usage = extractionFromCache ? undefined : response.usage;
      this.store.save(op);
      const identityVerified =
        research.company_identity?.name &&
        ['legal_name_self_reported', 'website_name_only'].includes(
          research.company_identity.status,
        ) &&
        research.company_identity.status !== 'identity_conflict';
      if (
        item.discovery_profile_name &&
        (!identityVerified ||
          ![
            research.company_identity.name,
            research.company_identity.website_name,
            ...research.company_identity.aliases,
          ].some((name) => profileName(name) === profileName(item.discovery_profile_name)))
      ) {
        return this.store.complete(
          op,
          this.output(op, {
            research,
            outcome: 'review',
            reason: '独立官网尚未证实档案所指经营主体',
          }),
        ).output;
      }
      if (
        item.directory_id &&
        ![
          research.company_identity?.name,
          research.company_identity?.website_name,
          ...(research.company_identity?.aliases || []),
        ].some((name) => name && subjectName(name) === subjectName(item.directory_name))
      ) {
        return this.store.complete(
          op,
          this.output(op, {
            research,
            outcome: 'review',
            reason: '独立官网尚未核实该名录经营主体',
          }),
        ).output;
      }
      if (!item.target_record_id && identityVerified) {
        const stopped = this.stopForAcquisitionLocation(op);
        if (stopped) return stopped;
      }
      const hardMismatch =
        !(
          unified &&
          ((!identityVerified &&
            research.entity_type !== 'individual' &&
            (research.eligibility?.code !== 'unrelated_operator' || Boolean(op.related_website))) ||
            research.eligibility?.code === 'official_site_missing')
        ) &&
        (research.entity_type === 'individual' ||
          research.product_match === 'not_matched' ||
          research.country_match === 'not_matched' ||
          research.customer_type_match === 'not_matched' ||
          research.profile_match === 'not_matched' ||
          research.eligibility?.status === 'rejected');
      const fallbackNeedsBusinessEvidence =
        input.country !== WORLDWIDE_COUNTRY &&
        page.fallback_only &&
        !['B', 'BC'].includes(research.audience) &&
        research.eligibility?.code !== 'commercial_custom_supply';
      const broadAdmissionReady =
        !fallbackNeedsBusinessEvidence &&
        research.entity_type === 'business' &&
        Boolean(research.company_name) &&
        Boolean(identityVerified) &&
        research.product_match === 'matched' &&
        !hardMismatch &&
        (!unified || research.eligibility?.status === 'eligible');
      if (
        !scopedIdentity &&
        hardMismatch &&
        cacheKey &&
        typeof this.store.discardModelResponse === 'function'
      ) {
        try {
          this.store.discardModelResponse(cacheKey);
        } catch {
          op.research_usage.cache_unavailable = true;
        }
      }
      if (hardMismatch && !item.target_record_id && !scopedIdentity) {
        const reason =
          unified && research.eligibility?.status === 'rejected'
            ? research.eligibility.reason
            : research.entity_type === 'individual'
              ? '官网主体不是经营企业'
              : research.product_match === 'not_matched'
                ? '官网产品与本次目标不相关'
                : research.country_match === 'not_matched'
                  ? '官网明确不服务本次目标市场'
                  : research.customer_type_match === 'not_matched'
                    ? '官网客户类型与本次筛选不符'
                    : research.profile_match === 'not_matched'
                      ? '官网业务画像与本次筛选不符'
                      : '官网经营资格与本次目标不符';
        return this.rejectNewCandidate(op, reason);
      }
      if (
        (!hardMismatch || scopedIdentity) &&
        !extractionFromCache &&
        cacheKey &&
        typeof this.store.saveModelResponse === 'function'
      ) {
        try {
          this.store.saveModelResponse(cacheKey, response);
        } catch {
          // Reuse is an optimization, not a prerequisite for completing the
          // current validated result or a reason to repeat its model call.
          op.research_usage.cache_unavailable = true;
        }
      }
      if (scopedIdentity && hardMismatch && !item.target_record_id) {
        return this.rejectNewCandidate(op, research.reason || '官网经营资格与本次目标不符');
      }
      if (!broadAdmissionReady && !item.target_record_id) {
        if (unified) research.review_required = true;
        op.reviewRequestKey = cacheKey;
        const output = this.output(op, {
          research,
          outcome: 'review',
          reason:
            (subjectFlow ? subjectReviewReason(research) : research.reason) ||
            (fallbackNeedsBusinessEvidence
              ? '官网补抓正文尚未核实企业客户供货，暂不入库'
              : '官网主体或窗饰产品关联尚未核实'),
        });
        return this.store.completeResearch(
          op,
          output,
          exclusionConditionsKey(input),
          item.source_url,
        );
      }
      if (
        item.target_record_id &&
        (!research.company_name || research.company_identity?.status === 'identity_conflict')
      )
        return await this.persistIncompleteAssessment(
          op,
          input,
          item,
          '当前官网未取得可验证的企业名称，主体身份待核实',
          page.checked_urls,
          research,
        );
      op.stage = 'prepare';
      this.store.save(op);
      check();
      if (page.collectContacts && !item.phone_only && !subjectFlow) {
        const contacts = await page.collectContacts(
          research.address?.country || research.actual_country,
        );
        page.website_metadata.contacts = contacts.contacts;
        page.website_metadata.social = contacts.social;
        page.website_metadata.checked_urls = contacts.checked_urls;
        page.website_metadata.responsibilities_scanned = true;
        op.evidence = page.website_metadata;
        this.store.save(op);
      }
      if (scopedIdentity && !item.target_record_id) {
        const regional =
          op.regional_operator &&
          research.company_identity.legal_name === op.regional_operator.legal_name &&
          op.regional_operator;
        const registration =
          regional?.registration || verifiedRegistration(research.company_identity, research.facts);
        const observedArchiveName =
          archiveName &&
          !op.related_website &&
          archivedTradingName(page, research.company_identity, archiveName, domain);
        op.acquisition = {
          ...(orchestrated ? this.subjectAcquisitionIdentity(op, page, item, research) : {}),
          operation_id: id,
          source_url: item.source_url,
          source_kind: item.source_kind || 'website',
          ...(op.discovery_sources?.length ? { discovery_sources: op.discovery_sources } : {}),
          ...(item.directory_id ? { directory_id: item.directory_id } : {}),
          ...(op.verified_post ? { social_post: op.verified_post } : {}),
          ...(item.social_profile_url ? { social_profile_url: item.social_profile_url } : {}),
          name: research.company_identity.name,
          legal_name: research.company_identity.legal_name,
          aliases: [
            ...new Set(
              [
                ...research.company_identity.aliases,
                op.related_website?.alias,
                observedArchiveName?.value,
              ].filter(Boolean),
            ),
          ],
          registration,
          ...(observedArchiveName ? { archived_name_evidence: observedArchiveName } : {}),
          ...(op.related_website ? { related_website: op.related_website } : {}),
          ...(regional ? { regional_operator: regional } : {}),
          ...(op.content_key && registration ? { content_key: op.content_key } : {}),
          mode: review ? 'manual' : 'automatic',
          job_id: review?.job_id || item.job_id,
          ...(review ? { review } : {}),
        };
        if (orchestrated) {
          op.acquisition = applyOperatorStatements(op.acquisition);
          this.resolveArchiveWithKnownComparison(op.acquisition);
        }
        const matched = this.feishu.acquisitionMatch(op.acquisition);
        if (matched.record_id || matched.conflict)
          return await this.finishAcquisitionMatch(op, matched);
      }
      // Recheck identity immediately before writing, including all record pages.
      matching = scopedIdentity ? [] : recordsForDomain(await this.feishu.records(), domain);
      if (
        matching.length > 1 ||
        (item.target_record_id &&
          (matching.length !== 1 || matching[0].record_id !== item.target_record_id))
      ) {
        const output = this.output(op, {
          research,
          outcome: 'review',
          reason: '写入前身份核对失败',
          row: { result: 'manual_review', source_url: item.source_url },
        });
        return this.store.completeResearch(
          op,
          output,
          exclusionConditionsKey(input),
          item.source_url,
        );
      }
      if (matching.length && !item.target_record_id) {
        const output = this.output(op, {
          research,
          outcome: 'no_new_candidates',
          skipped: [{ domain, url: item.source_url, record_id: matching[0].record_id }],
          reason: '研究期间已被其他任务收录',
        });
        return this.store.completeResearch(
          op,
          output,
          exclusionConditionsKey(input),
          item.source_url,
        );
      }
      const old = matching[0];
      let raw = {
        ...researchFields(
          research,
          page.website_metadata,
          canonicalCustomerFields(old?.fields || {}),
          page.contact_pages,
          { allPublishedPhones: unified && !item.phone_only },
        ),
        来源链接: customerSource(old?.fields || {}) || item.source_url,
        企业官网: websiteOrigin(item.source_url),
        最近研究时间: Date.now(),
      };
      if (this.feishu.localFirst && !item.phone_only && page.website_metadata.social?.length) {
        try {
          const profile = JSON.parse(fieldText(old?.fields?.['画像JSON']) || '{}');
          if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
            const social = mergeWebsiteSocial(
              profile.website_metadata?.social,
              page.website_metadata.social,
            );
            raw['画像JSON'] = JSON.stringify({
              ...profile,
              website_metadata: { ...profile.website_metadata, social },
            });
          }
        } catch {
          // Keep a malformed legacy profile intact. The operation retains its website evidence.
        }
      }
      if (old) {
        raw = mergeResearchFields(old.fields, raw);
        const corrections = this.store.contactCorrections(old.record_id);
        for (const [key, name] of Object.entries({
          contact: '联系人',
          email: '邮箱',
          phone: '电话',
        }))
          if (typeof corrections[key]?.value === 'string') raw[name] = corrections[key].value;
      } else
        Object.assign(raw, {
          customer_id:
            'web_' +
            (op.acquisition?.registration?.key ||
              (op.acquisition?.legal_name
                ? domain +
                  '_' +
                  createHash('sha256').update(op.acquisition.legal_name).digest('hex').slice(0, 16)
                : domain)),
          首次发现时间: Date.now(),
          开发状态: '待开发',
        });
      if (!old && research.market_conflict) delete raw['国家'];
      if (item.phone_only) {
        if (!old) throw new Error('仅更新电话需要明确的已有记录');
        raw = raw['电话'] ? { 电话: raw['电话'] } : {};
      }
      const definitions = await this.feishu.fields();
      if (
        !item.phone_only &&
        definitions.some(
          (f) => f.field_name === resolveCustomerField(definitions, '用户评级') && f.type === 3,
        )
      ) {
        op.assessment = assessCompany({
          research: old
            ? applySupplementsToResearch(
                research,
                this.supplements.confirmations(old.record_id, item.source_url),
              )
            : research,
          target: input,
          id: assessmentId(this.assessments.scope, op.id),
        });
        if (old)
          resolveConfirmedPending(
            op.assessment,
            this.supplements.confirmations(old.record_id, item.source_url),
          );
        if (definitions.some((f) => f.field_name === '评级依据' && f.type === 1))
          raw['评级依据'] = op.assessment.reason;
        // The initial priority uses verified business facts; missing research is retained separately.
        raw['用户评级'] = assessmentRating(op.assessment);
        Object.assign(raw, assessmentSummaryFields(op.assessment));
      }
      const fields = item.phone_only
        ? Object.fromEntries(
            Object.entries(raw).filter(([key]) =>
              definitions.some((f) => f.field_name === key && f.type === 1),
            ),
          )
        : this.feishu.localFirst
          ? encodeCustomerFields(raw, definitions)
          : encodeResearchFields(raw, definitions);
      if (op.assessment) {
        fields[resolveCustomerField(definitions, '用户评级')] = assessmentRating(op.assessment);
        for (const [key, value] of Object.entries(assessmentSummaryFields(op.assessment)))
          if (definitions.some((field) => field.field_name === key && field.type === 1))
            fields[key] = value || null;
      }
      if (!Object.keys(fields).length) throw new Error('没有可更新字段');
      check();
      if (!old && !review) this.assertAutomaticIdentityIntegrity();
      // Persist intent before the remote side effect. Never auto-repeat an uncertain write.
      op.stage = 'persist';
      op.action = old ? 'update' : 'insert';
      op.recordId = old?.record_id;
      op.fields = fields;
      op.source_url = item.source_url;
      return await this.writePreparedAssessment(op);
    } catch (error) {
      if (error.code === 'ACQUISITION_INTERRUPTED' && signal?.reason === 'stopped') {
        return this.store.complete(
          op,
          this.output(op, {
            outcome: 'review',
            reason: '任务已停止，此候选保留已采集证据，等待核实',
          }),
        ).output;
      }
      if (recoverySignal(error)) throw error;
      if (op.stage === 'extract' && error.web_usage) op.web_usage = error.web_usage;
      if (unified && op.stage === 'extract' && error.collection_attempts) {
        op.collection_attempts ||= error.collection_attempts;
        op.incomplete_urls = error.incomplete_urls;
        op.research = {
          source_url: item.source_url,
          review_required: true,
          incomplete_reason: error.message,
        };
        // Human verification, explicit access denial and blocked/empty pages
        // still need human judgement; transient collection failures (timeout,
        // rate limit, worker crash, unknown provider receipt) enter the distinct
        // 采集失败 state and are retried automatically on later rounds.
        const blocked = op.collection_attempts.some(
          ({ failure_reason, http_status, status }) =>
            failure_reason === 'human_verification' ||
            failure_reason === 'origin_access_denied' ||
            [401, 403].includes(http_status) ||
            status === 'blocked',
        );
        const retryableCollectionFailure =
          !review &&
          !item.target_record_id &&
          !blocked &&
          op.collection_attempts.some(
            ({ failure_reason, http_status }) =>
              Boolean(failure_reason) || [429, 500, 502, 503, 504].includes(http_status),
          );
        return this.store.complete(
          op,
          this.output(op, {
            research: op.research,
            reason: error.message,
            outcome: retryableCollectionFailure ? 'collection_failed' : 'review',
          }),
        ).output;
      }
      if (['persist', 'assessment'].includes(op.stage)) {
        op.state = 'uncertain';
        this.store.save(op);
        throw conflict(
          op.stage === 'assessment'
            ? '客户资料已更新，最新评估保存待核对；勿重复研究'
            : '飞书写入结果待核对，已暂停且未自动重试',
        );
      }
      const modelResponse = op.research_response?.body || op.research_response;
      const modelFailure =
        op.stage !== 'research'
          ? null
          : modelResponse?.status === 'incomplete'
            ? modelResponse.incomplete_details?.reason === 'max_output_tokens'
              ? '模型输出达到额度上限，未取得完整可验证JSON；本轮未写入客户资料'
              : '模型研究未完整返回，未取得完整可验证JSON；本轮未写入客户资料'
            : modelResponse
              ? '模型研究结果未通过完整JSON或证据校验；本轮未写入客户资料'
              : null;
      if (item.target_record_id && ['extract', 'research'].includes(op.stage))
        return await this.persistIncompleteAssessment(
          op,
          input,
          item,
          modelFailure ||
            (error.status ? error.message : '官网采集或研究未完成，本轮未取得足够评分依据'),
          op.checked_urls || [],
        );
      const output = this.output(op, {
        research: op.research || {},
        reason:
          modelFailure ||
          (error.status
            ? error.message
            : op.stage === 'extract'
              ? '官网采集未完成，未取得有效正文，未写入飞书'
              : '官网采集或研究失败，未写入飞书'),
      });
      this.store.complete(op, output);
      return output;
    } finally {
      this.active.delete(id);
    }
  }
  async verifyRegionalOperator(op, item, onAttempt) {
    const url = websiteUrl(item.source_url);
    if (!url || !/^\/(?:emea\/)?(?:uk|gb)(?:[/-]|$)/i.test(url.pathname)) return null;
    const domain = domainKey(url.href);
    const counterparts = (this.feishu.websiteDossiers?.(domain) || []).filter(({ website }) =>
      /^\/(?:americas\/)?us(?:[/-]|$)/i.test(websiteUrl(website)?.pathname || ''),
    );
    const archived = counterparts.length === 1 ? counterparts[0] : null;
    if (!archived?.name) return null;
    const web = this.providers.web;
    if (!web.search) return null;
    const keyword = {
      query: 'site:' + domain + ' modern slavery UK position statement',
      max_results: 8,
      search_depth: 'advanced',
    };
    const record = (url, content, method, requestId) => {
      const snapshot = this.store.savePageSnapshot(
        {
          requested_url: url,
          final_url: url,
          status: 'ok',
          method,
          reason: 'regional_operator',
          content,
          raw_content: content,
          acquired_at: new Date().toISOString(),
          paid_request_id: requestId,
          evidence_version: acquisitionEvidenceVersion,
          content_hash: createHash('sha256').update(content).digest('hex'),
        },
        { operationId: op.id },
      );
      if (snapshot.status !== 'ok') return null;
      const { content: _, raw_content: __, ...trace } = snapshot;
      onAttempt(trace);
      return snapshot.snapshot_id;
    };
    try {
      const { response: search } = await this.webRequest(op, 'search', keyword);
      const links = [
        ...new Set((search.results || []).map(({ url }) => websiteUrl(url)?.href).filter(Boolean)),
      ]
        .filter((href) => {
          const host = domainKey(href);
          return (
            (host === domain || host.endsWith('.' + domain)) &&
            /slavery|trafficking/i.test(new URL(href).pathname)
          );
        })
        .sort((a, b) => {
          const priority = (href) => {
            const path = new URL(href).pathname.toLowerCase();
            const year = Math.max(
              ...(path.match(/\b20\d{2}\b|(?<=_)20\d{2}(?=_)/g) || [0]).map(Number),
            );
            return (
              year + (/(?:^|[_/-])uk(?:[_/-]|$)/.test(path) && !/[_/-]us[_/-]/.test(path) ? 100 : 0)
            );
          };
          return priority(b) - priority(a);
        })
        .slice(0, 3);
      if (!links.length) return null;
      const batches =
        this.providers.webConnections?.some(({ connectionId }) => connectionId) &&
        this.webExtractionNeedsSingleUrl()
          ? links.map((url) => [url])
          : [links];
      for (const urls of batches) {
        const request = { urls, extract_depth: 'advanced', format: 'markdown' };
        let extractId;
        const { response: extracted } = await this.webRequest(op, 'extract', request, {
          onSend: (id) => {
            extractId = id;
          },
          source: { urls, extract_depth: 'advanced', reason: 'regional_operator' },
        });
        for (const page of extracted.results || []) {
          const source = websiteUrl(page.url)?.href;
          const content = page.raw_content || page.content;
          if (!links.includes(source) || typeof content !== 'string') continue;
          const statement = regionalParentStatement(
            researchPageText(content, content.length),
            archived.name,
          );
          if (!statement) continue;
          const registry =
            'https://find-and-update.company-information.service.gov.uk/company/' +
            statement.number;
          const response = await this.readPage(new URL(registry), AbortSignal.timeout(8000));
          if (
            !response.html ||
            response.http_status >= 400 ||
            response.redirect ||
            response.verification_required
          )
            continue;
          const registryText = researchPageText(response.html || '', (response.html || '').length);
          const lines = registryText.split('\n');
          const registryQuote = new RegExp(
            'Company number\\s+' + statement.number + '\\b',
            'i',
          ).exec(registryText)?.[0];
          if (
            !lines.some((line) => subjectName(line) === subjectName(statement.legal_name)) ||
            !registryQuote ||
            !/Company status\s+Active\b/i.test(registryText)
          )
            continue;
          const snapshot_id = record(source, content, 'external', extractId);
          const registry_snapshot_id = record(registry, response.html, 'node');
          if (!snapshot_id || !registry_snapshot_id) return null;
          const { parent, legal_name, number, quote, operating_quote } = statement;
          return {
            record_id: archived.id,
            website: archived.website,
            archived_name: archived.name,
            parent,
            legal_name,
            operating_quote,
            registration: {
              key: 'gb-company:' + number,
              kind: 'identifier',
              evidence: {
                field: 'legal_company_name',
                value: legal_name,
                quote,
                source_url: source,
                snapshot_id,
              },
              registry_evidence: {
                source_url: registry,
                snapshot_id: registry_snapshot_id,
                quote: registryQuote,
              },
            },
          };
        }
      }
    } catch {
      // A registry outage leaves the existing archive conflict in place.
    }
    return null;
  }
  webExtractionNeedsSingleUrl() {
    return (this.providers.webConnections || [this.providers.web]).some(
      ({ provider }) => provider === 'deepseek',
    );
  }
  requestFingerprint(request) {
    return createHash('sha256').update(JSON.stringify(request)).digest('hex');
  }
  paidRequestKey(op, kind, provider, request) {
    return this.requestFingerprint([
      op.id,
      op.scope,
      kind,
      provider.connectionId ? ['connection', provider.connectionId] : provider.provider,
      request,
    ]);
  }
  async webRequest(op, method, request, { source, onSend, exhausted } = {}) {
    const kind = 'web_' + method;
    const connections = this.providers.webConnections?.length
      ? this.providers.webConnections
      : [this.providers.web];
    const prior = op?.paid_requests || {};
    const submitted = (provider) => op && prior[this.paidRequestKey(op, kind, provider, request)];
    const sent = connections.filter(submitted);
    const fingerprint = this.requestFingerprint(request);
    const removed = Object.values(prior).find(
      (entry) =>
        entry.kind === kind &&
        entry.request_fingerprint === fingerprint &&
        ['unknown', 'pending', 'completed'].includes(entry.status) &&
        !sent.some((provider) => submitted(provider).id === entry.id),
    );
    if (removed?.status === 'completed') {
      this.settlePaidBudget(op, removed, removed.response);
      onSend?.(removed.id);
      return { response: removed.response, provider: { provider: removed.provider } };
    }
    if (removed)
      throw Object.assign(paidUnknown(), {
        paidRequest: paidRequestSummaries(op).find(({ id }) => id === removed.id),
      });
    let lastError;
    const usesPool = connections.some(({ connectionId }) => connectionId);
    for (const provider of [...sent, ...connections.filter((entry) => !submitted(entry))]) {
      const identity = provider.connectionId || provider.provider;
      if (
        !sent.includes(provider) &&
        (exhausted?.has(identity) || this.webExhaustedUntil.get(identity) > Date.now())
      )
        continue;
      try {
        if (submitted(provider)?.status === 'completed') onSend?.(submitted(provider).id);
        const response = op
          ? await this.paidRequest(
              op,
              kind,
              provider,
              request,
              null,
              (id) => {
                onSend?.(id);
                return provider[method](request, { requestId: id });
              },
              source,
            )
          : await provider[method](request);
        return { response, provider };
      } catch (error) {
        const status = error.paidRequest?.http_status || error.upstreamStatus;
        if (!usesPool || (error.paidRequest && error.paidRequest.status !== 'failed')) throw error;
        const spent = webQuotaExhausted(provider.provider, status);
        if (!spent && status !== 429) throw error;
        if (spent && !sent.includes(provider))
          this.webExhaustedUntil.set(identity, Date.now() + 5 * 60_000);
        lastError = error;
      }
    }
    if ((lastError?.paidRequest?.http_status || lastError?.upstreamStatus) === 429) throw lastError;
    throw Object.assign(lastError || new Error('已配置的搜索连接额度均已用尽'), {
      code: 'WEB_SEARCH_QUOTA_EXHAUSTED',
      status: 503,
      message: '已配置的搜索连接额度均已用尽',
    });
  }
  async paidRequest(op, kind, provider, request, onDispatch, send, source) {
    const key = this.paidRequestKey(op, kind, provider, request);
    const gate = this.operationResourceGate(op);
    const lane = kind.startsWith('model_') ? 'modelCalls' : 'webCredits';
    const planned =
      lane === 'modelCalls'
        ? 1
        : (kind === 'web_extract' ? Math.max(1, Math.ceil(request.urls.length / 5)) : 1) *
          (request.search_depth === 'advanced' || request.extract_depth === 'advanced' ? 2 : 1);
    const requests = (op.paid_requests ||= {});
    const previous = requests[key];
    if (previous?.status === 'completed') {
      this.settlePaidBudget(op, previous, previous.response);
      return previous.response;
    }
    if (previous)
      throw Object.assign(previous.status === 'failed' ? paidFailed() : paidUnknown(), {
        paidRequest: paidRequestSummaries(op).find((entry) => entry.id === key),
      });
    gate?.reserve(lane, key, planned);
    const priorResearchUsage = op.research_usage && { ...op.research_usage };
    const priorWebUsage = op.web_usage && { ...op.web_usage };
    const entry = {
      id: key,
      kind,
      provider: provider.provider,
      ...(kind.startsWith('web_')
        ? {
            ...(provider.connectionId ? { connection_id: provider.connectionId } : {}),
            request_fingerprint: this.requestFingerprint(request),
          }
        : {}),
      status: 'pending',
      started_at: new Date().toISOString(),
      ...(source ? { source } : {}),
      ...(gate ? { resource_reserved: { lane, units: planned } } : {}),
    };
    requests[key] = entry;
    if (kind === 'web_extract') {
      op.web_usage ||= { web_extract_calls: 0 };
      op.web_usage.web_extract_calls++;
      delete op.web_usage.web_extract_credits;
    }
    onDispatch?.();
    this.store.save(op);
    this.requestHeaders.set(key, ({ upstreamStatus, upstreamRequestId }) => {
      entry.http_status = upstreamStatus;
      if (upstreamRequestId) entry.upstream_request_id = upstreamRequestId;
      this.store.save(op);
    });
    let response;
    try {
      response = await send(key);
    } catch (error) {
      if (
        (isAcquisitionResourceBudget(error) || error?.notDispatched === true) &&
        !entry.http_status
      ) {
        gate?.release(lane, key);
        delete requests[key];
        op.research_usage = priorResearchUsage;
        op.web_usage = priorWebUsage;
        this.store.save(op);
        throw error;
      }
      const knownFailure =
        error.upstreamStatus >= 400 && error.upstreamStatus < 500 && error.upstreamStatus !== 408;
      entry.status = knownFailure ? 'failed' : 'unknown';
      entry.duration_ms = Math.max(0, Date.now() - Date.parse(entry.started_at));
      entry.http_status ??= error.upstreamStatus;
      entry.upstream_request_id ??= error.upstreamRequestId;
      entry.error_category =
        error.category ||
        (kind.startsWith('web_') && webQuotaExhausted(provider.provider, entry.http_status)
          ? 'insufficient_balance'
          : undefined) ||
        {
          402: 'insufficient_balance',
          408: 'timeout',
          429: 'rate_limit',
        }[entry.http_status] ||
        (entry.http_status >= 500
          ? 'server_error'
          : knownFailure
            ? 'http_rejection'
            : 'response_unknown');
      if (
        lane === 'webCredits' &&
        knownFailure &&
        (webQuotaExhausted(provider.provider, entry.http_status) || entry.http_status === 429)
      )
        gate?.release(lane, key);
      this.store.save(op);
      const summary = paidRequestSummaries(op).find(({ id }) => id === key);
      console.warn('获客供应商请求', JSON.stringify({ operation_id: op.id, ...summary }));
      throw Object.assign(knownFailure ? paidFailed() : paidUnknown(), { paidRequest: summary });
    } finally {
      this.requestHeaders.delete(key);
    }
    entry.duration_ms = Math.max(0, Date.now() - Date.parse(entry.started_at));
    this.confirmPaidRequest(op, entry, response);
    console.info(
      '获客供应商请求',
      JSON.stringify({
        operation_id: op.id,
        ...paidRequestSummaries(op).find((r) => r.id === key),
      }),
    );
    return response;
  }
  settlePaidBudget(op, entry, response) {
    if (!entry.resource_reserved) return;
    const { lane, units } = entry.resource_reserved;
    const reported = response?.usage?.credits;
    this.operationResourceGate(op)?.settle(
      lane,
      entry.id,
      lane === 'webCredits' && Number.isSafeInteger(reported) && reported >= 0 ? reported : units,
    );
  }
  subjectAcquisitionIdentity(op, page, item, research, archiveName) {
    const identity = research.company_identity;
    const archivedName =
      archiveName &&
      !op.related_website &&
      archivedTradingName(page, identity, archiveName, domainKey(item.source_url));
    const operatorEvidence = [
      ...(identity.evidence || []),
      ...(research.facts || []).filter(({ field }) =>
        ['actual_country', 'address'].includes(field),
      ),
    ];
    return {
      operation_id: op.id,
      source_url: item.source_url,
      source_kind: item.source_kind || 'website',
      ...(op.discovery_sources?.length ? { discovery_sources: op.discovery_sources } : {}),
      name: identity.name,
      website_name: identity.website_name,
      legal_name: identity.legal_name,
      aliases: [...new Set([...(identity.aliases || []), archivedName?.value].filter(Boolean))],
      ...(archivedName ? { archived_name_evidence: archivedName } : {}),
      registration:
        op.regional_operator?.registration || verifiedRegistration(identity, research.facts),
      identity_resolution: operatorEvidenceResolution,
      operator_evidence: operatorEvidence,
      operator_statements: verifiedOperatorStatements(page, identity, item.source_url),
      mode: op.input.review ? 'manual' : 'automatic',
      job_id: op.input.review?.job_id || item.job_id,
    };
  }
  resolveArchiveWithKnownComparison(acquisition) {
    if (!this.feishu.probeAcquisitionIdentity) return undefined;
    const initial = this.feishu.probeAcquisitionIdentity(acquisition);
    if (initial.status !== 'ambiguous') return initial;
    const comparisons = initial.comparators.flatMap(({ record_id, name, website }) => {
      const saved = this.store.companyIdentity(record_id, website, name);
      if (saved?.status !== 'legal_name_self_reported' || !saved.legal_name) return [];
      const evidence = (saved.evidence || []).filter(({ snapshot_id, source_url, quote }) => {
        if (!snapshot_id || !quote || domainKey(source_url) !== domainKey(website)) return false;
        const capture = this.store.snapshotById(snapshot_id, { verify: true });
        return (
          capture?.status === 'ok' &&
          capture.final_url === source_url &&
          researchPageText(capture.content || '', (capture.content || '').length).includes(quote)
        );
      });
      return evidence.length
        ? [
            {
              record_id,
              name,
              source_url: website,
              legal_name: saved.legal_name,
              registration: verifiedRegistration(saved),
              evidence,
            },
          ]
        : [];
    });
    if (!comparisons.length) return initial;
    acquisition.comparisons = comparisons;
    return this.feishu.probeAcquisitionIdentity(acquisition);
  }
  operationResourceGate(op) {
    const budget = op.resourceBudget;
    return budget && createAcquisitionResourceGate(this.store, budget.jobId, budget.limits);
  }
  operationDirectReader(op) {
    const gate = this.operationResourceGate(op);
    if (!gate) return undefined;
    return async (url, signal) => {
      signal?.throwIfAborted();
      const sequence = (op.direct_sequence || 0) + 1;
      const id = op.id + ':direct:' + sequence;
      gate.reserve('directReads', id);
      op.direct_sequence = sequence;
      this.store.save(op);
      try {
        const response = await this.readPage(url, signal);
        gate.settle('directReads', id, 1);
        return response;
      } catch (error) {
        if (error?.notDispatched === true || isAcquisitionResourceBudget(error)) {
          gate.release('directReads', id);
        } else gate.settle('directReads', id, 1);
        throw error;
      }
    };
  }
  confirmPaidRequest(op, entry, response) {
    entry.status = 'completed';
    entry.response = response;
    if (entry.kind.startsWith('model_')) addModelTokens(op.research_usage, response);
    if (Number.isFinite(response?.usage?.credits) && response.usage.credits >= 0)
      entry.usage = { credits: response.usage.credits };
    if (entry.kind === 'web_extract') {
      const extracts = Object.values(op.paid_requests).filter(({ kind }) => kind === 'web_extract');
      if (extracts.every(({ usage }) => usage))
        op.web_usage.web_extract_credits = extracts.reduce(
          (sum, { usage }) => sum + usage.credits,
          0,
        );
    }
    this.store.save(op);
    this.settlePaidBudget(op, entry, response);
  }
  async reconcilePaidRequests(op, { deferExternal = false } = {}) {
    for (const entry of Object.values(op.paid_requests || {})) {
      if (!['pending', 'unknown'].includes(entry.status)) continue;
      if (entry.kind.startsWith('web_') && webQuotaExhausted(entry.provider, entry.http_status)) {
        this.operationResourceGate(op)?.release('webCredits', entry.id);
        entry.status = 'failed';
        entry.error_category = 'insufficient_balance';
        this.store.save(op);
        continue;
      }
      const service = entry.kind.startsWith('model_')
        ? this.providers.model
        : entry.provider === 'anysearch'
          ? this.providers.anySearch
          : entry.connection_id
            ? this.providers.webConnections?.find(
                ({ connectionId }) => connectionId === entry.connection_id,
              )
            : this.providers.webConnections?.find(
                ({ provider, connectionId }) => provider === entry.provider && !connectionId,
              ) || this.providers.web;
      if (entry.provider !== service?.provider) {
        if (deferExternal && entry.kind === 'web_extract') continue;
        return false;
      }
      const lookup = await Promise.resolve()
        .then(() =>
          service.reconcile?.({
            id: entry.id,
            kind: entry.kind,
            signal: AbortSignal.timeout(3000),
          }),
        )
        .catch(() => null);
      if (lookup?.status === 'failed' || (lookup?.status === 'completed' && lookup.response)) {
        if (Number.isInteger(lookup.http_status)) entry.http_status = lookup.http_status;
        if (lookup.upstream_request_id) entry.upstream_request_id = lookup.upstream_request_id;
      }
      if (lookup?.status === 'completed' && lookup.response) {
        this.confirmPaidRequest(op, entry, lookup.response);
      } else if (lookup?.status === 'failed') {
        entry.status = 'failed';
        if (entry.http_status === 402) entry.error_category = 'insufficient_balance';
        this.store.save(op);
      } else {
        if (entry.status !== 'unknown') {
          entry.status = 'unknown';
          this.store.save(op);
        }
        if (!(deferExternal && entry.kind === 'web_extract')) return false;
      }
    }
    return true;
  }
  operationProgress(id) {
    const op = this.store.get(id);
    if (!op) return null;
    return {
      id: op.id,
      stage: op.stage,
      collection_attempts: op.collection_attempts || [],
      research_usage: op.research_usage,
      web_usage: op.web_usage,
      requests: paidRequestSummaries(op),
    };
  }
  async discoveryReady(id) {
    const op = this.store.get(id);
    return !op || this.reconcilePaidRequests(op);
  }
  async researchPageEvidence(
    page,
    op,
    {
      input,
      researchTarget,
      item,
      domain,
      conditionsKey,
      admissionVersion,
      unified,
      bypassExclusion,
      identityVersion,
      review,
      subjectFlow,
      prior,
      focus,
      changed,
      extractOnly,
      check = () => {},
    },
  ) {
    check();
    const finalize = subjectFlow && prior && !focus;
    const proof =
      subjectFlow && createAcquisitionProof(changed ? { ...page, research_pages: changed } : page);
    const fields = focus && fieldsForGap(focus);
    const request = finalize
      ? null
      : proof
        ? proof.request(focus ? researchTarget : { product_scope: 'all', country: 'worldwide' }, {
            focus: fields || undefined,
          })
        : {
            messages: companyResearchRequest(page, researchTarget).messages,
            schema: unified ? websiteAdmissionResearchSchema : companyResearchSchema,
          };
    if (request)
      op.research_usage.input_chars += subjectFlow
        ? request.messages[1].content.length
        : page.input_stats.inputChars;
    const cacheKey = finalize
      ? prior.cacheKey
      : researchCacheKey({
          ...request,
          identity:
            unified && this.providers.model.cacheIdentity
              ? {
                  ...this.providers.model.cacheIdentity,
                  admission_version: admissionVersion,
                  evidence_version: acquisitionEvidenceVersion,
                  // This describes the model packet contract, not the job scheduler.
                  ...(subjectFlow ? { workflow_version: 'subject-evidence-v1' } : {}),
                  ...(identityVersion
                    ? {
                        identity_version: identityVersion,
                        subject: acquisitionUrl(item.source_url),
                      }
                    : {}),
                  content_hashes: page.collection_attempts
                    .filter((attempt) => attempt.status === 'ok')
                    .map(({ final_url, content_hash }) => [final_url, content_hash]),
                }
              : this.providers.model.cacheIdentity,
        });
    if (identityVersion && !finalize) {
      (op.research_trace ||= []).push({
        stage: 'extraction',
        request_key: cacheKey,
        admission_version: admissionVersion,
        identity_version: identityVersion,
        evidence_version: acquisitionEvidenceVersion,
        ...(focus ? { focus } : {}),
        subject: acquisitionUrl(item.source_url),
        snapshot_ids: page.collection_attempts
          .filter((attempt) => attempt.status === 'ok')
          .map((attempt) => attempt.snapshot_id),
      });
    }
    let response = finalize ? prior.response : undefined;
    let parsed = finalize ? prior.parsed : undefined;
    let prepared = finalize ? prior.prepared : undefined;
    let supplemental = prior?.supplemental || [];
    const hydrate = (result) => (proof ? proof.hydrate(result) : result);
    if (!finalize && cacheKey && typeof this.store.modelResponse === 'function') {
      try {
        response = this.store.modelResponse(cacheKey);
        if (!response && !item.target_record_id && !bypassExclusion) {
          response = this.store.reviewResponse(conditionsKey, domain, cacheKey);
        }
        // Replay through today's evidence and policy checks, never cached
        // eligibility, scores, customer writes or a prior operation result.
        if (response) {
          prepared = hydrate(response);
          parsed = parseCompanyResearch(prepared, page, researchTarget);
        }
      } catch {
        // Corrupt/obsolete cache data is not research evidence. A fresh
        // request may replace it; cache failure must not block valid research.
        response = undefined;
        prepared = undefined;
      }
    }
    const extractionFromCache = finalize ? prior.extractionFromCache : Boolean(parsed);
    if (identityVersion && !finalize) op.research_trace.at(-1).reused = extractionFromCache;
    if (extractionFromCache && !finalize) {
      op.research_usage.cache_hits++;
      op.research_usage.input_tokens ??= 0;
      op.research_usage.output_tokens ??= 0;
    } else if (!finalize) {
      // Count attempts before the network call, including an unknown remote
      // outcome; this is not a claim that the provider charged a given amount.
      const start = () => {
        op.research_usage.model_calls++;
        if (item.target_record_id || bypassExclusion) this.store.save(op);
        else this.store.startModelAttempt(op, conditionsKey, domain);
      };
      if (op.recovery_version) {
        response = await this.paidRequest(
          op,
          'model_extraction',
          this.providers.model,
          [cacheKey, request],
          start,
          (id) => this.providers.model.research(request, { requestId: id }),
        );
      } else {
        start();
        response = await this.providers.model.research(request);
        addModelTokens(op.research_usage, response);
      }
      op.research_response = response;
      this.store.save(op);
      check();
      prepared = hydrate(response);
      parsed = parseCompanyResearch(prepared, page, researchTarget);
    }
    if (subjectFlow && !finalize) {
      if (focus) {
        const current = readResearchJson(prepared);
        const merged = readResearchJson(prior.prepared);
        const extra = parsed.facts.filter(({ field }) => fields.includes(field));
        supplemental = [...supplemental, ...extra];
        supplemental = [
          ...new Map(supplemental.map((fact) => [canonicalJson(fact), fact])).values(),
        ];
        for (const field of fields)
          if (merged[field] == null && current[field] != null) merged[field] = current[field];
        prepared = {
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(merged) } }],
        };
        parsed = parseCompanyResearch(prepared, page, researchTarget, undefined, supplemental);
      }
      const audit = (op.proof_research ||= []);
      const proofKey =
        cacheKey || createHash('sha256').update(canonicalJson(request)).digest('hex');
      if (!audit.some(({ request_key }) => request_key === proofKey)) {
        audit.push({
          request_key: proofKey,
          focus: focus || null,
          decision_input: request.messages[1].content,
          blocks: proof.blocks.map(({ text, ...block }) => block),
          model_output: readResearchJson(response),
        });
      }
      if (!extractionFromCache && cacheKey) {
        try {
          this.store.saveModelResponse(cacheKey, response);
        } catch {
          op.research_usage.cache_unavailable = true;
        }
      }
      this.store.save(op);
    }
    if (extractOnly)
      return { response, prepared, parsed, cacheKey, extractionFromCache, supplemental };
    let operatorFacts = supplemental;
    if (review?.decision) {
      const { decision } = review;
      const { source_url, identity_quote, operating_quote, company_name, product, admission_fact } =
        decision;
      const normalize = (value) =>
        value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
      const origins = page.evidence_by_url?.get(source_url)?.origins || [];
      const contains = (quote) =>
        origins.some(({ text }) => normalize(text).includes(normalize(quote)));
      const identityMatches =
        !parsed.company_identity.name ||
        [
          parsed.company_identity.name,
          parsed.company_identity.website_name,
          ...parsed.company_identity.aliases,
        ].some((name) => subjectName(name) === subjectName(company_name));
      if (
        !contains(identity_quote) ||
        !contains(operating_quote) ||
        !identityMatches ||
        !normalize(identity_quote).includes(normalize(company_name)) ||
        !normalize(operating_quote).includes(normalize(product))
      ) {
        return {
          response,
          cacheKey,
          extractionFromCache,
          parsed: {
            ...parsed,
            product_match: 'unknown',
            review_required: true,
            reason: '人工裁定引文未能从本次官网快照核对，或与已取得的经营主体冲突',
          },
        };
      }
      const evidence = (field, value, quote) => ({
        field,
        value,
        quote,
        source_url,
        method: 'manual_review',
      });
      operatorFacts = [
        ...supplemental,
        ...(!parsed.company_identity.name
          ? [evidence('company_name', company_name, identity_quote)]
          : []),
        ...(!parsed.company_identity.legal_name
          ? [evidence('legal_company_name', company_name, identity_quote)]
          : []),
        ...(parsed.entity_type === 'unknown'
          ? [evidence('entity_type', 'business', identity_quote)]
          : []),
        evidence('admission_facts', admission_fact, operating_quote),
        { ...evidence('products', product, operating_quote), window_use: 'window_covering' },
      ];
      parsed = parseCompanyResearch(prepared, page, researchTarget, undefined, operatorFacts);
    }
    applyRegionalOperator(parsed, op.regional_operator);
    if (
      parsed.product_match === 'matched' &&
      parsed.company_identity?.name &&
      ![parsed.customer_type_match, parsed.country_match, parsed.profile_match].includes(
        'not_matched',
      ) &&
      (unified
        ? parsed.eligibility?.status === 'eligible'
        : parsed.eligibility?.status !== 'rejected')
    ) {
      const sources = activitySources(parsed.facts, page.source_url, page.research_pages);
      let verdict = { result: 'uncertain', reason: '官网经营用途缺少可复核的原文', sources: [] };
      if (sources.length) {
        const trace = identityVersion && {
          stage: 'activity',
          versions: {
            admission_version: admissionVersion,
            identity_version: identityVersion,
            evidence_version: acquisitionEvidenceVersion,
            subject:
              verifiedRegistration(parsed.company_identity, parsed.facts)?.key ||
              acquisitionUrl(item.source_url),
          },
          snapshot_ids: [
            ...new Set(
              [
                ...sources,
                ...parsed.company_identity.evidence,
                ...parsed.facts.filter(({ field }) => field === 'admission_facts'),
              ]
                .map(({ snapshot_id }) => snapshot_id)
                .filter(Boolean),
            ),
          ],
        };
        if (trace) (op.research_trace ||= []).push(trace);
        try {
          verdict = await verifyCompanyActivity(
            this.providers.model,
            this.store,
            op.research_usage,
            sources,
            input,
            {
              name: parsed.company_identity.name,
              website: page.source_url,
              identity_evidence: parsed.company_identity.evidence
                .slice(0, 6)
                .map(({ value, quote, source_url }) => ({ value, quote, source_url })),
              ...(unified
                ? {
                    admission_evidence: parsed.facts
                      .filter((f) => f.field === 'admission_facts')
                      .map(({ value, quote, source_url }) => ({ value, quote, source_url })),
                  }
                : {}),
              homepage: page.research_pages
                .find(
                  (p) =>
                    domainKey(p.source_url) === domain && new URL(p.source_url).pathname === '/',
                )
                ?.text?.slice(0, 1200),
            },
            trace,
            op.recovery_version &&
              ((request, key) => {
                check();
                return this.paidRequest(
                  op,
                  'model_activity',
                  this.providers.model,
                  [key, request],
                  () => {
                    op.research_usage.model_calls++;
                    op.research_usage.input_chars += request.messages[1].content.length;
                  },
                  (id) => this.providers.model.research(request, { requestId: id }),
                );
              }),
            proof || undefined,
          );
        } catch (error) {
          if (recoverySignal(error)) throw error;
          verdict.reason = '官网业务独立模型复核未完成，待重新核实';
        }
      }
      parsed = parseCompanyResearch(
        prepared,
        page,
        researchTarget,
        verdict.result === 'relevant' ? verdict.sources : [],
        operatorFacts,
      );
      applyRegionalOperator(parsed, op.regional_operator);
      parsed.activity_verification = {
        result: verdict.result,
        reason: verdict.reason,
        sources: verdict.sources.map(({ source_url, quote, snapshot_id, quote_offset }) => ({
          source_url,
          quote,
          ...(snapshot_id ? { snapshot_id, quote_offset } : {}),
        })),
      };
      if (verdict.result !== 'relevant' || parsed.product_match !== 'matched') {
        parsed.ok = false;
        parsed.product_match = verdict.result === 'unrelated' ? 'not_matched' : 'unknown';
        parsed.product_relation = { status: parsed.product_match, kind: null };
        parsed.review_required = parsed.product_match === 'unknown';
        parsed.reason = verdict.reason;
        parsed.assessment_opportunities = [];
      }
    }
    return { response, parsed, cacheKey, extractionFromCache };
  }
  async persistIncompleteAssessment(op, input, item, reason, checkedUrls, partialResearch = {}) {
    const customer = await this.feishu.record(item.target_record_id);
    if (
      !domainKey(item.source_url) ||
      domainKey(customerWebsite(customer)) !== domainKey(item.source_url)
    )
      throw conflict('未完成研究的客户主体不一致，停止写入');
    op.research = {
      ...partialResearch,
      ok: false,
      source_url: item.source_url,
      company_name: null,
      entity_type: 'unknown',
      assessment_opportunities: partialResearch.assessment_opportunities || [],
      facts: partialResearch.facts || [],
      checked_urls: checkedUrls,
      incomplete_reason: reason,
    };
    const previous = this.assessments.latest(item.target_record_id);
    const retainPriorEvidence =
      !op.research.assessment_opportunities.length &&
      previous &&
      domainKey(previous.website) === domainKey(item.source_url) &&
      this.supplements
        .confirmations(item.target_record_id, item.source_url)
        .some((c) => c.category === 'assessment');
    if (retainPriorEvidence)
      Object.assign(op.research, {
        company_name: previous.companyName,
        entity_type: previous.entityType,
        assessment_opportunities: previous.opportunities,
        facts: previous.facts,
        ...(previous.supplyOpportunity
          ? {
              product_relation: {
                kind: 'potential_input',
                basis_product: previous.supplyOpportunity.basisProduct,
              },
            }
          : {}),
        incomplete_reason: '本轮官网研究未完成，沿用此前官网证据与人工确认资料。' + reason,
      });
    op.assessment = assessCompany({
      research: applySupplementsToResearch(
        op.research,
        this.supplements.confirmations(item.target_record_id, item.source_url),
      ),
      target: input,
      id: assessmentId(this.assessments.scope, op.id),
    });
    resolveConfirmedPending(
      op.assessment,
      this.supplements.confirmations(item.target_record_id, item.source_url),
    );
    op.action = 'update';
    op.recordId = item.target_record_id;
    op.source_url = item.source_url;
    op.fields = {
      用户评级: assessmentRating(op.assessment),
      ...(!retainPriorEvidence ? { 最近研究时间: Date.parse(op.assessment.evaluatedAt) } : {}),
    };
    const fields = await this.feishu.fields();
    for (const [key, value] of Object.entries(assessmentSummaryFields(op.assessment)))
      if (fields.some((field) => field.field_name === key && field.type === 1))
        op.fields[key] = value || null;
    if (fields.some((f) => f.field_name === '评级依据' && f.type === 1))
      op.fields['评级依据'] = op.assessment.reason;
    return this.writePreparedAssessment(op);
  }
  // 档案身份（无独立官网）：主页正文逐字命中公司名 + 属地 + 窗饰品类别词时受控入库。
  // 评级强制 B/C（绝不 A），默认不自动首发；官网字段留空，主页链接只存首级路径。
  async ingestProfileIdentity(op, input, item, { check = () => {}, signal } = {}) {
    if (item.target_record_id) return null;
    const profile = websiteUrl(
      item.discovery_profile_url ||
        item.third_party_profile_url ||
        item.social_profile_url ||
        item.source_url,
    );
    const name = item.discovery_profile_name || item.directory_name || item.source_title || '';
    if (!profile || !name) return null;
    const profileUrl = profileFirstLevelPath(profile.href);
    if (!profileUrl) return null;
    let text = '';
    try {
      const response = await this.readPage(profile, signal);
      if (response.redirect) {
        const next = websiteRedirectUrl(response.redirect, profile);
        if (next) {
          const follow = await this.readPage(next, signal);
          text = researchPageText(follow.html || '');
        }
      } else {
        text = researchPageText(response.html || '');
      }
    } catch {
      return null;
    }
    const match = profileIdentityMatch({
      text,
      name,
      country: item.target_country || input.country,
    });
    if (!match) return null;
    check();
    const country = countryFor(match.country)?.name || input.country;
    op.identity_source = 'profile';
    op.research = {
      source_url: profile.href,
      company_name: name,
      company_identity: {
        name,
        website_name: null,
        legal_name: null,
        aliases: [],
        status: 'unverified',
        evidence: [],
      },
      entity_type: 'business',
      actual_country: country,
      products: [],
      facts: [],
      assessment_opportunities: [],
      product_match: 'matched',
      eligibility: { status: 'insufficient_evidence', code: 'official_site_missing' },
      review_required: false,
      identity_source: 'profile',
      profile_url: profileUrl,
    };
    op.assessment = {
      id: assessmentId(this.assessments.scope, op.id),
      ruleVersion: ASSESSMENT_RULE_VERSION,
      evaluatedAt: new Date().toISOString(),
      source: 'profile_identity',
      identity_source: 'profile',
      website: '',
      profileUrl,
      companyName: name,
      target: { product: input.product, country: input.country },
      grade: match.grade,
      status: match.grade === 'B' ? '可开发' : '低投入开发',
      matchLevel: '潜在匹配',
      prioritySignals: [],
      score: 0,
      complete: false,
      direction: null,
      product: input.product,
      dimensions: {},
      missing: ['无独立官网，按档案身份入库'],
      opportunities: [],
      facts: [],
      entityType: 'business',
      checkedUrls: [profile.href],
      assumed: false,
      incompleteReason: null,
      supplyOpportunity: null,
    };
    op.assessment.reason = formatAssessmentReason(op.assessment);
    op.stage = 'prepare';
    op.action = 'insert';
    op.recordId = undefined;
    op.source_url = profile.href;
    const raw = {
      公司名称: name,
      国家: country,
      来源链接: profile.href,
      画像JSON: JSON.stringify({ identity_source: 'profile', profile_url: profileUrl }),
      首次发现时间: Date.now(),
      开发状态: '待开发',
      最近研究时间: Date.now(),
      用户评级: assessmentRating(op.assessment),
    };
    const definitions = await this.feishu.fields();
    if (definitions.some((f) => f.field_name === '评级依据' && f.type === 1))
      raw['评级依据'] = op.assessment.reason;
    const fields = this.feishu.localFirst
      ? encodeCustomerFields(raw, definitions)
      : encodeResearchFields(raw, definitions);
    if (!Object.keys(fields).length) throw new Error('没有可更新字段');
    op.fields = fields;
    this.store.save(op);
    return await this.writePreparedAssessment(op);
  }
  async writePreparedAssessment(op) {
    if (op.action === 'insert') {
      const stopped = this.stopForAcquisitionLocation(op, fieldText(fieldValue(op.fields, '国家')));
      if (stopped) return stopped;
    }
    if (
      op.action === 'insert' &&
      op.input?.input?.country !== WORLDWIDE_COUNTRY &&
      op.research?.target_market?.status === 'not_matched'
    )
      return this.rejectNewCandidate(op, '官网明确不服务本次目标市场');
    if (op.action === 'insert') {
      const countryField = canonicalCustomerFields(op.fields)['国家'];
      const storedCountry = countryFor(typeof countryField === 'string' ? countryField : null);
      const researchedCountry = countryFor(op.research?.actual_country);
      if (
        (op.research?.market_conflict && !researchedCountry) ||
        (storedCountry && researchedCountry && storedCountry.code !== researchedCountry.code)
      ) {
        delete op.fields['国家'];
      }
    }
    if (
      op.action === 'insert' &&
      op.admission_version === websiteAdmissionVersion &&
      op.identity_source !== 'profile' &&
      (op.research?.eligibility?.status !== 'eligible' ||
        op.research?.product_match !== 'matched' ||
        op.research?.activity_verification?.result !== 'relevant' ||
        !['legal_name_self_reported', 'website_name_only'].includes(
          op.research?.company_identity?.status,
        ))
    )
      throw new Error('当前官网未通过主体与经营准入核对，停止入库');
    op.stage = 'persist';
    this.store.save(op);
    try {
      const written = await this.feishu.write(
        op.action,
        op.fields,
        op.recordId,
        op.clientToken,
        op.acquisition,
      );
      if (written.acquisition_conflict || written.acquisition_duplicate)
        return await this.finishAcquisitionMatch(op, {
          conflict: written.acquisition_conflict,
          record_id: written.record_id,
        });
      op.recordId = written.record_id;
      this.store.save(op);
      if (!(await this.verify(op))) throw new Error('客户档案保存后读回不一致');
      return await this.finishWritten(op);
    } catch (error) {
      if (error.code === identityIntegrityCode) throw error;
      if (this.feishu.localFirst && error.status >= 400 && error.status < 500)
        op.local_write_blocked = true;
      op.state = 'uncertain';
      this.store.save(op);
      throw conflict(
        op.stage === 'assessment'
          ? '客户资料已更新，最新评估保存待核对；勿重复研究'
          : this.feishu.localFirst
            ? '本地客户档案保存结果待核对，未重复保存'
            : '飞书写入结果待核对，未自动重复写入',
      );
    }
  }
  async verify(op) {
    if (!op.recordId) return false;
    const record = await this.feishu.record(op.recordId);
    if (op.identity_source === 'profile') {
      if (
        customerWebsite(record) ||
        customerProfileUrl(record) !== (op.assessment?.profileUrl || op.research?.profile_url || '')
      )
        return false;
    } else {
      // 企业官网已规范为根域（origin），读回校验按域名比对，不再要求整条网址一致。
      if (domainKey(customerWebsite(record)) !== domainKey(op.source_url)) return false;
    }
    const fields = this.feishu.localFirst
      ? op.fields
      : encodeCustomerFields(op.fields, await this.feishu.fields());
    return Object.entries(fields).every(([key, value]) => {
      if (['公司名称', '客户名称'].includes(key))
        return (
          fieldText(record.fields?.['公司名称'] || record.fields?.['客户名称']) === fieldText(value)
        );
      if (value === null) return fieldText(fieldValue(record.fields, key)) === '';
      const expected = Array.isArray(value)
        ? fieldText(value)
        : typeof value === 'object'
          ? value.link || value.text
          : value;
      if (typeof expected === 'number') return Number(fieldValue(record.fields, key)) === expected;
      return fieldText(fieldValue(record.fields, key)) === expected;
    });
  }
  async finishWritten(op) {
    op.recordVerifiedAt ||= new Date().toISOString();
    if (op.research?.company_identity && op.recordId) {
      const name = op.fields?.['公司名称'] || op.fields?.['客户名称'];
      if (name)
        this.store.saveCompanyIdentity(
          op.recordId,
          op.source_url,
          name,
          op.research.company_identity,
        );
    }
    if (op.assessment) {
      op.stage = 'assessment';
      this.store.save(op);
      this.assessments.save(op.assessment, await this.feishu.record(op.recordId));
    }
    this.feishu.persist?.(op.recordId);
    const capture = op.acquisition && this.feishu.confirmAcquisition(op.recordId, op.id);
    if (capture) this.recordAcquisitionSource(op, op.recordId);
    const output = this.output(op, {
      research: op.research,
      row: {
        result: op.action === 'insert' ? 'inserted' : 'updated',
        source_url: op.source_url,
        record_id: op.recordId,
        ...(capture ? { capture } : {}),
      },
      reason: op.assessment
        ? op.assessment.incompleteReason
          ? '研究资料不足，已保存待核实评级与最新依据并核对'
          : '企业资料与当前评级已读回，最新评估依据已保存'
        : this.feishu.localFirst
          ? '客户档案已保存至本地数据库，飞书同步在后台核对'
          : op.action === 'insert'
            ? '飞书新增并读回核验成功'
            : '飞书更新并读回核验成功',
    });
    return this.store.completeResearch(
      op,
      output,
      exclusionConditionsKey(op.input.input),
      op.input.item.source_url,
    );
  }
  recordAcquisitionSource(op, recordId) {
    const identityOnly = op.identity_only === true;
    this.feishu.observeAcquisition(
      recordId,
      op.id,
      {
        ...op.acquisition,
        ...(op.discovery_sources?.length || op.input.item.discovery_sources?.length
          ? { discovery_sources: op.discovery_sources || op.input.item.discovery_sources }
          : {}),
        research_trace: op.research_trace,
        target_market: op.research?.target_market,
        facts: op.research?.facts?.filter((f) =>
          (identityOnly
            ? ['legal_company_name', 'company_name']
            : [
                'products',
                'actual_country',
                'legal_company_name',
                'company_name',
                'admission_facts',
                'service_areas',
                'exclusive_service_areas',
                'excluded_service_areas',
              ]
          ).includes(f.field),
        ),
        ...(identityOnly
          ? { identity_only: true }
          : {
              eligibility: op.research?.eligibility,
              activity: op.research?.activity_verification,
              opportunities: op.research?.assessment_opportunities,
            }),
        checked_at: new Date().toISOString(),
      },
      !identityOnly && op.research?.products
        ? researchFields(op.research, op.evidence || {}, {}, [])
        : {},
    );
  }
  previouslyVerifiedSubject(page, item, op, target) {
    const successful = page.collection_attempts.filter(({ status }) => status === 'ok');
    const hashes = [...new Set(successful.map(({ content_hash }) => content_hash))].sort();
    if (
      !hashes.length ||
      !this.providers.model.cacheIdentity ||
      page.website_metadata?.addresses?.some(({ country }) =>
        isExcludedAcquisitionLocation(country),
      )
    )
      return null;
    const key = researchCacheKey({
      messages: [hashes, target],
      schema: websiteAdmissionResearchSchema,
      identity: {
        ...this.providers.model.cacheIdentity,
        admission: op.admission_version,
        identity: op.identity_version,
        evidence: acquisitionEvidenceVersion,
        prompt: companyResearchRequest(page, target).messages[0].content,
      },
    });
    if (!key) return null;
    op.content_key = key;
    const domain = domainKey(item.source_url);
    for (const previous of this.feishu.acquisitionSourcesByContent(key)) {
      if (!previous.registration || domainKey(previous.source_url) === domain) continue;
      if (item.source_title && subjectName(item.source_title) !== subjectName(previous.name))
        continue;
      const locate = ({ quote, value, field }) =>
        [...page.evidence_by_url].flatMap(([source_url, page]) =>
          page.origins
            .filter(({ text }) => text.includes(quote))
            .map(({ text, snapshotId }) => ({
              field,
              value,
              quote,
              source_url,
              snapshot_id: snapshotId,
              quote_offset: text.indexOf(quote),
            })),
        )[0];
      const evidence = locate(previous.registration.evidence);
      const address = previous.registration.address_evidence;
      const address_evidence = address && locate(address);
      if (!evidence || (address && !address_evidence)) continue;
      op.acquisition = {
        operation_id: op.id,
        source_url: item.source_url,
        source_kind: item.source_kind || 'website',
        job_id: item.job_id,
        name: previous.name,
        registration: {
          ...previous.registration,
          evidence,
          ...(address_evidence ? { address_evidence } : {}),
        },
        content_key: key,
        mode: 'automatic',
      };
      op.research = {
        company_name: previous.name,
        facts: [evidence, address_evidence].filter(Boolean),
        checked_urls: page.checked_urls,
      };
      op.research_trace = [
        {
          stage: 'known_subject',
          request_key: key,
          subject: previous.registration.key,
          reused: true,
          snapshot_ids: successful.map(({ snapshot_id }) => snapshot_id),
        },
      ];
      op.research_usage.cache_hits++;
      return previous.record_id;
    }
    return null;
  }
  async finishAcquisitionMatch(op, match) {
    const source_url = op.acquisition.source_url;
    op.acquisition_match = match;
    this.store.save(op);
    if (match.record_id) {
      const record = await this.feishu.record(match.record_id);
      const stopped = this.stopForAcquisitionLocation(
        op,
        fieldText(fieldValue(record.fields, '国家')),
      );
      if (stopped) return stopped;
      if (op.acquisition.mode === 'automatic') this.assertAutomaticIdentityIntegrity();
      this.recordAcquisitionSource(op, match.record_id);
    } else {
      op.research.identity_conflict = match.conflict;
      op.research.review_required = true;
    }
    return this.store.complete(
      op,
      this.output(op, {
        research: op.research,
        outcome: match.record_id ? 'no_new_candidates' : 'review',
        reason:
          match.conflict ||
          (op.identity_only
            ? '经营主体已收录，已核对主体并记录发现来源'
            : '经营主体已收录，已保留本次发现来源'),
        row: {
          source_url,
          result: match.record_id ? 'duplicate' : 'manual_review',
          record_id: match.record_id,
        },
        skipped: match.record_id ? [{ url: source_url, domain: domainKey(source_url) }] : [],
      }),
    ).output;
  }
  async status(id, { isMaintaining = () => false, review, sourceUrl } = {}) {
    const op = this.store.get(id);
    if (!op) return { settled: false, missing: true, reason: '操作记录不存在，未自动重放' };
    if (op.state === 'completed') return { settled: true, output: op.output };
    if (this.active.has(id)) return { settled: false, reason: '仍在执行' };
    if (op.acquisition_match) {
      try {
        return {
          settled: true,
          output: await this.finishAcquisitionMatch(op, op.acquisition_match),
        };
      } catch {
        return { settled: false, reason: '既有本地档案尚未读回，未重复写入' };
      }
    }
    if (['persist', 'assessment'].includes(op.stage)) {
      this.active.add(id);
      try {
        if (op.stage === 'assessment' && op.recordVerifiedAt)
          return { settled: true, output: await this.finishWritten(op) };
        if (!op.recordId && op.acquisition) {
          op.recordId = this.feishu.acquisitionWrite(id);
          if (op.recordId) this.store.save(op);
          else if (
            op.stage === 'persist' &&
            this.feishu.localFirst &&
            op.recovery_version === 1 &&
            op.input.executionVersion === unifiedExecutionVersion &&
            op.identity_version === acquisitionIdentityVersion &&
            op.admission_version === websiteAdmissionVersion &&
            op.action === 'insert' &&
            (op.acquisition.mode === 'automatic' ||
              (op.acquisition.mode === 'manual' &&
                review &&
                sourceUrl === op.source_url &&
                op.acquisition.job_id === review.job_id &&
                canonicalJson(review) === canonicalJson(op.input.review || null) &&
                canonicalJson(review) === canonicalJson(op.acquisition.review || null))) &&
            op.acquisition.operation_id === id &&
            op.acquisition.source_url === op.source_url &&
            op.input.item?.source_url === op.source_url &&
            op.clientToken &&
            op.fields &&
            !op.local_write_blocked &&
            !isMaintaining()
          ) {
            if (op.acquisition.mode === 'automatic') this.assertAutomaticIdentityIntegrity();
            return { settled: true, output: await this.writePreparedAssessment(op) };
          }
        } else if (!op.recordId && op.action === 'insert') {
          const candidates = recordsForDomain(
            await this.feishu.records(),
            domainKey(op.source_url),
          );
          if (candidates.length === 1) {
            op.recordId = candidates[0].record_id;
            this.store.save(op);
          }
        }
        if (await this.verify(op)) return { settled: true, output: await this.finishWritten(op) };
      } catch (error) {
        if (error.code === identityIntegrityCode) throw error;
        /* Preserve uncertainty when the read-back service is unavailable. */
      } finally {
        this.active.delete(id);
      }
      return { settled: false, reason: '写入尚未确认，未自动重试' };
    }
    if (this.beforeAcquisitionWrite(op)) {
      if (
        !op.recovery_version &&
        (op.research_usage?.model_calls > 0 || op.web_usage?.web_extract_calls > 0)
      )
        return {
          settled: false,
          paidUnknown: true,
          reason: '旧版付费请求缺少精确编号，结果待核对',
        };
      if (await this.reconcilePaidRequests(op, { deferExternal: true }))
        return { settled: false, resumeSafe: true, reason: '从原企业操作继续' };
      return { settled: false, paidUnknown: true, reason: '付费请求结果待供应商核对' };
    }
    const output = this.output(op, { reason: '服务在写入前中断；本次企业未入库' });
    if (['extract', 'research'].includes(op.stage) && !op.action && !op.fields)
      output.retryable_before_write = true;
    this.store.complete(op, output);
    return { settled: true, output };
  }
  beforeAcquisitionWrite(op) {
    return (
      op.input.executionVersion === unifiedExecutionVersion &&
      op.state !== 'completed' &&
      ['select', 'extract', 'research', 'prepare'].includes(op.stage) &&
      !op.acquisition_match &&
      !op.action &&
      !op.fields
    );
  }
  close() {
    this.assessments.close();
    this.supplements.close();
    this.store.close();
  }
}

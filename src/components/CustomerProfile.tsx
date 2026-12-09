import { ArrowUpRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from './ui';
import { formatBeijingText, formatBeijingTime } from '../domain/date-time.mjs';
import type { AssessmentSummary } from '../services/customerAssessment';
import { ProfileOpportunities, assessmentLimitations, evidenceUrl } from './ProfileOpportunities';
import type { ManualConfirmation, SupplementContext } from '../services/leadSupplements';
import { ProfileProducts, WebsiteEvidencePanel } from './WebsiteEvidencePanel';
import { CustomerTradeRecords } from './CustomerTradeRecords';
import { CustomerDocuments } from './CustomerDocuments';
import './CustomerProfile.css';

import type { Prospect } from '../services/leadLibrary';
import { countryFor } from '../domain/country-catalog';
import { marketLabel } from '../domain/lead-library-filters';

interface ProfileLead {
  acquisitionSources?: Prospect['acquisitionSources'];
  registration?: Prospect['registration'];
  locationEvidence?: Prospect['locationEvidence'];
  facts?: { field: string; value: unknown }[];
  id?: string;
  name: string;
  website?: string;
  domain?: string;
  market?: string;
  grade: string;
  score: number | null;
  type: string;
  product: string;
  status: string;
  companyIdentity?: {
    legal_name: string | null;
    website_name: string | null;
    aliases: string[];
    status?: string;
    notes?: string[];
  } | null;
  mainProductPreference?: string;
  industryProfile?: string;
  evidence: string;
  supplyOpportunity?: string;
  demandProducts?: string;
  pendingQuestions?: string;
  serviceAreas?: string;
  address?: string;
  audience?: string;
  source: string;
  updatedAt: string | number | null;
  assessment?: AssessmentSummary | null;
  ratingReason?: string;
  confirmations?: ManualConfirmation[];
  manualPurchaseNeed?: string;
  websiteProductEvidence?: Prospect['websiteProductEvidence'];
  tradeRecords?: Prospect['tradeRecords'];
  identitySource?: 'website' | 'profile';
  profileUrl?: string;
}
const lines = (value = '') => [
  ...new Set(
    value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  ),
];
const businessLines = (value = '') =>
  lines(value).filter(
    (line) =>
      !/^(依据|原文|来源|研究限制|本轮研究限制|规则版本|评估时间)[:：]|^\[自动评估|^https?:\/\//.test(
        line,
      ),
  );
const meaningful = (value = '') =>
  value && !/^(尚无|尚未|暂无|未提供|待核实|待确认|未确认|未发现)/.test(value);
const identityKey = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, ' ');

const locationLine = (parts: unknown[]) =>
  parts
    .filter((part): part is string => typeof part === 'string' && !!part.trim())
    .map((part) => part.trim())
    .join(', ');

function factAddress(value: unknown) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const address = value as Record<string, unknown>;
  return locationLine([
    address.street,
    address.city,
    address.region,
    address.postal_code,
    address.country,
  ]);
}

function locationValues(saved: string | undefined, collected: string[], fallback: unknown[]) {
  const current = lines([saved || '', ...collected].join('\n'));
  const unique = new Map<string, string>();
  for (const value of current.length ? current : fallback) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const key = identityKey(value);
    if (!unique.has(key)) unique.set(key, value.trim());
  }
  return [...unique]
    .filter(([key]) => ![...unique.keys()].some((other) => other.startsWith(key + ', ')))
    .map(([, value]) => value);
}

export function CustomerProfile({
  lead,
  typeLabel,
  onSupplement,
  onRetryTrade,
  detailLoading,
  sourceDetails,
}: {
  lead: ProfileLead;
  typeLabel: string;
  onSupplement?: (context: SupplementContext) => void;
  onRetryTrade?: () => Promise<void>;
  detailLoading?: boolean;
  sourceDetails?: ReactNode;
}) {
  if (lead.assessment && lead.assessment.ruleVersion !== 'acquisition-v5.0')
    lead = { ...lead, assessment: null };
  const overview =
    [lead.mainProductPreference, lead.evidence, lead.industryProfile]
      .map((value) => businessLines(value).filter(meaningful))
      .find((parts) => parts.length) || [];
  const [description = '尚无已核实企业概况', ...moreOverview] = overview;
  const products = lines(lead.product);
  const opportunities = businessLines(lead.supplyOpportunity).map((line) =>
    line.replace(/（潜在供货机会）|\(潜在供货机会\)/g, '').replace(/[，,]潜在供货机会/g, ''),
  );
  const demand = businessLines(lead.demandProducts).filter(
    (line) => meaningful(line) && identityKey(line) !== identityKey(lead.manualPurchaseNeed || ''),
  );
  const profileValues = [description, ...products, ...demand, lead.manualPurchaseNeed || ''];
  const businessValues = new Set(profileValues.map(identityKey));
  const industryProfile = [...moreOverview, ...businessLines(lead.industryProfile)]
    .filter((line) => {
      const key = identityKey(line);
      if (businessValues.has(key)) return false;
      businessValues.add(key);
      return true;
    })
    .join('\n');
  const website = evidenceUrl(lead.website);
  const publicWebsite = website && new URL(website);
  // 档案身份（无独立官网）：后端写入 identitySource/profileUrl 后生效，不影响既有数据。
  const profileIdentity = lead.identitySource === 'profile' || (!lead.website && !!lead.profileUrl);
  const profileLink = lead.profileUrl || '';
  const factCountry = lead.facts?.find(({ field }) => field === 'actual_country')?.value;
  const market = lead.market?.trim()
    ? marketLabel(lead.market)
    : countryFor(typeof factCountry === 'string' ? factCountry : undefined)?.zh;
  const locations = lead.locationEvidence || [];
  const addresses = locationValues(
    lead.address,
    locations
      .filter(({ street, city, region }) => street || city || region)
      .map(({ street, city, region }) => locationLine([street, city, region])),
    (lead.facts || [])
      .filter(({ field }) => field === 'address')
      .map(({ value }) => factAddress(value)),
  );
  const serviceAreas = locationValues(
    lead.serviceAreas,
    locations
      .filter(({ street, city, region }) => !street && !city && !region)
      .map(({ name }) => name || ''),
    (lead.facts || [])
      .filter(({ field }) => field === 'service_areas')
      .flatMap(({ value }) => (Array.isArray(value) ? value : [value])),
  );
  const scopedDimensions = [lead.assessment, ...(lead.assessment?.opportunities || [])].flatMap(
    (opportunity) =>
      Object.entries(opportunity?.dimensions || {}).map(([key, dimension]) => ({
        key,
        dimension,
        opportunity,
      })),
  );
  const needsReview = (item: string) => /冲突|强制|不一致|必需/.test(item);
  const pending = [
    ...new Set(
      [
        ...[
          ...(lead.assessment?.missing || []),
          ...(lead.assessment?.opportunities || []).flatMap((o) => o.missing || []),
        ].filter(needsReview),
        ...scopedDimensions.flatMap(({ dimension }) =>
          dimension.conflict ? [dimension.missing || '经营事实存在冲突'] : [],
        ),
        ...businessLines(lead.pendingQuestions)
          .flatMap((line) => line.split(/[；;]/))
          .filter(needsReview),
      ]
        .map((item) => item.trim())
        .filter((item) => item && !/采购需求|采购方式/.test(item)),
    ),
  ];
  const supplementContext = (item: string): SupplementContext => {
    const match = scopedDimensions.find(
      ({ dimension }) => dimension.conflict && dimension.missing === item,
    );
    if (match && ['P', 'R', 'D', 'V'].includes(match.key))
      return {
        category: 'assessment',
        dimension: match.key as 'P' | 'R' | 'D' | 'V',
        product: match.opportunity?.product,
        direction: match.opportunity?.direction,
        pendingItem: item,
      };
    if (/经营法人名称/.test(item)) return { category: 'legal_name', pendingItem: item };
    return { category: 'profile', pendingItem: item };
  };
  const aliases = [
    ...new Set(
      [lead.companyIdentity?.website_name, ...(lead.companyIdentity?.aliases || [])].filter(
        (value): value is string => Boolean(value),
      ),
    ),
  ].filter(
    (value) =>
      identityKey(value) !== identityKey(lead.name) &&
      identityKey(value) !== identityKey(lead.companyIdentity?.legal_name || ''),
  );
  const markets = new Map<string, string>();
  for (const source of lead.acquisitionSources || []) {
    const market = source.target_market;
    if (market && (market.status !== 'unknown' || !markets.has(market.country)))
      markets.set(market.country, market.status);
  }
  const registrationUrl = evidenceUrl(lead.registration?.source_url);
  const registration = registrationUrl ? lead.registration : undefined;
  const legalName = lead.companyIdentity?.legal_name || registration?.legal_name;
  const extra = [
    ...Array.from(markets, ([market, status]) => [
      '是否服务' + (market === 'worldwide' ? '所选出口市场' : countryFor(market)?.zh || market),
      status === 'matched' ? '官网已确认' : status === 'not_matched' ? '官网明确不服务' : '待核实',
    ]),
    ...(aliases.length ? [['官网名称／别名', aliases.join('、')]] : []),
    ...(legalName && (registration || identityKey(legalName) !== identityKey(lead.name))
      ? [
          [
            '经营法人名称',
            legalName +
              (lead.companyIdentity?.status === 'legal_name_self_reported'
                ? '（官网自述）'
                : lead.companyIdentity?.status === 'legal_name_manual_confirmed'
                  ? '（人工确认）'
                  : ''),
          ],
        ]
      : []),
  ];
  const audience =
    (
      { B: '企业客户', C: '个人客户', BC: '企业与个人客户', 'B+C': '企业与个人客户' } as Record<
        string,
        string
      >
    )[lead.audience || ''] || lead.audience;
  function reveal(id: string) {
    const target = document.getElementById(id);
    if (!target) return;
    let panel = target.closest('details');
    while (panel) {
      panel.open = true;
      panel = panel.parentElement?.closest('details') || null;
    }
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  }
  return (
    <section className="customer-profile" aria-label="客户概览">
      {!!pending.length && (
        <section className="profile-business-card profile-pending" aria-label="需核实事项">
          <h3>需核实事项</h3>
          <p>经营事实存在冲突，自动首封暂不可发送，请先核实。</p>
          <ul>
            {pending.map((item) => (
              <li key={item}>
                <span>{formatBeijingText(item)}</span>
                {onSupplement && (
                  <button
                    className="text-link profile-supplement-link"
                    onClick={() => onSupplement(supplementContext(item))}
                    aria-label={'核实事项：' + item}
                  >
                    核实依据
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {profileIdentity && (
        <section className="profile-business-card profile-pending" aria-label="档案身份">
          <h3>档案身份 · 无独立官网</h3>
          <p>
            该客户没有独立官网，以社媒主页或名录页作为身份载体。评级限制为
            B/C，默认不自动首发；人工确认身份后方可安排发信。
          </p>
        </section>
      )}
      <div className="profile-overview">
        <div className="profile-overview-heading">
          <h3>企业概况</h3>
          {onSupplement && (
            <button className="text-link" onClick={() => onSupplement({ category: 'profile' })}>
              记录已核实信息
            </button>
          )}
        </div>
        <p className="profile-introduction">{formatBeijingText(description)}</p>
        <dl className="profile-facts">
          <div>
            <dt>客户类型</dt>
            <dd>{typeLabel}</dd>
          </div>
          {audience && (
            <div>
              <dt>服务客群</dt>
              <dd>{audience}</dd>
            </div>
          )}
          {(publicWebsite || lead.domain || profileLink) && (
            <div>
              <dt>企业官网</dt>
              <dd>
                {publicWebsite ? (
                  <a
                    className="prospect-website-link"
                    href={publicWebsite.href}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {publicWebsite.hostname + publicWebsite.pathname.replace(/\/$/, '')}
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </a>
                ) : profileIdentity && profileLink ? (
                  <a
                    className="prospect-website-link"
                    href={profileLink}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {profileLink.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </a>
                ) : (
                  lead.domain
                )}
                {profileIdentity && <span className="muted">（无独立官网 · 档案身份）</span>}
              </dd>
            </div>
          )}
          {market && (
            <div>
              <dt>经营国家</dt>
              <dd>{market}</dd>
            </div>
          )}
        </dl>
        {(addresses.length > 0 || serviceAreas.length > 0) && (
          <dl className="profile-facts profile-locations">
            {addresses.length > 0 && (
              <div>
                <dt>企业地址</dt>
                <dd>
                  {addresses.map((item) => (
                    <span key={item}>{formatBeijingText(item)}</span>
                  ))}
                </dd>
              </div>
            )}
            {serviceAreas.length > 0 && (
              <div>
                <dt>服务地区</dt>
                <dd>
                  {serviceAreas.map((item) => (
                    <span key={item}>{formatBeijingText(item)}</span>
                  ))}
                </dd>
              </div>
            )}
          </dl>
        )}
        {lead.source && (
          <p className="profile-discovery">发现来源 · {formatBeijingText(lead.source)}</p>
        )}
      </div>
      <ProfileProducts
        products={products}
        cards={lead.websiteProductEvidence}
        loading={detailLoading}
        onViewWebsite={() => reveal('profile-website-evidence')}
      />
      <section
        id="profile-opportunities"
        tabIndex={-1}
        className="profile-business-card"
        aria-label="潜在供货机会"
      >
        <h3>潜在供货机会</h3>
        {!lead.assessment && (
          <p>
            <Badge>{lead.grade}</Badge>
          </p>
        )}
        {lead.assessment?.manualOverride && (
          <p className="profile-manual-priority">
            <Badge>{lead.grade} · 人工调整</Badge>
            客户优先级已人工调整；以下自动评估依据仍保留供核对。
          </p>
        )}
        {assessmentLimitations(lead.assessment)
          .filter((text) => /失败|无法|未完成|不完整|冲突|截断/.test(text))
          .map((text) => (
            <p key={text} className="profile-opportunity-limitation">
              研究限制：{formatBeijingText(text)}
            </p>
          ))}
        {lead.assessment ? (
          <ProfileOpportunities
            assessment={lead.assessment}
            profileValues={[...businessValues]}
            tradeRecords={
              lead.tradeRecords?.status === 'matched' ? lead.tradeRecords.records : undefined
            }
            onViewTradeRecord={(id) => reveal('profile-trade-' + id)}
          />
        ) : opportunities.length ? (
          <>
            <ul>
              {opportunities.map((item) => (
                <li key={item}>{formatBeijingText(item)}</li>
              ))}
            </ul>
            <p className="profile-empty">当前仅有机会摘要，逐条经营依据尚未记录。</p>
          </>
        ) : (
          <p className="profile-empty">尚无已记录的供货机会</p>
        )}
        {demand.length > 0 && (
          <div className="profile-public-demand">
            <h4>公开采购需求</h4>
            <p>{formatBeijingText(demand.join('；'))}</p>
          </div>
        )}
        {lead.manualPurchaseNeed && (
          <div className="profile-public-demand">
            <h4>
              已确认采购需求 <small>人工确认</small>
            </h4>
            <p>{formatBeijingText(lead.manualPurchaseNeed)}</p>
          </div>
        )}
      </section>

      {lead.id && <CustomerDocuments key={lead.id} customerId={lead.id} />}
      <details className="profile-more-details profile-more">
        <summary>更多资料</summary>
        <details>
          <summary id="profile-website-evidence">官网资料</summary>
          <WebsiteEvidencePanel
            cards={lead.websiteProductEvidence}
            loading={detailLoading}
            assessment={lead.assessment}
          />
        </details>
        <CustomerTradeRecords
          trade={lead.tradeRecords}
          detailLoading={detailLoading}
          onRetry={onRetryTrade}
        />
        {sourceDetails}
        {!!lead.confirmations?.length && (
          <details className="profile-more-details profile-confirmations">
            <summary>人工确认记录（{lead.confirmations.length} 条）</summary>
            {lead.confirmations.map((confirmation) => (
              <article key={confirmation.id}>
                <strong>{formatBeijingText(confirmation.content)}</strong>
                {confirmation.product && (
                  <p>
                    对应产品：
                    {(
                      { finished: '成品', materials: '材料配件', samples: '样本展示' } as Record<
                        string,
                        string
                      >
                    )[confirmation.direction || ''] || confirmation.direction}{' '}
                    · {confirmation.product}
                  </p>
                )}
                <p className="profile-confirmation-evidence">
                  依据：{formatBeijingText(confirmation.evidence)}
                </p>
                {evidenceUrl(confirmation.sourceUrl) && (
                  <p>
                    <a
                      href={evidenceUrl(confirmation.sourceUrl)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看来源 <ArrowUpRight size={12} />
                    </a>
                  </p>
                )}
                <small>
                  {confirmation.confirmedBy} · {formatBeijingTime(confirmation.confirmedAt)}
                </small>
              </article>
            ))}
          </details>
        )}
        {(extra.length > 0 ||
          !!registration ||
          !!industryProfile ||
          !!lead.companyIdentity?.notes?.length) && (
          <details className="profile-more-details">
            <summary>更多企业资料</summary>
            <dl className="profile-extra-fields">
              {extra.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{formatBeijingText(value)}</dd>
                </div>
              ))}
              {registration && (
                <div>
                  <dt>企业登记号</dt>
                  <dd>
                    {countryFor(registration.jurisdiction)?.zh || registration.jurisdiction}
                    {' · ' + registration.number + ' '}
                    <a
                      className="text-link"
                      href={registrationUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      查看登记证据
                    </a>
                  </dd>
                </div>
              )}
              {industryProfile && (
                <div>
                  <dt>客户行业画像</dt>
                  <dd>{formatBeijingText(industryProfile)}</dd>
                </div>
              )}
              {!!lead.companyIdentity?.notes?.length && (
                <div>
                  <dt>名称核验记录</dt>
                  <dd>{formatBeijingText(lead.companyIdentity.notes.join('\n'))}</dd>
                </div>
              )}
            </dl>
          </details>
        )}
        <div className="profile-updated" aria-label="资料与评估时间">
          <span>官网取证：{formatBeijingTime(lead.updatedAt, '时间未记录')}</span>
          <span>评估更新：{formatBeijingTime(lead.assessment?.evaluatedAt, '尚未评估')}</span>
        </div>
      </details>
    </section>
  );
}

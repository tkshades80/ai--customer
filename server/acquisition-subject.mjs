import { createHash } from 'node:crypto';
import { domainKey } from './website-identity.mjs';
import { websiteUrl } from './branding.mjs';
import { countryFor } from '../src/domain/country-catalog.ts';

export const acquisitionIdentityVersion = 'registered-operator-v1';
export const operatorEvidenceResolution = 'operator-evidence-v1';
export const identityIntegrityCode = 'ACQUISITION_IDENTITY_INTEGRITY';
export const identityIntegrityMessage = '共享身份核验证据损坏，自动入库已暂停，等待修复核对';

export function acquisitionUrl(value) {
  try {
    const url = new URL(value);
    const domain = domainKey(value);
    if (!domain) return '';
    return `https://${domain}${url.pathname.replace(/\/+$/, '') || '/'}${url.search}`;
  } catch {
    return '';
  }
}

// Remove tracking only for comparing two captures of the same candidate; keep tenant/product selectors.
export function verificationUrlKey(value) {
  const canonical = acquisitionUrl(value);
  if (!canonical) return '';
  const url = new URL(canonical);
  for (const key of [...url.searchParams.keys()])
    if (/^(?:utm_.+|srsltid|fbclid|gclid|__cf_chl_.+)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}

// A directory claim and a direct hit at the same URL need separate ownership checks.
export function discoveryUrlKey(url, profile) {
  const destination = acquisitionUrl(url);
  return profile ? JSON.stringify([acquisitionUrl(profile), destination]) : destination;
}

export const subjectName = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .replace(/(?:limited|ltd|incorporated|inc|llc|corporation|corp|gmbh)$/u, '');

// 档案身份（无独立官网）去重键：规范化公司名 + 国家。主页域名不可作为企业身份，
// 用名称 + 国家去重，避免同一企业的多个社媒/名录主页被误判为不同企业。
export const profileIdentityKey = (name, market) => {
  const normalizedName = subjectName(name);
  const country = countryFor(market)?.name?.toLowerCase() || '';
  return normalizedName && country ? 'profile:' + normalizedName + ':' + country : '';
};

const legalSuffix =
  /\b(?:PTY\.?\s+(?:LTD\.?|LIMITED)|L\.?L\.?C\.?|LTD\.?|LIMITED|INC\.?|INCORPORATED|CORP\.?|CORPORATION|LLP|PLC|GMBH)(?![\p{L}\p{N}])/iu;
const legalPage = /(?:terms|legal|impressum|privacy|conditions|disclaimer)/i;
const thirdPartyLead =
  /^(?:our|their|this|your|we|a|the)\s+(?:suppliers?|dealers?|distributors?|resellers?|partners?|customers?|manufacturers?|website design)\b|\b(?:suppliers?|dealers?|distributors?|resellers?|partners?|customers?|website design|manufactur(?:ed|er)|processed|sponsored)\s+(?:of|for|by|is|are|include)\b/iu;
const tradeMarker = /\b(?:trading as|doing business as|d\.?\s*b\.?\s*a\.?|t\/a)\s+/iu;
const abnWeights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exactPartyName = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\bltd\b/g, 'limited')
    .replace(/[^\p{L}\p{N}]+/gu, '');

const literalParty = (value) =>
  String(value || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

export function supportsOperatorFact(fact, subject, sourceUrl) {
  const name = literalParty(subject);
  const domain = domainKey(sourceUrl);
  return Boolean(
    name &&
      domain &&
      fact?.snapshot_id &&
      ['company_name', 'legal_company_name', 'trading_names'].includes(fact.field) &&
      literalParty(fact.value) === name &&
      typeof fact.quote === 'string' &&
      literalParty(fact.quote).includes(name) &&
      domainKey(fact.source_url) === domain,
  );
}

function operatorAbn(ids) {
  const numbers = [
    ...new Set(
      [
        ...String(ids || '').matchAll(
          /\b(?:ABN|Australian Business Number)\s*[:#]?\s*(\d{2}\s?\d{3}\s?\d{3}\s?\d{3})(?!\d)/gi,
        ),
      ].map((match) => match[1].replace(/\s/g, '')),
    ),
  ];
  if (numbers.length !== 1) return null;
  const [number] = numbers;
  const sum = [...number].reduce(
    (total, digit, position) =>
      total + (Number(digit) - Number(position === 0)) * abnWeights[position],
    0,
  );
  return sum % 89 === 0 ? number : null;
}

function scopedRegistration(registration, legalName, sourceUrl) {
  if (!registration?.key?.startsWith('au-abn:')) return registration;
  const { evidence, key } = registration;
  if (!supportsOperatorFact(evidence, legalName, sourceUrl)) return null;
  const party = legalName.trim().split(/\s+/).map(escapeRegex).join('\\s+');
  const attached = new RegExp(
    String.raw`(?:^|[^\p{L}\p{N}])` +
      party +
      String.raw`\s*\(?(?<ids>(?:ABN|Australian Business Number)\b[^()\r\n]{1,70}?)` +
      String.raw`(?=\)|\s+as\s+(?:trustee|agent)\b|\s+(?:trading as|doing business as)\b|$)`,
    'iu',
  ).exec(evidence.quote)?.groups.ids;
  return key === 'au-abn:' + operatorAbn(attached) ? registration : null;
}

function operatorDeclaration(trade) {
  const tradePattern = trade.split(/\s+/).map(escapeRegex).join('\\s+');
  return new RegExp(
    String.raw`(?<operator>[\p{L}\p{N}][\p{L}\p{N} &.'’,-]{1,118}?\s+` +
      legalSuffix.source +
      String.raw`)(?:\s*(?<operatorIds>\((?:ABN|ACN|Australian Business Number)\b[^()\r\n]{1,99}\)))?` +
      String.raw`(?:\s+(?<capacity>as trustee for (?:the )?(?<beneficiary>[\p{L}\p{N}][\p{L}\p{N} &.'’,-]{1,119}?))` +
      String.raw`(?:\s*\((?:ABN|ACN|Australian Business Number)\b[^()\r\n]{1,99}\))?)?` +
      String.raw`\s+(?:trading as|doing business as|d\.?\s*b\.?\s*a\.?|t/a)\s+(?<trade>` +
      tradePattern +
      String.raw`)(?![\p{L}\p{N}])`,
    'iu',
  );
}

// The relation, role and ID must come from one contiguous, attributable statement.
// A trust may have its own ABN in that same statement; only IDs attached to the company qualify.
export function verifiedOperatorStatements(page, identity, sourceUrl = page?.source_url) {
  if (
    !identity?.website_name ||
    identity.status === 'identity_conflict' ||
    page?.is_business_directory
  )
    return [];
  const trade = identity.website_name.trim();
  if (trade.length < 2 || trade.length > 200) return [];
  const domain = domainKey(sourceUrl);
  const tradePattern = trade.split(/\s+/).map(escapeRegex).join('\\s+');
  const declaration = operatorDeclaration(trade);
  const definition = new RegExp(
    String.raw`(?:^|[.!?)]\s+)[*_'"]*` + tradePattern + String.raw`[*_'"]*\s+means\s+`,
    'iu',
  );
  const operator =
    /\b(?:site|website)\b[^.\r\n]{0,120}?\b(?:is |are )(?:owned and )?operated by\s+/iu;
  const statements = new Map();
  for (const [source_url, entry] of page.evidence_by_url || []) {
    const url = websiteUrl(source_url);
    if (!url || !domain || domainKey(url.href) !== domain) continue;
    for (const { text, snapshotId, fromFallback } of entry.origins) {
      if (!snapshotId || typeof text !== 'string' || fromFallback) continue;
      for (const line of text.matchAll(/[^\r\n]+/g)) {
        if (!tradeMarker.test(line[0])) continue;
        const prefix = operator.exec(line[0]) || definition.exec(line[0]);
        if (!prefix && !legalPage.test(url.pathname)) continue;
        const start = prefix
          ? prefix.index + prefix[0].length
          : line[0].match(/^[\s*#_]+/)?.[0].length || 0;
        const match = declaration.exec(line[0].slice(start));
        if (!match || match.index !== 0) continue;
        const { operator: name, operatorIds, beneficiary, trade: trading_name } = match.groups;
        if (
          thirdPartyLead.test(name) ||
          (!prefix &&
            !name
              .split(/\s+/)
              .every((word) => /[\p{Lu}\p{N}]/u.test(word) || /^(?:of|the|and|&)$/.test(word)))
        )
          continue;
        const evidence = {
          field: 'legal_company_name',
          value: name,
          quote: line[0].slice(prefix?.index ?? start, start + match[0].length),
          source_url,
          snapshot_id: snapshotId,
          quote_offset: line.index + (prefix?.index ?? start),
        };
        const number = operatorAbn(operatorIds);
        const key = JSON.stringify([exactPartyName(name), exactPartyName(trading_name), number]);
        statements.set(key, {
          legal_name: name,
          trading_name,
          ...(beneficiary ? { capacity: { kind: 'trustee', beneficiary } } : {}),
          ...(number
            ? { registration: { key: 'au-abn:' + number, kind: 'identifier', evidence } }
            : {}),
          evidence,
        });
      }
    }
  }
  return [...statements.values()];
}

export function applyOperatorStatements(acquisition) {
  const { name, source_url, operator_statements = [], aliases = [] } = acquisition;
  const names = new Set([name, acquisition.website_name, ...aliases].map(exactPartyName));
  const statements = operator_statements.filter(
    (statement) =>
      names.has(exactPartyName(statement.trading_name)) &&
      supportsOperatorFact(statement.evidence, statement.legal_name, source_url) &&
      literalParty(statement.evidence.quote).includes(literalParty(statement.trading_name)),
  );
  const groups = new Set(statements.map((statement) => exactPartyName(statement.legal_name)));
  if (groups.size > 1) return { ...acquisition, operator_conflict: true };
  if (!groups.size) {
    const registration = scopedRegistration(
      acquisition.registration,
      acquisition.legal_name,
      source_url,
    );
    return registration === acquisition.registration
      ? acquisition
      : { ...acquisition, registration };
  }
  const [chosen] = statements;
  const legal = exactPartyName(acquisition.legal_name);
  const descriptiveName = (statement) => {
    const value = acquisition.legal_name || '';
    const description = operatorDeclaration(statement.trading_name).exec(value);
    if (
      !description ||
      description.index !== 0 ||
      !/^[.\s]*$/.test(value.slice(description[0].length))
    )
      return false;
    const { operator, beneficiary, operatorIds } = description.groups;
    const number = operatorAbn(operatorIds);
    return (
      exactPartyName(operator) === exactPartyName(statement.legal_name) &&
      exactPartyName(beneficiary) === exactPartyName(statement.capacity?.beneficiary) &&
      (!number || !statement.registration || statement.registration.key === 'au-abn:' + number)
    );
  };
  if (legal && legal !== exactPartyName(chosen.legal_name) && !statements.some(descriptiveName))
    return { ...acquisition, operator_conflict: true };
  const registrations = new Map(
    statements
      .filter(({ registration }) => registration)
      .map(({ registration }) => [registration.key, registration]),
  );
  if (registrations.size > 1) return { ...acquisition, operator_conflict: true };
  const registration = [...registrations.values()][0];
  const inherited = scopedRegistration(acquisition.registration, chosen.legal_name, source_url);
  if (registration && inherited?.kind === 'identifier' && inherited.key !== registration.key)
    return { ...acquisition, operator_conflict: true };
  return {
    ...acquisition,
    name: chosen.legal_name,
    legal_name: chosen.legal_name,
    aliases: [...new Set([chosen.trading_name, ...aliases])],
    operator_evidence: [
      ...(acquisition.operator_evidence || []).filter(
        (fact) =>
          fact.snapshot_id !== chosen.evidence.snapshot_id ||
          fact.quote_offset !== chosen.evidence.quote_offset ||
          fact.field !== chosen.evidence.field ||
          fact.value !== chosen.evidence.value,
      ),
      chosen.evidence,
    ],
    registration: registration || inherited,
  };
}

// Read a registration only from the verified operator's own legal excerpt.
// A bare name, a place's identifier, or a number elsewhere on the page is insufficient.
export function verifiedRegistration(identity, facts = []) {
  if (identity?.status !== 'legal_name_self_reported') return null;
  const registrations = new Map();
  for (const fact of identity.evidence || []) {
    if (fact.field !== 'legal_company_name' || !fact.snapshot_id || typeof fact.quote !== 'string')
      continue;
    const quote = fact.quote.normalize('NFKC').replace(/\s+/g, ' ');
    const uk = /\b(?:england and wales|scotland|northern ireland|united kingdom|uk)\b/i.test(quote)
      ? /\b(?:company|registration)\s+(?:registration\s+)?(?:number|no\.?)\s*[:#]?\s*((?:[A-Z]{2}\s*)?\d{6,8})\b/i.exec(
          quote,
        )
      : null;
    const abn =
      /\b(?:ABN|Australian Business Number)\s*[:#]?\s*(\d{2}\s?\d{3}\s?\d{3}\s?\d{3})\b/i.exec(
        quote,
      );
    const id = (uk?.[1] || abn?.[1] || '').replace(/\s/g, '').toUpperCase();
    if (uk && !/^(?:[A-Z]{2}\d{6}|\d{8})$/.test(id)) continue;
    if (id) registrations.set(`${uk ? 'gb-company' : 'au-abn'}:${id}`, fact);
  }
  if (registrations.size > 1) return null;
  if (registrations.size === 1) {
    const [[key, evidence]] = registrations;
    return { key, kind: 'identifier', evidence };
  }
  const literal = (value) =>
    String(value || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();

  const evidence = identity.evidence?.find(
    (fact) => fact.field === 'legal_company_name' && fact.snapshot_id,
  );
  if (!evidence) return null;
  const company = literal(identity.legal_name);
  const offices = new Map();
  for (const fact of facts) {
    if (fact.field !== 'address' || !fact.snapshot_id || fact.quote === evidence.quote) continue;
    const quote = literal(fact.quote);
    if (
      !/\b(?:registered office|registered address|siège social|firmensitz|sede legale|domicilio social)\b/u.test(
        quote,
      )
    )
      continue;
    if (!` ${quote} `.includes(` ${company} `)) continue;
    const { street, city, postal_code, country } = fact.value || {};
    const address = [street, city, postal_code, country].map(literal);
    if (!address.every((part) => part && ` ${quote} `.includes(` ${part} `))) continue;
    const key =
      'registered-office:' +
      createHash('sha256')
        .update(JSON.stringify([company, ...address]))
        .digest('hex');
    offices.set(key, fact);
  }
  if (offices.size !== 1) return null;
  const [[key, address_evidence]] = offices;
  return { key, kind: 'registered_office', evidence, address_evidence };
}

export function publicRegistration(registration) {
  if (registration?.kind !== 'identifier') return null;
  const { evidence, key } = registration;
  const url = websiteUrl(evidence?.source_url)?.href;
  if (!url || !evidence.snapshot_id || typeof evidence.quote !== 'string') return null;
  const uk = /^gb-company:([A-Z]{2}\d{6}|\d{8})$/.exec(key);
  const au = /^au-abn:(\d{11})$/.exec(key);
  const number = (uk || au)?.[1];
  if (
    !number ||
    !evidence.quote.normalize('NFKC').replace(/\s/g, '').toUpperCase().includes(number)
  )
    return null;
  const registry = 'https://find-and-update.company-information.service.gov.uk/company/' + number;
  return {
    jurisdiction: uk ? 'GB' : 'AU',
    number,
    source_url:
      uk &&
      registration.registry_evidence?.snapshot_id &&
      registration.registry_evidence.source_url === registry
        ? registry
        : url,
  };
}

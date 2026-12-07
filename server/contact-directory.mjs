import { createHash, randomUUID } from 'node:crypto';
import {
  contactHandoff,
  contactHandoffFormat,
  contactPurposes,
  contactReturnExample,
  contactReturnSchema,
  contactRoles,
} from '../src/domain/contact-directory.mjs';
import { customerCountryLabel } from '../src/domain/lead-library-filters.ts';
import { normalizePhone } from './phone-format.mjs';

export const contactFileBytes = 1024 * 1024;
const fail = (status, message) => Object.assign(new Error(message), { status });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const validRecordId = (value) => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
const normalized = (value) => text(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const personName = (value) =>
  /^[\p{L}][\p{L} .’'\-]{1,179}$/u.test(value) &&
  !/\b(?:team|department|office|support|company|group|contact|procurement|purchasing|sales|enquiries|inquiries)\b/i.test(
    value,
  );
const departmentPurpose = (purpose) => ['procurement', 'supplier_partnership'].includes(purpose);
const purchasing =
  /\b(?:procurement|purchasing|sourcing|buying|supply chain|supplier (?:relations|partnerships?|onboarding|management)|vendor (?:relations|partnerships?|onboarding|management))\b|采[购購]|供[应應][商链鏈]|zaopatrzeni|zakup|einkauf|approvisionnement|achats?\b/i;
const sharedEmail =
  /^(?:info|contact|hello|office|enquir(?:y|ies)|inquir(?:y|ies)|sales|support|admin|general|reception|service|team|orders?|marketing|accounts|help|customerservice|customer[-_.]?service)(?:[\d._+-]|$)/i;
const generalEmail =
  /^(?:info|contact|hello|office|enquir(?:y|ies)|inquir(?:y|ies)|general|reception|admin|help)(?:[\d._+-]|$)/i;

export function hasNamedProcurementEmail(lead, owners) {
  const available = (value) => {
    const email = directoryChannel('email', value, lead.market)?.value;
    return (
      email &&
      !sharedEmail.test(email.split('@')[0]) &&
      !(lead.emailChecks || []).some(
        (check) =>
          check.value === email && ['company', 'mismatch', 'link_only'].includes(check.status),
      )
    );
  };
  if (
    owners.some(
      (owner) =>
        owner.kind === 'person' &&
        personName(owner.name) &&
        owner.title &&
        owner.channels.some(
          (channel) =>
            channel.type === 'email' &&
            available(channel.value) &&
            ((channel.confirmed && purchasing.test(owner.title)) ||
              (owner.role === 'buyer' && departmentPurpose(channel.purpose) && !channel.exclusion)),
        ),
    )
  )
    return true;
  return (lead.contactEvidence || []).some((entry) => {
    if (
      entry.kind !== 'email' ||
      !entry.quote ||
      !officialSource(entry.source_url, lead) ||
      !available(entry.value)
    )
      return false;
    const roles = entry.responsibilities || [];
    return (
      roles.length === 1 &&
      roles.some(
        (role) =>
          role.group === 'procurement' &&
          !role.inferred &&
          personName(role.name || '') &&
          role.original_title &&
          officialSource(role.source_url, lead),
      )
    );
  });
}

export function sourceLink(value) {
  const url = URL.parse(text(value, 2000));
  return url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
    ? url.href
    : '';
}
export const websiteHost = (value) =>
  (URL.parse(sourceLink(value))?.hostname || '').toLowerCase().replace(/^www\./, '');
export const officialSource = (value, lead) =>
  !!websiteHost(lead.website) && websiteHost(value) === websiteHost(lead.website);
const officialEvidence = (source, lead) => {
  const root = websiteHost(lead.website);
  const host = websiteHost(source);
  return !!root && (host === root || host.endsWith('.' + root));
};

export function directoryChannel(type, rawValue, market) {
  const value = text(rawValue, 320);
  if (
    type === 'email' &&
    /^[^\s<>@,;:]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(value)
  )
    return { type, value: value.toLowerCase(), key: 'email:' + value.toLowerCase() };
  if (type === 'phone') {
    const phone = normalizePhone(value, market);
    if (phone) return { type, value: phone.value, key: 'phone:' + phone.normalized };
  }
  if (type === 'whatsapp') {
    const link = URL.parse(sourceLink(/^wa\.me\//i.test(value) ? 'https://' + value : value));
    let number = value;
    if (link) {
      const digits =
        link.hostname === 'wa.me'
          ? link.pathname.match(/^\/(\d+)\/?$/)?.[1]
          : /^(?:api\.|www\.)?whatsapp\.com$/.test(link.hostname) &&
              /^\/send\/?$/.test(link.pathname)
            ? link.searchParams.get('phone')
            : null;
      if (!digits || !/^\+?\d+$/.test(digits)) return null;
      number = '+' + digits.replace(/^\+/, '');
    }
    const phone = normalizePhone(number, market);
    if (phone && !phone.normalized.includes(';'))
      return { type, value: phone.normalized, key: 'whatsapp:' + phone.normalized };
  }
  if (type === 'linkedin') {
    const url = URL.parse(sourceLink(value));
    const slug = url?.pathname.match(/^\/in\/([a-z\d%_-]+)\/?$/i)?.[1];
    if (
      url?.protocol === 'https:' &&
      /^(?:[a-z]{2,3}\.)?linkedin\.com$/i.test(url.hostname) &&
      slug &&
      !url.port
    ) {
      const canonical = 'https://www.linkedin.com/in/' + slug.toLowerCase() + '/';
      return { type, value: canonical, key: 'linkedin:' + canonical };
    }
  }
  return null;
}

const ownerKey = (owner) => owner.kind + ':' + normalized(owner.name);
function websiteConflict(item, owner) {
  if (!item) return '';
  if (item.conflict) return item.conflict;
  if (item.owner && ownerKey(item.owner) !== ownerKey(owner)) return item.owner.name;
  if (item.source_url && /官网通用入口|官网标注为|对应不同人员/u.test(item.exclusion))
    return item.exclusion;
  return '';
}

function reviewIndex(review) {
  const index = new Map(review?.entries.map((item) => [hash(item.key), item]));
  for (const item of review?.rejected || []) index.set(item.digest, item);
  return index;
}

function publishedDuty(item) {
  return item.source_url && item.exclusion?.match(/^官网标注为「(.+)」$/u)?.[1];
}

// Keep a non-contact fingerprint for conflict checks, without recording a rejected
// address, number, person or quotation as a new directory entry.
function verifiedReview(review) {
  if (!review) return null;
  const entries = [],
    rejected = [...(review.rejected || [])];
  for (const item of review.entries) {
    if (!item.exclusion || publishedDuty(item)) entries.push(item);
    else
      rejected.push({
        digest: hash(item.key),
        conflict:
          item.source_url && /官网通用入口|对应不同人员/u.test(item.exclusion)
            ? item.exclusion
            : '',
      });
  }
  return { ...review, entries, rejected };
}
const empty = (lead) => ({
  revision: 0,
  website: websiteHost(lead.website),
  owners: [],
  review: null,
});
const comparable = (value) =>
  text(value, 700)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const includesEvidence = (quote, value) =>
  !!comparable(value) && (' ' + comparable(quote) + ' ').includes(' ' + comparable(value) + ' ');

function channelInQuote(owner, channel) {
  if (channel.type === 'linkedin') {
    return (
      (directoryChannel('linkedin', channel.source_url)?.key === channel.key &&
        includesEvidence(channel.quote, owner.name)) ||
      comparable(channel.quote).includes(comparable(channel.value))
    );
  }
  if (channel.type === 'email')
    return (channel.quote.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).some(
      (email) => email.toLowerCase() === channel.value,
    );
  if (channel.type === 'whatsapp') return channel.quote.includes(channel.value);
  const international = channel.value.split(' ext. ')[0].replace(/\D/g, '');
  const national = channel.value.split(' ')[1];
  const extension = channel.value.split(' ext. ')[1];
  const numbers = [...channel.quote.matchAll(/\+?[\d(][\d().\s-]{5,28}\d/g)].map(([phone]) =>
    phone.replace(/\D/g, ''),
  );
  return (
    numbers.some((number) => [international, national, '0' + national].includes(number)) &&
    (!extension ||
      new RegExp('(?:ext\\.?|x|分机)\\s*' + extension + '\\b', 'i').test(channel.quote))
  );
}

function ineligible(owner, channel, lead) {
  if (channel.type === 'whatsapp' && !officialEvidence(channel.source_url, lead))
    return 'WhatsApp 号码缺少官网归属依据';
  if (!owner.source_url || !owner.quote || !channel.source_url || !channel.quote)
    return '缺少任职或渠道归属的来源和依据';
  if (owner.role === 'unknown') return '开发角色待确认';
  if (channel.purpose === 'unknown') return '渠道用途待确认';
  if (
    !['procurement', 'supplier_partnership', 'product_category', 'business_partnership'].includes(
      channel.purpose,
    )
  )
    return '渠道用途不属于采购或业务接洽';
  if (owner.kind === 'person') {
    if (!personName(owner.name) || !owner.title) return '具名联系人需要真实姓名和岗位';
    if (channel.type === 'email' && sharedEmail.test(channel.value.split('@')[0]))
      return '公共邮箱不能作为个人专属渠道';
  } else {
    if (
      !departmentPurpose(channel.purpose) ||
      !purchasing.test(owner.name + ' ' + owner.title) ||
      !officialEvidence(owner.source_url, lead) ||
      !officialEvidence(channel.source_url, lead) ||
      channel.type === 'linkedin'
    )
      return '部门及其采购或供应商合作渠道须由官网明确证实';
    if (channel.type === 'email' && generalEmail.test(channel.value.split('@')[0]))
      return '通用邮箱不进入开发名单';
  }
  if (
    !includesEvidence(owner.quote, owner.name) ||
    (owner.kind === 'person' && !includesEvidence(owner.quote, owner.title))
  )
    return '任职或职责依据未同时显示归属主体及必要岗位';
  if (
    owner.kind === 'person' &&
    !officialEvidence(owner.source_url, lead) &&
    ![
      lead.name,
      lead.companyIdentity?.website_name,
      lead.companyIdentity?.legal_name,
      ...(lead.companyIdentity?.aliases || []),
    ].some((company) => includesEvidence(owner.quote, company))
  )
    return '非官网任职依据需显示该联系人所属的客户公司';
  if (!includesEvidence(channel.quote, owner.name) || !channelInQuote(owner, channel))
    return '渠道依据未能同时核对归属与渠道值';
  return '';
}

function sanitizeOwner(raw, origin) {
  if (
    !['person', 'department'].includes(raw?.kind) ||
    !text(raw.name) ||
    !Object.hasOwn(contactRoles, raw.role)
  )
    throw fail(400, '请填写姓名或部门，并选择有效的开发角色');
  return {
    kind: raw.kind,
    name: text(raw.name),
    title: text(raw.title),
    department: raw.kind === 'person' ? text(raw.department) : '',
    role: raw.role,
    source_url: sourceLink(raw.source_url),
    quote: text(raw.quote, 700),
    origin,
  };
}

function sanitizeChannel(raw, lead, origin) {
  const channel = directoryChannel(raw?.type, raw?.value, lead.market);
  if (raw?.type === 'whatsapp') {
    if (origin !== 'manual' && origin !== 'hunter')
      throw fail(400, 'WhatsApp 仅支持在客户档案中手动录入');
    if (!channel) throw fail(400, '请填写带国家区号的 WhatsApp 号码或有效的 wa.me 链接');
  }
  if (!channel || !Object.hasOwn(contactPurposes, raw.purpose)) {
    throw fail(400, '渠道类型、格式或用途有误。LinkedIn 请使用个人主页链接');
  }
  return {
    ...channel,
    purpose: raw.purpose,
    note: text(raw.note, 400),
    source_url: sourceLink(raw.source_url),
    quote: text(raw.quote, 700),
    origin,
  };
}

function findingsPresent(lead, owner) {
  return {
    ...owner,
    channels: owner.channels.map((channel) => ({
      ...channel,
      exclusion: ineligible(owner, channel, lead),
    })),
  };
}

function upsertEvidence(state, owner, channel) {
  const match = state.owners.find((item) => ownerKey(item) === ownerKey(owner));
  const claimed = state.owners.find((item) => item.channels.some((c) => c.key === channel.key));
  if (claimed && claimed !== match)
    return { status: 'conflict', reason: `此渠道已归属 ${claimed.name}` };
  if (match?.title && normalized(match.title) !== normalized(owner.title))
    return {
      status: 'conflict',
      reason: `岗位或职责冲突，已存「${match.title}」，本次「${owner.title}」`,
    };
  if (
    match?.department &&
    owner.department &&
    normalized(match.department) !== normalized(owner.department)
  )
    return {
      status: 'conflict',
      reason: `所属部门冲突，已存「${match.department}」，本次「${owner.department}」`,
    };
  if (match && match.role !== 'unknown' && match.role !== owner.role)
    return { status: 'conflict', reason: `开发角色冲突，已存「${contactRoles[match.role]}」` };
  const prior = match?.channels.find((item) => item.key === channel.key);
  if (prior && prior.purpose !== 'unknown' && prior.purpose !== channel.purpose)
    return {
      status: 'conflict',
      reason: `渠道用途冲突，已存「${contactPurposes[prior.purpose]}」`,
    };
  if (!match) {
    const id = hash([ownerKey(owner), owner.source_url]).slice(0, 32);
    state.owners.push({ id, ...owner, channels: [channel] });
    return { status: 'new_owner' };
  }
  const changed = !match.title || match.role === 'unknown' || !match.source_url || !match.quote;
  match.title ||= owner.title;
  if (match.role === 'unknown') match.role = owner.role;
  if (!match.source_url || !match.quote) {
    match.source_url = owner.source_url;
    match.quote = owner.quote;
  }
  if (!prior) {
    match.channels.push(channel);
    return { status: 'new_channel' };
  }
  if (prior.purpose === 'unknown' || !prior.source_url || !prior.quote) {
    prior.purpose = channel.purpose;
    prior.source_url = channel.source_url;
    prior.quote = channel.quote;
    prior.note ||= channel.note;
    return { status: 'supplement' };
  }
  return { status: changed ? 'supplement' : 'duplicate' };
}

const changes = new Set(['new_owner', 'new_channel', 'supplement']);

export class ContactDirectory {
  constructor(library, contactEvidence) {
    this.library = library;
    this.contactEvidence = contactEvidence;
    this.db = library.db;
    this.scope = library.scope;
  }

  lead(id) {
    return this.library.localDetail(id, { withMetadata: false, eligibleOnly: true }).lead;
  }

  read(lead) {
    const row = this.db
      .prepare('SELECT data FROM lead_contact_directory WHERE scope=? AND record_id=?')
      .get(this.scope, lead.id);
    const state = row ? JSON.parse(row.data) : empty(lead);
    // Keep previous-domain history private until the current company is reviewed.
    return state.website === websiteHost(lead.website)
      ? state
      : { ...state, former_website: state.website, review: null };
  }

  view(lead) {
    const state = this.read(lead);
    const review = verifiedReview(state.review);
    const checked = reviewIndex(review);
    const owners =
      state.former_website !== undefined
        ? []
        : state.owners
            .map((owner) => findingsPresent(lead, owner))
            .map((owner) => ({
              ...owner,
              channels: owner.channels.filter((channel) => {
                const item = checked.get(hash(channel.key));
                if (websiteConflict(item, owner)) return false;
                if (channel.origin === 'website' && (item?.digest || item?.exclusion)) return false;
                return !channel.exclusion || channel.confirmed === true;
              }),
            }))
            .filter((owner) => owner.channels.length);
    if (review) {
      // A shared address may still have an explicit department on the official site.
      if (review.rejected.some((item) => item.conflict === '官网通用入口')) {
        for (const entry of this.contactEvidence?.(lead) || []) {
          if (!['email', 'phone'].includes(entry.kind)) continue;
          const channel = directoryChannel(entry.kind, entry.value, lead.market);
          if (!channel || checked.get(hash(channel.key))?.conflict !== '官网通用入口') continue;
          const duty = entry.responsibilities?.find(
            (role) => !role.inferred && !['general', 'unknown'].includes(role.group) && role.title,
          );
          const url = duty?.source_url || entry.source_url;
          if (!duty || !officialEvidence(url, lead)) continue;
          review.entries.push({
            ...channel,
            duty: duty.title,
            source_url: url,
            quote: entry.quote,
          });
          checked.delete(hash(channel.key));
        }
      }
      delete review.rejected;
    }
    return {
      revision: state.revision,
      former_website: state.former_website,
      owners,
      review,
      ...(state.former_website === undefined && state.company_whatsapp?.length
        ? { company_whatsapp: state.company_whatsapp }
        : {}),
    };
  }

  write(lead, state) {
    const data = JSON.stringify({ ...state, revision: state.revision + 1 });
    this.db
      .prepare(
        `INSERT INTO lead_contact_directory(scope,record_id,data) VALUES(?,?,?)
       ON CONFLICT(scope,record_id) DO UPDATE SET data=excluded.data`,
      )
      .run(this.scope, lead.id, data);
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  saveOwner(id, input) {
    return this.transaction(() => {
      const lead = this.lead(id);
      const state = this.read(lead);
      if (state.revision !== input?.revision) throw fail(409, '联系方式已变更，请重新读取后再编辑');
      if (
        !Array.isArray(input?.owner?.channels) ||
        !input.owner.channels.length ||
        input.owner.channels.length > 30
      )
        throw fail(400, '请录入 1 至 30 条已核实的联系方式');
      if (state.former_website !== undefined)
        throw fail(409, '客户官网已变更，原联系方式需重新复核。请先运行官网复核');
      const previous = state.owners.find((item) => item.id === input.owner.id);
      if (input.owner.id && !previous) throw fail(404, '联系人或部门已不存在');
      const owner = sanitizeOwner(input.owner, 'manual');
      const checked = reviewIndex(state.review);
      const channels = input.owner.channels.map((raw) => {
        const channel = sanitizeChannel(raw, lead, 'manual');
        if (websiteConflict(checked.get(hash(channel.key)), owner))
          throw fail(409, '联系方式归属与官网复核结果冲突，请核对后再保存');
        const prior = previous?.channels.find((item) => item.key === channel.key);
        if (!ineligible(owner, channel, lead))
          return prior && same({ ...prior, origin: 'manual' }, channel) ? prior : channel;
        if (input.confirmed !== true) throw fail(400, '请先核实联系方式及其归属');
        return { ...channel, confirmed: true };
      });
      if (
        channels.some(
          (channel) =>
            channel.type === 'whatsapp' &&
            state.company_whatsapp?.some(({ value }) => value === channel.value),
        )
      )
        throw fail(409, '此 WhatsApp 已登记为公司的公开渠道');
      if (new Set(channels.map((channel) => channel.key)).size !== channels.length)
        throw fail(400, '同一联系人下有重复渠道');
      for (const other of state.owners.filter((item) => item !== previous)) {
        if (ownerKey(other) === ownerKey(owner))
          throw fail(409, '同名联系人或部门已存在，请编辑原档案');
        const overlap = other.channels.find((channel) =>
          channels.some((item) => item.key === channel.key),
        );
        if (overlap) throw fail(409, `${overlap.value} 已归属「${other.name}」`);
      }
      if (
        (input.owner.source_url && !owner.source_url) ||
        input.owner.channels.some((raw, i) => raw.source_url && !channels[i].source_url)
      )
        throw fail(400, '核实来源需要可打开的 HTTP 或 HTTPS 链接');
      const saved = { ...owner, id: previous?.id || randomUUID(), channels };
      state.owners = previous
        ? state.owners.map((item) => (item === previous ? saved : item))
        : [...state.owners, saved];
      this.write(lead, state);
      return this.view(lead);
    });
  }

  export(leads) {
    const customers = leads.map((lead) => ({
      customer_id: lead.id,
      company_name: lead.name,
      company_website: lead.website,
      country: customerCountryLabel(lead),
      products: lead.product,
      verified_contacts: this.view(lead).owners.flatMap(({ channels, id: _id, ...owner }) => {
        const verified = channels
          .filter((channel) => !channel.exclusion)
          .map(({ key, exclusion, ...channel }) => channel);
        return verified.length ? [{ ...owner, channels: verified }] : [];
      }),
    }));
    return {
      format: 'customer-contact-request.v1',
      customers,
      field_guide: {
        customer_id: '客户库唯一标识，回填时原样保留',
        company_name: '客户档案公司名称',
        company_website: '客户档案官网，用于消歧',
        country: '经营国家',
        products: '客户档案主营产品',
        verified_contacts: '已有可开发联系人与部门，优先补齐缺少的角色和渠道',
      },
      return_schema: contactReturnSchema,
      return_example: contactReturnExample(),
      instructions: contactHandoff,
    };
  }

  plan(file, { websiteWhatsApp = false } = {}) {
    if (
      file?.format !== contactHandoffFormat ||
      !Array.isArray(file.results) ||
      !file.results.length ||
      file.results.length > (websiteWhatsApp ? 600 : 500)
    )
      throw fail(400, '返回文件版本不匹配，或 results 未包含 1 至 500 条记录');
    const states = new Map();
    const preview = [];
    const candidates = [];
    for (const [row, raw] of file.results.entries()) {
      const id = text(raw?.customer_id, 100);
      const common = {
        row: row + 1,
        customer_id: id,
        company_name: text(raw?.company_name),
        name: text(raw?.name),
        title: text(raw?.title),
        role: text(raw?.role),
        note: text(raw?.note, 400),
        source_url: sourceLink(raw?.source_url),
        quote: text(raw?.quote, 700),
      };
      if (!validRecordId(raw?.customer_id)) {
        preview.push({
          ...common,
          status: 'unmatched',
          reason: '客户 ID 格式无效，请使用导出原值',
        });
        continue;
      }
      if (!states.has(id)) {
        try {
          const lead = this.lead(id);
          const state = this.read(lead);
          states.set(id, { lead, state, checked: reviewIndex(state.review), dirty: false });
        } catch (error) {
          if (error.status !== 404) throw error;
          states.set(id, null);
        }
      }
      const target = states.get(id);
      if (!target) {
        preview.push({ ...common, status: 'unmatched', reason: '找不到此客户 ID' });
        continue;
      }
      const { lead, state } = target;
      if (
        normalized(lead.name) !== normalized(raw?.company_name) ||
        (lead.website ? !officialSource(raw?.company_website, lead) : !!raw?.company_website) ||
        state.former_website !== undefined
      ) {
        preview.push({
          ...common,
          status: 'conflict',
          reason: `公司匹配待核实，档案为「${lead.name}」${lead.website ? ' ' + lead.website : ''}`,
        });
        continue;
      }
      if (['no_result', 'insufficient_evidence'].includes(raw.status)) {
        preview.push({
          ...common,
          status: raw.status,
          reason:
            common.note ||
            (raw.status === 'no_result' ? '未查到适合的人或部门' : '需要进一步核实来源'),
        });
        continue;
      }
      if (
        raw.status !== 'found' ||
        !Array.isArray(raw.channels) ||
        !raw.channels.length ||
        raw.channels.length > 30
      ) {
        preview.push({ ...common, status: 'invalid', reason: '状态、渠道字段或渠道数量无效' });
        continue;
      }
      if (websiteWhatsApp && raw.kind === 'company') {
        for (const input of raw.channels) {
          const channel = directoryChannel('whatsapp', input.value, lead.market);
          const url = sourceLink(input.source_url);
          const quote = text(input.quote, 700);
          const item = {
            ...common,
            name: '公司 WhatsApp',
            type: 'whatsapp',
            value: channel?.value,
            channel_source_url: url,
            channel_quote: quote,
          };
          preview.push(item);
          if (!channel || !officialSource(url, lead) || !quote.includes(channel.value)) {
            Object.assign(item, {
              status: 'insufficient_evidence',
              reason: '缺少公司官网归属依据',
            });
          } else if (
            state.owners.some((person) => person.channels.some(({ key }) => key === channel.key))
          ) {
            Object.assign(item, { status: 'conflict', reason: '此号码已归属于具名联系人' });
          } else if (state.company_whatsapp?.some(({ value }) => value === channel.value)) {
            item.status = 'duplicate';
          } else {
            state.company_whatsapp = [
              ...(state.company_whatsapp || []),
              { value: channel.value, source_url: url, quote },
            ];
            target.dirty = true;
            item.status = 'new_channel';
          }
        }
        continue;
      }
      let owner;
      try {
        owner = sanitizeOwner(raw, 'ai');
      } catch (error) {
        preview.push({ ...common, status: 'invalid', reason: error.message });
        continue;
      }
      for (const rawChannel of raw.channels) {
        let channel;
        const item = {
          ...common,
          type: text(rawChannel?.type),
          value: text(rawChannel?.value, 320),
          purpose: text(rawChannel?.purpose),
          channel_note: text(rawChannel?.note, 400),
          channel_source_url: sourceLink(rawChannel?.source_url),
          channel_quote: text(rawChannel?.quote, 700),
        };
        preview.push(item);
        try {
          channel = sanitizeChannel(rawChannel, lead, websiteWhatsApp ? 'hunter' : 'ai');
        } catch (error) {
          Object.assign(item, { status: 'invalid', reason: error.message });
          continue;
        }
        if (
          channel.type === 'whatsapp' &&
          state.company_whatsapp?.some(({ value }) => value === channel.value)
        ) {
          Object.assign(item, { status: 'conflict', reason: '此号码已登记为公司的公开渠道' });
          continue;
        }
        const check = target.checked.get(hash(channel.key));
        const contradicted = websiteConflict(check, owner);
        if (contradicted) {
          Object.assign(item, {
            status: 'conflict',
            reason: '与官网复核记录冲突：' + contradicted,
          });
          continue;
        }
        const reason = ineligible(owner, channel, lead);
        if (reason) {
          Object.assign(item, { status: 'insufficient_evidence', reason });
          continue;
        }
        candidates.push({ item, target, owner, channel });
      }
    }
    const owners = new Map(),
      titles = new Map(),
      purposes = new Map(),
      roles = new Map(),
      departments = new Map();
    const add = (map, key, value) => {
      if (!map.has(key)) map.set(key, new Set());
      if (value) map.get(key).add(value);
    };
    for (const { item, owner, channel } of candidates) {
      const ownerId = item.customer_id + '\0' + ownerKey(owner);
      const channelId = item.customer_id + '\0' + channel.key;
      add(owners, channelId, ownerKey(owner));
      add(titles, ownerId, normalized(owner.title));
      add(roles, ownerId, owner.role);
      add(departments, ownerId, normalized(owner.department));
      add(purposes, channelId, channel.purpose);
    }
    for (const { item, target, owner, channel } of candidates) {
      const ownerId = item.customer_id + '\0' + ownerKey(owner);
      const channelId = item.customer_id + '\0' + channel.key;
      const labels = owners.get(channelId);
      const conflicts = [
        [
          labels.size > 1,
          '同批渠道被同时归给 ' + [...labels].map((label) => label.split(':')[1]).join('、'),
        ],
        [titles.get(ownerId).size > 1, '同批岗位或职责冲突'],
        [roles.get(ownerId).size > 1, '同批开发角色冲突'],
        [departments.get(ownerId).size > 1, '同批所属部门冲突'],
        [purposes.get(channelId).size > 1, '同批渠道用途冲突'],
      ];
      const reason = conflicts.find(([conflict]) => conflict)?.[1];
      Object.assign(
        item,
        reason ? { status: 'conflict', reason } : upsertEvidence(target.state, owner, channel),
      );
      target.dirty ||= changes.has(item.status);
    }
    const revisions = [...states].map(([id, target]) => [id, target?.state.revision ?? null]);
    return {
      states,
      result: {
        token: hash([this.scope, file, preview, revisions]),
        entries: preview,
        mergeable: preview.filter((entry) => changes.has(entry.status)).length,
      },
    };
  }

  preview(file, options) {
    return this.plan(file, options).result;
  }

  confirm(file, token, options) {
    if (!/^[a-f\d]{64}$/.test(token || '')) throw fail(400, '请先预览整批变更');
    return this.transaction(() => {
      const previous = this.db
        .prepare('SELECT data FROM lead_contact_imports WHERE scope=? AND token=?')
        .get(this.scope, token);
      if (previous) {
        const stored = JSON.parse(previous.data);
        if (stored.file_hash === hash(file)) return stored.result;
        throw fail(409, '文件与预览不一致，请重新预览');
      }
      const { states, result } = this.plan(file, options);
      if (result.token !== token) throw fail(409, '客户库或文件已变更，请重新预览');
      for (const target of states.values())
        if (target?.dirty) this.write(target.lead, target.state);
      const confirmed = { ...result, confirmed_at: new Date().toISOString() };
      const pending = result.entries.filter((item) =>
        ['conflict', 'unmatched', 'insufficient_evidence', 'no_result', 'invalid'].includes(
          item.status,
        ),
      );
      const fileHash = hash(file);
      this.db
        .prepare(
          `UPDATE lead_contact_imports SET data=json_set(data,'$.pending',json('[]'))
         WHERE scope=? AND json_extract(data,'$.file_hash')=? AND json_array_length(data,'$.pending')>0`,
        )
        .run(this.scope, fileHash);
      this.db
        .prepare('INSERT INTO lead_contact_imports(scope,token,created_at,data) VALUES(?,?,?,?)')
        .run(
          this.scope,
          token,
          confirmed.confirmed_at,
          JSON.stringify({ file_hash: fileHash, result: confirmed, pending }),
        );
      return confirmed;
    });
  }

  pending(offset) {
    const start = Number(offset);
    if (!Number.isSafeInteger(start) || start < 0) throw fail(400, '待核实记录页码无效');
    return this.db
      .prepare(
        `SELECT token, created_at, json_extract(data,'$.pending') AS pending
      FROM lead_contact_imports WHERE scope=? AND json_array_length(data,'$.pending')>0
      ORDER BY created_at DESC,token LIMIT 21 OFFSET ?`,
      )
      .all(this.scope, start)
      .map(({ token, created_at, pending }) => ({
        token,
        created_at,
        entries: JSON.parse(pending),
      }));
  }

  saveReview(lead, review, expectedRevision) {
    return this.transaction(() => {
      const current = this.lead(lead.id);
      if (websiteHost(current.website) !== websiteHost(lead.website))
        throw fail(409, '客户官网已变更，请重新复核');
      const state = this.read(current);
      if (state.revision !== expectedRevision) throw fail(409, '联系方式已变更，请重新复核');
      if (state.former_website !== undefined) {
        state.archived_owners = [...(state.archived_owners || []), ...state.owners];
        state.owners = [];
        delete state.company_whatsapp;
        state.website = websiteHost(lead.website);
        delete state.former_website;
      }
      for (const item of review.entries) {
        if (!item.owner) continue;
        const owner = sanitizeOwner(item.owner, 'website');
        const channel = sanitizeChannel(item, current, 'website');
        const reason = ineligible(owner, channel, current);
        item.exclusion = reason;
        if (reason) continue;
        const merged = upsertEvidence(state, owner, channel);
        if (merged.status === 'conflict') item.exclusion = merged.reason;
      }
      state.review = verifiedReview(review);
      this.write(current, state);
      return this.view(current);
    });
  }
}

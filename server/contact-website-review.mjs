import { readPublicHtml, websiteRedirectUrl, websiteUrl } from './branding.mjs';
import { websiteEmailChecks } from './website-email-links.mjs';
import { extractContacts } from './contact-extractor.mjs';
import { assignContactResponsibilities } from './contact-responsibilities.mjs';
import { extractWebsiteMetadata, planWebsiteContactPages } from './website-metadata.mjs';
import { directoryChannel, officialSource } from './contact-directory.mjs';

const pageLimit = 5;
const buyerGroups = new Set(['procurement', 'management']);
const facilitatorGroups = new Set(['product', 'marketing']);
const departmentLabel =
  /\b(?:department|team|office|procurement|purchasing|sourcing|supplier (?:relations|partnerships?|onboarding|management)|vendor (?:relations|partnerships?|onboarding|management))\b|采[购購]|供[应應]商/i;
const titledPerson = /\b(?:director|manager|officer|lead|head)\b|经理|总监|负责人/i;
const supplierLabel = /supplier|vendor|供应商/i;
const generalEmail =
  /^(?:info|hello|contact|reception|office|enquir(?:y|ies)|inquir(?:y|ies)|general)(?:[\d._+@-]|$)/i;
function secureWebsite(value) {
  const url = URL.parse(value);
  if (url?.protocol === 'http:' && !url.port) url.protocol = 'https:';
  return url ? websiteUrl(url) : null;
}

function responsibility(match) {
  const title = match.original_title;
  if (!title) return null;
  if (
    match.name &&
    (buyerGroups.has(match.group) ||
      facilitatorGroups.has(match.group) ||
      /business development (?:manager|director|lead|head)/i.test(title))
  ) {
    return {
      kind: 'person',
      name: match.name,
      title,
      role: buyerGroups.has(match.group) ? 'buyer' : 'facilitator',
      purpose:
        match.group === 'product'
          ? 'product_category'
          : buyerGroups.has(match.group)
            ? supplierLabel.test(title)
              ? 'supplier_partnership'
              : 'procurement'
            : 'business_partnership',
    };
  }
  if (match.group === 'procurement' && departmentLabel.test(title) && !titledPerson.test(title)) {
    return {
      kind: 'department',
      name: title,
      title,
      role: 'buyer',
      purpose: supplierLabel.test(title) ? 'supplier_partnership' : 'procurement',
    };
  }
  return null;
}

async function readSameWebsite(value, lead, readPage, signal) {
  let url = websiteUrl(value);
  for (let hop = 0; url && hop < 3 && officialSource(url.href, lead); hop++) {
    if (signal.aborted) break;
    try {
      const result = await readPage(url, signal);
      if (result.html) return { url: url.href, content: result.html };
      url = result.redirect ? websiteRedirectUrl(result.redirect, url) : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function reviewWebsiteContacts(
  lead,
  archived = {},
  readPage = readPublicHtml,
  hunterNames,
) {
  const snapshots = (archived?.snapshots || []).filter(
    (page) => page.content && officialSource(page.url, lead),
  );
  const official = secureWebsite(lead.website);
  const checked = new Set();
  const pages = new Map();
  const recorded = new Map();
  const signal = AbortSignal.timeout(10000);
  const remember = (type, value) => {
    const channel = directoryChannel(type, value, lead.market);
    if (channel) recorded.set(channel.key, channel);
    else if (value) recorded.set(type + ':' + value, { type, value, key: type + ':' + value });
  };
  for (const [type, values] of [
    ['email', lead.email],
    ['phone', lead.phone],
  ])
    for (const value of String(values || '')
      .split(/[\r\n;,，；、]+/u)
      .map((part) => part.trim())
      .filter(Boolean))
      remember(type, value);
  for (const contact of [...(lead.contactEvidence || []), ...(archived?.contacts || [])])
    if (['email', 'phone'].includes(contact.kind)) remember(contact.kind, contact.value);
  const queue = official ? [new URL('/', official).href, official.href] : [];
  const addPages = (page) => {
    queue.push(...planWebsiteContactPages(page.url, page.content, { withTeam: true }));
  };
  if (official) {
    // Start with the homepage and the links it exposes, then reuse older direct-page paths.
    const home = queue[0];
    checked.add(home);
    const homepage = await readSameWebsite(home, lead, readPage, signal);
    if (homepage) {
      pages.set(homepage.url, { ...homepage, live: true });
      addPages(homepage);
    }
    for (const snapshot of snapshots) {
      if (new URL(snapshot.url).pathname === '/') addPages(snapshot);
      else if (
        /\/(?:contact|kontakt|showroom|locations?|stores?|team|leadership|suppliers?)/i.test(
          new URL(snapshot.url).pathname,
        )
      )
        queue.push(snapshot.url);
    }
    const section = [];
    for (const url of queue) {
      if (checked.size >= pageLimit || signal.aborted) break;
      if (checked.has(url) || pages.has(url)) continue;
      checked.add(url);
      section.push(secureWebsite(url)?.href || url);
    }
    const found = await Promise.all(
      section.map((url) => readSameWebsite(url, lead, readPage, signal)),
    );
    for (const page of found) if (page) pages.set(page.url, { ...page, live: true });
  }
  for (const snapshot of snapshots)
    if (!pages.has(snapshot.url)) pages.set(snapshot.url, { ...snapshot, live: false });
  if (!pages.size)
    throw Object.assign(new Error('官网暂时无法读取，且没有可用于复核的官网快照。请稍后重试'), {
      status: 502,
    });
  const evidence = new Map();
  for (const page of pages.values()) {
    const contacts = extractContacts({
      content: page.content,
      sourceUrl: page.url,
      country: lead.market,
    });
    for (const contact of assignContactResponsibilities(contacts, [page], lead.market)) {
      if (!['email', 'phone'].includes(contact.kind)) continue;
      const channel = directoryChannel(contact.kind, contact.value, lead.market);
      if (!channel) continue;
      const group = evidence.get(channel.key) || [];
      group.push({ ...contact, ...channel, live: page.live });
      if (!recorded.has(channel.key)) recorded.set(channel.key, channel);
      evidence.set(channel.key, group);
    }
  }
  const emailChecks = new Map(
    websiteEmailChecks([...pages.values()], lead.name).map((check) => [check.value, check]),
  );
  const whatsapp = new Map();
  if (hunterNames) {
    for (const page of pages.values()) {
      for (const link of extractWebsiteMetadata({ content: page.content, sourceUrl: page.url })
        .social) {
        if (link.platform !== 'WhatsApp') continue;
        const channel = directoryChannel('whatsapp', link.url, lead.market);
        if (!channel) continue;
        const label = link.quote
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const normalized = label.toLowerCase();
        const named = hunterNames.filter((name) =>
          (' ' + normalized.replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ').includes(
            ' ' +
              name
                .toLowerCase()
                .replace(/[^\p{L}\p{N}]+/gu, ' ')
                .trim() +
              ' ',
          ),
        );
        const owner = named.length === 1 && /\bwhatsapp\b/i.test(label) ? named[0] : '';
        const general = link.method === 'footer_link' && !named.length;
        const entry = {
          value: channel.value,
          url: link.url,
          source_url: link.source_url,
          owner,
          company: general,
          quote: [label, channel.value].filter(Boolean).join(' / '),
        };
        const previous = whatsapp.get(channel.key);
        if (!previous) whatsapp.set(channel.key, entry);
        else if (previous.owner !== owner || previous.company !== general)
          whatsapp.set(channel.key, {
            ...previous,
            owner: '',
            company: previous.company && general,
          });
      }
    }
  }
  return {
    ...(hunterNames ? { whatsapp: [...whatsapp.values()].slice(0, 10) } : {}),
    emailLinksChecked: true,
    reviewed_at: new Date().toISOString(),
    pages: [...pages.values()].map(({ url, live }) => ({ url, live })),
    entries: [...recorded.values()].map((channel) => {
      const all = evidence.get(channel.key) || [];
      const sources = all.some((item) => item.live) ? all.filter((item) => item.live) : all;
      const found = sources.flatMap((source) =>
        (source.responsibilities || []).map((match) => ({
          source,
          match,
          owner: responsibility(match),
        })),
      );
      const eligible = found.filter((item) => item.owner);
      const identities = new Set(
        eligible.map(
          ({ owner }) => `${owner.kind}:${owner.name.toLowerCase()}:${owner.title.toLowerCase()}`,
        ),
      );
      const other = found.find(
        ({ match, owner }) => !owner && !['management', 'procurement'].includes(match.group),
      );
      const best = eligible[0];
      const commonPhone =
        channel.type === 'phone' &&
        sources.find((source) => source.primary && !source.responsibilities?.some(responsibility));
      const check = channel.type === 'email' && emailChecks.get(channel.value.toLowerCase());
      if (
        check?.status === 'company' &&
        !best &&
        (!other || other.match.group === 'general') &&
        sources.some((item) => item.source_url === check.url)
      ) {
        return {
          ...channel,
          purpose: 'unknown',
          source_url: check.url,
          live: pages.get(check.url).live,
          quote: lead.name + ' / ' + channel.value,
          exclusion: '官网标注为「公司总邮箱」',
        };
      }
      if (
        check?.status === 'mismatch' &&
        (other || best) &&
        identities.size <= 1 &&
        !(other && best)
      ) {
        const role = (other || best).match;
        return {
          ...channel,
          purpose: 'unknown',
          source_url: check.url,
          live: pages.get(check.url).live,
          quote: [role.original_title, channel.value].filter(Boolean).join(' / '),
          note: '官网文字与邮件链接不一致，发送前请核对',
          exclusion: '官网标注为「' + role.title + '」',
        };
      }
      if (
        identities.size === 1 &&
        !other &&
        !commonPhone &&
        best &&
        !(channel.type === 'email' && generalEmail.test(channel.value))
      ) {
        const { owner, source, match } = best;
        const published = source.raw_value || source.value;
        const identity = [match.name, match.original_title].filter(Boolean).join(' / ');
        return {
          ...channel,
          purpose: owner.purpose,
          source_url: source.source_url,
          quote: identity + ' / ' + published,
          live: source.live,
          exclusion: '',
          owner: { ...owner, source_url: source.source_url, quote: identity },
        };
      }
      const source = other?.source || commonPhone || best?.source || sources[0];
      const exclusion = !source
        ? '本次复核未找到对应渠道'
        : identities.size > 1 || (best && other)
          ? '同一渠道对应不同人员或职责，需人工核实'
          : commonPhone ||
              other?.match?.group === 'general' ||
              (channel.type === 'email' && generalEmail.test(channel.value))
            ? '官网通用入口'
            : other
              ? '官网标注为「' + other.match.title + '」'
              : '官网未明确该渠道的具名联系人或对口部门';
      return {
        ...channel,
        purpose: 'unknown',
        source_url: source?.source_url || '',
        live: source?.live,
        quote:
          (other
            ? [other.match.original_title, source?.raw_value || source?.value]
                .filter(Boolean)
                .join(' / ')
            : source?.quote) || '',
        exclusion,
        ...(best && (identities.size > 1 || other)
          ? {
              competing_sources: [...new Set(found.map(({ source }) => source.source_url))],
            }
          : {}),
      };
    }),
  };
}

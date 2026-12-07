import { contactPurposes } from '../domain/contact-directory.mjs';
import {
  buildContactPresentation,
  emailIdentity,
  phoneIdentity,
  webIdentity,
} from '../domain/contact-presentation.mjs';
import type { ContactOwner, Directory } from '../services/contactDirectory';
import type { Prospect } from '../services/leadLibrary';

type Detail = { url: string; quote?: string; label: string };
export type ContactRow = {
  key: string;
  type: 'email' | 'phone' | 'social';
  value: string;
  href?: string;
  platform?: string;
  purpose?: string;
  identity?: string;
  note?: string;
  owner?: ContactOwner;
  sources: Detail[];
};

function link(type: 'email' | 'phone', value: string) {
  const result = type === 'email' ? emailIdentity(value) : phoneIdentity(value);
  return { key: type + ':' + result.key, href: result.href };
}

function socialKey(href: string) {
  const url = new URL(href);
  if (/^(?:www\.)?linkedin\.com$/.test(url.hostname))
    return 'linkedin:' + url.pathname.replace(/\/$/, '').toLowerCase();
  if (url.hostname === 'wa.me') return 'whatsapp:' + url.pathname.replace(/\D/g, '');
  if (/^(?:api\.|www\.)?whatsapp\.com$/.test(url.hostname) && url.searchParams.has('phone'))
    return 'whatsapp:' + url.searchParams.get('phone')!.replace(/\D/g, '');
  return webIdentity(href).key;
}

function addSource(row: ContactRow, url?: string, quote?: string, label = '官网出处') {
  const href = url && webIdentity(url).href;
  if (!href || row.sources.some((item) => item.url === href && item.quote === quote)) return;
  row.sources.push({ url: href, quote, label });
}

export function contactRows(lead: Prospect, directory?: Directory) {
  const presentation = buildContactPresentation(lead);
  const rows = new Map<string, ContactRow>();
  for (const { platform, href } of presentation.social) {
    if (!href) continue;
    const key = socialKey(href);
    rows.set(key, { key, type: 'social', platform, href, value: href, sources: [] });
  }
  for (const channel of directory?.company_whatsapp || []) {
    const href = 'https://wa.me/' + channel.value.replace(/\D/g, '');
    const key = socialKey(href);
    const row: ContactRow = {
      key,
      type: 'social',
      platform: 'WhatsApp',
      href,
      value: href,
      identity: '公司',
      sources: [],
    };
    addSource(row, channel.source_url, channel.quote);
    rows.set(key, row);
  }
  const published = new Map<string, ContactRow>();
  for (const item of directory?.review?.entries || []) {
    if (item.type !== 'email' && item.type !== 'phone') continue;
    const info = link(item.type, item.value);
    const duty = item.duty || item.exclusion?.match(/^官网标注为「(.+)」$/)?.[1];
    if (!info.href || !duty || !webIdentity(item.source_url).href) continue;
    const row: ContactRow = {
      ...info,
      type: item.type,
      value: item.value,
      purpose: duty,
      note: item.note,
      sources: [],
    };
    addSource(
      row,
      item.source_url,
      item.quote,
      item.live === false ? '官网出处（留存）' : '官网出处',
    );
    published.set(row.key, row);
  }
  for (const { cards } of presentation.responsibilities) {
    for (const card of cards) {
      for (const { field, value } of card.entries) {
        const info = link(field, value);
        if (!info.href) continue;
        const publishedRow = published.get(info.key);
        const explicit =
          !card.inferred && !['unknown', 'general'].includes(card.group) && card.title;
        if (!publishedRow && (directory?.review || !explicit)) continue;
        const row: ContactRow = publishedRow || {
          ...info,
          type: field,
          value,
          purpose: card.title,
          sources: [],
        };
        row.value = value;
        if (explicit) row.identity = [card.name, card.scope].filter(Boolean).join(' · ');
        addSource(row, card.source_url);
        rows.set(info.key, row);
      }
    }
  }
  for (const row of published.values()) rows.set(row.key, row);
  // Older reviews saved both sides of conflicting links. Reconcile them against the archived page.
  if (!directory?.review?.emailLinksChecked) {
    for (const check of lead.emailChecks || []) {
      const info = link('email', check.value);
      if (check.status === 'link_only') rows.delete(info.key);
      else if (check.status === 'company' && info.href && !rows.has(info.key)) {
        const row: ContactRow = {
          ...info,
          type: 'email',
          value: check.value,
          purpose: '公司总邮箱',
          sources: [],
        };
        addSource(row, check.url, lead.name + ' / ' + check.value);
        rows.set(info.key, row);
      } else if (check.status === 'mismatch') {
        const row = rows.get(info.key);
        if (row) row.note = '官网文字与邮件链接不一致，发送前请核对';
      }
    }
  }
  for (const entry of lead.contactEvidence || []) {
    if (entry.kind !== 'email' && entry.kind !== 'phone') continue;
    const row = rows.get(link(entry.kind, entry.value).key);
    if (row && !row.sources.some((source) => source.url === entry.source_url))
      addSource(row, entry.source_url, entry.quote, '采集出处');
  }
  for (const [key, row] of rows) {
    if (row.type !== 'social' && !row.sources.length) rows.delete(key);
  }
  for (const owner of directory?.former_website === undefined ? directory?.owners || [] : []) {
    const identity = [owner.name, owner.title, owner.department].filter(Boolean).join(' · ');
    for (const channel of owner.channels) {
      if (channel.exclusion && !channel.confirmed) continue;
      const { type, value } = channel;
      const social = type === 'whatsapp' || type === 'linkedin';
      const href =
        type === 'whatsapp' ? 'https://wa.me/' + value.replace(/\D/g, '') : webIdentity(value).href;
      const info = social ? { key: href ? socialKey(href) : value, href } : link(type, value);
      if (!info.href) continue;
      const key = info.key;
      const row: ContactRow = rows.get(key) || {
        ...info,
        key,
        type: social ? 'social' : type,
        value,
        sources: [],
      };
      if (social) row.platform = type === 'whatsapp' ? 'WhatsApp' : 'LinkedIn';
      row.identity = identity;
      row.note = channel.note;
      row.owner = owner;
      if (channel.purpose !== 'unknown') row.purpose = contactPurposes[channel.purpose];
      else if (channel.confirmed) row.purpose ||= '本人联系';
      addSource(row, channel.source_url, channel.quote, '渠道归属来源');
      addSource(row, owner.source_url, owner.quote, '任职或职责来源');
      rows.set(key, row);
    }
  }
  return [...rows.values()];
}

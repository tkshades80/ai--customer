import { countryFor } from '../src/domain/country-catalog.ts';
import { extractContacts } from './contact-extractor.mjs';
import { normalizePhoneLines } from './phone-format.mjs';
import { productsRelevant } from './relevance.mjs';

const withoutHiddenLinks = (html) =>
  html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
const linksIn = (html) =>
  html.matchAll(
    /<a\b[^>]*?\s+href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))[^>]*>([\s\S]*?)<\/a>/gi,
  );
const footersIn = (html) =>
  [...html.matchAll(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi)].map(([part]) => part).join('\n');
export function mergeWebsiteSocial(...groups) {
  const accounts = new Map();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const account of group) {
      if (account?.platform && account.url) {
        const key = JSON.stringify([account.platform, account.url]);
        const previous = accounts.get(key);
        if (!previous || (previous.method !== 'footer_link' && account.method !== 'json_ld'))
          accounts.set(key, account);
      }
    }
  }
  const values = [...accounts.values()];
  const linked = new Set(
    values
      .filter(({ method }) => ['footer_link', 'website_link'].includes(method))
      .map(({ platform }) => platform),
  );
  return values.filter(({ method, platform }) => method !== 'json_ld' || !linked.has(platform));
}

export function websiteTextExcerpt(content, limit = 12000) {
  const text = String(content || '')
    .replace(/!\[[^\]]*\]\(\s*data:[^)]*\)/gi, '')
    .replace(/<img\b[^>]*\bsrc\s*=\s*["']data:[^>]*>/gi, '')
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n')
    .trim();
  if (text.length <= limit) return text;
  const tail = Math.min(4000, Math.floor(limit / 3));
  return text.slice(0, limit - tail - 2) + '\n\n' + text.slice(-tail);
}
export function websiteScope(value, base = '') {
  let text = String(value || '')
    .trim()
    .replace(/&amp;/g, '&');
  const origin = /^(https:\/\/[^/?#]+)/i.exec(String(base))?.[1];
  if (text.startsWith('//')) text = 'https:' + text;
  else if (!/^[a-z][\w+.-]*:/i.test(text) && origin) {
    if (text.startsWith('/')) text = origin + text;
    else
      text =
        (String(base).slice(origin.length).includes('/')
          ? String(base)
              .replace(/[?#].*$/, '')
              .replace(/[^/]*$/, '')
          : origin + '/') + text;
  }
  const match = /^https:\/\/([a-z0-9.-]+)(\/[^#]*)?(?:#.*)?$/i.exec(text);
  if (!match || text.length > 2500) return null;
  const host = match[1].toLowerCase().replace(/\.$/, '');
  if (
    !host.includes('.') ||
    /^\d+(\.\d+){3}$/.test(host) ||
    /(^|\.)(localhost|local|internal|test|invalid|example|lan)$/.test(host)
  )
    return null;
  const path = (match[2] || '/').split('?')[0];
  if (path.includes('..') || /%2e|%2f|%5c/i.test(path)) return null;
  return {
    url: 'https://' + host + (match[2] || '/'),
    host,
    domain: host.replace(/^www\./, ''),
    origin: 'https://' + host,
    path,
  };
}

export function extractWebsiteMetadata({ content, sourceUrl }) {
  const html = String(content || '');
  const decode = (value) =>
    String(value || '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&nbsp;|&#160;/g, ' ');
  const plain = (value) =>
    decode(value)
      .replace(/<(script|style|svg)(?=[\s>])[^>]*(?<!\/)>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const social = [];
  const addresses = [];
  const snippets = [];
  const serviceAreas = [];
  const source = websiteScope(sourceUrl);
  if (!source) return { social, addresses, snippets, service_areas: serviceAreas };
  const addArea = (value, method, quote, sectionQuote) => {
    if (Array.isArray(value)) {
      value.forEach((v) => addArea(v, method, quote, sectionQuote));
      return;
    }
    const name = typeof value === 'string' ? value.trim() : value?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 300 || /^https?:/i.test(name))
      return;
    const parent = typeof value === 'object' ? value.containedInPlace?.name : null;
    serviceAreas.push({
      name: name.trim() + (parent ? ', ' + parent : ''),
      type: typeof value === 'object' ? value['@type'] || null : null,
      source_url: sourceUrl,
      method,
      quote: String(quote).slice(0, 1500),
      ...(sectionQuote ? { section_quote: sectionQuote } : {}),
    });
  };
  const countryName = (value) => {
    const raw = typeof value === 'object' ? value?.name || value?.['@id'] : value;
    const valueText = String(raw || '').trim();
    return countryFor(valueText)?.name || valueText || null;
  };
  const addSocial = (raw, method, quote) => {
    const u = websiteScope(decode(raw).replace(/^http:\/\//i, 'https://'), sourceUrl);
    if (!u) return;
    const host = u.host.replace(/^(www|m|mobile)\./, '');
    const parts = u.path.split('/').filter(Boolean);
    let platform;
    let url = u.url.split(/[?#]/)[0].replace(/\/$/, '');
    if (
      host === 'facebook.com' &&
      parts.length &&
      (parts.length === 1 || /^(pages|p)$/.test(parts[0])) &&
      !/^(sharer(?:\.php)?|share(?:\.php)?|dialog|plugins|tr|login|help|watch|reel|events|marketplace|permalink\.php|photo\.php|story\.php|facebook\.php)$/i.test(
        parts[0],
      )
    ) {
      platform = 'Facebook';
      if (parts[0] === 'profile.php') {
        const id = /[?&]id=(\d+)/.exec(u.url)?.[1];
        if (!id) return;
        url += '?id=' + id;
      } else if (!['p', 'pages', 'groups'].includes(parts[0]))
        url = 'https://www.facebook.com/' + parts[0];
    } else if (
      host === 'instagram.com' &&
      parts.length === 1 &&
      !/^(p|reel|reels|stories|explore|accounts|direct|about)$/i.test(parts[0])
    ) {
      platform = 'Instagram';
      url = 'https://www.instagram.com/' + parts[0];
    } else if (
      /(^|\.)linkedin\.com$/.test(host) &&
      /^(company|school|showcase)$/.test(parts[0]) &&
      parts[1]
    ) {
      platform = 'LinkedIn';
      url = 'https://www.linkedin.com/' + parts.slice(0, 2).join('/');
    } else if (
      ['x.com', 'twitter.com'].includes(host) &&
      parts.length === 1 &&
      /^[a-z0-9_]{1,15}$/i.test(parts[0]) &&
      !/^(i|intent|search|share|home|hashtag)$/i.test(parts[0])
    ) {
      platform = 'X';
      url = 'https://x.com/' + parts[0].toLowerCase();
    }
    if (
      host === 'youtube.com' &&
      ((/^(channel|user|c)$/.test(parts[0]) && /^[\w.-]+$/.test(parts[1] || '')) ||
        (/^@[\p{L}\p{N}_.%-]+$/u.test(parts[0]) &&
          (parts.length === 1 ||
            /^(videos|featured|about|shorts|streams|playlists)$/.test(parts[1]))) ||
        (parts.length === 1 &&
          /^[\w.-]+$/.test(parts[0]) &&
          !/^(watch|embed|shorts|live|playlist|feed|results|redirect|account|premium|gaming|trending|upload|channel|user|c|oembed)$/i.test(
            parts[0],
          )))
    ) {
      platform = 'YouTube';
      url =
        'https://www.youtube.com/' +
        (parts[0].startsWith('@') ? parts[0] : parts.slice(0, 2).join('/'));
    }
    if (
      host === 'wa.me' ||
      (['api.whatsapp.com', 'web.whatsapp.com', 'whatsapp.com'].includes(host) &&
        u.path.replace(/\/$/, '') === '/send')
    ) {
      const number = host === 'wa.me' ? parts[0] : new URL(u.url).searchParams.get('phone');
      if (/^\+?[1-9]\d{6,14}$/.test(number || '') && (host !== 'wa.me' || parts.length === 1)) {
        platform = 'WhatsApp';
        url = 'https://wa.me/' + number.replace(/^\+/, '');
      } else if (
        host === 'wa.me' &&
        parts.length === 2 &&
        parts[0] === 'message' &&
        /^[a-z0-9]+$/i.test(parts[1])
      ) {
        platform = 'WhatsApp';
        url = 'https://wa.me/message/' + parts[1];
      }
    }
    if (
      /^(?:[a-z]{2}\.)?pinterest\.com$/.test(host) &&
      (parts.length === 1 || (parts.length === 2 && parts[1] === 'pins')) &&
      /^[\w.-]+$/.test(parts[0]) &&
      !/^(pin|search|ideas|business|today|login|settings|explore|pin-builder)$/i.test(parts[0])
    ) {
      platform = 'Pinterest';
      url = 'https://www.pinterest.com/' + parts[0];
    }
    if (host === 'tiktok.com' && parts.length === 1 && /^@[\w.-]+$/.test(parts[0])) {
      platform = 'TikTok';
      url = 'https://www.tiktok.com/' + parts[0];
    }
    if (
      /^houzz\.(com|com\.au|co\.nz|co\.uk)$/.test(host) &&
      /^(pro|professionals)$/.test(parts[0]) &&
      parts[1]
    ) {
      platform = 'Houzz';
    }
    if (platform)
      social.push({
        platform,
        url,
        source_url: sourceUrl,
        method,
        quote: String(quote).slice(0, 1500),
        status: '公开未验证',
      });
  };
  const visibleLinks = withoutHiddenLinks(html);
  const footer = footersIn(visibleLinks);
  for (const [section, method] of [
    [footer, 'footer_link'],
    [visibleLinks, 'website_link'],
  ])
    for (const m of linksIn(section)) {
      const href = m[1] || m[2] || m[3];
      if (method === 'website_link' && footer.includes(m[0])) continue;
      addSocial(href, method, m[0]);
    }
  for (const m of visibleLinks.matchAll(/\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/gi))
    addSocial(m[1], 'markdown_link', m[0]);
  const addAddress = (address, method, quote, owner = '', mapUrl = null) => {
    if (!address || typeof address !== 'object' || Array.isArray(address)) return;
    const str = (v) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
    const candidate = {
      country: countryName(address.addressCountry),
      region: str(address.addressRegion) || null,
      city: str(address.addressLocality) || null,
      street: str(address.streetAddress) || null,
      postal_code: str(address.postalCode) || null,
      source_url: sourceUrl,
      method,
      quote: String(quote).slice(0, 3000),
      owner: str(owner),
      ...(mapUrl ? { map_url: mapUrl } : {}),
      status: '官网公开地址',
    };
    if (candidate.street && (candidate.city || candidate.region)) addresses.push(candidate);
  };
  for (const m of html.matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const raw = m[1].trim();
      const walk = (v, depth = 0) => {
        if (!v || typeof v !== 'object' || depth > 15) return;
        if (Array.isArray(v)) {
          v.forEach((x) => walk(x, depth + 1));
          return;
        }
        const kinds = (Array.isArray(v['@type']) ? v['@type'] : [v['@type']])
          .filter(Boolean)
          .join(' ');
        const ownerUrl = websiteScope(v.url || v['@id'], sourceUrl);
        const eligible =
          /Organization|Corporation|LocalBusiness|Store|Service|Business|Place|Office/i.test(
            kinds,
          ) &&
          !/ServiceArea|AdministrativeArea|Country|State|City|Product/i.test(kinds) &&
          (!ownerUrl || ownerUrl.domain === source.domain);
        if (eligible) {
          addArea(v.areaServed || v.serviceArea, 'json_ld', raw);
          for (const a of Array.isArray(v.address) ? v.address : [v.address])
            addAddress(a, 'json_ld', raw, v.name);
          for (const link of Array.isArray(v.sameAs) ? v.sameAs : [v.sameAs])
            if (typeof link === 'string') addSocial(link, 'json_ld', raw);
          if (v.address || v.telephone || v.email || v.sameAs)
            snippets.push({ source_url: sourceUrl, text: raw.slice(0, 12000) });
        }
        for (const [key, x] of Object.entries(v))
          if (
            !/^(areaServed|serviceArea|author|review|reviews|manufacturer|seller|brand|mentions|address|sameAs)$/i.test(
              key,
            ) &&
            x &&
            typeof x === 'object'
          )
            walk(x, depth + 1);
      };
      walk(JSON.parse(raw));
    } catch {
      /* Malformed JSON-LD must not block other sources. */
    }
  }
  // Complete, explicit postal lines can be normalized without guessing from a service-area heading.
  const lines = decode(
    html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?\s*>|<\/(?:p|div|address|li)>/gi, '\n')
      .replace(/<[^>]*>/g, ' '),
  );
  const postal = (text, method, quote, mapUrl) => {
    for (const m of text.matchAll(
      /\b(\d{1,6}[A-Z]?[ \t]+[A-Za-z0-9 .#'-]{3,100}),\s*([A-Za-z .'-]{2,45}),\s*(AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s*,?\s*(\d{5}(?:-\d{4})?)(?:\s*,?\s*(USA|United States(?: of America)?))?(?=[\s.\])<]|$)/g,
    ))
      addAddress(
        {
          streetAddress: m[1],
          addressLocality: m[2],
          addressRegion: m[3],
          postalCode: m[4],
          addressCountry: m[5] || 'US',
        },
        method,
        quote || m[0],
        '',
        mapUrl,
      );
  };
  const isMap = (value) => {
    const u = websiteScope(decode(value).replace(/^http:\/\//i, 'https://'));
    return u &&
      (['maps.app.goo.gl', 'maps.google.com', 'goo.gl'].includes(u.host) ||
        (/(^|\.)google\.[a-z.]+$/.test(u.host) && /^\/maps(?:\/|$)/.test(u.path)))
      ? u.url
      : null;
  };
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const map = isMap(m[1]);
    if (map) postal(plain(m[2]), 'map_address_link', m[0], map);
  }
  for (const m of html.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi)) {
    const map = isMap(m[2]);
    if (map) postal(m[1], 'map_address_link', m[0], map);
  }
  postal(lines, 'postal_text');
  // Only read lists inside an explicit coverage section; generic site navigation is not coverage evidence.
  for (const heading of html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    if (
      !/^(?:Cities\s+We\s+(?:Serve|Service)|Service\s+Areas?(?:\s+We\s+Cover)?|Areas?\s+We\s+(?:Serve|Service)|Our\s+Service\s+Areas?|Proudly\s+Serving\s+[A-Za-z .,-]{1,70}(?:For\s+Over\s+\d+\s+Years)?)\s*:?$/i.test(
        plain(heading[2]),
      )
    )
      continue;
    const tail = html.slice(
      heading.index + heading[0].length,
      heading.index + heading[0].length + 24000,
    );
    const section = tail.split(/<h[1-6]\b/i)[0];
    const list = /<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(section)?.[2];
    const items = list
      ? [...list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
      : [...section.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)];
    for (const item of items) {
      const name = plain(item[1]);
      if (
        /^[A-Za-zÀ-ž][A-Za-zÀ-ž .,'’&()/-]{0,99}$/.test(name) &&
        !/contact|privacy|terms|quote|copyright|facebook|instagram/i.test(name)
      )
        addArea(name, 'service_list', item[0], heading[0]);
    }
  }
  for (const heading of html.matchAll(
    /^#{1,6}\s+(Cities We (?:Serve|Service)|Service Areas?|Areas We Serve)\s*\n/gim,
  )) {
    const section = html
      .slice(heading.index + heading[0].length)
      .split(/^#{1,6}\s/m)[0]
      .slice(0, 12000);
    for (const item of section.matchAll(/^[ \t]*[-*+]\s+([^\n]+)/gm)) {
      const name = plain(item[1])
        .replace(/^\[([^\]]+)\]\([^)]*\)$/, '$1')
        .trim();
      if (/^[A-Za-zÀ-ž][A-Za-zÀ-ž .,'’&()/-]{0,99}$/.test(name))
        addArea(name, 'service_list', item[0], heading[0]);
    }
  }
  const uniq = (items, key) =>
    items.filter((item, i) => items.findIndex((x) => key(x) === key(item)) === i);
  return {
    social: mergeWebsiteSocial(social),
    addresses: uniq(
      addresses.sort((a, b) => (b.method === 'json_ld') - (a.method === 'json_ld')),
      (x) => [x.country, x.region, x.city, x.street, x.postal_code].join('|'),
    ).slice(0, 10),
    snippets: snippets.slice(0, 4),
    service_areas: uniq(serviceAreas, (x) => x.name)
      .filter(
        (x) => x.name.includes(',') || !serviceAreas.some((y) => y.name.startsWith(x.name + ', ')),
      )
      .slice(0, 150),
  };
}

const imprint = /\/(?:impressum|imprint|legal[-_]notice)\/?$/i;
const legalPage =
  /\/(?:privacy(?:[-_/](?:policy|notice|statement))?|terms(?:[-_/](?:and|conditions|of|service|use))*|legal|impressum)\/?$/i;
const contactPage = /\/contact(?:us|[-_][a-z]{2,24})?(?:\.html?)?\/?$/i;
const locationsPage = /\/(?:our[-_])?locations\/?$/i;
const aboutPage = /\/about(?:[-_]us)?(?:\.html?)?\/?$/i;
const productDetail = /\/motorized-shad(?:es|ing)(?:\.html?)?\/?$/i;
const productIndex =
  /\/(?:products?|collections?|shop|services?|blinds(?:-range)?|shutters|curtains|awnings)\/?$/i;
const catalogDetailPath = /\/(?:products?|collections?)\/[^/]/i;
const serviceDetailPath = /\/services?\/[^/]/i;
const contactPath =
  /(?:^|[\s/_-])(?:contacts?(?:us|o)?|kontakt|contatti|contacto|showrooms?|locations?|stores?|branches|stockists?)(?=$|[\s/_.-])/i;

export function planWebsiteContactPages(sourceUrl, content, { withTeam = false } = {}) {
  const source = websiteScope(sourceUrl);
  if (!source) return [];
  const html = withoutHiddenLinks(String(content || ''));
  const candidates = new Set();
  for (const section of [footersIn(html), html]) {
    for (const [, quoted, single, bare, label] of linksIn(section)) {
      const href = quoted ?? single ?? bare;
      if (!href || /["'<>\\]|&(?:quot|apos|#(?:34|39|x22|x27));/i.test(href)) continue;
      const next = websiteScope(href, source.url);
      if (
        next?.domain !== source.domain ||
        /\/(?:wp-content|wp-includes|wp-json|policies)\/|\.(?:pdf|jpe?g|png|gif|svg|zip)$/i.test(
          next.path,
        )
      )
        continue;
      if (
        contactPath.test(next.path) ||
        contactPath.test(label.replace(/<[^>]*>/g, ' ')) ||
        (withTeam &&
          /\/(?:about(?:[-_]us)?|(?:our[-_])?team|leadership|management|suppliers?|vendor[-_]registration)\/?$/i.test(
            next.path,
          ))
      )
        candidates.add(next.url);
    }
  }
  return [...candidates];
}

function productIndexPath(path) {
  return path.replace(/\/page\/\d+\/?$/i, '');
}

export function websiteOperatingPagePriority(url, matchedPages) {
  const path = websiteScope(url)?.path || '';
  if (/\/(?:news|blog|local)\//i.test(path)) return -2;
  if (
    matchedPages?.has(url) ||
    productDetail.test(path) ||
    productIndex.test(productIndexPath(path)) ||
    catalogDetailPath.test(path) ||
    serviceDetailPath.test(path) ||
    /manufactur|\/cat\/|product-range/i.test(path)
  )
    return 2;
  return /about/i.test(path) ? 1 : 0;
}

export function websiteEvidencePagePriority(url, gap, matchedPages) {
  const path = websiteScope(url)?.path || '';
  if (/\/(?:news|blog|local|author)\//i.test(path)) return -1;
  const identityPage =
    imprint.test(path) ||
    legalPage.test(path) ||
    /\/(?:company|legal|registered-office|warranty|guarantee)(?:[\/_-]|\.|$)/i.test(path);
  const locationPage = locationsPage.test(path) || contactPath.test(path);
  if (['missing_company_identity', 'missing_archive_identity'].includes(gap))
    return identityPage ? 5 : aboutPage.test(path) ? 4 : locationPage ? 2 : 0;
  if (gap === 'missing_market_evidence')
    return locationPage ? 5 : identityPage || aboutPage.test(path) ? 3 : 0;
  const operating = websiteOperatingPagePriority(url, matchedPages);
  return gap === 'missing_page_body' && (identityPage || locationPage)
    ? Math.max(1, operating)
    : operating;
}

export function websiteRegionPath(url, includeLanguageRegion = false) {
  const path = websiteScope(url)?.path || '';
  const region = path.match(
    /^\/(?:(?:americas|emea|apac)\/[a-z]{2}(?:-[a-z]{2})?|(?:us|uk|gb)\/[a-z]{2})(?=\/|$)/i,
  )?.[0];
  if (region || !includeLanguageRegion) return region;
  const locale = /^\/[a-z]{2}-([a-z]{2})(?=\/|$)/i.exec(path);
  return locale && countryFor(locale[1]) ? locale[0] : undefined;
}

export function websitePagePriority(url, includeProducts = false, matchedPages, regionPath) {
  const scope = websiteScope(url);
  const path = scope?.path || '';
  if (includeProducts) {
    if (scope && url === scope.origin + (regionPath || '') + '/') return 8;
    if (imprint.test(path)) return 7.75;
    if (productDetail.test(path)) return 7.5;
    if (contactPage.test(path)) return 7;
    if (aboutPage.test(path)) return 6.875;
    if (matchedPages?.has(url)) return 6.75;
    if (locationsPage.test(path)) return 6.5;
    if (legalPage.test(path)) return 6;
    if (scope && productIndex.test(productIndexPath(path))) {
      const pageParams = new URL(scope.url).searchParams;
      const paginated =
        path !== productIndexPath(path) ||
        [...pageParams.keys()].some((name) => /^(?:page|paged|pagenumber|offset)$/i.test(name));
      return paginated ? 1 : regionPath || matchedPages?.size ? 4 : 7.25;
    }
  }
  if (/contact|联系我们|聯絡/i.test(url)) return 3;
  if (/about/i.test(url)) return 2;
  return legalPage.test(path) ? 1 : 0;
}

export function planWebsitePages(
  sourceUrl,
  content = '',
  {
    includeProducts = false,
    includeServiceDetails = false,
    includeLanguageRegion = false,
    target,
    matchedPages,
    regionPath,
    allEvidenceRoles = false,
  } = {},
) {
  const base = websiteScope(sourceUrl);
  if (!base) return [];
  const urls = [base.url, base.origin + (regionPath || '') + '/'];
  const links = [
    ...String(content)
      .replace(/<(script|style|svg|noscript)(?=[\s>])[^>]*(?<!\/)>[\s\S]*?<\/\1>/gi, ' ')
      .matchAll(
        /(?:<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'](?:[^>]*>((?:(?!<a\b)[\s\S]){0,512})<\/a>)?|\[([^\]]*)\]\(([^\s)]+)\))/gi,
      ),
  ];
  for (const m of links) {
    const raw = m[1] || m[4];
    const next = websiteScope(raw, base.url);
    const linkedRegion = regionPath && websiteRegionPath(next?.url, includeLanguageRegion);
    if (linkedRegion && linkedRegion !== regionPath) continue;
    const label = (m[2] || m[3] || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const matchedProduct =
      includeProducts &&
      next?.domain === base.domain &&
      (catalogDetailPath.test(next.path) ||
        (includeServiceDetails && serviceDetailPath.test(next.path))) &&
      label.length <= 100 &&
      (target?.product_scope === 'specific'
        ? productsRelevant([label], target) === 'matched'
        : target?.product_scope === 'all' &&
          /(?:^|[\s/_-])(?:blinds|shutters|curtains|drapes|awnings)(?:[\s/_-]|$)/i.test(next.path));
    if (
      next &&
      next.domain === base.domain &&
      (/contact|about|联系我们|聯絡|service[-_/ ]?areas?|areas[-_/ ](?:we[-_/ ])?(?:serve|service)/i.test(
        m[4] ? m[0] : raw,
      ) ||
        legalPage.test(next.path) ||
        (includeProducts &&
          (imprint.test(next.path) ||
            contactPage.test(next.path) ||
            locationsPage.test(next.path) ||
            matchedProduct ||
            productDetail.test(next.path) ||
            productIndex.test(productIndexPath(next.path)))) ||
        /^\/(?:cities|locations)\/?$/i.test(next.path)) &&
      !/\/(?:wp-content|wp-includes|wp-json)\//i.test(next.path) &&
      !/\.(pdf|jpe?g|png|gif|webp|svg|ico|zip|css|js|json|xml|woff2?)$/i.test(next.path)
    ) {
      urls.push(next.url);
      if (matchedProduct) matchedPages?.add(next.url);
    }
  }
  const unique = [...new Set(urls)];
  if (allEvidenceRoles) return unique;
  const first = unique.slice(0, base.path === '/' ? 1 : 2);
  const extra = unique
    .filter((u) => !first.includes(u))
    .sort(
      (a, b) =>
        websitePagePriority(b, includeProducts, matchedPages, regionPath) -
        websitePagePriority(a, includeProducts, matchedPages, regionPath),
    );
  return [...first, ...extra].slice(0, 5);
}

// 可见链接文字的产品/分类提示词（英文与中文品类词）。
const productLinkLabelHint =
  /(?:^|[\s/_-])(?:products?|collections?|ranges?|shops?|curtains?|blinds?|rideaux?)(?:$|[\s/_-])/i;
const categoryLinkLabelHint = /产品|分类|系列|商品|品类/;
// href 仅匹配无歧义的窗饰品类词，避免把 /products/8862 这类数字详情或
// "Partner spotlight" 第三方链接误当成品类导航页。
const windowProductPathHint = /(?:^|[\s/_-])(?:curtains?|blinds?|rideaux?)(?:$|[\s/_-])/i;

// Deterministically pick product/category page links from a homepage nav by
// matching link text or, for label-less links, a window word in the href.
// Only same-domain, non-asset pages are returned.
export function planProductPages(sourceUrl, content = '', { limit = 3 } = {}) {
  const source = websiteScope(sourceUrl);
  if (!source) return [];
  const html = withoutHiddenLinks(String(content || ''));
  const found = [];
  const seen = new Set();
  const labelText = (raw) =>
    String(raw || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&nbsp;|&#160;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  for (const [, quoted, single, bare, label] of linksIn(html)) {
    if (found.length >= limit) break;
    const href = quoted ?? single ?? bare;
    if (!href || /["'<>\\]|&(?:quot|apos|#(?:34|39|x22|x27));/i.test(href)) continue;
    const next = websiteScope(href, source.url);
    if (
      next?.domain !== source.domain ||
      seen.has(next.url) ||
      /\/(?:wp-content|wp-includes|wp-json)\//i.test(next.path) ||
      /\.(?:pdf|jpe?g|png|gif|webp|svg|ico|zip|css|js|json|xml|woff2?)$/i.test(next.path)
    )
      continue;
    const text = labelText(label);
    if (
      !productLinkLabelHint.test(text) &&
      !categoryLinkLabelHint.test(text) &&
      !windowProductPathHint.test(next.path)
    )
      continue;
    seen.add(next.url);
    found.push(next.url);
  }
  return found;
}

export function extractCatalogProducts(content, sourceUrl) {
  const html = String(content || '').replace(
    /<(script|style|svg|noscript)(?=[\s>])[^>]*(?<!\/)>[\s\S]*?<\/\1>/gi,
    ' ',
  );
  const visible = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  if (/\b(?:do not|don't|no longer)\s+(?:install|sell|offer|supply|provide)/i.test(visible))
    return [];
  const base = websiteScope(sourceUrl);
  if (!base) return [];
  const found = [];
  const pattern =
    /^(?:(?:E[ -]?ZIP|Zip[ -]?Track|Ziptrak|Outdoor|Indoor|Motorized|Motorised|Roller|Venetian|Roman|Zebra(?: \(Combi\))?|Cellular|Honeycomb|Panel(?: Glide)?|Vertical|Cassette|Plantation|Wood|Faux Wood|PVC|Aluminum|Aluminium|Bamboo(?: Woven)?|Duo Sheer|Tri Sheer|Uni Vertical|Skylight|Retractable|Folding Arm|Full Cassette|Semi Cassette|Wire Guide|Straight Drop|Pivot Arm|Automatic)(?: [A-Za-z]+){0,2} (?:Blinds?|Shades?|Screens?|Shutters?|Awnings?|Curtains?|Drapes?)|Blinds|Shades|Curtains|Shutters|Awnings|Pergolas|Veri Shades)$/i;
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const link = websiteScope(m[1], sourceUrl);
    const value = m[2]
      .replace(/<[^>]*>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (
      !link ||
      link.domain !== base.domain ||
      /blog|news|guide|privacy|terms|contact|career|cities|service-area|cost/i.test(link.path) ||
      !pattern.test(value)
    )
      continue;
    found.push({ value, quote: m[0], source_url: sourceUrl, method: 'catalog_link' });
  }
  return [...new Map(found.map((f) => [f.value.toLowerCase(), f])).values()].slice(0, 40);
}

export function combineWebsiteEvidence(pages, country = '') {
  const social = [],
    addresses = [],
    contacts = [],
    snippets = [],
    serviceAreas = [],
    products = [];
  const parsed = pages.map((page) => ({
    page,
    meta: extractWebsiteMetadata({ content: page.content, sourceUrl: page.url }),
  }));
  const confirmedCountry =
    country ||
    parsed.flatMap(({ meta }) => meta.addresses).find((address) => address.country)?.country ||
    '';
  for (const { page, meta } of parsed) {
    social.push(...meta.social);
    addresses.push(...meta.addresses);
    snippets.push(...meta.snippets);
    serviceAreas.push(...meta.service_areas);
    products.push(...extractCatalogProducts(page.content, page.url));
    contacts.push(
      ...extractContacts({
        content: page.content,
        sourceUrl: page.url,
        country: meta.addresses[0]?.country || confirmedCountry,
      }),
    );
  }
  const unique = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];
  const addressRank = (a) => (a.method === 'json_ld' ? 3 : a.method === 'map_address_link' ? 2 : 1);
  return {
    version: 'website-evidence-v4',
    products: unique(products, (x) => x.value.toLowerCase()),
    social: mergeWebsiteSocial(social),
    addresses: unique(
      addresses.sort((a, b) => addressRank(a) - addressRank(b)),
      (x) => [x.country, x.region, x.city, x.street].join('|'),
    ).sort((a, b) => addressRank(b) - addressRank(a)),
    service_areas: unique(serviceAreas, (x) => x.name),
    contacts: unique(
      contacts,
      (x) =>
        x.kind +
        ':' +
        (x.kind === 'form' ? x.source_url + ':' + (x.form_id || x.normalized) : x.normalized),
    ),
    snippets: unique(snippets, (x) => x.text),
    checked_urls: [...new Set(pages.filter((p) => p.content).map((p) => p.url))],
    checked_at: Date.now(),
  };
}

export function enrichmentFields(profile, evidence, existing = {}) {
  const fieldText = (v) =>
    Array.isArray(v)
      ? v.map(fieldText).join('\n')
      : v && typeof v === 'object'
        ? v.text || ''
        : String(v ?? '');
  const mergeLines = (a, b) =>
    [...new Set([...fieldText(a).split('\n'), ...b].map((v) => v.trim()).filter(Boolean))].join(
      '\n',
    );
  const old = profile.website_metadata || {};
  const unique = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];
  const social = mergeWebsiteSocial(old.social, evidence.social);
  const contacts = unique(
    [...(profile.latest_research?.contact_evidence || []), ...evidence.contacts],
    (x) =>
      x.kind +
      ':' +
      (x.kind === 'form'
        ? x.source_url + ':' + (x.form_id || x.normalized || x.value)
        : x.normalized || x.value),
  );
  const address = evidence.addresses[0] || old.addresses?.[0];
  const areas = unique(
    [...(old.service_areas || []), ...(evidence.service_areas || [])],
    (x) => x.name,
  );
  const next = {
    ...profile,
    ...(address?.country ? { actual_country: address.country } : {}),
    website_metadata: {
      ...old,
      ...evidence,
      social,
      service_areas: areas,
      addresses: evidence.addresses.length ? evidence.addresses : old.addresses || [],
      snippets: undefined,
    },
    latest_research: {
      ...profile.latest_research,
      contact_evidence: contacts,
      contact_extraction_version: evidence.version,
    },
  };
  const fields = {};
  for (const kind of ['phone', 'email']) {
    const label = kind === 'phone' ? '电话' : '邮箱';
    const merged = mergeLines(
      existing[label],
      contacts.filter((c) => c.kind === kind).map((c) => c.value),
    );
    if (kind === 'phone') {
      const value = normalizePhoneLines(
        merged,
        address?.country || profile.actual_country || existing['国家'] || '',
        Boolean(existing[label]),
      );
      if (value) fields[label] = value;
      continue;
    }
    const normalized = new Map();
    for (const line of merged.split('\n').filter(Boolean)) {
      const key = line.toLowerCase();
      if (!normalized.has(key)) normalized.set(key, line);
    }
    const value = [...normalized.values()].join('\n');
    if (value) fields[label] = value;
  }
  for (const platform of ['Facebook', 'Instagram', 'LinkedIn']) {
    const value = mergeLines(
      existing[platform],
      social.filter((x) => x.platform === platform).map((x) => x.url),
    );
    if (value) fields[platform] = value;
  }
  if (areas.length) {
    fields['服务地区'] = mergeLines(
      existing['服务地区'],
      areas.map((x) => x.name),
    );
  }
  if (address) {
    if (address.country) fields['国家'] = address.country;
    if (address.region || address.city)
      fields['州 / 城市'] = [address.region, address.city].filter(Boolean).join(' · ');
    fields['详细地址'] = [
      address.street,
      address.city,
      address.region,
      address.postal_code,
      address.country,
    ]
      .filter(Boolean)
      .join(', ');
  }
  return { fields, profile: next };
}

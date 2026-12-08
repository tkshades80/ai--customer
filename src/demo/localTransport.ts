import { builtinProducts } from '../domain/acquisition-products.mjs';
import { labels, readStore, type Company } from './sourceModel';
function prospect(c: Company) {
  const product = [...new Set(c.entries.map((e) => e.product))].join('\n'),
    source = [...new Set(c.entries.map((e) => labels[e.source]))].join('、');
  const description = c.entries.map((r) => r.role + ' · ' + r.product)[0] || '';
  const website = c.website;
  const profileUrl = c.profileUrl || '';
  const customs = c.entries.filter((e) => e.source === 'customs' && e.date);
  return {
    id: c.id,
    name: c.name,
    market: c.country,
    domain: website
      ? website.replace(/^https?:\/\//i, '')
      : profileUrl
        ? profileUrl.replace(/^https?:\/\//i, '')
        : '域名待核实',
    website,
    identitySource: c.identitySource || (website ? 'website' : 'profile'),
    profileUrl,
    product,
    source,
    type: c.entries[0]?.role || 'unknown',
    grade: c.grade || '',
    score: null,
    status: c.status || '待开发',
    city: '',
    region: '',
    contact: '',
    phone: '',
    email: '',
    updatedAt: null,
    createdAt: null,
    match: '',
    regionLabel: '',
    ratingSummary: c.ratingSummary || '待评级',
    contactSummary: { label: '待补充', detail: '' },
    fields: { 企业名称: c.name, 主营产品: product, 来源: source },
    evidence: description,
    mainProductPreference: description,
    audience: 'B',
    facts: [],
    contactEvidence: [],
    tradeRecords: customs.length
      ? {
          status: 'matched' as const,
          checkedAt: new Date().toISOString(),
          scope: '近 6 个月 · ' + c.country,
          records: customs.map((e) => ({
            id: e.record || e.date || '',
            date: e.date || '',
            description: e.product,
            company: e.name,
            role: e.role,
            source: labels[e.source],
          })),
        }
      : undefined,
    version: String(c.entries.length),
  };
}
export function installLocalTransport() {
  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/'))
      return original(input, init);
    const path = url.pathname,
      p = url.searchParams;
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    if (path.endsWith('/acquisition/products')) return json({ products: builtinProducts });
    if (path.endsWith('/acquisition/status')) return json({ configured: true });
    if (path.endsWith('/acquisition/jobs')) return json({ jobs: [] });
    if (path.endsWith('/acquisition/schedules')) return json({ schedules: [] });
    if (path.endsWith('/acquisition/platform-filters') && (!init?.method || init.method === 'GET'))
      return json({ revision: 0, disabledPostPlatforms: [], domainRules: [] });
    if (path.endsWith('/acquisition/search-preview')) {
      const task = JSON.parse(String(init?.body || '{}'));
      return json({
        queries: [
          { country: task.country, query: [task.product, task.country, 'wholesale'].join(' ') },
        ],
      });
    }
    if (path.endsWith('/overview') && p.has('summary')) return json({ count: 0 });
    if (path.endsWith('/branding')) return json({ candidates: [] });
    if (
      path.startsWith('/api/v1/leads/real') &&
      (!init?.method || init.method === 'GET' || path.endsWith('/refresh'))
    ) {
      const state = readStore(),
        leads = state.companies.map(prospect);
      const meta = {
        scope: 'demo-local',
        sync: { refreshing: false, revision: state.runs.length + 1 },
        total: leads.length,
        syncedAt: null,
        source: 'demo',
      };
      if (/\/real(?:\/list|\/refresh)?$/.test(path)) {
        const q = (p.get('q') || '').toLowerCase();
        const filtered = leads.filter(
          (l) =>
            (l.name + ' ' + l.product + ' ' + l.domain).toLowerCase().includes(q) &&
            (!p.get('market') || p.get('market') === l.market) &&
            (!p.get('grade') || p.get('grade') === l.grade) &&
            (!p.get('status') || p.get('status') === l.status) &&
            (!p.get('product') || l.product.includes(p.get('product')!)),
        );
        const page = Number(p.get('page') || 1);
        const visible = path.endsWith('/real')
          ? filtered
          : filtered.slice((page - 1) * 8, page * 8);
        return json({
          ...meta,
          page,
          filteredTotal: filtered.length,
          leads: visible,
          facets: {
            grades: {},
            markets: [...new Set(leads.map((l) => l.market))],
            statuses: ['待开发'],
          },
          dossiers: visible.map((lead) => ({ lead, version: lead.version })),
        });
      }
      const lead = leads.find((l) => path === '/api/v1/leads/real/' + l.id);
      if (lead) return json({ ...meta, lead, version: lead.version });
    }
    return json({ error: '本地演示仅开放获客与客户档案流程' }, 404);
  };
}

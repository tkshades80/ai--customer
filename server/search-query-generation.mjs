import { countryFor } from '../src/domain/country-catalog.ts';
import {
  builtinProducts,
  isAllProductScope,
  productTerms,
} from '../src/domain/acquisition-products.mjs';
import { attributes } from './branding.mjs';
import { territoriesByLanguages } from './market-language-data.mjs';
import { searchRegions } from './search-regions.mjs';

const fallbackLanguages = new Map(
  Object.entries(territoriesByLanguages).flatMap(([languages, countries]) =>
    countries.split(' ').map((country) => [country, languages.split(' ')]),
  ),
);
const builtin = new Set(builtinProducts.map(({ value }) => value));
const sanitize = (value) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';
const phrase = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’&+().\/-]*$/u;

export function websitePrimaryLanguage(html) {
  const tag = typeof html === 'string' && /<html\b[^>]*>/i.exec(html)?.[0];
  const language = tag && attributes(tag).lang;
  if (!language || !/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i.test(language)) return;
  try {
    const tagLanguage = new Intl.Locale(language.replaceAll('_', '-')).language;
    return ['und', 'mul', 'zxx'].includes(tagLanguage) ? undefined : tagLanguage;
  } catch {
    // Invalid language declarations supply no evidence.
  }
}

export function marketSearchLanguages(country, observed = []) {
  const fallback = fallbackLanguages.get(countryFor(country)?.code) || ['en'];
  if (observed.length < 5) return [...new Set([...fallback, 'en'])];
  const counts = new Map();
  for (const language of observed) counts.set(language, (counts.get(language) || 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  const supported = ranked
    .filter(([, count]) => count >= Math.max(2, Math.ceil(observed.length / 5)))
    .map(([language]) => language);
  const [primary] = supported;
  return [
    ...new Set([
      ...supported.slice(0, 3),
      // Keep a seed language to check whether the observed result pool missed it.
      ...(primary && !fallback.includes(primary) ? fallback.slice(0, 1) : []),
      ...(!primary ? fallback : []),
      'en',
    ]),
  ];
}

function searchProducts(input) {
  if (!input.products?.length) return productTerms(input);
  return input.products.map(({ value }) => value);
}

const roleTypes = (input) =>
  input.customer_types || (input.customer_type ? [input.customer_type] : []);

export function rewriteRegions(input, feedback) {
  return feedback?.reason === 'duplicates' ? searchRegions.get(input.country) || [] : [];
}

const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['queries'],
  properties: {
    queries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['language', 'product', 'term', 'role', 'role_type', 'region'],
        properties: {
          language: { type: 'string' },
          product: { type: 'string' },
          term: { type: 'string' },
          role: { type: 'string' },
          role_type: { type: ['string', 'null'] },
          region: { type: ['string', 'null'] },
        },
      },
    },
  },
};

export function searchQueryRequest(input, { languages, limit, feedback, history, regions }) {
  const products = searchProducts(input);
  return {
    schemaName: 'acquisition_search_queries',
    schema: outputSchema,
    messages: [
      {
        role: 'system',
        content:
          '为指定出口市场生成用于发现独立企业官网的简短搜索词。按照给出的检索语言顺序，优先使用当地企业常用的产品和供货角色用语，兼顾其他列出的语言，英语仅作补充。product 必须逐字取自 allowed_products；term 是该产品的地道等价名称，role 是任务指定客户类型的地道表达。指定了客户类型时，role_type 必须取自 customer_types，否则填 null，可覆盖制造商、批发商、经销商等供货角色。region 要么逐字取自 allowed_regions，要么填 null。term 和 role 只填写短语，不填写品牌替代品、国家、网址、引号或搜索运算符。保留指定品牌和型号。反馈及历史词只作参考，遵守任务原有条件。每个条目须是可用的不同组合，返回数不得超过 limit。',
      },
      {
        role: 'user',
        content: JSON.stringify({
          country: input.country,
          product_scope: isAllProductScope(input) ? 'all' : 'specific',
          allowed_products: products,
          product_aliases: input.products?.filter(({ aliases }) => aliases?.length),
          customer_types: roleTypes(input),
          ...(regions?.length ? { allowed_regions: regions } : {}),
          environment_preference: input.environment_preference,
          languages,
          limit,
          ...(feedback ? { feedback } : {}),
          ...(history?.length ? { history } : {}),
        }),
      },
    ],
  };
}

export function validatedSearchQueries(input, output, { languages, limit, regions = [] }) {
  const country = countryFor(input.country);
  if (!country || !Array.isArray(output?.queries)) return [];
  const broad = isAllProductScope(input);
  const products = new Set(searchProducts(input));
  const roles = roleTypes(input);
  const queries = new Map();
  for (const row of output.queries.slice(0, limit * 3)) {
    if (!row || !languages.includes(row.language) || !products.has(row.product)) continue;
    if (roles.length && !roles.includes(row.role_type)) continue;
    if (row.region != null && !regions.includes(row.region)) continue;
    const term = sanitize(row.term);
    const role = sanitize(row.role);
    if (term.length > 65 || role.length > 45 || !phrase.test(term) || !phrase.test(role)) continue;
    const market = new Intl.DisplayNames(row.language, { type: 'region' }).of(country.code);
    const original = sanitize(row.product);
    const preserve =
      !broad && !builtin.has(row.product) && original.toLowerCase() !== term.toLowerCase();
    const query = ['"' + term + '"', preserve && '"' + original + '"', role, market, row.region]
      .filter(Boolean)
      .join(' ');
    if (query.length > 128 || (preserve && /["\r\n]/.test(original))) continue;
    const key = query.toLowerCase();
    if (!queries.has(key))
      queries.set(key, {
        country: input.country,
        language: row.language,
        product: row.product,
        ...(row.region && { searchRegion: row.region }),
        query,
      });
  }
  return [...queries.values()]
    .sort((a, b) => languages.indexOf(a.language) - languages.indexOf(b.language))
    .slice(0, limit);
}

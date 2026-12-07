import { isCountryScope, WORLDWIDE_COUNTRY } from '../src/domain/country-catalog.ts';
import acquisition from '../src/data/acquisition.json' with { type: 'json' };
import {
  MAX_SELECTED_PRODUCTS,
  MAX_SELECTED_PRODUCT_CHARACTERS,
  ALL_PRODUCTS_VALUE,
  environmentPreferenceLabels,
  isAllProductScope,
  validateProduct,
} from '../src/domain/acquisition-products.mjs';

const invalid = (message) => Object.assign(new Error(message), { status: 400 });
export function validateCountryScope(input) {
  if (!isCountryScope(input))
    throw Object.assign(invalid('请选择“所有国家”或一个支持的国家全境。旧范围需要重新选择。'), {
      code: 'INVALID_COUNTRY_SCOPE',
    });
}

export function countryTarget(input, country) {
  if (
    (input.market_countries?.length ?? 0) < 2 &&
    (input.country !== WORLDWIDE_COUNTRY || country === WORLDWIDE_COUNTRY)
  )
    return input;
  return {
    ...input,
    country,
    market_countries: [country],
    target_markets: undefined,
    query_mode: 'auto',
    search_query: undefined,
  };
}

export function validateTarget(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw invalid('请提交有效的搜索参数');
  const country = typeof input.country === 'string' ? input.country.trim() : input.country;
  const region = typeof input.region === 'string' ? input.region.trim() : input.region;
  validateCountryScope({ ...input, country, region });
  if (
    ['audience', 'preferred_requirements', 'required_requirements'].some((key) =>
      Object.hasOwn(input, key),
    )
  )
    throw invalid('获客任务不再支持服务客群筛选、补充要求或必需条件');
  const result = {};
  if (input.product_scope !== undefined && !['all', 'specific'].includes(input.product_scope))
    throw invalid('请选择全部窗饰业务或指定产品');
  if (
    input.environment_preference !== undefined &&
    !Object.hasOwn(environmentPreferenceLabels, input.environment_preference)
  )
    throw invalid('室内室外偏好必须是均可、优先室内或优先室外');
  if (input.products !== undefined && !Array.isArray(input.products))
    throw invalid('产品必须为有效的产品列表');
  // A legacy empty product is still an invalid specific task, rather than an
  // instruction to silently broaden a previously configured search.
  if (
    input.product_scope === undefined &&
    input.product !== undefined &&
    (typeof input.product !== 'string' || !input.product.trim()) &&
    !input.products?.length
  )
    throw invalid('参数 product 不能为空且必须是字符串');
  const allProducts = isAllProductScope(input);
  if (allProducts) {
    if (input.products?.length)
      throw invalid('全部窗饰业务无需选择具体产品，请清空产品或切换为指定产品');
    result.product_scope = 'all';
    result.products = [];
  } else if (input.product_scope !== undefined) result.product_scope = 'specific';
  if (allProducts || input.environment_preference !== undefined)
    result.environment_preference = input.environment_preference ?? 'all';
  for (const key of ['country', 'product', 'region']) {
    const value =
      key === 'product' && allProducts
        ? ALL_PRODUCTS_VALUE
        : key === 'product' && Array.isArray(input.products) && input.products.length
          ? input.products.map((p) => p?.value).join(', ')
          : (input[key] ?? (key === 'region' ? '' : undefined));
    const maximum = key === 'product' ? MAX_SELECTED_PRODUCT_CHARACTERS : 500;
    if (typeof value !== 'string' || value.length > maximum)
      throw invalid(`参数 ${key} 必须是字符串且不能超过 ${maximum} 字符`);
    result[key] = value.trim();
    if (key === 'product' && !result[key]) throw invalid(`参数 ${key} 不能为空`);
  }
  if (input.products !== undefined && !allProducts) {
    if (
      !Array.isArray(input.products) ||
      input.products.length < 1 ||
      input.products.length > MAX_SELECTED_PRODUCTS
    )
      throw invalid(`每次请选择1–${MAX_SELECTED_PRODUCTS}个产品`);
    result.products = input.products.map(validateProduct);
    if (new Set(result.products.map((p) => p.value.toLowerCase())).size !== result.products.length)
      throw invalid('同一任务不能重复选择相同产品名称');
  }
  const customerType = input.customer_type ?? '';
  if (
    typeof customerType !== 'string' ||
    (customerType && !acquisition.customerTypes.some((t) => t.value === customerType))
  )
    throw invalid('请选择有效的客户类型');
  const profile = input.customer_profile ?? 'all';
  if (!acquisition.profiles.some((p) => p.value === profile)) throw invalid('请选择有效的客户画像');
  result.customer_type = customerType;
  result.customer_profile = profile;
  if (input.customer_types !== undefined) {
    if (
      !Array.isArray(input.customer_types) ||
      input.customer_types.length > acquisition.customerTypes.length ||
      input.customer_types.some(
        (value) => !acquisition.customerTypes.some((type) => type.value === value),
      )
    )
      throw invalid('请选择有效的客户类型');
    result.customer_types = [...new Set(input.customer_types)];
    // The plural field is authoritative; legacy singular/profile filters must not narrow the new form.
    result.customer_type = '';
    result.customer_profile = 'all';
  }
  if (input.query_mode !== undefined) {
    if (input.query_mode !== 'auto') throw invalid('新任务仅支持自动生成搜索词');
    result.query_mode = 'auto';
  } else if (allProducts || country === WORLDWIDE_COUNTRY || input.market_countries?.length > 1)
    result.query_mode = 'auto';
  const channel = input.acquisition_channel ?? 'tavily_web';
  if (!['tavily_web', 'web'].includes(channel)) throw invalid('该获客渠道尚未接入');
  result.acquisition_channel = channel;
  result.market_countries =
    input.market_countries ?? (result.country === WORLDWIDE_COUNTRY ? [] : [result.country]);
  return result;
}

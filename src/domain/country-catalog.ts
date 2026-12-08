import codes from 'i18n-iso-countries/codes.json' with { type: 'json' };
import gdpOrder from '../data/country-gdp-order.json' with { type: 'json' };

import englishNames from 'i18n-iso-countries/langs/en.json' with { type: 'json' };
import chineseNames from 'i18n-iso-countries/langs/zh.json' with { type: 'json' };

function catalogNames(names: Record<string, string | string[]>, code: string) {
  const value = names[code];
  return Array.isArray(value) ? value : [value];
}

const english = new Intl.DisplayNames('en', { type: 'region' });
const chinese = new Intl.DisplayNames('zh-CN', { type: 'region' });
const rank = new Map(gdpOrder.map((code, i) => [code, i]));
export const countries = codes
  .map(([code, iso3]) => {
    // Stored search targets must use the same names across ICU versions.
    const name = code === 'US' ? 'United States' : catalogNames(englishNames.countries, code)[0];
    const zh = catalogNames(chineseNames.countries, code)[0];
    return { code, iso3, name, zh, label: zh + '.' + name };
  })
  .sort(
    (a, b) =>
      (rank.get(a.code) ?? Infinity) - (rank.get(b.code) ?? Infinity) ||
      a.name.localeCompare(b.name, 'en'),
  );
const aliases: Record<string, string[]> = {
  US: ['United States of America', 'America', 'U.S.', 'U.S.A.'],
  GB: ['UK', 'Great Britain'],
  AU: ['澳洲'],
  AE: ['UAE', '阿拉伯联合酋长国', 'Dubai', '迪拜'],
  KR: ['Republic of Korea', 'Korea, Republic of'],
  VN: ['Viet Nam'],
  CN: [
    'PRC',
    'Mainland China',
    'China Mainland',
    '中国大陆',
    '中國大陸',
    '中华人民共和国',
    '中華人民共和國',
  ],
  TW: [
    'Taiwan, China',
    'Taiwan (ROC)',
    'Taiwan (R.O.C.)',
    'Taiwan Province of China',
    '台湾地区',
    '中国台湾',
    '中国台湾地区',
    '台灣',
    '臺灣',
    '中國台灣',
    '中國臺灣',
  ],
  TR: ['Turkey'],
  HK: [
    'Hong Kong',
    'Hong Kong SAR',
    'Hong Kong SAR China',
    'Hong Kong SAR, China',
    '香港',
    '中国香港',
    '中國香港',
    '香港特别行政区',
    '香港特別行政區',
  ],
  MO: [
    'Macao',
    'Macau',
    'Macao SAR',
    'Macau SAR',
    '澳门',
    '澳門',
    '中国澳门',
    '中國澳門',
    '澳门特别行政区',
    '澳門特別行政區',
  ],
};
const byName = new Map(
  countries.flatMap((c) =>
    [
      c.name,
      c.zh,
      c.code,
      c.iso3,
      c.label,
      english.of(c.code),
      chinese.of(c.code),
      ...catalogNames(englishNames.countries, c.code),
      ...catalogNames(chineseNames.countries, c.code),
      ...(aliases[c.code] || []),
    ]
      .filter((name): name is string => Boolean(name))
      .map((name) => [name.toLowerCase(), c] as const),
  ),
);
export const countryFor = (value?: string | null) => byName.get(value?.trim().toLowerCase() || '');
// 国家的常见名称与缩写形式（英文名、ISO2/ISO3 码、中文名及常见缩写），
// 供档案身份判定等在正文中逐字命中属地时使用。
export function countryForms(value?: string | null) {
  const country = countryFor(value);
  if (!country) return [];
  return [
    country.name,
    country.code,
    country.iso3,
    country.zh,
    ...(aliases[country.code] || []),
  ].filter((name): name is string => Boolean(name));
}
export const excludedAcquisitionCountryCodes = new Set(['CN', 'HK', 'MO', 'TW']);
const exportCountries = countries.filter(({ code }) => !excludedAcquisitionCountryCodes.has(code));
const targetCodes = new Set(
  'US AU CA GB SG MY NZ TH VN AE ZA GH PH PL NL DE IT BE BR CL AR CO MX KR JP'.split(' '),
);
const targetCountries = exportCountries.filter((country) => targetCodes.has(country.code));
const capitalTimeZones: Record<string, string> = {
  US: 'America/New_York',
  AU: 'Australia/Sydney',
  CA: 'America/Toronto',
  GB: 'Europe/London',
  SG: 'Asia/Singapore',
  MY: 'Asia/Kuala_Lumpur',
  NZ: 'Pacific/Auckland',
  TH: 'Asia/Bangkok',
  VN: 'Asia/Ho_Chi_Minh',
  AE: 'Asia/Dubai',
  ZA: 'Africa/Johannesburg',
  GH: 'Africa/Accra',
  PH: 'Asia/Manila',
  PL: 'Europe/Warsaw',
  NL: 'Europe/Amsterdam',
  DE: 'Europe/Berlin',
  IT: 'Europe/Rome',
  BE: 'Europe/Brussels',
  BR: 'America/Sao_Paulo',
  CL: 'America/Santiago',
  AR: 'America/Argentina/Buenos_Aires',
  CO: 'America/Bogota',
  MX: 'America/Mexico_City',
  KR: 'Asia/Seoul',
  JP: 'Asia/Tokyo',
};

export const marketTimeZone = (country: string) =>
  capitalTimeZones[countryFor(country)?.code ?? ''];

const option = (c: (typeof countries)[number]) => ({
  label: c.code === 'AE' ? c.label + '（迪拜）' : c.label,
  value: c.name,
  keywords: [c.code, c.iso3, ...(aliases[c.code] || [])].join(' '),
});
export const acquisitionMarkets = exportCountries.map(option);
export const acquisitionCountryNames = targetCountries.map(({ name }) => name);
export const worldwideAcquisitionCountryNames = [
  ...new Set([...acquisitionCountryNames, ...acquisitionMarkets.map(({ value }) => value)]),
];
export const WORLDWIDE_COUNTRY = 'worldwide';
export const WORLDWIDE_LABEL = '所有国家';
export const acquisitionScopes = [
  { value: WORLDWIDE_COUNTRY, label: WORLDWIDE_LABEL, keywords: '全球 global worldwide' },
  ...acquisitionMarkets,
];
export const outreachMarkets = targetCountries.map((country) => ({
  ...option(country),
  value: country.code,
}));
export const countryFilters = [
  { label: '全部国家', value: '' },
  ...exportCountries.map((country) => ({ ...option(country), value: country.zh })),
  { label: '待确定', value: '待确定' },
];

// UN M49 overview. North America includes Central America and the Caribbean.
// XK is an extra catalogue entry grouped geographically.
export const acquisitionContinents = [
  [
    '亚洲',
    'AE AF AM AZ BD BH BN BT CY GE ID IL IN IQ IR JO JP KG KH KP KR KW KZ LA LB LK MM MN MV MY NP OM PH PK PS QA SA SG SY TH TJ TL TM TR UZ VN YE',
  ],
  [
    '欧洲',
    'AD AL AT AX BA BE BG BY CH CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS RU SE SI SJ SK SM UA VA XK',
  ],
  [
    '非洲',
    'AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG EH ER ET GA GH GM GN GQ GW IO KE KM LR LS LY MA MG ML MR MU MW MZ NA NE NG RE RW SC SD SH SL SN SO SS ST SZ TD TF TG TN TZ UG YT ZA ZM ZW',
  ],
  [
    '北美洲',
    'AG AI AW BB BL BM BQ BS BZ CA CR CU CW DM DO GD GL GP GT HN HT JM KN KY LC MF MQ MS MX NI PA PM PR SV SX TC TT US VC VG VI',
  ],
  ['南美洲', 'AR BO BR BV CL CO EC FK GF GS GY PE PY SR UY VE'],
  [
    '大洋洲',
    'AS AU CC CK CX FJ FM GU HM KI MH MP NC NF NR NU NZ PF PG PN PW SB TK TO TV UM VU WF WS',
  ],
  ['南极洲', 'AQ'],
].map(([label, codes]) => {
  const members = new Set(codes.split(' '));
  return {
    label,
    countries: exportCountries.filter((c) => members.has(c.code)).map((c) => c.name),
  };
});

const supportedNames = new Set(acquisitionMarkets.map(({ value }) => value));
export function isCountryScope(input: {
  country: string;
  region?: unknown;
  market_countries?: unknown;
  target_markets?: unknown;
}) {
  if (input.region != null && input.region !== '') return false;
  if (input.country === WORLDWIDE_COUNTRY)
    return (
      input.target_markets === undefined &&
      (input.market_countries === undefined ||
        (Array.isArray(input.market_countries) && input.market_countries.length === 0))
    );
  if (!supportedNames.has(input.country)) return false;
  const selected = input.market_countries === undefined ? [input.country] : input.market_countries;
  if (
    !Array.isArray(selected) ||
    selected[0] !== input.country ||
    selected.length > supportedNames.size ||
    selected.length !== new Set(selected).size ||
    !selected.every((name) => supportedNames.has(name))
  )
    return false;
  const legacy = input.target_markets;
  return (
    legacy === undefined ||
    (Array.isArray(legacy) &&
      legacy.length === selected.length &&
      legacy.every((name, index) => name === selected[index]))
  );
}

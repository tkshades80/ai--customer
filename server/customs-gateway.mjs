import { randomUUID } from 'node:crypto';
import { countryFor, excludedAcquisitionCountryCodes } from '../src/domain/country-catalog.ts';

const billOfLadingUrl = 'https://tradedata.billofladingdata.com/partner-api/shipping-records';
const pageSize = 20;
const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

function date(value) {
  const s = text(value).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  return /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
    ? s
    : '';
}

function gatewayUrl(value, local) {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      (url.protocol === 'https:' || (local && loopback && url.protocol === 'http:')) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return url.href;
  } catch {
    // The connection page shows the gateway as unavailable until the endpoint is configured.
  }
  return '';
}

function normalizeQuery(input) {
  const market = countryFor(text(input?.country));
  if (!market || excludedAcquisitionCountryCodes.has(market.code))
    throw fail(400, '请选择一个可用的出口目标国家');
  const { mode, term, start, end, page } = input;
  if (
    !['product', 'exporter'].includes(mode) ||
    typeof term !== 'string' ||
    !term.trim() ||
    term.length > 160 ||
    /[\x00-\x1f\x7f]/.test(term)
  )
    throw fail(400, '请输入有效的货品关键词或出口商名称');
  if (
    date(start) !== start ||
    date(end) !== end ||
    !start ||
    !end ||
    end < start ||
    Date.parse(end) - Date.parse(start) > 366 * 86400000
  )
    throw fail(400, '请选择有效的起止日期，范围最多 12 个月');
  if (!Number.isSafeInteger(page) || page < 1 || page > 50)
    throw fail(400, '海关查询最多支持 50 页');

  return {
    type: 'imp',
    page_no: page,
    page_size: pageSize,
    date_range: { start_date: start, end_date: end },
    import_countries: [market.code],
    ...(mode === 'product' ? { products: [term.trim()] } : { exporter_names: [term.trim()] }),
  };
}

// These mappings come from the previous shipment adapters and the current provider contract.
function shipment(row, billOfLading) {
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw fail(502, '海关服务返回的提单格式不正确');
  return {
    id: text(row.id),
    billNumber: text(billOfLading ? row.bill_of_lading_nbr : row.bill_of_lading_number),
    date: date(billOfLading ? row.bydate : row.date),
    description: text(billOfLading ? row.products : row.description).slice(0, 2000),
    hsCode: text(row.hs_code),
    buyer: text(billOfLading ? row.consignee_name : row.buyer?.name),
    exporter: text(billOfLading ? row.shipper_name : row.seller?.name),
    market: text(billOfLading ? row.country_imp : row.import_market),
  };
}

async function searchShipments(connection, query, fetchImpl) {
  const direct = connection.provider === 'billofladingdata';
  const { apiKey, endpoint } = connection;
  const { type, import_countries: source_markets, ...filters } = query;
  let response;
  let data;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(direct ? { 'api-key': apiKey } : { Authorization: 'Bearer ' + apiKey }),
      },
      body: JSON.stringify(
        direct
          ? { type, ...filters, import_countries: source_markets }
          : { ...filters, source_markets },
      ),
      signal: AbortSignal.timeout(30000),
    });
    if (response.ok) data = await response.json();
  } catch {
    throw fail(502, '海关服务请求中断或响应无法读取。请核对服务状态与用量后重试。');
  }
  const upstreamStatus = response.ok ? Number(data?.code ?? 200) : response.status;
  if ([401, 403].includes(upstreamStatus))
    throw fail(502, '海关服务拒绝认证。请核对 API 密钥和提单查询权限。');
  if (upstreamStatus === 429) throw fail(502, '海关服务达到请求限制，请稍后重试。');
  if (!response.ok || upstreamStatus !== 200)
    throw fail(502, '海关服务查询失败。请检查服务商的接口权限、余额及用量。');
  const result = direct ? data?.data : data;
  if (!Array.isArray(result?.records) || result.records.length > query.page_size)
    throw fail(502, '海关服务返回的提单列表格式或条数不正确。');

  const { start_date: start, end_date: end } = query.date_range;
  const records = result.records
    .map((row) => shipment(row, direct))
    .filter((row) => {
      const country = countryFor(row.market)?.code;
      return (
        (!country || query.import_countries.includes(country)) &&
        (!row.date || (row.date >= start && row.date <= end))
      );
    });
  const total = Number.isSafeInteger(result.total) && result.total >= 0 ? result.total : null;
  return {
    records,
    hasMore:
      query.page_no < 50 &&
      (typeof result.has_more === 'boolean'
        ? result.has_more
        : total === null
          ? result.records.length === query.page_size
          : query.page_no * query.page_size < total),
  };
}

export function createCustomsGateway({ connections, env, fetchImpl }) {
  const providers = [
    { id: 'billofladingdata', label: 'BillOfLadingData', endpoint: billOfLadingUrl },
    {
      id: 'http',
      label: '兼容 HTTP 网关',
      endpoint: gatewayUrl(env.CUSTOMS_GATEWAY_URL, env.CUSTOMS_GATEWAY_LOCAL === 'true'),
    },
  ];
  let running = false;
  const endpointFor = (id) => providers.find((provider) => provider.id === id)?.endpoint;
  const current = () => connections.customsConnection;
  const available = (value) => value?.endpoint && endpointFor(value.provider) === value.endpoint;
  const view = () => {
    const saved = current();
    return {
      providers: providers.map(({ id, label, endpoint }) => ({
        id,
        label,
        available: !!endpoint,
      })),
      connection: available(saved)
        ? { provider: saved.provider, status: saved.status, revision: saved.revision }
        : null,
    };
  };
  function verifyRevision(revision) {
    const saved = current();
    if ((saved?.revision && available(saved) ? saved.revision : null) !== revision)
      throw fail(409, '海关连接配置已变更，请刷新页面后重试。');
    return saved;
  }
  async function run(action) {
    if (running) throw fail(409, '已有海关请求在运行，请等待返回结果。');
    running = true;
    try {
      return await action();
    } finally {
      running = false;
    }
  }
  return {
    view,
    save(input) {
      const previous = verifyRevision(input?.revision);
      const provider = input?.provider;
      const endpoint = endpointFor(provider);
      if (!endpoint) throw fail(400, '所选海关服务商尚未配置接口地址');
      const apiKey = input?.apiKey;
      if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,2000}$/.test(apiKey.trim()))
        throw fail(400, '请输入有效的 API 密钥');
      if (
        previous?.provider === provider &&
        previous.endpoint === endpoint &&
        previous.apiKey === apiKey.trim()
      )
        return view();
      connections.saveCustomsConnection({
        provider,
        endpoint,
        apiKey: apiKey.trim(),
        revision: randomUUID(),
        status: 'saved',
      });
      return view();
    },
    test(input) {
      const saved = verifyRevision(input?.revision);
      if (!available(saved)) throw fail(412, '请先保存海关 API 密钥');
      return run(async () => {
        const end = new Date();
        const start = new Date(end.getTime() - 30 * 86400000);
        const query = normalizeQuery({
          country: 'US',
          mode: 'product',
          term: 'curtain',
          start: start.toISOString().slice(0, 10),
          end: end.toISOString().slice(0, 10),
          page: 1,
        });
        try {
          await searchShipments(saved, { ...query, page_size: 1 }, fetchImpl);
        } catch (error) {
          if (current() === saved)
            connections.saveCustomsConnection({ ...saved, status: 'failed' });
          throw error;
        }
        verifyRevision(saved.revision);
        connections.saveCustomsConnection({ ...saved, status: 'connected' });
        return view();
      });
    },
    query(input) {
      const saved = verifyRevision(input?.revision);
      if (!available(saved) || saved.status !== 'connected')
        throw fail(412, '请先在 API 连接页保存密钥并通过海关连接测试');
      const query = normalizeQuery(input);
      return run(async () => {
        const result = await searchShipments(saved, query, fetchImpl);
        verifyRevision(saved.revision);
        return result;
      });
    },
  };
}

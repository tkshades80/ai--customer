export const nativeRequirements = ['TAVILY_API_KEY', 'DEEPSEEK_API_KEY'];

const configured = (value) => typeof value === 'string' && Boolean(value.trim());
const configError = (message) => Object.assign(new Error(message), { status: 503 });
export const maxWebSearchConnections = 12;
export const webSearchProviders = ['tavily', 'deepseek', 'http'];
const webSearchDefaults = {
  tavily: 'https://api.tavily.com',
  deepseek: 'https://api.deepseek.com',
};

export function providerBaseUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw configError(name + ' 必须是有效的 HTTPS 地址');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw configError(name + ' 必须使用 HTTPS，且不能包含账号、密码、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}

export function webSearchBaseUrl(provider, value = '') {
  if (!webSearchProviders.includes(provider))
    throw configError('WEB_SEARCH_PROVIDER 只能是 tavily、deepseek 或 http');
  if (typeof value !== 'string' || value.length > 2000 || /[\r\n\0]/.test(value))
    throw configError('网页检索 API 基础地址格式不正确');
  const base = value.trim() || webSearchDefaults[provider];
  return base ? providerBaseUrl(base, 'WEB_SEARCH_BASE_URL') : '';
}

export function webSearchConnections(env) {
  if (!configured(env.WEB_SEARCH_CONNECTIONS)) {
    const provider = env.WEB_SEARCH_PROVIDER?.trim() || 'tavily';
    const keyName =
      provider === 'tavily' && !configured(env.WEB_SEARCH_API_KEY)
        ? 'TAVILY_API_KEY'
        : 'WEB_SEARCH_API_KEY';
    return [
      {
        id: 'legacy',
        provider,
        baseUrl: webSearchBaseUrl(provider, env.WEB_SEARCH_BASE_URL),
        apiKey: env[keyName]?.trim() || '',
        requirements: [keyName, ...(provider === 'http' ? ['WEB_SEARCH_BASE_URL'] : [])],
      },
    ];
  }

  let rows;
  try {
    rows = JSON.parse(env.WEB_SEARCH_CONNECTIONS);
  } catch {
    throw configError('网页检索连接列表格式不正确');
  }
  if (!Array.isArray(rows) || rows.length > maxWebSearchConnections)
    throw configError('最多配置 ' + maxWebSearchConnections + ' 个网页检索连接');
  const ids = new Set();
  const credentials = new Set();
  return rows.map((row, index) => {
    const { id = 'env-' + index, provider, baseUrl: address, apiKey } = row ?? {};
    if (typeof id !== 'string' || !/^[\w-]{1,60}$/.test(id) || ids.has(id))
      throw configError('网页检索连接编号无效或重复');
    const baseUrl = webSearchBaseUrl(provider, address);
    if (!baseUrl) throw configError('请填写兼容 HTTP 搜索服务的 HTTPS 地址');
    if (!configured(apiKey) || !/^[\x21-\x7e]{1,2000}$/.test(apiKey.trim()))
      throw configError('请为每个网页检索连接填写有效的 API Key');
    const key = apiKey.trim();
    const endpoint = provider === 'deepseek' ? baseUrl.replace(/\/v1$/, '') : baseUrl;
    const identity = JSON.stringify([provider, endpoint, key]);
    if (credentials.has(identity))
      throw configError('网页检索连接重复，请使用不同的 API Key 或地址');
    ids.add(id);
    credentials.add(identity);
    return { id, provider, baseUrl, apiKey: key, requirements: ['WEB_SEARCH_CONNECTIONS'] };
  });
}

// Only this boundary knows provider names, legacy variable aliases and endpoints.
// The acquisition/research flow consumes the same contract for every provider.
export function researchProviderConfig(env = {}) {
  const webConnections = webSearchConnections(env);
  const modelProvider = env.RESEARCH_MODEL_PROVIDER?.trim() || 'deepseek';
  if (!['deepseek', 'openai_compatible'].includes(modelProvider))
    throw configError('RESEARCH_MODEL_PROVIDER 只能是 deepseek 或 openai_compatible');
  const modelKeyName =
    modelProvider === 'deepseek' && !configured(env.RESEARCH_MODEL_API_KEY)
      ? 'DEEPSEEK_API_KEY'
      : 'RESEARCH_MODEL_API_KEY';
  const modelBase =
    env.RESEARCH_MODEL_BASE_URL?.trim() ||
    (modelProvider === 'deepseek' ? 'https://api.deepseek.com' : '');
  const reasoningEffort = env.RESEARCH_MODEL_REASONING_EFFORT?.trim() || 'none';
  if (!['none', 'low', 'high', 'max'].includes(reasoningEffort))
    throw configError('研究推理强度只能是 none、low、high 或 max');
  const defaultOutput =
    modelProvider === 'deepseek'
      ? ['high', 'max'].includes(reasoningEffort)
        ? 48000
        : reasoningEffort === 'low'
          ? 24000
          : 16000
      : 16000;
  const outputSetting = env.RESEARCH_MODEL_MAX_OUTPUT_TOKENS?.trim() || String(defaultOutput);
  const maxOutputTokens = Number(outputSetting);
  if (
    !/^\d+$/.test(outputSetting) ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 4096 ||
    maxOutputTokens > 65536
  )
    throw configError('研究模型输出上限必须是 4096–65536 的整数');
  return {
    web: webConnections[0] ?? {
      provider: '',
      baseUrl: '',
      requirements: ['WEB_SEARCH_CONNECTIONS'],
    },
    webConnections,
    model: {
      provider: modelProvider,
      baseUrl: modelBase ? providerBaseUrl(modelBase, 'RESEARCH_MODEL_BASE_URL') : '',
      apiKey: env[modelKeyName]?.trim() || '',
      reasoningEffort,
      maxOutputTokens,
      timeoutMs: modelProvider === 'deepseek' && reasoningEffort !== 'none' ? 480000 : 180000,
      model:
        env.RESEARCH_MODEL_MODEL?.trim() ||
        (modelProvider === 'deepseek' ? env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash' : ''),
      requirements: [
        modelKeyName,
        ...(modelProvider === 'openai_compatible'
          ? ['RESEARCH_MODEL_BASE_URL', 'RESEARCH_MODEL_MODEL']
          : []),
      ],
    },
  };
}

export function acquisitionConfig(env = {}) {
  const research = researchProviderConfig(env);
  const requirements = [...research.web.requirements, ...research.model.requirements];
  const missing = requirements.filter(
    (name) =>
      !configured(env[name]) ||
      (name === 'WEB_SEARCH_CONNECTIONS' && !research.webConnections.length),
  );
  return {
    provider: 'native',
    webSearchProvider: research.web.provider,
    researchModelProvider: research.model.provider,
    nativeReady: missing.length === 0,
    requirements,
    missing,
  };
}

function transportCategory(error, signal, fallback) {
  const code = error?.cause?.code || error?.code;
  if (
    error?.name === 'TimeoutError' ||
    signal?.reason?.name === 'TimeoutError' ||
    [
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
    ].includes(code)
  )
    return 'timeout';
  if (['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ECONNREFUSED'].includes(code))
    return 'connection_interrupted';
  return fallback;
}

export async function platformJson(fetchImpl, url, options, service, onHeaders) {
  const signal = options.signal || AbortSignal.timeout(30000);
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw Object.assign(new Error(service + '连接中断或超时'), {
      status: 502,
      category: transportCategory(error, signal, 'transport_unknown'),
    });
  }
  const requestId = response.headers?.get('x-request-id') || response.headers?.get('request-id');
  const diagnostics = {
    upstreamStatus: response.status,
    ...(/^[\w.:/-]{1,160}$/.test(requestId || '') ? { upstreamRequestId: requestId } : {}),
  };
  onHeaders?.(diagnostics);
  if (!response.ok) {
    const body = service === '飞书' ? await response.json().catch(() => null) : null;
    const remoteCode = Number.isSafeInteger(body?.code) ? body.code : undefined;
    const retry = response.status === 429 ? response.headers.get('Retry-After') : null;
    const retryAfterMs =
      retry === null
        ? undefined
        : /^\d+$/.test(retry)
          ? Number(retry) * 1000
          : Date.parse(retry) - Date.now();
    const detail = remoteCode === undefined ? '' : '，代码 ' + remoteCode;
    throw Object.assign(new Error(service + '请求失败（HTTP ' + response.status + detail + '）'), {
      ...(remoteCode === undefined ? {} : { remoteCode }),
      status: 502,
      ...diagnostics,
      ...(Number.isFinite(retryAfterMs) ? { retryAfterMs: Math.max(0, retryAfterMs) } : {}),
    });
  }
  try {
    return await response.json();
  } catch (error) {
    throw Object.assign(new Error(service + '返回格式异常'), {
      status: 502,
      ...diagnostics,
      category: transportCategory(error, signal, 'response_unreadable'),
    });
  }
}

import { setTimeout as delay } from 'node:timers/promises';
import { platformJson, researchProviderConfig } from './acquisition-config.mjs';
import { websiteUrl } from './branding.mjs';

const fail = (message, status = 502) => Object.assign(new Error(message), { status });

function requireConfigured(config, label) {
  if (!config.apiKey || !config.baseUrl || (label === '研究模型' && !config.model))
    throw fail(label + '连接配置不完整', 503);
}

function normalizeWebResults(data, label) {
  if (!Array.isArray(data?.results)) throw fail(label + '未返回有效结果');
  return {
    results: data.results.flatMap((row) => {
      const url = typeof row?.url === 'string' && websiteUrl(row.url);
      if (!url) return [];
      return [
        {
          url: url.href,
          title: typeof row.title === 'string' ? row.title : '',
          ...(typeof row.content === 'string' ? { content: row.content } : {}),
          ...(typeof row.raw_content === 'string' ? { raw_content: row.raw_content } : {}),
          ...(typeof row.score === 'number' ? { score: row.score } : {}),
        },
      ];
    }),
    ...(data.usage !== undefined ? { usage: data.usage } : {}),
  };
}

export function webQuotaExhausted(provider, status) {
  return status === 402 || (provider === 'tavily' && [432, 433].includes(status));
}

function requestLane() {
  let active = 0;
  let cooldownUntil = 0;
  const waiting = [];
  return async (send, tracked) => {
    if (active < 4) active++;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      for (let attempt = 0; ; attempt++) {
        while (cooldownUntil > Date.now()) await delay(cooldownUntil - Date.now());
        try {
          return await send();
        } catch (error) {
          if (error.upstreamStatus !== 429) throw error;
          const cooldown = error.retryAfterMs ?? 1000 * 2 ** attempt;
          cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.min(cooldown, 60000));
          if (tracked || attempt >= 2 || cooldown > 60000) throw error;
        }
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function addModelTokens(usage, response) {
  const tokens = response.usage || response.body?.usage || {};
  const input = tokens.input_tokens ?? tokens.prompt_tokens;
  const output = tokens.output_tokens ?? tokens.completion_tokens;
  const valid = (value) => Number.isSafeInteger(value) && value >= 0;
  if (valid(input))
    usage.model_calls_with_input_tokens = (usage.model_calls_with_input_tokens || 0) + 1;
  if (valid(output))
    usage.model_calls_with_output_tokens = (usage.model_calls_with_output_tokens || 0) + 1;
  for (const [field, value] of [
    ['input_tokens', input],
    [
      'input_cached_tokens',
      tokens.input_tokens_details?.cached_tokens ??
        tokens.prompt_tokens_details?.cached_tokens ??
        tokens.prompt_cache_hit_tokens,
    ],
    ['output_tokens', output],
    [
      'total_tokens',
      tokens.total_tokens ?? (valid(input) && valid(output) ? input + output : undefined),
    ],
  ]) {
    if (valid(value)) usage[field] = (usage[field] || 0) + value;
  }
}

// HTTP search gateways implement POST /search and /extract using the same
// provider-neutral request fields as the current flow (query/urls, limits etc.).
// Their JSON response is { results: [{url,title,content?,raw_content?}], usage? }.
// No response/error text is ever copied into transport failures or logs.
export function createResearchProviders({ env = {}, fetchImpl = fetch, onResponseHeaders } = {}) {
  const config = researchProviderConfig(env);
  const webLane = requestLane();
  const anySearchLane = requestLane();
  const anySearchKey = env.ANYSEARCH_API_KEY?.trim();
  const modelLane =
    config.web.baseUrl &&
    config.model.baseUrl &&
    new URL(config.web.baseUrl).origin === new URL(config.model.baseUrl).origin
      ? webLane
      : requestLane();
  const call = (lane, url, options, timeout, label, requestId) =>
    lane(
      () =>
        platformJson(
          fetchImpl,
          url,
          {
            ...options,
            headers: {
              ...options.headers,
              ...(requestId ? { 'X-Client-Request-Id': requestId } : {}),
            },
            signal: AbortSignal.timeout(timeout),
          },
          label,
          requestId && onResponseHeaders ? (meta) => onResponseHeaders(requestId, meta) : undefined,
        ),
      !!requestId,
    );
  const deepseekCall = (web, lane, path, body, requestId) => {
    requireConfigured(web, '网页检索');
    return call(
      lane,
      web.baseUrl.replace(/\/v1$/, '') + '/v1/tools/' + path,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + web.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      path === 'fetch' ? 60000 : 30000,
      'DeepSeek',
      requestId,
    );
  };
  const webCall = async (web, lane, path, body, requestId) => {
    requireConfigured(web, '网页检索');
    const label = web.provider === 'tavily' ? 'Tavily' : '网页检索';
    const data = await call(
      lane,
      web.baseUrl + '/' + path,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + web.apiKey,
          'Content-Type': 'application/json',
        },
        // Ask the official provider for per-request billing telemetry. Keep
        // generic HTTP gateways' contract unchanged and never raise depth.
        body: JSON.stringify(web.provider === 'tavily' ? { ...body, include_usage: true } : body),
      },
      path === 'extract' ? 60000 : 30000,
      label,
      requestId,
    );
    if (!Array.isArray(data?.results)) throw fail(label + ' 未返回有效结果');
    // Keep existing Tavily result/usage semantics for backward compatibility.
    return web.provider === 'tavily' ? data : normalizeWebResults(data, label);
  };
  const webService = (web, lane) => ({
    provider: web.provider,
    ...(web.id && web.id !== 'legacy' ? { connectionId: web.id } : {}),
    search: async (body, { requestId } = {}) => {
      if (web.provider !== 'deepseek') return webCall(web, lane, 'search', body, requestId);
      let query = body.query.slice(0, 128);
      // shortcut: only exclusions fitting 128 characters reach DeepSeek, upgrade if repeats starve discovery.
      for (const domain of [...(body.exclude_domains || [])].reverse()) {
        const exclusion = ' -site:' + domain;
        if (query.length + exclusion.length <= 128) query += exclusion;
      }
      const data = await deepseekCall(
        web,
        lane,
        'search',
        {
          query,
          count: body.max_results,
          need_content: false,
        },
        requestId,
      );
      return normalizeWebResults(
        {
          results: Array.isArray(data.results)
            ? data.results.map((row) => ({
                url: row?.url,
                title: row?.title,
                content: row?.summary || row?.snippet,
              }))
            : data.results,
        },
        'DeepSeek',
      );
    },
    extract: async (body, { requestId } = {}) => {
      if (web.provider !== 'deepseek') return webCall(web, lane, 'extract', body, requestId);
      if (requestId) {
        const [url] = body.urls;
        const page = await deepseekCall(web, lane, 'fetch', { url }, requestId);
        return { results: [{ url, raw_content: page.content || '' }], usage: page.usage };
      }
      const pages = await Promise.allSettled(
        body.urls.map(async (url) => {
          const page = await deepseekCall(web, lane, 'fetch', { url });
          return { url, raw_content: page.content || '' };
        }),
      );
      return {
        results: pages.filter((page) => page.status === 'fulfilled').map((page) => page.value),
      };
    },
  });
  const webConnections = config.webConnections.map((web, index) =>
    webService(web, index === 0 ? webLane : requestLane()),
  );
  return {
    anySearch: {
      provider: 'anysearch',
      async search(body, { requestId } = {}) {
        const response = await call(
          anySearchLane,
          'https://api.anysearch.com/v1/search',
          {
            method: 'POST',
            headers: {
              ...(anySearchKey ? { Authorization: 'Bearer ' + anySearchKey } : {}),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              query: body.query,
              max_results: Math.min(body.max_results, 10),
            }),
          },
          20000,
          'AnySearch',
          requestId,
        );
        const results = response?.data?.results;
        if (response?.code !== 0 || !Array.isArray(results)) throw fail('AnySearch 未返回有效结果');
        return normalizeWebResults(
          {
            results: results.map((row) => ({
              ...row,
              content: row?.snippet || row?.content,
            })),
          },
          'AnySearch',
        );
      },
    },
    web: webConnections[0] || webService(config.web, webLane),
    webConnections,
    model: {
      provider: config.model.provider,
      // Non-secret semantics only. Keep parameters aligned with research() and
      // bump the version if request behavior changes outside these fields.
      cacheIdentity: {
        version: 'company-research-request-v1',
        protocol: config.model.provider === 'deepseek' ? 'responses' : 'chat_completions',
        provider: config.model.provider,
        baseUrl: config.model.baseUrl,
        model: config.model.model,
        requestParameters:
          config.model.provider === 'deepseek'
            ? {
                max_output_tokens: config.model.maxOutputTokens,
                reasoning: { effort: config.model.reasoningEffort },
                temperature: 0,
                store: false,
                text: { format: { type: 'json_schema', name: 'company_research', strict: true } },
              }
            : {
                max_tokens: config.model.maxOutputTokens,
                temperature: 0,
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'company_research', strict: true },
                },
              },
      },
      async research({ messages, schema, schemaName = 'company_research' }, { requestId } = {}) {
        requireConfigured(config.model, '研究模型');
        const deepseek = config.model.provider === 'deepseek';
        const body = deepseek
          ? {
              model: config.model.model,
              input: messages,
              max_output_tokens: config.model.maxOutputTokens,
              reasoning: { effort: config.model.reasoningEffort },
              temperature: 0,
              store: false,
              text: {
                format: { type: 'json_schema', name: schemaName, strict: true, schema },
              },
            }
          : {
              model: config.model.model,
              messages,
              max_tokens: config.model.maxOutputTokens,
              temperature: 0,
              response_format: {
                type: 'json_schema',
                json_schema: { name: schemaName, strict: true, schema },
              },
            };
        return call(
          modelLane,
          config.model.baseUrl + (deepseek ? '/responses' : '/chat/completions'),
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + config.model.apiKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          },
          config.model.timeoutMs,
          deepseek ? 'DeepSeek' : '研究模型',
          requestId,
        );
      },
    },
  };
}

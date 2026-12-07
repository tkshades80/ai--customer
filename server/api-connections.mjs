import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  activeContactProvider,
  contactProviders,
  contactProviderSetting,
  defaultContactProvider,
} from './contact-providers.mjs';
import {
  contactConnectionStatus,
  contactConnectionView,
  contactRegistryKey,
  updateContactConnections,
} from './contact-connections.mjs';
import { documentModelConfig } from './product-documents.mjs';
import {
  acquisitionConfig,
  maxWebSearchConnections,
  researchProviderConfig,
  webSearchBaseUrl,
  webSearchConnections,
  webSearchProviders,
} from './acquisition-config.mjs';

export const contactConnectionFields = new Set([
  contactProviderSetting,
  ...Object.values(contactProviders).flatMap(({ fields }) => fields.map(([key]) => key)),
]);

const fields = [
  [contactProviderSetting, '服务商', false],
  ...Object.values(contactProviders).flatMap(({ fields }) => fields),
  ['WEB_SEARCH_PROVIDER', '网页检索提供方', false, webSearchProviders],
  ['WEB_SEARCH_BASE_URL', '网页检索 API 基础地址', false],
  ['WEB_SEARCH_API_KEY', '网页检索 API Key', true],
  ['TAVILY_API_KEY', 'Tavily API Key', true],
  ['RESEARCH_MODEL_PROVIDER', '研究模型提供方', false, ['deepseek', 'openai_compatible']],
  ['RESEARCH_MODEL_BASE_URL', '研究模型 API 基础地址', false],
  ['RESEARCH_MODEL_API_KEY', '研究模型 API Key', true],
  ['RESEARCH_MODEL_MODEL', '研究使用的模型', false],
  ['RESEARCH_MODEL_MAX_OUTPUT_TOKENS', '单次模型输出上限', false],
  [
    'RESEARCH_MODEL_REASONING_EFFORT',
    '研究推理强度（DeepSeek）',
    false,
    ['none', 'low', 'high', 'max'],
  ],
  ['DEEPSEEK_API_KEY', 'DeepSeek API Key', true],
  ['DEEPSEEK_MODEL', 'DeepSeek 模型', false],
  ['MATERIAL_DEEPSEEK_API_KEY', '文档解析 API Key', true],
  ['DOCUMENT_MODEL_BASE_URL', '资料识别 API 基础地址（含 /v1）', false],
  ['DOCUMENT_MODEL_API_KEY', '资料识别 API Key', true],
  ['DOCUMENT_MODEL_MODEL', '支持图片和 PDF 的模型名称', false],
  ['FEISHU_APP_ID', '飞书 App ID', false],
  ['FEISHU_APP_SECRET', '飞书 App Secret', true],
  ['FEISHU_APP_TOKEN', '多维表格 App Token', true],
  ['FEISHU_TABLE_ID', '多维表格 Table ID', false],
];
const fail = (message) => Object.assign(new Error(message), { status: 400 });

// Return an identifying preview, never the complete secret or its true length.
export function maskConnectionSecret(value) {
  const chars = [...String(value || '').trim()];
  if (!chars.length) return '';
  if (chars.length <= 8) return '********';
  const visible = chars.length >= 16 ? 4 : 2;
  return chars.slice(0, visible).join('') + '********' + chars.slice(-visible).join('');
}

function saveWebSearchConnections(rows, env) {
  if (!Array.isArray(rows) || rows.length > maxWebSearchConnections)
    throw fail('最多配置 ' + maxWebSearchConnections + ' 个网页检索连接');
  const existing = new Map(webSearchConnections(env).map((row) => [row.id, row]));
  const next = rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw fail('网页检索连接格式不正确');
    const { id, provider, baseUrl: address, apiKey: replacement } = row;
    const previous = existing.get(id);
    if (id !== undefined && !previous) throw fail('网页检索连接已变更，请重新读取配置');
    const baseUrl = webSearchBaseUrl(provider, address);
    if (
      replacement !== undefined &&
      (typeof replacement !== 'string' ||
        /^(?:.{2}|.{4})?\*{8}(?:.{2}|.{4})?$/.test(replacement.trim()))
    )
      throw fail('请填写完整的网页检索 API Key');
    const sameEndpoint = previous?.provider === provider && previous.baseUrl === baseUrl;
    const apiKey = replacement?.trim() || (sameEndpoint ? previous.apiKey : '');
    const idUnchanged = sameEndpoint && previous.apiKey === apiKey;
    return { id: idUnchanged ? previous.id : randomUUID(), provider, baseUrl, apiKey };
  });
  return JSON.stringify(next);
}

export function connectionEnvironment(env = process.env) {
  return new ApiConnections({
    env,
    path: env.CONNECTIONS_PATH || '.data/api-connections.json',
  }).environment();
}

export class ApiConnections {
  constructor({ env, path }) {
    this.base = { ...env };
    this.path = path;
    this.saved = {};
    this.mailTracking = null;
    this.mailTrackingRecipients = null;
    this.customsConnection = null;
    if (path) {
      try {
        const stored = JSON.parse(readFileSync(path, 'utf8'));
        if (stored.mailTracking && typeof stored.mailTracking === 'object')
          this.mailTracking = stored.mailTracking;
        if (Array.isArray(stored.mailTrackingRecipients?.addresses))
          this.mailTrackingRecipients = stored.mailTrackingRecipients;
        if (typeof stored.customsConnection?.apiKey === 'string')
          this.customsConnection = stored.customsConnection;
        for (const [key] of fields)
          if (typeof stored[key] === 'string') this.saved[key] = stored[key];
        if (typeof stored[contactRegistryKey] === 'string')
          this.saved[contactRegistryKey] = stored[contactRegistryKey];
        if (typeof stored.WEB_SEARCH_CONNECTIONS === 'string')
          this.saved.WEB_SEARCH_CONNECTIONS = stored.WEB_SEARCH_CONNECTIONS;
      } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('API 连接配置无法读取，请检查本机配置文件');
      }
    }
  }
  environment() {
    return { ...this.base, ...this.saved };
  }
  view() {
    const env = this.environment();
    const config = acquisitionConfig(env);
    const research = researchProviderConfig(env);
    const effective = {
      WEB_SEARCH_BASE_URL: research.web.baseUrl,
      RESEARCH_MODEL_BASE_URL: research.model.baseUrl,
      RESEARCH_MODEL_MODEL: research.model.model,
      RESEARCH_MODEL_MAX_OUTPUT_TOKENS: String(research.model.maxOutputTokens),
      RESEARCH_MODEL_REASONING_EFFORT: research.model.reasoningEffort,
    };
    const defaults = {
      [contactProviderSetting]: defaultContactProvider,
      WEB_SEARCH_PROVIDER: 'tavily',
      RESEARCH_MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_MODEL: 'deepseek-flash',
    };
    return {
      provider: 'native',
      contactLookup: {
        ...contactConnectionStatus(env),
        providers: Object.entries(contactProviders)
          .filter(([, { fields }]) => fields.length)
          .map(([value, { label, fields }]) => ({
            value,
            label,
            fields: fields.map(([key]) => key),
          })),
      },
      webSearchProvider: config.webSearchProvider,
      researchModelProvider: config.researchModelProvider,
      webSearchConnectionLimit: maxWebSearchConnections,
      webSearchConnections: research.webConnections.map(({ id, provider, baseUrl, apiKey }) => ({
        id,
        provider,
        baseUrl,
        maskedValue: maskConnectionSecret(apiKey),
      })),
      fields: fields.map(([key, label, secret, options]) => ({
        key,
        label,
        secret,
        configured: Boolean(env[key]?.trim()),
        value: secret ? '' : env[key] || defaults[key] || '',
        ...(secret
          ? { maskedValue: maskConnectionSecret(env[key]) }
          : Object.hasOwn(effective, key)
            ? { effectiveValue: effective[key] }
            : {}),
        required: config.requirements.includes(key),
        ...(options ? { options } : {}),
      })),
      ready: config.nativeReady,
      missing: config.missing,
    };
  }
  update(body) {
    if (
      !body ||
      typeof body !== 'object' ||
      !body.values ||
      Array.isArray(body.values) ||
      typeof body.values !== 'object'
    )
      throw fail('请提交有效的 API 连接设置');
    const known = new Set(fields.map(([key]) => key));
    const cleared = body.clear ?? [];
    if (!Array.isArray(cleared) || cleared.some((key) => !known.has(key)))
      throw fail('包含不支持的配置项');
    if (
      this.saved[contactRegistryKey] &&
      [...Object.keys(body.values), ...cleared].some((key) => contactConnectionFields.has(key))
    )
      throw fail('请在联系人查询连接列表中管理服务商');
    const next = { ...this.saved };
    const current = this.environment();
    for (const [key, value] of Object.entries(body.values)) {
      if (
        !known.has(key) ||
        typeof value !== 'string' ||
        value.length > 2000 ||
        /[\r\n\0]/.test(value)
      )
        throw fail('API 配置项格式不正确');
      // A saved preview is display-only. Never replace credentials with stars.
      if (fields.some(([name, , secret]) => name === key && secret) && value.trim()) {
        if (current[key] && value.trim() === maskConnectionSecret(current[key])) continue;
        if (/^(?:.{2}|.{4})?\*{8}(?:.{2}|.{4})?$/.test(value.trim()))
          throw fail('脱敏摘要不能作为密钥保存，请输入完整的新密钥');
      }
      // Empty inputs preserve the server value; clearing is a separate explicit action.
      if (value.trim()) next[key] = value.trim();
    }
    for (const key of cleared) next[key] = '';
    if (next.DEEPSEEK_MODEL && !/^[\w.-]{1,100}$/.test(next.DEEPSEEK_MODEL))
      throw fail('模型名称只能包含字母、数字、下划线、点或短横线');
    if (body.webSearchConnections !== undefined) {
      try {
        next.WEB_SEARCH_CONNECTIONS = saveWebSearchConnections(body.webSearchConnections, current);
      } catch (error) {
        throw fail(error.message);
      }
    }
    const merged = { ...this.base, ...next };
    if (
      Object.hasOwn(body.values, contactProviderSetting) &&
      !contactProviders[activeContactProvider(merged)]?.fields?.length
    )
      throw fail('此联系人查询服务商暂不可用');
    if (
      merged.RESEARCH_MODEL_MODEL &&
      !/^[^\s\u0000-\u001f\u007f]{1,200}$/u.test(merged.RESEARCH_MODEL_MODEL)
    )
      throw fail('研究模型名称格式不正确');
    try {
      acquisitionConfig(merged);
      documentModelConfig(merged);
    } catch (error) {
      throw fail(error.message);
    }
    this.persist(next, this.mailTracking);
    this.saved = next;
    return this.view();
  }

  contactConnections(command) {
    if (command !== undefined) {
      const next = {
        ...this.saved,
        [contactRegistryKey]: updateContactConnections(this.environment(), command),
      };
      this.persist(next, this.mailTracking);
      this.saved = next;
    }
    return contactConnectionView(this.environment(), maskConnectionSecret);
  }

  saveMailTracking(settings) {
    this.persist(this.saved, settings);
    this.mailTracking = settings;
  }

  saveMailTrackingRecipients(recipients) {
    this.persist(this.saved, this.mailTracking, recipients);
    this.mailTrackingRecipients = recipients;
  }

  saveCustomsConnection(connection) {
    this.persist(this.saved, this.mailTracking, this.mailTrackingRecipients, connection);
    this.customsConnection = connection;
  }

  persist(
    values,
    mailTracking,
    mailTrackingRecipients = this.mailTrackingRecipients,
    customsConnection = this.customsConnection,
  ) {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = this.path + '.tmp';
    const stored = { ...values };
    if (mailTracking) stored.mailTracking = mailTracking;
    if (mailTrackingRecipients) stored.mailTrackingRecipients = mailTrackingRecipients;
    if (customsConnection) stored.customsConnection = customsConnection;
    writeFileSync(temporary, JSON.stringify(stored, null, 2), { mode: 0o600 });
    renameSync(temporary, this.path);
  }
}

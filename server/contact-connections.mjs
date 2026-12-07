import { createHash, randomUUID } from 'node:crypto';
import {
  activeContactProvider,
  contactProviders,
  requireContactProvider,
  gatewayBaseUrl,
} from './contact-providers.mjs';

export const contactRegistryKey = 'CONTACT_LOOKUP_CONNECTIONS';
const fail = (status, message) => Object.assign(new Error(message), { status });

function defaults(env) {
  const rows = Object.entries(contactProviders).flatMap(([provider, adapter]) => {
    if (provider === 'http' || !adapter.configured(env)) return [];
    const key = adapter.fields?.[0]?.[0];
    const apiKey = key ? env[key].trim() : '';
    const hash = createHash('sha256').update(apiKey).digest('hex').slice(0, 24);
    return [
      {
        id: 'legacy-' + provider + '-' + hash,
        provider,
        name: adapter.label,
        apiKey,
        disabled: false,
      },
    ];
  });
  return {
    rows,
    activeId: rows.find(({ provider }) => provider === activeContactProvider(env))?.id ?? null,
  };
}

function registry(env) {
  return env[contactRegistryKey] ? JSON.parse(env[contactRegistryKey]) : defaults(env);
}

export function contactConnectionView(env, mask) {
  const { rows, activeId } = registry(env);
  return {
    activeId,
    providers: Object.entries(contactProviders).map(([value, { label }]) => ({ value, label })),
    connections: rows.map(({ apiKey, ...row }) => ({ ...row, maskedKey: mask(apiKey) })),
  };
}

export function updateContactConnections(env, command) {
  const state = registry(env);
  if (command?.action === 'add') {
    const { provider, name, apiKey } = command;
    if (typeof provider !== 'string' || !Object.hasOwn(contactProviders, provider))
      throw fail(400, '请选择可用的联系人服务商');
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name.trim().length > 64 ||
      /[\r\n\0]/.test(name)
    )
      throw fail(400, '请填写 1 至 64 字的连接名称');
    if (
      typeof apiKey !== 'string' ||
      !/^[\x21-\x7e]{1,2000}$/.test(apiKey.trim()) ||
      /\*{8}/.test(apiKey)
    )
      throw fail(400, '请填写完整的 API Key');

    const baseUrl = provider === 'http' ? gatewayBaseUrl(command.baseUrl) : undefined;
    state.rows.push({
      id: randomUUID(),
      provider,
      name: name.trim(),
      apiKey: apiKey.trim(),
      baseUrl,
      disabled: false,
    });
  } else {
    const row = state.rows.find(({ id }) => id === command?.id);
    if (!row) throw fail(404, '此联系人查询连接已变更，请重新读取设置');
    if (command.action === 'activate') {
      row.disabled = false;
      state.activeId = row.id;
    } else if (command.action === 'disable') {
      row.disabled = true;
      if (state.activeId === row.id) state.activeId = null;
    } else {
      throw fail(400, '不支持此联系人连接操作');
    }
  }
  return JSON.stringify(state);
}

export function activeContactConnectionId(env) {
  return registry(env).activeId;
}

export function contactConnectionStatus(env) {
  const { activeId, rows } = registry(env);
  const active = rows.find(({ id, disabled }) => id === activeId && !disabled);
  return {
    provider: active?.provider || (env[contactRegistryKey] ? '' : activeContactProvider(env)),
    configured: Boolean(active),
  };
}

export function resolveContactConnection(env, connectionId, legacyProvider) {
  // Jobs created before connection IDs were stored still refer to their original provider.
  if (connectionId === undefined && legacyProvider) {
    const adapter = requireContactProvider(env, legacyProvider);
    return { provider: legacyProvider, name: adapter.label, env, adapter };
  }
  const state = registry(env);
  const id = connectionId === undefined ? state.activeId : connectionId;
  const saved = state.rows.find((item) => item.id === id);
  if (!saved)
    throw fail(
      409,
      id ? '原联系人查询连接不可用，请核对连接配置' : '请先在 API 连接中启用一个联系人查询连接',
    );
  const adapter = contactProviders[saved.provider];
  const settings =
    saved.provider === 'http'
      ? { CONTACT_GATEWAY_URL: saved.baseUrl, CONTACT_GATEWAY_KEY: saved.apiKey }
      : { ...env, ...(adapter.fields?.[0] ? { [adapter.fields[0][0]]: saved.apiKey } : {}) };
  return { id, name: saved.name, provider: saved.provider, adapter, env: settings };
}

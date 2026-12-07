import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { protectCredential, unprotectCredential } from './outreach-mailboxes.mjs';
import { sameSecret } from './whatsapp-api.mjs';
import { workspaceUser } from './whatsapp-store.mjs';

export const mailTrackingSettingsPath = '/api/v1/connections/mail-tracking';
export const mailTrackingError = (status, message) => Object.assign(new Error(message), { status });
const retirementMs = 30 * 86400000;
const names = (value) =>
  String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
const validKey = (value) => typeof value === 'string' && Buffer.byteLength(value.trim()) >= 32;

function publicHost(value) {
  const host = value.replace(/^\[|\]$/gu, '');
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number);
    return (
      a !== 0 &&
      a !== 10 &&
      a !== 127 &&
      a < 224 &&
      !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168) &&
      !(a === 198 && [18, 19].includes(b))
    );
  }
  if (isIP(host) === 6) return /^[23][0-9a-f]{0,3}:/iu.test(host);
  return (
    host.includes('.') && !/(?:^|\.)(?:localhost|local|internal)$/iu.test(host.replace(/\.$/u, ''))
  );
}

export function publicHttps(value, originOnly = true) {
  if (typeof value !== 'string' || value.length > 1500 || /[\u0000-\u0020\u007f\\]/u.test(value))
    return '';
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !publicHost(url.hostname)
  )
    return '';
  return originOnly ? (url.href === url.origin + '/' ? url.origin : '') : url.href;
}

export function mailTrackingAdmin(env, request) {
  const admins = names(env.MAIL_TRACKING_ADMIN_USERS ?? env.TRADE_DOCUMENT_ADMIN_USERS).filter(
    workspaceUser,
  );
  if (!env.SOCIAL_GATEWAY_TOKEN || !admins.length)
    throw mailTrackingError(503, '邮件回流尚未配置工作区管理员，请联系管理员');
  const actor = request.headers['x-shadeflow-user'];
  if (
    !workspaceUser(actor) ||
    !sameSecret(request.headers['x-shadeflow-gateway'], env.SOCIAL_GATEWAY_TOKEN)
  )
    throw mailTrackingError(401, '请通过工作区网关登录');
  if (!admins.includes(actor))
    throw mailTrackingError(403, '只有工作区管理员可以配置和发送回流验证邮件');
  return actor;
}

export class MailTrackingSettings {
  constructor(connections) {
    this.connections = connections;
    this.stored = connections.mailTracking;
    this.key = '';
    this.retiredKeys = [];
    this.failed = false;
    this.loading = !!this.stored?.active || !!this.stored?.retiredKeys?.length;
    this.ready = this.load()
      .catch(() => {
        this.failed = true;
      })
      .finally(() => {
        this.loading = false;
      });
  }

  async load() {
    const stored = this.stored;
    if (!stored) return;
    const unwrap = ({ credential, credentialProtection }) =>
      unprotectCredential(credential, credentialProtection, this.connections.path);
    const now = Date.now();
    const current = stored.active ? await unwrap(stored.active) : '';
    const previous = (stored.retiredKeys || []).filter(({ until }) => Date.parse(until) > now);
    const retiredKeys = await Promise.all(
      previous.map(async (item) => ({ until: item.until, key: await unwrap(item.protected) })),
    );
    if ((stored.active && !validKey(current)) || retiredKeys.some(({ key }) => !validKey(key)))
      throw mailTrackingError(503, '邮件追踪密钥无法解密');
    this.key = current;
    this.retiredKeys = retiredKeys;
  }

  environment(fallback) {
    return { ...fallback, ...this.connections.environment() };
  }

  origins(env) {
    return [
      ...new Set(
        [
          env.EMAIL_TRACKING_BASE_URL || '',
          env.PUBLIC_ORIGIN || '',
          ...names(env.EMAIL_TRACKING_PUBLIC_ORIGINS),
        ]
          .map((origin) => publicHttps(origin.trim()))
          .filter(Boolean),
      ),
    ];
  }

  current(fallback, now = Date.now()) {
    const env = this.environment(fallback);
    const { stored } = this;
    const origin = stored
      ? stored.origin
      : publicHttps(String(env.EMAIL_TRACKING_BASE_URL || '').trim());
    const requested = stored ? stored.enabled : env.EMAIL_TRACKING_ENABLED === '1';
    const fallbackKey = validKey(env.EMAIL_TRACKING_SECRET) ? env.EMAIL_TRACKING_SECRET.trim() : '';
    const key = stored?.active ? this.key : fallbackKey;
    const allowedOrigins = this.origins(env);
    const activeOrigins = (stored?.retiredOrigins || []).filter(
      ({ until }) => Date.parse(until) > now,
    );
    const retiring = activeOrigins.map(({ origin, until }) => ({
      origin,
      until,
      routed: allowedOrigins.includes(origin),
    }));
    const routeMissing = !!origin && !!stored && !allowedOrigins.includes(origin);
    const retentionMissing = retiring.some(({ routed }) => !routed);
    return {
      origin,
      requested,
      key,
      enabled: requested && !!origin && !!key && !this.failed && !routeMissing && !retentionMissing,
      verificationKeys: [
        key,
        ...this.retiredKeys.filter(({ until }) => Date.parse(until) > now).map(({ key }) => key),
      ].filter(Boolean),
      allowedOrigins,
      retiring,
      routeMissing,
      retentionMissing,
      source: stored ? 'workspace' : 'environment',
      keySource: stored?.active ? 'workspace' : fallbackKey ? 'environment' : 'none',
      version: stored?.version ?? 0,
      failed: this.failed,
    };
  }

  view(fallback, now) {
    const {
      requested,
      enabled,
      origin,
      key,
      source,
      keySource,
      allowedOrigins,
      retiring,
      routeMissing,
      retentionMissing,
      version,
      failed,
    } = this.current(fallback, now);
    const keyRetirements = this.retiredKeys
      .filter(({ until }) => Date.parse(until) > now)
      .map(({ until }) => until);
    return {
      requested,
      enabled,
      origin,
      hasSecret: !!key,
      source,
      keySource,
      allowedOrigins,
      retiring,
      routeMissing,
      retentionMissing,
      version,
      failed,
      keyRetirements,
      retentionDays: retirementMs / 86400000,
    };
  }

  async update(body, fallback, now = Date.now()) {
    await this.ready;
    if (!this.connections.path) throw mailTrackingError(503, '服务器尚未设置 API 连接配置文件');
    const current = this.current(fallback, now);
    if (
      !body ||
      typeof body.enabled !== 'boolean' ||
      typeof body.origin !== 'string' ||
      !Number.isSafeInteger(body.version) ||
      (body.generateKey !== undefined && typeof body.generateKey !== 'boolean')
    )
      throw mailTrackingError(400, '邮件回流配置格式不正确');
    if (body.version !== current.version)
      throw mailTrackingError(409, '邮件回流配置已更新，请刷新后重试');
    if (this.failed) throw mailTrackingError(503, '签名密钥无法解密，请检查服务器凭证保护配置');
    const nextOrigin = publicHttps(body.origin.trim());
    if (body.origin.trim() && (!nextOrigin || !current.allowedOrigins.includes(nextOrigin)))
      throw mailTrackingError(400, '请选择由服务器登记的公网 HTTPS 回流地址');
    const changingOrigin = !!current.origin && current.origin !== nextOrigin && !!current.key;
    if (
      changingOrigin &&
      (!current.allowedOrigins.includes(current.origin) || current.retentionMissing)
    )
      throw mailTrackingError(409, '请先恢复旧回流地址的网关路由，再更换地址');
    if (changingOrigin && body.retainPreviousOrigin !== true)
      throw mailTrackingError(409, '请先确认旧地址在保留期限内继续接收回流');
    const until = new Date(now + retirementMs).toISOString();
    const retiredOrigins = current.retiring
      .filter(({ origin }) => origin !== nextOrigin)
      .map(({ origin, until }) => ({ origin, until }));
    if (changingOrigin && !retiredOrigins.some(({ origin }) => origin === current.origin))
      retiredOrigins.push({ origin: current.origin, until });
    const old = this.stored;
    let active = old?.active;
    let activeKey = this.key;
    let retired = (old?.retiredKeys || []).filter(({ until }) => Date.parse(until) > now);
    let retiredPlain = this.retiredKeys.filter(({ until }) => Date.parse(until) > now);
    if (body.generateKey) {
      activeKey = randomBytes(32).toString('hex');
      active = await protectCredential(activeKey, this.connections.path);
      if (current.key) {
        const protectedKey =
          old?.active || (await protectCredential(current.key, this.connections.path));
        retired = [...retired, { until, protected: protectedKey }];
        retiredPlain = [...retiredPlain, { until, key: current.key }];
      }
    }
    if (this.stored !== old) throw mailTrackingError(409, '邮件回流配置已更新，请刷新后重试');
    const saved = {
      version: current.version + 1,
      enabled: body.enabled,
      origin: nextOrigin,
      active,
      retiredKeys: retired,
      retiredOrigins,
    };
    this.connections.saveMailTracking(saved);
    this.stored = saved;
    this.key = activeKey;
    this.retiredKeys = retiredPlain;
    return this.view(fallback, now);
  }
}

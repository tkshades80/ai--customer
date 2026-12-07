import { sendStoredFile } from './file-response.mjs';
import { mediaRecord, documentPreview } from './whatsapp-media.mjs';
import { metaAvailable, whatsappConfigured } from './whatsapp-inbox.mjs';
import { validSignature, sameSecret, whatsappError } from './whatsapp-api.mjs';
import { threadStatuses, workspaceUser, text } from './whatsapp-store.mjs';

export const socialRoot = '/api/v1/social/connections/';
const webhook = 'whatsapp/webhook';
const integer = (value, min = 1) => {
  const n = Number(value);
  if (value === null || value === '' || !Number.isSafeInteger(n) || n < min || n > 2147483647)
    throw whatsappError(400, '请求编号或页码无效');
  return n;
};
const adminOnly = (user) => {
  if (!user.admin) throw whatsappError(403, '当前账号没有 WhatsApp 管理权限');
};

async function metaWebhook({ env, request, response, query, json, getInbox }) {
  if (!whatsappConfigured(env) || !metaAvailable(env))
    throw whatsappError(503, 'WhatsApp 回调尚未配置');
  if (request.method === 'GET') {
    const challenge = query.get('hub.challenge');
    if (
      !/^\d{1,100}$/.test(challenge || '') ||
      query.get('hub.mode') !== 'subscribe' ||
      !sameSecret(query.get('hub.verify_token'), env.SOCIAL_WHATSAPP_WEBHOOK_TOKEN)
    )
      throw whatsappError(403, 'Meta 验证失败');
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return response.end(challenge);
  }
  if (request.method !== 'POST') throw whatsappError(405, '不支持此回调操作');
  const parts = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw whatsappError(413, 'Webhook 内容过大');
    parts.push(chunk);
  }
  const raw = Buffer.concat(parts);
  if (!validSignature(raw, request.headers['x-hub-signature-256'], env.SOCIAL_WHATSAPP_APP_SECRET))
    throw whatsappError(403, 'Meta 签名无效');
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw whatsappError(400, 'Webhook 格式无效');
  }
  getInbox().receive(payload);
  return json(response, 200, { ok: true });
}

export async function handleWhatsApp({ env, request, response, url, getInbox, readJson, json }) {
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  const path = url.pathname.slice(socialRoot.length),
    query = url.searchParams;
  const method = request.method;
  if (path === webhook) return metaWebhook({ env, request, response, query, json, getInbox });
  // Other social channels still use their own connection workflows.
  if (!/^(workspace$|whatsapp\/|sessions\/|inboxes\/|projects(?:\/|$)|threads\/)/.test(path))
    throw whatsappError(404, '接口不存在');
  if (!whatsappConfigured(env)) throw whatsappError(503, 'WhatsApp 收件箱尚未配置，请联系管理员');
  const name = request.headers['x-shadeflow-user'];
  if (
    !workspaceUser(name) ||
    !sameSecret(request.headers['x-shadeflow-gateway'], env.SOCIAL_GATEWAY_TOKEN)
  )
    throw whatsappError(401, '请用个人工作区账号登录');
  const user = {
    name,
    admin: String(env.WHATSAPP_ADMIN_USERS)
      .split(',')
      .some((v) => v.trim() === name),
  };
  const inbox = getInbox(),
    store = inbox.store;
  const reply = (v) => json(response, 200, v);
  const body = () => readJson(request, 1024 * 1024);
  if (path === 'workspace' && method === 'GET') {
    const project = query.get('project') || '';
    const scope = query.get('scope') || 'all',
      state = query.get('status') || 'all';
    if (!/^[-\w]{1,100}$/.test(scope) || (state !== 'all' && !threadStatuses.includes(state)))
      throw whatsappError(400, '会话筛选条件无效');
    const page = store.workspace(user, {
      scope,
      project: !project || project === 'unbound' ? project : integer(project),
      status: state,
      q: text(query.get('q') || '', 200),
      offset: integer(query.get('offset') || '0', 0),
      settings: query.get('settings') === '1',
    });
    if (page.canManage)
      for (const number of page.inboxes)
        if (number.transport === 'baileys' && number.status !== 'disconnected') {
          const info = inbox.links.status(number.id);
          number.status = info.status === 'connected' ? 'connected' : 'authorization_required';
          number.issue = info.status === 'connected' ? '' : inbox.links.numberIssue(number.id);
        }
    return reply(page);
  }
  if (path === 'whatsapp/availability' && method === 'GET') {
    adminOnly(user);
    const meta = metaAvailable(env),
      baileys = inbox.links.available;
    return reply({ available: meta || baileys, meta, baileys });
  }
  if (path === 'whatsapp/verify' && method === 'POST') {
    adminOnly(user);
    return reply(await inbox.verify(await body(), user));
  }
  if (path === 'whatsapp/baileys' && method === 'POST') {
    adminOnly(user);
    return reply(await inbox.addLinkedNumber(await body()));
  }
  const linked = /^whatsapp\/baileys\/(baileys-[a-f0-9-]{36})(\/cancel)?$/.exec(path);
  if (linked) {
    adminOnly(user);
    if (store.number(linked[1])?.transport !== 'baileys')
      throw whatsappError(404, '没有找到此扫码号码');
    if (linked[2] && method === 'POST') return reply(await inbox.cancelLinkedNumber(linked[1]));
    if (linked[2]) throw whatsappError(404, '接口不存在');
    if (method === 'GET') return reply(inbox.links.status(linked[1], true));
    if (method === 'POST') return reply(await inbox.connectLinkedNumber(linked[1]));
  }
  const session = /^sessions\/([a-f0-9-]{36})\/(assets|bind)$/.exec(path);
  if (session) {
    adminOnly(user);
    if (method === 'GET' && session[2] === 'assets') return reply(inbox.assets(session[1], user));
    if (method === 'POST' && session[2] === 'bind')
      return reply({ inbox: await inbox.bind(session[1], await body(), user) });
  }
  const number = /^inboxes\/([\w-]{1,80})(\/disconnect)?$/.exec(path);
  if (number && method === 'POST') {
    adminOnly(user);
    const input = await body();
    if (number[2]) return reply(await inbox.disconnectNumber(number[1], input?.version));
    if (input?.mode === 'auto' && number[1] === store.pilotNumber && !inbox.getDraftModel())
      throw whatsappError(409, '启用自动回复前请在 API 连接配置回复模型');
    return reply({ inbox: store.saveNumber(number[1], input, inbox.now()) });
  }
  const faq = /^inboxes\/([\w-]{1,80})\/(preview|agent-eligibility)$/.exec(path);
  if (faq?.[2] === 'preview' && method === 'POST')
    return reply(await inbox.preview(faq[1], user, await body()));
  if (faq?.[2] === 'agent-eligibility' && method === 'GET') {
    adminOnly(user);
    return reply(await inbox.agentEligibility(faq[1]));
  }
  if (path === 'projects' && method === 'POST') {
    adminOnly(user);
    const input = await body();
    if (input?.id !== undefined && (!Number.isSafeInteger(input.id) || input.id < 1))
      throw whatsappError(400, '项目编号无效');
    const id = store.saveProject(input);
    return reply({ project: store.projects(user, true).find((p) => p.id === id) });
  }
  const deleteProject = /^projects\/(\d+)\/delete$/.exec(path);
  if (deleteProject && method === 'POST') {
    adminOnly(user);
    const input = await body();
    store.deleteProject(integer(deleteProject[1]), integer(input?.version));
    return reply({ ok: true });
  }
  const media = /^threads\/(\d+)\/media\/(\d+)(?:\/(retry|preview))?$/.exec(path);
  if (media) {
    const thread = integer(media[1]),
      message = integer(media[2]);
    const file = mediaRecord(store, user, thread, message);
    if (method === 'POST' && media[3] === 'retry') {
      await body();
      const current = mediaRecord(store, user, thread, message);
      if (store.number(current.phone).disconnected)
        throw whatsappError(422, '请先重新连接收件号码');
      store.db
        .prepare("UPDATE wa_media SET state='pending' WHERE message=? AND state='failed'")
        .run(message);
      return reply({ ok: true });
    }
    if (file.state !== 'ready') throw whatsappError(404, '附件暂不可用');
    const read = (offset, length) =>
      store.db
        .prepare('SELECT substr(content,?,?) bytes FROM wa_media WHERE message=?')
        .get(offset, length, message).bytes;
    if (method === 'POST' && media[3] === 'preview') {
      const preview = await documentPreview(
        file.mime,
        Buffer.from(read(1, file.size)),
        integer(query.get('page') ?? '1'),
      );
      mediaRecord(store, user, thread, message);
      return reply(preview);
    }
    if (method === 'GET' && !media[3]) {
      const inline = /^(?:image\/|audio\/|video\/|application\/pdf$|text\/)/.test(file.mime);
      const contentType = file.mime.startsWith('text/') ? 'text/plain; charset=utf-8' : file.mime;
      return sendStoredFile(
        request,
        response,
        { ...file, contentType },
        !inline || query.get('download') === '1',
        read,
      );
    }
    throw whatsappError(405, '不支持此附件操作');
  }
  const thread =
    /^threads\/(\d+)(?:\/(reply|note|status|draft|reconcile|history|contact-name|resume))?$/.exec(
      path,
    );
  if (thread) {
    const id = integer(thread[1]),
      action = thread[2];
    if (method === 'GET' && !action) {
      const row = store.authorizedThread(id, user),
        account = store.number(row.phone);
      if (account.transport === 'baileys' && !account.disconnected)
        inbox.links.refreshAvatar(account.id, row.address);
      return reply(
        store.detail(
          row,
          integer(query.get('page') ?? '1'),
          inbox.now(),
          account.disconnected
            ? account.issue
            : account.transport === 'baileys'
              ? inbox.links.numberIssue(row.phone)
              : !metaAvailable(env)
                ? 'Meta Cloud API 尚未配置'
                : '',
        ),
      );
    }
    if (method === 'POST') {
      const input = await body();
      if (action === 'reply' || action === 'note')
        return reply(await inbox.send(id, user, { ...input, note: action === 'note' }));
      if (action === 'status') return reply(inbox.setStatus(id, user, input?.status));
      if (action === 'resume') return reply(inbox.resumeThread(id, user));
      if (action === 'draft') return reply(inbox.retryDraft(id, user));
      if (action === 'reconcile') return reply(inbox.clearUncertain(id, user, input));
      if (action === 'history')
        return reply(
          await inbox.syncThreadHistory(
            id,
            user,
            input?.attachment === undefined ? undefined : integer(input.attachment),
          ),
        );
      if (action === 'contact-name') return reply(store.setContactAlias(id, user, input?.name));
    }
  }
  throw whatsappError(404, '接口不存在');
}

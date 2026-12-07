import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { validReplyFileIds } from './reply-files.mjs';
import { whatsappError } from './whatsapp-api.mjs';

export const workspaceUser = (v) => typeof v === 'string' && /^[-\w.@]{1,100}$/.test(v);
export const threadStatuses = ['open', 'review', 'pending', 'snoozed', 'resolved'];
export const replyWindowMs = 24 * 60 * 60 * 1000;
export const text = (v, max, required = false) => {
  if (typeof v !== 'string' || v.length > max || v.includes('\0') || (required && !v.trim()))
    throw whatsappError(400, '请检查输入内容与长度');
  return v.trim();
};
const pageSize = 30;
const threadSize = 40;
const contactDisplayName = (row) => row.contact_alias || row.name || row.customer || row.bsuid;
const formatTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const display = ({ kind, body, time, author, status }) => ({
  kind,
  text: body,
  time: formatTime.format(time),
  author,
  status,
});

export class WhatsAppStore {
  constructor(path, env = {}) {
    this.env = env;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS wa_projects(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, instruction TEXT NOT NULL,
        material_ids TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS wa_members(
        project INTEGER NOT NULL REFERENCES wa_projects(id), username TEXT NOT NULL,
        PRIMARY KEY (project,username)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS wa_members_user ON wa_members(username,project);
      CREATE TABLE IF NOT EXISTS wa_numbers(
        id TEXT PRIMARY KEY, waba TEXT NOT NULL, display TEXT NOT NULL, name TEXT NOT NULL,
        secret TEXT NOT NULL, coexistence INTEGER NOT NULL, project INTEGER REFERENCES wa_projects(id),
        transport TEXT NOT NULL DEFAULT 'meta',
        mode TEXT NOT NULL DEFAULT 'draft', instruction TEXT, version INTEGER NOT NULL DEFAULT 1,
        auto_since INTEGER NOT NULL DEFAULT 0, echo_at INTEGER NOT NULL DEFAULT 0,
        delayed_at INTEGER NOT NULL DEFAULT 0, issue TEXT NOT NULL DEFAULT '',
        disconnected INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS wa_numbers_display ON wa_numbers(display) WHERE display<>'';
      CREATE INDEX IF NOT EXISTS wa_numbers_project ON wa_numbers(project,id);
      CREATE INDEX IF NOT EXISTS wa_numbers_waba ON wa_numbers(waba,id);
      CREATE TABLE IF NOT EXISTS wa_threads(
        id INTEGER PRIMARY KEY, phone TEXT NOT NULL REFERENCES wa_numbers(id),
        customer TEXT NOT NULL, bsuid TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open', activity INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1, pending_id INTEGER, last_in INTEGER NOT NULL DEFAULT 0,
        snippet TEXT NOT NULL DEFAULT '', snippet_kind TEXT NOT NULL DEFAULT 'incoming',
        avatar_url TEXT NOT NULL DEFAULT '', name_rank INTEGER NOT NULL DEFAULT 0,
        contact_alias TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS wa_threads_bsuid ON wa_threads(phone,bsuid) WHERE bsuid<>'';
      CREATE INDEX IF NOT EXISTS wa_threads_customer ON wa_threads(phone,customer) WHERE customer<>'';
      CREATE INDEX IF NOT EXISTS wa_threads_address ON wa_threads(phone,address);
      CREATE INDEX IF NOT EXISTS wa_threads_all ON wa_threads(activity DESC,id DESC);
      CREATE INDEX IF NOT EXISTS wa_threads_number ON wa_threads(phone,activity DESC,id DESC);
      CREATE TABLE IF NOT EXISTS wa_messages(
        id INTEGER PRIMARY KEY, phone TEXT NOT NULL REFERENCES wa_numbers(id),
        thread INTEGER NOT NULL REFERENCES wa_threads(id), provider TEXT, client TEXT UNIQUE,
        kind TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'text', body TEXT NOT NULL,
        time INTEGER NOT NULL, received INTEGER NOT NULL, author TEXT, status TEXT,
        target TEXT, source TEXT, error TEXT NOT NULL DEFAULT '', edited INTEGER NOT NULL DEFAULT 0,
        UNIQUE(phone,provider)
      );
      CREATE INDEX IF NOT EXISTS wa_messages_timeline ON wa_messages(thread,time DESC,id DESC);
      CREATE INDEX IF NOT EXISTS wa_messages_kind ON wa_messages(thread,kind,time DESC,id DESC);
      CREATE INDEX IF NOT EXISTS wa_messages_uncertain ON wa_messages(thread,id)
        WHERE status IN ('sending','unknown');
      CREATE TABLE IF NOT EXISTS wa_media(
        message INTEGER PRIMARY KEY REFERENCES wa_messages(id) ON DELETE CASCADE,
        mime TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
        content BLOB
      );
      CREATE INDEX IF NOT EXISTS wa_media_pending ON wa_media(message) WHERE state='pending';
      CREATE TABLE IF NOT EXISTS wa_drafts(
        thread INTEGER PRIMARY KEY REFERENCES wa_threads(id), target INTEGER NOT NULL,
        revision INTEGER NOT NULL, received INTEGER NOT NULL, due INTEGER NOT NULL,
        state TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
        sources TEXT NOT NULL DEFAULT '[]', basis TEXT NOT NULL DEFAULT '', allow_auto INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wa_drafts_due ON wa_drafts(due,thread)
        WHERE state IN ('queued','scheduled');
      CREATE TABLE IF NOT EXISTS wa_baileys_auth(
        phone TEXT NOT NULL REFERENCES wa_numbers(id), category TEXT NOT NULL,
        key TEXT NOT NULL, cipher TEXT NOT NULL, PRIMARY KEY (phone,category,key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS wa_baileys_contacts(
        phone TEXT NOT NULL REFERENCES wa_numbers(id), jid TEXT NOT NULL,
        name TEXT NOT NULL, avatar_url TEXT NOT NULL, name_rank INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (phone,jid)
      ) WITHOUT ROWID;
    `);
    this.atomic(() => {
      const projectColumns = this.db.prepare('PRAGMA table_info(wa_projects)').all();
      if (!projectColumns.some((column) => column.name === 'deleted'))
        this.db.exec('ALTER TABLE wa_projects ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
      if (
        !this.db
          .prepare('PRAGMA table_info(wa_numbers)')
          .all()
          .some((c) => c.name === 'disconnected')
      )
        this.db.exec('ALTER TABLE wa_numbers ADD COLUMN disconnected INTEGER NOT NULL DEFAULT 0');
      const numberColumns = this.db.prepare('PRAGMA table_info(wa_numbers)').all();
      if (!numberColumns.some((column) => column.name === 'material_ids'))
        this.db.exec('ALTER TABLE wa_numbers ADD COLUMN material_ids TEXT');
      if (!numberColumns.some((column) => column.name === 'handoff_text'))
        this.db.exec("ALTER TABLE wa_numbers ADD COLUMN handoff_text TEXT NOT NULL DEFAULT ''");
      const threadColumns = this.db.prepare('PRAGMA table_info(wa_threads)').all();
      if (!threadColumns.some((column) => column.name === 'handoff_reason'))
        this.db.exec("ALTER TABLE wa_threads ADD COLUMN handoff_reason TEXT NOT NULL DEFAULT ''");
      if (!threadColumns.some((column) => column.name === 'avatar_url'))
        this.db.exec("ALTER TABLE wa_threads ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''");
      if (!threadColumns.some((column) => column.name === 'name_rank'))
        this.db.exec('ALTER TABLE wa_threads ADD COLUMN name_rank INTEGER NOT NULL DEFAULT 0');
      if (!threadColumns.some((column) => column.name === 'contact_alias'))
        this.db.exec("ALTER TABLE wa_threads ADD COLUMN contact_alias TEXT NOT NULL DEFAULT ''");
      if (
        !this.db
          .prepare('PRAGMA table_info(wa_baileys_contacts)')
          .all()
          .some((column) => column.name === 'name_rank')
      )
        this.db.exec(
          'ALTER TABLE wa_baileys_contacts ADD COLUMN name_rank INTEGER NOT NULL DEFAULT 0',
        );
    });
  }

  get pilotNumber() {
    return this.env.WHATSAPP_FAQ_PILOT_NUMBER_ID || '';
  }

  atomic(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  project(id) {
    return this.db.prepare('SELECT * FROM wa_projects WHERE id=? AND deleted=0').get(id ?? null);
  }

  number(id) {
    return this.db.prepare('SELECT * FROM wa_numbers WHERE id=?').get(id ?? null);
  }

  thread(id) {
    return this.db.prepare('SELECT * FROM wa_threads WHERE id=?').get(id);
  }

  draft(id) {
    return this.db.prepare('SELECT * FROM wa_drafts WHERE thread=?').get(id);
  }

  message(id) {
    return this.db.prepare('SELECT * FROM wa_messages WHERE id=?').get(id ?? null);
  }

  permitted(project, user) {
    return (
      user.admin ||
      Boolean(
        this.db
          .prepare('SELECT 1 FROM wa_members WHERE project=? AND username=?')
          .get(project ?? null, user.name),
      )
    );
  }

  authorizedThread(id, user) {
    const thread = this.thread(id);
    if (!thread || !this.permitted(this.number(thread.phone)?.project, user))
      throw whatsappError(404, '没有找到此会话');
    return thread;
  }

  setContactAlias(id, user, input) {
    return this.atomic(() => {
      const row = this.authorizedThread(id, user);
      const contactAlias = text(input, 100);
      if (row.contact_alias !== contactAlias)
        this.db
          .prepare('UPDATE wa_threads SET contact_alias=?,version=version+1 WHERE id=?')
          .run(contactAlias, id);
      return { contactAlias, name: contactDisplayName({ ...row, contact_alias: contactAlias }) };
    });
  }

  projects(user, settings) {
    const rows = user.admin
      ? this.db.prepare('SELECT * FROM wa_projects WHERE deleted=0 ORDER BY name,id').all()
      : this.db
          .prepare(
            `SELECT p.id,p.name FROM wa_members m JOIN wa_projects p ON p.id=m.project
          WHERE m.username=? AND p.deleted=0 ORDER BY p.name,p.id`,
          )
          .all(user.name);
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      ...(user.admin &&
        settings && {
          instruction: p.instruction,
          materialIds: JSON.parse(p.material_ids),
          version: p.version,
          members: this.db
            .prepare('SELECT username FROM wa_members WHERE project=? ORDER BY username')
            .all(p.id)
            .map((r) => r.username),
        }),
    }));
  }

  saveProject(input) {
    const name = text(input?.name, 60, true);
    const instruction = text(input.instruction, 4000);
    const members = input.members,
      materials = input.materialIds;
    if (
      !Array.isArray(members) ||
      members.length > 100 ||
      !members.every(workspaceUser) ||
      new Set(members).size !== members.length ||
      !validReplyFileIds(materials)
    )
      throw whatsappError(400, '请使用已有的独立登录用户名，并核对所选素材');
    return this.atomic(() => {
      let id = input.id;
      if (id === undefined) {
        id = Number(
          this.db
            .prepare('INSERT INTO wa_projects(name,instruction,material_ids) VALUES(?,?,?)')
            .run(name, instruction, JSON.stringify(materials)).lastInsertRowid,
        );
      } else {
        const previous = this.project(id);
        const selected = JSON.stringify(materials);
        const saved = this.db
          .prepare(
            `UPDATE wa_projects SET name=?,instruction=?,material_ids=?,
          version=version+1 WHERE id=? AND version=? AND deleted=0`,
          )
          .run(name, instruction, selected, id, input.version ?? 0);
        if (!saved.changes) throw whatsappError(409, '项目设置已更新，请重新读取');
        const defaultsChanged = [];
        if (previous.material_ids !== selected) defaultsChanged.push('n.material_ids IS NULL');
        if (previous.instruction !== instruction) defaultsChanged.push('n.instruction IS NULL');
        if (defaultsChanged.length) this.resetDrafts('project', id, defaultsChanged);
      }
      this.db.prepare('DELETE FROM wa_members WHERE project=?').run(id);
      const add = this.db.prepare('INSERT INTO wa_members(project,username) VALUES(?,?)');
      for (const member of members) add.run(id, member);
      return id;
    });
  }

  deleteProject(id, version) {
    return this.atomic(() => {
      const project = this.project(id);
      if (!project) throw whatsappError(404, '项目已删除或不存在');
      if (project.version !== version) throw whatsappError(409, '项目设置已更新，请重新读取');
      if (this.db.prepare('SELECT 1 FROM wa_numbers WHERE project=? LIMIT 1').get(id))
        throw whatsappError(409, '请先在收件箱管理中将号码移到其他项目或解除绑定，再删除此项目。');
      this.db.prepare('DELETE FROM wa_members WHERE project=?').run(id);
      // Keep the ID reserved so a stale page cannot act on a newly created project.
      this.db
        .prepare(
          "UPDATE wa_projects SET deleted=1,name='',instruction='',material_ids='[]' WHERE id=?",
        )
        .run(id);
    });
  }

  publicNumber(row, manage) {
    return {
      id: row.id,
      name: row.name,
      account: row.display || '待扫码',
      channel: 'whatsapp',
      status: row.disconnected
        ? 'disconnected'
        : row.issue
          ? 'authorization_required'
          : 'connected',
      issue: row.issue,
      projectId: row.project,
      projectName: row.project_name || '',
      coexistence: Boolean(row.coexistence),
      hasPhoneEcho: Boolean(row.echo_at),
      transport: row.transport,
      mode: row.project === null || row.id !== this.pilotNumber ? 'draft' : row.mode,
      ...(manage && {
        instruction: row.instruction,
        materialIds: row.material_ids == null ? null : JSON.parse(row.material_ids),
        handoffText: row.handoff_text,
        version: row.version,
        pilotAllowed: row.id === this.pilotNumber,
      }),
    };
  }

  saveNumber(id, input, now) {
    const number = this.number(id);
    if (!number?.display) throw whatsappError(404, '号码不存在');
    const name = text(input?.name, 60, true);
    const { projectId, mode } = input;
    if (!['draft', 'auto'].includes(mode) || (mode === 'auto' && !projectId))
      throw whatsappError(400, '启用自动回复前请选择项目');
    if (mode === 'auto' && id !== this.pilotNumber)
      throw whatsappError(409, '此号码尚未指定为自动回复试点');
    const prompt = input.instruction === null ? null : text(input.instruction, 4000, true);
    return this.atomic(() => {
      if (projectId !== null && !Number.isSafeInteger(projectId))
        throw whatsappError(400, '请选择有效的项目');
      const project = this.project(projectId);
      if (projectId !== null && !project) throw whatsappError(400, '请选择有效的项目');
      const row = this.number(id);
      if (row.version !== input.version) throw whatsappError(409, '号码配置已更新，请重新读取');
      if (input.materialIds != null && !validReplyFileIds(input.materialIds))
        throw whatsappError(400, '请核对所选素材');
      const materials =
        input.materialIds === undefined
          ? row.material_ids
          : input.materialIds === null
            ? null
            : JSON.stringify(input.materialIds);
      const handoffText =
        input.handoffText === undefined ? row.handoff_text : text(input.handoffText, 500);
      if (row.disconnected && mode === 'auto') throw whatsappError(409, '请重新连接后开启自动回复');
      if (mode === 'auto' && !JSON.parse(materials ?? project.material_ids).length)
        throw whatsappError(409, '启用自动回复前请引用业务素材');
      const changed =
        row.project !== projectId ||
        row.instruction !== prompt ||
        row.material_ids !== materials ||
        row.handoff_text !== handoffText;
      if (row.mode === 'auto' && mode === 'draft' && !changed) {
        this.db
          .prepare(
            `UPDATE wa_drafts SET allow_auto=0,
          state=CASE state WHEN 'scheduled' THEN 'ready' ELSE state END
          WHERE thread IN (SELECT id FROM wa_threads WHERE phone=?)`,
          )
          .run(id);
      } else if (changed) {
        this.resetDrafts('id', id);
      }
      this.db
        .prepare(
          `UPDATE wa_numbers SET name=?,project=?,mode=?,instruction=?,material_ids=?,handoff_text=?,auto_since=?,
        version=version+1 WHERE id=?`,
        )
        .run(
          name,
          projectId,
          mode,
          prompt,
          materials,
          handoffText,
          row.mode === mode && row.project === projectId ? row.auto_since : now,
          id,
        );
      return this.publicNumber(
        { ...this.number(id), project_name: this.project(projectId)?.name },
        true,
      );
    });
  }

  resetDrafts(forwards, value, inherits = []) {
    const match = forwards === 'id' ? 'n.id=?' : 'n.project=?';
    const threads =
      'SELECT t.id FROM wa_threads t JOIN wa_numbers n ON n.id=t.phone WHERE ' +
      match +
      (inherits.length ? ' AND (' + inherits.join(' OR ') + ')' : '');
    this.db.prepare(`DELETE FROM wa_drafts WHERE thread IN (${threads})`).run(value);
    this.db
      .prepare(
        `UPDATE wa_threads SET version=version+1,
      status=CASE WHEN status='review' AND handoff_reason='' THEN 'open' ELSE status END
      WHERE id IN (${threads})`,
      )
      .run(value);
  }

  workspace(user, query) {
    const { scope, project, status, q, offset, settings } = query;
    const permission = user.admin
      ? "n.display<>''"
      : "n.display<>'' AND n.project IN (SELECT project FROM wa_members WHERE username=?)";
    const args = user.admin ? [] : [user.name];
    const numbers = this.db
      .prepare(
        `SELECT n.id,n.name,n.display,n.issue,n.coexistence,n.echo_at,n.disconnected,
      n.mode,n.version,n.project,n.transport,${settings && user.admin ? 'n.instruction,n.material_ids,n.handoff_text,' : ''}p.name AS project_name,
      (SELECT count(*) FROM wa_threads WHERE phone=n.id) AS conversation_count
      FROM wa_numbers n LEFT JOIN wa_projects p ON p.id=n.project WHERE ${permission}
      ORDER BY n.name,n.id`,
      )
      .all(...args);
    const result = {
      canManage: user.admin,
      filtersOnServer: true,
      inboxes: numbers.map((row) => ({
        ...this.publicNumber(row, settings && user.admin),
        conversationCount: row.conversation_count,
      })),
      projects: this.projects(user, settings),
    };
    if (settings) return { ...result, conversations: [], total: 0, more: false };
    const where = [permission];
    if (scope !== 'all' && scope !== 'whatsapp') {
      where.push('t.phone=?');
      args.push(scope);
    }
    if (project === 'unbound') where.push('n.project IS NULL');
    else if (project) {
      where.push('n.project=?');
      args.push(project);
    }
    if (status !== 'all') {
      where.push('t.status=?');
      args.push(status);
    }
    if (q) {
      where.push(
        `instr(lower(t.contact_alias || char(10) || t.name || char(10) || t.customer || char(10) ||
          t.bsuid || char(10) || t.snippet),lower(?))>0`,
      );
      args.push(q);
    }
    const from =
      ' FROM wa_threads t JOIN wa_numbers n ON n.id=t.phone WHERE ' + where.join(' AND ');
    const total = this.db.prepare('SELECT count(*) AS n' + from).get(...args).n;
    const rows = this.db
      .prepare('SELECT t.*' + from + ' ORDER BY t.activity DESC,t.id DESC LIMIT ? OFFSET ?')
      .all(...args, pageSize, offset);
    return {
      ...result,
      total,
      more: offset + rows.length < total,
      conversations: rows.map((row) => ({
        id: row.id,
        inbox: row.phone,
        name: contactDisplayName(row),
        ...(row.contact_alias && { contactAlias: row.contact_alias }),
        ...(row.avatar_url && { avatarUrl: row.avatar_url }),
        handle: row.customer ? '+' + row.customer : row.bsuid,
        company: '',
        label: '',
        region: '',
        tone: 'mint',
        status: row.status,
        unread: 0,
        activity: row.activity,
        revision: row.version,
        messages: row.activity
          ? [display({ kind: row.snippet_kind, body: row.snippet, time: row.activity })]
          : [],
      })),
    };
  }

  detail(row, page, now, channelIssue) {
    const number = this.number(row.phone);
    const draft = this.draft(row.id),
      uncertain = this.uncertain(row.id);
    const messages = this.db
      .prepare(
        `SELECT m.id,m.type,m.kind,m.body,m.time,m.author,m.status,m.edited,a.mime,a.name,a.state,length(a.content) size
      FROM wa_messages m LEFT JOIN wa_media a ON a.message=m.id AND m.edited<>2
      WHERE m.thread=? ORDER BY m.time DESC,m.id DESC LIMIT ? OFFSET ?`,
      )
      .all(row.id, threadSize + 1, (page - 1) * threadSize);
    const issue =
      channelIssue ||
      number.issue ||
      (uncertain
        ? '上一条回复结果待确认，请先核对手机和会话记录'
        : number.transport === 'meta' && (!row.last_in || now - row.last_in >= replyWindowMs)
          ? '网页的 24 小时回复窗口未开启或已结束，请在手机端处理'
          : '');
    return {
      messages: messages
        .slice(0, threadSize)
        .reverse()
        .map((m) => ({
          ...display(m),
          ...(!m.state &&
            !m.edited &&
            ['image', 'audio', 'video', 'document', 'sticker'].includes(m.type) && {
              text: m.body.replace(/ · 请在手机查看$/u, ''),
              media: { id: m.id, mime: '', name: '', size: null, state: 'missing' },
            }),
          ...(m.state && {
            media: { id: m.id, mime: m.mime, name: m.name, state: m.state, size: m.size },
          }),
          ...(m.edited === 1 && { text: m.body + '（已编辑）' }),
        })),
      more: messages.length > threadSize,
      whatsapp: {
        pendingId: row.pending_id,
        canSend: !issue,
        issue,
        handoffReason: row.handoff_reason,
        uncertainId: uncertain?.status === 'unknown' ? uncertain.id : null,
        draft: draft
          ? {
              state: draft.state,
              revision: draft.revision,
              body: draft.state === 'ready' ? draft.body : '',
              reason: draft.reason,
              sources: draft.state === 'ready' ? JSON.parse(draft.sources) : [],
            }
          : null,
      },
    };
  }

  uncertain(id) {
    return this.db
      .prepare(
        `SELECT id,status FROM wa_messages
      WHERE thread=? AND status IN ('sending','unknown') ORDER BY id DESC LIMIT 1`,
      )
      .get(id);
  }

  saveLinkedContact(phone, address, name, avatarUrl, nameRank = 0) {
    const customer = address.endsWith('@s.whatsapp.net') ? address.split('@')[0] : '';
    const values = { phone, address, name, nameRank, avatarUrl: avatarUrl ?? null };
    this.db
      .prepare(
        `INSERT INTO wa_baileys_contacts(phone,jid,name,avatar_url,name_rank)
        VALUES(:phone,:address,:name,COALESCE(:avatarUrl,''),:nameRank)
        ON CONFLICT(phone,jid) DO UPDATE SET
          name=CASE WHEN :name<>'' AND :nameRank>=name_rank THEN :name ELSE name END,
          name_rank=MAX(name_rank,:nameRank), avatar_url=COALESCE(:avatarUrl,avatar_url)`,
      )
      .run(values);
    this.db
      .prepare(
        `UPDATE wa_threads SET
          name=CASE WHEN :name<>'' AND :nameRank>=name_rank THEN :name ELSE name END,
          name_rank=MAX(name_rank,:nameRank), avatar_url=COALESCE(:avatarUrl,avatar_url), version=version+1
        WHERE id IN (
          SELECT id FROM wa_threads WHERE phone=:phone AND address=:address
          UNION SELECT id FROM wa_threads WHERE phone=:phone AND bsuid=:address AND bsuid<>''
          UNION SELECT id FROM wa_threads WHERE phone=:phone AND customer=:customer AND customer<>''
        ) AND (
          (:name<>'' AND :nameRank>=name_rank AND (name<>:name OR name_rank<>:nameRank))
          OR (:avatarUrl IS NOT NULL AND avatar_url<>:avatarUrl)
        )`,
      )
      .run({ ...values, customer });
  }

  findCustomer(phone, customer, bsuid, name, address = '') {
    const addresses = address ? [address, customer && customer + '@s.whatsapp.net', bsuid] : [];
    const contacts = [...new Set(addresses)]
      .filter(Boolean)
      .map((key) =>
        this.db
          .prepare(
            'SELECT name,avatar_url,name_rank FROM wa_baileys_contacts WHERE phone=? AND jid=?',
          )
          .get(phone, key),
      );
    const contactName = contacts
      .filter((c) => c?.name)
      .sort((a, b) => b.name_rank - a.name_rank)[0];
    const candidate = contactName?.name || name;
    const rank = contactName?.name_rank ?? 0;
    const avatarUrl = contacts.find((c) => c?.avatar_url)?.avatar_url;
    let thread =
      bsuid &&
      this.db
        .prepare("SELECT * FROM wa_threads WHERE phone=? AND bsuid=? AND bsuid<>''")
        .get(phone, bsuid);
    if (!thread && customer) {
      const matches = this.db
        .prepare(
          `SELECT * FROM wa_threads WHERE phone=? AND customer=?
        AND customer<>'' AND (?='' OR bsuid IN ('',?)) LIMIT 2`,
        )
        .all(phone, customer, bsuid, bsuid);
      if (matches.length > 1) return;
      thread = matches[0];
    }
    if (thread) {
      const updateName = candidate && rank >= thread.name_rank;
      this.db
        .prepare(
          `UPDATE wa_threads SET customer=?,bsuid=?,name=?,address=?,avatar_url=?,name_rank=? WHERE id=?`,
        )
        .run(
          customer || thread.customer,
          bsuid || thread.bsuid,
          updateName ? candidate : thread.name,
          address || thread.address,
          avatarUrl || thread.avatar_url,
          updateName ? rank : thread.name_rank,
          thread.id,
        );
      return thread.id;
    }
    return Number(
      this.db
        .prepare(
          `INSERT INTO wa_threads(phone,customer,bsuid,name,address,avatar_url,name_rank)
      VALUES(?,?,?,?,?,?,?)`,
        )
        .run(phone, customer, bsuid, candidate, address, avatarUrl || '', rank).lastInsertRowid,
    );
  }

  // A quoted reply covers through that inbound message. An unquoted phone reply covers
  // only earlier messages. A handoff notice leaves the question for the human reply.
  unanswered(thread, limit = 9) {
    const covered = this.db
      .prepare(
        `SELECT COALESCE(i.time,o.time) AS time,
      COALESCE(i.id,0) AS id FROM wa_messages o LEFT JOIN wa_messages i
      ON i.phone=o.phone AND i.provider=o.target AND i.thread=o.thread AND i.kind='incoming'
      WHERE o.thread=? AND o.kind='reply' AND o.edited<>2 AND o.status IN ('accepted','sent','delivered','read')
        AND o.source IS NOT 'handoff'
        AND (i.id IS NOT NULL OR (o.source='phone' AND o.target IS NULL))
      ORDER BY time DESC,id DESC LIMIT 1`,
      )
      .get(thread);
    return this.db
      .prepare(
        `SELECT id,provider,time,received,body,type,edited FROM wa_messages
      WHERE thread=? AND kind='incoming' AND edited<>2 AND (time,id)>(?,?)
      ORDER BY time DESC,id DESC LIMIT ?`,
      )
      .all(thread, covered?.time ?? 0, covered?.id ?? 0, limit);
  }

  enqueue(row, incoming, now, auto) {
    this.db
      .prepare(
        `INSERT INTO wa_drafts(thread,target,revision,received,due,state,allow_auto)
      VALUES(?,?,?,?,?,'queued',?) ON CONFLICT(thread) DO UPDATE SET target=excluded.target,
      revision=excluded.revision, received=excluded.received, due=excluded.due, state='queued',
      allow_auto=excluded.allow_auto,reason='',body='',sources='[]',basis=''`,
      )
      .run(
        row.id,
        incoming.id,
        row.version,
        incoming.received,
        now,
        Number(auto && !row.handoff_reason),
      );
  }

  refresh(id, now, customerChanged = false, auto = false, historical = false) {
    const thread = this.thread(id),
      account = this.number(thread.phone);
    const pending = this.unanswered(id, 1)[0];
    const latest = this.db
      .prepare(
        `SELECT kind,body,time FROM wa_messages WHERE thread=?
      AND kind<>'note' ORDER BY time DESC,id DESC LIMIT 1`,
      )
      .get(id);
    const lastIn =
      this.db
        .prepare(
          `SELECT time FROM wa_messages WHERE thread=?
      AND kind='incoming' ORDER BY time DESC,id DESC LIMIT 1`,
        )
        .get(id)?.time ?? 0;
    const pendingId = pending?.id ?? null;
    const changed = pendingId !== thread.pending_id || customerChanged;
    this.db
      .prepare(
        `UPDATE wa_threads SET pending_id=?, last_in=?, status=?, activity=?,
      version=version+1,snippet=?,snippet_kind=? WHERE id=?`,
      )
      .run(
        pendingId,
        lastIn,
        changed || !thread.activity
          ? pending
            ? thread.handoff_reason
              ? 'review'
              : 'open'
            : 'resolved'
          : thread.status,
        latest?.time ?? 0,
        (latest?.body ?? '').slice(0, 200),
        latest?.kind ?? 'incoming',
        id,
      );
    if (!pending || (historical && changed))
      this.db.prepare('DELETE FROM wa_drafts WHERE thread=?').run(id);
    else if (changed && account.project !== null && !account.disconnected)
      this.enqueue(this.thread(id), pending, now, auto);
  }
}

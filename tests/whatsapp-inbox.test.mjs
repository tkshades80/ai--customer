import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { WhatsAppStore } from '../server/whatsapp-store.mjs';
import { metaAvailable } from '../server/whatsapp-inbox.mjs';
import {
  startWhatsAppFixture,
  eventually,
  faqId,
  hours,
  metaPhone,
  unboundPhone,
  linkedNumber,
  customer,
  social,
} from './helpers/whatsapp-fixture.mjs';

test('号码试聊隔离素材，资格查询只读，试点接管暂停同一对话直到人工处理', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const north = await f.connectMeta();
  const south = await f.connectMeta(unboundPhone);
  const linked = await f.api('whatsapp/baileys', { body: { name: '备用' } });
  await f.completeLink(linked.id);
  const a = faqId(1),
    b = faqId(2),
    shared = faqId(3),
    price = faqId(4);
  await f.saveFaq(a, '温哥华时间 09:00 至 17:00。');
  await f.saveFaq(b, '伦敦时间 10:00 至 18:00。');
  await f.saveFaq(shared, '我们提供安装说明。', 0, '安装说明');
  await f.saveFaq(price, '公开标价为 120 英镑。', 0, '产品价格');
  const project = await f.addProject('客户服务', '项目语气', [a, shared]);
  await f.saveNumber(north.id, {
    projectId: project.id,
    materialIds: [a, shared],
    instruction: '北美语气',
  });
  await f.saveNumber(south.id, {
    projectId: project.id,
    materialIds: [b, shared, price],
    instruction: '英国语气',
    handoffText: '我先查清楚，请同事接着回复您。',
  });
  await f.saveNumber(linked.id, { projectId: project.id, materialIds: [] });
  const preview = (id, question = hours, user = 'helper') =>
    f.api('inboxes/' + id + '/preview', { user, body: { question } });
  assert.equal((await preview(north.id)).body, '北美语气 温哥华时间 09:00 至 17:00。');
  assert.equal((await preview(south.id)).body, '英国语气 伦敦时间 10:00 至 18:00。');
  assert.equal((await preview(north.id, '安装说明')).body, '北美语气 我们提供安装说明。');
  assert.equal((await preview(south.id, '安装说明')).body, '英国语气 我们提供安装说明。');
  assert.equal((await preview(south.id, '产品价格')).body, '英国语气 公开标价为 120 英镑。');
  assert.equal((await preview(north.id, '产品价格')).outcome, 'handoff');
  assert.equal((await preview(linked.id)).outcome, 'handoff');
  assert.equal(
    (await preview(south.id, '火星气压是多少？')).body,
    '我先查清楚，请同事接着回复您。',
  );
  assert.deepEqual(await f.threads(), []);
  assert.equal(f.sent.length, 0);
  assert.equal(
    (
      await f.request(social + 'inboxes/' + north.id + '/preview', {
        user: 'outside',
        body: { question: hours },
      })
    ).status,
    404,
  );
  await assert.rejects(f.saveNumber(south.id, { mode: 'auto' }), /尚未指定/);

  const qualificationPath = 'inboxes/' + north.id + '/agent-eligibility';
  assert.deepEqual(await f.api(qualificationPath), {
    eligible: false,
    reason: '测试号码地区暂未开放',
  });
  assert.deepEqual(await f.api('inboxes/' + south.id + '/agent-eligibility'), {
    eligible: true,
    reason: '',
  });
  assert.equal((await f.request(social + qualificationPath, { user: 'helper' })).status, 403);

  f.designatePilot(south.id);
  await f.saveNumber(south.id, { mode: 'auto' });
  await assert.rejects(f.saveNumber(north.id, { mode: 'auto' }), /尚未指定/);
  await f.metaEvent(south.id, 'faq-unsupported', '火星气压是多少？');
  const [thread] = await f.threads('scope=' + south.id);
  await eventually(async () => (await f.detail(thread.id)).whatsapp.draft?.state === 'scheduled');
  f.advance(1000);
  await eventually(async () => Boolean((await f.detail(thread.id)).whatsapp.handoffReason));
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].body, '我先查清楚，请同事接着回复您。');
  assert.equal(f.sent[0].phone, south.id);
  assert.ok((await f.detail(thread.id)).whatsapp.pendingId, '通知客户后，原问题仍需要人工处理');
  await assert.rejects(f.api('threads/' + thread.id + '/resume', { body: {} }), /先处理客户消息/);

  await f.metaEvent(south.id, 'faq-unsupported', '火星气压是多少？');
  f.advance(1000);
  await f.metaEvent(south.id, 'paused-follow-up', hours);
  await f.metaEvent(north.id, 'other-inbox', hours);
  await eventually(async () => (await f.detail(thread.id)).whatsapp.draft?.state === 'ready');
  assert.equal((await f.threads('scope=' + south.id))[0].status, 'review');
  assert.equal(f.sent.length, 1);
  const pending = (await f.detail(thread.id)).whatsapp.pendingId;
  await f.api('threads/' + thread.id + '/reply', {
    user: 'helper',
    body: {
      clientId: 'faq-human-reply',
      message: '我是客服，英国服务时间为 10:00 至 18:00。',
      replyTo: pending,
    },
  });
  assert.ok((await f.detail(thread.id)).whatsapp.handoffReason, '人工回复后仍保持暂停');
  await f.api('threads/' + thread.id + '/resume', { user: 'helper', body: {} });
  f.advance(1000);
  await f.metaEvent(south.id, 'resumed-follow-up', hours);
  await eventually(async () => (await f.detail(thread.id)).whatsapp.draft?.state === 'scheduled');
  f.advance(1000);
  await eventually(() => f.sent.length === 3);
  assert.equal(f.sent[2].body, '英国语气 伦敦时间 10:00 至 18:00。');
  assert.ok(f.sent.every((entry) => entry.phone === south.id));
});

test('AI 起草优先使用匹配 FAQ，资料可补齐其余问题，缺依据只返回原因', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const a = await f.connectMeta();
  const b = await f.connectMeta(unboundPhone);
  const answer = '北美工作日 09:00–17:00。';
  await f.saveFaq(faqId(1), answer);
  const file = '轨道规格.txt';
  const passage = 'R72 轨道宽度 72 毫米。';
  const root = f.backend + '/api/v1/materials';
  const read = async (response) => {
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const upload = await read(
    await fetch(root + '?name=' + encodeURIComponent(file), {
      method: 'POST',
      headers: { 'Idempotency-Key': randomUUID() },
      body: passage,
    }),
  );
  const saved = await fetch(root + '/' + upload.id).then(read);
  const edit = (body) =>
    fetch(root + '/' + upload.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(read);
  const noted = await edit({
    version: saved.product.version,
    sourceFacts: [{ documentId: upload.documentId, text: passage, location: '第 1 段' }],
  });
  await edit({ version: noted.version, status: 'approved', approvedBy: '测试审核' });
  const project = await f.addProject('资料优先级', '', []);
  await f.saveNumber(a.id, { projectId: project.id, materialIds: [faqId(1), upload.id] });
  await f.saveNumber(b.id, { projectId: project.id, materialIds: [upload.id] });

  const preview = (number, question) =>
    f.api('inboxes/' + number + '/preview', { body: { question } });
  let start = f.modelCalls.length;
  assert.deepEqual(await preview(a.id, hours), {
    outcome: 'reply',
    body: answer,
    sources: [{ file: hours, ref: 'FAQ' }],
  });
  assert.deepEqual(
    f.modelCalls
      .slice(start)
      .filter((c) => 'writing' in c)
      .map((c) => c.materials.map((m) => m.file)),
    [[hours]],
  );
  assert.deepEqual(await preview(b.id, file + '的宽度是多少？'), {
    outcome: 'reply',
    body: passage,
    sources: [{ file, ref: '第 1 段' }],
  });
  start = f.modelCalls.length;
  const mixed = await preview(a.id, hours + '以及' + file + '的宽度是多少？');
  assert.equal(mixed.body, answer + ' ' + passage);
  assert.deepEqual(
    f.modelCalls
      .slice(start)
      .filter((c) => 'writing' in c)
      .map((c) => c.materials.map((m) => m.file)),
    [[hours], [hours, file]],
  );

  await f.metaEvent(a.id, 'off-topic-draft', '火星气压是多少？');
  const [thread] = await f.threads();
  const job = await f.api('threads/' + thread.id + '/draft', { body: {} });
  assert.ok(job.target && job.revision);
  let draft;
  await eventually(async () => {
    draft = (await f.detail(thread.id)).whatsapp.draft;
    return draft?.revision === job.revision && draft.state === 'review';
  });
  assert.equal(draft.body, '');
  assert.deepEqual(draft.sources, []);
  assert.match(draft.reason, /无法起草回复/);
  assert.deepEqual(f.sent, []);
});

test('扫码后同步手机通讯录，补到的姓名能更新已有会话且按来源优先', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const linked = await f.api('whatsapp/baileys', { body: { name: '商务号' } });
  const savedJid = customer + '@s.whatsapp.net';
  const address = '186849002101010@lid';
  const verifiedCustomer = '12025550125';
  const unnamedCustomer = '12025550126';
  f.savedContacts.push({ id: savedJid, name: '通讯录里的客户甲' });
  await f.completeLink(linked.id);
  f.linkedEvent('named-contact', '客户甲来信', {
    address,
    addressAlt: savedJid,
    name: '客户的公开昵称',
  });
  f.linkedEvent('verified-contact', '客户乙来信', {
    address: verifiedCustomer + '@s.whatsapp.net',
    name: '',
  });
  f.linkedEvent('unnamed-contact', '没有姓名资料的来信', {
    address: unnamedCustomer + '@s.whatsapp.net',
    name: '',
  });
  await eventually(async () => (await f.threads()).length === 3);
  assert.deepEqual(f.contactSyncs, [{ collections: ['critical_unblock_low'], initial: false }]);
  f.sockets[0].socket.ev.emit('contacts.update', [{ id: address, notify: '客户自行设置的新昵称' }]);
  f.linkedEvent('verified-contact', '客户乙来信', {
    address: verifiedCustomer + '@s.whatsapp.net',
    name: '',
    verifiedName: '企业客户乙',
  });
  await eventually(
    async () => (await f.threads('q=企业客户乙')).length === 1,
    '已有会话更新企业显示名',
  );
  const rows = Object.fromEntries((await f.threads()).map((row) => [row.handle, row]));
  assert.equal(rows['+' + customer].name, '通讯录里的客户甲');
  assert.equal(rows['+' + verifiedCustomer].name, '企业客户乙');
  assert.equal(rows['+' + unnamedCustomer].name.replace(/^\+/, ''), unnamedCustomer);
  assert.equal((await f.detail(rows['+' + verifiedCustomer].id)).messages.length, 1);
});

test('项目成员可保存和清除备注名，同一客户的另一号码与无权限成员隔离', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const first = await f.connectMeta();
  const second = await f.connectMeta(unboundPhone);
  const project = await f.addProject('项目', '', []);
  await f.saveNumber(first.id, { projectId: project.id });
  assert.equal((await f.metaEvent(first.id, 'alias-demo', '甲会话')).status, 200);
  assert.equal((await f.metaEvent(second.id, 'alias-demo', '乙会话')).status, 200);
  const [mine] = await f.threads('scope=' + first.id, 'helper');
  const [other] = await f.threads('scope=' + second.id);
  const path = 'threads/' + mine.id + '/contact-name';
  assert.equal(
    (await f.request(social + path, { user: 'outside', body: { name: '错归' } })).status,
    404,
  );
  assert.equal(
    (
      await f.request(social + 'threads/' + other.id + '/contact-name', {
        user: 'helper',
        body: { name: '错归' },
      })
    ).status,
    404,
  );
  assert.deepEqual(await f.api(path, { user: 'helper', body: { name: ' 客户甲的备注名 ' } }), {
    name: '客户甲的备注名',
    contactAlias: '客户甲的备注名',
  });
  assert.equal((await f.metaEvent(first.id, 'alias-update', '补一条消息')).status, 200);
  const [saved] = await f.threads('q=客户甲的备注名');
  assert.equal(saved.id, mine.id);
  assert.equal(saved.name, '客户甲的备注名');
  assert.equal(saved.handle, other.handle);
  assert.equal((await f.threads('scope=' + second.id))[0].name, '同一客户');
  assert.deepEqual(await f.api(path, { user: 'helper', body: { name: '' } }), {
    name: '同一客户',
    contactAlias: '',
  });
  assert.deepEqual(await f.threads('q=客户甲的备注名'), []);
});

test('扫码后才新增收件箱，取消待扫码连接不影响已连接号码', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const meta = await f.connectMeta();
  const pending = await f.api('whatsapp/baileys', { body: { name: '未扫码' } });
  assert.deepEqual(
    (await f.inboxes()).map((n) => n.id),
    [meta.id],
  );
  assert.equal(pending.inbox, undefined);
  const path = 'whatsapp/baileys/' + pending.id;
  await f.api(path + '/cancel', { body: {} });
  assert.equal((await f.request(social + path)).status, 404);
  const linked = await f.api('whatsapp/baileys', { body: { name: '已扫码' } });
  await f.completeLink(linked.id);
  assert.equal((await f.api('whatsapp/baileys/' + linked.id)).inbox.account, '+' + linkedNumber);
  await f.api('whatsapp/baileys/' + linked.id + '/cancel', { body: {} });
  assert.equal((await f.inboxes()).find((n) => n.id === linked.id).status, 'connected');
});

test('历史消息和联系人按号码归属，侧栏汇总独立于筛选且遵守项目权限', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const meta = await f.connectMeta();
  const unbound = await f.connectMeta(unboundPhone);
  const linked = await f.api('whatsapp/baileys', { body: { name: '售后' } });
  await f.completeLink(linked.id);
  await f.saveFaq(faqId(1), '工作日 09:00–17:00。');
  const project = await f.addProject('售后项目', '', [faqId(1)]);
  f.designatePilot(linked.id);
  await f.saveNumber(linked.id, { projectId: project.id, mode: 'auto' });
  await f.saveNumber(meta.id, { projectId: project.id });
  const { socket, syncFullHistory } = f.sockets[0];
  assert.equal(syncFullHistory, true);
  const jid = customer + '@s.whatsapp.net';
  const older = f.now() - 48 * 60 * 60 * 1000;
  const packets = [
    f.packet('older-out', '手机上的旧回复', true, older + 1000),
    { ...f.packet('older-in', '旧来信', false, older), pushName: '' },
  ];
  const history = { contacts: [{ id: jid, name: '通讯录姓名' }], messages: packets };
  socket.ev.emit('messaging-history.set', history);
  socket.ev.emit('messaging-history.set', history);
  await eventually(async () => (await f.threads('scope=' + linked.id)).length === 1);
  const [thread] = await f.threads('scope=' + linked.id);
  assert.equal(thread.name, '通讯录姓名');
  assert.equal(thread.status, 'resolved');
  assert.deepEqual(
    (await f.detail(thread.id)).messages.map((m) => m.text),
    ['旧来信', '手机上的旧回复'],
  );
  await f.api('threads/' + thread.id + '/history', { user: 'helper', body: {} });
  assert.deepEqual(f.historyRequests[0], {
    count: 50,
    key: { id: 'older-in', remoteJid: jid, fromMe: false },
    time: Math.floor(older / 1000) * 1000,
  });
  assert.equal(
    (await f.request(social + 'threads/' + thread.id + '/history', { user: 'outside', body: {} }))
      .status,
    404,
  );
  const unanswered = { ...f.packet('unanswered-import', hours, false, older + 2000), pushName: '' };
  socket.ev.emit('messaging-history.set', { messages: [unanswered] });
  await eventually(async () => (await f.detail(thread.id)).whatsapp.pendingId !== null);
  assert.equal((await f.detail(thread.id)).whatsapp.draft, null);
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.sent.length, 0);
  f.linkedEvent('new-linked', '可以打折吗？', { name: '' });
  await f.metaEvent(meta.id, 'new-meta', '可以打折吗？');
  await f.metaEvent(unbound.id, 'new-unbound', hours);
  await eventually(async () => {
    const [item] = await f.threads('scope=' + linked.id);
    return item?.status === 'review' && item.avatarUrl;
  });
  const filtered = await f.api('workspace?scope=' + linked.id + '&q=没有匹配', { user: 'helper' });
  assert.equal(filtered.total, 0);
  assert.deepEqual(Object.fromEntries(filtered.inboxes.map((n) => [n.id, n.conversationCount])), {
    [linked.id]: 1,
    [meta.id]: 1,
  });
  const [contact] = await f.threads('scope=' + linked.id, 'helper');
  assert.equal(contact.name, '通讯录姓名');
  assert.equal(contact.avatarUrl, 'https://pps.whatsapp.net/fixture-contact.png');
  assert.equal((await f.threads('scope=' + meta.id, 'helper'))[0].name, '同一客户');
  assert.equal((await f.threads('scope=' + meta.id, 'helper'))[0].avatarUrl, undefined);
  assert.equal((await f.inboxes()).find((n) => n.id === unbound.id).conversationCount, 1);
  assert.deepEqual((await f.api('workspace', { user: 'outside' })).inboxes, []);
});

test('两条 WhatsApp 通道按号码同步，项目成员只看到所属号码，素材和提示词随项目及号码设置', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  assert.equal(
    (
      await f.request(social + 'workspace', {
        trusted: false,
        headers: { 'X-Shadeflow-User': 'owner' },
      })
    ).status,
    401,
  );
  assert.equal((await f.request(social + 'projects', { user: 'outside', body: {} })).status, 403);
  assert.deepEqual(await f.api('whatsapp/availability'), {
    available: true,
    meta: true,
    baileys: true,
  });
  const meta = await f.connectMeta();
  const unbound = await f.connectMeta(unboundPhone);
  const linked = await f.api('whatsapp/baileys', { body: { name: '中国售后' } });
  assert.equal(
    (await f.request(social + 'whatsapp/baileys/' + linked.id, { user: 'helper' })).status,
    403,
  );
  await f.completeLink(linked.id);
  assert.equal((await f.inboxes()).find((n) => n.id === linked.id).account, '+' + linkedNumber);
  assert.equal(meta.coexistence, true);
  assert.equal(unbound.coexistence, false);
  assert.deepEqual(await f.threads(), []);
  assert.deepEqual((await f.api('workspace', { user: 'helper' })).inboxes, []);
  const db = new DatabaseSync(join(f.path, 'outreach.sqlite'), { readOnly: true });
  const secret = db.prepare('SELECT secret FROM wa_numbers WHERE id=?').get(meta.id).secret;
  assert.ok(secret && !secret.includes('fixture-token'));
  const encryptedAuth = db
    .prepare('SELECT cipher FROM wa_baileys_auth WHERE phone=?')
    .get(linked.id).cipher;
  assert.ok(encryptedAuth && !encryptedAuth.includes('fixture-credential'));
  db.close();
  const replyA = '北美周一至周五 09:00–17:00。';
  const replyB = '售后周二至周六 10:00–19:00。';
  await f.saveFaq(faqId(1), replyA);
  await f.saveFaq(faqId(2), replyB);
  const projectA = await f.addProject('北美项目', '北美风格', [faqId(1)]);
  const projectB = await f.addProject('售后项目', '售后风格', [faqId(2)], ['outside']);
  await f.saveNumber(meta.id, { projectId: projectA.id });
  await f.saveNumber(linked.id, { projectId: projectA.id });
  assert.equal((await f.metaEvent(meta.id, 'wrong-waba', hours, { waba: '50002' })).status, 200);
  assert.equal((await f.metaEvent(meta.id, 'bad-signature', hours, { signed: false })).status, 403);
  assert.deepEqual(await f.threads(), []);
  assert.equal((await f.metaEvent(meta.id, 'same-id', hours)).status, 200);
  assert.equal((await f.metaEvent(meta.id, 'same-id', hours)).status, 200);
  f.linkedEvent('same-id', hours);
  f.linkedEvent('group-id', hours, { address: '12345@g.us' });
  assert.equal((await f.metaEvent(unbound.id, 'same-id', hours)).status, 200);
  await eventually(() => f.modelCalls.filter((call) => 'writing' in call).length === 2, '两条草稿');
  const found = await f.threads();
  assert.equal(found.length, 3);
  const desk = Object.fromEntries(found.map((c) => [c.inbox, c.id]));
  for (const id of [meta.id, linked.id]) {
    await eventually(async () => (await f.detail(desk[id])).whatsapp.draft?.state === 'ready');
    const result = await f.detail(desk[id]);
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].text, hours);
    assert.equal(result.whatsapp.draft.body, '北美风格 ' + replyA);
  }
  assert.equal((await f.detail(desk[unbound.id])).whatsapp.draft, null);
  assert.deepEqual(
    (await f.threads('', 'helper')).map((c) => c.id).sort(),
    [desk[meta.id], desk[linked.id]].sort(),
  );
  assert.equal(
    (await f.request(social + 'threads/' + desk[unbound.id], { user: 'helper' })).status,
    404,
  );
  assert.equal(
    (
      await f.request(social + 'threads/' + desk[meta.id] + '/reply', {
        user: 'outside',
        body: { message: '试发', clientId: 'outside-1' },
      })
    ).status,
    404,
  );

  await f.saveNumber(linked.id, { instruction: '号码专用风格' });
  await f.api('projects', { body: { ...projectA, instruction: '新版默认风格' } });
  for (const id of [meta.id, linked.id])
    await f.api('threads/' + desk[id] + '/draft', { body: {} });
  await eventually(async () => (await f.detail(desk[linked.id])).whatsapp.draft?.state === 'ready');
  assert.equal((await f.detail(desk[meta.id])).whatsapp.draft.body, '新版默认风格 ' + replyA);
  assert.equal((await f.detail(desk[linked.id])).whatsapp.draft.body, '号码专用风格 ' + replyA);
  await f.saveNumber(linked.id, { projectId: projectB.id, instruction: null });
  await f.api('threads/' + desk[linked.id] + '/draft', { body: {} });
  await eventually(
    async () => (await f.detail(desk[linked.id], 'outside')).whatsapp.draft?.state === 'ready',
  );
  assert.equal(
    (await f.detail(desk[linked.id], 'outside')).whatsapp.draft.body,
    '售后风格 ' + replyB,
  );
  assert.equal(
    (await f.request(social + 'threads/' + desk[linked.id], { user: 'helper' })).status,
    404,
  );
  assert.deepEqual(
    (await f.threads('project=' + projectB.id)).map((c) => c.inbox),
    [linked.id],
  );
  assert.deepEqual(
    (await f.threads('scope=' + metaPhone)).map((c) => c.inbox),
    [metaPhone],
  );
  assert.deepEqual(
    (await f.threads('project=unbound')).map((c) => c.inbox),
    [unbound.id],
  );
  assert.deepEqual(await f.threads('q=不存在'), []);
  assert.ok(
    f.modelCalls.every(
      (call) => call.materials.length === 1 && [replyA, replyB].includes(call.materials[0].value),
    ),
  );
  assert.equal(f.sent.length, 0);

  f.advance(2000);
  f.linkedEvent('phone-confirm', '我在手机端处理了', { outgoing: true });
  f.linkedEvent('phone-confirm', '我在手机端处理了', { outgoing: true });
  await eventually(async () => (await f.threads('status=resolved', 'outside')).length === 1);
  const phoneDetail = await f.detail(desk[linked.id], 'outside');
  assert.deepEqual(
    phoneDetail.messages.map((row) => row.text),
    [hours, '我在手机端处理了'],
  );
  assert.equal(phoneDetail.whatsapp.draft, null);
  const before = await f.detail(desk[meta.id], 'helper');
  const command = {
    message: '由同事编辑后发出',
    clientId: 'page-reply-1',
    replyTo: before.whatsapp.pendingId,
  };
  assert.equal(
    (await f.api('threads/' + desk[meta.id] + '/reply', { user: 'helper', body: command })).status,
    'accepted',
  );
  assert.equal(
    (await f.api('threads/' + desk[meta.id] + '/reply', { user: 'helper', body: command })).status,
    'accepted',
  );
  assert.deepEqual(
    f.sent.map(({ phone, to, body, target }) => ({ phone, to, body, target })),
    [{ phone: metaPhone, to: customer, body: command.message, target: 'wamid.same-id' }],
  );
  assert.deepEqual(f.mobile, [{ phone: metaPhone, customer, body: command.message }]);
  assert.equal((await f.detail(desk[meta.id])).messages.at(-1).author, 'helper');
  assert.equal(
    (
      await f.request(social + 'threads/' + desk[meta.id] + '/reply', {
        body: { ...command, clientId: 'different-key' },
      })
    ).status,
    409,
  );
});

test('待发任务区分优惠、特例和同步延迟，手机先回或关闭自动时不会重复发送', async (t) => {
  const f = await startWhatsAppFixture({ autoDelayMs: 1000 });
  t.after(f.close);
  const meta = await f.connectMeta();
  const linked = await f.api('whatsapp/baileys', { body: { name: '中国售后' } });
  await f.completeLink(linked.id);
  await f.saveFaq(faqId(1), '09:00–17:00 北美。');
  const project = await f.addProject('北美项目', '热情简洁', [faqId(1)]);
  f.designatePilot(meta.id);
  await f.saveNumber(meta.id, { projectId: project.id, mode: 'auto' });
  const threadId = async (id) => (await f.threads('scope=' + id))[0]?.id;
  const review = async (id, reason) =>
    eventually(async () => {
      const thread = await threadId(id);
      return thread && (await f.detail(thread)).whatsapp.draft?.reason.includes(reason);
    }, reason);
  await f.metaEvent(meta.id, 'm-no-echo', hours);
  await review(meta.id, '近期未收到手机');
  assert.equal(f.sent.length, 0);
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-first-echo', '我已经回复过了', { outgoing: true });
  assert.equal((await f.detail(await threadId(meta.id))).whatsapp.draft, null);
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-safe', hours + '？');
  await eventually(() => f.sent.length === 1, 'Meta 常规自动回复');
  assert.equal(f.sent[0].phone, meta.id);
  assert.equal(f.sent[0].body, '热情简洁 09:00–17:00 北美。');
  assert.equal(f.sent[0].target, 'wamid.m-safe');
  assert.ok(f.modelCalls.some((c) => c.reply === f.sent[0].body && !('writing' in c)));
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-mixed', hours + '是什么？顺便有折扣吗？');
  await eventually(
    async () => (await f.detail(await threadId(meta.id))).whatsapp.draft?.state === 'scheduled',
  );
  assert.equal(f.sent.length, 1);
  f.advance(2000);
  await eventually(() => f.sent.length === 2, '发送转人工提示');
  await review(meta.id, '优惠');
  assert.equal(f.sent.length, 2);
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-close-mixed', '手机处理折扣', { outgoing: true });
  await f.api('threads/' + (await threadId(meta.id)) + '/resume', { body: {} });
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-special', '可以给我加急定制吗？');
  await eventually(
    async () => (await f.detail(await threadId(meta.id))).whatsapp.draft?.state === 'scheduled',
  );
  await f.metaEvent(meta.id, 'm-close', '手机处理商务请求', {
    outgoing: true,
    time: f.now() + 1100,
  });
  assert.equal((await f.detail(await threadId(meta.id))).whatsapp.draft, null);
  f.designatePilot(linked.id);
  await f.saveNumber(linked.id, { projectId: project.id, mode: 'auto' });
  f.advance(2000);
  f.linkedEvent('b-safe', hours + '？');
  const linkedThread = await threadId(linked.id);
  await eventually(
    async () => (await f.detail(linkedThread)).whatsapp.draft?.state === 'scheduled',
  );
  f.linkedEvent('b-echo', '手机已处理', { outgoing: true, time: f.now() + 1100 });
  await eventually(async () => (await f.detail(linkedThread)).whatsapp.draft === null);
  f.advance(2500);
  assert.equal(f.sent.length, 2);
  f.linkedEvent('b-off', hours + '？');
  await eventually(
    async () => (await f.detail(linkedThread)).whatsapp.draft?.state === 'scheduled',
  );
  await f.saveNumber(linked.id, { mode: 'draft' });
  f.advance(2000);
  assert.equal((await f.detail(linkedThread)).whatsapp.draft.state, 'ready');
  assert.equal(f.sent.length, 2);
  const expected = (await f.detail(linkedThread)).whatsapp.pendingId;
  const cmd = { message: '从扫码号码回复', replyTo: expected, clientId: 'baileys-reply-once' };
  assert.ok(
    ['accepted', 'sent'].includes(
      (await f.api('threads/' + linkedThread + '/reply', { body: cmd })).status,
    ),
  );
  await eventually(async () => (await f.detail(linkedThread)).messages.at(-1).text === cmd.message);
  assert.equal(
    (await f.detail(linkedThread)).messages.filter((m) => m.text === cmd.message).length,
    1,
  );
  assert.equal(f.sent.at(-1).phone, linkedNumber);
  assert.deepEqual(f.mobile.at(-1), { phone: linkedNumber, customer, body: cmd.message });
  f.designatePilot(meta.id);
  f.advance(2000);
  await f.metaEvent(meta.id, 'm-delayed', hours, { time: f.now() - 22000 });
  // The provider time is earlier than the last reply; insert a later but still delayed message.
  f.advance(30000);
  await f.metaEvent(meta.id, 'm-delayed-new', hours, { time: f.now() - 16000 });
  await review(meta.id, '同步延迟');
  assert.equal(f.sent.length, 3);
});

test('发送失败可恢复，未知结果以回执或人工核对解除，重试不会再发送', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const a = await f.connectMeta();
  await f.metaEvent(a.id, 'first', hours);
  const [row] = await f.threads();
  const pending = (await f.detail(row.id)).whatsapp.pendingId;
  f.failNext('unknown');
  const command = { message: '待确认回复', clientId: 'unknown-request-1', replyTo: pending };
  const reply = (body) => f.api('threads/' + row.id + '/reply', { body });
  assert.equal((await reply(command)).status, 'unknown');
  assert.equal((await reply(command)).status, 'unknown');
  assert.equal(f.sent.length, 1);
  assert.equal((await f.detail(row.id)).whatsapp.canSend, false);
  const [failed] = f.sent;
  await f.webhook(
    f.event(a.id, {
      statuses: [{ id: failed.id, status: 'delivered', biz_opaque_callback_data: failed.clientId }],
    }),
  );
  assert.equal((await reply(command)).status, 'delivered');
  assert.equal((await f.detail(row.id)).whatsapp.pendingId, null);
  f.advance(2000);
  await f.metaEvent(a.id, 'second', hours);
  f.failNext('failed');
  const details = await f.detail(row.id);
  assert.equal(
    (await reply({ ...command, clientId: 'will-fail-1', replyTo: details.whatsapp.pendingId }))
      .status,
    'failed',
  );
  assert.equal((await f.detail(row.id)).whatsapp.canSend, true);
  assert.equal(
    (await reply({ ...command, clientId: 'will-work-1', replyTo: details.whatsapp.pendingId }))
      .status,
    'accepted',
  );
  assert.equal(f.sent.length, 3);
});

test('扫码通道断开后恢复加密会话，重复回放不会重复入库，解除关联后需重新扫码', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const linked = await f.api('whatsapp/baileys', { body: { name: '扫码恢复' } });
  await f.completeLink(linked.id);
  f.linkedEvent('before-reconnect', hours);
  await eventually(async () => (await f.threads()).length === 1);
  f.sockets.at(-1).socket.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  });
  await eventually(() => f.sockets.length === 2, '使用已保存凭据重连');
  assert.deepEqual(f.sockets[1].auth.creds, f.sockets[0].auth.creds);
  await f.completeLink(linked.id);
  f.linkedEvent('before-reconnect', hours, { history: true });
  f.advance(2000);
  f.linkedEvent('after-reconnect', '重连后的手机回复', { outgoing: true });
  await eventually(async () => (await f.threads('status=resolved')).length === 1);
  const [thread] = await f.threads();
  assert.deepEqual(
    (await f.detail(thread.id)).messages.map((msg) => msg.text),
    [hours, '重连后的手机回复'],
  );
  f.sockets.at(-1).socket.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  });
  await eventually(async () => !(await f.detail(thread.id)).whatsapp.canSend);
  assert.match((await f.detail(thread.id)).whatsapp.issue, /重新扫码/);
  const db = new DatabaseSync(join(f.path, 'outreach.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) n FROM wa_baileys_auth').get().n, 0);
  db.close();
});

test('素材冲突和待发期间资料变化转待人工确认，自动回复不使用旧依据', async (t) => {
  const f = await startWhatsAppFixture({ autoDelayMs: 1500 });
  t.after(f.close);
  const number = await f.connectMeta(unboundPhone);
  await f.saveFaq(faqId(1), '周一至周五，09:00–17:00。');
  const project = await f.addProject('资料变动检查', '', [faqId(1)]);
  f.designatePilot(number.id);
  await f.saveNumber(number.id, { projectId: project.id, mode: 'auto' });
  await f.metaEvent(number.id, 'before-material-update', hours);
  const [thread] = await f.threads();
  await eventually(async () => (await f.detail(thread.id)).whatsapp.draft?.state === 'scheduled');
  await f.saveFaq(faqId(1), '周一至周五，10:00–18:00。', 1);
  f.advance(2000);
  await eventually(async () =>
    (await f.detail(thread.id)).whatsapp.draft?.reason.includes('素材或会话已更新'),
  );
  assert.equal(f.sent.length, 0);
  await f.saveFaq(faqId(2), '营业时间为全天。冲突样本');
  await f.api('projects', { body: { ...project, materialIds: [faqId(1), faqId(2)] } });
  await f.metaEvent(number.id, 'source-conflict', hours);
  await eventually(async () =>
    (await f.detail(thread.id)).whatsapp.draft?.reason.includes('存在冲突'),
  );
  assert.equal(f.sent.length, 0);
});

test('断开两种收件箱后停止收发并保留会话，重新连接原收件箱，从同一 WABA 读取的另一号码仍可收信', async (t) => {
  const f = await startWhatsAppFixture({ autoDelayMs: 2500 });
  t.after(f.close);
  const meta = await f.connectMeta();
  const sibling = await f.connectMeta(unboundPhone);
  const linked = await f.api('whatsapp/baileys', { body: { name: '扫码售后' } });
  await f.completeLink(linked.id);
  await f.saveFaq(faqId(1), '周一 09:00–17:00');
  const project = await f.addProject('售后', '', [faqId(1)]);
  f.designatePilot(linked.id);
  await f.saveNumber(linked.id, { projectId: project.id, mode: 'auto' });
  await f.metaEvent(meta.id, 'meta-before-unlink', hours);
  f.linkedEvent('baileys-before-unlink', hours);
  await eventually(async () => (await f.threads()).length === 2);
  const [beforeMeta] = await f.threads('scope=' + meta.id);
  const [beforeLinked] = await f.threads('scope=' + linked.id);
  await eventually(
    async () => (await f.detail(beforeLinked.id)).whatsapp.draft?.state === 'scheduled',
  );
  const account = (await f.inboxes()).find((row) => row.id === linked.id);
  const disconnect = (id, version, user = 'owner') =>
    f.request(social + 'inboxes/' + id + '/disconnect', {
      user,
      body: { version },
    });
  assert.equal((await disconnect(linked.id, account.version, 'helper')).status, 403);
  assert.equal((await disconnect(linked.id, account.version - 1)).status, 409);
  assert.equal((await disconnect(linked.id, account.version)).status, 200);
  assert.equal((await disconnect(linked.id, account.version)).status, 200);
  assert.equal((await disconnect(meta.id, meta.version)).status, 200);
  assert.equal(f.sockets[0].socket.loggedOut, true);
  const cloudOpsBefore = f.graphCalls.length;
  f.advance(5000);
  await f.metaEvent(meta.id, 'meta-while-unlinked', '断开后云端来信');
  await f.metaEvent(sibling.id, 'meta-sibling', '同 WABA 另一号码的来信');
  f.linkedEvent('baileys-while-unlinked', '断开后扫码来信');
  assert.equal(f.graphCalls.length, cloudOpsBefore);
  const result = (await f.inboxes()).filter((row) => [linked.id, meta.id].includes(row.id));
  assert.ok(result.every((row) => row.status === 'disconnected' && row.mode === 'draft'));
  for (const thread of [beforeLinked, beforeMeta]) {
    const history = await f.detail(thread.id);
    assert.deepEqual(
      history.messages.map((item) => item.text),
      [hours],
    );
    assert.equal(history.whatsapp.canSend, false);
    assert.equal(
      (
        await f.request(social + 'threads/' + thread.id + '/reply', {
          body: {
            message: '尝试在断开后发送',
            clientId: 'disconnect-' + thread.id,
            replyTo: history.whatsapp.pendingId,
          },
        })
      ).status,
      409,
    );
  }
  assert.equal(
    (await f.threads('scope=' + sibling.id))[0].messages[0].text,
    '同 WABA 另一号码的来信',
  );
  assert.equal(f.sent.length, 0);
  const db = new DatabaseSync(join(f.path, 'outreach.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT secret FROM wa_numbers WHERE id=?').get(meta.id).secret, '');
  assert.equal(
    db.prepare('SELECT count(*) n FROM wa_baileys_auth WHERE phone=?').get(linked.id).n,
    0,
  );
  db.close();

  const restored = await f.connectMeta(
    meta.id,
    result.find((row) => row.id === meta.id),
  );
  assert.equal(restored.status, 'connected');
  await f.api('whatsapp/baileys/' + linked.id, { body: {} });
  await f.completeLink(linked.id);
  await f.metaEvent(meta.id, 'meta-reconnected', '云端恢复后收到');
  f.linkedEvent('baileys-reconnected', '扫码恢复后收到');
  await eventually(async () => (await f.detail(beforeLinked.id)).messages.length === 2);
  assert.equal((await f.detail(beforeMeta.id)).messages.at(-1).text, '云端恢复后收到');
  assert.equal((await f.detail(beforeLinked.id)).messages.at(-1).text, '扫码恢复后收到');
});

test('按项目、权限和关键字在 SQLite 过滤后分页，代表规模下检查 HTTP 读路径', async (t) => {
  const fixture = await startWhatsAppFixture();
  const store = new WhatsAppStore(join(fixture.path, 'outreach.sqlite'));
  t.after(async () => {
    store.db.close();
    await fixture.close();
  });
  const id = store.saveProject({
    name: '项目甲',
    instruction: '',
    materialIds: [],
    members: ['helper'],
  });
  const numbers = store.db
    .prepare(`INSERT INTO wa_numbers(id,waba,display,name,secret,coexistence,project)
    VALUES(?,'100',?,?,'',0,?)`);
  numbers.run('1001', '+12025550101', '甲', id);
  numbers.run('1002', '+12025550102', '未绑定', null);
  const insert = store.db
    .prepare(`INSERT INTO wa_threads(phone,customer,bsuid,name,activity,snippet)
    VALUES(?,?,'',?,?,?)`);
  store.atomic(() => {
    for (let n = 0; n < 1260; n++)
      insert.run(n % 2 ? '1001' : '1002', String(n), '客户 ' + n, Date.now() + n, '关键词 ' + n);
  });
  const user = { name: 'helper', admin: false };
  const options = { scope: 'all', project: id, status: 'all', q: '', offset: 0, settings: false };
  const expected = Array.from({ length: 630 }, (_, i) => 1259 - i * 2).map((n) => '客户 ' + n);
  const names = [];
  const elapsed = [];
  let bytes = 0;
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    const page = await fixture.api('workspace?project=' + id + '&offset=' + i * 30, {
      user: 'helper',
    });
    elapsed.push(performance.now() - start);
    assert.equal(page.total, 630);
    assert.equal(page.more, i < 20);
    assert.equal(page.inboxes.length, 1);
    names.push(...page.conversations.map((c) => c.name));
    bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(page)));
  }
  assert.deepEqual(names, expected);
  assert.equal(store.workspace(user, { ...options, q: '关键词 1259' }).total, 1);
  assert.equal(store.workspace(user, { ...options, project: 'unbound' }).total, 0);
  assert.equal(fixture.graphCalls.length, 0);
  assert.ok(
    store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM wa_threads
    WHERE phone='1001' ORDER BY activity DESC,id DESC LIMIT 30`,
      )
      .all()
      .some((p) => p.detail.includes('wa_threads_number')),
  );
  const first = elapsed[0];
  elapsed.sort((a, b) => a - b);
  t.diagnostic(
    `1260 段会话、21 页，首次 ${first.toFixed(2)} ms，中位 ${elapsed[10].toFixed(2)} ms，最慢 ${elapsed.at(-1).toFixed(2)} ms，最大响应 ${bytes} 字节`,
  );
});

test('扫码号的附件按会话读取，号码断开后仍能查看，撤回后不可访问', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const linked = await f.api('whatsapp/baileys', { body: { name: '售后' } });
  await f.completeLink(linked.id);
  f.linkedEvent('media-pic', '', {
    content: {
      imageMessage: {
        mimetype: 'image/jpeg',
        directPath: '/photo',
        mediaKey: Buffer.alloc(32),
        caption: '色样',
      },
    },
  });
  f.linkedEvent('media-text', '普通文字', { address: '12025550126@s.whatsapp.net' });
  await eventually(async () => (await f.threads()).length === 2);
  const rows = await f.threads();
  const a = rows.find((v) => v.handle === '+' + customer),
    b = rows.find((v) => v !== a);
  const detail = await f.detail(a.id);
  assert.equal(detail.whatsapp.canSend, true);
  assert.equal(detail.messages[0].text, '图片 · 色样');
  await eventually(async () => (await f.detail(a.id)).messages[0].media?.state === 'ready');
  const { media } = (await f.detail(a.id)).messages[0];
  const url = (id) => social + 'threads/' + id + '/media/' + media.id;
  assert.equal((await f.request(url(a.id), { user: 'outside' })).status, 404);
  assert.equal((await f.request(url(b.id))).status, 404);
  assert.equal((await f.detail(b.id)).messages[0].media, undefined);
  const range = await f.request(url(a.id), { headers: { Range: 'bytes=1-3' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'hot');
  const [account] = await f.inboxes();
  await f.api('inboxes/' + linked.id + '/disconnect', { body: { version: account.version } });
  for (const row of rows) assert.match((await f.detail(row.id)).whatsapp.issue, /号码已断开连接/);
  assert.equal(await (await f.request(url(a.id))).text(), 'photo');
  await f.api('whatsapp/baileys/' + linked.id, { body: {} });
  await f.completeLink(linked.id);
  f.linkedEvent('media-withdraw', '', {
    content: { protocolMessage: { type: 0, key: { id: 'media-pic' } } },
  });
  await eventually(async () => (await f.request(url(a.id))).status === 404);
  assert.equal((await f.detail(a.id)).messages[0].media, undefined);
});

test('旧图片用同会话的下一条消息请求历史，补回原件不重复入库，一次性图片不保存', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const linked = await f.api('whatsapp/baileys', { body: { name: '色样咨询' } });
  await f.completeLink(linked.id);
  f.linkedEvent('photo-old', '', { content: { imageMessage: { caption: '色样' } } });
  f.linkedEvent('photo-after', '请按这张图配色');
  const part = { directPath: '/photo', mediaKey: Buffer.alloc(32), mimetype: 'image/jpeg' };
  f.linkedEvent('photo-once', '', { content: { imageMessage: { ...part, viewOnce: true } } });
  await eventually(async () => (await f.threads()).length === 1);
  const [thread] = await f.threads();
  const messages = async () => (await f.detail(thread.id)).messages;
  const [old, , once] = await messages();
  assert.equal(old.media.state, 'missing');
  assert.equal(once.media, undefined);
  await f.api('threads/' + thread.id + '/history', { body: { attachment: old.media.id } });
  assert.equal(f.historyRequests[0].key.id, 'photo-after');
  const packet = {
    ...f.packet('photo-old', '', false, f.now()),
    message: { imageMessage: { ...part, caption: '色样' } },
  };
  f.sockets.at(-1).socket.ev.emit('messaging-history.set', { messages: [packet, packet] });
  await eventually(async () => (await messages())[0].media.state === 'ready');
  assert.equal((await messages()).length, 3);
  assert.equal((await messages())[0].text, '图片 · 色样');
  assert.equal(f.sent.length, 0);
});

test('Meta 只下载本号码的媒体，历史重放补回原件，失败后可重试', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  await f.connectMeta();
  const receive = async (id, field) =>
    assert.equal(
      (
        await f.webhook(
          f.event(metaPhone, {
            messages: [
              {
                id: 'wamid.' + id,
                from: customer,
                timestamp: Math.floor(f.now() / 1000),
                type: 'document',
                document: field,
              },
            ],
          }),
        )
      ).status,
      200,
    );
  await receive('paper', { caption: '规格表' });
  const [thread] = await f.threads();
  const messages = async () => (await f.detail(thread.id)).messages;
  assert.equal((await messages())[0].media.state, 'missing');
  const field = { id: '66221', mime_type: 'text/plain', filename: '规格表.txt', caption: '规格表' };
  await receive('paper', field);
  await eventually(async () => (await messages())[0].media?.state === 'failed');
  const url = 'threads/' + thread.id + '/media/' + (await messages())[0].media.id;
  f.mediaFiles.set('/66221', Buffer.from('蓝色 100cm'));
  await f.api(url + '/retry', { body: {} });
  await eventually(async () => (await messages())[0].media.state === 'ready');
  await receive('paper', field);
  assert.equal((await messages()).length, 1);
  assert.equal((await messages())[0].text, '文件 · 规格表');
  f.mediaFiles.clear();
  const calls = f.graphCalls.length;
  assert.equal((await f.api(url + '/preview', { body: {} })).text, '蓝色 100cm');
  const res = await f.request(social + url + '?download=1');
  assert.match(res.headers.get('content-disposition'), /^attachment/);
  assert.equal(await res.text(), '蓝色 100cm');
  assert.equal(f.graphCalls.length, calls);
  assert.doesNotMatch(JSON.stringify(await messages()), /66221|lookaside|mediaKey/);
  await receive('private', { ...field, view_once: true });
  assert.equal((await messages())[1].media, undefined);
});
test('管理员可删除未绑号码的 WhatsApp 项目，保留绑定项目和已有会话', async (t) => {
  const f = await startWhatsAppFixture();
  t.after(f.close);
  const unused = await f.addProject('待删除', '', []);
  const retained = await f.addProject('在用项目', '', []);
  const number = await f.connectMeta();
  await f.saveNumber(number.id, { projectId: retained.id });
  assert.equal((await f.metaEvent(number.id, 'keep-history', '请问营业时间？')).status, 200);
  await eventually(async () => (await f.threads()).length === 1);
  const [before] = await f.threads();
  const remove = (project, user = 'owner', version = project.version) =>
    f.request(social + 'projects/' + project.id + '/delete', { user, body: { version } });
  assert.equal((await remove(unused, 'helper')).status, 403);
  assert.equal((await remove(retained)).status, 409);
  const [settings] = await f.inboxes();
  assert.equal(
    (
      await f.request(social + 'inboxes/' + number.id, {
        body: { ...settings, projectId: { id: retained.id } },
      })
    ).status,
    400,
  );
  assert.equal((await remove(unused, 'owner', unused.version + 1)).status, 409);
  assert.equal((await remove(unused)).status, 200);
  const after = await f.api('workspace?settings=1');
  assert.deepEqual(after.projects, [retained]);
  const [thread, ...otherThreads] = await f.threads();
  assert.deepEqual(otherThreads, []);
  assert.equal(thread.id, before.id);
  assert.deepEqual(thread.messages, before.messages);
  assert.equal(after.inboxes.find((item) => item.id === number.id).projectId, retained.id);
  assert.equal((await remove(unused)).status, 404);

  const following = await f.addProject('后续项目', '', []);
  assert.notEqual(following.id, unused.id);
  assert.deepEqual(
    (await f.api('workspace?settings=1', { user: 'helper' })).projects.map(({ id }) => id).sort(),
    [retained.id, following.id].sort(),
  );
  await f.saveNumber(number.id, { projectId: following.id });
  assert.equal((await remove(retained)).status, 200);
  const surviving = await f.api('workspace?settings=1');
  assert.deepEqual(surviving.projects, [following]);
  assert.equal(surviving.inboxes.find((item) => item.id === number.id).projectId, following.id);
  assert.deepEqual((await f.threads('', 'helper'))[0].messages, before.messages);
  const db = new DatabaseSync(join(f.path, 'outreach.sqlite'));
  try {
    assert.equal(
      db.prepare('SELECT 1 FROM wa_members WHERE project IN (?,?)').get(unused.id, retained.id),
      undefined,
    );
  } finally {
    db.close();
  }
});

test('Meta Webhook 验证令牌至少 9 位才视为已配置', () => {
  const base = {
    SOCIAL_WHATSAPP_APP_ID: '90001',
    SOCIAL_WHATSAPP_APP_SECRET: 'fixture-secret',
  };
  assert.equal(metaAvailable({ ...base, SOCIAL_WHATSAPP_WEBHOOK_TOKEN: '123456789' }), true);
  assert.equal(metaAvailable({ ...base, SOCIAL_WHATSAPP_WEBHOOK_TOKEN: '12345678' }), false);
});

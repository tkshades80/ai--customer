import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { OutreachService } from '../server/outreach-service.mjs';
import { startTradeDocumentFixture, tradeUsers } from './helpers/trade-document-fixture.mjs';
import { signalUrls, trackingEnv } from './helpers/mail-return-fixture.mjs';

const path = '/api/v1/connections/mail-tracking';
const flowPath = '/api/v1/outreach/mail-return';
const firstOrigin = trackingEnv.EMAIL_TRACKING_BASE_URL;
const secondOrigin = 'https://return-secondary.example';
const target = 'https://vendor-verify.example/inspection?exact=1&qa=view';
const northTo = 'receive-north@controlled.example';
const southTo = 'receive-south@controlled.example';
const addedTo = 'receive-added@controlled.example';
const connected = 'SL01@connected.example';
const senders = [
  { id: 'north', email: 'sales-north@approved.example', configured: true, smtpStatus: 'connected' },
  { id: 'south', email: 'sales-south@approved.example', configured: true, smtpStatus: 'connected' },
  {
    id: 'paused',
    email: 'sales-paused@approved.example',
    configured: true,
    smtpStatus: 'connected',
    paused: true,
  },
];
const browserPath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].find((item) => item && existsSync(item));

async function harness(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mail-tracking-admin-'));
  const setup = {
    ...trackingEnv,
    CONNECTIONS_PATH: join(dir, 'connections.json'),
    EMAIL_TRACKING_PUBLIC_ORIGINS: [firstOrigin, secondOrigin].join(','),
    EMAIL_TRACKING_TEST_RECIPIENTS: [northTo, southTo, senders[0].email].join(','),
    EMAIL_TRACKING_TEST_TARGET: target,
    ...env,
  };
  const deliveries = [];
  const accounts = [...senders, { id: 'connected', email: connected, paused: true }];
  let fault = '';
  let now = Date.now();
  let service;
  const boxes = {
    list: () => accounts,
    get: (id) => accounts.find((item) => item.id === id),
    send: async (mailbox, payload, { beforeSend }) => {
      if (fault === 'before') throw new Error('fixture: does not submit');
      beforeSend();
      deliveries.push({ mailbox, ...payload });
      if (fault === 'after') throw new Error('fixture: result lost');
      if (fault === 'rejected') return { accepted: [], rejected: [payload.to] };
      return { accepted: [payload.to], messageId: payload.messageId };
    },
  };
  const start = () =>
    startTradeDocumentFixture({
      env: setup,
      publicMailReturn: true,
      outreachServiceFactory: () =>
        (service = new OutreachService({
          path: join(dir, 'outreach.sqlite'),
          getEnv: () => setup,
          mailboxes: boxes,
          now: () => now,
          getScope: () => 'tracking-admin-fixture',
        })),
    });
  let fixture = await start();
  t.after(async () => {
    await fixture.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  const settings = (actor = 'admin') => fixture.request(actor, path);
  const send = (mailboxId, recipient, requestId = randomUUID(), actor = 'admin') =>
    fixture.request(actor, path + '/test', 'POST', { mailboxId, recipient, requestId });
  const change = (body, actor = 'admin') => fixture.request(actor, path, 'PUT', body);
  const saveRecipients = (recipients, recipientVersion, actor = 'admin') =>
    fixture.request(actor, path + '/recipients', 'PUT', { recipients, recipientVersion });
  const callback = (url, method = 'GET') =>
    fetch(fixture.origin + url.pathname + url.search, {
      method,
      redirect: 'manual',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
  return {
    get fixture() {
      return fixture;
    },
    get service() {
      return service;
    },
    async restart() {
      await fixture.close();
      fixture = await start();
    },
    setup,
    settings,
    send,
    change,
    saveRecipients,
    accounts,
    deliveries,
    callback,
    fault: (value) => {
      fault = value;
    },
    advance: (ms) => {
      now += ms;
    },
  };
}

test('受控收件地址校验、写入冲突、邮箱状态变化和重启后空列表', async (t) => {
  const h = await harness(t, {
    EMAIL_TRACKING_TEST_RECIPIENTS: [northTo, southTo, connected].join(','),
  });
  assert.deepEqual((await h.settings()).value.recipients, [northTo, southTo]);
  assert.equal((await h.saveRecipients([addedTo], 0, 'writer')).status, 403);
  const forged = await fetch(h.fixture.origin + path + '/recipients', {
    method: 'PUT',
    headers: { 'X-ShadeFlow-User': 'admin', 'X-ShadeFlow-Gateway': 'forged' },
  });
  assert.equal(forged.status, 401);
  for (const [addresses, message] of [
    [[1], /第 1 个邮箱地址格式不正确/],
    [[northTo, 'a..b@controlled.example'], /第 2 个邮箱地址格式不正确/],
    [[northTo, northTo.toUpperCase()], /已在受控收件地址列表中/],
    [[connected], /已接入邮件中心/],
  ]) {
    const result = await h.saveRecipients(addresses, 0);
    assert.equal(result.status, 400);
    assert.match(result.value.error, message);
  }
  assert.equal((await h.send('north', connected)).status, 400);
  const saved = await h.saveRecipients([' ' + addedTo.toUpperCase() + ' ', southTo], 0);
  assert.deepEqual(saved.value, { recipientVersion: 1, recipients: [addedTo, southTo] });
  assert.equal((await h.saveRecipients([northTo], 0)).status, 409);
  assert.deepEqual((await h.settings()).value.recipients, [addedTo, southTo]);
  assert.equal((await h.send('north', northTo)).status, 400);
  for (const [sender, recipient] of [
    ['north', addedTo],
    ['south', southTo],
  ]) {
    const attempt = await h.send(sender, recipient);
    assert.equal(attempt.value.state, 'waiting');
    const [open, click] = signals(h.deliveries.at(-1));
    assert.equal((await h.callback(open)).status, 200);
    assert.equal((await h.callback(click)).headers.get('location'), target);
    const { verification } = (await h.settings()).value;
    assert.deepEqual(
      [verification.id, verification.recipient, verification.opened, verification.clicked],
      [attempt.value.id, recipient, 1, 1],
    );
  }
  assert.deepEqual(
    h.deliveries.map(({ to }) => to),
    [addedTo, southTo],
  );
  const settings = (await h.settings()).value;
  assert.equal(
    (await h.change({ version: settings.version, origin: firstOrigin, enabled: true })).status,
    200,
  );
  await h.restart();
  assert.deepEqual((await h.settings()).value.recipients, [addedTo, southTo]);
  h.accounts.push({ id: 'newly-connected', email: addedTo.toUpperCase() });
  assert.deepEqual((await h.settings()).value.recipients, [southTo]);
  assert.equal((await h.send('north', addedTo)).status, 400);
  assert.equal((await h.saveRecipients([], 1)).status, 200);
  await h.restart();
  const empty = (await h.settings()).value;
  assert.deepEqual(empty.recipients, []);
  assert.equal(empty.recipientVersion, 2);
  assert.equal(empty.enabled, true);
  assert.equal((await h.send('south', southTo)).status, 400);
  assert.deepEqual(h.fixture.unexpected, []);
});

function signals(delivery, origin = firstOrigin) {
  if (origin === firstOrigin)
    return ['open', 'click'].map((kind) => signalUrls(delivery.html, kind)[0]);
  return [...delivery.html.matchAll(/(?:src|href)="([^"]+)"/gu)]
    .map(([, url]) => new URL(url.replaceAll('&amp;', '&')))
    .filter((url) => url.origin === origin)
    .reverse();
}

test('管理员持久化回流设置并验证受控邮件，批准范围、重复提交和历史密钥按证据处理', async (t) => {
  const h = await harness(t);
  let state = (await h.settings()).value;
  assert.equal(state.source, 'environment');
  assert.equal(state.keySource, 'environment');
  assert.equal(state.enabled, true);
  assert.equal(state.verification, null);
  assert.deepEqual(state.recipients, [northTo, southTo]);
  assert.deepEqual(
    state.senders.map(({ id }) => id),
    ['north', 'south'],
  );
  assert.equal((await h.settings('writer')).status, 403);
  assert.equal(
    (await h.change({ version: 0, origin: firstOrigin, enabled: false }, 'writer')).status,
    403,
  );
  assert.equal((await h.send('north', northTo, randomUUID(), 'writer')).status, 403);
  assert.equal(
    (
      await fetch(h.fixture.origin + path, {
        headers: { 'X-ShadeFlow-User': 'admin', 'X-ShadeFlow-Gateway': 'forged' },
      })
    ).status,
    401,
  );
  for (const origin of [
    'http://return-fixture.example',
    'https://localhost',
    'https://127.0.0.1',
    'https://return-fixture.example/unsafe',
    'https://user@retirement.example',
    'https://unapproved.example',
  ]) {
    assert.equal((await h.change({ version: 0, origin, enabled: true })).status, 400);
  }
  for (const [mailbox, address] of [
    ['north', 'unlisted@other.example'],
    ['paused', northTo],
    ['north', northTo + '\\r\\nBcc: unlisted@other.example'],
    ['south', senders[0].email],
  ]) {
    assert.equal((await h.send(mailbox, address)).status, 400);
  }
  assert.equal(h.deliveries.length, 0);

  const aId = randomUUID();
  const a = (await h.send('north', northTo, aId)).value;
  assert.equal((await h.send('north', northTo, aId)).value.id, a.id);
  assert.equal((await h.send('south', southTo, aId)).status, 409);
  const b = (await h.send('south', southTo)).value;
  assert.equal(h.deliveries.length, 2);
  assert.notEqual(a.number, b.number);
  for (const outcome of [a, b]) assert.equal(outcome.state, 'waiting');
  const [openA, clickA] = signals(h.deliveries[0]);
  const [openB, clickB] = signals(h.deliveries[1]);
  const invalid = new URL(clickA);
  invalid.searchParams.set('u', Buffer.from('https://wrong.example/').toString('base64url'));
  assert.equal((await h.callback(invalid)).status, 404);
  invalid.searchParams.set('t', openB.searchParams.get('t'));
  assert.equal((await h.callback(invalid)).status, 404);
  assert.equal((await h.callback(openA, 'POST')).status, 405);
  const forged = new URL(clickA);
  forged.searchParams.set('s', '00'.repeat(32));
  assert.equal((await h.callback(forged)).status, 404);

  assert.equal((await h.callback(openB)).headers.get('content-type'), 'image/gif');
  assert.equal((await h.settings()).value.verification.state, 'waiting');
  assert.equal((await h.callback(clickB)).headers.get('location'), target);
  state = (await h.settings()).value;
  assert.equal(state.verification.state, 'verified');
  assert.equal(state.verification.id, b.id);
  assert.equal(state.verification.opened, 1);
  assert.equal(state.verification.clicked, 1);
  assert.equal((await h.fixture.request('writer', flowPath + '?kind=verification')).status, 403);
  assert.equal(
    (await h.fixture.request('writer', flowPath + '/detail?id=verification:' + b.id)).status,
    403,
  );
  const verificationRows = async (params = '') =>
    (await h.fixture.request('admin', flowPath + '?kind=verification' + params)).value;
  assert.equal((await verificationRows('&signal=awaiting')).items[0].id, 'verification:' + a.id);
  const detail = (
    await h.fixture.request(
      'admin',
      flowPath + '/detail?id=verification:' + b.id + '&mailboxId=south',
    )
  ).value;
  assert.equal(detail.bodyText.includes(b.number), true);
  assert.deepEqual(detail.events.map(({ kind }) => kind).sort(), ['click', 'open', 'sent']);
  assert.equal(detail.events.find(({ kind }) => kind === 'click').target, target);
  assert.equal(
    (
      await h.fixture.request(
        'admin',
        flowPath + '/detail?id=verification:' + b.id + '&mailboxId=north',
      )
    ).status,
    404,
  );
  assert.equal((await h.fixture.request('admin', flowPath)).value.total, 0);
  assert.equal(
    (await h.fixture.request('admin', '/api/v1/overview')).value.operations.results.mail.count,
    0,
  );
  assert.equal(h.service.db.prepare('SELECT count(*) n FROM outreach_followups').get().n, 0);
  assert.equal(h.service.db.prepare('SELECT count(*) n FROM mail_reply_operations').get().n, 0);
  const delivery = h.deliveries[1];
  assert.equal(
    h.service.conversations.putMessage(senders[1], {
      source: 'imap',
      direction: 'outbound',
      from: senders[1].email,
      to: southTo,
      messageId: delivery.messageId,
      occurredAt: new Date().toISOString(),
      bodyHtml: delivery.html,
    }),
    0,
  );
  assert.equal(h.service.conversations.list().total, 0);

  h.fault('before');
  const failure = (await h.send('north', southTo)).value;
  assert.equal(failure.state, 'failed');
  assert.match(failure.note, /邮件未提交/);
  assert.equal(h.deliveries.length, 2);
  h.fault('');
  assert.equal((await h.send('north', southTo)).value.state, 'waiting');
  assert.equal(h.deliveries.length, 3);
  h.fault('after');
  const uncertainKey = randomUUID();
  const unknown = (await h.send('south', northTo, uncertainKey)).value;
  assert.equal(unknown.state, 'unknown');
  h.fault('');
  assert.equal((await h.send('south', northTo, uncertainKey)).value.id, unknown.id);
  assert.equal((await h.send('south', northTo)).status, 409);
  assert.equal(h.deliveries.length, 4);
  h.fault('rejected');
  const rejected = (await h.send('north', southTo)).value;
  assert.match(rejected.note, /明确拒收/);
  assert.equal(rejected.state, 'failed');
  h.fault('');

  assert.equal((await h.change({ version: 0, origin: secondOrigin, enabled: true })).status, 409);
  h.advance(16 * 60000);
  assert.equal((await h.send('north', northTo, aId)).value.state, 'no_signal');
  const disabled = (
    await h.change({ version: 0, origin: firstOrigin, enabled: false, generateKey: true })
  ).value;
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.requested, false);
  assert.equal(disabled.source, 'workspace');
  assert.equal(disabled.keySource, 'workspace');
  assert.equal(disabled.keyRetirements.length, 1);
  const saved = readFileSync(h.setup.CONNECTIONS_PATH, 'utf8');
  assert.equal(saved.includes(trackingEnv.EMAIL_TRACKING_SECRET), false);
  assert.equal(JSON.stringify(disabled).includes('credential'), false);
  assert.ok(
    !JSON.stringify((await h.fixture.request('admin', '/api/v1/connections')).value).includes(
      'mailTracking',
    ),
  );
  const parsed = JSON.parse(saved);
  assert.equal(typeof parsed.mailTracking.active.credential, 'string');
  assert.equal(typeof parsed.mailTracking.retiredKeys[0].protected.credential, 'string');
  assert.equal((await h.send('north', northTo)).status, 409);
  const untracked = {
    to: northTo,
    expectedAccount: senders[0].email,
    messageId: '<disabled@approved.example>',
    text: 'untracked',
  };
  assert.equal(
    h.service.mailReturnFlow.outbound('first', 'disabled', 'north', untracked),
    untracked,
  );
  assert.equal((await h.callback(openA)).status, 200);
  assert.equal(
    (
      await h.fixture.request('admin', '/api/v1/connections', 'PUT', {
        values: { MATERIAL_DEEPSEEK_API_KEY: 'unrelated-fixture-config' },
      })
    ).status,
    200,
  );
  await h.restart();
  state = (await h.settings()).value;
  assert.equal(state.version, 1);
  assert.equal(state.enabled, false);
  assert.equal((await h.callback(clickA)).headers.get('location'), target);
  assert.equal((await h.send('south', northTo, uncertainKey)).value.state, 'unknown');
  assert.equal(
    (await h.fixture.request('admin', flowPath + '/detail?id=verification:' + unknown.id)).status,
    404,
  );
  const [openUnknown, clickUnknown] = signals(
    h.deliveries.find(({ subject }) => subject === unknown.subject),
  );
  assert.equal((await h.callback(openUnknown)).status, 200);
  assert.equal((await h.send('south', northTo, uncertainKey)).value.state, 'unknown');
  assert.equal((await h.callback(clickUnknown)).headers.get('location'), target);
  const proven = (await h.send('south', northTo, uncertainKey)).value;
  assert.equal(proven.state, 'verified');
  assert.match(proven.to, /kind=verification/);
  const proof = await h.fixture.request(
    'admin',
    flowPath + '/detail?id=verification:' + unknown.id,
  );
  assert.equal(proof.status, 200);
  assert.deepEqual(proof.value.events.map(({ kind }) => kind).sort(), ['click', 'open', 'sent']);

  const relocated = await h.change({
    version: 1,
    origin: secondOrigin,
    enabled: true,
    retainPreviousOrigin: true,
  });
  assert.equal(relocated.status, 200);
  assert.equal(relocated.value.retiring[0].origin, firstOrigin);
  assert.equal(relocated.value.retiring[0].routed, true);
  assert.equal((await h.change({ version: 1, origin: firstOrigin, enabled: false })).status, 409);
  const next = (await h.send('north', northTo)).value;
  assert.equal(next.state, 'waiting');
  const [nextOpen, nextClick] = signals(h.deliveries.at(-1), secondOrigin);
  assert.equal(nextOpen.pathname, '/api/v1/mail-return/open.gif');
  assert.equal((await h.callback(nextOpen)).status, 200);
  assert.equal((await h.callback(nextClick)).headers.get('location'), target);
  assert.equal((await h.settings()).value.verification.number, next.number);
  h.setup.EMAIL_TRACKING_PUBLIC_ORIGINS = secondOrigin;
  h.setup.EMAIL_TRACKING_BASE_URL = secondOrigin;
  await h.restart();
  state = (await h.settings()).value;
  assert.equal(state.retentionMissing, true);
  assert.equal(state.enabled, false);
  assert.equal((await h.send('north', northTo)).status, 409);
  h.setup.EMAIL_TRACKING_PUBLIC_ORIGINS = firstOrigin + ',' + secondOrigin;
  await h.restart();
  assert.equal((await h.settings()).value.enabled, true);
  h.advance(30 * 86400000);
  assert.equal((await h.callback(clickA)).status, 404);
  assert.equal((await h.callback(nextClick)).headers.get('location'), target);
  assert.equal((await h.settings()).value.keyRetirements.length, 0);
  assert.equal((await h.settings()).value.retiring.length, 0);
  assert.deepEqual(h.fixture.unexpected, []);
  const measures = [];
  for (let i = 0; i < 11; i++) {
    const begin = performance.now();
    assert.equal((await h.settings()).value.enabled, true);
    measures.push(performance.now() - begin);
  }
  measures.sort((a, b) => a - b);
  t.diagnostic(
    '追踪配置读回 HTTP 中位 ' +
      measures[5].toFixed(1) +
      ' ms，最慢 ' +
      measures.at(-1).toFixed(1) +
      ' ms',
  );
});

test(
  '桌面和手机从 API 连接管理地址、发出两封受控验证并回看原文',
  {
    skip: !browserPath || !existsSync('dist/index.html'),
    timeout: 70000,
  },
  async (t) => {
    const h = await harness(t, { EMAIL_TRACKING_ENABLED: '0', EMAIL_TRACKING_SECRET: '' });
    const browser = await chromium.launch({ executablePath: browserPath });
    t.after(() => browser.close());
    for (const [width, box, recipient] of [
      [1440, 'north', addedTo],
      [390, 'south', southTo],
    ]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: width === 390,
        hasTouch: width === 390,
        httpCredentials: { username: 'admin', password: tradeUsers.admin },
      });
      page.setDefaultTimeout(10000);
      await page.goto(h.fixture.origin);
      if (width === 390) await page.getByRole('button', { name: '展开导航' }).click();
      await page
        .getByRole('navigation', { name: '主导航', exact: true })
        .getByRole('link', { name: 'API 连接', exact: true })
        .click();
      await page.getByRole('button', { name: '邮件回流', exact: true }).click();
      const addressSelect = page.getByLabel('受控收件地址', { exact: true });
      const manage = page.getByRole('button', { name: '管理收件地址', exact: true });
      const editor = page.getByRole('dialog', { name: '管理收件地址' });
      const email = editor.getByRole('textbox', { name: '测试邮箱', exact: true });
      const saveAddresses = editor.getByRole('button', { name: '保存收件地址' });
      const add = async (address) => {
        await email.fill(address);
        await editor.getByRole('button', { name: '添加', exact: true }).click();
      };
      const remove = (address) => editor.getByRole('button', { name: '移除 ' + address }).click();
      const values = () =>
        addressSelect.locator('option').evaluateAll((rows) => rows.map((row) => row.value));
      if (width === 1440) {
        await manage.click();
        await add(northTo.toUpperCase());
        await editor.getByRole('alert').filter({ hasText: '已在受控收件地址列表中' }).waitFor();
        await add('invalid');
        assert.equal(await email.evaluate((input) => input.validity.typeMismatch), true);
        await add(connected);
        await saveAddresses.click();
        await editor.getByRole('alert').filter({ hasText: '已接入邮件中心' }).waitFor();
        await remove(connected.toLowerCase());
        await add(addedTo);
        await remove(northTo);
        await saveAddresses.click();
        await editor.waitFor({ state: 'hidden' });
        assert.deepEqual(await values(), ['', southTo, addedTo]);
        await page.getByLabel('启用新邮件追踪').check();
        await page.getByRole('button', { name: '保存配置' }).click();
        await page.getByText('追踪配置未完整').waitFor();
        await page.getByRole('button', { name: '生成签名密钥' }).click();
        await page.getByText('公网回流已配置，待验证').waitFor();
      } else {
        await addressSelect.waitFor();
        assert.deepEqual(await values(), ['', southTo, addedTo]);
        await addressSelect.selectOption(addedTo);
        await manage.click();
        await remove(addedTo);
        assert.ok(
          await editor.evaluate((dialog) => {
            const rect = dialog.getBoundingClientRect();
            return (
              rect.left >= 0 && rect.right <= innerWidth && dialog.scrollWidth <= dialog.clientWidth
            );
          }),
        );
        await saveAddresses.click();
        await editor.waitFor({ state: 'hidden' });
        assert.deepEqual(await values(), ['', southTo]);
        assert.equal(await addressSelect.inputValue(), '');
        await page.reload();
        await addressSelect.waitFor();
        assert.deepEqual(await values(), ['', southTo]);
        await manage.click();
        await remove(southTo);
        await editor.getByRole('status').filter({ hasText: '列表为空' }).waitFor();
        await saveAddresses.click();
        await page.getByText('暂无受控收件地址。请先添加并保存测试邮箱。').waitFor();
        assert.deepEqual(await values(), ['']);
        await page.getByLabel('验证发件邮箱').selectOption(box);
        assert.equal(
          await page.getByRole('button', { name: '发送验证邮件', exact: true }).isDisabled(),
          true,
        );
        await manage.click();
        await add(southTo);
        await saveAddresses.click();
        await editor.waitFor({ state: 'hidden' });
        assert.deepEqual(await values(), ['', southTo]);
      }
      await page.getByLabel('验证发件邮箱').selectOption(box);
      await page.getByLabel('受控收件地址').selectOption(recipient);
      await page.getByRole('button', { name: '发送验证邮件', exact: true }).click();
      await page.getByText('验证邮件已发出，等待打开与点击').waitFor();
      const [open, click] = signals(h.deliveries.at(-1));
      await h.callback(open);
      await h.callback(click);
      await page.getByText('受控回流验证成功').waitFor();
      await page.getByRole('link', { name: '查看验证邮件回流' }).click();
      await page
        .getByRole('region', { name: '回流时间线' })
        .getByRole('link', { name: target })
        .waitFor();
      await page.getByText('邮件原文', { exact: true }).click();
      await page.getByText(/回流验证编号/).waitFor();
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      await page.close();
    }
    assert.equal(h.deliveries.length, 2);
    const staff = await browser.newPage({
      httpCredentials: { username: 'writer', password: tradeUsers.writer },
    });
    staff.setDefaultTimeout(10000);
    await staff.goto(h.fixture.origin);
    await staff
      .getByRole('navigation', { name: '主导航', exact: true })
      .getByRole('link', { name: 'API 连接', exact: true })
      .click();
    await staff.getByRole('button', { name: '邮件回流', exact: true }).click();
    await staff.getByText('只有工作区管理员可以配置和发送回流验证邮件').waitFor();
    assert.equal(await staff.getByRole('button', { name: '保存配置' }).count(), 0);
    assert.equal(await staff.getByRole('button', { name: '发送验证邮件' }).count(), 0);
    assert.equal(await staff.getByRole('button', { name: '管理收件地址' }).count(), 0);
  },
);

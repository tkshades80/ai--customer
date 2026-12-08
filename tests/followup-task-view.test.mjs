import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { OutreachService } from '../server/outreach-service.mjs';

test('追信任务按业务来源分页，详情核对客户、原会话和邮件', async (t) => {
  const box = { id: 'sales', email: 'sales@brand.example' };
  const otherBox = { id: 'south-sales', email: 'south@brand.example' };
  const people = ['north', 'south', 'quiet', 'empty'].map((id) => ({
    id,
    email: id + '@buyer.example',
  }));
  const outbound = () => {
    throw Error('读取不应调用外部服务');
  };
  const now = Date.parse('2026-11-25T08:00:00Z');
  const svc = new OutreachService({
    customers: () => people,
    mailboxes: { list: () => [box, otherBox], send: outbound },
    fetchImpl: outbound,
    now: () => now,
  });
  const app = createApp({ env: {}, outreachServiceFactory: () => svc, fetchImpl: outbound });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => app.close(resolve)));
  const base = 'http://127.0.0.1:' + app.address().port + '/api/v1/business/followups';
  async function read(path = '') {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    return { value: await response.json(), size: Number(response.headers.get('content-length')) };
  }
  const plan = { id: 'plan', name: '澳洲开发', mode: 'production', scope: svc.getScope() };
  svc.putCampaign(plan);
  svc.putCampaign({ ...plan, id: 'other-plan', scope: 'other' });
  function first(id, c, planId = plan.id, account = box) {
    const item = {
      id,
      campaignId: planId,
      customerId: c.id,
      companyName: c.id.toUpperCase(),
      mode: 'production',
      mailboxId: account.id,
      from: account.email,
      to: c.email,
      sentAt: '2026-11-20T08:00:00.000Z',
      status: 'accepted',
      subject: 'First ' + c.id,
      bodyText: 'Original ' + c.id,
      messageId: '<' + id + '@brand.example>',
    };
    svc.putDelivery(item);
    return item;
  }
  const north = first('first-north', people[0]),
    south = first('first-south', people[1], plan.id, otherBox);
  const quiet = first('first-quiet', people[2]);
  first('first-west', { id: 'west', email: 'west@buyer.example' });
  const returned = first('first-bounced', { id: 'bounced', email: 'bounce@buyer.example' });
  svc.db
    .prepare('INSERT INTO outreach_delivery_bounces(delivery_id,received_at) VALUES(?,?)')
    .run(returned.id, quiet.sentAt);
  const blocked = first('first-blocked', { id: 'blocked', email: 'blocked@buyer.example' });
  svc.db.prepare('INSERT INTO outreach_suppression VALUES(?,?)').run('email:' + blocked.to, '退订');
  const answered = first('first-answered', { id: 'answered', email: 'answered@buyer.example' });
  const baseTask = {
    step: 1,
    dueAt: '2026-11-25T09:00:00.000Z',
    status: 'pending',
    mailboxId: box.id,
    from: box.email,
  };
  function task(id, letter, patch = {}) {
    svc.followUps.put({
      ...baseTask,
      id,
      firstId: letter.id,
      campaignId: letter.campaignId,
      customerId: letter.customerId,
      mailboxId: letter.mailboxId,
      from: letter.from,
      to: letter.to,
      ...patch,
    });
  }
  task('north-sent', north, {
    status: 'accepted',
    subject: 'North follow-up',
    bodyText: 'North original reply',
    sentAt: '2026-11-23T08:01:00.000Z',
    dueAt: '2026-11-23T08:00:00.000Z',
  });
  task('south-stopped', south, {
    status: 'cancelled',
    reason: '收到客户来信，结束本轮追信',
    day: 4,
    policyRevision: 2,
  });
  task('south-review', south, {
    status: 'unknown',
    reason: '发送时服务中断，需核对原邮箱，不自动重发',
  });
  task('south-not-reply', south, { status: 'cancelled', reason: '原邮件已确认退信' });
  task('foreign', first('foreign-first', people[1], 'other-plan'));
  svc.conversations.importDeliveries();
  for (const letter of [north, south, answered]) {
    svc.conversations.putMessage(letter === south ? otherBox : box, {
      direction: 'inbound',
      source: 'imap',
      classification: 'normal',
      from: letter.to,
      to: letter.from,
      subject: 'Reply from ' + letter.customerId,
      bodyText: 'Body ' + letter.customerId,
      messageId: '<r-' + letter.id + '@buyer.example>',
      inReplyTo: letter.messageId,
      occurredAt: '2026-11-24T08:00:00.000Z',
      deliveryStatus: 'received',
    });
  }
  task('north-next', north, {
    step: 2,
    recoveryBatch: 'north-history-preview',
    dueAt: '2026-11-25T10:00:00.000Z',
  });
  const list = await read();
  assert.equal(list.value.total, 10);
  assert.deepEqual(
    list.value.items.filter((row) => row.status === 'cancelled'),
    [],
  );
  assert.deepEqual(list.value.counts, {
    all: 10,
    upcoming: 1,
    review: 3,
    responded: 1,
    scheduled: 1,
    completed: 8,
    bounced: 1,
    skipped: 0,
  });
  assert.equal(
    list.value.items.some((row) => Object.hasOwn(row, 'bodyText')),
    false,
  );
  assert.deepEqual(
    (await read('?queue=upcoming&bucket=today&asOf=2026-11-25T08:00:00Z')).value.items.map(
      (t) => t.id,
    ),
    ['north-next'],
  );
  assert.deepEqual(
    (await read('?customerId=north&q=NORTH')).value.items.map((t) => t.id),
    ['north-next', 'north-sent', 'candidate-first-north'],
  );
  assert.deepEqual(
    (await read('?customerId=south&q=SOUTH')).value.items.map((row) => row.id),
    ['south-review', 'candidate-first-south'],
  );
  assert.equal((await read('?customerId=empty')).value.total, 0);
  assert.deepEqual(
    (await read('?queue=responded&customerId=south')).value.items.map((row) => row.id),
    ['south-stopped'],
  );
  assert.deepEqual(
    (await read('?customerId=south&task=task_south-not-reply')).value.items.map((row) => row.id),
    ['south-not-reply'],
  );
  for (const id of ['quiet', 'west']) {
    const scoped = (await read('?customerId=' + id)).value;
    assert.deepEqual(
      scoped.items.map((r) => [r.customerId, r.status, r.dueAt]),
      [[id, 'accepted', null]],
    );
    const detail = (await read('/' + scoped.items[0].id)).value;
    assert.deepEqual(
      detail.messages.map((m) => [m.kind, m.bodyText]),
      [['first', 'Original ' + id]],
    );
    assert.ok(detail.thread);
  }
  for (const id of ['answered', 'blocked']) {
    const scoped = (await read('?queue=completed&customerId=' + id)).value;
    assert.deepEqual(
      scoped.items.map((row) => row.id),
      ['candidate-first-' + id],
    );
  }
  assert.equal((await fetch(base + '/candidate-first-missing')).status, 404);
  // Expected rows follow from the original accepted deliveries and the accepted follow-up above.
  const expectedSent = [
    'north-sent',
    'bounce-first-bounced',
    ...['answered', 'blocked', 'north', 'quiet', 'south', 'west'].map(
      (id) => 'candidate-first-' + id,
    ),
  ].sort();
  const sentQueue = (await read('?queue=completed')).value;
  assert.deepEqual(sentQueue.items.map((row) => row.id).sort(), expectedSent);
  for (const [customer, mailbox, type, expected] of [
    ['north', box.id, 'followup', 'north-sent'],
    ['north', box.id, 'first', 'candidate-first-north'],
    ['south', otherBox.id, 'first', 'candidate-first-south'],
    ['south', box.id, 'first', null],
    ['south', otherBox.id, 'followup', null],
    ['empty', box.id, 'first', null],
  ]) {
    const data = (
      await read(
        '?' +
          new URLSearchParams({
            queue: 'completed',
            customerId: customer,
            mailboxId: mailbox,
            mailType: type,
          }),
      )
    ).value;
    assert.equal(data.total, expected ? 1 : 0);
    assert.deepEqual(
      data.items.map((row) => [row.id, row.customerId, row.mailboxId, row.mailType]),
      expected ? [[expected, customer, mailbox, type]] : [],
    );
  }
  assert.deepEqual(
    (await read('?queue=completed&task=candidate-first-bounced')).value.items.map((row) => row.id),
    ['bounce-first-bounced'],
  );
  assert.equal(
    (await read('/candidate-first-bounced')).value.messages[0].bodyText,
    'Original bounced',
  );
  assert.deepEqual((await read('?queue=review')).value.items.map((r) => r.id).sort(), [
    'bounce-first-bounced',
    'south-not-reply',
    'south-review',
  ]);
  assert.equal(
    (await read('/bounce-first-bounced')).value.messages[0].bodyText,
    'Original bounced',
  );
  assert.equal((await read('?queue=upcoming&customerId=quiet')).value.total, 0);
  assert.equal(svc.db.prepare('SELECT count(*) AS n FROM outreach_followups').get().n, 6);
  const sent = (await read('/north-sent')).value,
    stopped = (await read('/south-stopped')).value;
  assert.deepEqual(
    sent.messages.map((m) => m.bodyText),
    ['Original north', 'North original reply'],
  );
  assert.deepEqual(
    stopped.messages.map((m) => m.bodyText),
    ['Original south', 'Body south'],
  );
  assert.equal(stopped.policyRevision, 2);
  assert.ok(sent.thread && stopped.thread && sent.thread !== stopped.thread);
  assert.deepEqual(
    svc.conversations.detail(stopped.thread).messages.map((m) => m.subject),
    ['First south', 'Reply from south'],
  );
  assert.equal((await fetch(base + '/foreign')).status, 404);
  for (let i = 0; i < 1203; i++) task('bulk-' + i, north, { bodyText: 'x'.repeat(8192) });
  const lastDefaultPage = (await read('?page=49')).value;
  assert.equal(lastDefaultPage.total, 1213);
  assert.equal(lastDefaultPage.page, 49);
  assert.equal(lastDefaultPage.items.length, 13);
  const times = [];
  const firstPage = await read('?customerId=north&queue=upcoming');
  assert.equal(firstPage.value.items.length, 25);
  assert.ok(firstPage.size < 16000);
  for (let i = 0; i < 15; i++) {
    const at = performance.now(),
      page = await read('?customerId=north&queue=upcoming&page=49');
    times.push(performance.now() - at);
    assert.equal(page.value.total, 1204);
    assert.equal(page.value.items.length, 4);
    assert.ok(page.size < 5000);
    assert.equal(
      page.value.items.some((row) => row.id === 'south-stopped'),
      false,
    );
  }
  const later = await read('?customerId=quiet');
  svc.conversations.putMessage(box, {
    direction: 'inbound',
    source: 'imap',
    classification: 'auto_reply',
    from: quiet.to,
    to: quiet.from,
    subject: 'Automatic reply',
    bodyText: 'Out of office',
    messageId: '<auto@buyer.example>',
    inReplyTo: quiet.messageId,
    occurredAt: '2026-11-24T09:00:00Z',
    deliveryStatus: 'received',
  });
  assert.equal((await read('?customerId=quiet')).value.total, later.value.total);
  svc.conversations.putMessage(box, {
    direction: 'outbound',
    source: 'imap',
    from: quiet.from,
    to: quiet.to,
    subject: 'Re: First quiet',
    bodyText: 'Personal follow-up',
    messageId: '<manual@brand.example>',
    inReplyTo: quiet.messageId,
    occurredAt: '2026-11-24T10:00:00Z',
    deliveryStatus: 'sent',
  });
  assert.equal((await read('?queue=completed&customerId=quiet')).value.total, 1);
  for (let i = 0; i < 661; i++) {
    const id = 'buyer-' + i;
    first('letter-' + id, { id, email: id + '@buyer.example' });
  }
  for (const id of ['north', 'south']) {
    svc.putDelivery({
      ...north,
      id: 'skipped-' + id,
      customerId: id,
      status: 'skipped',
      messageId: null,
      sentAt: null,
      skippedAt: quiet.sentAt,
      reason: '邮箱产品与客户经营范围不匹配',
    });
    const item = (await read('?queue=skipped&customerId=' + id)).value.items[0];
    assert.equal(item.id, 'skip-skipped-' + id);
    assert.equal(item.reason, '邮箱产品与客户经营范围不匹配');
    assert.deepEqual((await read('/' + item.id)).value.messages, []);
  }
  assert.equal((await read('?queue=skipped&customerId=quiet')).value.total, 0);
  const reviewTimes = [];
  for (let i = 0; i < 7; i++) {
    const at = performance.now();
    const result = await read('?state=candidate&page=27');
    reviewTimes.push(performance.now() - at);
    assert.equal(result.value.total, 669);
    assert.equal(result.value.items.length, 19);
  }
  reviewTimes.sort((a, b) => a - b);
  t.diagnostic(
    '661 封额外首封，已发出末页中位 ' +
      reviewTimes[3].toFixed(1) +
      ' ms，最慢 ' +
      reviewTimes.at(-1).toFixed(1) +
      ' ms',
  );
  times.sort((a, b) => a - b);
  t.diagnostic(
    '1,208 条追信，含 1,203 条 8 KiB 正文；末页 HTTP 中位 ' +
      times[7].toFixed(1) +
      ' ms，最慢 ' +
      times.at(-1).toFixed(1) +
      ' ms',
  );
  const executablePath = [
    process.env.MAIL_BROWSER_PATH,
    chromium.executablePath(),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
  ].find((path) => path && existsSync(path));
  await t.test(
    '桌面和手机从邮件中心进入任务，筛选和旧链接保留正确归属',
    {
      skip: !executablePath || !existsSync('dist/index.html'),
      timeout: 45000,
    },
    async (browserTest) => {
      const origin = new URL(base).origin;
      const browser = await chromium.launch({ executablePath });
      browserTest.after(() => browser.close());
      for (const width of [1440, 390]) {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
          isMobile: width < 760,
          hasTouch: width < 760,
        });
        page.setDefaultTimeout(8000);
        await page.goto(origin);
        if (width < 760) await page.getByRole('button', { name: '展开导航' }).click();
        const nav = page.getByRole('navigation', { name: '主导航', exact: true });
        assert.equal(await nav.getByRole('link', { name: '跟进任务', exact: true }).count(), 0);
        await nav.getByRole('link', { name: '邮件中心', exact: true }).click();
        await page.locator('#root[data-interactive]').waitFor({ state: 'attached' });
        await page.getByRole('tab', { name: '跟进任务', exact: true }).click();
        await page.waitForURL((url) => url.searchParams.get('tab') === 'followups');
        const rows = page.locator('.followup-row');
        await page.getByLabel('状态', { exact: true }).selectOption('scheduled');
        await rows
          .filter({ hasText: 'north@buyer.example' })
          .getByText('第一封跟进发出后满 7 天', { exact: true })
          .first()
          .waitFor();
        await page.getByLabel('状态', { exact: true }).selectOption('all');
        await page.getByRole('searchbox', { name: '搜索客户、邮箱或计划' }).fill('south');
        await page.getByRole('button', { name: '搜索', exact: true }).click();
        await page.waitForURL((url) => url.searchParams.get('q') === 'south');
        await rows.filter({ hasText: 'south@buyer.example' }).first().waitFor();
        assert.equal(await rows.count(), 2);
        assert.equal(await rows.locator('.followup-status.cancelled').count(), 0);
        await page.getByLabel('状态', { exact: true }).selectOption('responded');
        await rows.filter({ hasText: '回信后停止' }).waitFor();
        await page.getByLabel('状态', { exact: true }).selectOption('completed');
        await page.getByRole('searchbox', { name: '搜索客户、邮箱或计划' }).fill('north');
        await page.getByRole('button', { name: '搜索', exact: true }).click();
        await page.waitForURL((url) => url.searchParams.get('q') === 'north');
        const waitForRowCount = (count) =>
          page.waitForFunction(
            (n) => document.querySelectorAll('.followup-row').length === n,
            count,
          );
        await waitForRowCount(2);
        await rows
          .filter({ hasText: 'north@buyer.example' })
          .filter({ hasText: '首封开发信' })
          .waitFor();
        await rows
          .filter({ hasText: 'north@buyer.example' })
          .filter({ hasText: '第 1 次追信' })
          .waitFor();
        assert.equal(await rows.count(), 2);
        assert.equal(await page.getByLabel('邮件类型').inputValue(), 'all');
        await page.getByLabel('邮件类型').selectOption('first');
        await waitForRowCount(1);
        await rows.filter({ hasText: '首封开发信' }).click();
        assert.equal(await rows.count(), 1);
        await page.getByRole('heading', { name: 'First north' }).waitFor();
        const planLink = page.getByRole('link', { name: '澳洲开发', exact: true });
        assert.equal(await planLink.getAttribute('href'), '/inbox?tab=campaigns&campaignId=plan');
        await page.getByRole('link', { name: '查看原会话' }).click();
        await page.waitForURL(
          (url) =>
            url.searchParams.get('thread') === sent.thread &&
            url.searchParams.get('mailboxId') === box.id,
        );
        await page.getByRole('link', { name: '查看跟进任务' }).click();
        await page.waitForURL(
          (url) =>
            url.searchParams.get('tab') === 'followups' &&
            url.searchParams.get('customerId') === 'north' &&
            url.searchParams.get('mailboxId') === box.id,
        );
        await page.getByLabel('状态', { exact: true }).selectOption('completed');
        await page.getByLabel('邮件类型').selectOption('followup');
        await rows.filter({ hasText: '第 1 次追信' }).click();
        await page.getByRole('heading', { name: 'North follow-up' }).waitFor();
        assert.equal(await rows.count(), 1);
        await page.goto(
          origin +
            '/business?tab=tasks&queue=completed&customerId=south&' +
            'mailboxId=south-sales&mailType=first&task=candidate-first-south',
        );
        await page.waitForURL(
          (url) =>
            url.pathname === '/inbox' &&
            url.searchParams.get('tab') === 'followups' &&
            url.searchParams.get('customerId') === 'south' &&
            url.searchParams.get('mailboxId') === otherBox.id &&
            url.searchParams.get('task') === 'candidate-first-south',
        );
        await page.getByRole('heading', { name: 'First south' }).waitFor();
        assert.equal(await rows.count(), 1);
        await page.getByLabel('发件邮箱').selectOption(box.id);
        await page.getByText('该筛选范围暂无已发出的邮件').waitFor();
        assert.equal(await rows.count(), 0);
        for (const label of ['待审核', '重点跟进', '来信跟进']) {
          await page
            .getByRole('navigation', { name: '跟进工作区' })
            .getByRole('button', { name: label })
            .click();
          await page
            .getByRole('heading', { name: label === '来信跟进' ? '邮箱来信跟进' : label })
            .waitFor();
        }
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        );
        await page.close();
      }
    },
  );
});

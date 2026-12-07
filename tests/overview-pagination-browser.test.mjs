import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { withApp } from './helpers/http.mjs';
import { OutreachService } from '../server/outreach-service.mjs';
import { OverviewService } from '../server/overview.mjs';
import { BatchJobs } from '../server/batch-jobs.mjs';

const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((p) => p && existsSync(p));

test(
  '首页回复翻页只读取目标列表，跨邮箱结果和收缩页码与原始邮件一致',
  { skip: !executablePath, timeout: 90000 },
  async (t) => {
    const boxes = ['a', 'b', 'empty'].map((id) => ({
      id,
      email: id + '@seller.example',
      configured: true,
    }));
    let connected = boxes;
    const customers = boxes.slice(0, 2).map((box) => ({
      id: 'customer-' + box.id,
      name: 'Company ' + box.id,
      email: box.id + '@buyer.example',
      contactEvidence: [{ kind: 'email', value: 'shared@buyer.example' }],
    }));
    const service = new OutreachService({
      customers: () => customers,
      mailboxes: { list: () => connected, send: assert.fail },
    });
    const mail = service.conversations;
    const original = [];
    for (let i = 0; i < 28; i++) {
      const box = boxes[i % 2];
      const externalId = '<quote-' + i + '@buyer.example>';
      const shared = i === 26;
      original.push([externalId, box.id, shared ? null : 'customer-' + box.id]);
      mail.putMessage(box, {
        messageId: externalId,
        direction: 'inbound',
        source: 'imap',
        deliveryStatus: 'received',
        from: shared ? 'shared@buyer.example' : box.id + '@buyer.example',
        to: box.email,
        toAddresses: [box.email],
        subject: 'Fixture quote ' + i,
        bodyText: 'Please send your price list.',
        occurredAt: new Date(1700000000000 + i * 1000).toISOString(),
      });
    }
    await withApp(
      { env: {}, outreachServiceFactory: () => service, fetchImpl: assert.fail },
      async (root) => {
        const vite = await createServer({
          mode: 'test',
          server: { host: '127.0.0.1', port: 0, proxy: { '/api': root } },
          logLevel: 'silent',
        });
        try {
          await vite.listen();
          const browser = await chromium.launch({ executablePath });
          try {
            const page = await browser.newPage();
            await page.clock.install();
            const sources = t.mock.method(OverviewService.prototype, 'source');
            const acquisition = t.mock.method(BatchJobs.prototype, 'overview');
            const pages = t.mock.method(mail, 'positiveReplyPage');
            const api = () =>
              page.waitForResponse(
                (r) => r.url().includes('/api/v1/overview?') && !r.url().includes('summary='),
              );
            const fields = (data) =>
              data.positiveReplies.map((r) => [r.externalId, r.mailboxId, r.customerId]);
            const first = api();
            await page.goto(vite.resolvedUrls.local[0]);
            assert.deepEqual(fields(await (await first).json()), original.slice(0, 25));
            const next = page.getByRole('button', { name: '下一页', exact: true });
            await next.waitFor();
            sources.mock.resetCalls();
            acquisition.mock.resetCalls();
            pages.mock.resetCalls();
            const second = api();
            await next.click();
            const response = await second;
            const tail = await response.json();
            assert.deepEqual(fields(tail), original.slice(25));
            assert.equal(tail.positiveReplyTotal, 28);
            await page.getByText('Fixture quote 27', { exact: true }).waitFor();
            assert.deepEqual(
              {
                sources: sources.mock.calls.map((c) => c.arguments[0]),
                acquisition: acquisition.mock.callCount(),
                replyPages: pages.mock.callCount(),
              },
              { sources: [], acquisition: 0, replyPages: 1 },
            );
            const unavailable = t.mock.method(mail, 'positiveReplyPage', () => {
              throw new Error('fixture unavailable');
            });
            const failed = api();
            await page.getByRole('button', { name: '上一页', exact: true }).click();
            assert.equal((await failed).status(), 500);
            await page.getByText(/保留当前页/).waitFor();
            assert.equal(
              await page.getByText('Fixture quote 27', { exact: true }).isVisible(),
              true,
            );
            const fullFailure = api();
            await page.getByRole('button', { name: '刷新总览' }).click();
            assert.notEqual((await (await fullFailure).json()).sources.business.state, 'ready');
            await page.getByText(/积极回复暂时无法更新/).waitFor();
            assert.equal(
              await page.getByText('Fixture quote 27', { exact: true }).isVisible(),
              true,
            );
            unavailable.mock.restore();
            await page.clock.fastForward(16000);
            let release, arrived;
            const gate = new Promise((resolve) => {
              release = resolve;
            });
            const requested = new Promise((resolve) => {
              arrived = resolve;
            });
            await page.route('**/api/v1/overview?view=positive-replies*', async (route) => {
              arrived();
              await gate;
              await route.continue();
            });
            await page.getByRole('button', { name: '上一页', exact: true }).click();
            await requested;
            sources.mock.resetCalls();
            await page.clock.fastForward(15500);
            assert.equal(sources.mock.callCount(), 0);
            const deferred = page.waitForResponse((r) =>
              r.url().includes('/api/v1/overview?period='),
            );
            release();
            assert.equal((await (await deferred).json()).positiveReplyPage, 1);
            const backToTail = api();
            await next.click();
            assert.equal((await (await backToTail).json()).positiveReplyPage, 2);
            connected = [boxes[1], boxes[2]];
            const refreshed = api();
            await page.getByRole('button', { name: '刷新总览' }).click();
            const result = await (await refreshed).json();
            assert.equal(result.positiveReplyPage, 1);
            assert.deepEqual(
              fields(result),
              original.filter(([, box]) => box === 'b'),
            );
            await page.getByText('Fixture quote 1', { exact: true }).waitFor();
            connected = [boxes[2]];
            const emptied = api();
            await page.getByRole('button', { name: '刷新总览' }).click();
            assert.equal((await (await emptied).json()).positiveReplyTotal, 0);
            await page.getByText('暂无未处理积极回复', { exact: true }).waitFor();
          } finally {
            await browser.close();
          }
        } finally {
          await vite.close();
        }
      },
    );
  },
);

test(
  '从桌面和移动导航打开总览、获客任务及搜索连接',
  {
    skip: !executablePath,
    timeout: 90000,
  },
  async () => {
    const env = { TAVILY_API_KEY: 'fixture-first-api-key', DEEPSEEK_API_KEY: 'fixture-model' };
    await withApp({ env, fetchImpl: assert.fail }, async (root) => {
      const vite = await createServer({
        mode: 'test',
        server: { host: '127.0.0.1', port: 0, proxy: { '/api': root } },
        logLevel: 'silent',
      });
      try {
        await vite.listen();
        env.VITE_PORT = new URL(vite.resolvedUrls.local[0]).port;
        const browser = await chromium.launch({ executablePath });
        try {
          for (const width of [1440, 390]) {
            const page = await browser.newPage({ viewport: { width, height: 900 } });
            const navigation = page.getByRole('navigation', { name: '主导航' });
            const open = async (name) => {
              if (!(await navigation.isVisible()))
                await page.getByRole('button', { name: '展开导航' }).click();
              await navigation.getByRole('link', { name, exact: true }).click();
            };
            await page.goto(vite.resolvedUrls.local[0]);
            await page.getByRole('heading', { name: '待处理客户回复' }).waitFor();
            await page.getByRole('heading', { name: '近期获客执行' }).waitFor();
            await page.getByRole('heading', { name: '获客入库趋势' }).waitFor();
            assert.equal(await page.getByText('暂无未处理积极回复').isVisible(), true);
            const disclosure = page.locator('summary').filter({ hasText: '自动追信队列' });
            assert.equal(await page.getByText('逾期待跟进').isVisible(), false);
            await disclosure.click();
            assert.equal(await page.getByText('逾期待跟进').isVisible(), true);
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            await open('获客任务');
            const markets = page.getByRole('group', { name: '目标国家' });
            await markets.locator('summary').click();
            assert.equal(
              await markets.getByRole('checkbox', { name: /China|Hong Kong|Taiwan/ }).count(),
              0,
            );
            const group = markets.getByRole('button', { name: '亚洲', exact: true });
            await group.click();
            assert.equal(await markets.getByRole('checkbox', { name: /Japan/ }).isChecked(), true);
            assert.equal(
              await markets.getByRole('checkbox', { name: /Singapore/ }).isChecked(),
              true,
            );
            await open('API 连接');
            const key = (number) =>
              page.getByLabel('搜索连接 ' + number + ' API Key', { exact: true });
            const firstKey = key(1);
            await firstKey.waitFor();
            const originalMask = await firstKey.inputValue();
            assert.match(originalMask, /\*{8}/);
            assert.equal(await firstKey.getAttribute('readonly'), '');
            const provider = await page
              .getByLabel('搜索连接 1 服务', { exact: true })
              .boundingBox();
            const url = await page
              .getByLabel('搜索连接 1 API 基础地址', { exact: true })
              .boundingBox();
            assert.ok(provider && url);
            if (width === 1440) {
              assert.equal(provider.y, url.y);
              assert.ok(url.x > provider.x);
            } else {
              assert.equal(provider.x, url.x);
              assert.ok(url.y > provider.y);
            }
            await page.getByRole('button', { name: '添加搜索连接' }).click();
            const keys = page.locator('input').and(page.getByLabel(/搜索连接 \d+ API Key/));
            const newKey = 'fixture-backup-' + width;
            await page.getByLabel('搜索连接 2 服务', { exact: true }).selectOption('deepseek');
            await key(2).fill(newKey);
            await page.getByRole('button', { name: '上移搜索连接 2', exact: true }).click();
            assert.equal(await firstKey.inputValue(), newKey);
            assert.equal(await key(2).inputValue(), originalMask);
            await page
              .getByRole('button', { name: '修改 搜索连接 2 API Key', exact: true })
              .click();
            await key(2).fill('cancel-this-secret');
            await page
              .getByRole('button', { name: '取消修改 搜索连接 2 API Key', exact: true })
              .click();
            assert.equal(await key(2).inputValue(), originalMask);
            const saveResponse = () =>
              page.waitForResponse(
                (r) => r.request().method() === 'PUT' && r.url().endsWith('/api/v1/connections'),
              );
            const save = saveResponse();
            await page.getByRole('button', { name: '保存全部修改' }).click();
            const response = await save;
            const saved = await response.json();
            assert.equal(
              response.ok(),
              true,
              JSON.stringify({ status: response.status(), error: saved.error }),
            );
            assert.deepEqual(
              saved.webSearchConnections.map(({ provider }) => provider),
              ['deepseek', 'tavily'],
            );
            assert.ok(!JSON.stringify(saved).includes(newKey));
            await page.reload();
            await page.getByRole('button', { name: '添加搜索连接' }).waitFor();
            assert.equal(await keys.count(), saved.webSearchConnections.length);
            assert.equal(await key(2).inputValue(), originalMask);
            assert.equal(
              await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
              true,
            );
            await page.getByRole('button', { name: '移除搜索连接 1', exact: true }).click();
            const remove = saveResponse();
            await page.getByRole('button', { name: '保存全部修改' }).click();
            assert.deepEqual((await (await remove).json()).webSearchConnections, [
              saved.webSearchConnections[1],
            ]);
            await page.close();
          }
        } finally {
          await browser.close();
        }
      } finally {
        await vite.close();
      }
    });
  },
);

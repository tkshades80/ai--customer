import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { withApp } from './helpers/http.mjs';

for (const width of [1280, 373]) {
  test(
    '在获客任务配置海关连接、修正密钥并查询提单 · ' + width,
    {
      skip: !process.env.CUSTOMS_BROWSER_PATH,
    },
    async (t) => {
      const calls = [];
      const bridge = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        const query = JSON.parse(body);
        calls.push(query);
        response.setHeader('Content-Type', 'application/json');
        if (request.headers.authorization !== 'Bearer local-customs-valid') {
          response.statusCode = 401;
          return response.end('{}');
        }
        const found =
          query.source_markets[0] === 'US' &&
          query.products?.includes('curtain') &&
          query.page_size === 20;
        const records = found
          ? [
              {
                bill_of_lading_number: 'US-SAMPLE-' + query.page_no,
                buyer: { name: 'Boston Sample Importer' },
                seller: { name: 'Example Exporter' },
                import_market: 'US',
                description: 'Blackout curtains',
                date: '2026-04-15',
              },
            ]
          : [];
        response.end(JSON.stringify({ records, has_more: found && query.page_no === 1 }));
      });
      await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise((resolve) => bridge.close(resolve)));
      const browser = await chromium.launch({ executablePath: process.env.CUSTOMS_BROWSER_PATH });
      t.after(() => browser.close());
      const env = {
        CUSTOMS_GATEWAY_URL: `http://127.0.0.1:${bridge.address().port}/shipping-records`,
        CUSTOMS_GATEWAY_LOCAL: 'true',
      };
      await withApp({ env }, async (base) => {
        env.PORT = new URL(base).port;
        const page = await browser.newPage({ viewport: { width, height: 800 } });
        page.setDefaultTimeout(12000);
        await page.goto(base);
        if (width < 500) await page.getByRole('button', { name: '展开导航' }).click();
        await page
          .getByRole('navigation', { name: '主导航' })
          .getByRole('link', { name: '获客任务' })
          .click();
        const task = page.locator('#acquisition-create');
        await task.getByRole('checkbox', { name: '海关记录', exact: true }).check();
        await task.getByLabel('货品关键词').fill('curtain');
        await task.getByLabel('起始日期').fill('2026-04-01');
        await task.getByLabel('结束日期').fill('2026-05-01');
        await task.getByText('选择国家或地区', { exact: false }).click();
        await task.getByLabel('搜索国家或地区').fill('United States');
        await task.getByRole('checkbox', { name: '美国.United States', exact: true }).check();
        await task.getByRole('link', { name: '配置海关连接' }).click();
        const key = page.getByLabel('API 密钥', { exact: false });
        await key.fill('unsaved-direct-key');
        await page.getByRole('combobox', { name: '服务商', exact: true }).selectOption('http');
        assert.equal(await key.inputValue(), '');
        await key.fill('local-customs-wrong');
        await page.getByRole('button', { name: '保存配置' }).click();
        await page.getByRole('button', { name: '测试连接' }).click();
        await page.getByText('海关服务拒绝认证。', { exact: false }).waitFor();
        await key.fill('local-customs-valid');
        await page.getByRole('button', { name: '保存配置' }).click();
        await page.getByRole('button', { name: '测试连接' }).click();
        await page.getByText('连接测试成功，可以查询海关提单。').waitFor();
        assert.equal(await key.inputValue(), '');
        await page.getByRole('link', { name: '返回原任务' }).click();
        assert.equal(await task.getByLabel('货品关键词').inputValue(), 'curtain');
        assert.equal(await task.getByLabel('起始日期').inputValue(), '2026-04-01');
        await task.getByText('已连接', { exact: true }).waitFor();
        await task.getByRole('button', { name: '查询提单', exact: true }).click();
        await task.getByRole('cell', { name: 'US-SAMPLE-1' }).waitFor();
        await task.getByRole('button', { name: '查询下一页' }).click();
        await task.getByRole('cell', { name: 'US-SAMPLE-2' }).waitFor();
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await task.getByRole('button', { name: '按出口商查' }).click();
        await task.getByLabel('出口商名称').fill('Unmatched Exporter');
        assert.equal(await task.getByRole('table').count(), 0);
        await task.getByRole('button', { name: '查询提单', exact: true }).click();
        await task.getByText('这一页没有匹配的提单。').waitFor();
        assert.deepEqual(
          calls.map(({ page_no, page_size }) => [page_no, page_size]),
          [
            [1, 1],
            [1, 1],
            [1, 20],
            [2, 20],
            [1, 20],
          ],
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        await page.close();
      });
    },
  );
}

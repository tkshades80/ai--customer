import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import * as XLSX from 'xlsx';
import {
  initialStore,
  defaultConfig,
  runTask,
  queryCustoms,
  shipments,
} from '../src/demo/sourceModel.ts';
test('样例提单按国家、产品、供货方、日期分页；重复执行保留同一档案', async () => {
  const q = {
    ...defaultConfig.query,
    term: '遮光窗帘',
    country: 'United States',
    products: [],
    page: 2,
    pageSize: 1,
  };
  assert.deepEqual(
    (await queryCustoms(q)).rows.map((r) => r.record),
    ['BL-260604'],
  );
  assert.equal((await queryCustoms({ ...q, country: 'Australia' })).total, 0);
  assert.equal(
    (await queryCustoms({ ...q, mode: 'exporter', term: 'Lumen Textile', start: '2026-08-01' }))
      .total,
    1,
  );
  const config = {
    ...defaultConfig,
    query: { ...defaultConfig.query, term: '遮光窗帘' },
    sources: ['web', 'customs'],
  };
  const first = await runTask(initialStore(), config, 'worldwide', [], '测试', 20);
  assert.deepEqual(
    first.runs[0].hits.map((h) => [h.name, h.state, h.sources]),
    [['Aster Drapery Supply', '新增', ['web', 'customs']]],
  );
  assert.equal(first.runs[0].issues[0].name, 'Estuary Freight');
  const next = await runTask(first, config, 'worldwide', [], '重跑', 20);
  assert.equal(next.runs[0].hits[0].state, '已收录');
  assert.equal(next.companies.find((c) => c.name === 'Aster Drapery Supply').entries.length, 3);
  assert.equal(shipments.length, 3);
});
for (const width of [1280, 373])
  test(
    '四渠道从原任务入口到客户库 · ' + width,
    { skip: !process.env.SOURCE_PREVIEW_URL },
    async (t) => {
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      page.setDefaultTimeout(9000);
      const exceptions = [];
      const checkProductCopy = async () =>
        assert.doesNotMatch(
          (await page.locator('main').textContent()) ?? '',
          /本地预览|本地样例|样例提单|演示|DEMO-CUSTOMS|试用样表|下载样表/,
        );
      page.on('pageerror', (e) => exceptions.push(e.message));
      const url = process.env.SOURCE_PREVIEW_URL;
      await page.goto(url + '/automation');
      const checkbox = (s) => page.getByRole('checkbox', { name: s, exact: true });
      const selectUs = async () => {
        await page.getByText('选择国家或地区', { exact: false }).click();
        await page.getByLabel('搜索国家或地区').fill('United States');
        await checkbox('美国.United States').check();
      };
      assert.ok(await checkbox('官网').isChecked());
      assert.equal(await page.getByRole('link', { name: '配置海关连接' }).count(), 0);
      await checkbox('海关记录').check();
      await selectUs();
      await page.getByRole('button', { name: '按出口商查' }).click();
      await page.getByLabel('出口商名称').fill('Lumen');
      await page.getByRole('button', { name: '10 家', exact: true }).click();
      await page.getByLabel('起始日期').fill('2026-04-01');
      await checkbox('展会名录').check();
      const preview = page.getByRole('region', { name: '展会名录导入' });
      await preview
        .getByLabel('展会名录文件')
        .setInputFiles('tests/fixtures/acquisition-sources/exhibitors.csv');
      await preview.getByRole('button', { name: '确认加入任务' }).waitFor();
      const connect = page.getByRole('link', { name: '配置海关连接' }),
        back = page.getByRole('link', { name: '返回原任务' });
      await connect.click();
      await page.getByRole('heading', { name: '海关数据', exact: true }).waitFor();
      await checkProductCopy();
      const credential = page.getByLabel('API 密钥', { exact: false });
      assert.equal(await credential.getAttribute('type'), 'password');
      await page.getByLabel('服务商名称').fill('North Shore Trade');
      await credential.fill('test-expired-key');
      await page.getByRole('button', { name: '保存配置' }).click();
      await page.getByRole('button', { name: '测试连接' }).click();
      await page.getByRole('alert').filter({ hasText: '401' }).waitFor();
      await page.getByRole('button', { name: '重试连接' }).click();
      await page.getByRole('alert').filter({ hasText: '401' }).waitFor();
      await back.click();
      assert.ok(await page.getByRole('button', { name: '开始获客', exact: true }).isDisabled());
      await page.getByText('连接失败', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('出口商名称').inputValue(), 'Lumen');
      await preview.getByRole('button', { name: '确认加入任务' }).click();
      await connect.click();
      await credential.fill('DEMO-CUSTOMS-VALID');
      await page.getByRole('button', { name: '保存配置' }).click();
      await back.click();
      await page
        .locator('#acquisition-create')
        .getByText('已保存 · 待测试', { exact: true })
        .waitFor();
      assert.ok(await page.getByRole('button', { name: '开始获客', exact: true }).isDisabled());
      await connect.click();
      await page.getByRole('button', { name: '测试连接' }).click();
      await page.getByText('连接测试成功，可以查询海关提单。').waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.equal(await credential.inputValue(), '');
      assert.ok(
        !(await page.evaluate(() =>
          Object.values(localStorage).some(
            (v) => v.includes('test-expired-key') || v.includes('DEMO-CUSTOMS-VALID'),
          ),
        )),
      );
      await page.reload();
      assert.equal(await page.getByLabel('服务商名称').inputValue(), 'North Shore Trade');
      await page.getByText('连接测试成功，可以查询海关提单。').waitFor();
      await back.click();
      assert.ok(await checkbox('官网').isChecked());
      assert.ok(await checkbox('展会名录').isChecked());
      await preview.getByText('已加入 3 行', { exact: false }).waitFor();
      await checkProductCopy();
      assert.equal(await page.getByLabel('出口商名称').inputValue(), 'Lumen');
      assert.equal(await page.getByLabel('起始日期').inputValue(), '2026-04-01');
      assert.equal(await page.locator('.acq-summary-count').innerText(), '10');
      await page.getByText('匹配 2 条提单', { exact: false }).waitFor();
      await page.getByLabel('起始日期').fill('2026-01-01');
      await page.getByRole('button', { name: '按产品查' }).click();
      await page.getByLabel('货品关键词').fill('遮光窗帘');
      await page.getByText('匹配 3 条提单', { exact: false }).waitFor();
      await page.getByRole('button', { name: '按出口商查' }).click();
      await page.getByLabel('出口商名称').fill('Not in sample');
      await page.getByText('没有匹配的提单', { exact: false }).waitFor();
      await page.getByRole('button', { name: '按产品查' }).click();
      await page.getByLabel('货品关键词').fill('遮光窗帘');
      for (const source of ['行业名录']) {
        await checkbox(source).check();
        const panel = page.getByRole('region', { name: source + '导入' });
        await panel
          .getByLabel('行业名录文件')
          .setInputFiles('tests/fixtures/acquisition-sources/members.csv');
        await panel.getByRole('button', { name: '确认加入任务' }).click();
      }
      const fair = page.getByRole('region', { name: '展会名录导入' });
      await fair
        .locator('input[type=file]')
        .setInputFiles('tests/fixtures/acquisition-sources/exhibitors.csv');
      await fair.getByRole('button', { name: '确认加入任务' }).click();
      await fair.getByText('已加入 3 行', { exact: false }).waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await page.getByRole('button', { name: '开始获客', exact: true }).click();
      const results = page.locator('.src-results');
      await results.waitFor();
      await checkProductCopy();
      assert.deepEqual(await results.locator('.src-metrics strong').allTextContents(), [
        '2',
        '1',
        '1',
        '1',
      ]);
      for (const label of ['官网', '海关记录', '展会名录', '行业名录'])
        assert.ok(
          await results.getByRole('button', { name: label + ' · 1', exact: true }).isVisible(),
        );
      await results.getByRole('button', { name: '海关记录 · 1', exact: true }).click();
      assert.equal(await results.locator('.src-company').count(), 1);
      await results.getByRole('link', { name: /Aster Drapery/ }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText('更多资料', { exact: true }).click();
      await dialog.getByText('最近进口', { exact: false }).click();
      await dialog.getByText(/提单 · BL-260918/).waitFor();
      await dialog.getByText(/提单 · BL-260604/).waitFor();
      await checkProductCopy();
      await page.goto(url + '/leads');
      const row = page.getByRole('row', { name: /Birch Curtain Works/ });
      await row.click();
      await dialog.getByText('更多资料', { exact: true }).click();
      await dialog.getByText('参加过 1 场展会', { exact: false }).click();
      await dialog.getByText(/北岸窗饰贸易展 · 2026 秋季/).waitFor();
      await dialog.getByText('收录于 1 份行业名录', { exact: false }).click();
      await dialog.getByText(/北岸窗饰行业协会 · 2026/).waitFor();
      await page.reload();
      await page.getByRole('heading', { name: 'Birch Curtain Works' }).waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await page.goto(url + '/automation');
      await selectUs();
      await checkbox('官网').uncheck();
      await checkbox('展会名录').check();
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['说明']]), '说明');
      XLSX.utils.book_append_sheet(
        book,
        XLSX.utils.aoa_to_sheet([
          ['客户抬头', '国家', '展品', '企业角色'],
          ['Test Textile', '美国', '窗帘成品', '批发商'],
          ['', '美国', '窗帘', '经销商'],
        ]),
        '参展商',
      );
      await fair.locator('input[type=file]').setInputFiles({
        name: '多表.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }),
      });
      await fair.getByLabel('工作表').selectOption('参展商');
      await fair.getByLabel('公司名称').selectOption({ label: '客户抬头' });
      await fair.getByText(/跳过 1 行/).waitFor();
      await fair.getByRole('button', { name: '确认加入任务' }).click();
      await page.getByRole('button', { name: '开始获客', exact: true }).click();
      await results.getByRole('link', { name: /Test Textile/ }).waitFor();
      assert.deepEqual(exceptions, []);
    },
  );

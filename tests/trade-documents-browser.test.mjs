import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import {
  startTradeDocumentFixture,
  tradeUsers,
  tradeCustomers,
} from './helpers/trade-document-fixture.mjs';

const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
].find((path) => path && existsSync(path));
const sample = async (fileName, background) => ({
  name: fileName,
  mimeType: 'image/png',
  buffer: await sharp({ create: { width: 16, height: 12, channels: 4, background } })
    .png()
    .toBuffer(),
});
const nav = (page) => page.getByRole('navigation', { name: '主导航', exact: true });
const sidebar = (page) => page.getByRole('navigation', { name: '单据平台栏目' });
const roleButton = (page, name) => page.getByRole('button', { name, exact: true });
const openTab = (page, name) => roleButton(sidebar(page), name).click();

async function openDocuments(page, origin, mobile = false) {
  await page.goto(origin);
  if (mobile) await roleButton(page, '展开导航').click();
  await nav(page).getByRole('link', { name: '单据平台', exact: true }).click();
  await sidebar(page).waitFor();
}

test(
  '正式构建从桌面和手机完成配置、开单、审批、正式 PDF 及关联档案',
  {
    skip: !executablePath || !existsSync('dist/index.html'),
    timeout: 75_000,
  },
  async (t) => {
    const fixture = await startTradeDocumentFixture();
    t.after(fixture.close);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const newPage = async (user, mobile = false) => {
      const page = await browser.newPage({
        httpCredentials: { username: user, password: tradeUsers[user] },
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: mobile,
        hasTouch: mobile,
        acceptDownloads: true,
      });
      page.setDefaultTimeout(9000);
      return page;
    };
    const admin = await newPage('admin');
    await openDocuments(admin, fixture.origin);
    assert.deepEqual(await sidebar(admin).getByRole('button').allTextContents(), [
      '默认配置',
      '历史单据',
      '报价历史',
      '导入分析',
      'OCR 识别',
      '新建单据',
      '保存配置',
      '高级 Excel',
      '导出 PDF',
    ]);
    await openTab(admin, '新建单据');
    await admin.getByLabel('买方名称', { exact: true }).fill('Continue after setup');
    await roleButton(admin, '打开默认配置').click();
    await admin.getByRole('heading', { name: '默认配置' }).waitFor();
    for (const [name, bank] of [
      ['Hearth Company', 'HEARTH-111'],
      ['Sea Company', 'SEA-222'],
    ]) {
      await roleButton(admin, '新增卖方').click();
      await admin.getByLabel('卖方名称', { exact: true }).fill(name);
      await admin.getByLabel('银行资料', { exact: true }).fill(bank);
      for (const label of ['抬头', '印章', '签名']) {
        await admin
          .getByLabel(label, { exact: true })
          .setInputFiles(
            await sample(label + '.png', name === 'Sea Company' ? '#c00000' : '#0000c0'),
          );
      }
      await admin.getByAltText('签名', { exact: true }).waitFor();
    }
    await admin
      .getByRole('combobox', { name: '默认卖方', exact: true })
      .selectOption({ label: 'Hearth Company' });
    await openTab(admin, '保存配置');
    const configReply = admin.waitForResponse(
      (r) => r.url().endsWith('/trade-documents/settings') && r.request().method() === 'PUT',
    );
    await roleButton(admin.locator('.trade-editor'), '保存配置').click();
    const saved = await configReply;
    assert.equal(saved.status(), 200, await saved.text());
    await admin.getByText('已保存单据配置。', { exact: true }).waitFor();
    await roleButton(admin, '返回新建单据').click();
    assert.equal(
      await admin.getByLabel('买方名称', { exact: true }).inputValue(),
      'Continue after setup',
    );

    const writer = await newPage('writer', true);
    await openDocuments(writer, fixture.origin, true);
    await openTab(writer, '新建单据');
    await writer.getByRole('combobox', { name: '卖方', exact: true }).waitFor();
    assert.equal(
      await writer
        .getByRole('combobox', { name: '卖方', exact: true })
        .locator('option:checked')
        .textContent(),
      'Hearth Company',
    );
    await writer
      .getByRole('combobox', { name: '卖方', exact: true })
      .selectOption({ label: 'Sea Company' });
    await writer.getByText('抬头、银行资料、印章和签名', { exact: true }).click();
    const form = writer.locator('#trade-document-form');
    await form.getByText('SEA-222', { exact: true }).waitFor();
    for (const label of ['抬头', '印章', '签名'])
      assert.equal(await form.getByAltText(label, { exact: true }).count(), 1);
    assert.equal(await writer.getByText('HEARTH-111', { exact: true }).count(), 0);
    await writer.getByRole('combobox', { name: '单据类型', exact: true }).selectOption('QUOTATION');
    await writer.getByLabel('编号', { exact: true }).fill('Q-MOBILE-B');
    await writer.getByLabel('买方名称', { exact: true }).fill('Independent Buyer South');
    await writer.getByLabel('品名', { exact: true }).fill('Blackout fabric');
    await writer.getByLabel('型号', { exact: true }).fill('M-B');
    await writer.getByLabel('数量', { exact: true }).fill('8');
    await writer.getByLabel('单价', { exact: true }).fill('7.5');
    const mobileLive = writer.getByRole('complementary', { name: '实时预览' });
    await mobileLive.getByText('Independent Buyer South', { exact: true }).waitFor();
    await mobileLive.getByText('USD 60.00', { exact: true }).waitFor();
    assert.ok((await mobileLive.boundingBox()).y > (await form.boundingBox()).y);
    await roleButton(writer, '分页预览').click();
    const preview = writer.getByRole('region', { name: '单据预览' });
    await preview.getByRole('img', { name: '单据第 1 页，共 1 页' }).waitFor();
    await preview.getByText('查看单据文字', { exact: true }).click();
    await preview.getByText('Independent Buyer South', { exact: true }).waitFor();
    await preview.getByText('USD 60.00', { exact: true }).waitFor();
    assert.equal(
      await writer.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
    );
    await roleButton(writer, '保存单据').click();
    await writer.getByRole('heading', { name: 'Q-MOBILE-B' }).waitFor();
    const mobileDoc = writer.url();
    await openTab(writer, '导出 PDF');
    await writer.getByText('当前版本须审批通过后才能导出正式 PDF。', { exact: true }).waitFor();
    assert.equal(await roleButton(writer, '下载正式 PDF').isDisabled(), true);
    await writer.getByRole('link', { name: '打开单据', exact: true }).click();
    await roleButton(writer, '提交审批').click();
    await writer.getByText('等待主管审批。', { exact: true }).waitFor();
    assert.equal(await roleButton(writer, '审批通过').count(), 0);

    await openTab(admin, '历史单据');
    await admin
      .getByRole('combobox', { name: '状态', exact: true })
      .selectOption('pending_approval');
    await roleButton(admin, 'Q-MOBILE-B').click();
    await roleButton(admin, '审批通过').click();
    await admin.getByText('已批准', { exact: true }).waitFor();

    await writer.goto(mobileDoc);
    await roleButton(writer.locator('.trade-actions'), '导出 PDF').click();
    const event = writer.waitForEvent('download');
    await roleButton(writer, '下载正式 PDF').click();
    const download = await event;
    assert.equal(download.suggestedFilename(), 'Q-MOBILE-B.pdf');
    assert.equal((await readFile(await download.path())).subarray(0, 8).toString(), '%PDF-1.4');
    await writer.getByRole('link', { name: '打开单据', exact: true }).click();
    await writer.getByText('关联客户档案', { exact: true }).click();
    await writer.getByLabel('搜索公司或域名', { exact: true }).fill('South Drapery');
    await writer.getByRole('button', { name: /South Drapery Labs/ }).click();
    await roleButton(writer, '确认关联').click();
    await writer.getByRole('link', { name: '打开已关联客户档案', exact: true }).click();
    const profile = writer.getByRole('dialog', { name: '客户档案' });
    await profile.getByText('客户单据', { exact: true }).click();
    await profile.getByRole('link', { name: /Q-MOBILE-B · 报价单 · v1/ }).click();
    await writer.getByRole('heading', { name: 'Q-MOBILE-B' }).waitFor();
    await roleButton(writer, '另存修订').click();
    await writer.getByRole('heading', { name: 'Q-MOBILE-B-R2' }).waitFor();
    await writer.getByRole('combobox', { name: '转换为', exact: true }).selectOption('PI');
    await roleButton(writer, '转换单据').click();
    await writer.getByRole('link', { name: '查看来源单据', exact: true }).waitFor();

    await openTab(admin, '新建单据');
    await admin.getByLabel('编号', { exact: true }).fill('Q-DESKTOP-A');
    await admin.getByRole('combobox', { name: '单据类型', exact: true }).selectOption('QUOTATION');
    await admin.getByLabel('买方名称', { exact: true }).fill('Independent Buyer North');
    await admin.getByLabel('品名', { exact: true }).fill('Solar screen');
    await admin.getByLabel('型号', { exact: true }).fill('M-A');
    await admin.getByLabel('数量', { exact: true }).fill('2');
    await admin.getByLabel('单价', { exact: true }).fill('14.1');
    const desktopForm = admin.locator('#trade-document-form');
    const desktopLive = admin.getByRole('complementary', { name: '实时预览' });
    await desktopLive.getByText('Independent Buyer North', { exact: true }).waitFor();
    await desktopLive.getByText('USD 28.20', { exact: true }).waitFor();
    const formBounds = await desktopForm.boundingBox();
    const previewBounds = await desktopLive.boundingBox();
    assert.ok(previewBounds.x > formBounds.x + formBounds.width);
    assert.ok(Math.abs(formBounds.width / (formBounds.width + previewBounds.width) - 0.6) < 0.01);
    await roleButton(admin, '收起栏目导航').click();
    assert.equal(await sidebar(admin).count(), 0);
    assert.ok((await desktopForm.boundingBox()).width > formBounds.width);
    assert.equal(
      await admin.getByLabel('买方名称', { exact: true }).inputValue(),
      'Independent Buyer North',
    );
    await roleButton(admin, '展开栏目导航').click();
    await roleButton(admin, '保存单据').click();
    await admin.getByRole('heading', { name: 'Q-DESKTOP-A' }).waitFor();
    await openTab(admin, '报价历史');
    for (const value of ['Q-DESKTOP-A', 'Q-MOBILE-B', 'Q-MOBILE-B-R2'])
      await roleButton(admin, value).waitFor();
    assert.equal(await admin.getByRole('row').count(), 4);
    await roleButton(admin, 'Q-DESKTOP-A').click();
    await roleButton(admin, '预览').click();
    await admin.getByText('查看单据文字', { exact: true }).click();
    await admin.getByText('USD 28.20', { exact: true }).waitFor();
    await admin.getByText('HEARTH-111', { exact: true }).waitFor();
    assert.equal(await admin.getByText('SEA-222', { exact: true }).count(), 0);
    const zero = await newPage('reader');
    await openDocuments(zero, fixture.origin);
    await zero.getByRole('heading', { name: '暂无匹配的单据' }).waitFor();
    const outside = await newPage('outside');
    await openDocuments(outside, fixture.origin);
    await outside.getByRole('alert').filter({ hasText: '当前账号没有单据平台权限' }).waitFor();
    assert.equal(
      (await fixture.request('admin', '?customerId=' + tradeCustomers[2].id)).value.total,
      0,
    );
  },
);

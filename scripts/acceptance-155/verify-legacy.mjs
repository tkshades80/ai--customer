import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { acceptanceInputs, sha256 } from './inputs.mjs';
import { startSupplierPreview, users } from './preview-fixture.mjs';

const inputs = await acceptanceInputs(process.argv[2]);
const legacy = inputs.manifest.legacy;
const fixture = await startSupplierPreview();
const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].find((candidate) => candidate && existsSync(candidate));
const browser = await chromium.launch({ executablePath });
const type = 'application/vnd.ms-excel';
const original = await inputs.verify(legacy.original);
const broken = await inputs.verify(legacy.corrupt);
try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const mobile = viewport.width < 500;
    const page = await browser.newPage({
      viewport,
      isMobile: mobile,
      hasTouch: mobile,
      httpCredentials: { username: 'reviewer', password: users.reviewer },
    });
    page.setDefaultTimeout(100000);
    await page.goto(fixture.base);
    if (mobile) await page.getByRole('button', { name: '展开导航' }).click();
    await page
      .getByRole('navigation', { name: '主导航', exact: true })
      .getByRole('link', { name: '素材库', exact: true })
      .click();
    if (!mobile) {
      for (const [stem, bytes] of [
        ['旧报价', original],
        ['旧报价坏件', broken],
      ]) {
        await page.getByRole('button', { name: '新建 / 导入', exact: true }).click();
        await page
          .getByRole('dialog', { name: '导入本地文件' })
          .getByLabel('选择本地文件')
          .setInputFiles({
            name: stem + '.xls',
            mimeType: type,
            buffer: bytes,
          });
        await page.getByRole('button', { name: '预览 ' + stem, exact: true }).waitFor();
        console.log('Imported', stem);
      }
    }
    await page.getByRole('button', { name: '预览 旧报价', exact: true }).click();
    console.log(viewport.width, 'opened legacy result');
    for (const { model, value } of legacy.expected) {
      await page.getByRole('heading', { name: model, exact: true }).waitFor();
      assert.equal(
        Number(await page.getByRole('textbox', { name: model + ' 参考价格' }).inputValue()),
        value,
      );
    }
    await page.getByRole('button', { name: '产品图片', exact: true }).click();
    const hashes = new Set();
    for (const { model, picture } of legacy.expected) {
      const card = page
        .locator('.supplier-picture-list article')
        .filter({ hasText: '建议核对 ' + model });
      const img = card.getByRole('img', { name: '同行配图建议' });
      await img.scrollIntoViewIfNeeded();
      await img.evaluate((image) => image.decode());
      assert.ok(await img.evaluate((image) => image.naturalWidth > 0));
      const response = await page.request.get(
        new URL(await img.getAttribute('src'), fixture.base).href,
      );
      assert.equal(response.status(), 200);
      hashes.add(sha256(await response.body()));
      await card.getByRole('button', { name: '查看来源' }).click();
      await page
        .getByRole('region', { name: '工作表原文' })
        .locator('.supplier-highlight')
        .filter({ hasText: picture })
        .waitFor();
      await page.getByRole('button', { name: '关闭原表' }).click();
    }
    assert.equal(hashes.size, legacy.expected.length);
    await page.getByRole('button', { name: '报价审核', exact: true }).click();
    const manual = page
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: 'LX-001', exact: true }) });
    await manual.getByRole('button', { name: '查看原表位置' }).click();
    const source = page.getByLabel('工作表原文');
    for (const { formula } of legacy.expected)
      await source.getByText('=' + formula, { exact: true }).waitFor();
    const dl = page.waitForEvent('download');
    await source.getByRole('link', { name: '下载原件 旧报价.xls', exact: true }).click();
    assert.deepEqual(await readFile(await (await dl).path()), original);
    await page.screenshot({
      path: join(fixture.path, 'legacy-' + viewport.width + '.png'),
      fullPage: true,
    });
    await page.getByRole('button', { name: '返回素材库', exact: true }).click();
    await page.getByRole('button', { name: '预览 旧报价坏件', exact: true }).click();
    await page
      .getByText('无法转换旧版 Excel。请在 Excel 中另存为 .xlsx 后重新上传。', { exact: true })
      .waitFor();
    if (mobile) await page.getByRole('button', { name: '文件信息' }).click();
    const badDownloadEvent = page.waitForEvent('download');
    await page.getByRole('link', { name: '下载原件', exact: true }).click();
    assert.deepEqual(await readFile(await (await badDownloadEvent).path()), broken);
    console.log(
      viewport.width,
      'verified formulas, distinct pictures, byte-exact original, and failed conversion recovery',
    );
    assert.equal(fixture.sendAttempts.length, 0);
    await page.close();
  }
  console.log('isolated evidence', fixture.path);
} finally {
  await browser.close();
  await fixture.close();
}

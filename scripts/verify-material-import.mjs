import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';

// Generate the three local files first with make-material-workbooks.py.
const dir = resolve(process.argv[2] || '.codex-tmp/material-size-qa');
const v1 = join(dir, 'catalog-v1.xlsx'),
  v2 = join(dir, 'catalog-v2.xlsx'),
  over = join(dir, 'catalog-over.xlsx');
assert.deepEqual(
  [v1, v2, over].map((p) => statSync(p).size),
  [52428800, 52428800, 52428801],
);
const scratch = resolve('.codex-tmp');
mkdirSync(scratch, { recursive: true });
const database = mkdtempSync(join(scratch, 'browser-'));
const proxy = process.env.MATERIAL_QA_PROXY;
if (proxy) assert.equal(new URL(proxy).hostname, '127.0.0.1');
const env = {
  BATCH_DB_PATH: join(database, 'materials.sqlite'),
  OUTREACH_DATA_DIR: join(database, 'outreach'),
  CONNECTIONS_PATH: join(database, 'connections.json'),
  PUBLIC_ORIGIN: proxy,
  DOCUMENT_MODEL_BASE_URL: 'https://vision.example.test/v1',
  DOCUMENT_MODEL_MODEL: 'fixture-vision',
  DOCUMENT_MODEL_API_KEY: 'fixture-key',
};
let visionCalls = 0;
const app = createApp({
  env,
  outreachServiceFactory: () => ({ mailboxes: { list: () => [] }, close() {} }),
  fetchImpl: async (url, init) => {
    if (url !== 'https://vision.example.test/v1/responses') throw Error('离线素材验收');
    const request = JSON.parse(init.body);
    assert.equal(request.model, 'fixture-vision');
    assert.match(request.input[0].content[1].image_url, /^data:image\/jpeg;base64,/u);
    if (++visionCalls === 1) return Response.json({ error: 'fixture' }, { status: 400 });
    const facts = [{ text: 'VQ-07 导轨宽度 37 mm', location: '顶部尺寸标注', page: 1 }];
    return Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: JSON.stringify({ facts, warnings: [] }) }],
        },
      ],
    });
  },
});
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
let browser;
try {
  await new Promise((ok, fail) =>
    app.once('error', fail).listen(Number(process.env.MATERIAL_QA_PORT || 0), '127.0.0.1', ok),
  );
  env.PORT = String(app.address().port);
  const base = proxy || 'http://127.0.0.1:' + env.PORT;
  const executablePath = [
    process.env.MAIL_BROWSER_PATH,
    String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
    String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((p) => p && existsSync(p));
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage(
    proxy
      ? {
          ignoreHTTPSErrors: true,
          httpCredentials: {
            username: process.env.MATERIAL_QA_USER,
            password: process.env.MATERIAL_QA_PASSWORD,
          },
        }
      : {},
  );
  const dialog = page.getByRole('region', { name: '素材详情' });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const preview = (name) => button('预览 ' + name).click();
  const close = () => button('返回素材库').click();
  async function choose(name, path, mode) {
    if (name === '选择文件上传') {
      await button('新建 / 导入').click();
      if (mode) await page.getByLabel('文档解析方式').selectOption(mode);
    }
    const chooser = page.waitForEvent('filechooser');
    await button(name).click();
    await (await chooser).setFiles(path);
  }
  async function verify(path, cell) {
    await page.reload();
    const first = dialog
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: 'ZX-01', exact: true }) });
    await first.getByText(cell, { exact: true }).waitFor();
    await dialog.getByRole('button', { name: '下一页' }).click();
    const last = dialog
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: 'ZX-16', exact: true }) });
    await last.getByText('Aluminium', { exact: true }).waitFor();
    const download = await dialog
      .getByRole('link', { name: '下载原件', exact: true })
      .getAttribute('href');
    const original = await page.request.get(new URL(download, base).href);
    assert.equal(original.status(), 200);
    assert.equal(digest(await original.body()), digest(readFileSync(path)));
    await original.dispose();
  }
  await page.goto(base + '/materials');
  await choose('选择文件上传', join(dir, 'product-photos.xlsx'));
  await preview('product-photos');
  for (const [model, width, price, channel] of [
    ['IMG-A01', '37 mm', '12.30', 0],
    ['IMG-B02', '52 mm', '15.70', 2],
    ['IMG-C03', '64 mm', '16.80', null],
    ['IMG-A01', '45 mm', '13.00', 1],
  ]) {
    const row = dialog
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: model, exact: true }) })
      .filter({ hasText: width });
    await row.getByText(width, { exact: true }).waitFor();
    await row.getByText(price, { exact: true }).waitFor();
    const photo = row.getByRole('img', { name: model + ' 配图' });
    if (channel === null) {
      assert.equal(await photo.count(), 0);
    } else {
      await photo.waitFor();
      await page.waitForFunction(
        (el) => el.complete && el.naturalWidth > 0,
        await photo.elementHandle(),
      );
      const pixel = await photo.evaluate((img) => {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return Array.from(ctx.getImageData(10, 10, 1, 1).data);
      });
      assert.ok(pixel[channel] > 100 && pixel[(channel + 1) % 3] < 50);
    }
  }
  for (const model of ['IMG-D04', 'IMG-D05']) {
    const row = dialog
      .locator('article')
      .filter({ has: page.getByRole('heading', { name: model, exact: true }) });
    await row.getByRole('img', { name: '跨行原图 · 产品目录 · 第 6–7 行' }).waitFor();
    assert.equal(await row.getByRole('img', { name: model + ' 配图' }).count(), 0);
  }
  console.log('PASS Excel 双语表头、两款产品、同型号不同原行、无图对照和跨行原图。');
  await close();
  await choose('选择文件上传', v1);
  await preview('catalog-v1');
  await verify(v1, 'Aluminium');
  await close();

  // The browser reads the actual file from disk for its native drag/drop event.
  const cdp = await page.context().newCDPSession(page);
  const area = page.getByRole('region', { name: '素材库' });
  await area.scrollIntoViewIfNeeded();
  const drop = await area.boundingBox();
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', {
      type,
      x: drop.x + 20,
      y: drop.y + 20,
      data: { items: [], files: [v2], dragOperationsMask: 1 },
    });
  }
  await button('导入所选文件（1）').click();
  await preview('catalog-v2');
  await verify(v2, 'Stainless steel');
  await close();
  await choose('选择文件上传', over);
  await preview('catalog-over');
  await verify(over, 'Stainless steel');
  await close();

  await preview('catalog-v1');
  await choose('上传新版本', v2);
  await dialog.getByText('已保存新版本', { exact: true }).waitFor();
  await verify(v2, 'Stainless steel');
  await choose('上传新版本', over);
  await dialog.getByText('已保存新版本', { exact: true }).waitFor();
  await verify(over, 'Stainless steel');
  await dialog.getByRole('button', { name: '历史版本' }).click();
  const versions = dialog.getByLabel('查看版本');
  assert.deepEqual(
    await versions.locator('option').evaluateAll((options) => options.map((o) => o.value)),
    ['3', '2', '1'],
  );
  await versions.selectOption('1');
  await button('查看所选版本原件').click();
  await dialog
    .locator('article')
    .filter({ has: page.getByRole('heading', { name: 'ZX-01', exact: true }) })
    .getByText('Aluminium', { exact: true })
    .waitFor();
  console.log(
    'PASS 选择、拖入和换版各 52,428,800 字节。刷新后验明 B2、第二页 B17 和整份原件 SHA-256。原上限加 1 字节可新建和换版，历史 v1 可读。',
  );
  await close();
  const pdf = join(database, 'catalog-page.pdf');
  const source = await browser.newPage();
  await source.setContent(
    '<p>Catalog ZX-16: 20 mm</p><p style="break-before:page">Catalog ZX-17: 30 mm</p>',
  );
  await source.pdf({ path: pdf });
  await source.close();
  await choose('选择文件上传', pdf, 'text_recognition');
  await preview('catalog-page');
  const sidebar = dialog.getByRole('complementary', { name: '文件侧栏' });
  const originalPage = (n) =>
    sidebar.getByRole('img', { name: 'catalog-page.pdf · 第 ' + n + ' 页' });
  async function loaded(img) {
    await img.waitFor();
    await page.waitForFunction(
      (el) => el.complete && el.naturalWidth > 0,
      await img.elementHandle(),
    );
  }
  await loaded(originalPage(1));
  await sidebar.getByRole('button', { name: '下一页' }).click();
  await loaded(originalPage(2));
  assert.equal(page.context().pages().length, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await button('原文预览').click();
  await loaded(originalPage(1));
  await sidebar.getByRole('button', { name: '下一页' }).click();
  await loaded(originalPage(2));
  assert.equal(page.context().pages().length, 1);
  await page.setViewportSize({ width: 1280, height: 720 });
  await dialog.locator('.kb-document-head').getByRole('button', { name: '文件信息' }).click();
  const download = await sidebar
    .getByRole('link', { name: '下载原件', exact: true })
    .getAttribute('href');
  const original = await page.request.get(new URL(download, base).href);
  assert.ok((await original.body()).equals(readFileSync(pdf)));
  console.log('PASS 桌面和手机在同页切换 PDF 两页，下载字节与原件一致。');
  await close();

  const imageCard = join(database, 'vision-card.png');
  const imageSource = await browser.newPage({ viewport: { width: 420, height: 220 } });
  await imageSource.setContent('<h1>VQ-07</h1><p>Rail width: 37 mm</p>');
  await imageSource.screenshot({ path: imageCard });
  await imageSource.close();
  await choose('选择文件上传', imageCard, 'asset_only');
  await preview('vision-card');
  await loaded(sidebar.getByRole('img', { name: 'vision-card.png' }));
  await dialog.locator('.kb-document-head').getByRole('button', { name: '文件信息' }).click();
  await sidebar.getByLabel('文档解析方式').selectOption('rich_layout_recognition');
  await sidebar.getByRole('button', { name: '重新解析' }).click();
  await dialog.getByRole('alert').waitFor();
  await sidebar.getByRole('button', { name: '重新解析' }).click();
  await dialog.getByRole('button', { name: '图像识别 · 1' }).click();
  await dialog.getByText('VQ-07 导轨宽度 37 mm', { exact: true }).waitFor();
  await dialog.getByText('图像识别 · fixture-vision', { exact: true }).waitFor();
  assert.equal(visionCalls, 2);
  console.log('PASS 模拟视觉服务首次失败，重新解析后按「图像识别」筛选并显示型号、规格和模型。');
  await close();
  const fileName = 'catalog-page';
  await page.getByRole('checkbox', { name: '选择 ' + fileName, exact: true }).check();
  page.once('dialog', (prompt) => prompt.accept());
  await button('停用').click();
  await button('预览 ' + fileName).waitFor({ state: 'hidden' });
  await page.goto(base + '/materials?status=archived');
  const enabled = page.getByRole('switch', { name: '启用 ' + fileName, exact: true });
  await enabled.waitFor();
  assert.equal(await enabled.getAttribute('aria-checked'), 'false');
  await enabled.click();
  await enabled.waitFor({ state: 'hidden' });
  await page.goto(base + '/materials?status=draft');
  await preview(fileName);
  await dialog.locator('.kb-document-head').getByRole('button', { name: '文件信息' }).click();
  await dialog.getByRole('button', { name: '审核通过' }).waitFor();
  console.log('PASS 在集合表停用文件、筛选停用记录并重新启用，恢复后需要审核。');
  await close();
  await page.goto(base + '/materials');
  await button('新建 / 导入').click();
  await page.getByLabel('文档解析方式').selectOption('asset_only');
  const quoteChooser = page.waitForEvent('filechooser');
  await button('选择文件上传').click();
  await (await quoteChooser).setFiles(resolve('tests/fixtures/quote-table.xlsx'));
  await preview('quote-table');
  const old = await dialog
    .getByRole('link', { name: '下载原件', exact: true })
    .getAttribute('href');
  await dialog.getByLabel('文档解析方式').selectOption('quote_catalog');
  await dialog.getByRole('button', { name: '重新解析' }).click();
  await dialog.getByText('QF-019', { exact: true }).first().waitFor();
  assert.equal(await dialog.getByLabel('文档解析方式').inputValue(), 'quote_catalog');
  const revised = await dialog
    .getByRole('link', { name: '下载原件', exact: true })
    .getAttribute('href');
  assert.notEqual(old, revised);
  page.once('dialog', (prompt) => prompt.dismiss());
  await button('永久删除素材').click();
  assert.equal((await page.request.get(new URL(revised, base).href)).status(), 200);
  page.once('dialog', (prompt) => prompt.accept());
  await button('永久删除素材').click();
  await dialog.waitFor({ state: 'hidden' });
  await button('预览 quote-table').waitFor({ state: 'hidden' });
  for (const href of [old, revised])
    assert.equal((await page.request.get(new URL(href, base).href)).status(), 404);
  console.log(
    'PASS 详情可将原件直发改为图文报价清单，取消删除保留素材，确认删除后新旧原件均不可下载。',
  );
} finally {
  await browser?.close();
  if (app.listening) await new Promise((ok) => app.close(ok));
  rmSync(database, { recursive: true, force: true });
}

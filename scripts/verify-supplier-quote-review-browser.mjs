import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { answerMailQuestion } from '../server/mail-knowledge.mjs';
import { ProductKnowledge } from '../server/product-knowledge.mjs';
import { startWhatsAppFixture, users } from '../tests/helpers/whatsapp-fixture.mjs';

const sample = process.argv[2];
if (!sample) throw Error('请提供 #53 的 supplier-S-v1.xlsx 路径');
const data = readFileSync(sample);
const target = resolve('.codex-tmp');
mkdirSync(target, { recursive: true });
const dir = mkdtempSync(join(target, 'supplier-158-'));
const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].find((candidate) => candidate && existsSync(candidate));
const browser = await chromium.launch({ executablePath });
try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])
    await verify(viewport);
} finally {
  await browser.close();
}

async function verify(viewport) {
  const profile = join(dir, String(viewport.width));
  mkdirSync(profile);
  const fixture = await startWhatsAppFixture({ authGateway: true });
  const mobile = viewport.width < 500;
  const context = await browser.newContext({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    httpCredentials: { username: 'owner', password: users.owner },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const base = fixture.origin;
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const row = (model) =>
    page.locator('article.pc-record').filter({
      has: page.getByRole('heading', { name: model, exact: true }),
    });
  const material = async () => {
    await button('预览 supplier-S-v1').click({ timeout: 65_000 });
    await button('报价审核').click();
    await page.getByRole('region', { name: '供应商报价区域' }).waitFor();
  };
  const original = page.getByRole('region', { name: '工作表原文' });
  const mapping = async () => {
    await button('确认区域映射').click();
    await button('预览改前改后').click();
    await button('确认此区域映射').click({ timeout: 65_000 });
    await page.getByText('区域映射已确认', { exact: true }).waitFor({ timeout: 65_000 });
  };
  let productId, documentId, knowledge;
  page.on('response', (response) => {
    const m = /\/api\/v1\/materials\/(pk_[a-f0-9]+)\/document\/(pd_[a-f0-9]+)\/rows\?/u.exec(
      response.url(),
    );
    if (m) [, productId, documentId] = m;
  });
  try {
    await page.goto(base);
    if (mobile) await button('展开导航').click();
    await page
      .getByRole('navigation', { name: '主导航', exact: true })
      .getByRole('link', { name: '素材库', exact: true })
      .click();
    await button('新建 / 导入').click();
    await page.getByLabel(/Excel 供应商/u).fill('演示供应商 S');
    const choosing = page.waitForEvent('filechooser');
    await button('选择文件上传').click();
    await (
      await choosing
    ).setFiles({
      name: 'supplier-S-v1.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: data,
    });
    await material();
    await mapping();
    const standard = row('WT-007');
    const conflicting = row('WT-008');
    const amount = standard.getByLabel('WT-007 参考价格', { exact: true });
    assert.equal(await amount.inputValue(), '2.75');
    await amount.fill('9.99');
    await amount.press('Escape');
    assert.equal(await amount.inputValue(), '2.75');
    await amount.fill('2.79');
    await amount.press('Enter');
    await page.getByText('报价校对已保存', { exact: true }).waitFor();
    await amount.fill('2.80');
    await standard.getByRole('heading', { name: 'WT-007', exact: true }).click();
    await page.getByText('报价校对已保存', { exact: true }).waitFor();
    await page.getByLabel('审核人', { exact: true }).fill('验收员');
    await standard.getByText('原值与校对记录', { exact: true }).click();
    await standard.getByText('人工值 2.80', { exact: true }).waitFor();
    await button('查看原文 D7', standard).click();
    await original.locator('.supplier-highlight').filter({ hasText: '2.75' }).waitFor();
    await button('关闭原表').click();
    await button('审核报价', standard).click();
    await page.getByText('报价已审核', { exact: true }).waitFor();
    await conflicting.getByText('核对冲突原文', { exact: true }).click();
    await button('在原表查看两处', conflicting).click();
    await original.locator('.supplier-highlight').filter({ hasText: '报价（USD／件）' }).waitFor();
    await original.locator('.supplier-highlight').filter({ hasText: 'EUR' }).waitFor();
    await original.locator('.supplier-highlight').filter({ hasText: 'G8' }).waitFor();
    await button('关闭原表').click();
    assert.equal(await button('审核报价', conflicting).count(), 0);
    knowledge = new ProductKnowledge(join(fixture.path, 'materials.sqlite'));
    const question = '请提供 WT-007 标准款 100 件的报价和图片。';
    const box = { knowledgeProductIds: [productId], website: 'https://fixture.test' };
    const options = () => knowledge.documents.photos.options([documentId], question);
    const reply = (ids, text) =>
      answerMailQuestion(knowledge, { ...box, knowledgeProductIds: ids }, text);
    assert.match(reply([productId], question).body, /USD 2\.80 \/ 件/u);
    assert.doesNotMatch(reply([], question).body, /2\.80/u);
    assert.doesNotMatch(reply([productId], '请问 WT-007 标准款报价？').body, /2\.80/u);
    assert.doesNotMatch(reply([productId], '请问 WT-008 箱装款 100 箱报价？').body, /5\.2/u);
    assert.deepEqual(knowledge.documents.photos.automatically(options(), question), []);

    const region = page.getByRole('combobox', { name: '报价区域' });
    await region.selectOption({ index: 1 });
    await mapping();
    await row('WT-007-H').getByLabel('WT-007-H 参考价格', { exact: true }).waitFor();
    await button('产品图片').click();
    const cards = page.locator('.supplier-picture-list article');
    const main = cards
      .filter({ has: page.getByRole('img', { name: '同行配图建议' }) })
      .filter({ hasText: /建议核对 WT-007 · 标准款/u });
    const shared = cards.filter({ hasText: /安装示意/u });
    const editor = page.getByRole('form', { name: '核对原表配图' });
    async function editPhoto(card, purpose, names) {
      await button('核对配图', card).click();
      await editor.getByLabel('配图用途').selectOption(purpose);
      for (const name of names) await editor.getByLabel(name).check();
      await editor.getByLabel('准许用作邮件附件').check();
      await button('保存配图审核', editor).click();
      await page.getByText('配图审核已保存', { exact: true }).waitFor();
    }
    await editPhoto(main, 'main', [/^WT-007 · 标准款/u]);
    await button('查看来源', shared).click();
    await original.getByRole('button', { name: 'H9', exact: true }).click();
    await original.locator('.supplier-highlight').filter({ hasText: '安装示意' }).waitFor();
    await button('关闭原表').click();
    await editPhoto(shared, 'shared', [/^WT-007 · 标准款/u, /^WT-007-H · 加强款/u]);
    const [attachment] = knowledge.documents.photos.automatically(options(), question);
    assert.equal(attachment.name, 'WT-007.jpg');
    const image =
      '/api/v1/materials/' + productId + '/document/' + documentId + '/photos/' + attachment.id;
    assert.deepEqual(
      await (await page.request.get(base + image)).body(),
      Buffer.from(attachment.contentBase64, 'base64'),
    );
    assert.ok(
      !knowledge.documents.photos
        .options([documentId], 'WT-010 备选款')
        .some((option) => option.photos.length),
    );
    assert.deepEqual(
      knowledge.documents.photos.automatically(options(), question + ' 不要图片'),
      [],
    );
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.modelCalls.length, 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.reload();
    await button('报价审核').click();
    await standard.getByText('已审核 · 验收员', { exact: true }).waitFor();
    assert.equal(await amount.inputValue(), '2.80');
    await button('返回素材库').click();
    await material();
    assert.equal(await amount.inputValue(), '2.80');
    console.log(
      JSON.stringify({
        viewport,
        model: 'WT-007',
        value: '2.80',
        attachment: attachment.size,
        sends: fixture.sent.length,
      }),
    );
  } catch (error) {
    await page.screenshot({ path: join(profile, 'failure.png'), fullPage: true }).catch(() => {});
    throw error;
  } finally {
    knowledge?.close();
    await context.close();
    await fixture.close();
  }
}

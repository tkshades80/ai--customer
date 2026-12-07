import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { acceptanceInputs, sha256 as sha } from './inputs.mjs';
import { materialClient, seedVideos } from './material-client.mjs';
import { startSupplierPreview, users } from './preview-fixture.mjs';

const inputs = await acceptanceInputs(process.argv[2]);
const { manifest } = inputs;
const preview = await startSupplierPreview();
const base = preview.base;
const client = materialClient(base);
const { api, headers, docPath, get, map, review, upload } = client;
const key = (sheet, row) => JSON.stringify([sheet, row]);
const draft = (subject) =>
  api('/outreach/conversations/' + preview.conversationIds[subject] + '/draft').then(
    ({ draft }) => draft,
  );
const apiThread = (subject) => '/outreach/conversations/' + preview.conversationIds[subject];
const pictureBytes = (attachment) => Buffer.from(attachment.contentBase64, 'base64');
async function originalFile(material, name) {
  const response = await fetch(base + '/api/v1' + docPath(material) + '?download=1', { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await inputs.verify(name));
}
async function originalPicture(material, assetId, attachment, sample) {
  const response = await fetch(base + '/api/v1' + docPath(material) + '/photos/' + assetId, {
    headers,
  });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(sha(pictureBytes(attachment)), sha(bytes), sample + ' 附件与审核原图');
  const source = await inputs.verify(sample);
  const expected = await sharp(source).stats();
  const actual = await sharp(bytes).stats();
  for (const [index, channel] of actual.channels.entries())
    assert.ok(
      Math.abs(channel.mean - expected.channels[index].mean) < 12,
      sample + ' RGB ' + index,
    );
  console.log('attachment', sample, attachment.name, bytes.length, sha(bytes));
}
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const row = (page, model) =>
  page
    .locator('article.pc-record')
    .filter({ has: page.getByRole('heading', { name: model, exact: true }) });
const status = (page, text) =>
  page.getByRole('status').filter({ hasText: text }).waitFor({ timeout: 65_000 });
const original = (page) => page.getByRole('region', { name: '工作表原文' });
async function uploadResult(page, saved) {
  const response = await saved;
  assert.ok(response.ok(), await response.text());
  const result = await response.json();
  if (!result.processingId) return result;
  const processed = await page.waitForResponse(
    (r) => r.url().endsWith('/processing/' + result.processingId) && r.status() !== 202,
    { timeout: 65_000 },
  );
  assert.ok(processed.ok(), await processed.text());
  return processed.json();
}
async function confirmMappings({ page, button }) {
  await button('报价审核').click();
  const regions = page.getByRole('combobox', { name: '报价区域' });
  assert.equal(await regions.locator('option').count(), 2);
  for (const index of [0, 1]) {
    await regions.selectOption({ index });
    await button('确认区域映射').click();
    await button('预览改前改后').click();
    await button('确认此区域映射').click();
    await status(page, '区域映射已确认');
    if (index === 0) assert.match(await regions.locator('option').nth(1).textContent(), /待确认/u);
  }
}
async function picture({ page }, card, purpose, models, reason) {
  await page.getByLabel('审核人', { exact: true }).fill('验收主管');
  if (reason) await page.getByLabel('确认原因（处理换版差异时必填）').fill(reason);
  await card.getByRole('button', { name: '核对配图', exact: true }).click();
  const editor = page.getByRole('form', { name: '核对原表配图' });
  await editor.getByLabel('配图用途').selectOption(purpose);
  for (const model of models) await editor.getByLabel(model).check();
  await editor.getByLabel('准许用作邮件附件').check();
  await editor.getByRole('button', { name: '保存配图审核', exact: true }).click();
  await status(page, '配图审核已保存');
}
const main = (page, model) =>
  page
    .locator('.supplier-picture-list article')
    .filter({ hasText: model })
    .filter({ has: page.getByRole('img', { name: '同行配图建议' }) });
async function importV1(R) {
  const { page, button } = R;
  await R.navigate('素材库');
  await button('新建 / 导入').click();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载供应商报价模板（.xlsx）' }).click();
  const template = new ExcelJS.Workbook();
  await template.xlsx.readFile(await (await download).path());
  assert.equal(template.worksheets[0].getCell('A1').value, '完整型号');
  assert.equal(template.worksheets[0].getCell('D1').value, '对客参考价');
  await page.getByLabel(/Excel 供应商/u).fill(manifest.supplier);
  const name = 'supplier-S-v1.xlsx';
  const saved = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes('/api/v1/materials?'),
  );
  await page
    .getByLabel('选择本地文件')
    .setInputFiles({ name, mimeType: mime, buffer: await inputs.verify(name) });
  const source = await uploadResult(page, saved);
  await button('预览 supplier-S-v1').click({ timeout: 65_000 });
  await confirmMappings(R);
  const choose = page.getByRole('combobox', { name: '报价区域' });
  await choose.selectOption({ index: 0 });
  const standard = row(page, 'WT-007');
  const amount = standard.getByLabel('WT-007 参考价格', { exact: true });
  await amount.fill('9.99');
  await amount.press('Escape');
  assert.equal(await amount.inputValue(), manifest.quotes['WT-007'].originalPrice);
  await amount.fill(manifest.quotes['WT-007'].reviewedPrice);
  await amount.press('Enter');
  await status(page, '报价校对已保存');
  await page.getByLabel('审核人', { exact: true }).fill('验收主管');
  await standard.getByRole('button', { name: '审核报价', exact: true }).click();
  await status(page, '报价已审核');
  await row(page, 'WT-008').getByText('核对冲突原文', { exact: true }).click();
  await row(page, 'WT-008').getByRole('button', { name: '在原表查看两处' }).click();
  await original(page)
    .locator('.supplier-highlight')
    .filter({ hasText: '报价（USD／件）' })
    .waitFor();
  await original(page).locator('.supplier-highlight').filter({ hasText: 'EUR' }).waitFor();
  await original(page).locator('.supplier-highlight').filter({ hasText: 'G8' }).waitFor();
  await button('关闭原表').click();
  await choose.selectOption({ index: 1 });
  await row(page, 'WT-007-H').getByRole('button', { name: '审核报价', exact: true }).click();
  await status(page, '报价已审核');
  await page.reload();
  await button('报价审核').click();
  await page.getByRole('region', { name: '供应商报价区域' }).waitFor();
  await choose.selectOption({ index: 0 });
  assert.equal(await amount.inputValue(), manifest.quotes['WT-007'].reviewedPrice);
  await button('产品图片').click();
  await picture(R, main(page, '建议核对 WT-007 · 标准款'), 'main', [/^WT-007 · 标准款/u]);
  await picture(R, main(page, '建议核对 WT-007-H · 加强款'), 'main', [/^WT-007-H · 加强款/u]);
  return source;
}
async function replaceByV2(R, source) {
  const { page, button } = R;
  await R.navigate('素材库');
  await button('预览 supplier-S-v1').click();
  await button('文件信息').click();
  const choosing = page.waitForEvent('filechooser');
  const saved = page.waitForResponse(
    (r) =>
      r.request().method() === 'POST' &&
      r.url().includes('/api/v1/materials/' + source.id + '/versions'),
  );
  await button('上传新版本').click();
  const name = 'supplier-S-v2.xlsx';
  await (await choosing).setFiles({ name, mimeType: mime, buffer: await inputs.verify(name) });
  const revised = await uploadResult(page, saved);
  await status(page, '已保存新版本');
  await button('关闭文件信息').click();
  await confirmMappings(R);
  const comparison = page.getByRole('region', { name: '报价换版' });
  await comparison
    .locator('summary')
    .filter({ hasText: /^换版对照/u })
    .click();
  const difference = (pattern) =>
    comparison.locator('.supplier-difference').filter({
      has: page.locator('summary').filter({ hasText: pattern }),
    });
  const standard = difference(/^WT-007 · 标准款 · 可沿用/u);
  await standard.locator('summary').click();
  for (const [file, cell] of [
    ['supplier-S-v1.xlsx', 'D7'],
    [name, 'D8'],
  ]) {
    await standard.getByRole('button', { name: '查看' + file + '原表' }).click();
    await original(page).locator('.supplier-highlight').filter({ hasText: cell }).waitFor();
    await button('关闭原表').click();
  }
  await page.screenshot({ path: join(preview.path, 'mobile-v2-comparison.png') });
  return {
    revised,
    async confirmChanges() {
      const changed = difference(/^WT-007-H · 加强款 · 待核对报价/u);
      await changed.locator('summary').click();
      await page.getByLabel('换版审核人').fill('验收主管');
      await page.getByLabel('换版确认原因').fill('供应商已更新金额与装箱单位');
      await changed.getByRole('button', { name: '确认新版报价' }).click();
      await status(page, '换版审核已保存');
      await button('产品图片').click();
      await picture(
        R,
        main(page, '建议核对 WT-007-H · 加强款'),
        'main',
        [/^WT-007-H · 加强款/u],
        '已核对新版橙色加强款',
      );
    },
  };
}
let browser;
try {
  assert.equal((await fetch(base)).status, 401);
  const executablePath = [
    process.env.MAIL_BROWSER_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
  ].find((candidate) => candidate && existsSync(candidate));
  browser = await chromium.launch({ executablePath });
  async function session(width, username = 'sales') {
    const ctx = await browser.newContext({
      viewport: { width, height: width === 1440 ? 900 : 844 },
      isMobile: width < 500,
      hasTouch: width < 500,
      acceptDownloads: true,
      httpCredentials: { username, password: users[username] },
    });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('page error', e.message));
    page.on('dialog', (d) => d.accept());
    const button = (name) => page.getByRole('button', { name, exact: true });
    async function navigate(name) {
      await page.goto(base);
      if (width < 500) await button('展开导航').click();
      await page.locator('#workspace-navigation').getByRole('link', { name, exact: true }).click();
    }
    async function inbox(mailbox = 'A') {
      await navigate('邮件中心');
      await page.getByRole('tab', { name: /收件箱/ }).click();
      await page
        .getByRole('combobox', { name: '筛选会话邮箱' })
        .selectOption(preview.accounts[mailbox].id);
    }
    async function open(subject) {
      await page.getByText(subject, { exact: true }).first().click({ timeout: 10000 });
      await button('AI起草').waitFor({ timeout: 10000 });
    }
    async function generate(subject) {
      const change = page.waitForResponse(
        (r) => r.url().includes('/generate-draft') && r.request().method() === 'POST',
      );
      await button('AI起草').click();
      const response = await change;
      assert.equal(response.status(), 200, await response.text());
      const saved = (await response.json()).draft;
      assert.equal(saved.conversationId, preview.conversationIds[subject]);
      await page.getByText('草稿已保存', { exact: true }).waitFor();
      return saved;
    }
    async function evidence() {
      const summary = page.locator('details.mail-material-review > summary');
      await summary.click();
      return page.locator('.mail-material-review');
    }
    async function add(name) {
      await button('添加附件').click();
      const modal = page.getByRole('dialog', { name: '添加回复附件' });
      await modal
        .getByRole('button', { name: '添加 ' + name, exact: true })
        .click({ timeout: 10000 });
      await modal.waitFor({ state: 'hidden' });
    }
    return { ctx, page, button, navigate, inbox, open, generate, evidence, add };
  }
  const R = await session(1440, 'reviewer');
  const D = await session(1440);
  const M = await session(390);
  const reviewerMobile = await session(390, 'reviewer');
  async function enable(names, mailbox = preview.accounts.A.email) {
    await D.navigate('邮件中心');
    await D.page.getByRole('tab', { name: '邮箱管理' }).click();
    const card = D.page.locator('.outreach-mailbox-card').filter({
      has: D.page.getByRole('heading', { name: mailbox, exact: true }),
    });
    await card.getByRole('link', { name: '自动回复设置' }).click();
    await D.page.locator('summary').filter({ hasText: '引用资料' }).click();
    for (const name of ['supplier-S-v1', 'supplier-T']) {
      const choice = D.page.getByRole('checkbox', { name: '选择 ' + name, exact: true });
      if (name === 'supplier-T' && !(await choice.count()) && !names.includes(name)) continue;
      await choice.setChecked(names.includes(name));
    }
    await D.button('保存设置').click();
    await D.page.getByText('设置已保存', { exact: true }).waitFor();
  }
  const S = await importV1(R);
  await originalFile(S, 'supplier-S-v1.xlsx');
  const sdetail = await get(S);
  const regular = key(manifest.worksheet, 7);
  const reinforced = key(manifest.worksheet, 13);
  const figures = sdetail.documents[0].extraction.figures;
  const sharedKey = figures.find((figure) => figure.range === 'H7:H8').reviewKey;
  await enable(['supplier-S-v1']);
  const beforeVideos = preview.modelCalls.length;
  await seedVideos(client, inputs);
  assert.equal(preview.modelCalls.length, beforeVideos);
  await D.inbox();
  await D.open('标准款正例');
  const A = await D.generate('标准款正例');
  assert.match(A.bodyText, /USD 2\.80\/件.*起订量为 100 件/u);
  const receipt = (session, text) =>
    session.page.getByRole('textbox', { name: '回复正文' }).filter({ hasText: text });
  await receipt(D, /USD 2\.80\/件.*起订量为 100 件/u).waitFor();
  await D.button('展开写信').click();
  await D.page.screenshot({ path: join(preview.path, 'desktop-quote-body.png') });
  await D.button('收起写信').click();
  assert.equal(A.attachments.length, 1);
  assert.equal(A.materialReview.items[0].fields.find((f) => f.field === '参考价格').raw, '2.75');
  const evidence = await D.evidence();
  await evidence.getByRole('button', { name: '查看原表位置', exact: true }).first().click();
  const v1Evidence = evidence.getByRole('region', { name: '工作表原文' });
  await v1Evidence.locator('.supplier-highlight').filter({ hasText: '2.75' }).waitFor();
  await v1Evidence.locator('.supplier-highlight').filter({ hasText: 'D7' }).waitFor();
  const img = A.materialReview.items.find((i) => i.kind === 'picture' && i.used);
  assert.equal(img.documentId, S.documentId);
  await originalPicture(S, img.assetId, A.attachments[0], 'standard.png');
  const sharedUnavailable = await api(
    apiThread('标准款正例') + '/material-attachments?sourceId=' + A.replyToMessageId,
  );
  assert.ok(!sharedUnavailable.choices.some((choice) => choice.purpose === 'shared'));
  await D.page.screenshot({ path: join(preview.path, 'desktop-quote.png') });
  await D.inbox();
  await D.open('标准款正例');
  const reopenedA = await draft('标准款正例');
  assert.equal(reopenedA.bodyText, A.bodyText);
  await receipt(D, /USD 2\.80\/件.*起订量为 100 件/u).waitFor();
  assert.deepEqual(reopenedA.attachments, A.attachments);
  assert.equal(reopenedA.replyToMessageId, A.replyToMessageId);
  await D.inbox();
  await D.open('加强款旧草稿');
  const old = await D.generate('加强款旧草稿');
  assert.match(old.bodyText, /USD 3\.40\/套.*30 套/u);
  const oldPicture = old.materialReview.items.find((item) => item.kind === 'picture' && item.used);
  await originalPicture(S, oldPicture.assetId, old.attachments[0], 'reinforcedV1.png');
  for (const [subject, pictures] of [
    ['缺数量对照', 1],
    ['缺配置对照', 0],
    ['箱装款冲突对照', 0],
    ['明确拒图', 0],
  ]) {
    await D.inbox();
    await D.open(subject);
    const value = await D.generate(subject);
    if (subject === '明确拒图') {
      assert.match(value.bodyText, /USD 2\.80/u);
    } else {
      assert.doesNotMatch(value.bodyText, /\b(?:USD|EUR)\b|2\.80|3\.40/u);
    }
    assert.equal(value.attachments.length, pictures, subject);
    if (pictures)
      assert.deepEqual(pictureBytes(value.attachments[0]), pictureBytes(A.attachments[0]));
  }
  await D.inbox();
  await D.open('标准款安装图');
  const beforeShared = await D.generate('标准款安装图');
  const sharedCard = R.page
    .locator('.supplier-picture-list article')
    .filter({ hasText: '安装示意' });
  await picture(R, sharedCard, 'shared', [/^WT-007 · 标准款/u, /^WT-007-H · 加强款/u]);
  const sharedChoices = await api(
    apiThread('标准款安装图') + '/material-attachments?sourceId=' + beforeShared.replyToMessageId,
  );
  const shared = sharedChoices.choices.find((i) => i.purpose === 'shared');
  assert.ok(shared);
  for (const subject of ['箱装款冲突对照', '明确拒图']) {
    const saved = await draft(subject);
    const options = await api(
      apiThread(subject) + '/material-attachments?sourceId=' + saved.replyToMessageId,
    );
    assert.ok(!options.choices.some((item) => item.purpose === 'shared'), subject);
  }
  await D.add(shared.name);
  const sharedDraft = await draft('标准款安装图');
  assert.equal(sharedDraft.attachments.length, 2);
  const sharedItem = sharedDraft.materialReview.items.find(
    (item) => item.kind === 'picture' && item.purpose === 'shared',
  );
  await originalPicture(
    S,
    sharedItem.assetId,
    sharedDraft.attachments.find((item) => item.name === shared.name),
    'shared.png',
  );
  await review(S, {
    action: 'picture',
    key: sharedKey,
    purpose: 'detail',
    keys: [regular],
    allowAttachment: true,
  });
  await D.inbox();
  await D.open('标准款正例');
  const details = await api(
    apiThread('标准款正例') + '/material-attachments?sourceId=' + A.replyToMessageId,
  );
  const detailChoice = details.choices.find((i) => i.purpose === 'detail');
  assert.ok(detailChoice);
  await D.add(detailChoice.name);
  const detailDraft = await draft('标准款正例');
  assert.equal(detailDraft.attachments.length, 2);
  const detailItem = detailDraft.materialReview.items.find(
    (item) => item.kind === 'picture' && item.purpose === 'detail',
  );
  await originalPicture(
    S,
    detailItem.assetId,
    detailDraft.attachments.find((item) => item.name === detailChoice.name),
    'shared.png',
  );
  await review(S, {
    action: 'picture',
    key: sharedKey,
    purpose: 'shared',
    keys: [regular, reinforced],
    allowAttachment: true,
  });
  for (const [subject, name] of [
    ['工厂制作演示', 'curtain-production.mp4'],
    ['公司宣传片', 'company-profile.mp4'],
  ]) {
    await D.inbox();
    await D.open(subject);
    const value = await D.generate(subject);
    assert.equal(value.attachments.length, 0);
    assert.equal(value.materialReview?.items.length ?? 0, 0);
    const opts = await api(
      apiThread(subject) + '/material-attachments?sourceId=' + value.replyToMessageId,
    );
    assert.deepEqual(
      opts.choices
        .filter((i) => i.kind === 'video')
        .map((i) => i.name)
        .sort(),
      ['company-profile.mp4', 'curtain-production.mp4'],
    );
    await D.add(name);
    await D.inbox();
    await D.open(subject);
    await D.button('移除附件 ' + name).waitFor();
    const after = await draft(subject);
    assert.equal(after.attachments[0].name, name);
    assert.deepEqual(pictureBytes(after.attachments[0]), await inputs.verify(name));
    console.log(
      'manual original',
      name,
      after.attachments[0].size || pictureBytes(after.attachments[0]).length,
      manifest.testedMaterials[name].sha256,
    );
  }
  const T = await upload(
    'supplier-T.xlsx',
    await inputs.verify('supplier-T.xlsx'),
    'quote_catalog',
    '演示供应商 T',
  );
  await map(T);
  await review(T, { action: 'approve', keys: [key('另一供应商', 3)] });
  await enable(['supplier-S-v1', 'supplier-T']);
  await D.inbox();
  await D.open('标准款正例');
  const summary = await D.evidence();
  await summary.getByRole('button', { name: '按当前资料重新起草' }).click();
  await D.page.getByText('同一询价有多条报价，请核对原文并选择适用来源', { exact: true }).waitFor();
  const multi = await draft('标准款正例');
  assert.doesNotMatch(multi.bodyText, /\bUSD\b/u);
  assert.equal(multi.materialReview.items.filter((i) => i.selectable).length, 2);
  const selected = D.page.waitForResponse(
    (r) => r.url().includes('/generate-draft') && r.request().method() === 'POST',
  );
  await summary
    .locator('article')
    .filter({ hasText: 'supplier-T.xlsx' })
    .getByRole('button', { name: '采用此报价' })
    .click();
  const chooseResponse = await selected;
  assert.equal(chooseResponse.status(), 200, await chooseResponse.text());
  const chosen = await draft('标准款正例');
  assert.match(chosen.bodyText, /USD 3\.10\/件.*100 件/u);
  assert.equal(chosen.materialReview.items.find((i) => i.used).status, 'used');
  await enable(['supplier-S-v1']);
  await M.inbox('B');
  await M.open('只给邮箱 A 选表的对照');
  const B = await M.generate('只给邮箱 A 选表的对照');
  assert.doesNotMatch(B.bodyText, /\bUSD\b|2\.80/u);
  assert.equal(B.materialReview.items.length, 0);
  assert.equal(B.attachments.length, 0);
  await M.inbox();
  await M.open('加强款旧草稿');
  const { revised: v2, confirmChanges } = await replaceByV2(reviewerMobile, S);
  await originalFile(v2, 'supplier-S-v2.xlsx');
  await M.inbox();
  await M.open('加强款旧草稿');
  const historical = await draft('加强款旧草稿');
  assert.equal(historical.bodyText, old.bodyText);
  assert.deepEqual(historical.attachments, old.attachments);
  await receipt(M, /USD 3\.40\/套.*起订量为 30 套/u).waitFor();
  assert.ok(
    historical.materialReview.items.some((i) => i.kind === 'quote' && i.status === 'stale'),
  );
  assert.ok(
    historical.materialReview.items.some((i) => i.kind === 'picture' && i.status === 'stale'),
  );
  const oldEvidence = await M.evidence();
  await oldEvidence.getByRole('button', { name: '查看原表位置', exact: true }).first().click();
  await oldEvidence
    .getByRole('region', { name: '工作表原文' })
    .locator('.supplier-highlight')
    .filter({ hasText: '3.40' })
    .waitFor();
  await oldEvidence
    .getByRole('region', { name: '工作表原文' })
    .locator('.supplier-highlight')
    .filter({ hasText: 'E13' })
    .waitFor();
  await M.page.screenshot({ path: join(preview.path, 'mobile-old-quote.png') });
  await M.inbox();
  await M.open('新版期间标准款');
  const continued = await M.generate('新版期间标准款');
  assert.match(continued.bodyText, /USD 2\.80\/件.*100 件/u);
  assert.deepEqual(pictureBytes(continued.attachments[0]), pictureBytes(A.attachments[0]));
  await M.inbox();
  await M.open('加强款新版待核对');
  const pending = await M.generate('加强款新版待核对');
  assert.doesNotMatch(pending.bodyText, /USD|3\.40|3\.90/u);
  assert.equal(pending.attachments.length, 0);
  await confirmChanges();
  await M.inbox();
  await M.open('加强款新版待核对');
  assert.equal((await draft('加强款新版待核对')).bodyText, pending.bodyText);
  const pendingEvidence = await M.evidence();
  const regeneration = M.page.waitForResponse(
    (r) => r.url().includes('/generate-draft') && r.request().method() === 'POST',
  );
  await pendingEvidence.getByRole('button', { name: '按当前资料重新起草' }).click();
  const regenerationResponse = await regeneration;
  assert.ok(regenerationResponse.ok(), await regenerationResponse.text());
  const newDraft = (await regenerationResponse.json()).draft;
  assert.match(newDraft.bodyText, /USD 3\.90\/盒.*30 盒/u);
  await receipt(M, /USD 3\.90\/盒.*起订量为 30 盒/u).waitFor();
  assert.equal(newDraft.attachments.length, 1);
  const newPic = newDraft.materialReview.items.find((i) => i.kind === 'picture' && i.used);
  assert.equal(newPic.documentId, v2.documentId);
  await originalPicture(v2, newPic.assetId, newDraft.attachments[0], 'reinforcedV2.png');
  await pendingEvidence.getByRole('button', { name: '查看原表位置', exact: true }).first().click();
  await original(M.page).locator('.supplier-highlight').filter({ hasText: 'B13' }).waitFor();
  await M.page.screenshot({ path: join(preview.path, 'mobile-v2-quote.png') });
  await M.button('关闭原表').click();
  await M.page.locator('details.mail-material-review > summary').click();
  await M.button('展开写信').click();
  await M.page.screenshot({ path: join(preview.path, 'mobile-v2-quote-body.png') });
  await M.button('收起写信').click();
  assert.notEqual(newDraft.attachments[0].contentBase64, old.attachments[0].contentBase64);
  const stillHistorical = await draft('加强款旧草稿');
  assert.equal(stillHistorical.bodyText, old.bodyText);
  assert.deepEqual(stillHistorical.attachments, old.attachments);
  await M.inbox();
  await M.open('无资料对照');
  const no = await M.generate('无资料对照');
  assert.doesNotMatch(no.bodyText, /\bUSD\b|2\.80|3\.90/u);
  assert.equal(no.attachments.length, 0);
  assert.equal(preview.sendAttempts.length, manifest.controls.externalSends);
  assert.deepEqual(JSON.parse(await readFile(join(preview.path, 'send-attempts.json'))), []);
  assert.ok(!preview.modelCalls.includes('ocr') && !preview.modelCalls.includes('vision'));
  console.log('isolated evidence', preview.path);
  for (const subject of ['加强款旧草稿', '无资料对照', '工厂制作演示']) {
    const durations = [];
    let count;
    for (let i = 0; i < 12; i++) {
      const before = performance.now();
      const body = await draft(subject);
      durations.push(performance.now() - before);
      count = Buffer.byteLength(JSON.stringify(body));
    }
    durations.sort((a, b) => a - b);
    console.log(
      'draft read',
      subject,
      'median',
      durations[6].toFixed(2),
      'max',
      durations.at(-1).toFixed(2),
      'bytes',
      count,
    );
  }
  console.log(
    'PASS browser desktop 1440x900, mobile 390x844; quote source, positive and controls, two-supplier selection, shared photo, old snapshots and zero SMTP sends',
  );
} catch (error) {
  for (const [index, context] of (browser?.contexts() || []).entries()) {
    const [page] = context.pages();
    if (page)
      await page
        .screenshot({ path: join(preview.path, 'inbox-error-' + index + '.png') })
        .catch(() => {});
  }
  console.error('isolated evidence', preview.path);
  throw error;
} finally {
  await browser?.close();
  await preview.close();
}

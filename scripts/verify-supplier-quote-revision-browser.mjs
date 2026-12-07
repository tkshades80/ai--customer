import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { answerMailQuestion } from '../server/mail-knowledge.mjs';
import { ProductKnowledge } from '../server/product-knowledge.mjs';
import { MaterialLibrary } from '../server/materials.mjs';
import { mapQuoteRegion } from '../server/quote-mapping.mjs';
import { effectiveSupplierQuote } from '../server/supplier-quote-revisions.mjs';
import { scopedPhotoDocs } from '../server/workbook-photos.mjs';
import { startWhatsAppFixture, users } from '../tests/helpers/whatsapp-fixture.mjs';

const folder = process.argv[2];
if (!folder) throw Error('请提供 #53 合成样例目录');
const sample = (name) => readFileSync(resolve(folder, name));
const first = 'supplier-S-v1.xlsx';
const revised = 'supplier-S-v2.xlsx';
const manifest = JSON.parse(sample('expected.json'));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].find((candidate) => candidate && existsSync(candidate));
if (!process.env.REVISION_BROWSER_WIDTH) await verifyRecovery();
const browser = process.env.REVISION_SERVICE_ONLY
  ? null
  : await chromium.launch({ executablePath });
try {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])
    if (
      browser &&
      (!process.env.REVISION_BROWSER_WIDTH ||
        viewport.width === Number(process.env.REVISION_BROWSER_WIDTH))
    )
      await verify(viewport);
} finally {
  await browser?.close();
}

async function verify(viewport) {
  const fixture = await startWhatsAppFixture({ authGateway: true });
  const mobile = viewport.width < 500;
  const context = await browser.newContext({
    viewport,
    isMobile: mobile,
    hasTouch: mobile,
    httpCredentials: { username: 'owner', password: users.owner },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  const base = fixture.origin;
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const row = (model) =>
    page.locator('article.pc-record').filter({
      has: page.getByRole('heading', { name: model, exact: true }),
    });
  const api = '/api/v1/materials';
  const result = (name) =>
    page.getByRole('status').filter({ hasText: name }).waitFor({ timeout: 65_000 });
  const original = page.getByRole('region', { name: '工作表原文' });
  let materialId, documentId, knowledge;
  page.on('response', (response) => {
    const m = /\/api\/v1\/materials\/(pk_[a-f0-9]+)\/document\/(pd_[a-f0-9]+)\/rows\?/u.exec(
      response.url(),
    );
    if (m) [, materialId, documentId] = m;
  });

  async function attach(name, label) {
    if (mobile && label === '上传新版本') await button('文件信息').click();
    const receiving = page.waitForEvent('filechooser');
    await button(label).click();
    await (
      await receiving
    ).setFiles({
      name,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: sample(name),
    });
    if (label === '上传新版本') {
      await result('已保存新版本');
      if (mobile) await button('关闭文件信息').click();
    }
  }
  async function mapping(index) {
    await page.getByRole('combobox', { name: '报价区域' }).selectOption({ index });
    await button('确认区域映射').click();
    await button('预览改前改后').click();
    await button('确认此区域映射').click({ timeout: 65_000 });
    await result('区域映射已确认');
  }
  async function photo(model, configuration, reason = '') {
    const label = model + ' · ' + configuration;
    const card = page
      .locator('.supplier-picture-list article')
      .filter({
        hasText: '建议核对 ' + label,
      })
      .filter({ has: page.getByRole('img', { name: '同行配图建议' }) });
    await page.getByLabel('审核人', { exact: true }).fill('验收员');
    if (reason) await page.getByLabel('确认原因（处理换版差异时必填）').fill(reason);
    await button('核对配图', card).click();
    const editor = page.getByRole('form', { name: '核对原表配图' });
    await editor.getByLabel('配图用途').selectOption('main');
    await editor.getByLabel(new RegExp('^' + label, 'u')).check();
    await editor.getByLabel('准许用作邮件附件').check();
    await button('保存配图审核', editor).click();
    await result('配图审核已保存');
  }
  const askA = '请提供 WT-007 标准款 100 件的报价和图片。';
  const askH1 = '请提供 WT-007-H 加强款 30 套的报价和图片。';
  const askH2 = '请提供 WT-007-H 加强款 30 盒的报价和图片。';
  const box = (selected = true) => ({
    knowledgeProductIds: selected ? [materialId] : [],
    website: 'https://fixture.test',
  });
  const ask = (query, selected = true) => answerMailQuestion(knowledge, box(selected), query);
  const images = (query, selected = true) => {
    const service = knowledge.documents.photos;
    return service.automatically(
      service.options(scopedPhotoDocs(knowledge, box(selected), Date.now(), query), query),
      query,
    );
  };
  const evidence = async (doc, attachment) => {
    const response = await page.request.get(
      base + api + '/' + materialId + '/document/' + doc + '/photos/' + attachment.id,
    );
    assert.equal(response.status(), 200);
    const bytes = await response.body();
    assert.deepEqual(bytes, Buffer.from(attachment.contentBase64, 'base64'));
    return hash(bytes);
  };
  const workbook = async (doc, file) => {
    const response = await page.request.get(
      base + api + '/' + materialId + '/document/' + doc + '?download=1',
    );
    assert.equal(response.status(), 200);
    const bytes = await response.body();
    assert.deepEqual(bytes, sample(file));
    if (manifest.testedMaterials[file])
      assert.equal(hash(bytes), manifest.testedMaterials[file].sha256);
  };
  function pending() {
    assert.match(ask(askA).body, /USD 2\.80 \/ 件/u);
    assert.doesNotMatch(ask(askH1).body, /3\.40|3\.90/u);
    assert.doesNotMatch(ask(askH2).body, /3\.40|3\.90/u);
    assert.equal(images(askA).length, 1);
    assert.equal(images(askH1).length, 0);
    assert.deepEqual(images(askA, false), []);
    assert.doesNotMatch(ask(askA, false).body, /2\.80/u);
  }

  try {
    await page.goto(base);
    if (mobile) await button('展开导航').click();
    await page
      .getByRole('navigation', { name: '主导航', exact: true })
      .getByRole('link', { name: '素材库', exact: true })
      .click();
    await button('新建 / 导入').click();
    await page.getByLabel(/Excel 供应商/u).fill(manifest.supplier);
    await attach(first, '选择文件上传');
    await button('预览 supplier-S-v1').click({ timeout: 65_000 });
    await button('报价审核').click();
    await page.getByRole('region', { name: '供应商报价区域' }).waitFor();
    await mapping(0);
    const amount = row('WT-007').getByLabel('WT-007 参考价格', { exact: true });
    assert.equal(await amount.inputValue(), '2.75');
    await amount.fill('2.80');
    await amount.press('Enter');
    await result('报价校对已保存');
    const reviewer = page.getByLabel('审核人', { exact: true });
    await reviewer.fill('验收员');
    await button('审核报价', row('WT-007')).click();
    await result('报价已审核');
    await mapping(1);
    await button('审核报价', row('WT-007-H')).click();
    await result('报价已审核');
    await button('审核报价', row('WT-010')).click();
    await result('报价已审核');
    const oldDoc = documentId;
    await button('产品图片').click();
    await photo('WT-007', '标准款');
    await photo('WT-007-H', '加强款');
    knowledge = new ProductKnowledge(join(fixture.path, 'materials.sqlite'));
    const oldProduct = knowledge.get(materialId);
    const oldPhotos = [images(askA)[0], images(askH1)[0]];
    assert.ok(oldPhotos.every(Boolean));
    assert.match(ask(askH1).body, /USD 3\.40 \/ 套/u);
    const [standardSha, blueSha] = await Promise.all(
      oldPhotos.map((attachment) => evidence(oldDoc, attachment)),
    );
    await workbook(oldDoc, first);

    await attach(revised, '上传新版本');
    pending();
    const newDoc = knowledge.get(materialId).documentIds[0];
    assert.notEqual(newDoc, oldDoc);
    await workbook(newDoc, revised);
    await button('报价审核').click();
    await mapping(0);
    await mapping(1);
    const comparison = page.getByRole('region', { name: '报价换版' });
    await comparison
      .locator('summary')
      .filter({ hasText: /^换版对照/u })
      .click();
    const difference = (pattern) =>
      comparison.locator('.supplier-difference').filter({
        has: page.locator('summary').filter({ hasText: pattern }),
      });
    const moved = difference(/^WT-007 · 标准款 · 可沿用/u);
    await moved.locator('summary').click();
    await button('查看supplier-S-v1.xlsx原表', moved).click();
    await original.locator('.supplier-highlight').filter({ hasText: 'D7' }).waitFor();
    await button('关闭原表').click();
    await button('查看supplier-S-v2.xlsx原表', moved).click();
    await original.locator('.supplier-highlight').filter({ hasText: 'D8' }).waitFor();
    await button('关闭原表').click();
    await page.getByLabel('换版审核人').fill('验收员');
    await button('沿用上版审核', moved).click();
    await result('换版审核已保存');
    const movedPicture = difference(/^WT-007 标准款 · 可沿用/u);
    await movedPicture.locator('summary').click();
    await button('沿用上版审核', movedPicture).click();
    await result('换版审核已保存');
    assert.equal(await evidence(newDoc, images(askA)[0]), standardSha);
    const changed = difference(/^WT-007-H · 加强款 · 待核对报价/u);
    await changed.locator('summary').click();
    await page.getByLabel('换版确认原因').fill('供应商已更新金额和装箱口径');
    await button('确认新版报价', changed).click();
    await result('换版审核已保存');
    assert.match(ask(askH2).body, /USD 3\.90 \/ 盒/u);
    assert.equal(images(askH2).length, 0);
    const missing = difference(/^WT-010 · 备选款 · 新版未找到/u);
    await missing.locator('summary').click();
    await page.getByLabel('换版确认原因').fill('已核对新版整个报价区域');
    await button('确认只保留历史', missing).click();
    await result('换版审核已保存');
    assert.doesNotMatch(ask('WT-010 备选款报价').body, /7\./u);
    await button('产品图片').click();
    await photo('WT-007-H', '加强款', '新版橙色主图已对照原表');
    const orangeSha = await evidence(newDoc, images(askH2)[0]);
    assert.notEqual(blueSha, orangeSha);
    assert.equal(await evidence(oldDoc, oldPhotos[1]), blueSha);

    const later = knowledge.get(materialId);
    await attach(first, '上传新版本');
    assert.equal(knowledge.get(materialId).version, later.version);
    assert.equal(knowledge.get(materialId).documentIds[0], newDoc);
    await page.reload();
    assert.equal(knowledge.get(materialId).documentIds[0], newDoc);
    assert.equal(await evidence(newDoc, images(askH2)[0]), orangeSha);
    assert.ok(later.version > oldProduct.version);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(fixture.sent.length, 0);
    assert.equal(fixture.modelCalls.length, 0);
    console.log(
      JSON.stringify({
        viewport,
        oldDoc,
        newDoc,
        standardSha,
        blueSha,
        orangeSha,
        sends: 0,
        models: 0,
      }),
    );
  } finally {
    knowledge?.close();
    await context.close();
    await fixture.close();
  }
}

async function verifyRecovery() {
  const knowledge = new ProductKnowledge();
  const library = new MaterialLibrary(knowledge);
  try {
    const upload = (name, more) =>
      library.upload({
        name,
        bytes: sample(name),
        key: randomUUID(),
        supplier: manifest.supplier,
        ...more,
      });
    const { id, documentId } = await upload(first);
    const product = () => library.get(id);
    for (let index = 0; index < 2; index++) {
      const region = library.detail(id).documents[0].extraction.quoteRegions[index];
      const mapping = { version: product().version, region: region.id, mapping: region.mapping };
      const { token } = await mapQuoteRegion(library, id, documentId, mapping);
      await mapQuoteRegion(library, id, documentId, { ...mapping, token });
    }
    const change = (quoteReview) =>
      library.edit(id, {
        version: product().version,
        quoteReview: { documentId, reviewer: '验收员', ...quoteReview },
      });
    const standard = '["申报表",7]';
    const reinforced = '["申报表",13]';
    change({ action: 'edit', key: standard, ref: 'D7', kind: 'adjustment', value: '2.80' });
    change({ action: 'approve', keys: [standard, reinforced] });
    for (const picture of library
      .detail(id)
      .documents[0].extraction.figures.filter(({ suggestion }) => suggestion === 'main')) {
      const [target] = picture.candidates;
      if ([standard, reinforced].includes(target.key))
        change({
          action: 'picture',
          key: picture.reviewKey,
          purpose: 'main',
          keys: [target.key],
          allowAttachment: true,
        });
    }
    const check = () => {
      const result = effectiveSupplierQuote(knowledge.db, product());
      assert.deepEqual(
        result.rows.map(({ row }) => row.model),
        ['WT-007'],
      );
      assert.deepEqual(
        result.pictures.flatMap(({ picture }) => picture.bindings.map((binding) => binding.model)),
        ['WT-007'],
      );
      assert.equal(
        result.blockedRows
          .find(({ row }) => row.model === 'WT-007-H')
          .row.cells.find(({ field }) => field === '参考价格').value,
        '3.40',
      );
      assert.match(
        result.blockedPictures.find(({ picture }) => picture.bindings[0].model === 'WT-007-H')
          .reason,
        /图片已更换/u,
      );
    };
    const second = await upload(revised, { id, version: product().version });
    check();
    const damaged = 'supplier-S-v2-damaged.xlsx';
    const interrupted = await upload(damaged, { id, version: product().version });
    assert.equal(library.detail(id).quoteRevision.phase, 'failed');
    assert.deepEqual(knowledge.documents.get(id, interrupted.documentId).bytes, sample(damaged));
    check();
    const malformed = library.parseQuoteRevision(id, interrupted.documentId, product().version);
    check();
    await assert.rejects(malformed, { status: 422 });
    check();
    assert.equal(library.detail(id).quoteRevision.phase, 'failed');
    assert.deepEqual(knowledge.documents.get(id, documentId).bytes, sample(first));
    assert.deepEqual(knowledge.documents.get(id, second.documentId).bytes, sample(revised));
    assert.notEqual(interrupted.documentId, second.documentId);

    const split = await upload('supplier-S-v2-ambiguous.xlsx', { id, version: product().version });
    assert.equal(library.detail(id).quoteRevision.phase, 'ready');
    const effective = effectiveSupplierQuote(knowledge.db, product());
    assert.equal(effective.rows.length, 0);
    assert.match(
      effective.blockedRows.find(({ row }) => row.model === 'WT-007').reason,
      /拆分、重复/u,
    );
    const baseVersion = product().version;
    const prepare = knowledge.documents.prepareReplacement.bind(knowledge.documents);
    const release = Promise.withResolvers();
    knowledge.documents.prepareReplacement = async (...args) => {
      await release.promise;
      return prepare(...args);
    };
    const stale = library.parseQuoteRevision(id, split.documentId, baseVersion);
    library.edit(id, { version: baseVersion, name: '已人工更新名称' });
    release.resolve();
    await assert.rejects(stale, { status: 409 });
    assert.equal(product().name, '已人工更新名称');
    assert.equal(product().documentIds[0], split.documentId);
    console.log(
      JSON.stringify({
        failedBytes: sample(damaged).length,
        retries: 1,
        split: 'WT-007',
        stale: 409,
      }),
    );
  } finally {
    knowledge.close();
  }
}

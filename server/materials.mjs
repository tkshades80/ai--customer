import { confirmDocumentItem, reviewImage } from './document-review.mjs';
import {
  changeSupplierQuote,
  reconcileSupplierQuoteState,
  loadSupplierQuoteState,
  supplierQuoteRow,
  supplierQuotePictures,
  supplierQuoteSummary,
} from './supplier-quote-review.mjs';
import { hasSupplierQuote } from './supplier-workbooks.mjs';
import { legacyWorkbookType } from './legacy-workbooks.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mailSite, siteAllowsProduct } from '../src/domain/mail-site.mjs';
import {
  isPagedMaterial,
  pagedMaterialTypes,
  reparseModes,
} from '../src/domain/material-upload.mjs';
import { parameterMode, linkParameter } from './model-parameters.mjs';
import { fixedCatalogSha256, sheetLayout } from '../src/domain/workbook-layout.mjs';
import { workbookType } from './product-workbooks.mjs';
import { pdfCount } from './parameter-extraction.mjs';
import { materialMode } from './deepseek-materials.mjs';
import { quoteMode, carryQuoteEdits } from './quote-catalog.mjs';
import { materialType, types, validateFile } from './material-formats.mjs';
import { textReview } from './material-text-review.mjs';
import {
  beginQuoteRevision,
  loadQuoteRevision,
  sealQuoteRevision,
  refreshQuoteRevision,
  quoteRevisionStatus,
} from './supplier-quote-revisions.mjs';

const fail = (status, msg) => Object.assign(new Error(msg), { status });
const collectionOrders = new Map([
  ['updated-desc', 'updatedAt DESC'],
  ['updated-asc', 'updatedAt ASC'],
  ['name-asc', 'name COLLATE NOCASE ASC'],
  ['name-desc', 'name COLLATE NOCASE DESC'],
]);
const formats = {
  'application/pdf': 'PDF',
  [legacyWorkbookType]: 'Excel',
  [pagedMaterialTypes.pptx]: 'PowerPoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel',
  'text/markdown': 'Markdown',
  'text/plain': 'TXT',
};
const kind = (t) =>
  formats[t] || (t?.startsWith('image/') ? '图片' : t?.startsWith('video/') ? '视频' : '产品资料');
export const siteOptions = (boxes) => [
  ...new Map(
    boxes
      .filter((b) => mailSite(b.website))
      .map((b) => [
        mailSite(b.website),
        { site: mailSite(b.website), brand: b.brandName || mailSite(b.website) },
      ]),
  ).values(),
];
const scoped = (product, sites) =>
  sites
    .filter((s) => siteAllowsProduct(product, { website: s.site, brandName: s.brand }, true))
    .map((s) => s.site);
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
const installed = new WeakSet();
export class MaterialLibrary {
  constructor(knowledge, boxes = []) {
    this.k = knowledge;
    this.db = knowledge.db;
    this.sites = siteOptions(boxes);
    if (!installed.has(this.db)) {
      this.db.function('asset_format', { deterministic: true }, kind);
      this.db.function('asset_sites', { deterministic: true }, (url, brands, sites) =>
        JSON.stringify(
          scoped({ sourceUrl: url || '', brands: JSON.parse(brands || '[]') }, JSON.parse(sites)),
        ),
      );
      installed.add(this.db);
    }
  }
  scope(site) {
    if (!site) return { sourceUrl: '', brands: [] };
    const info = this.sites.find((x) => x.site === site);
    if (!info) throw fail(400, '请选择已连接邮箱对应的官网');
    return { sourceUrl: 'https://' + info.site, brands: [info.site] };
  }
  list({
    q = '',
    site = '',
    category = '',
    format = '',
    status = 'active',
    page = 1,
    pageSize = 20,
    sort = 'updated-desc',
  } = {}) {
    page = Number(page);
    pageSize = Number(pageSize);
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > 100000 ||
      ![10, 20, 50].includes(pageSize) ||
      String(q).length > 200 ||
      !collectionOrders.has(sort) ||
      !['active', 'draft', 'approved', 'archived', 'all'].includes(status)
    )
      throw fail(400, '素材筛选条件无效');
    const from = `FROM product_knowledge p LEFT JOIN product_documents d ON d.id=COALESCE(json_extract(p.data,'$.documentIds[0]'),(SELECT id FROM product_documents WHERE product_id=p.id ORDER BY rowid DESC LIMIT 1))`;
    const fields = `p.id,json_extract(p.data,'$.name') AS name,json_extract(p.data,'$.version') AS version,json_extract(p.data,'$.status') AS status,
      json_extract(p.data,'$.updatedAt') AS updatedAt,COALESCE(json_extract(p.data,'$.materialCategory'),'未分类') AS category,
      COALESCE(json_extract(p.data,'$.keywords'),'[]') AS keywords, json_extract(p.data,'$.sourceUrl') AS sourceUrl, json_extract(p.data,'$.brands') AS brands,
      d.id AS documentId,json_extract(d.metadata,'$.name') AS fileName,CASE WHEN json_extract(d.metadata,'$.contentType')='video/mp4' THEN 'asset_only' ELSE json_extract(d.metadata,'$.parseMode') END AS parseMode,json_extract(d.metadata,'$.contentType') AS contentType,COALESCE(json_extract(d.metadata,'$.size'),0) AS size,asset_format(json_extract(d.metadata,'$.contentType')) AS format,
      CASE WHEN json_extract(d.metadata,'$.contentType')='video/mp4' THEN 'manual'
           WHEN d.extraction IS NULL THEN 'pending'
           WHEN json_extract(d.extraction,'$.model')='failed' THEN 'failed'
           WHEN json_type(d.extraction,'$.parameters')='array' THEN 'ready'
           WHEN json_extract(d.extraction,'$.model')='manual' THEN 'manual'
           WHEN json_array_length(d.extraction,'$.facts')=0 AND json_type(d.extraction,'$.sheets') IS NULL THEN 'pending'
           ELSE 'ready' END AS extractionStatus,
      CASE WHEN json_extract(d.metadata,'$.contentType')='video/mp4' THEN 0 ELSE COALESCE(json_extract(d.extraction,'$.rowCount'),json_array_length(d.extraction,'$.parameters')+COALESCE(json_array_length(d.extraction,'$.review.images'),0),json_array_length(d.extraction,'$.facts'),0) END AS extractionCount`;
    const cond = ['documentId IS NOT NULL'],
      args = [];
    if (q) {
      cond.push(
        '(instr(lower(name),lower(?))>0 OR instr(lower(fileName),lower(?))>0 OR instr(lower(keywords),lower(?))>0)',
      );
      args.push(q, q, q);
    }
    if (site) {
      const expr = 'asset_sites(sourceUrl,brands,?)';
      cond.push(
        site === 'unassigned'
          ? expr + "='[]'"
          : 'EXISTS(SELECT 1 FROM json_each(' + expr + ') WHERE value=?)',
      );
      args.push(JSON.stringify(this.sites));
      if (site !== 'unassigned') args.push(site);
    }
    if (category) {
      const values = Array.isArray(category) ? category : [category];
      if (values.length > 100) throw fail(400, '品类数量过多');
      cond.push('category IN (' + values.map(() => '?').join(',') + ')');
      args.push(...values);
    }
    if (format) {
      cond.push('format=?');
      args.push(format);
    }
    if (status !== 'all') {
      cond.push(status === 'active' ? "status!='archived'" : 'status=?');
      if (status !== 'active') args.push(status);
    }
    const select =
      ' FROM (SELECT ' +
      fields +
      ' ' +
      from +
      ')' +
      (cond.length ? ' WHERE ' + cond.join(' AND ') : '');
    const total = this.db.prepare('SELECT COUNT(*) n' + select).get(...args).n;
    page = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    const rows = this.db
      .prepare(
        'SELECT *' + select + ' ORDER BY ' + collectionOrders.get(sort) + ',id LIMIT ? OFFSET ?',
      )
      .all(...args, pageSize, (page - 1) * pageSize);
    const items = rows.map(({ brands, sourceUrl, ...x }) => ({
      ...x,
      extractionStatus: this.k.documents.running.has(x.documentId)
        ? 'processing'
        : x.extractionStatus,
      sites: scoped({ sourceUrl, brands: JSON.parse(brands || '[]') }, this.sites),
      keywords: JSON.parse(x.keywords),
    }));
    const categories = this.db
      .prepare(
        "SELECT DISTINCT COALESCE(json_extract(p.data,'$.materialCategory'),'未分类') v " +
          from +
          ' WHERE d.id IS NOT NULL ORDER BY v',
      )
      .all()
      .map((r) => r.v);
    return { items, total, page, pageSize, categories, sites: this.sites };
  }
  get(id) {
    const p = this.k.get(id);
    if (!p) throw fail(404, '素材不存在');
    return p;
  }
  atVersion(id, revision, current = this.get(id)) {
    if (!revision || Number(revision) === current.version) return current;
    const row = this.db
      .prepare('SELECT data FROM material_versions WHERE product_id=? AND revision=?')
      .get(id, Number(revision));
    if (!row) throw fail(404, '资料版本不存在');
    return JSON.parse(row.data);
  }
  detail(id, revision) {
    const current = this.get(id);
    const p = this.atVersion(id, revision, current);
    const all = this.k.documents.list(id);
    const linked = (p.documentIds || []).map((id) => all.find((d) => d.id === id)).filter(Boolean);
    for (const doc of linked) {
      if (doc.contentType === workbookType && doc.extraction?.model === 'read-excel-file') {
        for (const sheet of doc.extraction.sheets || []) {
          if (sheet.kind) continue;
          const first = this.db
            .prepare(
              'SELECT data FROM product_workbook_rows WHERE document_id=? AND sheet=? ORDER BY row_number LIMIT 1',
            )
            .get(doc.id, sheet.name);
          if (first) Object.assign(sheet, sheetLayout(JSON.parse(first.data).map((c) => c.field)));
        }
      }
      if (doc.extraction?.parameters)
        doc.extraction.parameters = doc.extraction.parameters.map((c) => linkParameter(c, linked));
      if (doc.extraction?.quoteRegions)
        doc.extraction.figures = supplierQuotePictures(this.db, p, doc.id, undefined, {
          historical: p !== current,
        });
    }
    const confirmedImages =
      p.parameterSet && linked.some((d) => d.extraction?.review)
        ? this.k.documents.sealedRecords(p.parameterSet).filter((r) => r.kind === 'image')
        : [];
    const supplierQuote = linked.find((doc) => doc.extraction?.quoteRegions);
    return {
      product: p,
      ...(supplierQuote && { quoteReview: supplierQuoteSummary(this.db, p, supplierQuote) }),
      ...(p.quoteRevisionSet && { quoteRevision: quoteRevisionStatus(this.db, p) }),
      ...(linked[0]?.contentType === types.mp4 && {
        externalOriginalAllowed:
          p === current &&
          p.status !== 'archived' &&
          !!this.db
            .prepare('SELECT 1 FROM material_external_videos WHERE product_id=? AND document_id=?')
            .get(id, linked[0].id),
      }),
      ...(confirmedImages.length ? { confirmedImages } : {}),
      confirmedParameters: p.parameterSet ? this.k.documents.parameterRecords(p.parameterSet) : [],
      sites: scoped(p, this.sites),
      siteOptions: this.sites,
      currentVersion: current.version,
      documents:
        p === current && !p.materialOnly
          ? [...linked, ...all.filter((d) => !linked.some((x) => x.id === d.id))]
          : linked,
      history: [
        current.version,
        ...this.db
          .prepare(
            'SELECT revision FROM material_versions WHERE product_id=? ORDER BY revision DESC',
          )
          .all(id)
          .map((r) => r.revision),
      ],
    };
  }
  async upload({
    name,
    bytes,
    site = '',
    category = '',
    id = '',
    version,
    key,
    env = {},
    fetchImpl,
    onPage,
    mode,
    workbookMappings,
    supplier,
  }) {
    if (typeof key !== 'string' || !/^[\w-]{8,128}$/.test(key))
      throw fail(400, '缺少有效的上传操作编号');
    const contentType = materialType(name);
    validateFile(name, contentType, bytes);
    const priorDocument =
      id && this.k.documents.list(id).find((d) => d.id === this.get(id).documentIds?.[0]);
    if (mode === undefined) mode = priorDocument?.parseMode;
    if (contentType === types.mp4) mode = 'asset_only';
    const excel = [workbookType, legacyWorkbookType].includes(contentType);
    if (
      supplier != null &&
      (typeof supplier !== 'string' || supplier.length > 120 || /[\x00-\x1f\x7f]/u.test(supplier))
    )
      throw fail(400, '供应商名称无效');
    supplier = excel ? (supplier ?? priorDocument?.supplier ?? '').normalize('NFKC').trim() : '';
    if (
      contentType === workbookType &&
      !workbookMappings &&
      ![parameterMode, 'asset_only', quoteMode].includes(mode) &&
      createHash('sha256').update(bytes).digest('hex') !== fixedCatalogSha256 &&
      hasSupplierQuote(bytes)
    )
      mode = quoteMode;
    if (mode === quoteMode && !/\.(?:pdf|docx|xlsx?|md|markdown)$/iu.test(name))
      throw fail(
        400,
        '图文报价清单支持 PDF、Excel、Word 和 Markdown。图片可选择型号参数或仅作附件。',
      );
    const chosen =
      mode === 'asset_only'
        ? mode
        : mode === quoteMode
          ? quoteMode
          : mode === parameterMode && !contentType.startsWith('video/')
            ? parameterMode
            : isPagedMaterial(contentType) ||
                (/^(image|video)\//u.test(contentType) && mode === 'rich_layout_recognition')
              ? materialMode(mode)
              : undefined;
    if (
      workbookMappings &&
      (contentType !== workbookType ||
        chosen ||
        typeof workbookMappings !== 'object' ||
        Array.isArray(workbookMappings) ||
        JSON.stringify(workbookMappings).length > 6000)
    )
      throw fail(400, '工作表映射无效或过长');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          id,
          version,
          name,
          site,
          category,
          ...(supplier ? [supplier] : []),
          ...(workbookMappings ? [workbookMappings] : []),
          ...(chosen && chosen !== 'rich_layout_recognition' ? [chosen] : []),
        ]),
      )
      .update(bytes)
      .digest('hex');
    const file = { name, contentType, bytes, mode: chosen, workbookMappings, supplier };
    if (
      id &&
      excel &&
      !['asset_only', parameterMode].includes(chosen) &&
      (priorDocument?.extraction?.quoteRegions ||
        (priorDocument?.parseMode === quoteMode && formats[priorDocument.contentType] === 'Excel'))
    ) {
      return this.uploadQuoteRevision({
        file: { ...file, mode: quoteMode },
        priorDocument,
        id,
        version: Number(version),
        key,
        fingerprint,
        env,
        fetchImpl,
        onPage,
      });
    }
    const suggestedQuoteMappings =
      excel && supplier ? this.suggestedQuoteMappings(supplier, site, priorDocument) : [];
    const findRequest = this.db.prepare(
      'SELECT * FROM material_upload_requests WHERE request_key=?',
    );
    const currentVersion = () => {
      const p = this.get(id);
      if (p.version !== Number(version) || p.status === 'archived')
        throw fail(409, '资料状态已变化，请刷新');
      return p;
    };
    // Parse outside the write transaction. A bad replacement must leave the active version usable.
    let prepared;
    if (id && !findRequest.get(key)) {
      currentVersion();
      prepared = await this.k.documents.prepareReplacement(file, {
        material: true,
        env,
        fetchImpl,
        onPage,
        mode: chosen,
        suggestedQuoteMappings,
      });
    }
    if (prepared?.extraction.parameters?.length === 0 && !prepared.extraction.review?.images.length)
      throw fail(422, '新版没有可确认的参数，当前版本继续可用');
    const record = transaction(this.db, () => {
      const prior = findRequest.get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw fail(409, '此操作编号已用于其他文件');
        return { id: prior.product_id, documentId: prior.document_id, reused: true };
      }
      if (!id) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        const matches = this.db
          .prepare(
            "SELECT id,product_id,json_extract(metadata,'$.parseMode') parseMode,json_extract(metadata,'$.supplier') supplier,json_extract(extraction,'$.model') model,json_extract(metadata,'$.workbookMappings') mappings FROM product_documents WHERE json_extract(metadata,'$.sha256')=? AND json_extract(metadata,'$.contentType')=? AND json_type(metadata,'$.referencePages') IS NULL ORDER BY rowid",
          )
          .all(digest, contentType);
        for (const d of matches) {
          const p = this.get(d.product_id),
            sites = scoped(p, this.sites);
          if (
            (d.supplier ?? '') !== supplier ||
            (contentType !== types.mp4 &&
              (chosen === 'asset_only') !== (d.parseMode === 'asset_only')) ||
            (d.mappings ?? null) !== (workbookMappings ? JSON.stringify(workbookMappings) : null) ||
            ((chosen === parameterMode) !== (d.parseMode === parameterMode) &&
              !(formats[contentType] === 'Excel' && d.model === 'failed')) ||
            (chosen === 'rich_layout_recognition' &&
              /^(image|video)\//u.test(contentType) &&
              !d.parseMode) ||
            (chosen === quoteMode) !== (d.parseMode === quoteMode) ||
            !p.documentIds?.includes(d.id) ||
            (site ? !sites.includes(site) : p.sourceUrl || p.brands?.length)
          )
            continue;
          if (p.status === 'archived') throw fail(409, '该原件已撤回，可在已撤回素材中恢复');
          this.db
            .prepare('INSERT INTO material_upload_requests VALUES(?,?,?,?)')
            .run(key, fingerprint, p.id, d.id);
          return { id: p.id, documentId: d.id, reused: true };
        }
      }
      const product = id
        ? currentVersion()
        : this.k.save({
            name: name.replace(/\.[^.]+$/, '').slice(0, 160) || name,
            direction: 'materials',
            materialOnly: true,
            materialCategory: category || '未分类',
            ...this.scope(site),
          });
      const document = this.k.documents.store(product.id, file);
      if (
        (document.supplier ?? '') !== supplier ||
        (document.parseMode === 'asset_only') !== (chosen === 'asset_only') ||
        JSON.stringify(document.workbookMappings) !== JSON.stringify(workbookMappings) ||
        (document.parseMode === parameterMode) !== (chosen === parameterMode) ||
        (document.parseMode === quoteMode) !== (chosen === quoteMode)
      )
        throw fail(409, '请把原件按新的解析方式导入为独立素材');
      if (
        prepared &&
        (!document.extraction ||
          document.extraction.model === 'failed' ||
          (isPagedMaterial(contentType) &&
            !document.extraction.parameters &&
            !document.extraction.sheets &&
            !document.extraction.facts.length))
      )
        this.k.documents.saveExtraction(document.id, prepared);
      const ids = product.documentIds || [];
      // Historical products may link several independent files. Replace only the primary file.
      const documentIds = [...new Set([document.id, ...ids.slice(1)])];
      let reviewNote = '';
      if (document.id !== ids[0]) {
        this.db.prepare('DELETE FROM material_external_videos WHERE product_id=?').run(product.id);
        const carried = carryQuoteEdits(this.db, product, ids[0], document.id);
        if ((chosen === quoteMode || contentType === workbookType) && id) {
          const count = (product.cellEdits || []).filter((e) => e.documentId === ids[0]).length;
          if (count > carried.length)
            reviewNote =
              String(count - carried.length) +
              ' 处上版校对需要重新确认，可在历史版本查看原校对值。';
        }
        this.k.save(
          {
            ...product,
            documentIds,
            parameterSet: undefined,
            quoteReviewSet: undefined,
            quoteRevisionSet: undefined,
            status: 'draft',
            cellEdits: [
              ...(product.cellEdits || []).filter((e) => documentIds.includes(e.documentId)),
              ...carried,
            ],
            sourceFacts: (product.sourceFacts || []).filter((e) =>
              documentIds.includes(e.documentId),
            ),
          },
          { initialUpload: !id },
        );
      }
      this.db
        .prepare('INSERT INTO material_upload_requests VALUES(?,?,?,?)')
        .run(key, fingerprint, product.id, document.id);
      return {
        id: product.id,
        documentId: document.id,
        reused: document.id === ids[0],
        reviewNote,
      };
    });
    const { reviewNote = '', ...result } = record;
    let warning = reviewNote;
    try {
      if (!prepared && contentType !== types.mp4)
        await this.k.documents.extract(record.id, record.documentId, {
          env,
          fetchImpl,
          material: true,
          mode:
            this.k.documents.list(record.id).find((d) => d.id === record.documentId)?.parseMode ??
            chosen,
          onPage,
          suggestedQuoteMappings,
        });
    } catch (e) {
      warning = e.message;
    }
    return { ...result, warning };
  }
  async uploadQuoteRevision({ file, priorDocument, id, version, key, fingerprint, ...options }) {
    const oldSupplier = priorDocument.supplier || '';
    if (file.supplier.toLowerCase() !== oldSupplier.toLowerCase())
      throw fail(400, '不同供应商的报价请分别导入为独立素材。');
    const result = transaction(this.db, () => {
      const prior = this.db
        .prepare('SELECT * FROM material_upload_requests WHERE request_key=?')
        .get(key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw fail(409, '此操作编号已用于其他文件');
        return { id, documentId: prior.document_id, reused: true };
      }
      const product = this.get(id);
      if (product.version !== version || product.status === 'archived')
        throw fail(409, '资料状态已变化，请刷新');
      const digest = createHash('sha256').update(file.bytes).digest('hex');
      const duplicate = this.k.documents.list(id).find((d) => d.sha256 === digest);
      const document = duplicate || this.k.documents.store(id, file);
      this.db
        .prepare('INSERT INTO material_upload_requests VALUES(?,?,?,?)')
        .run(key, fingerprint, id, document.id);
      if (duplicate) return { id, documentId: document.id, reused: true };
      const next = {
        ...product,
        documentIds: [document.id, ...product.documentIds.slice(1)],
        parameterSet: undefined,
        quoteReviewSet: undefined,
        cellEdits: (product.cellEdits || []).filter((edit) => edit.documentId !== priorDocument.id),
        sourceFacts: (product.sourceFacts || []).filter(
          (fact) => fact.documentId !== priorDocument.id,
        ),
      };
      const revision = beginQuoteRevision(this.db, product);
      const quoteRevisionSet = sealQuoteRevision(this.db, next, revision);
      const saved = this.k.save({ ...next, quoteRevisionSet }, { reviewedDocumentItems: true });
      return { id, documentId: document.id, version: saved.version, reused: false };
    });
    if (result.reused) return { ...result, warning: '此原件内容已存在，沿用已有版本和审核记录。' };
    try {
      const suggestions = oldSupplier
        ? this.suggestedQuoteMappings(oldSupplier, '', priorDocument)
        : [];
      await this.parseQuoteRevision(id, result.documentId, result.version, {
        ...options,
        suggestedQuoteMappings: suggestions,
      });
    } catch (error) {
      if (error.status === 409) throw error;
      return { ...result, warning: error.message };
    }
    return result;
  }
  async parseQuoteRevision(
    id,
    documentId,
    version,
    { env, fetchImpl, onPage, suggestedQuoteMappings } = {},
  ) {
    const token = randomUUID();
    const pending = this.db.prepare(
      'SELECT token FROM supplier_quote_parse_attempts WHERE product_id=?',
    );
    const current = () => {
      const p = this.get(id);
      if (p.version !== version || p.documentIds?.[0] !== documentId || p.status === 'archived')
        throw fail(409, '资料版本已变化，请重新打开当前原件。');
      return p;
    };
    const { product, file } = transaction(this.db, () => {
      const product = current();
      const file = this.k.documents.get(id, documentId);
      if (
        formats[file.contentType] !== 'Excel' ||
        (!file.extraction?.quoteRegions && !loadQuoteRevision(this.db, product))
      )
        throw fail(400, '请选择当前供应商 Excel 原件。');
      this.db
        .prepare('INSERT OR REPLACE INTO supplier_quote_parse_attempts VALUES(?,?)')
        .run(id, token);
      return { product, file };
    });
    const existing = file.extraction?.quoteRegions;
    let prepared;
    try {
      prepared = await this.k.documents.prepareReplacement(file, {
        material: true,
        mode: quoteMode,
        env,
        fetchImpl,
        onPage,
        suggestedQuoteMappings,
        knownQuoteMappings: existing,
      });
    } catch (error) {
      transaction(this.db, () => {
        current();
        if (pending.get(id)?.token !== token) throw fail(409, '已有更新的解析请求。');
        const revision =
          loadQuoteRevision(this.db, product) || beginQuoteRevision(this.db, product);
        const message =
          file.contentType === legacyWorkbookType
            ? '无法转换旧版 Excel。请在 Excel 中另存为 .xlsx 后重新上传。'
            : '无法解析当前 Excel 原件，请核对文件后重试。';
        if (!existing) this.k.documents.saveExtractionFailure(documentId, message, quoteMode);
        const quoteRevisionSet = sealQuoteRevision(this.db, product, {
          ...revision,
          phase: 'failed',
          message,
        });
        this.k.save({ ...product, quoteRevisionSet }, { reviewedDocumentItems: true });
        this.db.prepare('DELETE FROM supplier_quote_parse_attempts WHERE product_id=?').run(id);
      });
      throw fail(
        error.status || 422,
        file.contentType === legacyWorkbookType
          ? '无法转换旧版 Excel。请在 Excel 中另存为 .xlsx 后重新上传。'
          : '无法解析当前 Excel 原件，请核对文件后重试。',
      );
    }
    return transaction(this.db, () => {
      current();
      if (pending.get(id)?.token !== token) throw fail(409, '已有更新的解析请求。');
      this.db.prepare('DELETE FROM supplier_quote_parse_attempts WHERE product_id=?').run(id);
      const old = loadQuoteRevision(this.db, product);
      const fallback = beginQuoteRevision(this.db, product);
      const revision = old || fallback;
      if (existing) {
        // Confirmed mappings and edits are retained for a deterministic reparse of the same source.
        const { extractedAt: _before, ...before } = file.extraction;
        const { extractedAt: _after, ...after } = prepared.extraction;
        const stored = this.db
          .prepare(
            'SELECT sheet,row_number,label,data FROM product_workbook_rows WHERE document_id=? ORDER BY sheet,row_number',
          )
          .all(documentId)
          .map(({ sheet, row_number, label, data }) => [sheet, row_number, label, data]);
        const incoming = [...prepared.rows].sort(
          (a, b) => Buffer.from(a[0]).compare(Buffer.from(b[0])) || a[1] - b[1],
        );
        if (
          JSON.stringify(before) === JSON.stringify(after) &&
          JSON.stringify(stored) === JSON.stringify(incoming)
        ) {
          if (old?.phase === 'failed') {
            const quoteRevisionSet = sealQuoteRevision(this.db, product, {
              ...old,
              message: '',
              phase: 'ready',
            });
            return this.k.save({ ...product, quoteRevisionSet }, { reviewedDocumentItems: true });
          }
          return product;
        }
      }
      const next = { ...product };
      if (existing) {
        const stored = this.db.prepare(
          'SELECT data FROM product_workbook_rows WHERE document_id=? AND sheet=? AND row_number=?',
        );
        const incoming = new Map(
          prepared.rows.map(([sheet, number, , data]) => [JSON.stringify([sheet, number]), data]),
        );
        const affected = [];
        next.cellEdits = (product.cellEdits || []).filter((edit) => {
          if (edit.documentId !== documentId) return true;
          const number = Number(edit.ref.match(/\d+$/u)?.[0]);
          const before = stored.get(documentId, edit.sheet, number)?.data;
          const after = incoming.get(JSON.stringify([edit.sheet, number]));
          if (before === after) return true;
          if (
            before &&
            after &&
            supplierQuoteRow(documentId, edit.sheet, number, JSON.parse(before), product)
              .fingerprint ===
              supplierQuoteRow(documentId, edit.sheet, number, JSON.parse(after), product)
                .fingerprint
          )
            return true;
          const original = before && JSON.parse(before);
          const field = original?.find((cell) => cell.ref === edit.ref)?.field;
          const candidate = after && JSON.parse(after).find((cell) => cell.field === field);
          affected.push({
            ...edit,
            field,
            model: original?.[0].value,
            file: file.name,
            version: product.version,
            newRef: candidate?.sourceRef,
            newValue: candidate?.raw ?? candidate?.value,
          });
          return false;
        });
        if (affected.length) revision.rechecks = [...(revision.rechecks || []), ...affected];
      }
      this.k.documents.saveExtraction(documentId, prepared, true);
      if (existing) next.quoteReviewSet = reconcileSupplierQuoteState(this.db, next, documentId);
      const refreshed = refreshQuoteRevision(
        this.db,
        next,
        { id: documentId, extraction: prepared.extraction },
        revision,
      );
      next.quoteRevisionSet = sealQuoteRevision(this.db, next, {
        ...refreshed,
        message: '',
        ...(existing && { attemptType: 'reparse' }),
      });
      return this.k.save(next, { reviewedDocumentItems: true });
    });
  }
  suggestedQuoteMappings(supplier, site, prior) {
    if (prior?.supplier?.toLowerCase() === supplier.toLowerCase() && prior.extraction?.quoteRegions)
      return prior.extraction.quoteRegions.filter((region) => region.status === 'confirmed');
    const query = this.db.prepare(
      "SELECT p.data, d.extraction FROM product_documents d JOIN product_knowledge p ON d.product_id=p.id WHERE lower(json_extract(d.metadata,'$.supplier'))=lower(?) AND json_type(d.extraction,'$.quoteRegions') IS NOT NULL AND json_extract(p.data,'$.documentIds[0]')=d.id AND json_extract(p.data,'$.status')!='archived' ORDER BY d.rowid DESC LIMIT 30",
    );
    for (const row of query.iterate(supplier)) {
      const product = JSON.parse(row.data);
      if (
        site
          ? !scoped(product, this.sites).includes(site)
          : product.sourceUrl || product.brands?.length
      )
        continue;
      const regions = JSON.parse(row.extraction).quoteRegions.filter(
        (region) => region.status === 'confirmed',
      );
      if (regions.length) return regions;
    }
    return [];
  }
  async reparse(id, documentId, { mode, version, env, fetchImpl, onPage }) {
    const product = this.get(id);
    const doc = this.k.documents.list(id).find((d) => d.id === documentId);
    if (
      !doc ||
      doc.referencePages ||
      doc.markdownImageFor ||
      product.status === 'archived' ||
      (product.materialOnly && !product.documentIds?.includes(documentId)) ||
      (version !== undefined && version !== product.version)
    )
      throw fail(409, '只能重新解析当前在用版本，请刷新资料。');
    if (mode && !reparseModes(doc.contentType).includes(mode))
      throw fail(400, '此文件不支持所选解析方式。');
    const currentMode = doc.extraction?.mode ?? doc.parseMode ?? 'rich_layout_recognition';
    const needsVersion =
      mode &&
      (mode !== currentMode ||
        mode === quoteMode ||
        (!doc.parseMode && /^(image|video)\//u.test(doc.contentType)));
    if (!needsVersion) {
      if (currentMode === 'asset_only') throw fail(400, '请选择要使用的解析方式。');
      await this.k.documents.extract(id, documentId, {
        env,
        fetchImpl,
        material: true,
        onPage,
        mode,
        reparse: true,
      });
      return { ok: true };
    }
    if (this.k.documents.running.has(documentId)) throw fail(409, '正在解析此原件，请稍后重试。');
    const next = {
      ...this.k.documents.get(id, documentId),
      parseMode: mode,
      mode,
    };
    const prepared = await this.k.documents.prepareReplacement(next, {
      material: true,
      env,
      fetchImpl,
      onPage,
      mode,
    });
    if (prepared.extraction.parameters?.length === 0)
      throw fail(422, '未读到可确认的型号参数，当前版本继续可用。');
    return transaction(this.db, () => {
      const current = this.get(id);
      if (current.version !== product.version || current.status === 'archived')
        throw fail(409, '素材已变更，请刷新后重试。');
      const revised = this.k.documents.store(id, next, 'reparse:' + current.version + ':' + mode);
      this.k.documents.saveExtraction(revised.id, prepared);
      const documentIds = current.documentIds?.includes(documentId)
        ? current.documentIds.map((value) => (value === documentId ? revised.id : value))
        : [revised.id, ...(current.documentIds ?? [])];
      const saved = this.k.save({
        ...current,
        parameterSet: current.documentIds?.[0] === documentId ? undefined : current.parameterSet,
        quoteReviewSet:
          current.documentIds?.[0] === documentId ? undefined : current.quoteReviewSet,
        quoteRevisionSet:
          current.documentIds?.[0] === documentId ? undefined : current.quoteRevisionSet,
        documentIds,
        status: 'draft',
        approvedBy: '',
        sourceFacts: current.sourceFacts?.filter((fact) => fact.documentId !== documentId),
        cellEdits: current.cellEdits?.filter((edit) => edit.documentId !== documentId),
      });
      return { ok: true, documentId: revised.id, version: saved.version };
    });
  }
  delete(id, version) {
    return transaction(this.db, () => {
      const product = this.get(id);
      if (!product.materialOnly) throw fail(409, '只能永久删除素材库单独导入的资料。');
      if (product.version !== version) throw fail(409, '素材已变更，请刷新后重试。');
      const ids = this.db.prepare('SELECT id FROM product_documents WHERE product_id=?').all(id);
      if (
        ids.some((doc) => this.k.documents.running.has(doc.id)) ||
        Array.from(this.k.documents.running.keys()).some((key) => key?.productId === id)
      )
        throw fail(409, '正在解析此素材，请等解析完成后再删除。');
      this.db
        .prepare(
          `
        UPDATE material_faq
        SET attachments=(SELECT json_group_array(json(a.value)) FROM json_each(attachments) a
          WHERE json_extract(a.value,'$.productId') IS NOT ?),
          version=version+1, updatedAt=?
        WHERE EXISTS(SELECT 1 FROM json_each(attachments) a WHERE json_extract(a.value,'$.productId')=?)
      `,
        )
        .run(id, new Date().toISOString(), id);
      this.k.documents.deleteForProduct(id);
      for (const table of [
        'material_versions',
        'material_upload_requests',
        'product_knowledge_requests',
        'supplier_quote_revision_sets',
        'supplier_quote_parse_attempts',
        'material_external_videos',
      ])
        this.db.prepare('DELETE FROM ' + table + ' WHERE product_id=?').run(id);
      this.db.prepare('DELETE FROM product_knowledge WHERE id=?').run(id);
    });
  }
  async attachEvidence(id, { name, bytes, version }) {
    const product = this.get(id);
    const primary = this.k.documents.list(id).find((d) => d.id === product.documentIds?.[0]);
    if (primary?.extraction?.review?.format === 'markdown')
      return this.attachMarkdownImage(product, primary, { name, bytes, version });
    if (materialType(name) !== 'application/pdf') throw fail(400, '请上传来源 PDF');
    validateFile(name, 'application/pdf', bytes);
    let pages;
    try {
      pages = await pdfCount(bytes);
    } catch {
      throw fail(422, '来源 PDF 无法打开，请检查原件');
    }
    return transaction(this.db, () => {
      const p = this.get(id);
      const docs = this.k.documents.list(id);
      if (
        p.version !== version ||
        p.status === 'archived' ||
        !docs.some((d) => d.id === p.documentIds?.[0] && d.parseMode === parameterMode)
      )
        throw fail(409, '资料状态已变化，请刷新');
      const d = this.k.documents.store(id, {
        name,
        bytes,
        contentType: 'application/pdf',
        referencePages: pages,
      });
      if (
        d.name !== name ||
        !d.referencePages ||
        docs.some((x) => p.documentIds.includes(x.id) && x.id !== d.id && x.name === name)
      )
        throw fail(400, '请为不同版本的来源 PDF 使用不同文件名');
      if (p.documentIds.includes(d.id)) return { id, documentId: d.id, version: p.version };
      const next = this.k.save({ ...p, documentIds: [...p.documentIds, d.id], status: 'draft' });
      return { id, documentId: d.id, version: next.version };
    });
  }
  async attachMarkdownImage(product, primary, { name, bytes, version }) {
    if (version !== product.version || product.status === 'archived')
      throw fail(409, '资料状态已变化，请刷新');
    const type = materialType(name);
    if (!type?.startsWith('image/')) throw fail(400, '请选择 Markdown 中引用的本地图片');
    validateFile(name, type, bytes);
    const { extraction } = primary;
    const original = this.k.documents.get(product.id, primary.id);
    const links = textReview(original.bytes, true).pictures.filter(
      (p) => p.image && p.name === name,
    );
    if (!links.length) throw fail(400, '图片文件名必须与 Markdown 中的本地引用一致');
    const pictures = await Promise.all(
      links.map(({ ref }) => reviewImage(bytes, [{ ref, page: 1 }])),
    );
    return transaction(this.db, () => {
      const p = this.get(product.id);
      if (
        p.version !== version ||
        p.status === 'archived' ||
        this.k.documents.running.has(primary.id) ||
        JSON.stringify(this.k.documents.list(p.id).find((d) => d.id === primary.id)?.extraction) !==
          JSON.stringify(extraction)
      )
        throw fail(409, '资料状态已变化，请刷新');
      const docs = this.k.documents.list(p.id);
      const existing = docs.find((d) => d.markdownImageFor === primary.id && d.name === name);
      if (existing) {
        if (existing.sha256 !== createHash('sha256').update(bytes).digest('hex'))
          throw fail(409, '此版本已关联同名图片，请在新版本中换图后再核对');
        return { id: p.id, documentId: existing.id, version };
      }
      const d = this.k.documents.store(p.id, {
        name,
        contentType: type,
        bytes,
        markdownImageFor: primary.id,
      });
      if (d.markdownImageFor !== primary.id || d.name !== name)
        throw fail(409, '该原图已以其他名称上传，请核对引用名');
      const indexed = new Map(pictures.map((picture) => [picture.evidence[0].ref, picture.key]));
      for (const block of extraction.review.blocks) {
        const key = indexed.get(block.ref);
        if (!key) continue;
        block.imageKey = key;
        delete block.issue;
      }
      extraction.warnings = extraction.warnings.filter(
        (w) => !links.some(({ ref }) => w.startsWith(ref + ' · ') && w.includes('缺少本地配图')),
      );
      extraction.review.images.push(
        ...pictures.map(({ key, item, evidence }) => ({
          key,
          item,
          evidence,
          relatedDocumentId: d.id,
        })),
      );
      this.k.documents.saveExtraction(primary.id, { extraction, reviewImages: pictures }, true);
      const next = this.k.save(
        { ...p, documentIds: [...p.documentIds, d.id] },
        { reviewedDocumentItems: true },
      );
      return { id: p.id, documentId: d.id, version: next.version };
    });
  }
  edit(id, value) {
    if (value && Object.hasOwn(value, 'quoteReview'))
      return transaction(this.db, () => {
        const p = this.get(id);
        const request = value.quoteReview;
        if (
          value.version !== p.version ||
          p.status === 'archived' ||
          request?.documentId !== p.documentIds?.[0]
        )
          throw fail(409, '素材版本已变更，请重新打开当前版本。');
        const doc = this.k.documents.list(id).find((d) => d.id === request.documentId);
        if (!doc?.extraction?.quoteRegions) throw fail(400, '请选择供应商报价原件');
        return changeSupplierQuote(this, p, doc, request);
      });
    if (value && Object.hasOwn(value, 'allowExternalOriginal'))
      return transaction(this.db, () => {
        const p = this.get(id);
        if (p.version !== value.version || p.status === 'archived')
          throw fail(409, '素材已变更，请刷新后重试');
        const doc = this.k.documents.list(id).find((d) => d.id === p.documentIds?.[0]);
        const { allowExternalOriginal, ...rest } = value;
        if (
          !p.materialOnly ||
          doc?.contentType !== types.mp4 ||
          typeof allowExternalOriginal !== 'boolean'
        )
          throw fail(400, '只可设置当前 MP4 原片的外发许可');
        if (allowExternalOriginal)
          this.db
            .prepare('INSERT OR REPLACE INTO material_external_videos VALUES(?,?)')
            .run(id, doc.id);
        else this.db.prepare('DELETE FROM material_external_videos WHERE product_id=?').run(id);
        return this.editFields(id, rest);
      });
    if (value && Object.hasOwn(value, 'documentItem'))
      return transaction(this.db, () => {
        const p = this.get(id);
        if (p.version !== value.version || p.status === 'archived')
          throw fail(409, '资料已变化，请刷新');
        const reviewer = typeof value.approvedBy === 'string' ? value.approvedBy.trim() : '';
        if (!reviewer || reviewer.length > 100 || !value.documentItem)
          throw fail(400, '请填写审核人姓名并选择要确认的条目');
        const doc = this.k.documents.list(id).find((d) => d.id === p.documentIds?.[0]);
        if (!doc) throw fail(404, '原件不存在');
        const records = confirmDocumentItem(this.k, p, doc, value.documentItem, reviewer);
        const parameterSet = this.k.documents.sealParameters(doc.id, records);
        return this.k.save(
          {
            ...p,
            parameterSet,
            status: records.length ? 'approved' : 'draft',
            approvedBy: reviewer,
          },
          { expectedVersion: p.version, reviewedDocumentItems: true },
        );
      });
    if (value && Object.hasOwn(value, 'parameterKeys'))
      return transaction(this.db, () => {
        const p = this.get(id);
        if (value.version !== p.version || p.status === 'archived')
          throw fail(409, '资料已变化，请刷新');
        const docs = this.k.documents.list(id).filter((d) => p.documentIds?.includes(d.id));
        const doc = docs.find((d) => d.id === p.documentIds[0]);
        if (doc?.extraction?.review) throw fail(400, '请在解析详情中分别确认条目');
        const candidates = doc?.extraction?.parameters;
        const { parameterKeys, ...rest } = value;
        if (!candidates || !Array.isArray(parameterKeys) || !parameterKeys.length)
          throw fail(400, '请选择需要采用的参数');
        const keys = new Set(parameterKeys);
        const chosen = candidates.filter((c) => keys.has(c.key));
        if (chosen.length !== keys.size) throw fail(409, '候选已变化，请重新核对');
        const distinct = new Set();
        const records = chosen.map((c) => {
          const identity = JSON.stringify([
            c.item.toLowerCase(),
            c.field.toLowerCase(),
            (c.conditions || '').toLowerCase(),
          ]);
          if (distinct.has(identity) || c.issue?.includes('补齐计量单位'))
            throw fail(400, '相同配置和参数只能采用一项，缺少单位请修正原件');
          distinct.add(identity);
          return { ...linkParameter(c, docs), documentId: doc.id, file: doc.name };
        });
        const set = this.k.documents.sealParameters(doc.id, records);
        return this.editFields(id, rest, set);
      });
    return this.editFields(id, value);
  }
  editFields(id, value, set) {
    const p = this.get(id);
    if (!value || value.version !== p.version) throw fail(409, '素材已变更，请刷新后重试');
    const allowed = new Set([
      'version',
      'name',
      'category',
      'keywords',
      'site',
      'sites',
      'status',
      'approvedBy',
      'cellEdits',
      'sourceFacts',
      'adoptDocumentId',
    ]);
    if (Object.keys(value).some((k) => !allowed.has(k))) throw fail(400, '素材编辑字段无效');
    const updates = set ? { parameterSet: set } : {};
    const supplierQuote = this.k.documents
      .list(id)
      .find((doc) => doc.id === p.documentIds?.[0] && doc.extraction?.quoteRegions);
    if (supplierQuote && value.status === 'approved')
      throw fail(400, '请在图文清单中分别审核报价及配图');
    if ((supplierQuote || p.quoteRevisionSet) && value.status === 'draft') {
      updates.quoteReviewSet = undefined;
      updates.quoteRevisionSet = undefined;
    }
    if (p.quoteRevisionSet && value.status === 'approved')
      throw fail(400, '请先从换版对照核实报价及配图。');
    if (supplierQuote && Object.hasOwn(value, 'cellEdits')) {
      const linked = (edits) =>
        (edits || []).filter((edit) => edit.documentId === supplierQuote.id);
      if (JSON.stringify(linked(value.cellEdits)) !== JSON.stringify(linked(p.cellEdits)))
        throw fail(400, '请在图文清单中校对供应商报价');
    }
    if (
      value.status === 'approved' &&
      this.k.documents.list(id).some((d) => d.id === p.documentIds?.[0] && d.extraction?.review)
    )
      throw fail(400, '请在解析详情中分别确认条目');
    if (
      value.status === 'approved' &&
      !set &&
      !p.parameterSet &&
      this.k.documents
        .list(id)
        .some(
          (d) =>
            d.id === p.documentIds?.[0] &&
            d.parseMode === parameterMode &&
            (!d.extraction?.sheets || d.extraction?.parameters),
        )
    )
      throw fail(400, '请先选择并确认型号参数');
    if (value.adoptDocumentId) {
      if (
        !this.db
          .prepare('SELECT 1 FROM product_documents WHERE id=? AND product_id=?')
          .get(value.adoptDocumentId, id)
      )
        throw fail(400, '原文件不属于当前资料');
      updates.documentIds = [...new Set([...(p.documentIds || []), value.adoptDocumentId])];
    }
    for (const k of ['name', 'keywords', 'status', 'approvedBy', 'cellEdits', 'sourceFacts'])
      if (Object.hasOwn(value, k)) updates[k] = value[k];
    if (Object.hasOwn(value, 'category')) updates.materialCategory = value.category || '未分类';
    if (Object.hasOwn(value, 'site')) Object.assign(updates, this.scope(value.site));
    if (Object.hasOwn(value, 'sites')) {
      if (
        !p.materialOnly ||
        'site' in value ||
        !Array.isArray(value.sites) ||
        value.sites.length > 20 ||
        value.sites.some((site) => !this.sites.some((s) => s.site === site))
      )
        throw fail(400, '请选择有效的适用品牌');
      const sites = [...new Set(value.sites)].sort();
      Object.assign(
        updates,
        sites.length === 1 ? this.scope(sites[0]) : { sourceUrl: '', brands: sites },
      );
    }
    if (
      value.status === 'approved' &&
      !(
        updates.documentIds?.length ||
        p.documentIds?.length ||
        p.sourceUrl ||
        p.attachments?.length
      )
    )
      throw fail(400, '需要有可核对的来源');
    return this.k.save({ ...p, ...updates }, { reviewedDocumentItems: !!supplierQuote });
  }
  bulk(value) {
    if (
      !Array.isArray(value?.items) ||
      !value.items.length ||
      value.items.length > 500 ||
      new Set(value.items.map((x) => x.id)).size !== value.items.length
    )
      throw fail(400, '请选择 1 至 500 份素材');
    if (
      !value.changes ||
      Object.keys(value.changes).some(
        (k) => !['category', 'site', 'keywords', 'status'].includes(k),
      ) ||
      ('status' in value.changes && !['archived', 'draft'].includes(value.changes.status))
    )
      throw fail(400, '无效的批量操作');
    return transaction(this.db, () => {
      for (const { id, version } of value.items) this.edit(id, { ...value.changes, version });
      return { updated: value.items.length };
    });
  }
}

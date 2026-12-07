import { quoteRevisionPage } from './supplier-quote-revisions.mjs';
import { mapQuoteRegion, quoteTemplate } from './quote-mapping.mjs';
import { supplierPictureId, supplierQuoteTargets } from './supplier-quote-review.mjs';
import { quotePreviewPage, sourceRows } from './supplier-workbooks.mjs';
import { legacyWorkbookType } from './legacy-workbooks.mjs';
import { sendStoredFile } from './file-response.mjs';
import { listFaq, changeFaq } from './material-faq.mjs';
import { listReplyFiles } from './reply-files.mjs';
import { pdfPageImage, regionImage, withPdf } from './parameter-extraction.mjs';
import { randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  openSync,
  closeSync,
  readSync,
  writeSync,
  readFileSync,
  unlinkSync,
  rmdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaterialLibrary } from './materials.mjs';
import { materialType, types } from './material-formats.mjs';
import { isPagedMaterial, materialPartBytes } from '../src/domain/material-upload.mjs';
import { workbookPage, knowledgePage, workbookType } from './product-workbooks.mjs';
import { quoteMode } from './quote-catalog.mjs';
const fail = (n, msg) => Object.assign(new Error(msg), { status: n });

// Return promptly through the public proxy while a catalogue is being recognised.
// Only progress and the small final receipt live here. Originals and passages are stored in SQLite.
function processMaterial(jobs, action) {
  const processingId = randomUUID();
  const job = { status: 202, result: { processingId } };
  jobs.set(processingId, job);
  void action((page, total) => {
    job.result = { processingId, page, total };
  })
    .then((result) => {
      job.status = 200;
      job.result = result;
    })
    .catch((error) => {
      job.status = error.status || 500;
      job.result = { error: error.status ? error.message : '原件提取失败，请重新打开资料重试。' };
    })
    .finally(() => setTimeout(() => jobs.delete(processingId), 5 * 60 * 1000).unref());
  return { processingId };
}
async function contents(request, expected) {
  const declared = Number(request.headers['content-length']);
  if (expected !== undefined && Number.isFinite(declared) && declared !== expected)
    throw fail(400, '素材分段长度无效');
  const chunks = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (expected !== undefined && size > expected) throw fail(400, '素材分段长度无效');
    chunks.push(part);
  }
  if (expected !== undefined && size !== expected) throw fail(400, '素材分段不完整');
  return Buffer.concat(chunks, size);
}

// Keep incomplete uploads outside the library. Only the complete file enters its normal
// validation, parsing, idempotency and version transaction.
async function readUpload(request, key, target, uploads, ensureTarget) {
  const range = request.headers['content-range'];
  if (range === undefined) {
    const bytes = await contents(request);
    ensureTarget?.();
    return { bytes };
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(range);
  if (!match || typeof key !== 'string' || !/^[\w-]{8,128}$/u.test(key))
    throw fail(400, '素材分段或操作编号无效');
  const [start, end, total] = match.slice(1).map(Number);
  if (
    !Number.isSafeInteger(total) ||
    total <= materialPartBytes ||
    start >= total ||
    start % materialPartBytes !== 0 ||
    end !== Math.min(start + materialPartBytes, total) - 1
  )
    throw fail(400, '素材分段范围无效');
  const part = await contents(request, end - start + 1);
  ensureTarget?.();
  let entry = uploads.get(key);
  if (!entry) {
    if (start !== 0) throw fail(409, '素材分段已失效，请重新上传');
    const directory = mkdtempSync(join(tmpdir(), 'shadeflow-material-'));
    const file = join(directory, 'upload');
    let fd;
    try {
      fd = openSync(file, 'wx+', 0o600);
    } catch (error) {
      rmdirSync(directory);
      throw error;
    }
    const dispose = () => {
      clearTimeout(entry.timer);
      uploads.delete(key);
      closeSync(fd);
      unlinkSync(file);
      rmdirSync(directory);
    };
    entry = {
      target,
      total,
      fd,
      received: 0,
      dispose,
      timer: setTimeout(dispose, 5 * 60 * 1000).unref(),
    };
    uploads.set(key, entry);
  }
  if (entry.target !== target || entry.total !== total || start > entry.received)
    throw fail(409, '素材分段冲突，请重新上传');
  if (start < entry.received) {
    const previous = Buffer.allocUnsafe(part.length);
    if (
      readSync(entry.fd, previous, 0, previous.length, start) !== previous.length ||
      !previous.equals(part)
    )
      throw fail(409, '素材分段冲突，请重新上传');
  } else {
    try {
      if (writeSync(entry.fd, part, 0, part.length, start) !== part.length)
        throw fail(503, '素材分段写入失败，请重新上传');
    } catch (error) {
      entry.dispose();
      throw error;
    }
    entry.received = end + 1;
  }
  if (entry.received < total) {
    entry.timer.refresh();
    return { received: end + 1 };
  }
  try {
    return { bytes: readFileSync(entry.fd) };
  } finally {
    entry.dispose();
  }
}
export async function handleMaterials({
  request,
  response,
  url,
  knowledge,
  getEnv,
  fetchImpl,
  readJson,
  json,
  onChange,
  sites,
  uploads,
  jobs,
}) {
  const method = request.method,
    endpoint = url.pathname.slice('/api/v1/materials'.length);
  if (endpoint === '/quote-template' && method === 'GET') {
    const bytes = await quoteTemplate();
    response.writeHead(200, {
      'Content-Type': workbookType,
      'Content-Disposition':
        "attachment; filename=quote-template.xlsx; filename*=UTF-8''" +
        encodeURIComponent('供应商报价模板.xlsx'),
      'Content-Length': bytes.length,
      'Cache-Control': 'private, no-store',
    });
    return response.end(bytes);
  }
  if (endpoint === '/faq') {
    if (method === 'GET')
      return json(response, 200, listFaq(knowledge.db, Object.fromEntries(url.searchParams)));
    if (['POST', 'DELETE'].includes(method)) {
      const saved = changeFaq(knowledge.db, method, await readJson(request, 256 * 1024));
      onChange?.();
      return json(response, 200, saved);
    }
    throw fail(405, '不支持的 FAQ 操作');
  }
  if (endpoint === '/reply-files' && method === 'POST')
    return json(response, 200, listReplyFiles(knowledge.db, await readJson(request)));
  const library = new MaterialLibrary(knowledge, sites?.() || []);
  const progress = /^\/processing\/([\da-f-]{36})$/u.exec(endpoint);
  if (progress && method === 'GET') {
    const job = jobs.get(progress[1]);
    if (!job) throw fail(410, '提取进度已过期，请重新打开资料查看结果。');
    return json(response, job.status, job.result);
  }
  const respondAsync = request.headers.prefer === 'respond-async';
  const parts =
    method === 'POST' && /^\/(?:pk_[a-f0-9]{32}\/(?:versions|evidence)\/)?parts$/u.test(endpoint);
  const path = parts ? endpoint.slice(0, -'/parts'.length) : endpoint,
    q = Object.fromEntries(url.searchParams);
  if (!path && method === 'GET') {
    const categories = url.searchParams.getAll('category').filter(Boolean);
    return json(
      response,
      200,
      library.list({ ...q, category: categories.length ? categories : '' }),
    );
  }
  if (path === '/bulk' && method === 'POST') {
    const result = library.bulk(await readJson(request));
    onChange?.();
    return json(response, 200, result);
  }
  const photoPath =
    /^\/(pk_[a-f0-9]{32})\/document\/(pd_[a-f0-9]{64})\/photos(?:\/(catalog|carry|kbphoto_[\w-]+))?$/.exec(
      path,
    );
  if (photoPath) {
    const [, product, doc, action] = photoPath,
      store = knowledge.documents.photos;
    if (action === 'catalog' && method === 'GET') {
      store.owned(product, doc);
      return json(
        response,
        200,
        knowledge.db
          .prepare(
            "SELECT sheet,item,slot,id,active FROM workbook_image_assets WHERE document_id=? ORDER BY active DESC,slot!='主图',slot",
          )
          .all(doc),
      );
    }
    if (!action && method === 'GET' && typeof q.item === 'string' && typeof q.sheet === 'string')
      return json(response, 200, { photos: store.forItem(product, doc, q.sheet, q.item, q.row) });
    if (!action && method === 'GET') return json(response, 200, store.list(product, doc, q));
    if (!action && method === 'POST')
      return json(
        response,
        200,
        await store.change(product, doc, await readJson(request, 9 * 1024 * 1024)),
      );
    if (action === 'carry' && method === 'GET')
      return json(response, 200, store.suggestions(product, doc));
    if (action === 'carry' && method === 'POST')
      return json(
        response,
        200,
        store.carry(product, doc, (await readJson(request, 128 * 1024)).ids),
      );
    if (action && method === 'GET') {
      const bytes = store.image(product, doc, action);
      response.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, no-store',
        'Content-Length': bytes.length,
      });
      return response.end(bytes);
    }
    throw fail(405, '图片操作不支持此方法');
  }
  const match =
    /^\/(pk_[a-f0-9]{32})(?:\/(versions|restore|extract|document|evidence)(?:\/(pd_[a-f0-9]{64})(?:\/(rows|region|figure|review-image|pdf-page|source-rows|quote-preview|quote-mapping|quote-targets|quote-revision))?)?)?$/.exec(
      path,
    );
  const [, id, op, docId, rows] = match || [];
  if (id && op === 'evidence' && !docId && method === 'POST') {
    if (parts !== (request.headers['content-range'] !== undefined))
      throw fail(400, '来源文件分段请求无效');
    const upload = await readUpload(
      request,
      request.headers['idempotency-key'],
      url.pathname + url.search,
      uploads,
      () => library.get(id),
    );
    if (!upload.bytes) return json(response, 202, upload);
    const result = await library.attachEvidence(id, {
      name: q.name,
      bytes: upload.bytes,
      version: Number(q.version),
    });
    onChange?.();
    return json(response, 201, result);
  }
  if (method === 'POST' && (!path || (op === 'versions' && !docId))) {
    const name = q.name || '',
      type = materialType(name);
    if (!type) {
      if (/\.doc$/iu.test(name)) throw fail(400, '请在 Word 中另存为 .docx，再上传原件');
      throw fail(400, '不支持该文件类型');
    }
    const key = request.headers['idempotency-key'];
    if (parts !== (request.headers['content-range'] !== undefined))
      throw fail(400, '素材分段请求无效');
    const upload = await readUpload(
      request,
      key,
      url.pathname + url.search,
      uploads,
      id ? () => library.get(id) : undefined,
    );
    if (!upload.bytes) return json(response, 202, upload);
    let workbookMappings;
    if (q.mappings) {
      try {
        workbookMappings = JSON.parse(q.mappings);
      } catch {
        throw fail(400, '工作表映射无效');
      }
    }
    const save = async (onPage) => {
      const data = await library.upload({
        name,
        mode: q.mode,
        workbookMappings,
        supplier: q.supplier,
        site: q.site || '',
        category: q.category || '',
        version: q.version === undefined ? undefined : Number(q.version),
        id,
        bytes: upload.bytes,
        key,
        env: getEnv(),
        fetchImpl,
        onPage,
      });
      onChange?.();
      return data;
    };
    if (
      type !== types.mp4 &&
      (isPagedMaterial(type) ||
        [workbookType, legacyWorkbookType, types.md].includes(type) ||
        ['model_parameters', 'rich_layout_recognition', quoteMode].includes(q.mode)) &&
      q.mode !== 'asset_only' &&
      respondAsync
    )
      return json(response, 202, processMaterial(jobs, save));
    return json(response, 201, await save());
  }
  if (id && !op) {
    if (method === 'GET') return json(response, 200, library.detail(id, q.revision));
    if (method === 'DELETE') {
      const { version } = (await readJson(request)) ?? {};
      library.delete(id, version);
      for (const upload of uploads.values()) {
        if (upload.target.startsWith('/api/v1/materials/' + id + '/')) upload.dispose();
      }
      onChange?.();
      return json(response, 200, { ok: true });
    }
    if (method === 'PATCH') {
      const value = library.edit(id, await readJson(request, 4 * 1024 * 1024));
      onChange?.();
      return json(response, 200, { id, version: value.version });
    }
  }
  if (id && op === 'restore' && !docId && method === 'POST') {
    const { revision, version } = await readJson(request);
    if (!Number.isSafeInteger(revision) || revision >= version) throw fail(400, '请选择历史版本');
    const prior = library.detail(id, revision).product;
    const product = knowledge.save(
      {
        ...prior,
        version,
        status: 'draft',
        approvedBy: '',
        quoteReviewSet: undefined,
        quoteRevisionSet: undefined,
      },
      { expectedVersion: version },
    );
    onChange?.();
    return json(response, 200, { id, version: product.version });
  }
  if (id && op === 'extract' && docId && method === 'POST') {
    if (knowledge.documents.list(id).some((d) => d.id === docId && d.contentType === types.mp4))
      throw fail(400, 'MP4 仅保存原件，无需解析。');
    if (q.reparse === '1') {
      const { product, documents } = library.detail(id);
      if (
        product.status === 'archived' ||
        !documents.some((d) => d.id === docId && !d.referencePages)
      )
        throw fail(409, '只能重新解析当前在用版本。');
    }
    const current = library.get(id);
    const document = knowledge.documents.list(id).find((d) => d.id === docId);
    const supplierRevision =
      current.documentIds?.[0] === docId &&
      (current.quoteRevisionSet || document?.extraction?.quoteRegions) &&
      [workbookType, legacyWorkbookType].includes(document?.contentType) &&
      (q.reparse === '1' || current.quoteRevisionSet) &&
      (!q.mode || q.mode === quoteMode);
    const extract = async (onPage) => {
      if (supplierRevision) {
        const expected = q.version === undefined ? current.version : Number(q.version);
        const saved = await library.parseQuoteRevision(id, docId, expected, {
          env: getEnv(),
          fetchImpl,
          onPage,
        });
        onChange?.();
        return { ok: true, version: saved.version };
      }
      if (q.reparse === '1') {
        const result = await library.reparse(id, docId, {
          env: getEnv(),
          fetchImpl,
          onPage,
          mode: q.mode,
          version: q.version === undefined ? undefined : Number(q.version),
        });
        onChange?.();
        return result;
      }
      await knowledge.documents.extract(id, docId, {
        env: getEnv(),
        fetchImpl,
        material: true,
        onPage,
        mode: q.mode,
      });
      return { ok: true };
    };
    if (respondAsync) return json(response, 202, processMaterial(jobs, extract));
    return json(response, 200, await extract());
  }
  if (id && op === 'document' && docId && rows === 'quote-mapping' && method === 'POST') {
    const value = await mapQuoteRegion(library, id, docId, await readJson(request, 16 * 1024));
    if (value.version) onChange?.();
    return json(response, 200, value);
  }
  if (id && op === 'document' && docId && rows === 'source-rows' && method === 'GET')
    return json(
      response,
      200,
      sourceRows(knowledge.documents.workbookBytes(id, docId), q.sheet, q.start, q.focus),
    );
  if (id && op === 'document' && docId && method === 'GET') {
    if (rows === 'quote-preview') {
      const product = library.atVersion(id, q.revision);
      if (!product.documentIds?.includes(docId)) throw fail(404, '该版本没有此报价原件');
      return json(response, 200, quotePreviewPage(knowledge.documents.workbookBytes(id, docId), q));
    }
    if (rows === 'quote-revision') {
      const product = library.atVersion(id, q.revision);
      if (!product.documentIds?.includes(docId)) throw fail(404, '该版本没有此报价原件');
      return json(response, 200, quoteRevisionPage(knowledge.db, product, { id: docId }, q));
    }
    if (rows === 'quote-targets') {
      const product = library.get(id);
      if (!product.documentIds?.includes(docId)) throw fail(404, '报价原件不存在');
      return json(response, 200, supplierQuoteTargets(knowledge.db, product, docId, q));
    }
    if (rows === 'review-image') {
      const picture = knowledge.db
        .prepare(
          'SELECT a.jpeg FROM product_review_images a JOIN product_documents d ON d.id=a.document_id WHERE d.product_id=? AND d.id=? AND a.id=?',
        )
        .get(id, docId, q.key ?? '');
      if (!picture) throw fail(404, '原文配图不存在');
      response.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return response.end(Buffer.from(picture.jpeg));
    }
    if (rows === 'pdf-page') {
      const page = Number(q.page);
      const file = knowledge.documents.get(id, docId);
      if (file.contentType !== types.pdf || !Number.isSafeInteger(page) || page < 1)
        throw fail(404, 'PDF 原页不存在');
      const { pixels, total } = await withPdf(file.bytes, async (document) => {
        const total = document.getPageCount();
        if (page > total) throw fail(404, 'PDF 原页不存在');
        const original = document.getPage(page - 1);
        try {
          return { pixels: await pdfPageImage(original), total };
        } finally {
          original.close();
        }
      });
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'X-Total-Pages': total,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return response.end(pixels);
    }
    if (rows === 'figure') {
      const figure = knowledge.db
        .prepare(
          'SELECT f.jpeg FROM product_quote_figures f JOIN product_documents d ON d.id=f.document_id WHERE d.product_id=? AND f.document_id=? AND f.idx=?',
        )
        .get(id, docId, q.index ?? -1);
      let bytes = figure?.jpeg;
      if (!bytes) {
        const image = knowledge.db
          .prepare(
            `SELECT json_extract(f.value,'$.reviewKey') key
          FROM product_documents d, json_each(d.extraction,'$.figures') f
          WHERE d.product_id=? AND d.id=? AND json_extract(f.value,'$.sha') IS NOT NULL
          AND json_extract(f.value,'$.index')=CAST(? AS INTEGER)`,
          )
          .get(id, docId, q.index ?? -1);
        if (!image) throw fail(404, '原表图片不存在');
        bytes = knowledge.documents.photos.image(id, docId, supplierPictureId(docId, image.key));
      }
      response.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, no-store',
      });
      return response.end(Buffer.from(bytes));
    }
    if (rows === 'region') {
      const doc = knowledge.documents.get(id, docId);
      const candidate =
        doc.extraction?.parameters?.find((p) => p.key === q.key) ||
        (q.set &&
          knowledge.documents
            .parameterRecords(q.set)
            .find((p) => p.documentId === docId && p.key === q.key));
      if (!candidate?.box) throw fail(404, '原图区域不存在');
      const png = await regionImage(doc, candidate.page, candidate.box, candidate.ref);
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return response.end(png);
    }
    if (rows && q.view === 'knowledge') {
      const data = library.detail(id, q.revision);
      const doc = data.documents.find((d) => d.id === docId);
      if (!doc) throw fail(404, '该版本没有此原件');
      return json(
        response,
        200,
        knowledgePage(knowledge.db, doc, q.sheet, data.product, q.page, q.q),
      );
    }
    if (rows)
      return json(response, 200, workbookPage(knowledge.db, id, docId, { ...q, material: true }));
    const meta = knowledge.db
      .prepare('SELECT metadata FROM product_documents WHERE id=? AND product_id=?')
      .get(docId, id);
    if (!meta) throw fail(404, '原件不存在');
    const file = JSON.parse(meta.metadata);
    return sendStoredFile(
      request,
      response,
      file,
      q.download === '1',
      (offset, length) =>
        knowledge.db
          .prepare(
            'SELECT substr(content,?,?) bytes FROM product_documents WHERE id=? AND product_id=?',
          )
          .get(offset, length, docId, id).bytes,
    );
  }
  throw fail(404, '素材接口不存在');
}

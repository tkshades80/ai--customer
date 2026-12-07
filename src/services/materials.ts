import type { Layout } from '../domain/workbook-layout.mjs';
export type WorkbookMapping = Pick<Layout, 'kind' | 'fields'>;
export type ParseMode =
  | 'rich_layout_recognition'
  | 'text_recognition'
  | 'model_parameters'
  | 'quote_catalog'
  | 'asset_only';
import { materialPartBytes } from '../domain/material-upload.mjs';

export const materialFormats = [
  'PDF',
  'Word',
  'PowerPoint',
  'Markdown',
  'TXT',
  'Excel',
  '图片',
  '视频',
];
export const acceptMaterials =
  '.pdf,.docx,.doc,.pptx,.xlsx,.xls,.md,.markdown,.txt,.jpg,.jpeg,.png,.gif,.webp,.mp4,.webm,.mov';
export type Site = { site: string; brand: string };
export type Reference = { documentId: string; location: string; text: string };
export type Correction = {
  documentId: string;
  sheet: string;
  ref: string;
  value: string;
  kind?: 'correction' | 'adjustment';
  raw?: string;
  candidate?: string;
  sourceRef?: string;
  sourceText?: string;
  changedAt?: string;
};
export type Material = {
  id: string;
  name: string;
  version: number;
  status: string;
  updatedAt: string;
  category: string;
  keywords: string[];
  sites: string[];
  fileName: string | null;
  documentId: string | null;
  contentType: string | null;
  size: number;
  format: string;
  parseMode?: ParseMode;
  extractionStatus: 'pending' | 'processing' | 'ready' | 'failed' | 'manual';
  extractionCount: number;
};
export type MaterialList = {
  items: Material[];
  total: number;
  page: number;
  pageSize: number;
  sites: Site[];
  categories: string[];
};
export type ReviewEvidence = { page?: number; ref: string; box?: number[] };
export type ReviewImage = {
  key: string;
  item: string;
  conditions?: string;
  evidence: ReviewEvidence[];
  allowAttachment?: boolean;
  issue?: string;
  internalOnly?: boolean;
};
export type ReviewBlock =
  | { kind: 'text'; ref: string; text: string; heading?: number }
  | {
      kind: 'row';
      ref: string;
      tableRef: string;
      tableRow: number;
      row: string[];
      headers: string[];
    }
  | {
      kind: 'image';
      ref: string;
      tableRef?: string;
      tableRow?: number;
      tableColumn?: number;
      imageKey?: string;
      caption?: string;
      issue?: string;
    };
export type DocumentItemChange = {
  documentId: string;
  key: string;
  item?: string;
  field?: string;
  value?: string;
  conditions?: string;
  allowAttachment?: boolean;
  remove?: boolean;
  region?: number[];
  regionKind?: 'parameter' | 'image';
};
export type ModelParameter = {
  key: string;
  item: string;
  field: string;
  value: string;
  conditions?: string;
  quote: string;
  evidence?: ReviewEvidence[];
  originalValue?: string;
  issue?: string;
  origin?: string;
  page?: number;
  sheet?: string;
  ref: string;
  box?: number[];
  upstream?: { documentId: string; file: string; page: number };
};
export type ProductField = {
  item: string;
  field: string;
  value: string;
  ref: string;
  sheet?: string;
  ownerRef?: string;
};
export type QuoteTarget = {
  key: string;
  model: string;
  configuration: string;
  sheet: string;
  number?: number;
  ready?: boolean;
  regionId?: string;
};
export type QuotePictureUse = 'pending' | 'main' | 'detail' | 'shared' | 'reference';
export type QuoteFigure = {
  row?: number;
  endRow?: number;
  label: string;
  source: string;
  index: number;
  reviewKey?: string;
  assetId?: string;
  sheet?: string;
  range?: string;
  captionRef?: string;
  caption?: string;
  purpose?: QuotePictureUse;
  suggestion?: QuotePictureUse;
  allowAttachment?: boolean;
  candidates?: QuoteTarget[];
  bindings?: QuoteTarget[];
  reviewer?: string;
};
export type QuoteReviewChange =
  | {
      action: 'edit';
      key: string;
      ref: string;
      value: string;
      kind: 'correction' | 'adjustment';
      sourceRef?: string;
    }
  | {
      action: 'approve' | 'withdraw' | 'history';
      keys: string[];
      reviewer: string;
      reason?: string;
    }
  | { action: 'carry'; reviewer: string; keys: string[]; region?: never }
  | { action: 'carry'; reviewer: string; region: string; keys?: never }
  | {
      action: 'picture';
      key: string;
      purpose: QuotePictureUse;
      keys: string[];
      allowAttachment: boolean;
      reviewer: string;
      reason?: string;
    };
export type QuoteMapping = {
  headerStart: number;
  headerEnd: number;
  dataStart: number;
  dataEnd: number;
  fields: Record<string, number>;
};
export type QuoteSource = { ref: string; text: string; formula?: string; range?: string };
export type QuoteRowEvidence = {
  regionId: string;
  mappingStatus: QuoteRegion['status'];
  issues: string[];
  conflicts: QuoteSource[];
  evidence: Record<string, QuoteSource>;
};
export type QuoteRegion = {
  id: string;
  sheet: string;
  rowSheet?: string;
  title?: string;
  index: number;
  status: 'suggested' | 'confirmed' | 'unmapped';
  historical?: boolean;
  mapping: QuoteMapping;
  columns: { column: number; label: string; sources: QuoteSource[] }[];
  reviewEdits?: (Correction & {
    field: string;
    model: string;
    original: string;
    revision: number;
  })[];
};
export type StoredDocument = {
  markdownImageFor?: string;
  supplier?: string;
  referencePages?: number;
  id: string;
  name: string;
  size: number;
  contentType: string;
  sha256: string;
  parseMode?: ParseMode;
  createdAt: string;
  extraction: null | {
    photoCount?: number;
    review?: {
      format: 'pdf' | 'docx' | 'image' | 'markdown' | 'txt';
      images: ReviewImage[];
      blocks: ReviewBlock[];
    };
    productFields?: ProductField[];
    parameters?: ModelParameter[];
    facts: { text: string; page: number; location: string; source?: 'vision' }[];
    warnings: string[];
    quoteRegions?: QuoteRegion[];
    sheets?: {
      name: string;
      rows: number;
      kind?: Layout['kind'];
      fields?: Layout['fields'];
      headers?: string[];
    }[];
    terms?: string[];
    figures?: QuoteFigure[];
    model: string;
    pageCount?: number;
    mode?: ParseMode;
    extractedAt?: string;
  };
};
export type Product = {
  parameterSet?: string;
  materialOnly?: boolean;
  id: string;
  version: number;
  status: string;
  name: string;
  materialCategory?: string;
  keywords?: string[];
  cellEdits?: Correction[];
  sourceFacts?: Reference[];
  approvedBy: string;
  specifications: string;
  sourceUrl: string;
  documentIds?: string[];
  attachments: string[];
};
export type QuoteRevisionStatus = {
  phase: 'pending' | 'failed' | 'ready';
  attemptType: 'replacement' | 'reparse';
  message?: string;
  complete: boolean;
  unresolved: number;
  carryRegions: { id: string; count: number }[];
  recheckCount: number;
};
export type QuoteRevisionRow = {
  key: string;
  model: string;
  configuration: string;
  sheet: string;
  number: number;
  regionId: string;
  mappingStatus: QuoteRegion['status'];
  issues: string[];
  values: {
    field: string;
    raw: string;
    candidate: string;
    value: string;
    sourceRef: string;
    originalRef: string;
  }[];
};
export type QuoteRevisionEntry = {
  id: string;
  type: 'row' | 'picture';
  kind: 'carry' | 'mapping' | 'changed' | 'ambiguous' | 'picture' | 'unknown' | 'missing';
  reason?: string;
  old: {
    documentId: string;
    version: number;
    file: string;
    effective: boolean;
    value: QuoteRevisionRow | QuoteFigure;
  };
  candidates: (QuoteRevisionRow | QuoteFigure)[];
  candidateCount: number;
  decision?: {
    choice: string;
    reason: string;
    reviewer: string;
    at: string;
    selected?: QuoteRevisionRow | QuoteFigure;
  };
  decisions?: NonNullable<QuoteRevisionEntry['decision']>[];
};
export type MaterialDetail = {
  product: Product;
  quoteReview?: {
    approvedRows: number;
    approvedPictures: number;
    status: 'partial' | 'approved' | 'pending';
  };
  quoteRevision?: QuoteRevisionStatus;
  externalOriginalAllowed?: boolean;
  confirmedParameters?: ModelParameter[];
  confirmedImages?: ReviewImage[];
  documents: StoredDocument[];
  history: number[];
  sites: string[];
  siteOptions: Site[];
  currentVersion: number;
};
export const materialApi = '/api/v1/materials';
export const sourceUrl = (id: string, document: string) =>
  materialApi + '/' + id + '/document/' + document;
type ExtractionProgress = (page: number, total: number) => void;
export async function materialsRequest<T>(
  path: string,
  init: RequestInit = {},
  onPage?: ExtractionProgress,
): Promise<T> {
  let response = await fetch(materialApi + path, init);
  while (true) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data)
      throw new Error(
        data?.error ||
          (response.status === 413
            ? '上传请求超过网关上限，请联系管理员检查素材上传配置'
            : '素材操作失败，请刷新后重试'),
      );
    if (response.status !== 202 || !data.processingId) return data as T;
    if (data.page) onPage?.(data.page, data.total);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await fetch(materialApi + '/processing/' + data.processingId, {
      signal: init.signal,
      cache: 'no-store',
    });
  }
}
export const sendJson = <T>(path: string, method: string, body: unknown) =>
  materialsRequest<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
export async function uploadMaterial(
  file: File,
  options: {
    site?: string;
    category?: string;
    supplier?: string;
    id?: string;
    version?: number;
    mappings?: Record<string, WorkbookMapping>;
    mode?: ParseMode;
  },
  key: string,
  onPage?: ExtractionProgress,
) {
  if (/\.doc$/iu.test(file.name)) throw new Error('请在 Word 中另存为 .docx，再上传原件');
  const mode = /\.mp4$/iu.test(file.name)
    ? 'asset_only'
    : (options.mode === 'rich_layout_recognition' &&
          /\.(pdf|docx|png|jpe?g|webp|gif)$/iu.test(file.name)) ||
        (['rich_layout_recognition', 'text_recognition'].includes(options.mode ?? '') &&
          /\.(txt|md|markdown)$/iu.test(file.name))
      ? 'model_parameters'
      : options.mode;
  const q = new URLSearchParams({ name: file.name });
  const paged = /\.(?:pdf|docx|pptx)$/iu.test(file.name);
  const structured =
    (mode === 'model_parameters' || mode === 'quote_catalog') &&
    !/\.(?:webm|mp4|mov)$/iu.test(file.name);
  const media = /\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/iu.test(file.name);
  if (
    (mode === 'asset_only' ||
      paged ||
      structured ||
      (media && ['rich_layout_recognition', 'asset_only'].includes(mode ?? ''))) &&
    mode
  )
    q.set('mode', mode);
  if (options.mappings) q.set('mappings', JSON.stringify(options.mappings));
  if (options.site) q.set('site', options.site);
  if (options.supplier?.trim()) q.set('supplier', options.supplier.trim());
  if (options.category) q.set('category', options.category);
  if (options.version) q.set('version', String(options.version));
  const path = options.id ? '/' + options.id + '/versions' : '';
  type Result = { id: string; documentId: string; warning: string; reused: boolean };
  const workbookOrMarkdown = /\.(?:xlsx?|md|markdown)$/iu.test(file.name);
  return uploadBytes<Result>(
    file,
    path,
    q,
    key,
    mode !== 'asset_only' && (paged || workbookOrMarkdown || structured || media),
    onPage,
  );
}
async function uploadBytes<Result>(
  file: File,
  path: string,
  q: URLSearchParams,
  key: string,
  asyncJob = false,
  onPage?: ExtractionProgress,
) {
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Idempotency-Key': key,
    ...(asyncJob ? { Prefer: 'respond-async' } : {}),
  };
  if (file.size <= materialPartBytes)
    return materialsRequest<Result>(
      path + '?' + q,
      { method: 'POST', headers, body: file },
      onPage,
    );
  const parts = path + '/parts?' + q;
  for (let start = 0; ; start += materialPartBytes) {
    const end = Math.min(file.size, start + materialPartBytes);
    const init = {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + file.size,
      },
      body: file.slice(start, end),
    };
    if (end === file.size) return materialsRequest<Result>(parts, init, onPage);
    const { received } = await materialsRequest<{ received: number }>(parts, init);
    if (received !== end) throw new Error('素材分段未完整接收，请重新上传');
  }
}
export async function attachParameterSource(id: string, version: number, file: File) {
  return uploadBytes<{ version: number }>(
    file,
    '/' + id + '/evidence',
    new URLSearchParams({ name: file.name, version: String(version) }),
    crypto.randomUUID(),
  );
}
export const fileSize = (n: number) =>
  n >= 1048576
    ? (n / 1048576).toFixed(1) + ' MB'
    : n >= 1024
      ? (n / 1024).toFixed(1) + ' KB'
      : n + ' B';
export const statusName = (s: string) =>
  s === 'approved' ? '已审核' : s === 'archived' ? '已撤回' : '待审核';
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重试');

import { useEffect, useState } from 'react';
import {
  materialsRequest,
  sourceUrl,
  type Correction,
  type QuoteFigure,
  type QuoteReviewChange,
  type QuoteRowEvidence,
} from '../../services/materials';
import { PriceAmount } from './PriceAmount';
import './catalog.css';

type Cell = { ref: string; field: string; value: string; sourceRef?: string };
type ReviewedCell = Cell & {
  raw: string;
  candidate: string;
  edit?: Correction;
  originalRef: string;
};
type ReviewedRow = {
  key: string;
  eligible: boolean;
  cells: ReviewedCell[];
  issues: string[];
  reviewer?: string;
};
type Row = {
  number: number;
  cells: Cell[];
  quote?: QuoteRowEvidence;
  review?: ReviewedRow;
  photos: { id: string; slot: string; origin: string }[];
};
export function UploadedQuote({
  product,
  doc,
  sheets,
  terms,
  figures,
  edits,
  writable,
  onSave,
  onPage,
  pdf,
  workbook,
  region,
  version,
  onSource,
  revision,
  reviewer = '',
  onReview,
}: {
  product: string;
  doc: string;
  sheets: {
    name: string;
    rows: number;
    fields?: { price?: string; model?: string; photo?: string };
  }[];
  terms: string[];
  figures: QuoteFigure[];
  edits: Correction[];
  writable: boolean;
  onSave: (sheet: string, ref: string, value: string, original: string) => Promise<boolean>;
  onPage: (page: number) => void;
  pdf: boolean;
  workbook: boolean;
  region?: string;
  version?: number;
  onSource?: (refs: string[]) => void;
  revision?: number;
  reviewer?: string;
  onReview?: (change: QuoteReviewChange) => Promise<boolean>;
}) {
  const [sheet, setSheet] = useState(sheets[0].name),
    [page, setPage] = useState(1),
    [query, setQuery] = useState('');
  const [review, setReview] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [data, setData] = useState<{ rows: Row[]; total: number; pageSize: number } | null>(null),
    [error, setError] = useState('');
  const base = '/' + product + '/document/' + doc;
  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError('');
    materialsRequest<NonNullable<typeof data>>(
      base +
        '/rows?' +
        new URLSearchParams({
          sheet,
          q: query,
          page: String(page),
          ...(region && { region, review }),
          ...(revision && { revision: String(revision) }),
        }),
      { signal: controller.signal },
    )
      .then((r) => {
        if (!controller.signal.aborted) setData(r);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [base, sheet, page, query, region, version, review, revision]);
  return (
    <section className="pc" aria-label="完整图文清单">
      <div className="pc-toolbar">
        <label className="pc-search">
          <input
            aria-label="查找型号或品名"
            placeholder="查找型号或品名"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />
        </label>
        {!region && sheets.length > 1 && (
          <select
            aria-label="选择报价表"
            value={sheet}
            onChange={(e) => {
              setSheet(e.target.value);
              setPage(1);
            }}
          >
            {sheets.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name}（{s.rows}）
              </option>
            ))}
          </select>
        )}
        {region && (
          <label>
            审核状态{' '}
            <select
              value={review}
              onChange={(event) => {
                setReview(event.target.value);
                setPage(1);
                setSelected([]);
              }}
            >
              <option value="">全部报价</option>
              <option value="pending">待核对及待审核</option>
              <option value="approved">已审核</option>
            </select>
          </label>
        )}
        {onReview && selected.length > 0 && (
          <button
            className="kb-primary"
            disabled={!writable || !reviewer.trim()}
            onClick={async () => {
              if (await onReview({ action: 'approve', keys: selected, reviewer })) setSelected([]);
            }}
          >
            审核所选报价（{selected.length}）
          </button>
        )}
      </div>
      {figures.length > 0 && (
        <details>
          <summary>
            {figures.some((figure) => figure.reviewKey) ? '原表参考图与待核对图片' : '系列参考图'}（
            {figures.length}）
          </summary>
          <div className="pc-photos">
            {figures.map((f) => (
              <figure key={f.index}>
                <a
                  className="pc-photo"
                  target="_blank"
                  rel="noreferrer"
                  href={sourceUrl(product, doc) + '/figure?index=' + f.index}
                >
                  <img
                    src={sourceUrl(product, doc) + '/figure?index=' + f.index}
                    loading="lazy"
                    alt={f.label}
                  />
                </a>
                <figcaption>
                  {f.label}
                  <br />
                  {!f.reviewKey && <small>{f.source}</small>}
                </figcaption>
              </figure>
            ))}
          </div>
        </details>
      )}
      {terms.length > 0 && (
        <details>
          <summary>报价条件</summary>
          {terms.map((term, i) => (
            <p className="pc-terms" key={i}>
              {term}
            </p>
          ))}
        </details>
      )}
      {error && <p role="alert">{error}</p>}
      {data && (
        <>
          <section className="pc-group">
            <div className="pc-column-head">
              <span>
                {data.rows.some((r) => r.photos?.length) ||
                sheets.find((s) => s.name === sheet)?.fields?.photo
                  ? '产品与配图'
                  : '产品'}
              </span>
              <span>规格与来源</span>
              <span>参考价格</span>
            </div>
            {data.rows.map((row) => {
              const amount = row.cells.find(
                (c) =>
                  c.field === '参考价格' ||
                  c.field === sheets.find((s) => s.name === sheet)?.fields?.price,
              );
              const effective = (cell: Cell) =>
                row.review?.cells.find(({ ref }) => ref === cell.ref)?.value ??
                edits.find((e) => e.documentId === doc && e.sheet === sheet && e.ref === cell.ref)
                  ?.value ??
                cell.value;
              const label = effective(
                row.cells.find(
                  (c) => c.field === sheets.find((s) => s.name === sheet)?.fields?.model,
                ) ?? row.cells[0],
              );
              const original = row.cells.find((c) => c.field === '来源')?.value;
              const pageNumber = Number(/^PDF p\.(\d+)/u.exec(sheet)?.[1]);
              return (
                <article className="pc-record pc-grid" key={row.number}>
                  <div className="pc-identity">
                    <h3>{label}</h3>
                    <div className="pc-photos">
                      {row.photos?.length && label === row.cells[0].value
                        ? row.photos.map((p) => (
                            <div key={p.id} className="pc-shared">
                              <a
                                className="pc-photo"
                                href={sourceUrl(product, doc) + '/photos/' + p.id}
                                target="_blank"
                                rel="noreferrer"
                                title={p.origin}
                              >
                                <img
                                  loading="lazy"
                                  alt={label + ' ' + p.slot}
                                  src={sourceUrl(product, doc) + '/photos/' + p.id}
                                />
                              </a>
                              {row.photos.length > 1 && <small>{p.slot}</small>}
                            </div>
                          ))
                        : sheets.find((s) => s.name === sheet)?.fields?.photo && (
                            <small className="pc-no-photo">暂无已归属配图</small>
                          )}
                    </div>
                  </div>
                  <div>
                    <dl className="pc-facts">
                      {row.cells
                        .slice(1)
                        .filter(
                          (c) =>
                            effective(c) &&
                            c.ref !== amount?.ref &&
                            !['参考价格', '单位', '币种', '来源'].includes(c.field) &&
                            !(c.field === '适用条件' && effective(c) === terms.join('\n')),
                        )
                        .map((c) => (
                          <div key={c.ref} className={c.value.length > 38 ? 'pc-wide' : ''}>
                            <dt>{c.field}</dt>
                            <dd>{effective(c)}</dd>
                          </div>
                        ))}
                    </dl>
                    {pdf && pageNumber ? (
                      <button className="pc-edit" onClick={() => onPage(pageNumber)}>
                        {original} · 查看原页
                      </button>
                    ) : onSource && row.quote ? (
                      <>
                        <button
                          className="pc-edit"
                          onClick={() =>
                            onSource([
                              ...new Set(
                                Object.values(row.quote?.evidence || {}).map((value) => value.ref),
                              ),
                            ])
                          }
                        >
                          查看原表位置
                        </button>
                        {!!(row.review?.issues ?? row.quote.issues).length && (
                          <ul className="supplier-issues">
                            {(row.review?.issues ?? row.quote.issues).map((issue) => (
                              <li key={issue}>{issue}</li>
                            ))}
                          </ul>
                        )}
                        {row.quote.conflicts.length > 0 && (
                          <details>
                            <summary>核对冲突原文</summary>
                            <ul>
                              {row.quote.conflicts.map((source) => (
                                <li key={source.ref}>
                                  <button
                                    className="pc-edit"
                                    onClick={() => onSource([source.ref])}
                                  >
                                    {source.text}
                                  </button>
                                </li>
                              ))}
                            </ul>
                            <button
                              className="pc-edit"
                              onClick={() => onSource(row.quote?.conflicts.map((c) => c.ref) || [])}
                            >
                              在原表查看两处
                            </button>
                          </details>
                        )}
                      </>
                    ) : workbook ? (
                      <details>
                        <summary>查看来源</summary>
                        <small>{original || sheet + ' · 行 ' + row.number}</small>
                      </details>
                    ) : (
                      <small>{original || sheet + ' · 行 ' + row.number}</small>
                    )}
                  </div>
                  <div className="pc-quote">
                    <small>
                      {['币种', '单位']
                        .map((f) => row.cells.filter((c) => c.field === f).map(effective)[0])
                        .filter(Boolean)
                        .join(' / ')}
                    </small>
                    {amount && (
                      <label>
                        <span>单价</span>
                        <PriceAmount
                          value={effective(amount)}
                          label={label + ' 参考价格'}
                          writable={writable}
                          notify={setError}
                          commit={(v) => {
                            if (row.review && onReview)
                              void onReview({
                                action: 'edit',
                                key: row.review.key,
                                ref: amount.ref,
                                value: v,
                                kind: 'adjustment',
                              });
                            else void onSave(sheet, amount.ref, v, amount.value);
                          }}
                        />
                      </label>
                    )}
                    {!row.review && amount && effective(amount) !== amount.value && (
                      <small>原值 {amount.value || '空白'}</small>
                    )}
                    {row.review && onSource && (
                      <SupplierRowReview
                        row={row.review}
                        label={label}
                        selected={selected.includes(row.review.key)}
                        toggle={(key) =>
                          setSelected((current) =>
                            current.includes(key)
                              ? current.filter((item) => item !== key)
                              : [...current, key],
                          )
                        }
                        reviewer={reviewer}
                        onReview={writable ? onReview : undefined}
                        onSource={onSource}
                      />
                    )}
                  </div>
                </article>
              );
            })}
            {!data.rows.length && <p className="pc-empty">没有匹配的产品。</p>}
          </section>
          <div className="workbook-controls">
            <button
              className="btn secondary"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              上一页
            </button>
            <span>
              {page} / {Math.max(1, Math.ceil(data.total / data.pageSize))} · {data.total} 行
            </span>
            <button
              className="btn secondary"
              disabled={page * data.pageSize >= data.total}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const editableFields = new Set(['参考价格', '币种', '单位', '配置', '起订量', '适用条件']);
function SupplierRowReview({
  row,
  label,
  reviewer,
  onReview,
  onSource,
  selected,
  toggle,
}: {
  row: ReviewedRow;
  label: string;
  reviewer: string;
  selected: boolean;
  toggle: (key: string) => void;
  onReview?: (change: QuoteReviewChange) => Promise<boolean>;
  onSource: (refs: string[]) => void;
}) {
  const [field, setField] = useState<ReviewedCell>();
  const adjustments = row.cells.filter((cell) => cell.edit);
  const ready = !row.issues.length;
  return (
    <div className="supplier-row-review">
      <span>{row.eligible ? '已审核 · ' + row.reviewer : ready ? '待审核' : '待核对'}</span>
      {!!adjustments.length && (
        <details>
          <summary>原值与校对记录</summary>
          {adjustments.map((cell) => (
            <div className="supplier-cell-audit" key={cell.ref}>
              <strong>
                {cell.field} · {cell.edit?.kind === 'correction' ? '纠正识别' : '有意改价'}
              </strong>
              <span>原值 {cell.raw || '空白'}</span>
              <span>识别候选 {cell.candidate || '空白'}</span>
              <span>人工值 {cell.value || '空白'}</span>
              <button
                className="pc-edit"
                onClick={() =>
                  onSource([
                    ...new Set(
                      [cell.raw ? cell.originalRef : undefined, cell.edit?.sourceRef].filter(
                        (ref): ref is string => !!ref,
                      ),
                    ),
                  ])
                }
              >
                查看原文 {cell.edit?.sourceRef || cell.originalRef}
              </button>
            </div>
          ))}
        </details>
      )}
      {onReview && (
        <>
          <button
            className="pc-edit"
            onClick={() =>
              setField(field ? undefined : row.cells.find((cell) => cell.field === '参考价格'))
            }
          >
            纠正识别
          </button>
          {field && (
            <form
              className="supplier-cell-audit"
              key={field.ref}
              aria-label={label + ' 识别校正'}
              onSubmit={async (event) => {
                event.preventDefault();
                const input = new FormData(event.currentTarget);
                if (
                  await onReview({
                    action: 'edit',
                    key: row.key,
                    kind: 'correction',
                    ref: field.ref,
                    value: String(input.get('value') || ''),
                    sourceRef: String(input.get('source') || '')
                      .toUpperCase()
                      .trim(),
                  })
                )
                  setField(undefined);
              }}
            >
              <label>
                校正字段
                <select
                  value={field.ref}
                  onChange={(event) =>
                    setField(row.cells.find((cell) => cell.ref === event.target.value))
                  }
                >
                  {row.cells
                    .filter((cell) => editableFields.has(cell.field))
                    .map((cell) => (
                      <option key={cell.ref} value={cell.ref}>
                        {cell.field}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                校正值
                <input name="value" required defaultValue={field.value} />
              </label>
              <label>
                原表单元格
                <input
                  name="source"
                  required
                  defaultValue={field.edit?.sourceRef || (field.raw ? field.sourceRef : '')}
                />
              </label>
              <button className="kb-primary">保存识别校正</button>
            </form>
          )}
          {ready && (
            <>
              {!row.eligible && (
                <label>
                  <input type="checkbox" checked={selected} onChange={() => toggle(row.key)} />{' '}
                  选中报价
                </label>
              )}
              <button
                className="pc-edit"
                disabled={!reviewer.trim()}
                onClick={() =>
                  void onReview({
                    action: row.eligible ? 'withdraw' : 'approve',
                    keys: [row.key],
                    reviewer,
                  })
                }
              >
                {row.eligible ? '撤回报价审核' : '审核报价'}
              </button>
            </>
          )}
        </>
      )}
    </div>
  );
}

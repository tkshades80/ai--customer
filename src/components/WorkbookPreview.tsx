import { useEffect, useState } from 'react';
import type { StoredDocument } from '../services/materials';

export interface CellEdit {
  documentId: string;
  sheet: string;
  ref: string;
  value: string;
}
interface Cell {
  ref: string;
  field: string;
  value: string;
}
interface Page {
  rows: { number: number; cells: Cell[]; photos?: { id: string; origin: string }[] }[];
  total: number;
  pageSize: number;
}
export function WorkbookPreview({
  url,
  id,
  sheets,
  edits,
  onEdit,
  linked,
  onToggle,
  file,
  figures,
  quotePreview,
}: {
  url: string;
  id: string;
  sheets: { name: string; rows: number }[];
  edits: CellEdit[];
  onEdit: (edit: CellEdit, original: string) => void;
  linked: boolean;
  onToggle?: () => void;
  file: string;
  figures?: NonNullable<StoredDocument['extraction']>['figures'];
  quotePreview?: number;
}) {
  const [editing, setEditing] = useState('');
  const [sheet, setSheet] = useState(sheets[0]?.name || ''),
    [page, setPage] = useState(1),
    [q, setQ] = useState('');
  const [result, setResult] = useState<Page | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    setError('');
    const params = new URLSearchParams({ sheet, q, page: String(page) });
    if (quotePreview) params.set('revision', String(quotePreview));
    fetch(url + (quotePreview ? '/quote-preview?' : '/rows?') + params, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '工作表读取失败');
        if (!controller.signal.aborted) setResult(data);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason.message);
      });
    return () => controller.abort();
  }, [url, sheet, page, q, quotePreview]);
  return (
    <div className="workbook-preview">
      <div className="workbook-controls">
        {sheets.length > 1 && (
          <label>
            工作表
            <select
              aria-label="工作表"
              value={sheet}
              onChange={(e) => {
                setSheet(e.target.value);
                setPage(1);
              }}
            >
              {sheets.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name}（{s.rows} 行）
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          查找型号或主题
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
          />
        </label>
        {onToggle && (
          <button className="btn secondary" type="button" onClick={onToggle}>
            {linked ? '移除此文件关联' : '关联工作簿并校对'}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <div className="workbook-grid">
            {result.rows.map((row) => {
              const key = sheet + '!' + row.number;
              const getEdit = (cell: Cell) =>
                edits.find((e) => e.documentId === id && e.sheet === sheet && e.ref === cell.ref);
              const name = getEdit(row.cells[0])?.value ?? row.cells[0].value;
              const photos = name === row.cells[0].value ? (row.photos ?? []) : [];
              const shared =
                figures?.filter((figure) => {
                  if (figure.sheet !== sheet) return false;
                  const [first, last = first] = figure.range?.split(':') ?? [];
                  const from = figure.row ?? Number(first?.match(/\d+$/u)?.[0]);
                  const to = figure.endRow ?? Number(last?.match(/\d+$/u)?.[0]);
                  return from <= row.number && row.number <= to;
                }) ?? [];
              const variant = row.cells
                .slice(1)
                .find((cell) =>
                  /^(品名|产品名称|名称|product name|item)(?:$|[\s&/])/iu.test(cell.field),
                );
              const variantName = variant && (getEdit(variant)?.value ?? variant.value);
              const isPrice = (cell: Cell) =>
                /报价|单价|价格|出厂价|零售价|\bprice\b/iu.test(cell.field);
              const fields =
                editing === key
                  ? row.cells
                  : row.cells
                      .filter((cell) => cell !== variant)
                      .sort((a, b) => Number(isPrice(b)) - Number(isPrice(a)));
              return (
                <article key={key} className="kb-workbook-row">
                  <header>
                    <div className="kb-workbook-title">
                      <h3>{name}</h3>
                      {variantName && variantName !== name && <span>{variantName}</span>}
                    </div>
                    <small className="model-origin">
                      {file} · {sheet} · 第 {row.number} 行
                    </small>
                  </header>
                  <div className="kb-workbook-record">
                    {(photos.length > 0 || shared.length > 0) && (
                      <div className="kb-workbook-images">
                        {photos.map((photo) => (
                          <a key={photo.id} href={url + '/photos/' + photo.id} title={photo.origin}>
                            <img
                              src={url + '/photos/' + photo.id}
                              loading="lazy"
                              alt={name + ' 配图'}
                            />
                          </a>
                        ))}
                        {shared.map((figure) => {
                          const src = url + '/figure?index=' + figure.index;
                          return (
                            <figure className="kb-workbook-shared" key={figure.index}>
                              <a href={src}>
                                <img
                                  src={src}
                                  alt={figure.label + ' · ' + figure.source}
                                  loading="lazy"
                                />
                              </a>
                              <figcaption>
                                {figure.row === undefined ? (
                                  figure.source
                                ) : (
                                  <>
                                    {figure.label} · {figure.row}
                                    {figure.endRow !== figure.row && '–' + figure.endRow} 行
                                  </>
                                )}
                              </figcaption>
                            </figure>
                          );
                        })}
                      </div>
                    )}
                    <dl className="model-properties">
                      {fields.map((cell) => {
                        const corrected = getEdit(cell);
                        return (
                          <div
                            key={cell.ref}
                            className={isPrice(cell) ? 'kb-workbook-price' : undefined}
                          >
                            <dt>{cell.field}</dt>
                            <dd>
                              {editing === key ? (
                                <>
                                  <input
                                    aria-label={sheet + '!' + cell.ref}
                                    value={corrected?.value ?? cell.value}
                                    onChange={(e) =>
                                      onEdit(
                                        {
                                          documentId: id,
                                          sheet,
                                          ref: cell.ref,
                                          value: e.target.value,
                                        },
                                        cell.value,
                                      )
                                    }
                                  />
                                  {corrected && <small>原值 {cell.value}</small>}
                                </>
                              ) : (
                                (corrected?.value ?? cell.value)
                              )}
                            </dd>
                            <small>
                              {sheet}!{cell.ref}
                            </small>
                          </div>
                        );
                      })}
                    </dl>
                  </div>
                  {linked && (
                    <button
                      className="kb-text"
                      type="button"
                      onClick={() => setEditing(editing === key ? '' : key)}
                    >
                      {editing === key ? '完成编辑' : '校对单元格'}
                    </button>
                  )}
                </article>
              );
            })}
            {!result.rows.length && <p className="kb-empty">没有匹配的工作表记录。</p>}
          </div>
          <div className="workbook-controls">
            <button
              type="button"
              className="btn secondary"
              disabled={page === 1}
              onClick={() => setPage(page - 1)}
            >
              上一页
            </button>
            <span>
              {page} / {Math.max(1, Math.ceil(result.total / result.pageSize))} · {result.total} 行
            </span>
            <button
              type="button"
              className="btn secondary"
              disabled={page * result.pageSize >= result.total}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </button>
          </div>
        </>
      )}
    </div>
  );
}

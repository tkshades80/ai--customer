import { useState, useEffect } from 'react';
import { messageOf, type StoredDocument } from '../services/materials';
import { decodeMaterialText } from '../domain/material-upload.mjs';
function PdfOriginal({
  name,
  url,
  page,
  onPage,
}: {
  name: string;
  url: string;
  page: number;
  onPage?: (page: number) => void;
}) {
  const [preview, setPreview] = useState<{ src: string; total: number } | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    setPreview(null);
    setError('');
    void fetch(url + '/pdf-page?page=' + page, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw Error('无法加载这一页预览。');
        const image = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(image);
        setPreview({ src: objectUrl, total: Number(response.headers.get('X-Total-Pages')) });
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(messageOf(reason));
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, page, retry]);
  return (
    <>
      <div className="kb-pdf-controls">
        {onPage && (
          <button className="kb-text" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            上一页
          </button>
        )}
        <small>
          第 {page} 页{preview ? ' / 共 ' + preview.total + ' 页' : ''}
        </small>
        {onPage && (
          <button
            className="kb-text"
            disabled={!preview || page >= preview.total}
            onClick={() => onPage(page + 1)}
          >
            下一页
          </button>
        )}
      </div>
      {preview ? (
        <img className="kb-pdf-page" src={preview.src} alt={name + ' · 第 ' + page + ' 页'} />
      ) : error ? (
        <div role="alert">
          {error}{' '}
          <button className="kb-text" onClick={() => setRetry(retry + 1)}>
            重试
          </button>{' '}
          <a href={url + '?download=1'} download>
            下载原件
          </a>
        </div>
      ) : (
        <p role="status">正在读取 PDF 原页…</p>
      )}
    </>
  );
}
function TextOriginal({ url, size }: { url: string; size: number }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const limit = 64 * 1024;
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, {
      headers: { Range: 'bytes=0-' + (Math.min(size, limit) - 1) },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('原文读取失败，请下载原件核对。');
        const bytes = await response.arrayBuffer();
        if (!controller.signal.aborted) setText(decodeMaterialText(bytes, size > limit));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(messageOf(e));
      });
    return () => controller.abort();
  }, [url, size]);
  return error ? (
    <p role="alert">{error}</p>
  ) : (
    <>
      {size > limit && <small>显示原件前 64 KiB，可下载全文。</small>}
      <pre className="kb-raw-text">{text ?? '正在读取原件…'}</pre>
    </>
  );
}

export function MaterialOriginal({
  doc,
  url,
  page,
  onPage,
}: {
  doc: Pick<StoredDocument, 'name' | 'contentType' | 'size'>;
  url: string;
  page: number;
  onPage?: (page: number) => void;
}) {
  if (doc.contentType.startsWith('image/')) return <img src={url} alt={doc.name} />;
  if (doc.contentType.startsWith('video/'))
    return <video aria-label={doc.name} src={url} controls playsInline preload="metadata" />;
  if (doc.contentType === 'application/pdf')
    return <PdfOriginal name={doc.name} url={url} page={page} onPage={onPage} />;
  if (doc.contentType.startsWith('text/'))
    return <TextOriginal key={url} url={url} size={doc.size} />;
  return (
    <a href={url + '?download=1'} download>
      下载原件核对
    </a>
  );
}

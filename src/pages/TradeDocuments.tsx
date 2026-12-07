import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Archive,
  FileDown,
  FilePlus2,
  Files,
  FileSpreadsheet,
  FileUp,
  List,
  Save,
  ScanText,
  Settings2,
} from 'lucide-react';
import { SectionWorkspace } from '../components/SectionWorkspace';
import { PageHeading } from '../components/PageHeading';
import { Badge, Empty } from '../components/ui';
import { formatBeijingTime } from '../domain/date-time.mjs';
import {
  TradeDocumentEditor,
  TradeTextFields,
  sellerFields,
  sellerImages,
  termsFields,
} from '../components/TradeDocumentEditor';
import {
  canExportDocument,
  documentStatuses,
  documentTypes,
} from '../domain/trade-document-rules.mjs';
import {
  documentLink,
  tradeDocumentApi,
  tradeDocumentErrorText,
  type TradeDocument,
  type TradeDocumentDraft,
  type TradeDocumentPage,
  type TradeDocumentSettings,
  type SellerProfile,
} from '../services/tradeDocuments';
import { TradeImportPage } from './TradeImportPage';
import { TradeExcelPage } from './TradeExcelPage';
import './TradeDocuments.css';

const sections = [
  {
    items: [
      { id: 'defaults', label: '默认配置', icon: Settings2 },
      { id: 'history', label: '历史单据', icon: Archive },
      { id: 'quotes', label: '报价历史', icon: List },
      { id: 'import', label: '导入分析', icon: FileUp },
      { id: 'ocr', label: 'OCR 识别', icon: ScanText },
      { id: 'new', label: '新建单据', icon: FilePlus2 },
      { id: 'save', label: '保存配置', icon: Save },
      { id: 'excel', label: '高级 Excel', icon: FileSpreadsheet },
      { id: 'pdf', label: '导出 PDF', icon: FileDown },
    ],
  },
];

const emptySeller = (): SellerProfile => ({
  id: crypto.randomUUID(),
  name: '',
  address: '',
  contact: '',
  phone: '',
  email: '',
  website: '',
  taxNo: '',
  bankInfo: '',
  letterhead: '',
  stamp: '',
  signature: '',
});

function TradeReadError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div className="trade-error">
      <p role="alert">{error}</p>
      <button className="btn secondary" onClick={retry}>
        重新读取
      </button>
    </div>
  );
}

function TradeSettings({
  settings,
  onSaved,
}: {
  settings: TradeDocumentSettings;
  onSaved: (settings: TradeDocumentSettings) => void;
}) {
  const [value, setValue] = useState(settings);
  const [selected, setSelected] = useState(
    settings.defaultSellerId || settings.sellers[0]?.id || '',
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const seller = value.sellers.find(({ id }) => id === selected);
  function changeSeller(key: keyof SellerProfile, field: string) {
    setValue((value) => ({
      ...value,
      sellers: value.sellers.map((item) =>
        item.id === selected ? { ...item, [key]: field } : item,
      ),
    }));
    setMessage('');
  }
  function addSeller() {
    const entry = emptySeller();
    setValue({
      ...value,
      sellers: [...value.sellers, entry],
      defaultSellerId: value.defaultSellerId || entry.id,
    });
    setSelected(entry.id);
    setMessage('');
  }
  function removeSeller() {
    const sellers = value.sellers.filter(({ id }) => id !== selected);
    setValue({
      ...value,
      sellers,
      defaultSellerId:
        value.defaultSellerId === selected ? sellers[0]?.id || '' : value.defaultSellerId,
    });
    setSelected(sellers[0]?.id || '');
    setMessage('');
  }
  function loadImage(key: 'letterhead' | 'stamp' | 'signature', file?: File) {
    if (!file) return;
    setError('');
    if (file.size > 400 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setError('请选用不超过 400 KB 的 PNG、JPEG 或 WebP。');
      return;
    }
    const target = selected;
    const reader = new FileReader();
    reader.onerror = () => setError('图片读取失败，请重新选择。');
    reader.onload = () => {
      if (typeof reader.result !== 'string') return;
      const data = reader.result;
      setValue((current) => ({
        ...current,
        sellers: current.sellers.map((entry) =>
          entry.id === target ? { ...entry, [key]: data } : entry,
        ),
      }));
      setMessage('');
    };
    reader.readAsDataURL(file);
  }
  function save() {
    setBusy(true);
    setError('');
    setMessage('');
    void tradeDocumentApi
      .saveSettings(value)
      .then(
        (saved) => {
          setValue(saved);
          onSaved(saved);
          setMessage('已保存单据配置。');
        },
        (failure) => setError(tradeDocumentErrorText(failure)),
      )
      .finally(() => setBusy(false));
  }
  return (
    <form
      className="trade-editor"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {!settings.canManage && <p>卖方和默认条款由工作区管理员维护。</p>}
      {error && (
        <p className="trade-error" role="alert">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      <fieldset disabled={busy || !settings.canManage}>
        <legend>默认卖方与贸易条款</legend>
        <label>
          默认卖方
          <select
            value={value.defaultSellerId}
            onChange={(event) => {
              setValue({ ...value, defaultSellerId: event.currentTarget.value });
              setMessage('');
            }}
          >
            {!value.sellers.length && <option value="">暂无卖方</option>}
            {value.sellers.map(({ id, name }, i) => (
              <option key={id} value={id}>
                {name || '卖方 ' + (i + 1)}
              </option>
            ))}
          </select>
        </label>
        <TradeTextFields
          fields={termsFields}
          value={value.terms}
          onChange={(key, entry) => {
            setValue({ ...value, terms: { ...value.terms, [key]: entry } });
            setMessage('');
          }}
        />
      </fieldset>
      <fieldset disabled={busy || !settings.canManage}>
        <legend>卖方资料</legend>
        <div className="trade-toolbar">
          <label>
            编辑卖方
            <select value={selected} onChange={(event) => setSelected(event.currentTarget.value)}>
              {!value.sellers.length && <option value="">暂无卖方</option>}
              {value.sellers.map(({ id, name }, i) => (
                <option key={id} value={id}>
                  {name || '卖方 ' + (i + 1)}
                </option>
              ))}
            </select>
          </label>
          {settings.canManage && (
            <button
              className="btn secondary"
              type="button"
              disabled={value.sellers.length >= 20}
              onClick={addSeller}
            >
              新增卖方
            </button>
          )}
        </div>
        {seller && (
          <>
            <TradeTextFields fields={sellerFields} value={seller} onChange={changeSeller} />
            <div className="trade-fields">
              {sellerImages.map(([key, label]) => (
                <div className="trade-image-field" key={key}>
                  {seller[key] && <img src={seller[key]} alt={label} />}
                  <label>
                    {label}
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={(event) => loadImage(key, event.currentTarget.files?.[0])}
                    />
                  </label>
                  {seller[key] && (
                    <button
                      type="button"
                      className="btn subtle"
                      onClick={() => changeSeller(key, '')}
                    >
                      移除{label}
                    </button>
                  )}
                </div>
              ))}
            </div>
            {settings.canManage && (
              <button className="btn secondary" type="button" onClick={removeSeller}>
                从配置移除该卖方
              </button>
            )}
          </>
        )}
      </fieldset>
      {settings.canManage && (
        <div className="trade-actions">
          <button className="btn primary" type="submit" disabled={busy}>
            {busy ? '正在保存…' : '保存配置'}
          </button>
        </div>
      )}
    </form>
  );
}

function TradeHistory({
  tab,
  params,
  setFilter,
  onOpen,
  onNew,
}: {
  tab: string;
  params: URLSearchParams;
  setFilter: (key: string, value: string) => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const [result, setResult] = useState<TradeDocumentPage>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState(params.get('q') || '');
  const filters = new URLSearchParams(params);
  filters.delete('tab');
  filters.delete('id');
  if (tab === 'quotes') filters.set('type', 'QUOTATION');
  const filterKey = filters.toString();
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    setError('');
    void tradeDocumentApi.list(new URLSearchParams(filterKey), controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setResult(value);
      },
      (value) => {
        if (!controller.signal.aborted) setError(tradeDocumentErrorText(value));
      },
    );
    return () => controller.abort();
  }, [filterKey, retry]);
  return (
    <>
      <form
        className="trade-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setFilter('q', query.trim());
        }}
      >
        <label>
          搜索单据
          <input
            placeholder="编号、买方或卖方"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <button className="btn secondary" type="submit">
          搜索
        </button>
        {tab !== 'quotes' && (
          <label>
            类型
            <select
              value={params.get('type') || ''}
              onChange={(event) => setFilter('type', event.currentTarget.value)}
            >
              <option value="">全部类型</option>
              {Object.entries(documentTypes).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          状态
          <select
            value={params.get('status') || ''}
            onChange={(event) => setFilter('status', event.currentTarget.value)}
          >
            <option value="">全部状态</option>
            {Object.entries(documentStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {result && (
          <button className="btn primary" type="button" onClick={onNew}>
            新建单据
          </button>
        )}
      </form>
      {(params.get('from') || params.get('to')) && (
        <p className="trade-filter-summary">
          {params.get('metric') === 'exported' ? '按首次正式导出时间' : '按创建时间'} ·{' '}
          {formatBeijingTime(params.get('from'), '不限起始时间')} 至{' '}
          {formatBeijingTime(params.get('to'), '不限截止时间')}
          {params.get('to') && '（截止时间不计入）'}
        </p>
      )}
      {error ? (
        <TradeReadError error={error} retry={() => setRetry((n) => n + 1)} />
      ) : !result ? (
        <p role="status">正在读取单据…</p>
      ) : !result.items.length ? (
        <Empty title="暂无匹配的单据" detail="可调整筛选条件，或新建单据。" />
      ) : (
        <>
          <div className="trade-table-scroll trade-history">
            <table>
              <thead>
                <tr>
                  {['单据编号', '类型', '买方', '卖方', '版本', '金额', '状态'].map((label) => (
                    <th key={label}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <button type="button" className="text-link" onClick={() => onOpen(item.id)}>
                        {item.number}
                      </button>
                    </td>
                    <td>{documentTypes[item.type]}</td>
                    <td>{item.buyer || '—'}</td>
                    <td>{item.seller}</td>
                    <td>v{item.revision}</td>
                    <td>
                      {item.currency} {item.total.toFixed(2)}
                    </td>
                    <td>
                      <Badge>{documentStatuses[item.status]}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="trade-pagination">
            <span>
              共 {result.total} 份 · 第 {result.page} 页
            </span>
            <button
              className="btn secondary"
              disabled={result.page <= 1}
              onClick={() => setFilter('page', String(result.page - 1))}
            >
              上一页
            </button>
            <button
              className="btn secondary"
              disabled={result.page * result.pageSize >= result.total}
              onClick={() => setFilter('page', String(result.page + 1))}
            >
              下一页
            </button>
          </div>
        </>
      )}
    </>
  );
}

export function TradeDocuments() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const tab = sections[0].items.some(({ id }) => id === requested) ? requested! : 'history';
  const id = params.get('id') || '';
  const setup = tab === 'defaults' || tab === 'save';
  const intake = tab === 'import' || tab === 'ocr';
  const needsSettings =
    setup || tab === 'new' || (tab !== 'excel' && !!id) || (intake && params.has('analysis'));
  const [settings, setSettings] = useState<TradeDocumentSettings>();
  const [current, setCurrent] = useState<TradeDocument>();
  const [unconfiguredDraft, setUnconfiguredDraft] = useState<TradeDocumentDraft>();
  const [configurationReturn, setConfigurationReturn] = useState<URLSearchParams>();
  const [settingsError, setSettingsError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [reload, setReload] = useState(0);
  const [pdfError, setPdfError] = useState('');
  const [pdfState, setPdfState] = useState('');
  const selected = id === current?.id ? current : undefined;
  useEffect(() => {
    if (!needsSettings) return;
    const controller = new AbortController();
    setSettingsError('');
    void tradeDocumentApi.settings(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setSettings(value);
      },
      (value) => {
        if (!controller.signal.aborted) setSettingsError(tradeDocumentErrorText(value));
      },
    );
    return () => controller.abort();
  }, [needsSettings, reload]);
  useEffect(() => {
    setDetailError('');
    setPdfError('');
    setPdfState('');
    if (!id) return;
    const controller = new AbortController();
    void tradeDocumentApi.detail(id, controller.signal).then(
      (doc) => {
        if (!controller.signal.aborted) setCurrent(doc);
      },
      (error) => {
        if (!controller.signal.aborted) setDetailError(tradeDocumentErrorText(error));
      },
    );
    return () => controller.abort();
  }, [id, reload]);
  function select(next: string) {
    if (next === 'save' && tab === 'excel' && id) {
      const form = document.getElementById('trade-excel-config');
      if (form instanceof HTMLFormElement) form.requestSubmit();
      return;
    }
    const context = new URLSearchParams({ tab: next });
    if (['pdf', 'excel'].includes(next) && id) context.set('id', id);
    setParams(context);
  }
  function open(nextId: string) {
    const next = new URLSearchParams(params);
    next.set('tab', tab === 'new' ? 'history' : tab);
    next.set('id', nextId);
    setParams(next);
  }
  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.delete('id');
    if (key !== 'page') next.delete('page');
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }
  function download(doc: TradeDocument) {
    if (pdfState === '正在生成 PDF…') return;
    setPdfState('正在生成 PDF…');
    setPdfError('');
    void tradeDocumentApi.pdf(doc.id).then(
      async (blob) => {
        const url = URL.createObjectURL(blob);
        const link = window.document.createElement('a');
        link.href = url;
        link.download = doc.number + '.pdf';
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
        setPdfState('PDF 已生成。');
        await tradeDocumentApi
          .detail(doc.id)
          .then(setCurrent)
          .catch(() => {});
      },
      (error) => {
        setPdfState('');
        setPdfError(tradeDocumentErrorText(error));
      },
    );
  }
  const retry = () => setReload((n) => n + 1);
  const heading = selected
    ? selected.number
    : sections[0].items.find((item) => item.id === tab)?.label || '单据平台';
  return (
    <SectionWorkspace
      title="单据平台"
      icon={Files}
      sections={sections}
      selected={tab}
      onSelect={select}
      collapsible
      initiallyCollapsed={false}
    >
      <div className="section-page trade-page">
        <PageHeading
          eyebrow="单据平台"
          title={heading}
          description={
            selected
              ? documentTypes[selected.type]
              : tab === 'pdf'
                ? '选择单据及版本，审批通过后可下载正式 PDF。'
                : tab === 'excel'
                  ? '选择单据版本进行 Excel 预览及导出。'
                  : undefined
          }
        >
          {id && (
            <button className="btn secondary" onClick={() => setFilter('id', '')}>
              返回列表
            </button>
          )}
          {setup && unconfiguredDraft && (
            <button
              className="btn secondary"
              onClick={() => (configurationReturn ? setParams(configurationReturn) : select('new'))}
            >
              {configurationReturn?.has('analysis') ? '返回校对单据' : '返回新建单据'}
            </button>
          )}
          {selected && tab === 'pdf' && (
            <Link className="btn secondary" to={documentLink(selected.id)}>
              打开单据
            </Link>
          )}
        </PageHeading>
        {settingsError || detailError ? (
          <TradeReadError error={settingsError || detailError} retry={retry} />
        ) : (needsSettings && !settings) || (id && !selected) ? (
          <p role="status">正在读取配置和单据…</p>
        ) : setup && settings ? (
          <TradeSettings settings={settings} onSaved={setSettings} />
        ) : intake ? (
          <TradeImportPage
            key={tab}
            mode={tab === 'ocr' ? 'ocr' : 'document'}
            params={params}
            onChange={setParams}
            settings={settings}
            savedCorrection={
              configurationReturn?.get('analysis') === params.get('analysis')
                ? unconfiguredDraft
                : undefined
            }
            onDefaults={(draft) => {
              setConfigurationReturn(new URLSearchParams(params));
              setUnconfiguredDraft(draft);
              select('defaults');
            }}
            onDocument={(doc) => {
              setCurrent(doc);
              setConfigurationReturn(undefined);
              setUnconfiguredDraft(undefined);
              setParams({ tab: 'history', id: doc.id });
            }}
          />
        ) : tab === 'excel' && selected ? (
          <TradeExcelPage key={selected.id} document={selected} />
        ) : settings && (selected || tab === 'new') ? (
          <>
            {selected && tab !== 'pdf' && (
              <div className="trade-toolbar">
                <button className="btn secondary" type="button" onClick={() => select('excel')}>
                  查看 Excel 预览
                </button>
              </div>
            )}
            {pdfError && (
              <p className="trade-error" role="alert">
                {pdfError}
              </p>
            )}
            {tab === 'pdf' && selected && !canExportDocument(selected.status) && (
              <p role="status">当前版本须审批通过后才能导出正式 PDF。</p>
            )}
            {tab === 'pdf' && pdfState && <p role="status">{pdfState}</p>}
            <TradeDocumentEditor
              key={
                (selected?.id || 'new') + ':' + (selected?.version || settings.revision) + ':' + tab
              }
              document={selected}
              settings={settings}
              pdfOnly={tab === 'pdf'}
              livePreview={tab === 'new' && !selected}
              seed={
                unconfiguredDraft && { ...unconfiguredDraft, sellerId: settings.defaultSellerId }
              }
              onDefaults={(draft) => {
                setUnconfiguredDraft(draft);
                setConfigurationReturn(undefined);
                select('defaults');
              }}
              onDocument={(doc) => {
                setCurrent(doc);
                setUnconfiguredDraft(undefined);
                if (id !== doc.id) open(doc.id);
              }}
              onPdf={() => selected && (tab === 'pdf' ? download(selected) : select('pdf'))}
            />
          </>
        ) : (
          <TradeHistory
            key={tab}
            tab={tab}
            params={params}
            setFilter={setFilter}
            onOpen={open}
            onNew={() => select('new')}
          />
        )}
      </div>
    </SectionWorkspace>
  );
}

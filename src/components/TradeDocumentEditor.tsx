import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FileDown, Plus, Trash2 } from 'lucide-react';
import { Badge } from './ui';
import { TradePagedDocumentPreview } from './TradePagedDocumentPreview';
import { leadLibrary, type LeadSummary } from '../services/leadLibrary';
import {
  canEditDocument,
  canExportDocument,
  documentAmount,
  documentConversions,
  documentStatuses,
  documentTitles,
  documentTotal,
  documentTypes,
  type DocumentType,
} from '../domain/trade-document-rules.mjs';
import {
  documentLink,
  tradeDocumentApi,
  tradeDocumentErrorText,
  type SellerProfile,
  type TradeDocument,
  type TradeDocumentDraft,
  type TradeDocumentItem,
  type TradeDocumentSettings,
} from '../services/tradeDocuments';

const buyerFields = [
  ['buyer', '买方名称'],
  ['buyerAddress', '买方地址'],
  ['buyerContact', '买方联系人'],
  ['buyerEmail', '买方邮箱'],
  ['buyerPhone', '买方电话'],
  ['buyerTaxNo', '买方税号'],
] as const;
const deliveryFields = [
  ['orderNo', '订单号'],
  ['purchaseRef', '采购参考'],
  ['consigneeAddress', '收货地址'],
  ['deliveryTime', '交货时间'],
] as const;
export const termsFields = [
  ['currency', '币种'],
  ['incoterm', '贸易条款'],
  ['paymentTerm', '付款条款'],
  ['shippingMethod', '运输方式'],
  ['portLoading', '装运港'],
  ['portDischarge', '目的港'],
  ['notes', '备注'],
] as const;
const productFields = [
  ['sku', '货号'],
  ['material', '材质'],
  ['finish', '表面处理'],
  ['hsCode', '海关编码'],
  ['originCountry', '原产国'],
  ['dimensions', '包装尺寸'],
] as const;
const quantityFields = [
  ['netWeight', '净重 (kg)'],
  ['grossWeight', '毛重 (kg)'],
  ['packageCount', '箱数'],
] as const;
export const sellerFields = [
  ['name', '卖方名称'],
  ['address', '卖方地址'],
  ['contact', '联系人'],
  ['phone', '电话'],
  ['email', '邮箱'],
  ['website', '网址'],
  ['taxNo', '税号'],
  ['bankInfo', '银行资料'],
] as const;
export const sellerImages = [
  ['letterhead', '抬头'],
  ['stamp', '印章'],
  ['signature', '签名'],
] as const;
const money = (value: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const blankItem = (): TradeDocumentItem => ({
  catalogId: '',
  product: '',
  model: '',
  sku: '',
  material: '',
  finish: '',
  hsCode: '',
  originCountry: '',
  unit: 'PCS',
  dimensions: '',
  quantity: 1,
  unitPrice: 0,
  netWeight: 0,
  grossWeight: 0,
  packageCount: 0,
});

export function newTradeDocument(settings: TradeDocumentSettings): TradeDocumentDraft {
  return {
    ...settings.terms,
    type: 'PI',
    title: '',
    number: '',
    issueDate: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()),
    buyer: '',
    buyerAddress: '',
    buyerContact: '',
    buyerPhone: '',
    buyerEmail: '',
    buyerTaxNo: '',
    orderNo: '',
    purchaseRef: '',
    consigneeAddress: '',
    deliveryTime: '',
    validityDate: '',
    sellerId: settings.defaultSellerId,
    items: [blankItem()],
  };
}

export function TradeTextFields<Key extends string>({
  fields,
  value,
  onChange,
}: {
  fields: readonly (readonly [Key, string])[];
  value: Record<Key, string>;
  onChange: (key: Key, value: string) => void;
}) {
  return (
    <div className="trade-fields">
      {fields.map(([key, label]) => (
        <label key={key}>
          {label}
          {['bankInfo', 'notes'].includes(key) ? (
            <textarea
              rows={3}
              value={value[key]}
              onChange={(event) => onChange(key, event.currentTarget.value)}
            />
          ) : (
            <input
              value={value[key]}
              onChange={(event) =>
                onChange(
                  key,
                  key === 'currency'
                    ? event.currentTarget.value.toUpperCase()
                    : event.currentTarget.value,
                )
              }
              maxLength={key === 'currency' ? 3 : undefined}
            />
          )}
        </label>
      ))}
    </div>
  );
}

export function TradeSellerSummary({ seller }: { seller: SellerProfile }) {
  return (
    <div className="trade-seller-summary">
      <dl>
        {sellerFields
          .filter(([key]) => seller[key])
          .map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{seller[key]}</dd>
            </div>
          ))}
      </dl>
      <div className="trade-assets">
        {sellerImages
          .filter(([key]) => seller[key])
          .map(([key, label]) => (
            <figure key={key}>
              <img src={seller[key]} alt={label} />
              <figcaption>{label}</figcaption>
            </figure>
          ))}
      </div>
    </div>
  );
}

export function TradeDocumentPreview({
  draft,
  seller,
  label = '单据预览',
}: {
  draft: TradeDocumentDraft;
  seller?: SellerProfile;
  label?: string;
}) {
  return (
    <section className="trade-paper" aria-label={label}>
      <header>
        <h3>{draft.title || documentTitles[draft.type]}</h3>
        <p>
          {draft.number || '保存后生成编号'} · {draft.issueDate}
        </p>
      </header>
      <div className="trade-paper-parties">
        <section>
          <h4>卖方</h4>
          {seller ? <TradeSellerSummary seller={seller} /> : <p>尚未选择卖方</p>}
        </section>
        <section>
          <h4>买方</h4>
          <strong>{draft.buyer || '尚未填写'}</strong>
          {[...buyerFields.slice(1), ...deliveryFields].map(
            ([key, label]) =>
              draft[key] && (
                <p key={key}>
                  {label} · {draft[key]}
                </p>
              ),
          )}
        </section>
      </div>
      <div className="trade-table-scroll">
        <table>
          <thead>
            <tr>
              {['品名', '型号', '数量', '单价', '金额'].map((label) => (
                <th key={label}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {draft.items.map((item, index) => (
              <tr key={index}>
                <td>
                  {item.product || '—'}
                  {[...productFields, ...quantityFields].map(([key, label]) =>
                    item[key] ? (
                      <small key={key}>
                        {label} · {item[key]}
                      </small>
                    ) : null,
                  )}
                </td>
                <td>{item.model || '—'}</td>
                <td>
                  {item.quantity} {item.unit}
                </td>
                <td>{money(item.unitPrice)}</td>
                <td>{money(documentAmount(item.quantity, item.unitPrice))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="trade-total">
        合计{' '}
        <strong>
          {draft.currency} {money(documentTotal(draft.items))}
        </strong>
      </p>
      <dl className="trade-terms">
        {[...termsFields.slice(1), ['validityDate', '报价有效期'] as const].map(
          ([key, label]) =>
            draft[key] && (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{draft[key]}</dd>
              </div>
            ),
        )}
      </dl>
    </section>
  );
}

function LinkCustomer({
  document,
  onLink,
}: {
  document: TradeDocument;
  onLink: (customerId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<LeadSummary[]>([]);
  const [customer, setCustomer] = useState<LeadSummary>();
  const [state, setState] = useState('');
  useEffect(() => {
    setOptions([]);
    setState('');
    if (!query.trim() || query.trim() === customer?.name) return;
    let current = true;
    const timer = window.setTimeout(() => {
      setState('正在搜索客户…');
      const params = new URLSearchParams({ page: '1', pageSize: '10', q: query.trim() });
      void leadLibrary.list(params.toString()).then(
        (result) => {
          if (!current) return;
          setOptions(result.leads);
          setState(result.leads.length ? '' : '没有匹配的客户');
        },
        (error) => {
          if (current) setState(tradeDocumentErrorText(error));
        },
      );
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [query, customer]);
  return (
    <details className="trade-link-customer">
      <summary>关联客户档案</summary>
      {document.customerId && (
        <p>
          <Link
            to={'/leads?' + new URLSearchParams({ dataset: 'real', lead: document.customerId })}
          >
            打开已关联客户档案
          </Link>
        </p>
      )}
      <label>
        搜索公司或域名
        <input
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setCustomer(undefined);
          }}
        />
      </label>
      {state && <p role="status">{state}</p>}
      {options.length > 0 && (
        <ul>
          {options.map((item) => (
            <li key={item.id}>
              <button
                className="btn subtle"
                type="button"
                onClick={() => {
                  setCustomer(item);
                  setQuery(item.name);
                }}
              >
                {item.name}
                {item.domain ? ' · ' + item.domain : ''}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="btn primary"
        disabled={!customer || customer.id === document.customerId}
        onClick={() => customer && onLink(customer.id)}
      >
        确认关联
      </button>
    </details>
  );
}

export function TradeDocumentEditor({
  settings,
  document,
  seed,
  onDocument,
  onDefaults,
  onPdf,
  pdfOnly = false,
  livePreview = false,
  onSaveDraft,
  saveLabel,
}: {
  settings: TradeDocumentSettings;
  document?: TradeDocument;
  seed?: Partial<TradeDocumentDraft>;
  onDocument: (document: TradeDocument) => void;
  onDefaults: (draft: TradeDocumentDraft) => void;
  onPdf: () => void;
  pdfOnly?: boolean;
  livePreview?: boolean;
  onSaveDraft?: (draft: TradeDocumentDraft) => Promise<TradeDocument>;
  saveLabel?: string;
}) {
  const [draft, setDraft] = useState<TradeDocumentDraft>(() => {
    const defaults = newTradeDocument(settings);
    if (!document) return { ...defaults, ...seed };
    return {
      ...Object.fromEntries(
        Object.keys(defaults)
          .filter((key) => key !== 'sellerId')
          .map((key) => [key, document[key as keyof TradeDocument]]),
      ),
      sellerId: document.seller.id,
    } as TradeDocumentDraft;
  });
  const [requestId] = useState(() => crypto.randomUUID());
  const [preview, setPreview] = useState(
    pdfOnly || (!!document && !canEditDocument(document.status)),
  );
  const [note, setNote] = useState('');
  const [targetType, setTargetType] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [products, setProducts] = useState<{ id: string; name: string; englishName?: string }[]>(
    [],
  );
  const [productError, setProductError] = useState(false);
  const editable = !pdfOnly && (!document || canEditDocument(document.status));
  const seller =
    draft.sellerId === document?.seller.id
      ? document.seller
      : settings.sellers.find(({ id }) => id === draft.sellerId);
  useEffect(() => {
    if (!editable) return;
    const controller = new AbortController();
    void fetch('/api/v1/products/knowledge', { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((data) => {
        if (!controller.signal.aborted)
          setProducts(data.products.filter((p: { status: string }) => p.status === 'approved'));
      })
      .catch(() => {
        if (!controller.signal.aborted) setProductError(true);
      });
    return () => controller.abort();
  }, [editable]);
  function change<Key extends keyof TradeDocumentDraft>(key: Key, value: TradeDocumentDraft[Key]) {
    if (livePreview) setPreview(false);
    setDirty(true);
    setDraft((draft) => ({ ...draft, [key]: value }));
  }
  function editItem(index: number, values: Partial<TradeDocumentItem>) {
    change(
      'items',
      draft.items.map((item, i) => (i === index ? { ...item, ...values } : item)),
    );
  }
  function action(work: () => Promise<TradeDocument>) {
    if (busy) return;
    setBusy(true);
    setError('');
    void work()
      .then(onDocument, (value) => setError(tradeDocumentErrorText(value)))
      .finally(() => setBusy(false));
  }
  const save = () =>
    action(() =>
      onSaveDraft
        ? onSaveDraft(draft)
        : tradeDocumentApi.save(draft, document?.id, document?.version, requestId),
    );
  function review(actionName: 'submit-approval' | 'approve' | 'reject') {
    if (document)
      action(() =>
        tradeDocumentApi.action(document.id, actionName, { version: document.version, note }),
      );
  }
  const targets = documentConversions[draft.type];
  const paged = draft.type === 'PI' || draft.type === 'QUOTATION';
  const paper = paged ? (
    <TradePagedDocumentPreview
      documentId={document?.id}
      draft={!document || dirty ? draft : undefined}
    >
      <TradeDocumentPreview draft={draft} seller={seller} label="单据文字" />
    </TradePagedDocumentPreview>
  ) : (
    <TradeDocumentPreview draft={draft} seller={seller} />
  );
  return (
    <div className={livePreview ? 'trade-editor trade-editor-live' : 'trade-editor'}>
      {error && (
        <p className="trade-error" role="alert">
          {error}
        </p>
      )}
      {document && (
        <div className="trade-context">
          <Badge>{documentStatuses[document.status]}</Badge>
          <span>版本 {document.revision}</span>
          {document.sourceId && <Link to={documentLink(document.sourceId)}>查看来源单据</Link>}
          {document.importId && (
            <Link
              to={
                '/documents?' +
                new URLSearchParams({
                  tab: document.importMode === 'ocr' ? 'ocr' : 'import',
                  analysis: document.importId,
                })
              }
            >
              查看导入原件
            </Link>
          )}
          {document.approvedBy && <span>审批人 · {document.approvedBy}</span>}
        </div>
      )}
      {document?.approvalNote && (
        <p className="trade-review-note">审批意见 · {document.approvalNote}</p>
      )}
      {editable && !seller && (
        <p role="status">
          请选择卖方。
          <button type="button" className="text-link" onClick={() => onDefaults(draft)}>
            打开默认配置
          </button>
        </p>
      )}
      {editable && (
        <>
          {!livePreview && (
            <div className="trade-toolbar">
              <button
                className={'btn ' + (!preview ? 'primary' : 'secondary')}
                onClick={() => setPreview(false)}
              >
                编辑
              </button>
              <button
                className={'btn ' + (preview ? 'primary' : 'secondary')}
                onClick={() => setPreview(true)}
              >
                预览
              </button>
            </div>
          )}
          {(livePreview || !preview) && (
            <form
              id="trade-document-form"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              <fieldset disabled={busy}>
                <legend>单据信息</legend>
                <div className="trade-fields">
                  <label>
                    单据类型
                    <select
                      value={draft.type}
                      disabled={!!document}
                      onChange={(event) => {
                        const type = event.currentTarget.value as DocumentType;
                        if (livePreview) setPreview(false);
                        setDirty(true);
                        setDraft({
                          ...draft,
                          type,
                          title:
                            !draft.title || draft.title === documentTitles[draft.type]
                              ? ''
                              : draft.title,
                        });
                      }}
                    >
                      {Object.entries(documentTypes).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    标题
                    <input
                      value={draft.title}
                      placeholder={documentTitles[draft.type]}
                      onChange={(event) => change('title', event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    编号
                    <input
                      value={draft.number}
                      placeholder="保存后自动生成"
                      readOnly={!!document}
                      onChange={(event) => change('number', event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    签发日期
                    <input
                      type="date"
                      required
                      value={draft.issueDate}
                      onChange={(event) => change('issueDate', event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    有效期
                    <input
                      type="date"
                      value={draft.validityDate}
                      onChange={(event) => change('validityDate', event.currentTarget.value)}
                    />
                  </label>
                  <label>
                    卖方
                    <select
                      value={draft.sellerId}
                      onChange={(event) => change('sellerId', event.currentTarget.value)}
                    >
                      <option value="">选择卖方</option>
                      {document?.seller &&
                        !settings.sellers.some(({ id }) => id === document.seller.id) && (
                          <option value={document.seller.id}>
                            {document.seller.name}（历史资料）
                          </option>
                        )}
                      {settings.sellers.map(({ id, name }) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {seller && (
                  <details className="trade-seller-details">
                    <summary>抬头、银行资料、印章和签名</summary>
                    <TradeSellerSummary seller={seller} />
                  </details>
                )}
              </fieldset>
              <fieldset disabled={busy}>
                <legend>买方资料</legend>
                <TradeTextFields fields={buyerFields} value={draft} onChange={change} />
              </fieldset>
              <fieldset disabled={busy}>
                <legend>商品明细</legend>
                {productError && <p role="status">产品资料暂时无法读取，可以手填商品。</p>}
                {draft.items.map((item, index) => (
                  <section
                    key={index}
                    className="trade-item"
                    aria-label={'第 ' + (index + 1) + ' 条明细'}
                  >
                    <div className="trade-fields">
                      {products.length > 0 && (
                        <label>
                          产品资料
                          <select
                            value={item.catalogId}
                            onChange={(event) => {
                              const match = products.find(
                                ({ id }) => id === event.currentTarget.value,
                              );
                              if (match)
                                editItem(index, {
                                  catalogId: match.id,
                                  product: match.englishName || match.name,
                                });
                              else editItem(index, { catalogId: '' });
                            }}
                          >
                            <option value="">手填商品</option>
                            {item.catalogId &&
                              !products.some(({ id }) => id === item.catalogId) && (
                                <option value={item.catalogId}>{item.product}（历史产品）</option>
                              )}
                            {products.map(({ id, name }) => (
                              <option key={id} value={id}>
                                {name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label>
                        品名
                        <input
                          value={item.product}
                          onChange={(event) =>
                            editItem(index, { product: event.currentTarget.value })
                          }
                        />
                      </label>
                      <label>
                        型号
                        <input
                          value={item.model}
                          onChange={(event) =>
                            editItem(index, { model: event.currentTarget.value })
                          }
                        />
                      </label>
                      <label>
                        数量
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={item.quantity}
                          onChange={(event) =>
                            editItem(index, { quantity: Number(event.currentTarget.value) })
                          }
                        />
                      </label>
                      <label>
                        单位
                        <input
                          value={item.unit}
                          onChange={(event) => editItem(index, { unit: event.currentTarget.value })}
                        />
                      </label>
                      <label>
                        单价
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={item.unitPrice}
                          onChange={(event) =>
                            editItem(index, { unitPrice: Number(event.currentTarget.value) })
                          }
                        />
                      </label>
                    </div>
                    <details>
                      <summary>规格、报关与包装资料</summary>
                      <TradeTextFields
                        fields={productFields}
                        value={item}
                        onChange={(key, value) => editItem(index, { [key]: value })}
                      />
                      <div className="trade-fields">
                        {quantityFields.map(([key, label]) => (
                          <label key={key}>
                            {label}
                            <input
                              type="number"
                              min="0"
                              step={key === 'packageCount' ? 1 : 'any'}
                              value={item[key]}
                              onChange={(event) =>
                                editItem(index, { [key]: Number(event.currentTarget.value) })
                              }
                            />
                          </label>
                        ))}
                      </div>
                    </details>
                    {draft.items.length > 1 && (
                      <button
                        type="button"
                        className="btn subtle"
                        onClick={() =>
                          change(
                            'items',
                            draft.items.filter((_, i) => i !== index),
                          )
                        }
                      >
                        <Trash2 size={14} /> 删除此明细
                      </button>
                    )}
                  </section>
                ))}
                <button
                  type="button"
                  className="btn secondary"
                  disabled={draft.items.length >= 80}
                  onClick={() => change('items', [...draft.items, blankItem()])}
                >
                  <Plus size={15} /> 添加明细
                </button>
                <p className="trade-total">
                  合计{' '}
                  <strong>
                    {draft.currency} {money(documentTotal(draft.items))}
                  </strong>
                </p>
              </fieldset>
              <fieldset disabled={busy}>
                <legend>贸易与运输条款</legend>
                <TradeTextFields fields={termsFields} value={draft} onChange={change} />
                <TradeTextFields fields={deliveryFields} value={draft} onChange={change} />
              </fieldset>
            </form>
          )}
        </>
      )}
      {livePreview ? (
        <aside className="trade-live-preview" aria-label="实时预览">
          <div className="trade-live-preview-header">
            <h2>{preview ? '分页预览' : '实时预览'}</h2>
            {paged && (
              <button type="button" className="btn secondary" onClick={() => setPreview(!preview)}>
                {preview ? '返回实时预览' : '分页预览'}
              </button>
            )}
          </div>
          {preview ? paper : <TradeDocumentPreview draft={draft} seller={seller} />}
        </aside>
      ) : (
        (preview || !editable) && paper
      )}
      {pdfOnly && document && (
        <button
          type="button"
          className="btn primary"
          disabled={!canExportDocument(document.status)}
          onClick={onPdf}
        >
          <FileDown size={16} /> 下载正式 PDF
        </button>
      )}
      {!pdfOnly && (
        <div className="trade-actions">
          {editable && (
            <button
              className="btn primary"
              disabled={busy || !seller}
              {...(preview && !livePreview
                ? { onClick: save }
                : { type: 'submit', form: 'trade-document-form' })}
            >
              {busy ? '正在处理…' : saveLabel || '保存单据'}
            </button>
          )}
          {document && (
            <>
              {canEditDocument(document.status) && (
                <>
                  <button
                    className="btn secondary"
                    disabled={busy || dirty}
                    onClick={() => review('submit-approval')}
                  >
                    提交审批
                  </button>
                  {dirty && <small>保存修改后可提交审批。</small>}
                </>
              )}
              {document.status === 'pending_approval' && settings.canManage && (
                <>
                  <label>
                    审批意见
                    <input
                      value={note}
                      onChange={(event) => setNote(event.currentTarget.value)}
                      placeholder="驳回时必填"
                    />
                  </label>
                  <button className="btn primary" disabled={busy} onClick={() => review('approve')}>
                    审批通过
                  </button>
                  <button
                    className="btn secondary"
                    disabled={busy || !note.trim()}
                    onClick={() => review('reject')}
                  >
                    驳回
                  </button>
                </>
              )}
              {document.status === 'pending_approval' && !settings.canManage && (
                <p>等待主管审批。</p>
              )}
              <button
                className="btn secondary"
                disabled={busy || dirty}
                onClick={() => action(() => tradeDocumentApi.action(document.id, 'revision'))}
              >
                另存修订
              </button>
              {!!targets.length && (
                <label>
                  转换为
                  <select
                    value={targetType}
                    onChange={(event) => setTargetType(event.currentTarget.value)}
                  >
                    <option value="">选择单据类型</option>
                    {targets.map((value) => (
                      <option key={value} value={value}>
                        {documentTypes[value]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {!!targets.length && (
                <button
                  className="btn secondary"
                  disabled={busy || dirty || !targetType}
                  onClick={() =>
                    action(() => tradeDocumentApi.action(document.id, 'convert', { targetType }))
                  }
                >
                  转换单据
                </button>
              )}
              {canExportDocument(document.status) && (
                <button className="btn secondary" onClick={onPdf}>
                  <FileDown size={16} /> 导出 PDF
                </button>
              )}
            </>
          )}
        </div>
      )}
      {document && !pdfOnly && (
        <LinkCustomer
          document={document}
          onLink={(customerId) =>
            action(() => tradeDocumentApi.action(document.id, 'link-customer', { customerId }))
          }
        />
      )}
    </div>
  );
}

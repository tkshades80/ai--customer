import { countryFilters, countryFor } from '../domain/country-catalog';
import { SearchableLocation } from '../components/SearchableLocation';
import { lazy, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowUpFromLine,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { PageHeading } from '../components/PageHeading';
import { useWorkspace } from '../app/WorkspaceProvider';
import { Badge, Empty, Modal } from '../components/ui';
import { CompanyLogo } from '../components/CompanyLogo';
import { ContactDirectoryPanel } from '../components/ContactDirectoryPanel';
import { ContactActionMenu } from '../components/ContactActionMenu';
import { ContactLookupModal } from '../components/ContactLookupModal';
import { ContactTransfer } from '../components/ContactTransfer';
import { CustomerExport } from '../components/CustomerExport';
import { CustomerProfile } from '../components/CustomerProfile';
import { CustomerRawFields } from '../components/CustomerRawFields';
import { SupplementPanel } from '../components/SupplementPanel';
import type { SupplementContext } from '../services/leadSupplements';
import { CustomerBusinessSummary } from '../components/CustomerBusinessSummary';
import { leadLibrary as defaultLibrary, startLeadLibraryPolling } from '../services/leadLibrary';
import type { Prospect } from '../services/leadLibrary';
import {
  customerCountryLabel,
  developmentStatuses,
  leadProductCategoryLabels,
  leadTypeNames,
} from '../domain/lead-library-filters';
import './LeadLibrary.css';
import '../components/acquisition-sources.css';

const localDemo = import.meta.env?.DEV && import.meta.env?.MODE === 'local-sources';
const SourceEvidence = localDemo
  ? lazy(() => import('../demo/SourcePanels').then((m) => ({ default: m.SourceEvidence })))
  : null;
const assignedCountryOptions = [{ label: '全部所属国家', value: '' }, ...countryFilters.slice(1)];

function countryFlag(market: string) {
  const code = countryFor(market)?.code;
  return code
    ? String.fromCodePoint(...Array.from(code, (letter) => 0x1f1e6 + letter.charCodeAt(0) - 65))
    : '◎';
}
const statusTones: Record<string, string> = {
  待开发: 'neutral',
  已联系: 'blue',
  已回复: 'teal',
  跟进中: 'amber',
  已成交: 'green',
  停止开发: 'red',
};
export function LeadLibrary({
  library: leadLibrary = defaultLibrary,
  initialKey,
  initialDetailId,
}: { library?: typeof defaultLibrary; initialKey?: string; initialDetailId?: string } = {}) {
  const { notify } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [detailError, setDetailError] = useState('');
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [, setCacheVersion] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<Prospect | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [transfer, setTransfer] = useState<'csv' | 'ai' | 'history' | 'import' | 'hunter'>();
  const [contactSelection, setContactSelection] = useState<string[]>([]);
  const [query, setQuery] = useState(params.get('q') || '');
  const [market, setMarket] = useState('');
  const [grade, setGrade] = useState('');
  const [product, setProduct] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [tab, setTab] = useState('客户画像');
  const [focusOpportunity, setFocusOpportunity] = useState(false);
  const [supplement, setSupplement] = useState<SupplementContext | undefined>(undefined);
  const detailBody = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const [region, setRegion] = useState('');
  const listKey = new URLSearchParams({
    page: String(page),
    q: query,
    market,
    ...(region ? { region } : {}),
    grade,
    product,
    status,
  }).toString();
  const currentKey = useRef(listKey);
  const seededKey = useRef(initialKey);
  const seededDetail = useRef(initialDetailId);
  const remote = leadLibrary.cachedList(listKey);
  const visibleVersions = remote?.leads.map((item) => item.id + ':' + item.version).join(',');
  useEffect(() => {
    if (
      !visibleVersions ||
      !leadLibrary.cachedList(listKey)?.leads.some((item) => !leadLibrary.cachedDetail(item.id))
    )
      return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) void leadLibrary.list(listKey, false, true).catch(() => {});
    }, 200);
    return () => window.clearTimeout(timer);
  }, [leadLibrary, listKey, visibleVersions]);
  async function load(refresh = false) {
    setLoading(true);
    setError('');
    try {
      await (refresh ? leadLibrary.refresh(listKey) : leadLibrary.list(listKey));
    } catch (e) {
      if (mounted.current && listKey === currentKey.current) setError((e as Error).message);
    } finally {
      if (mounted.current && listKey === currentKey.current) setLoading(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    currentKey.current = listKey;
    const unsubscribe = leadLibrary.subscribe(() => {
      setCacheVersion((value) => value + 1);
    });
    const stopPolling = startLeadLibraryPolling({
      initialLoaded: seededKey.current === listKey,
      read: () => load(),
      isRefreshing: () => Boolean(leadLibrary.cachedList(listKey)?.sync.refreshing),
    });
    seededKey.current = undefined;
    return () => {
      mounted.current = false;
      unsubscribe();
      stopPolling();
    };
  }, [listKey]);
  const contactLookupJobId = params.get('contactLookupJob') || '';
  const selectedId = params.get('lead');
  const selectedVersion =
    remote?.leads.find((lead) => lead.id === selectedId)?.version || remote?.sync.revision;
  const viewed = leadLibrary.cachedDetail(selectedId);
  useEffect(() => {
    setDetailError('');
    if (!selectedId) return;
    if (seededDetail.current === selectedId && leadLibrary.cachedDetail(selectedId)) {
      seededDetail.current = undefined;
      return;
    }
    let active = true;
    void leadLibrary.detail(selectedId, true, true).catch((e: Error) => {
      if (active) setDetailError(e.message);
    });
    return () => {
      active = false;
    };
  }, [selectedId, remote?.scope, selectedVersion, detailAttempt]);
  const updateDetail = (id: string, saved: Partial<Prospect>) => {
    leadLibrary.updateDetail(id, saved);
    void load();
  };
  useEffect(() => {
    setQuery(params.get('q') || '');
  }, [params.get('q')]);
  useEffect(() => {
    setSupplement(undefined);
  }, [params.get('lead')]);
  const filteredTotal = remote?.filteredTotal || 0;
  const pages = Math.max(1, Math.ceil(filteredTotal / 8));
  const current = remote?.page || 1;
  const rows = remote?.leads || [];
  useEffect(() => {
    const body = detailBody.current;
    if (body) body.scrollTop = 0;
    const dialog = body?.closest('dialog');
    if (dialog) dialog.scrollTop = 0;
  }, [supplement, tab, viewed?.id]);
  useEffect(() => {
    if (!focusOpportunity || tab !== '客户画像' || supplement) return;
    const frame = requestAnimationFrame(() => {
      const section = detailBody.current?.querySelector<HTMLElement>('#profile-opportunities');
      if (!section) return;
      section.focus({ preventScroll: true });
      const dialog = section.closest('dialog');
      if (dialog)
        dialog.scrollTop +=
          section.getBoundingClientRect().top - dialog.getBoundingClientRect().top - 20;
      setFocusOpportunity(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusOpportunity, tab, supplement, viewed]);
  const open = (id: string, detailTab = '客户画像') => {
    setSupplement(undefined);
    setParams({ dataset: 'real', lead: id });
    setFocusOpportunity(detailTab === '供货机会');
    setTab(detailTab === '供货机会' ? '客户画像' : detailTab);
  };
  const warmDossier = (id: string) => void leadLibrary.detail(id, true).catch(() => {});
  const close = () => setParams({ dataset: 'real' });
  const remove = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await leadLibrary.remove(deleteTarget.id);
      setDeleteTarget(null);
      close();
      setContactSelection((current) => current.filter((id) => id !== deleteTarget.id));
      notify('已从客户库删除 ' + deleteTarget.name);
      await load();
    } catch (error) {
      setDeleteError((error as Error).message);
    } finally {
      setDeleting(false);
    }
  };
  return (
    <>
      <PageHeading eyebrow="CUSTOMER LIBRARY" title="客户库">
        <div className="library-transfer-actions">
          <button className="btn secondary" type="button" onClick={() => setTransfer('hunter')}>
            批量查找联系人
          </button>
          <ContactActionMenu
            label="导出客户"
            actions={[
              { label: '导出客户 CSV', run: () => setTransfer('csv') },
              { label: '导出给 AI', run: () => setTransfer('ai') },
              { label: '导出记录', run: () => setTransfer('history') },
            ]}
          />
          <button
            className="btn secondary library-contact-import"
            type="button"
            onClick={() => setTransfer('import')}
          >
            <ArrowUpFromLine size={16} />
            回填联系人
          </button>
        </div>
        <button
          className="btn primary"
          disabled={loading || remote?.sync.refreshing}
          onClick={() => void load(true)}
        >
          <RefreshCw size={16} className={loading || remote?.sync.refreshing ? 'spin' : ''} />
          {localDemo ? '刷新客户库' : remote?.sync.refreshing ? '正在推送' : '推送到飞书'}
        </button>
      </PageHeading>
      <div className="library-sync-status" role="status" aria-live="polite">
        {remote?.source === 'sqlite' && <span>数据来自项目数据库</span>}
        {remote?.sync.refreshing && <span>正在后台推送，当前客户可继续查看</span>}
        {!!remote?.sync.pendingWrites && (
          <span className={remote.sync.writeError ? 'library-sync-warning' : undefined}>
            本地已保存，{remote.sync.pendingWrites} 位客户待同步飞书
            {remote.sync.writeError ? `：${remote.sync.writeError}` : ''}
          </span>
        )}
        {error && remote && (
          <span className="library-sync-warning">同步未完成，保留已有客户：{error}</span>
        )}
      </div>
      <div className="library-stats">
        {[
          { name: '全部客户', value: remote?.total || 0 },
          ...['A', 'B', 'C'].map((grade) => ({
            name: `${grade} 级`,
            value: remote?.facets?.grades[grade] || 0,
          })),
        ].map((x) => (
          <div key={x.name}>
            <span>{x.name}</span>
            <strong>{x.value.toString().padStart(2, '0')}</strong>
          </div>
        ))}
      </div>
      <section className="panel library-table-panel">
        <div className="library-toolbar">
          <div className="search-field">
            <Search size={17} />
            <input
              aria-label="搜索公司或域名"
              placeholder="搜索公司、姓名、邮箱或来源域名…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
                if (params.has('q')) {
                  const p = new URLSearchParams(params);
                  p.delete('q');
                  setParams(p);
                }
              }}
            />
          </div>
          {contactSelection.length > 0 && (
            <button className="btn secondary" type="button" onClick={() => setContactSelection([])}>
              清除已选 {contactSelection.length} 家
            </button>
          )}
        </div>
        <div className="library-filters">
          <SearchableLocation
            id="library-country"
            label="客户所属国家筛选"
            selectedPrefix="所属"
            options={assignedCountryOptions}
            value={market}
            onChange={(value) => {
              setMarket(value);
              setRegion('');
              setPage(1);
            }}
          />
          <SearchableLocation
            id="library-region"
            label="州／地区筛选"
            options={[
              { label: '全部州／地区', value: '' },
              { label: '待核实', value: '待核实' },
              ...(remote?.facets?.regions || []).map((value) => ({
                label: value,
                value,
                keywords: remote?.facets?.regionKeywords?.[value],
              })),
            ]}
            value={region}
            onChange={(value) => {
              setRegion(value);
              setPage(1);
            }}
          />
          {[
            {
              label: '评级',
              val: grade,
              set: setGrade,
              options: [
                ...new Set(['A', 'B', 'C', ...Object.keys(remote?.facets?.grades || {})]),
              ].filter(Boolean),
            },
            {
              label: '产品',
              val: product,
              set: setProduct,
              options: Object.values(leadProductCategoryLabels),
            },
            {
              label: '状态',
              val: status,
              set: setStatus,
              options: [...new Set([...developmentStatuses, ...(remote?.facets?.statuses || [])])],
            },
          ].map((f) => (
            <select
              aria-label={f.label + '筛选'}
              key={f.label}
              value={f.val}
              onChange={(e) => {
                f.set(e.target.value);
                setPage(1);
              }}
            >
              <option value="">全部{f.label}</option>
              {f.options.map((o) => (
                <option value={o} key={o}>
                  {o}
                </option>
              ))}
            </select>
          ))}
          <button
            className="text-link"
            title="清空搜索词和全部筛选条件，不修改客户资料"
            onClick={() => {
              setMarket('');
              setRegion('');
              setGrade('');
              setProduct('');
              setStatus('');
              setQuery('');
              setPage(1);
              if (params.has('q')) {
                const next = new URLSearchParams(params);
                next.delete('q');
                setParams(next);
              }
            }}
          >
            清空筛选
          </button>
          <span>共 {filteredTotal} 条线索</span>
        </div>
        {!remote && !error ? (
          <div className="library-loading">
            <RefreshCw className="spin" size={25} />
            <h3>正在读取客户列表</h3>
          </div>
        ) : !remote && error ? (
          <div className="empty-state error-state">
            <h3>暂时无法读取客户列表</h3>
            <p>{error}</p>
            <button className="btn secondary" onClick={() => void load()}>
              重新读取
            </button>
          </div>
        ) : rows.length ? (
          <div className="table-scroll">
            <table className="reference-lead-table">
              <thead>
                <tr>
                  <th>
                    <label className="library-contact-selection">
                      <input
                        className="library-contact-checkbox"
                        type="checkbox"
                        aria-label="选择本页客户"
                        checked={rows.every(({ id }) => contactSelection.includes(id))}
                        onChange={(event) =>
                          setContactSelection(
                            event.target.checked
                              ? [...new Set([...contactSelection, ...rows.map(({ id }) => id)])]
                              : contactSelection.filter((id) => !rows.some((row) => row.id === id)),
                          )
                        }
                      />
                      公司名称／来源
                    </label>
                  </th>
                  <th>国家与客户类型</th>
                  <th>客户评级</th>
                  <th>联系准备</th>
                  <th>开发状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <tr
                    key={l.id}
                    tabIndex={0}
                    onPointerEnter={() => warmDossier(l.id)}
                    onFocus={() => warmDossier(l.id)}
                    onClick={() => open(l.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && e.target === e.currentTarget) open(l.id);
                    }}
                  >
                    <td>
                      <div className="company-cell">
                        <input
                          className="library-contact-checkbox"
                          type="checkbox"
                          aria-label={`选择 ${l.name}`}
                          checked={contactSelection.includes(l.id)}
                          onClick={(event) => event.stopPropagation()}
                          onChange={(event) =>
                            setContactSelection((current) =>
                              event.target.checked
                                ? [...current, l.id]
                                : current.filter((id) => id !== l.id),
                            )
                          }
                        />
                        <CompanyLogo id={l.id} name={l.name} website={l.website} />
                        <div>
                          <strong>{l.name}</strong>
                          <span className="subtext">{l.domain || '域名待核实'}</span>
                          <span className="subtext">企业 · B端</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span>
                        {countryFlag(l.customerCountry ?? l.market)} {customerCountryLabel(l)}
                        {l.regionLabel && l.regionLabel !== '待核实' ? ' · ' + l.regionLabel : ''}
                      </span>
                      <span className="subtext">
                        {leadTypeNames[l.type] || l.type}
                        {l.city ? ' · ' + l.city : ''}
                      </span>
                    </td>
                    <td>
                      <div className="reference-score">
                        <span className="grade-box">
                          {['A', 'B', 'C'].includes(l.grade) ? l.grade : '—'}
                        </span>
                        <div>
                          <button
                            className="rating-reason-short text-link"
                            aria-label={`查看 ${l.name} 的评级依据`}
                            onClick={(e) => {
                              e.stopPropagation();
                              open(l.id, '供货机会');
                            }}
                          >
                            {l.ratingSummary}
                          </button>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Badge tone={l.email || l.phone ? 'green' : 'neutral'}>
                        {l.contactSummary.label}
                      </Badge>
                      <span className="subtext">{l.contactSummary.detail}</span>
                    </td>
                    <td>
                      <Badge tone={statusTones[l.status] || 'neutral'}>{l.status}</Badge>
                    </td>
                    <td>
                      <button
                        className="icon-button"
                        aria-label={'查看 ' + l.name}
                        onClick={(e) => {
                          e.stopPropagation();
                          open(l.id);
                        }}
                      >
                        <ChevronRight size={17} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="暂无匹配客户" detail="客户库为空，或当前筛选无匹配项。" />
        )}
        <footer className="table-bottom library-pagination-footer">
          <div className="pagination">
            <button
              aria-label="上一页"
              disabled={current === 1}
              onClick={() => setPage(current - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <span>
              {current} / {pages}
            </span>
            <button
              aria-label="下一页"
              disabled={current === pages}
              onClick={() => setPage(current + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </div>
        </footer>
      </section>
      {selectedId && (
        <Modal title="客户档案" wide initiallyVisible onClose={close}>
          <div className="modal-body prospect-detail" ref={detailBody}>
            {!viewed ? (
              detailError ? (
                <div className="empty-state error-state">
                  <h3>客户档案暂时无法读取</h3>
                  <p>{detailError}</p>
                  <button
                    className="btn secondary"
                    onClick={() => setDetailAttempt((value) => value + 1)}
                  >
                    重新读取档案
                  </button>
                </div>
              ) : (
                <div className="library-loading" role="status">
                  <RefreshCw className="spin" size={25} />
                  <h3>正在读取客户档案</h3>
                  <p>加载客户画像与相关资料…</p>
                </div>
              )
            ) : (
              <>
                {detailError && (
                  <div className="library-sync-warning" role="alert">
                    档案更新未完成，正在显示已加载资料：{detailError}{' '}
                    <button
                      className="text-link"
                      onClick={() => setDetailAttempt((value) => value + 1)}
                    >
                      重新读取档案
                    </button>
                  </div>
                )}
                <div className="prospect-title">
                  <h2>{viewed.name}</h2>
                  <button
                    className="btn secondary prospect-remove"
                    onClick={() => {
                      setDeleteError('');
                      setDeleteTarget(viewed);
                    }}
                  >
                    <Trash2 size={15} />
                    删除客户
                  </button>
                </div>
                {supplement ? (
                  <SupplementPanel<Prospect>
                    key={
                      viewed.id +
                      ':' +
                      supplement.category +
                      ':' +
                      supplement.dimension +
                      ':' +
                      supplement.pendingItem
                    }
                    leadId={viewed.id}
                    assessment={viewed.assessment}
                    context={supplement}
                    onCancel={() => setSupplement(undefined)}
                    onSaved={(saved) => {
                      updateDetail(viewed.id, saved);
                      setSupplement(undefined);
                      notify(
                        saved.assessment
                          ? '补充资料已保存，档案与评级已更新'
                          : '补充资料已保存，档案已更新',
                      );
                    }}
                  />
                ) : (
                  <>
                    <div className="detail-tabs">
                      {['客户画像', '联系方式', '沟通与跟进', '原始字段'].map((t) => (
                        <button
                          className={tab === t ? 'active' : ''}
                          aria-pressed={tab === t}
                          onClick={() => {
                            setFocusOpportunity(false);
                            setTab(t);
                          }}
                          key={t}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                    {tab === '客户画像' && (
                      <CustomerProfile
                        key={viewed.id}
                        lead={viewed}
                        typeLabel={leadTypeNames[viewed.type] || viewed.type}
                        onSupplement={setSupplement}
                        onRetryTrade={() => leadLibrary.retryTradeRecords(viewed.id)}
                        detailLoading={!viewed.contactResponsibilitiesLoaded && !detailError}
                        sourceDetails={SourceEvidence && <SourceEvidence id={viewed.id} />}
                      />
                    )}
                    {tab === '联系方式' && (
                      <ContactDirectoryPanel
                        key={viewed.id}
                        lead={viewed}
                        scope={remote?.scope}
                        originalLoading={!viewed.contactResponsibilitiesLoaded && !detailError}
                      />
                    )}
                    {tab === '沟通与跟进' && (
                      <CustomerBusinessSummary key={viewed.id} customerId={viewed.id} />
                    )}
                    {tab === '原始字段' && <CustomerRawFields lead={viewed} />}
                  </>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
      {/^[a-f0-9-]{36}$/.test(contactLookupJobId) && (
        <ContactLookupModal
          ids={[]}
          initialJobId={contactLookupJobId}
          onClose={() => {
            const next = new URLSearchParams(params);
            next.delete('contactLookupJob');
            setParams(next);
          }}
        />
      )}
      {transfer === 'hunter' && (
        <ContactLookupModal
          ids={contactSelection}
          scope={remote?.scope}
          onClose={() => setTransfer(undefined)}
        />
      )}
      {transfer === 'import' && <ContactTransfer onClose={() => setTransfer(undefined)} />}
      {transfer && transfer !== 'import' && transfer !== 'hunter' && (
        <CustomerExport
          mode={transfer}
          selected={contactSelection}
          filters={listKey}
          filtered={remote?.filteredTotal}
          total={remote?.total}
          scope={remote?.scope}
          onClose={() => setTransfer(undefined)}
        />
      )}
      {deleteTarget && (
        <Modal
          title="删除客户"
          onClose={() => {
            if (!deleting) setDeleteTarget(null);
          }}
        >
          <div className="modal-body customer-delete-confirmation">
            <p>从客户库删除「{deleteTarget.name}」？已有沟通记录和飞书记录将保留。</p>
            {deleteError && (
              <p className="contact-edit-error" role="alert">
                {deleteError}
              </p>
            )}
            <div className="modal-actions">
              <button
                className="btn secondary"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
              <button className="btn danger" disabled={deleting} onClick={() => void remove()}>
                {deleting ? '正在删除…' : '确认删除'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

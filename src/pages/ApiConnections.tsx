import { MailTrackingSettings } from '../components/MailTrackingSettings';
import { useLocation, useSearchParams } from 'react-router-dom';
import { CustomsConnectionPage } from '../components/CustomsConnectionPage';
import { SectionWorkspace } from '../components/SectionWorkspace';
import { lazy, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Database,
  Ship,
  Globe2,
  LoaderCircle,
  Mail,
  Plus,
  RefreshCw,
  Save,
  Settings2,
  Sparkles,
  Trash2,
  UsersRound,
} from 'lucide-react';
import { PageHeading } from '../components/PageHeading';
import { Badge } from '../components/ui';
import { useWorkspace } from '../app/WorkspaceProvider';
import { contactLookup } from '../services/contactDirectory';
import { connectionsApi } from '../services/acquisition';
import { leadLibrary } from '../services/leadLibrary';
import type { ConnectionSettings, WebSearchConnectionInput } from '../domain/types';
import {
  createConnectionForm,
  connectionFormFields,
  connectionFormPayload,
  updateConnectionForm,
} from '../domain/connection-settings.mjs';
import type { ConnectionFormAction } from '../domain/connection-settings.mjs';

const DemoCustomsPage =
  import.meta.env?.DEV && import.meta.env?.MODE === 'local-sources'
    ? lazy(() => import('../demo/CustomsConnectionPage'))
    : null;
const connectionViews = [
  { id: 'search', label: '搜索 API', icon: Globe2 },
  { id: 'contact-lookup', label: '联系人查询', icon: UsersRound },
  { id: 'customs', label: '海关数据', icon: Ship },
  { id: 'feishu', label: '飞书同步', icon: Database },
  { id: 'models', label: '大语言模型 API', icon: Sparkles },
  { id: 'mail-return', label: '邮件回流', icon: Mail },
];
const groups = [
  {
    title: '联系人查询服务',
    icon: UsersRound,
    view: 'contact-lookup',
    prefix: 'CONTACT_LOOKUP_',
    detail: '按已核实的公司官网查找采购负责人、高管和工作邮箱。',
  },
  {
    title: '企业研究 · 大语言模型',
    icon: Sparkles,
    view: 'models',
    prefix: 'RESEARCH_MODEL_',
    detail: '依据证据生成企业画像并执行准入判断。模型服务独立配置，可替换。',
  },
  {
    title: '素材库 · 文档解析',
    icon: Sparkles,
    view: 'models',
    prefix: 'MATERIAL_DEEPSEEK_',
    detail:
      'PDF、Word 和 PowerPoint 发送至 DeepSeek 官方接口。可使用专用密钥，留空时复用已配置的官方 DeepSeek 密钥。',
  },
  {
    title: '产品资料 · 图纸与规格识别',
    icon: Sparkles,
    view: 'models',
    prefix: 'DOCUMENT_MODEL_',
    detail:
      '选用支持图片、PDF 和 Responses API 的模型。点击 AI 提取时将原文件发送至此服务，提取结果需人工审核。',
  },
  {
    title: '客户入库 · 飞书',
    icon: Database,
    view: 'feishu',
    prefix: 'FEISHU_',
    detail: '填写飞书应用凭证及目标多维表格标识，应用需有该表的读写权限。',
  },
];
const providerOptions: Record<string, { value: string; label: string }[]> = {
  RESEARCH_MODEL_PROVIDER: [
    { value: 'deepseek', label: 'DeepSeek' },
    { value: 'openai_compatible', label: 'OpenAI 兼容服务' },
  ],
};

const searchProviders = {
  tavily: { label: 'Tavily', baseUrl: 'https://api.tavily.com' },
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  http: { label: '兼容 HTTP 服务', baseUrl: '' },
};
type SearchConnectionDraft = WebSearchConnectionInput & { rowKey: string };

export function ApiConnections() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const view =
    connectionViews.find((item) => item.id === params.get('tab')) ||
    (DemoCustomsPage ? connectionViews.find((item) => item.id === 'customs')! : connectionViews[0]);
  const { notify } = useWorkspace();
  const [settings, setSettings] = useState<ConnectionSettings | null>(null);
  const [form, setForm] = useState(createConnectionForm);
  const [searchDraft, setSearchDraft] = useState<SearchConnectionDraft[] | null>(null);
  const searchRowSequence = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [contactLookupStatus, setContactLookupStatus] = useState('');
  const fields = settings ? connectionFormFields(settings, form) : [];
  const lookupProviders = settings?.contactLookup?.providers || [];
  const lookupDraft = fields.find(({ key }) => key === 'CONTACT_LOOKUP_PROVIDER')?.value;
  const lookupFields = lookupProviders.find(({ value }) => value === lookupDraft)?.fields || [];
  const searchRows: SearchConnectionDraft[] =
    searchDraft ??
    settings?.webSearchConnections.map(({ id, provider, baseUrl }) => ({
      id,
      provider,
      baseUrl,
      rowKey: id,
    })) ??
    [];
  function accept(value: ConnectionSettings) {
    setContactLookupStatus('');
    setSettings(value);
    setForm(createConnectionForm());
    setSearchDraft(null);
  }
  function editSearchRow(rowKey: string, changes: Partial<WebSearchConnectionInput>) {
    setSearchDraft(searchRows.map((row) => (row.rowKey === rowKey ? { ...row, ...changes } : row)));
  }
  function moveSearchRow(index: number, offset: number) {
    const next = [...searchRows];
    const target = index + offset;
    [next[index], next[target]] = [next[target], next[index]];
    setSearchDraft(next);
  }
  function update(action: ConnectionFormAction) {
    if (!settings) return;
    setForm((current) => updateConnectionForm(settings, current, action));
  }
  async function load() {
    setBusy(true);
    setError('');
    try {
      accept(await connectionsApi.get());
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取失败');
    } finally {
      setBusy(false);
    }
  }
  const showConnectionForm = !['customs', 'mail-return'].includes(view.id);
  useEffect(() => {
    if (!settings && showConnectionForm) void load();
  }, [showConnectionForm]);
  async function save() {
    if (!settings) return;
    setBusy(true);
    setError('');
    try {
      const payload = connectionFormPayload(settings, form);
      accept(
        await connectionsApi.save(
          payload.values,
          payload.clear,
          searchDraft?.map(({ id, provider, baseUrl, apiKey }) => ({
            id,
            provider,
            baseUrl,
            apiKey,
          })),
        ),
      );
      leadLibrary.reset();
      notify('API 配置已保存');
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }
  async function checkContactLookup() {
    setBusy(true);
    setError('');
    setContactLookupStatus('');
    try {
      const result = await contactLookup.check();
      const balance =
        result.credits !== null
          ? '剩余积分 ' + result.credits
          : result.searches !== null
            ? '剩余搜索额度 ' + result.searches
            : '';
      setContactLookupStatus(
        [result.provider + ' 连接成功', result.plan, balance].filter(Boolean).join(' · '),
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function settingsForm() {
    return (
      <>
        <PageHeading eyebrow="API CONNECTIONS" title={view.label}>
          <button className="btn secondary" disabled={busy} onClick={() => void load()}>
            <RefreshCw size={15} />
            重新读取
          </button>
        </PageHeading>
        <form
          className="connection-settings"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          autoComplete="off"
        >
          <div className="connection-settings-summary">
            <div>
              <strong>连接配置</strong>
              <p>切换栏目会保留当前修改，保存时一并生效。已保存密钥仅显示脱敏摘要。</p>
            </div>
            {settings && (
              <Badge tone={settings.ready ? 'green' : 'amber'}>
                {settings.ready ? '全部连接必填项已填写' : '部分连接待补充必填项'}
              </Badge>
            )}
          </div>
          {error && (
            <div className="error-message" role="alert">
              {error}
            </div>
          )}
          {!settings && busy && <p className="muted">正在读取配置…</p>}
          {settings && view.id === 'search' && (
            <section className="panel connection-group">
              <div className="connection-group-heading">
                <Globe2 size={21} />
                <div>
                  <h2>官网搜索与网页读取</h2>
                  <p>搜索企业官网并读取网页正文。额度不足或限流时，按连接顺序自动切换。</p>
                </div>
              </div>
              {searchRows.length === 0 && <p className="muted">请添加搜索连接以启用获客。</p>}
              {searchRows.map((row, index) => {
                const saved = settings.webSearchConnections.find((entry) => entry.id === row.id);
                const defaultAddress = searchProviders[row.provider].baseUrl;
                const address = row.baseUrl.trim().replace(/\/+$/, '') || defaultAddress;
                const mask =
                  saved?.provider === row.provider && saved.baseUrl === address
                    ? saved.maskedValue
                    : '';
                const label = '搜索连接 ' + (index + 1);
                const fieldId = 'search-connection-' + row.rowKey;
                const showMask = !!mask && row.apiKey === undefined;
                return (
                  <fieldset className="search-connection-row" key={row.rowKey} disabled={busy}>
                    {searchRows.length > 1 && (
                      <legend>{index === 0 ? '首选连接' : '备用连接 ' + index}</legend>
                    )}
                    <div className="form-grid">
                      <div className="connection-field">
                        <label htmlFor={fieldId + '-provider'} className="connection-field-label">
                          网页检索提供方
                        </label>
                        <div className="connection-control-row">
                          <select
                            id={fieldId + '-provider'}
                            aria-label={label + ' 服务'}
                            value={row.provider}
                            onChange={(event) =>
                              editSearchRow(row.rowKey, {
                                provider: event.target
                                  .value as WebSearchConnectionInput['provider'],
                                baseUrl: '',
                                apiKey: '',
                              })
                            }
                          >
                            {Object.entries(searchProviders).map(([id, provider]) => (
                              <option key={id} value={id}>
                                {provider.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="connection-field">
                        <label htmlFor={fieldId + '-address'} className="connection-field-label">
                          网页检索 API 基础地址
                        </label>
                        <div className="connection-control-row">
                          <input
                            id={fieldId + '-address'}
                            aria-label={label + ' API 基础地址'}
                            value={row.baseUrl}
                            placeholder={defaultAddress || 'https://search.example.com'}
                            spellCheck={false}
                            maxLength={2000}
                            onChange={(event) =>
                              editSearchRow(row.rowKey, { baseUrl: event.target.value })
                            }
                          />
                        </div>
                      </div>
                      <div className="connection-field">
                        <label htmlFor={fieldId + '-key'} className="connection-field-label">
                          <span>网页检索 API Key</span>
                          <small>{mask ? '已保存' : '必填'}</small>
                        </label>
                        <div className="connection-control-row">
                          <input
                            id={fieldId + '-key'}
                            aria-label={label + ' API Key'}
                            type={showMask ? 'text' : 'password'}
                            value={showMask ? mask : row.apiKey || ''}
                            readOnly={showMask}
                            placeholder={mask ? '输入新密钥以替换' : '填写 API Key'}
                            autoComplete={showMask ? 'off' : 'new-password'}
                            spellCheck={false}
                            maxLength={2000}
                            onChange={(event) =>
                              editSearchRow(row.rowKey, { apiKey: event.target.value })
                            }
                          />
                          {!!mask && (
                            <button
                              type="button"
                              className="btn subtle"
                              aria-label={(showMask ? '修改 ' : '取消修改 ') + label + ' API Key'}
                              onClick={() =>
                                editSearchRow(row.rowKey, { apiKey: showMask ? '' : undefined })
                              }
                            >
                              {showMask ? '修改' : '取消'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="search-connection-actions">
                      {searchRows.length > 1 && (
                        <>
                          <button
                            type="button"
                            className="btn subtle"
                            disabled={index === 0}
                            aria-label={'上移' + label}
                            onClick={() => moveSearchRow(index, -1)}
                          >
                            <ArrowUp size={15} /> 上移
                          </button>
                          <button
                            type="button"
                            className="btn subtle"
                            disabled={index === searchRows.length - 1}
                            aria-label={'下移' + label}
                            onClick={() => moveSearchRow(index, 1)}
                          >
                            <ArrowDown size={15} /> 下移
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="btn subtle"
                        aria-label={'移除' + label}
                        onClick={() =>
                          setSearchDraft(searchRows.filter((entry) => entry.rowKey !== row.rowKey))
                        }
                      >
                        <Trash2 size={15} /> 移除
                      </button>
                    </div>
                  </fieldset>
                );
              })}
              <button
                type="button"
                className="btn secondary"
                disabled={busy || searchRows.length >= settings.webSearchConnectionLimit}
                onClick={() =>
                  setSearchDraft([
                    ...searchRows,
                    {
                      provider: 'tavily',
                      baseUrl: '',
                      rowKey: 'new-' + ++searchRowSequence.current,
                    },
                  ])
                }
              >
                <Plus size={15} /> 添加搜索连接
              </button>
            </section>
          )}
          {view.id === 'contact-lookup' && settings && (
            <div className="directory-actions">
              <button
                type="button"
                className="btn secondary"
                onClick={() => void checkContactLookup()}
                disabled={
                  busy ||
                  !settings.contactLookup?.configured ||
                  lookupDraft !== settings.contactLookup.provider
                }
              >
                测试已保存的连接
              </button>
              {contactLookupStatus && <span role="status">{contactLookupStatus}</span>}
            </div>
          )}
          {settings &&
            groups
              .filter((group) => group.view === view.id)
              .map((group) => (
                <section className="panel connection-group" key={group.prefix}>
                  <div className="connection-group-heading">
                    <group.icon size={21} />
                    <div>
                      <h2>{group.title}</h2>
                      <p>{group.detail}</p>
                    </div>
                  </div>
                  <fieldset className="form-grid" disabled={busy}>
                    {fields
                      .filter(
                        (field) =>
                          (field.key.startsWith(group.prefix) ||
                            (group.view === 'contact-lookup' &&
                              lookupFields.includes(field.key))) &&
                          field.key !== 'RESEARCH_MODEL_REASONING_EFFORT',
                      )
                      .map((field) => {
                        const editing = form.editingSecrets.includes(field.key);
                        const showMask = field.secret && field.configured && !editing;
                        const options =
                          field.key === 'CONTACT_LOOKUP_PROVIDER'
                            ? lookupProviders
                            : providerOptions[field.key];
                        return (
                          <div className="connection-field" key={field.key}>
                            <label htmlFor={field.key} className="connection-field-label">
                              <span>{field.label}</span>
                              <small>
                                {field.cleared
                                  ? '待清除'
                                  : field.configured
                                    ? '已保存'
                                    : field.required
                                      ? '必填'
                                      : '可修改'}
                              </small>
                            </label>
                            <div className="connection-control-row">
                              {options ? (
                                <select
                                  id={field.key}
                                  aria-label={field.label}
                                  value={field.value}
                                  disabled={field.cleared}
                                  onChange={(event) =>
                                    update({
                                      type: 'change',
                                      key: field.key,
                                      value: event.target.value,
                                    })
                                  }
                                >
                                  {!options.some((option) => option.value === field.value) && (
                                    <option value={field.value}>
                                      {field.value || '选择提供方'}
                                    </option>
                                  )}
                                  {options.map((option) => (
                                    <option key={option.value} value={option.value}>
                                      {option.label}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  id={field.key}
                                  aria-label={field.label}
                                  type={field.secret && !showMask ? 'password' : 'text'}
                                  value={showMask ? field.maskedValue || '********' : field.value}
                                  readOnly={showMask}
                                  autoComplete={field.secret && !showMask ? 'new-password' : 'off'}
                                  spellCheck={false}
                                  disabled={field.cleared}
                                  maxLength={2000}
                                  placeholder={
                                    field.secret && field.configured
                                      ? '输入新密钥以替换'
                                      : `填写 ${field.label}`
                                  }
                                  onChange={(event) =>
                                    update({
                                      type: 'change',
                                      key: field.key,
                                      value: event.target.value,
                                    })
                                  }
                                />
                              )}
                              {field.secret && field.configured && (
                                <button
                                  type="button"
                                  className="btn subtle"
                                  aria-label={`${editing ? '取消修改' : '修改'} ${field.label}`}
                                  disabled={field.cleared}
                                  onClick={() =>
                                    update({
                                      type: editing ? 'cancel_secret' : 'edit_secret',
                                      key: field.key,
                                    })
                                  }
                                >
                                  {editing ? '取消' : '修改'}
                                </button>
                              )}
                            </div>
                            {field.description && (
                              <small className="muted">{field.description}</small>
                            )}
                            <div className="connection-clear-row">
                              {field.configured && !options && (
                                <label className="connection-clear">
                                  <input
                                    aria-label={`清除 ${field.label}`}
                                    type="checkbox"
                                    checked={field.cleared}
                                    onChange={(event) =>
                                      update({
                                        type: 'clear',
                                        key: field.key,
                                        checked: event.target.checked,
                                      })
                                    }
                                  />
                                  清除已保存值
                                </label>
                              )}
                            </div>
                          </div>
                        );
                      })}
                  </fieldset>
                </section>
              ))}
          {settings && (
            <div className="connection-save">
              <button className="btn primary" type="submit" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : <Save size={16} />}
                保存全部修改
              </button>
            </div>
          )}
        </form>
      </>
    );
  }
  return (
    <SectionWorkspace
      title="API 连接"
      icon={Settings2}
      selected={view.id}
      sections={[{ items: connectionViews }]}
      onSelect={(tab) => {
        const next = new URLSearchParams(params);
        next.set('tab', tab);
        setParams(next, { state: location.state });
      }}
    >
      <div className="section-page">
        {view.id === 'customs' ? (
          DemoCustomsPage ? (
            <DemoCustomsPage />
          ) : (
            <CustomsConnectionPage />
          )
        ) : view.id === 'mail-return' ? (
          <MailTrackingSettings />
        ) : (
          settingsForm()
        )}
      </div>
    </SectionWorkspace>
  );
}

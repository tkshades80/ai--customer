import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ArrowLeft, Ship, Save, PlugZap, LoaderCircle } from 'lucide-react';
import { PageHeading } from '../components/PageHeading';
import { Badge } from '../components/ui';
import { customsApi, type CustomsSettings } from '../services/acquisition';
import './acquisition-sources.css';

const statusLabels = { saved: '已保存 · 待测试', connected: '已连接', failed: '连接失败' };
export function CustomsConnectionPage({
  saved,
  onSave,
  onTest,
  providers,
}: {
  saved?: { provider?: string; status: keyof typeof statusLabels } | null;
  onSave?: (provider: string, apiKey: string) => void | Promise<void>;
  onTest?: () => Promise<void>;
  providers?: CustomsSettings['providers'];
}) {
  const location = useLocation();
  const task = location.state?.sourceTask;
  const savedProvider =
    saved?.provider ?? (saved ? '海关提单服务' : providers?.find((p) => p.available)?.id || '');
  const [provider, setProvider] = useState(savedProvider),
    [apiKey, setApiKey] = useState(''),
    [busy, setBusy] = useState<'saving' | 'testing' | null>(null),
    [error, setError] = useState('');
  const dirty = !!apiKey || provider.trim() !== savedProvider;
  const hasSavedKey = !!saved && (!providers || provider === savedProvider);
  async function test() {
    if (!onTest || !saved || dirty || busy) return;
    setBusy('testing');
    setError('');
    try {
      await onTest();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  async function save() {
    if (!onSave || busy) return;
    setBusy('saving');
    setError('');
    try {
      await onSave(provider, apiKey.trim());
      setApiKey('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <>
      <PageHeading eyebrow="API CONNECTIONS" title="海关数据">
        {task && (
          <Link
            className="btn secondary"
            to={{ pathname: '/automation', search: task.search }}
            state={task.state}
            replace
          >
            <ArrowLeft size={15} />
            返回原任务
          </Link>
        )}
      </PageHeading>
      <div className="connection-settings">
        <div className="connection-settings-summary">
          <div>
            <strong>连接配置</strong>
            <p>
              {onSave
                ? providers
                  ? '保存服务商和 API 密钥后，测试提单查询权限。测试会请求一条美国进口记录，可能消耗额度。'
                  : '保存服务商和 API 密钥后，测试提单查询权限。'
                : '海关服务尚未接入，暂不可保存密钥或测试连接。'}
            </p>
          </div>
          <Badge tone={saved?.status === 'connected' ? 'green' : 'amber'}>
            {saved ? statusLabels[saved.status] : onSave ? '未配置' : '服务未接入'}
          </Badge>
        </div>
        <section className="panel connection-group">
          <div className="connection-group-heading">
            <Ship size={21} />
            <div>
              <h2>海关提单服务</h2>
              <p>按货品或出口商寻找海外收货公司。</p>
            </div>
          </div>
          <fieldset className="form-grid" disabled={!!busy || !onSave}>
            <div className="connection-field">
              <label className="connection-field-label" htmlFor="customs-provider">
                {providers ? '服务商' : '服务商名称'}
              </label>
              <div className="connection-control-row">
                {providers ? (
                  <select
                    id="customs-provider"
                    value={provider}
                    onChange={(e) => {
                      setProvider(e.target.value);
                      setApiKey('');
                      setError('');
                    }}
                  >
                    {providers.map((option) => (
                      <option key={option.id} value={option.id} disabled={!option.available}>
                        {option.label}
                        {option.available ? '' : '（未配置）'}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="customs-provider"
                    value={provider}
                    onChange={(e) => setProvider(e.target.value)}
                    placeholder="输入已开通的服务商名称"
                    maxLength={100}
                  />
                )}
              </div>
            </div>
            <div className="connection-field">
              <label className="connection-field-label" htmlFor="customs-token">
                API 密钥 <small>{apiKey ? '待保存' : hasSavedKey ? '已保存' : '必填'}</small>
              </label>
              <div className="connection-control-row">
                <input
                  id="customs-token"
                  type="password"
                  maxLength={2000}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    setError('');
                  }}
                  placeholder={
                    hasSavedKey
                      ? '••••••••（已保存，输入新密钥以更换）'
                      : '输入服务商签发的 API 密钥'
                  }
                />
              </div>
            </div>
          </fieldset>
          <div className="src-actions customs-controls">
            <button
              className="btn primary"
              disabled={
                !onSave ||
                !provider.trim() ||
                (!apiKey.trim() && (!saved || !!providers)) ||
                !dirty ||
                !!busy ||
                (!!apiKey && !apiKey.trim())
              }
              onClick={() => void save()}
            >
              <Save size={16} />
              {busy === 'saving' ? '保存中…' : '保存配置'}
            </button>
            <button
              className="btn secondary"
              disabled={!onTest || !saved || dirty || !!busy}
              onClick={() => void test()}
            >
              {busy === 'testing' ? (
                <LoaderCircle size={16} className="spin" />
              ) : (
                <PlugZap size={16} />
              )}{' '}
              {busy === 'testing'
                ? '测试中…'
                : saved?.status === 'failed'
                  ? '重试连接'
                  : '测试连接'}
            </button>
          </div>
          {error && (
            <p className="error-message" role="alert">
              {error}
            </p>
          )}
          {saved?.status === 'saved' && !dirty && <p role="status">配置已保存，请测试连接。</p>}
          {saved?.status === 'failed' && !dirty && !error && (
            <p className="error-message" role="alert">
              {providers
                ? '上次测试未通过。请核对 API 密钥及查询权限后重试。'
                : '401 · 认证失败。请核对 API 密钥，更新并保存后重新测试。'}
            </p>
          )}
          {saved?.status === 'connected' && !dirty && (
            <p role="status">连接测试成功，可以查询海关提单。</p>
          )}
        </section>
      </div>
    </>
  );
}

export function LiveCustomsConnectionPage() {
  const [settings, setSettings] = useState<CustomsSettings>();
  const [error, setError] = useState('');
  function load() {
    setError('');
    return customsApi
      .get()
      .then(setSettings)
      .catch((e: Error) => setError(e.message));
  }
  useEffect(() => {
    void load();
  }, []);
  const saved = settings?.connection;
  if (!settings)
    return (
      <>
        <PageHeading eyebrow="API CONNECTIONS" title="海关数据" />
        {error ? (
          <p role="alert">
            {error}{' '}
            <button type="button" className="btn secondary" onClick={() => void load()}>
              重新读取
            </button>
          </p>
        ) : (
          <p role="status">正在读取海关连接…</p>
        )}
      </>
    );
  return (
    <CustomsConnectionPage
      providers={settings.providers}
      saved={saved}
      onSave={async (provider, apiKey) => {
        setSettings(await customsApi.save(provider, apiKey, saved?.revision ?? null));
      }}
      onTest={
        saved
          ? async () => {
              try {
                setSettings(await customsApi.test(saved.revision));
              } catch (e) {
                await load();
                throw e;
              }
            }
          : undefined
      }
    />
  );
}

import { useEffect, useState, type FormEvent } from 'react';
import { Plus, RefreshCw, UsersRound } from 'lucide-react';
import { contactLookup, type ContactConnectionSettings } from '../services/contactDirectory';
import { PageHeading } from './PageHeading';
import { Badge } from './ui';
import './ContactDirectory.css';

export function ContactConnectionSettingsPanel() {
  const [settings, setSettings] = useState<ContactConnectionSettings>();
  const [draft, setDraft] = useState(false);
  const [provider, setProvider] = useState('hunter');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function load() {
    void run(async () => setSettings(await contactLookup.connections()));
  }

  useEffect(load, []);

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      setSettings(
        await contactLookup.saveConnection({
          action: 'add',
          provider,
          name: String(form.get('name') || ''),
          apiKey: String(form.get('apiKey') || ''),
          baseUrl: String(form.get('baseUrl') || ''),
        }),
      );
      setDraft(false);
      setMessage('连接已保存，可以测试或启用。');
    });
  }

  return (
    <>
      <PageHeading eyebrow="API CONNECTIONS" title="联系人查询">
        <button type="button" className="btn secondary" disabled={busy} onClick={load}>
          <RefreshCw size={15} /> 重新读取
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy || !settings || draft}
          onClick={() => {
            setProvider('hunter');
            setDraft(true);
          }}
        >
          <Plus size={16} /> 添加连接
        </button>
      </PageHeading>
      <div className="connection-settings">
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        {message && <p role="status">{message}</p>}
        {draft && settings && (
          <form className="panel connection-group" onSubmit={add} autoComplete="off">
            <div className="connection-group-heading">
              <UsersRound size={21} />
              <div>
                <h2>添加联系人查询连接</h2>
                <p>保存后可单独测试连接，再启用查询。</p>
              </div>
            </div>
            <fieldset className="form-grid" disabled={busy}>
              <label className="connection-field">
                服务商
                <select value={provider} onChange={(event) => setProvider(event.target.value)}>
                  {settings.providers.map(({ value, label }) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="connection-field">
                连接名称
                <input name="name" required maxLength={64} placeholder="例如 Apollo 团队账户" />
              </label>
              {provider === 'http' && (
                <label className="connection-field">
                  网关基础地址
                  <input
                    type="url"
                    name="baseUrl"
                    required
                    maxLength={500}
                    placeholder="https://contacts.example.com/v1"
                  />
                </label>
              )}
              <label className="connection-field">
                API Key
                <input
                  type="password"
                  name="apiKey"
                  autoComplete="new-password"
                  required
                  maxLength={2000}
                />
              </label>
            </fieldset>
            <div className="connection-save">
              <button
                type="button"
                className="btn secondary"
                disabled={busy}
                onClick={() => setDraft(false)}
              >
                取消
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                保存连接
              </button>
            </div>
          </form>
        )}
        {settings && (
          <section className="panel connection-group">
            <div className="connection-group-heading">
              <UsersRound size={21} />
              <div>
                <h2>联系人查询连接</h2>
                <p>手动查询和获客补查共用当前连接。已经排队的任务和重试沿用原连接。</p>
              </div>
            </div>
            {!settings.connections.length && (
              <p>暂无连接。添加 Hunter、Apollo 或兼容 HTTP 连接即可开始。</p>
            )}
            <ul className="directory-changes">
              {settings.connections.map((connection) => {
                const active = connection.id === settings.activeId;
                const label = settings.providers.find(
                  ({ value }) => value === connection.provider,
                )?.label;
                return (
                  <li key={connection.id} aria-label={connection.name}>
                    <div className="directory-change-heading">
                      <strong>{connection.name}</strong>
                      <Badge tone={active ? 'green' : 'neutral'}>
                        {active ? '当前使用' : connection.disabled ? '已停用' : '备用'}
                      </Badge>
                    </div>
                    <p>
                      {label} · {connection.maskedKey}
                    </p>
                    {connection.baseUrl && <p className="muted">{connection.baseUrl}</p>}
                    <div className="directory-actions">
                      <button
                        type="button"
                        className="btn secondary"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const result = await contactLookup.check(connection.id);
                            const balance =
                              result.credits !== null
                                ? '剩余积分 ' + result.credits
                                : result.searches !== null
                                  ? '剩余搜索额度 ' + result.searches
                                  : '';
                            setMessage(
                              [connection.name + ' 连接成功', result.plan, balance]
                                .filter(Boolean)
                                .join(' · '),
                            );
                          })
                        }
                      >
                        测试连接
                      </button>
                      {!active && (
                        <button
                          type="button"
                          className="btn primary"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              setSettings(
                                await contactLookup.saveConnection({
                                  action: 'activate',
                                  id: connection.id,
                                }),
                              );
                              setMessage('已切换至 ' + connection.name);
                            })
                          }
                        >
                          设为当前连接
                        </button>
                      )}
                      {!connection.disabled && (
                        <button
                          type="button"
                          className="btn subtle"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              setSettings(
                                await contactLookup.saveConnection({
                                  action: 'disable',
                                  id: connection.id,
                                }),
                              );
                              setMessage('已停止将新查询分配给此连接');
                            })
                          }
                        >
                          停用
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

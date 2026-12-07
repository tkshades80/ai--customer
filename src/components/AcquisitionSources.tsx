import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Globe2, Ship, Store, BookOpen, Layers } from 'lucide-react';
import { DirectoryImport } from './DirectoryImport';
import { labels, type Source, type Config } from '../domain/acquisition-sources';
import './acquisition-sources.css';
const icons = { web: Globe2, customs: Ship, fair: Store, directory: BookOpen };
export type PickerProps = {
  config: Config;
  update: (v: Config) => void;
  settingsState: object;
  pending: (s: Source, b: boolean) => void;
};
export function AcquisitionSources({
  settingsState,
  config,
  update,
  connected = false,
  connectionStatus = '服务未接入',
  customsPreview,
  canImport = false,
  liveCustoms = false,
  pending,
}: PickerProps & {
  connected?: boolean;
  connectionStatus?: string;
  customsPreview?: ReactNode;
  canImport?: boolean;
  liveCustoms?: boolean;
}) {
  const q = config.query;
  const patch = (p: Partial<Config['query']>) => update({ ...config, query: { ...q, ...p } });
  return (
    <section className="panel acq-config-section src-box">
      <header>
        <span className="acq-step-number">
          <Layers size={18} />
        </span>
        <div>
          <h2>获客来源</h2>
          <p>
            {canImport
              ? '可多选，结果合并至同一份客户名单'
              : liveCustoms
                ? '官网用于自动获客，海关记录可单独查询，名录可预览文件。'
                : '官网获客可直接运行。其他来源可查看查询条件或预览文件。'}
          </p>
        </div>
      </header>
      <div className="src-options">
        {(Object.keys(labels) as Source[]).map((s) => {
          const Icon = icons[s],
            checked = config.sources.includes(s);
          return (
            <label key={s} className={checked ? 'selected' : ''}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => {
                  pending(s, false);
                  update({
                    ...config,
                    sources: checked
                      ? config.sources.filter((v) => v !== s)
                      : [...config.sources, s],
                  });
                }}
              />
              <Icon size={16} />
              {labels[s]}
            </label>
          );
        })}
      </div>
      {config.sources.includes('customs') && (
        <section className="src-sub">
          <h3>
            <Ship size={16} />
            海关查询
          </h3>
          <div className="customs-status">
            <span>{connectionStatus}</span>
            <Link className="btn secondary" to="/settings?tab=customs" state={settingsState}>
              {connected
                ? '管理海关连接'
                : canImport || liveCustoms
                  ? '配置海关连接'
                  : '查看海关连接'}
            </Link>
          </div>
          <div className="src-segments">
            {(['product', 'exporter'] as const).map((m) => (
              <button
                type="button"
                key={m}
                aria-pressed={q.mode === m}
                onClick={() => {
                  if (q.mode !== m) patch({ mode: m, term: '' });
                }}
              >
                {m === 'product' ? '按产品查' : '按出口商查'}
              </button>
            ))}
          </div>
          <div className="src-fields">
            <label>
              {q.mode === 'product' ? '货品关键词' : '出口商名称'}
              <input
                maxLength={160}
                value={q.term}
                onChange={(e) => patch({ term: e.target.value })}
              />
            </label>
            <label>
              起始日期
              <input
                type="date"
                value={q.start}
                onChange={(e) => patch({ start: e.target.value })}
              />
            </label>
            <label>
              结束日期
              <input type="date" value={q.end} onChange={(e) => patch({ end: e.target.value })} />
            </label>
          </div>
          {customsPreview ?? (!liveCustoms && <p>海关服务尚未接入，暂不可查询提单。</p>)}
        </section>
      )}
      {(['fair', 'directory'] as const)
        .filter((s) => config.sources.includes(s))
        .map((s) => (
          <DirectoryImport
            key={s}
            source={s}
            canImport={canImport}
            entries={config[s]}
            onChange={(rows) => update({ ...config, [s]: rows })}
            onPending={(b) => pending(s, b)}
          />
        ))}
    </section>
  );
}

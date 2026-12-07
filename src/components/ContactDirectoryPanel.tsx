import { useEffect, useState, type FormEvent } from 'react';
import { HunterResearchModal } from './HunterResearchModal';
import { Plus, RefreshCw } from 'lucide-react';
import { formatBeijingTime } from '../domain/date-time.mjs';
import {
  contactDirectory,
  type Channel,
  type ChannelType,
  type ContactOwner,
  type Directory,
} from '../services/contactDirectory';
import type { Prospect } from '../services/leadLibrary';
import { ContactPanel } from './ContactPanel';
import './ContactDirectory.css';

const fields = [
  ['email', '邮箱', 'email', 'name@company.com'],
  ['phone', '电话', 'tel', '含国家区号的电话号码'],
  ['whatsapp', 'WhatsApp', 'text', '国际号码或 wa.me 链接'],
  ['linkedin', '领英', 'url', 'https://www.linkedin.com/in/…'],
] as const;

const blankChannel = (type: ChannelType): Channel => ({
  type,
  value: '',
  purpose: 'unknown',
  note: '',
  source_url: '',
  quote: '',
});

function ContactEditor({
  owner,
  busy,
  onCancel,
  onSave,
}: {
  owner: ContactOwner;
  busy: boolean;
  onCancel: () => void;
  onSave: (owner: ContactOwner) => void;
}) {
  const [error, setError] = useState('');
  const inputs = fields.flatMap(([type, label, inputType, placeholder]) => {
    const saved = owner.channels.filter((channel) => channel.type === type);
    return (saved.length ? saved : [blankChannel(type)]).map((channel, i) => ({
      channel,
      label: i ? label + ' ' + (i + 1) : label,
      inputType,
      placeholder,
    }));
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (key: string) => String(form.get(key) || '').trim();
    const channels = inputs.flatMap(({ channel, label }) => {
      const value = read(label);
      if (!value) return [];
      return [value === channel.value ? channel : { ...blankChannel(channel.type), value }];
    });
    if (!read('name')) return setError('请填写名字');
    if (!channels.length) return setError('请至少填写一种联系方式');
    setError('');
    // Retain the original evidence. The server rechecks it against the edited identity.
    onSave({ ...owner, name: read('name'), title: read('title'), channels });
  }
  return (
    <form className="contact-editor" onSubmit={submit}>
      <h3>{owner.id ? '编辑联系方式' : '新增联系方式'}</h3>
      <div className="directory-fields">
        <label>
          名字
          <input name="name" autoFocus required maxLength={200} defaultValue={owner.name} />
        </label>
        <label>
          职位
          <input name="title" maxLength={200} defaultValue={owner.title} />
        </label>
        {inputs.map(({ channel, label, inputType, placeholder }) => (
          <label key={label}>
            {label}
            <input
              type={inputType}
              name={label}
              placeholder={placeholder}
              maxLength={320}
              defaultValue={channel.value}
            />
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="directory-error">
          {error}
        </p>
      )}
      <div className="directory-actions">
        <button type="button" className="btn secondary" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? '正在保存…' : '确认已核实并保存'}
        </button>
      </div>
    </form>
  );
}

export function ContactDirectoryPanel({
  lead,
  originalLoading,
  scope,
}: {
  lead: Prospect;
  originalLoading?: boolean;
  scope?: string;
}) {
  const [directory, setDirectory] = useState<Directory>();
  const [researching, setResearching] = useState(false);
  const [editor, setEditor] = useState<ContactOwner>();
  const [busy, setBusy] = useState<'reading' | 'reviewing' | 'saving' | ''>('reading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function run(action: 'reading' | 'reviewing' | 'saving', work: () => Promise<Directory>) {
    setBusy(action);
    setError('');
    setNotice('');
    try {
      const result = await work();
      setDirectory(result);
      setEditor(undefined);
      if (action === 'saving') setNotice('联系方式已保存');
      if (action === 'reviewing')
        setNotice(result.review?.pages.some((p) => p.live) ? '已复核官网' : '已使用留存页面复核');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  }
  function refresh() {
    void run('reading', () => contactDirectory.get(lead.id));
  }
  useEffect(refresh, [lead.id]);
  function edit(owner: ContactOwner) {
    setError('');
    setNotice('');
    setEditor(owner);
  }
  const changed = directory?.former_website !== undefined;
  const review = directory?.review;
  const live = review?.pages.filter((page) => page.live).length || 0;
  return (
    <div className="contact-directory">
      {researching && (
        <HunterResearchModal
          ids={[lead.id]}
          customer={lead.id}
          scope={scope}
          onClose={() => setResearching(false)}
          onConfirmed={refresh}
        />
      )}
      {error && (
        <div role="alert" className="directory-error">
          {error}{' '}
          <button type="button" className="text-link" onClick={refresh}>
            重新读取
          </button>
        </div>
      )}
      {editor && directory ? (
        <ContactEditor
          owner={editor}
          busy={!!busy}
          onCancel={() => {
            setEditor(undefined);
            setError('');
          }}
          onSave={(owner) =>
            void run('saving', () => contactDirectory.save(lead.id, directory.revision, owner))
          }
        />
      ) : (
        <>
          <div className="contact-tools">
            <div>
              {busy === 'reading' || originalLoading ? (
                <span role="status">正在读取联系方式…</span>
              ) : changed ? (
                '官网已变更，请重新复核。'
              ) : (
                <>
                  {notice && <span role="status">{notice}</span>}
                  {review && (
                    <details className="contact-review">
                      <summary>
                        {live ? '官网复核' : '留存页面复核'} ·{' '}
                        {formatBeijingTime(review.reviewed_at).replace(/（北京时间）$/, '')}
                      </summary>
                      北京时间 · {live} 个实时页面，{review.pages.length - live} 个留存页面
                    </details>
                  )}
                </>
              )}
            </div>
            <div className="contact-buttons">
              <button type="button" className="btn secondary" onClick={() => setResearching(true)}>
                查找联系人
              </button>
              <button
                type="button"
                className="btn secondary"
                disabled={!directory || !!busy}
                onClick={() => void run('reviewing', () => contactDirectory.review(lead.id))}
              >
                <RefreshCw size={15} className={busy === 'reviewing' ? 'spin' : undefined} />
                {busy === 'reviewing' ? '正在复核…' : '复核官网'}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!directory || !!busy || changed}
                onClick={() =>
                  edit({
                    kind: 'person',
                    name: '',
                    title: '',
                    department: '',
                    role: 'unknown',
                    source_url: '',
                    quote: '',
                    channels: [],
                  })
                }
              >
                <Plus size={16} />
                新增联系方式
              </button>
            </div>
          </div>
          {!originalLoading && directory && (
            <ContactPanel
              lead={lead}
              directory={directory}
              onEdit={!busy && !changed ? edit : undefined}
            />
          )}
        </>
      )}
    </div>
  );
}

import { useState } from 'react';
import { channelTypes, contactPurposes, contactRoles } from '../domain/contact-directory.mjs';
import { formatBeijingTime } from '../domain/date-time.mjs';
import {
  contactDirectory,
  type ContactChange,
  type ContactPreview,
  type PendingBatch,
} from '../services/contactDirectory';
import { ContactSource } from './ContactPanel';
import { Modal } from './ui';

const statuses: Record<ContactChange['status'], string> = {
  new_owner: '新增联系人或部门',
  new_channel: '补充渠道',
  supplement: '补充核实信息',
  duplicate: '重复项',
  conflict: '冲突待核实',
  unmatched: '无法匹配',
  invalid: '格式有误',
  no_result: '查无结果',
  insufficient_evidence: '证据不足',
};

export function ChangeList({ entries }: { entries: ContactChange[] }) {
  return (
    <ul className="directory-changes">
      {entries.map((entry, index) => (
        <li key={index}>
          <div className="directory-change-heading">
            <strong>{statuses[entry.status]}</strong>
            <span>
              {[entry.company_name || entry.customer_id, entry.name, entry.title]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          <p>
            {[
              entry.value
                ? `${entry.type ? channelTypes[entry.type] || entry.type : ''} ${entry.value}`
                : '',
              entry.role ? contactRoles[entry.role] : '',
              entry.purpose ? contactPurposes[entry.purpose] : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {entry.reason && (
            <p className="muted">
              第 {entry.row} 条　{entry.reason}
            </p>
          )}
          {entry.channel_note && <p>{entry.channel_note}</p>}
          <ContactSource url={entry.source_url} quote={entry.quote} label="任职或职责来源" />
          <ContactSource
            url={entry.channel_source_url}
            quote={entry.channel_quote}
            label="渠道归属来源"
          />
        </li>
      ))}
    </ul>
  );
}

export function ContactTransfer({ onClose }: { onClose: () => void }) {
  const [filename, setFilename] = useState('');
  const [file, setFile] = useState<unknown>();
  const [preview, setPreview] = useState<ContactPreview>();
  const [history, setHistory] = useState<PendingBatch[]>();
  const [moreHistory, setMoreHistory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function loadFile(selectedFile: File) {
    setFilename(selectedFile.name);
    setFile(undefined);
    setPreview(undefined);
    if (selectedFile.size > 1024 * 1024) throw new Error('JSON 文件不能超过 1 MB');
    let data;
    try {
      data = JSON.parse((await selectedFile.text()).replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('无法读取文件，请上传 UTF-8 编码的 JSON');
    }
    setFile(data);
    setPreview(await contactDirectory.preview(data));
  }

  async function confirm() {
    if (!preview || file === undefined) return;
    const confirmed = await contactDirectory.confirm(file, preview.token);
    setPreview(confirmed);
    setHistory(undefined);
    setMessage(
      `已确认回填，${confirmed.mergeable} 项已合并。冲突和证据不足项可在待核实记录中查看。`,
    );
  }

  async function loadHistory(append = false) {
    const loaded = await contactDirectory.pending(append ? history?.length || 0 : 0);
    setMoreHistory(loaded.length > 20);
    setHistory([...(append ? history || [] : []), ...loaded.slice(0, 20)]);
  }
  const entries = preview?.entries || [];
  const tally = Object.entries(statuses).flatMap(([value, label]) => {
    const count = entries.filter((entry) => entry.status === value).length;
    return count ? [`${label} ${count}`] : [];
  });
  return (
    <Modal title="预览并回填联系人" wide onClose={onClose}>
      <div className="directory-transfer">
        <label className="directory-upload">
          上传 AI 返回的 JSON
          <input
            type="file"
            accept="application/json,.json"
            disabled={busy}
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = '';
              if (chosen) void run(() => loadFile(chosen));
            }}
          />
        </label>
        {filename && <p className="muted">已选择 {filename}</p>}
        {busy && (
          <p className="muted" role="status">
            正在处理批次…
          </p>
        )}
        {preview && (
          <section className="directory-pending" aria-label="整批变更预览">
            <h3>{preview.confirmed_at ? '批次已确认' : '整批变更预览'}</h3>
            <p aria-live="polite">{tally.join(' · ')}</p>
            <ChangeList entries={entries} />
            {!preview.confirmed_at && (
              <div className="directory-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() => void run(confirm)}
                >
                  {preview.mergeable ? `确认回填 ${preview.mergeable} 项` : '确认并保存批次记录'}
                </button>
              </div>
            )}
          </section>
        )}
        {file !== undefined && !preview?.confirmed_at && (
          <button
            className="btn secondary"
            type="button"
            disabled={busy}
            onClick={() => void run(async () => setPreview(await contactDirectory.preview(file)))}
          >
            重新生成预览
          </button>
        )}
        <button
          className="btn secondary"
          type="button"
          disabled={busy}
          onClick={() => void run(() => loadHistory())}
        >
          查看待核实记录
        </button>
        {history && (
          <section className="directory-pending" aria-label="待核实记录">
            <h3>待核实记录</h3>
            {!history.length && <p className="muted">暂无待核实记录</p>}
            {history.map((batch) => (
              <details className="directory-archive" key={batch.token}>
                <summary>
                  {formatBeijingTime(batch.created_at)} · {batch.entries.length} 项
                </summary>
                <ChangeList entries={batch.entries} />
              </details>
            ))}
            {moreHistory && (
              <button
                className="btn secondary"
                type="button"
                disabled={busy}
                onClick={() => void run(() => loadHistory(true))}
              >
                加载更早的待核实记录
              </button>
            )}
          </section>
        )}
        {error && (
          <p className="directory-error" role="alert">
            {error}
          </p>
        )}
        {message && (
          <p className="muted" role="status">
            {message}
          </p>
        )}
      </div>
    </Modal>
  );
}

import { useEffect, useState } from 'react';
import { formatBeijingTime } from '../domain/date-time.mjs';
import {
  contactLookup,
  type ContactLookupJob,
  type ContactLookupHistory,
  type ContactPreview,
} from '../services/contactDirectory';
import { ChangeList } from './ContactTransfer';
import { Modal } from './ui';
import './ContactDirectory.css';

const statuses = {
  queued: '等待查询',
  found: '查询完成',
  no_result: '未找到目标联系人',
  skipped: '需先核实公司官网',
  failed: '查询失败',
};
const verification: Record<string, string> = {
  valid: '可投递',
  deliverable: '可投递',
  accept_all: '域名接受所有邮件',
  unknown: '无法确认',
  invalid: '无效',
  undeliverable: '不可投递',
  disposable: '临时邮箱',
};

export function ContactLookupModal({
  ids,
  scope,
  customer,
  onClose,
  onConfirmed,
  initialJobId,
}: {
  ids: string[];
  customer?: string;
  scope?: string;
  onClose: () => void;
  onConfirmed?: () => void;
  initialJobId?: string;
}) {
  const [history, setHistory] = useState<ContactLookupHistory>();
  const [job, setJob] = useState<ContactLookupJob>();
  const [preview, setPreview] = useState<ContactPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = job?.items.some((item) => item.status === 'queued');
  const failures = job?.items.filter((item) => item.status === 'failed').length || 0;
  const resultsAvailable = job?.items.some(
    (item) => item.status === 'found' || item.status === 'no_result',
  );

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void run(async () => {
      setHistory(await contactLookup.history(customer));
      if (initialJobId) show(await contactLookup.detail(initialJobId));
    });
  }, [customer, initialJobId]);
  useEffect(() => {
    if (!pending || !job) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const latest = await contactLookup.detail(job.id);
        if (!active) return;
        setJob(latest);
        setError('');
        if (!latest.items.some((item) => item.status === 'queued')) return;
      } catch (err) {
        if (!active) return;
        setError((err as Error).message);
      }
      timer = setTimeout(check, 1500);
    };
    timer = setTimeout(check, 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [job?.id, pending]);

  function show(result: ContactLookupJob) {
    setJob(result);
    setPreview(result.confirmed);
  }

  return (
    <Modal title="查找联系人" wide onClose={onClose}>
      <div className="directory-transfer">
        {history?.configured === false && (
          <p>
            请先在{' '}
            <a
              className="text-link"
              href="/settings?tab=contact-lookup"
              target="_blank"
              rel="noreferrer"
            >
              API 连接
            </a>{' '}
            配置联系人查询服务。保存后返回这里，点击「重新检查连接」。
          </p>
        )}
        {!history?.configured && (
          <button
            type="button"
            className="btn secondary"
            disabled={busy}
            onClick={() => void run(async () => setHistory(await contactLookup.history(customer)))}
          >
            重新检查连接
          </button>
        )}
        {ids.length > 100 && <p>每批最多查询 100 家，请调整勾选范围。</p>}
        {!job && !ids.length && <p>勾选要查询的客户，或打开下方的查询记录。</p>}
        {!job && ids.length > 0 && (
          <p>查找采购总监、采购负责人和可接洽的高管，结果需确认后才会写入档案。</p>
        )}
        <div className="directory-actions">
          {!job && ids.length > 0 && (
            <button
              type="button"
              className="btn primary"
              disabled={busy || !history?.configured || ids.length > 100}
              onClick={() => void run(async () => show(await contactLookup.submit(ids, scope)))}
            >
              查找 {ids.length} 家客户的联系人
            </button>
          )}
          {job && (
            <button
              type="button"
              className="btn secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setHistory(await contactLookup.history(customer));
                  setJob(undefined);
                  setPreview(undefined);
                })
              }
            >
              返回查询记录
            </button>
          )}
        </div>
        {!job && history && (
          <section className="directory-pending">
            <h3>查询记录</h3>
            {!history.jobs.length && <p>暂无查询记录</p>}
            <ul className="directory-changes">
              {history.jobs.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="text-link"
                    disabled={busy}
                    onClick={() => void run(async () => show(await contactLookup.detail(item.id)))}
                  >
                    {item.companies.join('、')}
                    {item.total > item.companies.length ? ' 等' : ''}
                    {' · '}
                    {item.completed}/{item.total} 家{item.confirmed ? ' · 已确认' : ''}
                  </button>
                  <p className="muted">
                    {formatBeijingTime(item.created_at)} · 服务商 {item.provider}
                    {item.connectionName &&
                      item.connectionName !== item.provider &&
                      ' · ' + item.connectionName}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        )}
        {job && (
          <section className="directory-pending">
            <h3>按公司查看结果</h3>
            <p className="muted">
              服务商 {job.providerName}
              {job.connectionName &&
                job.connectionName !== job.providerName &&
                ' · ' + job.connectionName}
            </p>
            <p role="status">
              {job.items.filter((item) => item.status !== 'queued').length}/{job.items.length}{' '}
              家已处理
            </p>
            <ul className="directory-changes">
              {job.items.map((item) => (
                <li key={item.id}>
                  <strong>{item.name}</strong> · {statuses[item.status]}
                  {item.message && <p className="muted">{item.message}</p>}
                  {item.people?.map((person, index) => (
                    <div key={person.email || person.linkedin || index}>
                      <p>
                        {person.name} · {person.title}
                        {!person.purchasing ? ' · 高管备选' : ''}
                      </p>
                      <p>
                        {person.email
                          ? person.email + ' · ' + (verification[person.verification] || '未验证')
                          : '暂无工作邮箱'}
                        {person.inferred ? ' · 推算邮箱' : ''}
                      </p>
                      {person.phone && <p>电话 {person.phone}</p>}
                      {person.linkedin && (
                        <p>
                          <a href={person.linkedin} target="_blank" rel="noreferrer">
                            LinkedIn
                          </a>
                        </p>
                      )}
                      {person.sources.map((source, index) => (
                        <a key={source} href={source} target="_blank" rel="noreferrer">
                          来源 {index + 1}{' '}
                        </a>
                      ))}
                    </div>
                  ))}
                  {item.whatsapp?.map((channel) => (
                    <p key={channel.url}>
                      <a href={channel.url} target="_blank" rel="noreferrer">
                        {channel.owner || (channel.company ? '公司' : '归属待核实的')} WhatsApp
                      </a>
                      {' · '}
                      <a href={channel.source_url} target="_blank" rel="noreferrer">
                        官网来源
                      </a>
                    </p>
                  ))}
                </li>
              ))}
            </ul>
            <div className="directory-actions">
              {!!failures && !pending && !preview?.confirmed_at && (
                <button
                  type="button"
                  className="btn secondary"
                  disabled={busy}
                  onClick={() => void run(async () => show(await contactLookup.retry(job.id)))}
                >
                  重试失败的 {failures} 家
                </button>
              )}
              {!pending && !preview?.confirmed_at && resultsAvailable && (
                <button
                  type="button"
                  className="btn secondary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => setPreview(await contactLookup.preview(job.id)))
                  }
                >
                  {preview ? '重新生成预览' : '预览联系人变更'}
                </button>
              )}
            </div>
          </section>
        )}
        {job && preview && (
          <section className="directory-pending" aria-label="联系人变更预览">
            <h3>{preview.confirmed_at ? '批次已确认' : '联系人变更预览'}</h3>
            <ChangeList entries={preview.entries} />
            {!preview.confirmed_at && (
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setPreview(await contactLookup.confirm(job.id, preview.token));
                    onConfirmed?.();
                  })
                }
              >
                {preview.mergeable ? `确认回填 ${preview.mergeable} 项` : '确认并保存待核实记录'}
              </button>
            )}
          </section>
        )}
        {error && (
          <p className="directory-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

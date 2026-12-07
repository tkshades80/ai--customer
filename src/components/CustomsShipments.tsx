import { useEffect, useState } from 'react';
import { countryFor } from '../domain/country-catalog';
import type { Config } from '../domain/acquisition-sources';
import { customsApi, type CustomsConnection, type ShipmentPage } from '../services/acquisition';
import { AcquisitionSources, type PickerProps } from './AcquisitionSources';

export function LiveSourceOptions(
  props: PickerProps & { countries: string[]; customsSettingsOpen: boolean },
) {
  const selected = props.config.sources.includes('customs');
  const [connection, setConnection] = useState<CustomsConnection | null>();
  const [error, setError] = useState('');
  function load() {
    setError('');
    void customsApi
      .get()
      .then(({ connection }) => setConnection(connection))
      .catch((e: Error) => setError(e.message));
  }
  useEffect(() => {
    if (selected && !props.customsSettingsOpen) load();
  }, [selected, props.customsSettingsOpen]);
  const status = connection?.status;
  const connectionStatus = error
    ? '海关连接读取失败'
    : connection === undefined
      ? '正在读取海关连接…'
      : status === 'connected'
        ? '已连接'
        : status === 'saved'
          ? '已保存 · 待测试'
          : status === 'failed'
            ? '连接测试失败'
            : '未配置海关连接';
  return (
    <AcquisitionSources
      {...props}
      connected={status === 'connected'}
      connectionStatus={connectionStatus}
      liveCustoms
      customsPreview={
        error ? (
          <p role="alert">
            {error}{' '}
            <button type="button" className="btn secondary" onClick={load}>
              重新读取
            </button>
          </p>
        ) : connection?.status === 'connected' ? (
          <CustomsShipments
            key={connection.revision}
            connection={connection}
            query={props.config.query}
            countries={props.countries}
          />
        ) : null
      }
    />
  );
}

function CustomsShipments({
  connection,
  query,
  countries,
}: {
  connection: CustomsConnection;
  query: Config['query'];
  countries: string[];
}) {
  const [market, setMarket] = useState('');
  const options = countries.filter((country) => countryFor(country));
  const country = options.length === 1 ? options[0] : options.includes(market) ? market : '';
  const [response, setResponse] = useState<{ key: string; page: number; results: ShipmentPage }>();
  const [error, setError] = useState<{ key: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify([country, query]);
  const visible = response?.key === key ? response : undefined;
  const valid =
    !!country &&
    !!query.term.trim() &&
    !!query.start &&
    !!query.end &&
    query.end >= query.start &&
    Date.parse(query.end) - Date.parse(query.start) <= 366 * 86400000;
  async function search(page: number) {
    if (!valid || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const results = await customsApi.shipments(query, country, connection.revision, page);
      setResponse({ key, page, results });
    } catch (e) {
      setError({ key, message: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {options.length > 1 && (
        <div className="src-fields">
          <label>
            海关查询国家
            <select value={country} onChange={(e) => setMarket(e.target.value)}>
              <option value="">请选择一个国家</option>
              {options.map((item) => (
                <option key={item} value={item}>
                  {countryFor(item)?.zh}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <p>
        {!country
          ? '请在目标客户中选择具体国家。'
          : `查询市场：${countryFor(country)?.zh || country}。`}
        填写关键词和起止日期，日期范围最多 12 个月。每次查询最多返回 20 条，可能消耗服务商额度。
      </p>
      <div className="src-actions">
        <button
          type="button"
          className="btn secondary"
          disabled={!valid || busy}
          onClick={() => void search(1)}
        >
          {busy ? '查询中…' : '查询提单'}
        </button>
      </div>
      {error?.key === key && (
        <p className="error-message" role="alert">
          {error.message}
        </p>
      )}
      {visible && (
        <section className="src-preview" aria-label="提单查询结果">
          <p role="status">
            第 {visible.page} 页，共返回 {visible.results.records.length} 条提单。
          </p>
          {visible.results.records.length ? (
            <div className="src-table-wrap" tabIndex={0} role="region" aria-label="提单明细">
              <table>
                <thead>
                  <tr>
                    <th>提单号</th>
                    <th>日期</th>
                    <th>收货方</th>
                    <th>出口商</th>
                    <th>货物</th>
                    <th>HS 编码</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.results.records.map((row, index) => (
                    <tr key={index}>
                      <td>{row.billNumber || '—'}</td>
                      <td>{row.date || '—'}</td>
                      <td>{row.buyer || '—'}</td>
                      <td>{row.exporter || '—'}</td>
                      <td>{row.description || '—'}</td>
                      <td>{row.hsCode || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p>这一页没有匹配的提单。</p>
          )}
          {visible.results.hasMore && (
            <button
              type="button"
              className="btn secondary"
              disabled={busy}
              onClick={() => void search(visible.page + 1)}
            >
              查询下一页
            </button>
          )}
        </section>
      )}
    </>
  );
}

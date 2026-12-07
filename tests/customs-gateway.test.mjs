import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withApp } from './helpers/http.mjs';

const settings = '/api/v1/connections/customs';
const shipments = '/api/v1/acquisition/customs/shipments';
const window = { start: '2026-04-01', end: '2026-05-01', page: 1 };
const usQuery = { ...window, mode: 'product', term: 'curtain', country: 'United States' };
const gbQuery = { ...window, mode: 'exporter', term: 'Lumen', country: 'United Kingdom' };

async function call(base, path, method = 'GET', body, status = 200) {
  const response = await fetch(base + path, {
    method,
    ...(body && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

test('海关连接从应用入口保存、检测、切换并按实际适配协议查询提单', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'shadeflow-customs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gatewayUrl = 'https://trade-gateway.example/shipping-records';
  const env = {
    CONNECTIONS_PATH: join(directory, 'connections.json'),
    CUSTOMS_GATEWAY_URL: gatewayUrl,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const query = JSON.parse(init.body);
    calls.push({ url, query, headers: init.headers, redirect: init.redirect });
    if (init.headers['api-key'] === 'wrong-test-key') {
      return Response.json({ code: 401, message: 'wrong-test-key' });
    }
    if (query.page_size === 1) {
      return Response.json(
        url === gatewayUrl ? { records: [] } : { code: 200, data: { records: [] } },
      );
    }
    if (url === gatewayUrl) {
      return Response.json({
        records:
          query.exporter_names[0] === 'Lumen'
            ? [
                {
                  id: 'gateway-id',
                  bill_of_lading_number: 'GB-820',
                  date: '2026-04-30',
                  buyer: { name: 'London Importer' },
                  seller: { name: 'Lumen' },
                  import_market: 'GB',
                  description: 'Drapery',
                  hs_code: '6303',
                  raw: { private: 'do-not-send' },
                },
              ]
            : [],
      });
    }
    return Response.json({
      code: 200,
      data: {
        total: 21,
        records: [
          {
            id: 'direct-id',
            bill_of_lading_nbr: 'US-471',
            bydate: 20260408,
            consignee_name: 'Boston Importer',
            shipper_name: 'Daylight',
            country_imp: 'US',
            products: 'Curtain',
            hs_code: 6303,
          },
          { id: 'wrong-market', country_imp: 'CN', bydate: 20260408 },
          { id: 'wrong-date', country_imp: 'US', bydate: 20260330 },
        ],
      },
    });
  };

  let direct;
  await withApp({ env, fetchImpl }, async (base) => {
    assert.deepEqual(
      (await call(base, settings)).providers.map((p) => [p.id, p.available]),
      [
        ['billofladingdata', true],
        ['http', true],
      ],
    );
    await call(base, shipments, 'POST', { ...usQuery, revision: null }, 412);
    let { connection } = await call(base, settings, 'PUT', {
      provider: 'billofladingdata',
      apiKey: 'wrong-test-key',
      revision: null,
    });
    assert.equal(connection.status, 'saved');
    assert.equal(calls.length, 0);
    const failure = await call(
      base,
      settings + '/test',
      'POST',
      { revision: connection.revision },
      502,
    );
    assert.match(failure.error, /拒绝认证/);
    assert.doesNotMatch(failure.error, /wrong-test-key/);
    assert.equal((await call(base, settings)).connection.status, 'failed');
    const fixed = await call(base, settings, 'PUT', {
      provider: 'billofladingdata',
      apiKey: 'bill-service-key',
      revision: connection.revision,
    });
    ({ connection: direct } = await call(base, settings + '/test', 'POST', {
      revision: fixed.connection.revision,
    }));
    assert.equal(direct.status, 'connected');
    assert.doesNotMatch(JSON.stringify(await call(base, settings)), /bill-service-key/);
    assert.equal(calls[1].query.page_size, 1);
    for (const country of ['China', 'HK', 'MO', 'TW', 'worldwide', '']) {
      await call(base, shipments, 'POST', { ...usQuery, country, revision: direct.revision }, 400);
    }
    await call(
      base,
      shipments,
      'POST',
      { ...usQuery, start: '2026-04-31', revision: direct.revision },
      400,
    );
    assert.equal(calls.length, 2);
    const data = await call(base, shipments, 'POST', { ...usQuery, revision: direct.revision });
    assert.deepEqual(data, {
      records: [
        {
          id: 'direct-id',
          billNumber: 'US-471',
          date: '2026-04-08',
          buyer: 'Boston Importer',
          exporter: 'Daylight',
          description: 'Curtain',
          hsCode: '6303',
          market: 'US',
        },
      ],
      hasMore: true,
    });
    assert.deepEqual(calls[2], {
      url: 'https://tradedata.billofladingdata.com/partner-api/shipping-records',
      headers: { 'Content-Type': 'application/json', 'api-key': 'bill-service-key' },
      query: {
        type: 'imp',
        products: ['curtain'],
        import_countries: ['US'],
        page_no: 1,
        page_size: 20,
        date_range: { start_date: window.start, end_date: window.end },
      },
      redirect: 'error',
    });
  });
  await withApp({ env, fetchImpl }, async (base) => {
    assert.deepEqual((await call(base, settings)).connection, direct);
    const configured = await call(base, settings, 'PUT', {
      provider: 'http',
      apiKey: 'other-gateway-key',
      revision: direct.revision,
    });
    const { revision } = configured.connection;
    await call(base, shipments, 'POST', { ...usQuery, revision: direct.revision }, 409);
    await call(base, shipments, 'POST', { ...gbQuery, revision }, 412);
    await call(base, settings + '/test', 'POST', { revision });
    const data = await call(base, shipments, 'POST', { ...gbQuery, revision });
    assert.deepEqual(
      data.records.map(({ billNumber, buyer, market }) => [billNumber, buyer, market]),
      [['GB-820', 'London Importer', 'GB']],
    );
    assert.doesNotMatch(JSON.stringify(data), /do-not-send/);
    assert.deepEqual(calls.at(-1), {
      url: gatewayUrl,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer other-gateway-key' },
      query: {
        exporter_names: ['Lumen'],
        source_markets: ['GB'],
        page_no: 1,
        page_size: 20,
        date_range: { start_date: window.start, end_date: window.end },
      },
      redirect: 'error',
    });
    assert.deepEqual(
      await call(base, shipments, 'POST', { ...gbQuery, term: 'Unmatched', revision }),
      {
        records: [],
        hasMore: false,
      },
    );
  });
  await withApp(
    { env: { ...env, CUSTOMS_GATEWAY_URL: 'http://127.0.0.1:5/' }, fetchImpl },
    async (base) => {
      const value = await call(base, settings);
      assert.equal(value.connection, null);
      assert.equal(value.providers.find(({ id }) => id === 'http').available, false);
      await call(
        base,
        settings,
        'PUT',
        { provider: 'http', apiKey: 'example-key', revision: null },
        400,
      );
    },
  );
});

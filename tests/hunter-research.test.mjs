import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AcquisitionHunterDispatch } from '../server/acquisition-hunter.mjs';
import { contactProviders } from '../server/contact-providers.mjs';
import { ContactResearch } from '../server/contact-research.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { hasNamedProcurementEmail } from '../server/contact-directory.mjs';
import {
  startHunterAcceptance,
  demoKey,
  demoApolloKey,
  demoGatewayKey,
  gatewayBase,
  secondHunterKey,
} from '../scripts/acceptance-hunter.mjs';

test('Hunter 按企业处理结果，失败项可重试，核实后只写入正确档案', async (t) => {
  const app = await startHunterAcceptance();
  t.after(app.close);
  const call = async (path, method = 'GET', data, status = 200) => {
    const res = await fetch(app.url + '/api/v1/' + path, {
      method,
      ...(data === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          }),
    });
    const response = await res.json();
    assert.equal(res.status, status, JSON.stringify(response).slice(0, 3000));
    return response;
  };
  const post = (path, data, status) => call('leads/contact-lookup' + path, 'POST', data, status);
  const settled = async (id) => {
    for (let i = 0; i < 100; i++) {
      const job = await call('leads/contact-lookup/' + id);
      if (job.items.every(({ status }) => status !== 'queued')) return job;
      await delay(20);
    }
    assert.fail('查询没有完成');
  };
  const directory = (id) => call('leads/real/' + id + '/contact-directory');

  assert.equal((await call('leads/contact-lookup')).configured, false);
  const connection = (await call('connections')).contactLookup;
  assert.deepEqual(connection, {
    provider: 'hunter',
    configured: false,
    providers: [
      { value: 'apollo', label: 'Apollo', fields: ['APOLLO_API_KEY'] },
      { value: 'hunter', label: 'Hunter', fields: ['HUNTER_API_KEY'] },
    ],
  });
  await call('connections', 'PUT', { values: { CONTACT_LOOKUP_PROVIDER: 'unknown' } }, 400);
  await post('', { ids: ['harbour'] }, 409);
  await call('connections', 'PUT', { values: { HUNTER_API_KEY: 'bad-secret' } });
  await call('connections/contact-lookup/check', 'POST', undefined, 409);
  await call('connections', 'PUT', {
    values: { CONTACT_LOOKUP_PROVIDER: 'hunter', HUNTER_API_KEY: demoKey },
  });
  const settings = await call('connections');
  assert.doesNotMatch(JSON.stringify(settings), new RegExp(demoKey));
  const account = await call('connections/contact-lookup/check', 'POST');
  assert.equal(account.credits, 50);
  assert.equal(account.provider, 'Hunter');
  await post('', { ids: ['harbour'], scope: 'stale' }, 409);

  const { id } = await post('', { ids: ['harbour', 'cove', 'plain', 'harbour'] }, 202);
  let job = await settled(id);
  assert.deepEqual(
    job.items.map(({ id, status }) => [id, status]),
    [
      ['harbour', 'found'],
      ['cove', 'failed'],
      ['plain', 'no_result'],
    ],
  );
  assert.match(job.items[1].message, /请求受限/);
  await call('connections', 'PUT', { values: { CONTACT_LOOKUP_PROVIDER: 'apollo' } });
  assert.equal((await call('leads/contact-lookup')).configured, false);
  await post('', { ids: ['harbour'] }, 409);
  await call('connections', 'PUT', { values: { APOLLO_API_KEY: 'invalid-apollo-key' } });
  await call('connections/contact-lookup/check', 'POST', undefined, 409);
  await call('connections', 'PUT', { values: { APOLLO_API_KEY: demoApolloKey } });
  assert.equal((await call('connections/contact-lookup/check', 'POST')).provider, 'Apollo');
  assert.doesNotMatch(JSON.stringify(await call('connections')), new RegExp(demoApolloKey));
  await post('/' + id + '/retry', undefined, 202);
  job = await settled(id);
  assert.deepEqual(app.calls, [
    'harbour.example.net',
    'cove.example.net',
    'plain.example.net',
    'cove.example.net',
  ]);
  assert.deepEqual(
    job.items.map(({ people }) => people.map(({ name }) => name)),
    [['Alex Reeves', 'Jamie Clark'], ['Morgan Wilson'], []],
  );
  assert.deepEqual(
    job.items[0].whatsapp.map(({ company, owner, value }) => [company, owner, value]),
    [
      [true, '', '+61293744000'],
      [false, 'Alex Reeves', '+61412345678'],
    ],
  );
  assert.equal((await directory('harbour')).owners.length, 0);

  const preview = await call('leads/contact-lookup/' + id + '/preview');
  assert.equal(preview.mergeable, 4, JSON.stringify(preview));
  assert.deepEqual(
    preview.entries
      .filter(({ status }) => status === 'insufficient_evidence')
      .map(({ name }) => name),
    ['Jamie Clark'],
  );
  await post('/' + id + '/confirm', { token: '0'.repeat(64) }, 409);
  const first = await post('/' + id + '/confirm', { token: preview.token });
  assert.deepEqual(await post('/' + id + '/confirm', { token: preview.token }), first);
  assert.equal((await call('leads/contact-lookup/' + id)).providerName, 'Hunter');
  assert.equal((await call('leads/contact-lookup')).jobs[0].provider, 'Hunter');
  const [harbour, cove, plain] = await Promise.all(['harbour', 'cove', 'plain'].map(directory));
  assert.deepEqual(
    harbour.owners.map(({ name, channels }) => [name, channels.map(({ value }) => value)]),
    [['Alex Reeves', ['alex@harbour.example.net', '+61412345678']]],
  );
  assert.deepEqual(
    harbour.company_whatsapp.map(({ value }) => value),
    ['+61293744000'],
  );
  assert.deepEqual(
    cove.owners.map(({ name, channels }) => [name, channels.map(({ value }) => value)]),
    [['Morgan Wilson', ['morgan@cove.example.net']]],
  );
  assert.deepEqual(plain.owners, []);

  const apollo = await post('', { ids: ['harbour', 'cove', 'plain'] }, 202);
  const switched = await settled(apollo.id);
  assert.equal(switched.providerName, 'Apollo');
  assert.deepEqual(
    switched.items.map(({ people, status }) => [status, people.map(({ email }) => email)]),
    [
      ['found', ['alex@harbour.example.net']],
      ['found', ['morgan@cove.example.net']],
      ['no_result', []],
    ],
  );
  assert.deepEqual(app.apolloCalls, [
    'apollo.io',
    'harbour.example.net',
    'cove.example.net',
    'plain.example.net',
  ]);
  await call('connections', 'PUT', { values: { CONTACT_LOOKUP_PROVIDER: 'hunter' } });
  assert.equal((await call('connections/contact-lookup/check', 'POST')).provider, 'Hunter');
  const single = await post('', { ids: ['cove'] }, 202);
  await settled(single.id);
  const repeated = await call('leads/contact-lookup/' + single.id + '/preview');
  assert.equal(repeated.mergeable, 0);
  assert.deepEqual(
    repeated.entries.map(({ customer_id, status }) => [customer_id, status]),
    [['cove', 'duplicate']],
  );
  assert.deepEqual(
    (await call('leads/contact-lookup?customer=harbour')).jobs.map(({ id }) => id),
    [apollo.id, id],
  );
});

test('获客自动补查只处理本轮符合评级且缺少采购负责人邮箱的新客户', async (t) => {
  const app = await startHunterAcceptance(0, true, true);
  t.after(app.close);
  const root = app.url + '/api/v1/';
  const path = 'acquisition/jobs';
  const payload = {
    country: 'Australia',
    region: '',
    product: 'roller blinds',
    acquisition_channel: 'web',
    search_query: 'roller blinds Australia',
    target_count: 5,
  };
  const start = async (hunter_grades, status, key) => {
    const response = await fetch(root + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ ...payload, hunter_grades }),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const scheduleReply = await fetch(root + 'acquisition/schedules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'hunter-automatic-schedule' },
    body: JSON.stringify({
      name: '评级范围验收',
      input: { ...payload, hunter_grades: ['C', 'B'] },
      timing: { repeat: 'once', startDate: '2090-01-01', times: ['09:00'] },
    }),
  });
  const schedule = await scheduleReply.json();
  assert.equal(scheduleReply.status, 201, JSON.stringify(schedule));
  assert.deepEqual(schedule.input.hunter_grades, ['B', 'C']);

  await start(['D'], 400, 'invalid-hunter-grade');
  const { id } = await start(['A', 'A'], 202, 'hunter-automatic');
  let job;
  for (let i = 0; i < 100; i++) {
    job = await (await fetch(root + path + '/' + id)).json();
    if (
      job.status === 'completed' &&
      job.rows.some(({ contactLookup }) => contactLookup?.status === 'found') &&
      !job.rows.some(({ contactLookup }) => contactLookup?.status === 'queued')
    )
      break;
    await delay(50);
  }
  assert.equal(job.status, 'completed', JSON.stringify(job).slice(0, 1500));
  assert.equal(job.inserted, 5);
  assert.deepEqual(job.input.hunter_grades, ['A']);
  const byDomain = new Map(job.rows.map((row) => [row.domain, row.contactLookup]));
  for (const [domain, status] of [
    ['harbour.example.net', 'found'],
    ['cove.example.net', 'skipped'],
    ['plain.example.net', 'no_result'],
    ['summit.example.net', 'skipped'],
    ['willow.example.net', 'failed'],
    ['existing.example.net', 'skipped'],
  ])
    assert.equal(byDomain.get(domain)?.status, status, JSON.stringify([...byDomain]));
  assert.equal(byDomain.get('harbour.example.net').provider, 'Hunter');
  assert.equal(byDomain.get('plain.example.net').provider, 'Hunter');
  assert.equal(byDomain.get('willow.example.net').provider, 'Hunter');
  for (const domain of ['cove.example.net', 'summit.example.net', 'existing.example.net'])
    assert.equal(byDomain.get(domain).provider, undefined);
  assert.match(byDomain.get('cove.example.net').message, /已有.*采购负责人/);
  assert.match(byDomain.get('summit.example.net').message, /评级/);
  assert.match(byDomain.get('willow.example.net').message, /额度/);
  assert.deepEqual(app.calls, ['harbour.example.net', 'plain.example.net', 'willow.example.net']);
  assert.equal((await start(['A'], 202, 'hunter-automatic')).id, id);
  const candidate = await (
    await fetch(root + 'leads/contact-lookup/' + byDomain.get('harbour.example.net').jobId)
  ).json();
  assert.equal(candidate.items[0].people[0].name, 'Alex Reeves');
  const contacts = await (await fetch(root + 'leads/real/harbour/contact-directory')).json();
  assert.deepEqual(contacts.owners, []);
  assert.deepEqual(app.calls, ['harbour.example.net', 'plain.example.net', 'willow.example.net']);
  const cleared = await fetch(root + 'connections', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: {}, clear: ['HUNTER_API_KEY'] }),
  });
  assert.equal(cleared.status, 200);
  const historical = await (await fetch(root + path + '/' + id)).json();
  assert.equal(
    historical.rows.find(({ domain }) => domain === 'harbour.example.net').contactLookup.provider,
    'Hunter',
  );
  assert.deepEqual(app.calls, ['harbour.example.net', 'plain.example.net', 'willow.example.net']);
});

test('采购负责人须有能用于邮件首触达的具名工作邮箱', () => {
  const lead = { website: 'https://example.net/', market: 'Australia' };
  const base = { kind: 'person', name: 'Sam Reed', title: 'Procurement Director', role: 'unknown' };
  const email = { type: 'email', value: 'sam@example.net', purpose: 'unknown', confirmed: true };
  assert.equal(hasNamedProcurementEmail(lead, [{ ...base, channels: [email] }]), true);
  for (const channels of [
    [],
    [{ ...email, value: 'sales@example.net' }],
    [{ ...email, type: 'phone', value: '+61 2 5550 1200' }],
    [{ ...email, type: 'whatsapp', value: '+61 2 5550 1200' }],
    [{ ...email, confirmed: false }],
  ])
    assert.equal(hasNamedProcurementEmail(lead, [{ ...base, channels }]), false);
  assert.equal(
    hasNamedProcurementEmail(
      { ...lead, emailChecks: [{ value: email.value, status: 'mismatch' }] },
      [{ ...base, channels: [email] }],
    ),
    false,
  );
});

test('已排队的联系人查询沿用原服务商，旧记录仍显示来源', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE lead_contact_directory(scope TEXT, record_id TEXT, data TEXT)');
  const calls = [];
  contactProviders.fixture = {
    label: '测试服务',
    configured: () => true,
    search: async (_env, { domain }) => {
      calls.push(domain);
      return [];
    },
  };
  t.after(() => {
    delete contactProviders.fixture;
    db.close();
  });
  let selected = 'fixture';
  let maintenance = true;
  const manager = new ContactResearch(
    {
      db,
      scope: 'local',
      localDetail: (id) => ({ lead: { id, name: 'Test Firm', website: 'https://example.net/' } }),
    },
    {
      getEnv: () => ({ CONTACT_LOOKUP_PROVIDER: selected }),
      isMaintaining: () => maintenance,
      reviewWebsite: async () => ({}),
    },
  );
  const { id } = manager.submit(['firm']);
  selected = 'hunter';
  maintenance = false;
  manager.wake();
  await manager.running;
  contactProviders.fixture.label = '更名后的测试服务';
  assert.deepEqual(calls, ['example.net']);
  assert.equal(manager.get(id).providerName, '测试服务');
  assert.equal(manager.summaries([id]).get(id).provider, '测试服务');
  assert.equal(manager.list()[0].provider, '测试服务');

  manager.write({ id: 'legacy', created_at: '2026-01-01', items: [{ status: 'no_result' }] });
  manager.write({ id: 'legacy-skipped', created_at: '2026-01-02', items: [{ status: 'skipped' }] });
  assert.equal(manager.get('legacy').providerName, 'Hunter');
  const history = manager.summaries(['legacy', 'legacy-skipped']);
  assert.equal(history.get('legacy').provider, 'Hunter');
  assert.equal(history.get('legacy-skipped').provider, undefined);
});

test('多连接按账户锁定，兼容 HTTP 通过统一查询，停用只影响新查询', async (t) => {
  const app = await startHunterAcceptance();
  t.after(app.close);
  const root = app.url + '/api/v1/';
  const config = 'connections/contact-lookup';
  const jobs = 'leads/contact-lookup';
  async function call(path, body, status = 200, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(root + path, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function settled(id) {
    for (let count = 0; count < 150; count++) {
      const job = await call(jobs + '/' + id);
      if (job.items.every(({ status }) => status !== 'queued')) return job;
      await delay(25);
    }
    assert.fail('联系人任务未完成');
  }
  const add = async (provider, name, apiKey, baseUrl) => {
    const result = await call(config, { action: 'add', provider, name, apiKey, baseUrl });
    assert.ok(!JSON.stringify(result).includes(apiKey));
    return result.connections.find((connection) => connection.name === name).id;
  };
  const set = (action, id) => call(config, { action, id });
  const start = (ids) => call(jobs, { ids }, 202);
  await call(
    config,
    {
      action: 'add',
      provider: 'http',
      name: '本机',
      apiKey: demoGatewayKey,
      baseUrl: 'https://127.0.0.1',
    },
    400,
  );

  const first = await add('hunter', 'Hunter 一组', demoKey);
  const second = await add('hunter', 'Hunter 二组', secondHunterKey);
  const gateway = await add('http', '验收网关', demoGatewayKey, gatewayBase);
  assert.equal(
    (await call(config + '/check?id=' + gateway, undefined, 200, 'POST')).provider,
    '兼容 HTTP',
  );
  await set('activate', first);
  const old = await start(['cove']);
  await set('activate', second);
  assert.equal((await settled(old.id)).items[0].status, 'failed');
  await set('disable', first);
  await call(jobs + '/' + old.id + '/retry', undefined, 202, 'POST');
  const retried = await settled(old.id);
  assert.equal(retried.connectionName, 'Hunter 一组');
  assert.equal(retried.items[0].status, 'found');
  const afterSwitch = await settled((await start(['harbour'])).id);
  assert.equal(afterSwitch.connectionName, 'Hunter 二组');
  assert.deepEqual(app.hunterKeys, [demoKey, demoKey, secondHunterKey]);

  await set('activate', gateway);
  const batch = await settled((await start(['harbour', 'cove', 'plain'])).id);
  assert.equal(batch.connectionName, '验收网关');
  assert.deepEqual(
    batch.items.map(({ status, people }) => [status, people.map(({ email }) => email)]),
    [
      ['found', ['alex@harbour.example.net']],
      ['found', ['morgan@cove.example.net']],
      ['no_result', []],
    ],
  );
  assert.deepEqual(app.gatewayCalls, [
    'harbour.example.net',
    'cove.example.net',
    'plain.example.net',
  ]);
  await set('disable', gateway);
  assert.equal((await call(config)).activeId, null);
  await call(jobs, { ids: ['cove'] }, 409);
});

test('获客补查在入库时记录连接，等待派发期间切换连接不会改写原选择', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE acquisition_hunter_dispatch(
      scope TEXT NOT NULL, acquisition_id TEXT NOT NULL, record_id TEXT NOT NULL,
      hunter_id TEXT NOT NULL, domain TEXT NOT NULL, state TEXT NOT NULL, message TEXT,
      PRIMARY KEY(scope,acquisition_id,record_id)
    )`);
    const queue = new AcquisitionHunterDispatch(db, 'local');
    let active = 'original-account';
    queue.capture(
      { id: 'run', input: { hunter_grades: ['A'] } },
      {
        result: 'inserted',
        record_id: 'firm',
        domain: 'example.net',
        handoff: { identity_verified: true },
        assessment: { grade: 'A' },
      },
      () => active,
    );
    active = 'other-account';
    const used = [];
    queue.dispatch((item) => {
      used.push(item.connection_id);
    });
    assert.deepEqual(used, ['original-account']);
    assert.equal(queue.forJob('run')[0].state, 'queued');
  } finally {
    db.close();
  }
});

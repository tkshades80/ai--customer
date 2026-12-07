import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { hasNamedProcurementEmail } from '../server/contact-directory.mjs';
import { startHunterAcceptance, demoKey } from '../scripts/acceptance-hunter.mjs';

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
  const post = (path, data, status) => call('leads/hunter' + path, 'POST', data, status);
  const settled = async (id) => {
    for (let i = 0; i < 100; i++) {
      const job = await call('leads/hunter/' + id);
      if (job.items.every(({ status }) => status !== 'queued')) return job;
      await delay(20);
    }
    assert.fail('查询没有完成');
  };
  const directory = (id) => call('leads/real/' + id + '/contact-directory');

  assert.equal((await call('leads/hunter')).configured, false);
  await post('', { ids: ['harbour'] }, 409);
  await call('connections', 'PUT', { values: { HUNTER_API_KEY: 'bad-secret' } });
  await call('connections/hunter/check', 'POST', undefined, 409);
  await call('connections', 'PUT', { values: { HUNTER_API_KEY: demoKey } });
  const settings = await call('connections');
  assert.doesNotMatch(JSON.stringify(settings), new RegExp(demoKey));
  assert.equal((await call('connections/hunter/check', 'POST')).credits, 50);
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

  const preview = await call('leads/hunter/' + id + '/preview');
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

  const single = await post('', { ids: ['cove'] }, 202);
  await settled(single.id);
  const repeated = await call('leads/hunter/' + single.id + '/preview');
  assert.equal(repeated.mergeable, 0);
  assert.deepEqual(
    repeated.entries.map(({ customer_id, status }) => [customer_id, status]),
    [['cove', 'duplicate']],
  );
  assert.deepEqual(
    (await call('leads/hunter?customer=harbour')).jobs.map(({ id }) => id),
    [id],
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
      job.rows.some(({ hunter }) => hunter?.status === 'found') &&
      !job.rows.some(({ hunter }) => hunter?.status === 'queued')
    )
      break;
    await delay(50);
  }
  assert.equal(job.status, 'completed', JSON.stringify(job).slice(0, 1500));
  assert.equal(job.inserted, 5);
  assert.deepEqual(job.input.hunter_grades, ['A']);
  const byDomain = new Map(job.rows.map((row) => [row.domain, row.hunter]));
  for (const [domain, status] of [
    ['harbour.example.net', 'found'],
    ['cove.example.net', 'skipped'],
    ['plain.example.net', 'no_result'],
    ['summit.example.net', 'skipped'],
    ['willow.example.net', 'failed'],
    ['existing.example.net', 'skipped'],
  ])
    assert.equal(byDomain.get(domain)?.status, status, JSON.stringify([...byDomain]));
  assert.match(byDomain.get('cove.example.net').message, /已有.*采购负责人/);
  assert.match(byDomain.get('summit.example.net').message, /评级/);
  assert.match(byDomain.get('willow.example.net').message, /额度/);
  assert.deepEqual(app.calls, ['harbour.example.net', 'plain.example.net', 'willow.example.net']);
  assert.equal((await start(['A'], 202, 'hunter-automatic')).id, id);
  const candidate = await (
    await fetch(root + 'leads/hunter/' + byDomain.get('harbour.example.net').jobId)
  ).json();
  assert.equal(candidate.items[0].people[0].name, 'Alex Reeves');
  const contacts = await (await fetch(root + 'leads/real/harbour/contact-directory')).json();
  assert.deepEqual(contacts.owners, []);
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

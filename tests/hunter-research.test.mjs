import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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

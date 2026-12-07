import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createApp } from '../../server/app.mjs';
import { LeadLibrary } from '../../server/lead-library.mjs';
import { BatchJobs } from '../../server/batch-jobs.mjs';
import { OutreachService } from '../../server/outreach-service.mjs';
import { isMailReturnCallback } from '../../server/mail-return-flow.mjs';
import { signalUrls, trackingEnv } from './mail-return-fixture.mjs';
import { tradeIntakeFixtures, tradeOcrFixture } from './trade-intake-fixtures.mjs';
import { createSeller, tradeCustomers, tradeRoot, tradeUsers } from './trade-document-fixture.mjs';

const fail = () => {
  throw new Error('隔离验收禁止连接外部服务');
};
const local = '127.0.0.1';
const listen = (server, port) =>
  new Promise((resolve, reject) => server.listen(port, local, resolve).once('error', reject));
const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const close = (server) => new Promise((resolve) => server.close(resolve));
const now = Date.now();
const at = (hours) => new Date(now + hours * 3_600_000).toISOString();

export async function startIssue146Preview(options = {}) {
  const path = await mkdtemp(join(tmpdir(), 'shadeflow-issue146-'));
  const token = randomBytes(32).toString('hex');
  const env = {
    LEAD_LIBRARY_DB_PATH: join(path, 'customers.sqlite'),
    BATCH_DB_PATH: join(path, 'acquisition.sqlite'),
    CUSTOMER_BUSINESS_DB_PATH: join(path, 'business.sqlite'),
    OUTREACH_DB_PATH: join(path, 'outreach.sqlite'),
    SCHEDULE_DB_PATH: join(path, 'schedules.sqlite'),
    PRODUCT_KNOWLEDGE_DB_PATH: join(path, 'materials.sqlite'),
    PRODUCT_DB_PATH: join(path, 'products.sqlite'),
    CONNECTIONS_PATH: join(path, 'connections.json'),
    BRANDING_CACHE_PATH: join(path, 'branding'),
    SOCIAL_GATEWAY_TOKEN: token,
    TRADE_DOCUMENT_ADMIN_USERS: 'admin',
    TRADE_DOCUMENT_USERS: 'writer,reader',
    ...(options.tracking !== false && trackingEnv),
    ...options.env,
  };
  const scope = sha(['', '']);
  const leads = new LeadLibrary({
    path: env.LEAD_LIBRARY_DB_PATH,
    scope: sha(['native', '', '', '', '']),
  });
  const customers = tradeCustomers.map((c, index) => ({
    ...c,
    website: 'https://' + c.domain,
    market: 'US',
    type: 'manufacturer',
    product: 'Roller track',
    grade: 'A',
    score: 80,
    status: '待开发',
    email: 'buyer@' + c.domain,
    facts: [],
    contactEvidence: [],
    fields: {},
    createdAt: Date.parse(at([-0.2, -30, -240][index])),
  }));
  for (const customer of customers) leads.upsert(customer);
  leads.close();
  const jobs = new BatchJobs({ path: env.BATCH_DB_PATH, scope, schedule: false });
  for (const [index, customer] of customers.entries()) {
    const id = 'local-acquisition-' + (index + 1);
    const stamp = new Date(customer.createdAt).toISOString();
    jobs.db.prepare('INSERT INTO jobs VALUES(?,?,?,?)').run(
      id,
      id,
      'fixture',
      JSON.stringify({
        id,
        scope,
        input: { country: 'United States', product: customer.product },
        countPolicy: 'broad-business-v1',
        status: 'completed',
        createdAt: stamp,
        updatedAt: stamp,
        inserted: 1,
        target: 1,
        rows: [],
      }),
    );
    jobs.db
      .prepare('INSERT INTO handoff_entities VALUES(?,?,?,?)')
      .run(
        scope,
        customer.id,
        customer.domain,
        JSON.stringify({ count_policy: 'broad-business-v1', captured_at: stamp, created_job: id }),
      );
  }
  jobs.close();

  const accounts = ['north', 'south'].map((name) => ({
    id: 'preview-' + name,
    email: name + '@shadeflow.example',
    owner: name,
    website: 'https://shadeflow.example',
    paused: !options.send,
    configured: !!options.send,
    smtpStatus: options.send ? 'connected' : 'not_checked',
    dailyLimit: 20,
    intervalSeconds: 60,
    priority: 100,
    productIds: [],
    knowledgeProductIds: [],
    replyMode: 'manual',
    signature: '',
  }));
  const service = new OutreachService({
    path: env.OUTREACH_DB_PATH,
    getEnv: () => env,
    getScope: () => scope,
    customers: () => customers,
    mailboxes: {
      list: () => [...accounts, ...(options.additionalMailboxes || [])],
      get: (id) => accounts.find((account) => account.id === id),
      send: options.send || fail,
    },
  });
  const callbacks = [];
  for (const [index, account] of accounts.entries()) {
    const customer = customers[index],
      id = account.id,
      campaignId = 'plan-' + id;
    const name = index ? '南区备料' : '北区选型';
    const outbound = {
      campaignId,
      mode: 'production',
      customerId: customer.id,
      companyName: customer.name,
      mailboxId: id,
      from: account.email,
      to: customer.email,
      status: 'accepted',
      subject: name + ' · 产品资料',
      bodyText: 'Dimensions and lead time for the roller track.',
      sentAt: at(-4 - index),
      messageId: '<first-' + id + '@shadeflow.example>',
    };
    service.putCampaign({
      id: campaignId,
      name,
      status: 'paused',
      mode: 'production',
      scope,
      followUpEnabled: true,
      mailboxIds: [id],
      filters: { markets: [], grades: [], products: [], categories: [] },
      customerIds: [customer.id],
      productScopes: [],
      createdAt: at(-5),
    });
    if (index === 0) {
      const payload = service.mailReturnFlow.outbound('first', 'first-' + id, id, {
        expectedAccount: outbound.from,
        messageId: outbound.messageId,
        to: outbound.to,
        text: outbound.bodyText,
        html: '<p>Review the <a href="https://catalog.example/roller">roller track</a>.</p>',
      });
      const open = signalUrls(payload.html, 'open')[0];
      const click = signalUrls(payload.html, 'click')[0];
      if (open) callbacks.push([open, 200], [open, 200], [click, 302]);
    }
    service.putDelivery({ id: 'first-' + id, ...outbound });
    const followup = {
      ...outbound,
      id: 'followup-' + id,
      firstId: 'first-' + id,
      step: 1,
      day: 3,
      dueAt: at(-2 - index),
      sentAt: at(-2 - index),
      subject: name + ' · 规格确认',
      messageId: '<followup-' + id + '@shadeflow.example>',
    };
    service.followUps.put(followup);
    if (index === 1) {
      const payload = service.mailReturnFlow.outbound('followup', followup.id, id, {
        expectedAccount: followup.from,
        messageId: followup.messageId,
        to: followup.to,
        text: followup.bodyText,
      });
      const open = signalUrls(payload.html, 'open')[0];
      if (open) callbacks.push([open, 200]);
    }
    if (index === 0)
      service.followUps.put({
        ...followup,
        id: 'review-' + id,
        step: 2,
        dueAt: at(-1),
        sentAt: '',
        messageId: '<review-' + id + '@shadeflow.example>',
        status: 'unknown',
        reason: '邮件服务暂未确认结果，需人工核实',
        subject: name + ' · 待核实',
      });
    const letter = {
      direction: 'inbound',
      source: 'imap',
      deliveryStatus: 'received',
      classification: 'normal',
      from: customer.email,
      to: account.email,
      toAddresses: [account.email],
      occurredAt: at(-1),
      receivedAt: at(-1),
      unread: true,
      messageId: '<reply-' + id + '@buyer.example>',
      inReplyTo: followup.messageId,
      subject: 'Re: ' + followup.subject,
      bodyText: 'Please send your price list and availability for 30 units.',
    };
    service.conversations.importDeliveries();
    service.conversations.putMessage(account, letter, {
      customerId: customer.id,
      companyName: customer.name,
    });
  }

  const app = createApp({
    env,
    outreachServiceFactory: () => service,
    fetchImpl: options.fetchImpl || fail,
  });
  await listen(app, 0);
  const backendPort = app.address().port;
  const gateway = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://' + local);
    const credentials = Buffer.from(
      (req.headers.authorization || '').replace(/^Basic /, ''),
      'base64',
    ).toString();
    const user = Object.keys(tradeUsers).find(
      (name) => credentials === name + ':' + tradeUsers[name],
    );
    const headers = { ...req.headers };
    delete headers.authorization;
    delete headers['x-shadeflow-user'];
    delete headers['x-shadeflow-gateway'];
    if (!user && !isMailReturnCallback(url.pathname)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="ShadeFlow local acceptance #146"' });
      return res.end();
    }
    if (user) {
      headers['x-shadeflow-user'] = user;
      headers['x-shadeflow-gateway'] = token;
      try {
        if (await options.handlePreviewRequest?.({ request: req, response: res, user, url }))
          return;
      } catch {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('本机验收入口暂时无法读取');
      }
    }
    const upstream = request(
      { host: local, port: backendPort, path: req.url, method: req.method, headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  try {
    await listen(gateway, options.port || 0);
  } catch (error) {
    await app.shutdown();
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    throw error;
  }
  env.PORT = String(gateway.address().port);
  const origin = 'http://' + local + ':' + env.PORT;
  const api = (user, route, method = 'GET', body) =>
    fetch(origin + route, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(user + ':' + tradeUsers[user]).toString('base64'),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const fixture = {
    origin,
    service,
    accounts,
    customers,
    api,
    close: async () => {
      await close(gateway);
      await app.shutdown();
      await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  try {
    for (const [url, status] of callbacks) {
      const response = await fetch(origin + url.pathname + url.search, { redirect: 'manual' });
      assert.equal(response.status, status);
      await response.arrayBuffer();
    }
    const sellers = [
      await createSeller(randomUUID(), 'Hearth Export', 'Hearth Bank 110', [
        '#8c2435',
        '#b55252',
        '#293a75',
      ]),
      await createSeller(randomUUID(), 'Seabreeze Export', 'Seabreeze Bank 220', [
        '#195e78',
        '#347f6b',
        '#9b6521',
      ]),
    ];
    assert.equal(
      (
        await api('admin', tradeRoot + '/settings', 'PUT', {
          revision: 0,
          defaultSellerId: sellers[0].id,
          terms: { currency: 'USD', incoterm: 'FOB' },
          sellers,
        })
      ).status,
      200,
    );
    const records = [];
    for (const [index, seller] of sellers.entries()) {
      const response = await api('writer', tradeRoot, 'POST', {
        number: ['LOCAL-Q-NORTH', 'LOCAL-Q-SOUTH'][index],
        type: 'QUOTATION',
        title: '报价样件',
        sellerId: seller.id,
        buyer: customers[index].name,
        issueDate: at(0).slice(0, 10),
        items: [
          {
            product: 'Manual sample',
            model: ['NV-408', 'SV-276'][index],
            quantity: [3, 5][index],
            unitPrice: [9.25, 7.2][index],
            unit: 'PCS',
          },
        ],
      });
      assert.equal(response.status, 201);
      const { document } = await response.json();
      records.push(document);
      assert.equal(
        (
          await api('writer', tradeRoot + '/' + document.id + '/submit-approval', 'POST', {
            version: document.version,
          })
        ).status,
        200,
      );
    }
    const first = records[0];
    const approved = await api('admin', tradeRoot + '/' + first.id + '/approve', 'POST', {
      version: first.version + 1,
    });
    assert.equal(approved.status, 200);
    const pdf = await api('writer', tradeRoot + '/' + first.id + '/pdf', 'POST');
    assert.equal(pdf.status, 200);
    await pdf.arrayBuffer();
    await options.seed?.(fixture);
    return { ...fixture, records };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

export async function startIssue146Acceptance({
  port,
  tracking = true,
  ocrFailOnce = false,
  ocrUnconfigured = false,
} = {}) {
  const samples = await tradeIntakeFixtures();
  const ocr = tradeOcrFixture({ failFirst: ocrFailOnce });
  const preview = await startIssue146Preview({
    port,
    tracking,
    env: ocrUnconfigured
      ? {}
      : { TRADE_DOCUMENT_OCR_ENABLED: 'true', MATERIAL_DEEPSEEK_API_KEY: 'local-trade-mock' },
    fetchImpl: ocr.fetch,
    async seed({ api }) {
      const upload = async (mode, fileName, data) => {
        const result = await api('writer', tradeRoot + '/imports?mode=' + mode, 'POST', {
          fileName,
          base64: data.toString('base64'),
        });
        assert.equal(result.status, 200);
        assert.equal((await result.json()).analysis?.status, 'needs_review');
      };
      await upload('document', '待校对报价.csv', samples.csv);
      if (!ocrFailOnce && !ocrUnconfigured)
        await upload(
          'ocr',
          '待校对形式发票.png',
          await sharp(samples.png).withMetadata({ density: 90 }).png().toBuffer(),
        );
    },
  });
  return { ...preview, samples, ocr };
}

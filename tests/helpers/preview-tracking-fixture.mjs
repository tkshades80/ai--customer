import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
import { isMailReturnCallback } from '../../server/mail-return-flow.mjs';
import { startIssue146Preview } from './issue-146-preview.mjs';
import { trackingEnv } from './mail-return-fixture.mjs';
import { tradeRoot } from './trade-document-fixture.mjs';
import { quoteInvoicePreviewSamples } from './trade-layout-fixture.mjs';

export const mailboxPath = '/acceptance/mailbox';
export const recipients = ['verification-north@example.test', 'verification-south@example.test'];
export const connectedRecipient = 'SL01@connected.example';
export const verificationTarget = 'https://verification-target.example/collection/roller-track';
const callbackOrigins = [trackingEnv.EMAIL_TRACKING_BASE_URL, 'https://previous-return.example'];

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[character],
  );

function extractSignals(html) {
  const signals = DomUtils.findAll(
    (node) => node.name === 'img' || node.name === 'a',
    parseDocument(html || '').children,
  )
    .map((node) => ({
      tag: node.name,
      url: URL.parse(node.attribs.src || node.attribs.href || ''),
    }))
    .filter(
      ({ url }) =>
        url && callbackOrigins.includes(url.origin) && isMailReturnCallback(url.pathname),
    );
  const path = (tag) => {
    const signal = signals.find((item) => item.tag === tag)?.url;
    return signal ? signal.pathname + signal.search : '';
  };
  return { open: path('img'), click: path('a') };
}

function mailboxHtml(deliveries, selected, showImages, result) {
  const message = selected && deliveries.get(selected);
  return (
    '<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>本机受控收件箱</title><style>body{font:16px/1.55 system-ui,sans-serif;background:#f4f6fb;color:#172333;margin:0}main{max-width:760px;margin:0 auto;padding:24px 16px}h1{font-size:1.45rem}ul{padding-inline-start:1.3rem}li{margin:.5rem 0}a{color:#30449a}article{background:#fff;border:1px solid #dfe5ef;border-radius:10px;padding:16px;margin:16px 0;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:inherit}nav{display:flex;gap:16px;flex-wrap:wrap}</style>' +
    '<main><h1>本机受控收件箱</h1><nav><a href="/settings?tab=mail-return">返回邮件回流配置</a><a href="' +
    mailboxPath +
    '">刷新收件</a></nav>' +
    (deliveries.size
      ? '<ul>' +
        Array.from(deliveries.entries())
          .reverse()
          .map(
            ([id, entry]) =>
              '<li><a href="' +
              mailboxPath +
              '?message=' +
              id +
              '">' +
              escape(entry.subject) +
              '</a> · ' +
              escape(entry.to) +
              '</li>',
          )
          .join('') +
        '</ul>'
      : '<p>暂无验收邮件。在邮件回流设置发送验证邮件后刷新这里。</p>') +
    (message
      ? '<article><h2>' +
        escape(message.subject) +
        '</h2><p>收件邮箱 ' +
        escape(message.to) +
        '</p><p>Message-ID ' +
        escape(message.messageId) +
        '</p><pre>' +
        escape(message.text) +
        '</pre>' +
        '<nav>' +
        (message.open
          ? '<a href="' + mailboxPath + '?message=' + selected + '&images=1">允许显示邮件图片</a>'
          : '') +
        (message.click
          ? '<a href="' + mailboxPath + '?message=' + selected + '&click=1">点击测试链接</a>'
          : '') +
        '</nav>' +
        (showImages && message.open
          ? '<p>邮件图片已允许加载</p><img width="1" height="1" alt="" src="' +
            escape(message.open) +
            '">'
          : '') +
        (result ? '<p role="status">' + escape(result) + '</p>' : '') +
        '</article>'
      : '') +
    '</main></html>'
  );
}

function createControlledMailbox({ rejectFirst = false } = {}) {
  const deliveries = new Map();
  return {
    deliveries,
    async send(_id, payload, { beforeSend } = {}) {
      beforeSend?.();
      if (rejectFirst) {
        rejectFirst = false;
        return { accepted: [], rejected: [payload.to], messageId: payload.messageId };
      }
      const { subject, text, to, messageId } = payload;
      deliveries.set(randomUUID(), {
        subject,
        text,
        to,
        messageId,
        ...extractSignals(payload.html),
      });
      return { accepted: [to], rejected: [], messageId };
    },
    async handlePreviewRequest({ request, response, user, url }) {
      if (url.pathname !== mailboxPath) return false;
      const status = request.method !== 'GET' ? 405 : user !== 'admin' ? 403 : 200;
      response.setHeader('Cache-Control', 'no-store');
      if (status !== 200) {
        response.writeHead(status).end();
        return true;
      }
      const id = url.searchParams.get('message');
      const entry = deliveries.get(id);
      let result = '';
      if (entry?.click && url.searchParams.get('click') === '1') {
        const callback = await fetch('http://127.0.0.1:' + request.socket.localPort + entry.click, {
          redirect: 'manual',
        });
        const target = callback.headers.get('location');
        result =
          callback.status === 302 && target === verificationTarget
            ? '回跳目标 ' + target
            : '链接当前不可用（HTTP ' + callback.status + '）';
      }
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'",
      });
      response.end(
        mailboxHtml(deliveries, entry ? id : '', url.searchParams.get('images') === '1', result),
      );
      return true;
    },
  };
}

async function seedTradePreview({ api }, { north, south, quote, pi }) {
  const reply = await api('admin', tradeRoot + '/settings');
  assert.equal(reply.status, 200);
  const { sellers, canManage, ...settings } = await reply.json();
  const a = sellers.find(({ name }) => name === 'Hearth Export');
  const b = sellers.find(({ name }) => name === 'Seabreeze Export');
  assert.ok(canManage && a && b);
  const configured = await api('admin', tradeRoot + '/settings', 'PUT', {
    ...settings,
    sellers: [
      { ...north, id: a.id },
      { ...south, id: b.id },
    ],
  });
  assert.equal(configured.status, 200);
  for (const [sample, seller, approve] of [
    [quote, a, true],
    [pi, b, false],
  ]) {
    const saved = await api('writer', tradeRoot, 'POST', { ...sample, sellerId: seller.id });
    assert.equal(saved.status, 201);
    const { document } = await saved.json();
    if (!approve) continue;
    const submitted = await api(
      'writer',
      tradeRoot + '/' + document.id + '/submit-approval',
      'POST',
      { version: document.version },
    );
    assert.equal(submitted.status, 200);
    const pending = (await submitted.json()).document;
    const result = await api('admin', tradeRoot + '/' + document.id + '/approve', 'POST', {
      version: pending.version,
    });
    assert.equal(result.status, 200);
  }
}

export async function startPreviewTrackingDemo({
  port,
  tracking = true,
  rejectFirst = false,
  connectionsPath,
} = {}) {
  const samples = await quoteInvoicePreviewSamples();
  const inbox = createControlledMailbox({ rejectFirst });
  const workspace = await startIssue146Preview({
    port,
    tracking,
    env: {
      MAIL_TRACKING_ADMIN_USERS: 'admin',
      EMAIL_TRACKING_PUBLIC_ORIGINS: callbackOrigins.join(','),
      EMAIL_TRACKING_TEST_RECIPIENTS: [...recipients, connectedRecipient].join(','),
      EMAIL_TRACKING_TEST_TARGET: verificationTarget,
      ...(connectionsPath && { CONNECTIONS_PATH: connectionsPath }),
    },
    additionalMailboxes: [{ id: 'preview-connected', email: connectedRecipient, paused: true }],
    send: inbox.send,
    handlePreviewRequest: inbox.handlePreviewRequest,
    seed: (fixture) => seedTradePreview(fixture, samples),
  });
  return { ...workspace, samples, inbox: inbox.deliveries };
}

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import {
  startWhatsAppFixture,
  eventually,
  faqId,
  metaPhone,
  unboundPhone,
  customer,
  hours,
  users,
} from './helpers/whatsapp-fixture.mjs';

const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
  String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((path) => path && existsSync(path));
const canRun = Boolean(executablePath && existsSync('dist/index.html'));

test(
  '桌面及手机从社媒沟通设置号码素材、试聊并在原对话人工接管',
  { skip: !canRun, timeout: 45000 },
  async (t) => {
    const f = await startWhatsAppFixture({ authGateway: true });
    t.after(f.close);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const north = await f.connectMeta();
    const south = await f.connectMeta(unboundPhone);
    const linked = await f.api('whatsapp/baileys', { body: { name: '备用账号' } });
    await f.completeLink(linked.id);
    await f.saveFaq(faqId(1), '09:00 至 17:00。');
    await f.saveFaq(faqId(2), '10:00 至 18:00。');
    const project = await f.addProject('客服', '', [faqId(1)]);
    await f.saveNumber(north.id, { projectId: project.id, instruction: '北美客服' });
    await f.saveNumber(south.id, { projectId: project.id });
    await f.saveNumber(linked.id, { projectId: project.id, materialIds: [] });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      httpCredentials: { username: 'owner', password: users.owner },
    });
    await page.goto(f.origin);
    await page.getByRole('link', { name: '社媒沟通', exact: true }).click();
    await page.getByRole('button', { name: '渠道设置' }).click();
    const settings = page.getByRole('region', { name: '渠道设置' });
    const edit = settings.getByRole('button', { name: '编辑 接待备用号' });
    await edit.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('引用素材', { exact: true }).selectOption('number');
    const choices = dialog
      .getByRole('group', { name: '此号码的素材' })
      .getByLabel('选择 ' + hours, { exact: true });
    await choices.first().waitFor();
    for (const choice of await choices.all()) await choice.setChecked(!(await choice.isChecked()));
    await dialog.getByLabel('回复语气', { exact: true }).selectOption('number');
    await dialog.getByLabel('号码回复语气').fill('英国客服');
    await dialog.getByLabel('转人工提示（可选）').fill('我帮您核实，稍后由同事继续回复。');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    async function preview(account, question, expected) {
      await settings.getByRole('button', { name: '试聊 ' + account, exact: true }).click();
      await dialog.getByLabel('客户问题').fill(question);
      await dialog.getByRole('button', { name: '生成试聊回复' }).click();
      await dialog.getByText(expected, { exact: true }).waitFor();
      const bounds = await dialog.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    }
    await preview('北美销售', hours, '北美客服 09:00 至 17:00。');
    await page.setViewportSize({ width: 390, height: 844 });
    await preview('接待备用号', hours, '英国客服 10:00 至 18:00。');
    await preview('备用账号', hours, '所选 FAQ 和素材未提供足够信息，无法起草回复');
    assert.equal(f.sent.length, 0);

    f.designatePilot(south.id);
    await f.saveNumber(south.id, { mode: 'auto' });
    await f.metaEvent(south.id, 'browser-unknown', '火星气压是多少？');
    await eventually(() => f.sent.length === 1, '测试通道收到接管提示');
    await page.getByRole('button', { name: /^全部会话/ }).click();
    await page
      .getByRole('region', { name: '会话列表' })
      .getByRole('button', { name: /同一客户/ })
      .click();
    const conversation = page.getByRole('region', { name: '会话内容' });
    await conversation.getByText('已转人工，自动回复已暂停', { exact: true }).waitFor();
    await conversation.getByText('火星气压是多少？', { exact: true }).waitFor();
    await conversation.getByText('我帮您核实，稍后由同事继续回复。', { exact: true }).waitFor();
    await conversation.getByRole('button', { name: 'AI 起草', exact: true }).click();
    await conversation
      .getByText('所选 FAQ 和素材未提供足够信息，无法起草回复', { exact: true })
      .waitFor();
    assert.equal(await conversation.getByLabel('回复内容').inputValue(), '');
    assert.equal(await conversation.getByText(/起草依据/).count(), 0);
    await conversation.getByLabel('回复内容').fill('我已经接手，会继续为您处理。');
    await conversation.getByRole('button', { name: '发送回复', exact: true }).click();
    await conversation.getByRole('button', { name: '恢复自动回复' }).click();
    await conversation
      .getByText('已转人工，自动回复已暂停', { exact: true })
      .waitFor({ state: 'hidden' });
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].body, '我已经接手，会继续为您处理。');
  },
);

test(
  '从社媒沟通进入，两种接入设置、素材、回复和跨设备协作走正式界面',
  { skip: !canRun, timeout: 45000 },
  async (t) => {
    const f = await startWhatsAppFixture({ authGateway: true });
    t.after(f.close);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    await f.saveFaq(faqId(1), '周一至周五 09:00 至 17:00。');
    const desktop = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      httpCredentials: { username: 'owner', password: users.owner },
    });
    const pageErrors = [];
    desktop.on('pageerror', (err) => pageErrors.push(err.message));
    await desktop.route('https://pps.whatsapp.net/fixture-contact.png', (route) =>
      route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jO2YAAAAASUVORK5CYII=',
          'base64',
        ),
      }),
    );
    const go = async (page) => {
      await page.goto(f.origin);
      const menu = page.getByRole('button', { name: '展开导航' });
      if (await menu.isVisible()) await menu.click();
      await page.getByRole('link', { name: '社媒沟通', exact: true }).click();
    };
    await go(desktop);
    await desktop.setViewportSize({ width: 1104, height: 713 });
    await desktop.getByRole('button', { name: '添加收件箱', exact: true }).click();
    const settings = desktop.getByRole('region', { name: '渠道设置' });
    await settings.getByRole('heading', { name: '收件箱管理' }).waitFor({ timeout: 2500 });
    assert.equal(
      await settings.getByRole('button', { name: '添加收件箱', exact: true }).count(),
      0,
    );
    await desktop.setViewportSize({ width: 390, height: 844 });
    await desktop.getByRole('button', { name: /^全部会话/ }).click();
    await desktop.getByRole('button', { name: '渠道设置' }).click();
    await settings.getByRole('button', { name: /^WhatsApp Baileys/ }).waitFor();
    await desktop.setViewportSize({ width: 1440, height: 900 });
    await settings.getByRole('button', { name: '添加项目' }).click();
    const project = desktop.getByRole('dialog', { name: '添加 WhatsApp 项目' });
    await project.getByLabel('项目名称').fill('共同项目');
    await project.getByLabel('项目默认提示词').fill('简洁');
    await project.getByLabel('可查看和回复的项目成员').fill('helper');
    await project.getByLabel('选择 ' + hours, { exact: true }).check();
    await project.getByRole('button', { name: '保存项目' }).click();
    await settings.getByText('共同项目', { exact: true }).waitFor();
    await f.addProject('一次性验收项目', '', []);
    await desktop.reload();
    const deleteProject = settings.getByRole('button', { name: '删除项目 一次性验收项目' });
    desktop.once('dialog', (dialog) => dialog.dismiss());
    await deleteProject.click();
    assert.ok(await deleteProject.isVisible());
    await desktop.setViewportSize({ width: 390, height: 844 });
    desktop.once('dialog', (dialog) => dialog.accept());
    await deleteProject.click();
    await deleteProject.waitFor({ state: 'detached' });
    await desktop.reload();
    await settings.getByText('共同项目', { exact: true }).waitFor();
    assert.equal(await deleteProject.count(), 0);

    async function add() {
      await settings
        .locator('.social-platforms button')
        .filter({ has: desktop.getByText('WhatsApp', { exact: true }) })
        .click();
      return desktop.getByRole('dialog');
    }
    await desktop.setViewportSize({ width: 547, height: 713 });
    const available = Promise.withResolvers();
    await desktop.route('**/whatsapp/availability', async (route) => {
      await available.promise;
      await route.fulfill({ json: { available: true, meta: false, baileys: true } });
    });
    let loadingDialog;
    try {
      loadingDialog = await add();
      await loadingDialog.getByText('正在检查接入方式…').waitFor();
      assert.equal(await loadingDialog.getByLabel('接入方式').count(), 0);
      assert.equal(await loadingDialog.getByLabel('电话号码 ID').count(), 0);
      assert.equal(await loadingDialog.getByLabel('收件箱名称').count(), 0);
    } finally {
      available.resolve();
    }
    await loadingDialog.getByLabel('收件箱名称').waitFor();
    const methods = loadingDialog.getByLabel('接入方式');
    assert.deepEqual(
      await methods
        .locator('option')
        .evaluateAll((options) => options.map((option) => option.value)),
      ['meta', 'baileys'],
    );
    assert.equal(await methods.inputValue(), 'baileys');
    assert.equal(await loadingDialog.getByLabel('电话号码 ID').count(), 0);
    await methods.selectOption('meta');
    assert.ok(await loadingDialog.getByText('管理员尚未配置 Meta Cloud API。').isVisible());
    assert.ok(await loadingDialog.getByLabel('电话号码 ID').isDisabled());
    assert.ok(await loadingDialog.getByRole('button', { name: '验证商务号码' }).isDisabled());
    assert.equal(await loadingDialog.getByLabel('收件箱名称').count(), 0);
    if (process.env.WHATSAPP_CHECK_IMAGES)
      await desktop.screenshot({
        path: join(process.env.WHATSAPP_CHECK_IMAGES, 'meta-unconfigured.png'),
      });
    await methods.selectOption('baileys');
    await loadingDialog.getByLabel('收件箱名称').fill('核对扫码入口');
    assert.ok(await loadingDialog.getByRole('button', { name: '生成扫码二维码' }).isEnabled());
    await loadingDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await desktop.unroute('**/whatsapp/availability');

    await desktop.route('**/whatsapp/availability', (route) =>
      route.fulfill({ status: 503, json: { error: 'WhatsApp 收件箱尚未配置，请联系管理员' } }),
    );
    const unavailableDialog = await add();
    await unavailableDialog.getByRole('button', { name: '重试' }).waitFor();
    assert.equal(await unavailableDialog.getByLabel('接入方式').locator('option').count(), 2);
    assert.equal(await unavailableDialog.getByLabel('电话号码 ID').count(), 0);
    assert.equal(
      await unavailableDialog.getByRole('button', { name: '生成扫码二维码' }).count(),
      0,
    );
    await desktop.unroute('**/whatsapp/availability');
    await unavailableDialog.getByRole('button', { name: '重试' }).click();
    await unavailableDialog.getByLabel('电话号码 ID').waitFor();
    await unavailableDialog.getByRole('button', { name: '关闭', exact: true }).click();

    await desktop.setViewportSize({ width: 1440, height: 900 });
    let dialog = await add();
    await dialog.getByLabel('接入方式').selectOption('baileys');
    assert.equal(await dialog.getByLabel('电话号码 ID').count(), 0);
    await dialog.getByLabel('接入方式').selectOption('meta');
    await dialog.getByLabel('电话号码 ID').waitFor();
    assert.equal(await dialog.getByLabel('收件箱名称').count(), 0);
    await dialog.getByLabel('接入方式').selectOption('baileys');
    await dialog.getByLabel('收件箱名称').fill('取消这个二维码');
    const reserved = desktop.waitForResponse(
      (response) =>
        response.url().endsWith('/whatsapp/baileys') && response.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: '生成扫码二维码' }).click();
    const reservation = await (await reserved).json();
    await dialog.getByRole('img', { name: 'WhatsApp 关联设备二维码' }).waitFor();
    assert.deepEqual(await f.inboxes(), []);
    assert.equal(await dialog.getByRole('button', { name: '完成', exact: true }).count(), 0);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await eventually(
      async () =>
        (
          await desktop.request.get(
            f.origin + '/api/v1/social/connections/whatsapp/baileys/' + reservation.id,
          )
        ).status() === 404,
    );
    dialog = await add();
    await dialog.getByLabel('接入方式').selectOption('baileys');
    await dialog.getByLabel('收件箱名称').fill('手机售后');
    const created = desktop.waitForResponse(
      (response) =>
        response.url().endsWith('/whatsapp/baileys') && response.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: '生成扫码二维码' }).click();
    await dialog.getByRole('img', { name: 'WhatsApp 关联设备二维码' }).waitFor();
    const linked = await (await created).json();
    await f.completeLink(linked.id);
    await dialog.getByRole('button', { name: '完成', exact: true }).click();
    await settings.getByRole('button', { name: '编辑 手机售后', exact: true }).click();
    dialog = desktop.getByRole('dialog');
    await dialog.getByLabel('所属项目').selectOption({ label: '共同项目' });
    assert.equal(await dialog.getByLabel('AI 回复方式').inputValue(), 'draft');
    await dialog.getByLabel('回复语气', { exact: true }).selectOption('number');
    await dialog.getByLabel('号码回复语气').fill('先打招呼');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await settings.getByText(/Baileys 扫码 · 共同项目/).waitFor();

    dialog = await add();
    await dialog.getByLabel('WhatsApp Business Account ID').fill('30001');
    await dialog.getByLabel('电话号码 ID').fill(metaPhone);
    await dialog.getByLabel('系统用户访问令牌').fill('fixture-token');
    await dialog.getByRole('button', { name: '验证商务号码' }).click();
    await dialog.getByText(/Meta 已确认此号码启用同号共存/).waitFor();
    await dialog.getByRole('button', { name: '接入账号' }).click();
    await settings.getByRole('button', { name: '编辑 北美销售', exact: true }).click();
    dialog = desktop.getByRole('dialog');
    await dialog.getByLabel('所属项目').selectOption({ label: '共同项目' });
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await settings.getByText(/同号共存 · 共同项目/).waitFor();

    await f.connectMeta(unboundPhone);
    await desktop.getByRole('button', { name: /^全部会话/ }).click();
    await f.metaEvent(metaPhone, 'browser-incoming', hours);
    await f.metaEvent(unboundPhone, 'browser-incoming', hours);
    f.sockets
      .at(-1)
      .socket.ev.emit('contacts.upsert', [
        { id: customer + '@s.whatsapp.net', name: '手机通讯录联系人' },
      ]);
    f.linkedEvent('browser-incoming', hours, { name: '' });
    const list = desktop.getByRole('region', { name: '会话列表' });
    const thread = desktop.getByRole('region', { name: '会话内容' });
    await list.getByRole('button', { name: /接待备用号/ }).click();
    await thread.getByRole('button', { name: 'AI 起草', exact: true }).click();
    await thread.getByText('绑定项目后，AI 会使用该项目的素材起草回复。').waitFor();
    assert.equal(await thread.getByRole('button', { name: '前往渠道设置' }).count(), 1);
    await desktop.getByRole('button', { name: '全部会话 3', exact: true }).waitFor();
    await desktop.getByRole('button', { name: 'WhatsApp 3', exact: true }).click();
    await desktop.getByRole('button', { name: '手机售后 1', exact: true }).waitFor();
    await desktop.getByLabel('按项目筛选').selectOption({ label: '共同项目' });
    await desktop.getByRole('button', { name: 'WhatsApp 3', exact: true }).waitFor();
    const linkedItem = list.getByRole('button', { name: /手机通讯录联系人.*手机售后/ });
    await linkedItem.click();
    await linkedItem.locator('img').waitFor();
    await eventually(() =>
      linkedItem.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0),
    );
    await thread.getByRole('button', { name: '同步更早消息' }).click();
    await desktop.getByText('已向 WhatsApp 请求更早的消息。收到后会显示在会话中。').waitFor();
    assert.equal(f.historyRequests[0].key.id, 'browser-incoming');
    const older = f.now() - 48 * 60 * 60 * 1000;
    f.sockets.at(-1).socket.ev.emit('messaging-history.set', {
      messages: [
        f.packet('browser-older-in', '扫描前的来信', false, older),
        f.packet('browser-older-out', '扫描前的手机回复', true, older + 1000),
      ],
    });
    await thread.getByText('扫描前的来信', { exact: true }).waitFor();
    await thread.getByText('扫描前的手机回复', { exact: true }).waitFor();
    const desktopContact = desktop.getByRole('complementary', { name: '联系人详情' });
    await desktopContact.getByRole('button', { name: '设置备注名' }).click();
    await desktopContact.getByRole('textbox', { name: '联系人备注名' }).fill('已核对的客户');
    await desktopContact.getByRole('button', { name: '保存备注名' }).click();
    await list.getByRole('button', { name: /已核对的客户.*手机售后/ }).waitFor();
    await thread.getByRole('heading', { name: '已核对的客户' }).waitFor();
    await list.getByRole('button', { name: /北美销售/ }).click();
    await thread.getByRole('button', { name: 'AI 起草', exact: true }).click();
    const composer = thread.getByRole('textbox', { name: '回复内容' });
    await eventually(async () => /简洁 周一至周五/.test(await composer.inputValue()));
    assert.equal(await thread.getByRole('button', { name: '试聊', exact: true }).count(), 0);
    const shortHeight = (await composer.boundingBox()).height;
    assert.equal(shortHeight, 65);
    const focusStyle = () =>
      composer.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          focused: element === document.activeElement,
          outline: style.outlineStyle,
          shadow: style.boxShadow,
          borderWidth: style.borderWidth,
        };
      });
    await composer.click();
    const clicked = await focusStyle();
    assert.deepEqual(clicked, {
      focused: true,
      outline: 'none',
      shadow: 'none',
      borderWidth: '0px',
    });
    await desktop.keyboard.press('Shift+Tab');
    assert.deepEqual(await focusStyle(), { ...clicked, focused: false });
    await desktop.keyboard.press('Tab');
    assert.deepEqual(await focusStyle(), clicked);
    await thread.getByText('起草依据（1）').click();
    await thread.getByText(hours + ' · FAQ', { exact: true }).waitFor();
    assert.equal(await thread.getByRole('button', { name: '使用草稿' }).count(), 0);
    if (process.env.WHATSAPP_CHECK_IMAGES)
      await desktop.screenshot({ path: join(process.env.WHATSAPP_CHECK_IMAGES, 'desktop.png') });
    await composer.fill('这是一段较长的回复。\n这里是第二行。\n这里是第三行。');
    const expandedHeight = (await composer.boundingBox()).height;
    assert.ok(expandedHeight > shortHeight && expandedHeight <= 120);
    await composer.fill('人工修改后从北美号回复');
    assert.equal((await composer.boundingBox()).height, shortHeight);
    await thread.getByRole('button', { name: '发送回复' }).click();
    await thread.getByText('人工修改后从北美号回复', { exact: true }).waitFor();
    assert.equal(f.mobile.at(-1)?.phone, metaPhone);

    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      httpCredentials: { username: 'helper', password: users.helper },
    });
    mobile.on('pageerror', (err) => pageErrors.push(err.message));
    await go(mobile);
    const mobileList = mobile.getByRole('region', { name: '会话列表' });
    await mobile.getByRole('button', { name: '全部会话 2', exact: true }).waitFor();
    assert.equal(await mobileList.getByRole('button', { name: /接待备用号/ }).count(), 0);
    await mobileList.getByRole('button', { name: /手机售后/ }).click();
    const mobileThread = mobile.getByRole('region', { name: '会话内容' });
    await mobileThread.getByRole('heading', { name: '已核对的客户' }).waitFor();
    await mobileThread.getByRole('button', { name: '打开联系人详情' }).click();
    const mobileContact = mobile.getByRole('complementary', { name: '联系人详情' });
    await mobileContact.getByRole('button', { name: '编辑备注名' }).click();
    await mobileContact.getByRole('textbox', { name: '联系人备注名' }).fill('');
    await mobileContact.getByRole('button', { name: '保存备注名' }).click();
    await mobileContact.getByRole('button', { name: '返回对话' }).click();
    await mobileThread.getByRole('heading', { name: '手机通讯录联系人' }).waitFor();
    await mobileThread.getByRole('button', { name: 'AI 起草', exact: true }).click();
    const mobileIdentity = mobileThread.locator('.social-thread-whatsapp-account');
    assert.match(await mobileIdentity.innerText(), /\+86\d+ · 共同项目/);
    assert.equal(
      await mobileIdentity.evaluate((element) => getComputedStyle(element).whiteSpace),
      'normal',
    );
    await eventually(
      async () =>
        (await mobileThread.getByLabel('回复内容').inputValue()) ===
        '先打招呼 周一至周五 09:00 至 17:00。',
    );
    await mobileThread.getByText('起草依据（1）').waitFor();
    assert.equal(await mobileThread.getByRole('button', { name: '试聊', exact: true }).count(), 0);
    assert.equal((await mobileThread.getByLabel('回复内容').boundingBox()).height, 65);
    if (process.env.WHATSAPP_CHECK_IMAGES)
      await mobile.screenshot({ path: join(process.env.WHATSAPP_CHECK_IMAGES, 'mobile.png') });
    f.advance(2000);
    f.linkedEvent('browser-phone-reply', '我已经在手机回复', { outgoing: true });
    await mobileThread.getByText('我已经在手机回复', { exact: true }).waitFor();
    assert.equal(await mobileThread.getByRole('button', { name: '使用草稿' }).count(), 0);
    await mobileThread.getByRole('button', { name: '返回会话列表' }).click();
    await mobileList.getByRole('button', { name: /北美销售/ }).click();
    await mobileThread.getByText('人工修改后从北美号回复', { exact: true }).waitFor();
    assert.equal(await mobile.getByRole('button', { name: '渠道设置' }).count(), 0);
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    );
    assert.deepEqual(pageErrors, []);
    await eventually(() => f.sent.length === 1);
    await desktop.getByRole('button', { name: '渠道设置' }).click();
    const linkedRow = settings.locator('.social-settings-row').filter({ hasText: '手机售后' });
    desktop.once('dialog', (confirm) => confirm.accept());
    await linkedRow.getByRole('button', { name: '断开连接 手机售后' }).click();
    await linkedRow.getByText(/号码已断开连接/).waitFor();
    assert.equal(await linkedRow.getByRole('button', { name: /断开连接/ }).count(), 0);
    if (process.env.WHATSAPP_CHECK_IMAGES)
      await desktop.screenshot({
        path: join(process.env.WHATSAPP_CHECK_IMAGES, 'disconnected.png'),
      });
    await linkedRow.getByRole('button', { name: '重新连接' }).click();
    await desktop.getByRole('dialog').getByRole('button', { name: '重新连接' }).click();
    await desktop.getByRole('img', { name: 'WhatsApp 关联设备二维码' }).waitFor();
  },
);

test(
  '从社媒沟通查看不同会话的图片、视频、文档和断开状态',
  { skip: !canRun, timeout: 60000 },
  async (t) => {
    const f = await startWhatsAppFixture({ authGateway: true });
    t.after(f.close);
    const linked = await f.api('whatsapp/baileys', { body: { name: '售后收件箱' } });
    await f.completeLink(linked.id);
    const file = (name) => readFileSync(new URL('./fixtures/' + name, import.meta.url));
    function add(id, type, name, mimetype, customerName, address, outgoing = false) {
      f.mediaFiles.set('/' + id, file(name));
      f.linkedEvent(id, '', {
        address,
        name: customerName,
        outgoing,
        content: {
          [type + 'Message']: {
            fileName: name,
            mimetype,
            directPath: '/' + id,
            mediaKey: Buffer.alloc(32),
          },
        },
      });
    }
    add('photo1', 'image', 'material-spec.webp', 'image/webp', '色样客户');
    add(
      'video1',
      'video',
      'material-spec-demo.mp4',
      'video/mp4',
      '产品客户',
      '12025550126@s.whatsapp.net',
    );
    add(
      'paper1',
      'document',
      'quote-table.pdf',
      'application/pdf',
      '产品客户',
      '12025550126@s.whatsapp.net',
      true,
    );
    f.linkedEvent('no-file', '普通消息', {
      address: '12025550127@s.whatsapp.net',
      name: '文字客户',
    });
    await eventually(async () => {
      const rows = await f.threads();
      return (
        rows.length === 3 &&
        (await Promise.all(rows.map((r) => f.detail(r.id))))
          .flatMap((d) => d.messages)
          .filter((m) => m.media?.state === 'ready').length === 3
      );
    });
    const [account] = await f.inboxes();
    await f.api('inboxes/' + linked.id + '/disconnect', { body: { version: account.version } });
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    for (const width of [1104, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 713 },
        httpCredentials: { username: 'owner', password: users.owner },
      });
      page.setDefaultTimeout(6500);
      await page.goto(f.origin);
      const menu = page.getByRole('button', { name: '展开导航' });
      if (await menu.isVisible()) await menu.click();
      await page.getByRole('link', { name: '社媒沟通', exact: true }).click();
      const list = page.getByRole('region', { name: '会话列表' }),
        thread = page.getByRole('region', { name: '会话内容' });
      async function select(name) {
        if (width === 390 && (await thread.isVisible()))
          await thread.getByRole('button', { name: '返回会话列表' }).click();
        await list.getByRole('button', { name: new RegExp(name) }).click();
        await thread.getByRole('heading', { name }).waitFor();
        await thread.getByText(/该号码下的所有会话已暂停收发/).waitFor();
        assert.ok(await thread.getByRole('button', { name: '发送回复' }).isDisabled());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      }
      await select('色样客户');
      const dialog = page.getByRole('dialog', { name: '附件预览' });
      await thread.getByRole('button', { name: '查看大图' }).click();
      await dialog.locator('img').evaluate((img) => img.decode());
      assert.ok(await dialog.locator('img').evaluate((img) => img.naturalWidth > 0));
      await dialog.getByRole('button', { name: '关闭预览' }).click();
      if (process.env.WHATSAPP_CHECK_IMAGES)
        await page.screenshot({
          path: join(process.env.WHATSAPP_CHECK_IMAGES, 'media-' + width + '.png'),
        });
      await select('产品客户');
      assert.equal(await thread.locator('.social-photo').count(), 0);
      await thread.locator('video').waitFor();
      await page.waitForFunction(() => document.querySelector('video')?.videoWidth > 0);
      await thread.locator('video').evaluate((v) => v.play());
      await thread.getByRole('button', { name: '预览文档' }).click();
      await dialog.getByRole('img', { name: '第 1 页' }).evaluate((img) => img.decode());
      if (process.env.WHATSAPP_CHECK_IMAGES)
        await page.screenshot({
          path: join(process.env.WHATSAPP_CHECK_IMAGES, 'pdf-' + width + '.png'),
        });
      await dialog.getByRole('button', { name: '下一页' }).click();
      await dialog.getByRole('img', { name: '第 2 页' }).evaluate((img) => img.decode());
      const downloaded = page.waitForEvent('download');
      await dialog.getByRole('link', { name: '下载原件' }).click();
      assert.deepEqual(readFileSync(await (await downloaded).path()), file('quote-table.pdf'));
      await dialog.getByRole('button', { name: '关闭预览' }).click();
      await select('文字客户');
      await thread.getByText('普通消息', { exact: true }).waitFor();
      assert.equal(await thread.locator('.social-attachment').count(), 0);
      await thread.getByRole('button', { name: '前往渠道设置重新连接' }).click();
      await page.getByRole('button', { name: '重新连接', exact: true }).waitFor();
      await page.close();
    }
  },
);

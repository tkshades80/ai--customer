import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { startWhatsAppFixture, users } from './helpers/whatsapp-fixture.mjs';

const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
].find((path) => path && existsSync(path));
const navigation = (page) => page.getByRole('navigation', { name: '主导航', exact: true });

test(
  '桌面和手机可区分全球获客与指定市场，客户库保留地区筛选',
  { skip: !executablePath, timeout: 45000 },
  async (t) => {
    const fixture = await startWhatsAppFixture({ authGateway: true });
    t.after(fixture.close);
    let origin = fixture.origin;
    if (!existsSync('dist/index.html')) {
      const vite = await createServer({
        mode: 'test',
        server: { host: '127.0.0.1', port: 0, proxy: { '/api': fixture.backend } },
        logLevel: 'silent',
      });
      t.after(() => vite.close());
      await vite.listen();
      origin = vite.resolvedUrls.local[0];
    }
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const excluded = /中国|香港|澳门|台湾|China|Hong Kong|Macau|Macao|Taiwan/i;
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      const mobile = viewport.width < 500;
      const page = await browser.newPage({
        viewport,
        isMobile: mobile,
        hasTouch: mobile,
        httpCredentials: { username: 'owner', password: users.owner },
      });
      const open = async (name) => {
        if (mobile) await page.getByRole('button', { name: '展开导航' }).click();
        await navigation(page).getByRole('link', { name, exact: true }).click();
      };
      const checkPicker = async () => {
        const markets = page.getByRole('group', { name: '目标国家', exact: true });
        await markets.getByText('选择国家或地区').click();
        assert.equal(await markets.getByRole('checkbox', { name: excluded }).count(), 0);
        await markets.getByRole('checkbox', { name: '美国.United States', exact: true }).check();
        const asia = markets.getByRole('button', { name: '亚洲', exact: true });
        if ((await asia.getAttribute('aria-pressed')) !== 'true') await asia.click();
        assert.ok(await markets.getByRole('checkbox', { name: /Japan/ }).isChecked());
        const global = markets.getByRole('button', { name: '所有国家', exact: true });
        const request = page.waitForRequest(
          (req) =>
            req.url().endsWith('/search-preview') &&
            req.method() === 'POST' &&
            req.postDataJSON().country === 'worldwide',
        );
        await global.click();
        const scope = (await request).postDataJSON();
        assert.equal(scope.market_countries, undefined);
        assert.equal(await global.getAttribute('aria-pressed'), 'true');
        assert.equal(await markets.getByRole('checkbox', { name: /Japan/ }).isChecked(), false);
        const summary = page.getByRole('complementary', { name: '任务摘要' });
        await summary.getByText(/搜索 246 个可选市场.*属地查不到可留空/).waitFor();
        await markets.getByRole('checkbox', { name: /Japan/ }).check();
        assert.equal(await global.getAttribute('aria-pressed'), 'false');
      };
      await page.goto(origin);
      await open('获客任务');
      await checkPicker();
      await page.getByRole('button', { name: '定时计划', exact: true }).click();
      await page.getByRole('link', { name: '新建定时计划' }).click();
      await checkPicker();

      await open('客户库');
      await page.getByRole('combobox', { name: '客户所属国家筛选' }).click();
      await page.getByRole('option', { name: '美国.United States', exact: true }).waitFor();
      assert.equal(await page.getByRole('option', { name: excluded }).count(), 0);
      assert.ok(await page.getByRole('option', { name: /Japan/ }).isVisible());
      await page.getByRole('option', { name: '美国.United States', exact: true }).click();
      await page.getByText('所属 · 美国.United States', { exact: true }).waitFor();
      await page.close();
    }
  },
);

test(
  '公共应用壳跨模块保持同宽，客户搜索、通知和手机导航可用',
  {
    skip: !executablePath || !existsSync('dist/index.html'),
    timeout: 45000,
  },
  async (t) => {
    const fixture = await startWhatsAppFixture({ authGateway: true });
    t.after(fixture.close);
    assert.equal((await fetch(fixture.origin)).status, 401);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const httpCredentials = { username: 'owner', password: users.owner };
    const desktop = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      httpCredentials,
    });
    await desktop.goto(fixture.origin);
    const shell = desktop.locator('#workspace-navigation');
    const check = async (name) => {
      const module = navigation(desktop).getByRole('link', { name, exact: true });
      await module.click();
      await module.and(desktop.locator('[aria-current="page"]')).waitFor();
      assert.equal(await desktop.locator('.topbar,.global-search').count(), 0);
      assert.equal(Math.round((await shell.boundingBox()).width), 58);
      assert.ok(await desktop.getByRole('button', { name: '通知', exact: true }).isVisible());
    };
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1280, height: 800 },
    ]) {
      await desktop.setViewportSize(viewport);
      await check('运营总览');
      await check('客户库');
      const search = desktop.getByRole('textbox', { name: '搜索公司或域名' });
      await search.waitFor();
      assert.equal(await search.count(), 1);
      const term = 'shell-check-' + viewport.width;
      const query = desktop.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname.startsWith('/api/v1/leads/') && url.searchParams.get('q') === term;
      });
      await search.fill(term);
      await query;
      await check('邮件中心');
      await desktop.getByRole('complementary', { name: '邮件中心导航' }).waitFor();
      await check('运营总览');
    }
    await desktop.reload();
    await navigation(desktop).getByRole('link', { name: '运营总览' }).waitFor();
    assert.equal(Math.round((await shell.boundingBox()).width), 58);
    const hint = desktop.locator('.workspace-nav-hint');
    await navigation(desktop).getByRole('link', { name: '邮件中心' }).hover();
    await hint.filter({ hasText: '邮件中心' }).waitFor();
    await desktop.getByRole('link', { name: 'ShadeFlow 首页' }).focus();
    await desktop.keyboard.press('Tab');
    await hint.filter({ hasText: '运营总览' }).waitFor();
    await desktop.keyboard.press('Escape');
    await hint.waitFor({ state: 'hidden' });

    const notifications = desktop.getByRole('button', { name: '通知', exact: true });
    const account = desktop.getByRole('button', { name: '打开账户菜单' });
    const bellBox = await notifications.boundingBox();
    const accountBox = await account.boundingBox();
    assert.ok(bellBox.y + bellBox.height <= accountBox.y);
    assert.equal(bellBox.x + bellBox.width / 2, accountBox.x + accountBox.width / 2);
    await notifications.click();
    await desktop.getByRole('heading', { name: '待处理提醒', exact: true }).waitFor();
    const desktopPopup = await desktop.locator('#notification-panel').boundingBox();
    assert.ok(desktopPopup.x >= bellBox.x + bellBox.width);
    await desktop.keyboard.press('Escape');
    assert.equal(await notifications.getAttribute('aria-expanded'), 'false');
    await account.click();
    const accounts = desktop.getByRole('region', { name: '账户菜单' });
    await accounts.getByText('账户服务尚未接入', { exact: true }).waitFor();
    for (const name of ['编辑个人资料', '修改密码', '退出登录'])
      assert.ok(await accounts.getByRole('button', { name, exact: true }).isDisabled());

    const mobile = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      httpCredentials,
    });
    await mobile.goto(fixture.origin);
    assert.equal(await navigation(mobile).isVisible(), false);
    await mobile.getByRole('button', { name: '展开导航' }).click();
    await navigation(mobile).getByRole('link', { name: '邮件中心', exact: true }).click();
    await mobile.getByRole('complementary', { name: '邮件中心导航' }).waitFor();
    await navigation(mobile).waitFor({ state: 'hidden' });
    const mobileBell = mobile.getByRole('button', { name: '通知', exact: true });
    assert.equal(await mobileBell.isVisible(), false);
    await mobile.getByRole('button', { name: '展开导航' }).click();
    await mobileBell.click();
    await mobile.getByRole('heading', { name: '待处理提醒' }).waitFor();
    const mobilePopup = await mobile.locator('#notification-panel').boundingBox();
    const mobileBellBox = await mobileBell.boundingBox();
    assert.ok(mobilePopup.x >= 0 && mobilePopup.x + mobilePopup.width <= 390);
    assert.ok(mobilePopup.y + mobilePopup.height <= mobileBellBox.y);
    await mobile.keyboard.press('Escape');
    assert.equal(await mobileBell.getAttribute('aria-expanded'), 'false');
    assert.ok(await navigation(mobile).isVisible());
    await mobile.getByRole('button', { name: '打开账户菜单' }).click();
    await mobile.getByRole('region', { name: '账户菜单' }).waitFor();
    assert.ok(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    );
  },
);

test(
  '隔离演示里账户资料和密码可提交、失败后可重试，并可退出后重新登录',
  {
    skip: !executablePath,
    timeout: 45000,
  },
  async (t) => {
    const dev = await createServer({
      mode: 'workspace-shell-demo',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
      logLevel: 'silent',
    });
    t.after(() => dev.close());
    await dev.listen();
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const signIn = async (password) => {
      await page.getByLabel('账号', { exact: true }).fill('shell-reviewer');
      await page.getByLabel('密码', { exact: true }).fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
    };
    await page.goto(dev.resolvedUrls.local[0]);
    await signIn('workspace-demo-2026');
    const accountButton = page.getByRole('button', { name: '打开账户菜单' });
    const menu = page.getByRole('region', { name: '账户菜单' });
    await accountButton.click();
    await menu.getByText('shell-reviewer', { exact: true }).waitFor();
    await menu.getByRole('button', { name: '编辑个人资料' }).click();
    const profile = page.getByRole('dialog', { name: '编辑个人资料' });
    await profile.getByLabel('显示名称').fill('已核对的演示用户');
    await page.context().setOffline(true);
    await profile.getByRole('button', { name: '保存', exact: true }).click();
    await profile.getByText('账户服务暂时无法连接。请恢复网络后重试。', { exact: true }).waitFor();
    await page.context().setOffline(false);
    await profile.getByRole('button', { name: '保存', exact: true }).click();
    await profile.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 390, height: 844 });
    const drawer = page.getByRole('button', { name: '展开导航' });
    await drawer.click();
    await accountButton.click();
    await menu.getByText('已核对的演示用户', { exact: true }).waitFor();
    await menu.getByRole('button', { name: '修改密码' }).click();
    const change = page.getByRole('dialog', { name: '修改密码' });
    await change.waitFor();
    const bounds = await change.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
    const next = 'workspace-demo-updated';
    await change.getByLabel('当前密码', { exact: true }).fill('wrong');
    await change.getByLabel('新密码', { exact: true }).fill(next);
    await change.getByLabel('确认新密码', { exact: true }).fill('different-password');
    await change.getByRole('button', { name: '保存', exact: true }).click();
    await change.getByText('两次输入的新密码不一致。', { exact: true }).waitFor();
    await change.getByLabel('确认新密码', { exact: true }).fill(next);
    await change.getByRole('button', { name: '保存', exact: true }).click();
    await change.getByText('当前密码不正确。', { exact: true }).waitFor();
    await change.getByLabel('当前密码', { exact: true }).fill('workspace-demo-2026');
    await change.getByRole('button', { name: '保存', exact: true }).click();
    await change.waitFor({ state: 'hidden' });
    await accountButton.click();
    await menu.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('heading', { name: '登录 ShadeFlow' }).waitFor();
    assert.equal(await navigation(page).count(), 0);
    await signIn('workspace-demo-2026');
    await page.getByText('账号或密码不正确。', { exact: true }).waitFor();
    await signIn(next);
    await drawer.click();
    await accountButton.click();
    await menu.getByText('已核对的演示用户', { exact: true }).waitFor();
  },
);

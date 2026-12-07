import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startHunterAcceptance, demoKey } from './acceptance-hunter.mjs';

const executablePath = [
  process.env.MAIL_BROWSER_PATH,
  chromium.executablePath(),
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
].find((path) => path && existsSync(path));
assert.ok(executablePath, '请安装 Edge 或 Chromium，或设置 MAIL_BROWSER_PATH');
const browser = await chromium.launch({ executablePath });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

try {
  for (const [layout, viewport] of [
    ['桌面', { width: 1440, height: 900 }],
    ['移动', { width: 390, height: 844 }],
  ]) {
    const app = await startHunterAcceptance();
    const context = await browser.newContext({ viewport, hasTouch: layout === '移动' });
    try {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(app.url + '/leads');
      await page.getByRole('heading', { name: '客户库', exact: true }).waitFor();
      await page.getByRole('checkbox', { name: '选择本页客户', exact: true }).check();
      await button(page, '批量查找联系人').click();
      const hunter = page.getByRole('dialog', { name: '查找联系人 · Hunter' });
      assert.equal(await button(hunter, '查找 3 家客户的联系人').isEnabled(), false);
      const popup = page.waitForEvent('popup');
      await hunter.getByRole('link', { name: 'API 连接' }).click();
      const settings = await popup;
      await settings.getByLabel('Hunter API Key', { exact: true }).fill(demoKey);
      await button(settings, '保存全部修改').click();
      await settings.getByText('API 配置已保存', { exact: true }).waitFor();
      await button(settings, '测试已保存的 Hunter 连接').click();
      await settings.getByText(/Hunter 连接成功.*50/).waitFor();
      await settings.close();
      await button(hunter, '重新检查连接').click();
      await button(hunter, '查找 3 家客户的联系人').click();
      await button(hunter, '重试失败的 1 家').click();
      await hunter.getByText('Morgan Wilson · Head of Procurement', { exact: true }).waitFor();
      await button(hunter, '预览联系人变更').click();
      await button(hunter, '确认回填 4 项').click();
      await hunter.getByRole('heading', { name: '批次已确认' }).waitFor();
      assert.ok(
        await hunter.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return (
            bounds.left >= -1 &&
            bounds.right <= window.innerWidth + 1 &&
            el.scrollWidth <= el.clientWidth + 1
          );
        }),
        layout + '查询弹窗横向溢出',
      );
      await button(hunter, '关闭弹窗').click();

      const dossier = page.getByRole('dialog', { name: '客户档案' });
      await button(page, '查看 Harbour Blinds').click();
      await button(dossier, '联系方式').click();
      await dossier.getByText('alex@harbour.example.net', { exact: true }).waitFor();
      assert.equal(
        await dossier.getByText('jamie@harbour.example.net', { exact: true }).count(),
        0,
      );
      assert.equal(await dossier.locator('a[href="https://wa.me/61412345678"]').count(), 1);
      assert.equal(await dossier.locator('a[href="https://wa.me/61293744000"]').count(), 1);
      await button(dossier, '查找联系人').click();
      await button(hunter, '查找 1 家客户的联系人').click();
      await button(hunter, '预览联系人变更').click();
      await hunter.getByText('重复项', { exact: true }).first().waitFor();
      assert.equal(await hunter.getByText('Morgan Wilson', { exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      console.log(layout + '：连接配置、批量查询、重试、确认、详情单查通过');
    } finally {
      await context.close();
      await app.close();
    }
  }
} finally {
  await browser.close();
}

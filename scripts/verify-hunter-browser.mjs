import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import {
  startHunterAcceptance,
  demoKey,
  demoApolloKey,
  demoGatewayKey,
  gatewayBase,
} from './acceptance-hunter.mjs';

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
async function addConnection(page, provider, name, key, baseUrl) {
  await button(page, '添加连接').click();
  const select = page.getByRole('combobox', { name: '服务商', exact: true });
  assert.deepEqual(
    (await select.getByRole('option').allTextContents()).sort(),
    ['Apollo', 'Hunter', '兼容 HTTP'].sort(),
  );
  await select.selectOption(provider);
  await page.getByLabel('连接名称', { exact: true }).fill(name);
  if (baseUrl) await page.getByLabel('网关基础地址', { exact: true }).fill(baseUrl);
  await page.getByLabel('API Key', { exact: true }).fill(key);
  await button(page, '保存连接').click();
  const row = page.getByRole('listitem', { name, exact: true });
  await row.waitFor();
  await button(row, '测试连接').click();
  await page.getByText(new RegExp(name + ' 连接成功')).waitFor();
  await button(row, '设为当前连接').click();
  await row.getByText('当前使用', { exact: true }).waitFor();
  return row;
}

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
      const hunter = page.getByRole('dialog', { name: '查找联系人' });
      assert.equal(await button(hunter, '查找 3 家客户的联系人').isEnabled(), false);
      const popup = page.waitForEvent('popup');
      await hunter.getByRole('link', { name: 'API 连接' }).click();
      const settings = await popup;
      await addConnection(settings, 'http', '验收网关', demoGatewayKey, gatewayBase);
      await button(hunter, '重新检查连接').click();
      await button(hunter, '查找 3 家客户的联系人').click();
      await hunter.getByText('Alex Reeves · Procurement Director', { exact: true }).waitFor();
      await hunter.getByText('Morgan Wilson · Head of Procurement', { exact: true }).waitFor();
      await hunter.getByText(/服务商 兼容 HTTP.*验收网关/).waitFor();
      await button(hunter, '返回查询记录').click();
      await addConnection(settings, 'hunter', 'Hunter 团队', demoKey);
      await settings.close();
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
    const auto = await startHunterAcceptance(0, true, true);
    const autoContext = await browser.newContext({ viewport, hasTouch: layout === '移动' });
    try {
      const page = await autoContext.newPage();
      await page.goto(auto.url + '/settings?tab=contact-lookup');
      await addConnection(page, 'apollo', 'Apollo 团队', demoApolloKey);
      await page.goto(auto.url + '/automation');
      const checkbox = page.getByRole('checkbox', { name: '自动补查联系人' });
      await checkbox.waitFor();
      assert.equal(await checkbox.isChecked(), false);
      await checkbox.check();
      const scope = page.getByRole('group', { name: '适用评级' });
      const aGrade = scope.getByRole('checkbox', { name: 'A 级' });
      const bGrade = scope.getByRole('checkbox', { name: 'B 级' });
      assert.equal(await aGrade.isChecked(), true);
      assert.equal(await bGrade.isChecked(), false);
      await bGrade.check();
      await bGrade.uncheck();
      await page.getByText('选择国家或地区', { exact: false }).first().click();
      await page.getByRole('searchbox', { name: '搜索国家或地区' }).fill('Australia');
      await page.getByRole('checkbox', { name: /澳大利亚.*Australia/i }).check();
      await page.getByText('选择国家或地区', { exact: false }).first().click();
      await page.getByRole('spinbutton', { name: '本次新增客户目标' }).fill('5');
      await button(page, '开始获客').click();
      await page.locator('summary').filter({ hasText: '本轮新增（5）' }).click();
      await page.getByText(/联系人补查 · 已跳过 · 已有可通过商务邮箱联系/).waitFor();
      await page.getByText(/联系人补查 · 已跳过 · 评级不在本任务补查范围/).waitFor();
      await page.getByText(/联系人补查 · 查无目标联系人 · 服务商 Apollo/).waitFor();
      await page
        .getByText(/联系人补查 · 补查失败 · 服务商 Apollo · Apollo 团队 · Apollo 额度不足/)
        .waitFor();
      const found = page.locator('.batch-company-reason', { hasText: '找到候选联系人' });
      assert.match(await found.innerText(), /服务商 Apollo/);
      await found.getByRole('link', { name: '查看补查结果' }).click();
      const hunter = page.getByRole('dialog', { name: '查找联系人' });
      await hunter.getByText('Alex Reeves · Procurement Director', { exact: true }).waitFor();
      await button(hunter, '预览联系人变更').click();
      await button(hunter, '确认回填 3 项').click();
      await hunter.getByRole('heading', { name: '批次已确认' }).waitFor();
      assert.ok(await hunter.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      console.log(layout + '：获客开关、评级、跳过、查无结果、额度不足及回填通过');
    } finally {
      await autoContext.close();
      await auto.close();
    }
  }
} finally {
  await browser.close();
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

for (const width of [1280, 373]) {
  test(
    '正式构建从获客任务查看新来源并返回原任务 · ' + width,
    {
      skip: !process.env.SOURCE_PRODUCTION_URL,
    },
    async (t) => {
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      page.setDefaultTimeout(8000);
      await page.goto(process.env.SOURCE_PRODUCTION_URL + '/automation');
      const task = page.locator('#acquisition-create');
      const source = (name) => task.getByRole('checkbox', { name, exact: true });
      assert.ok(await source('官网').isChecked());
      await source('海关记录').check();
      await task.getByRole('button', { name: '按出口商查' }).click();
      await task.getByLabel('出口商名称').fill('验收出口商');
      await task.getByLabel('起始日期').fill('2026-04-01');

      for (const [name, fixture] of [
        ['展会名录', 'exhibitors.csv'],
        ['行业名录', 'members.csv'],
      ]) {
        await source(name).check();
        const preview = task.getByRole('region', { name: name + '导入' });
        await preview
          .getByLabel(name + '文件')
          .setInputFiles('tests/fixtures/acquisition-sources/' + fixture);
        await preview.getByRole('table').waitFor();
        assert.ok(await preview.getByRole('button', { name: '确认加入任务' }).isDisabled());
      }
      await task.getByRole('link', { name: '配置海关连接' }).click();
      await page.getByRole('heading', { name: '海关数据', exact: true }).waitFor();
      await page.getByLabel('API 密钥', { exact: false }).waitFor();
      assert.ok(await page.getByLabel('API 密钥', { exact: false }).isEnabled());
      assert.ok(await page.getByRole('button', { name: '保存配置' }).isDisabled());
      assert.ok(await page.getByRole('button', { name: '测试连接' }).isDisabled());
      await page.getByRole('link', { name: '返回原任务' }).click();
      assert.equal(await task.getByLabel('出口商名称').inputValue(), '验收出口商');
      assert.equal(await task.getByLabel('起始日期').inputValue(), '2026-04-01');
      for (const name of ['展会名录', '行业名录']) {
        assert.ok(await source(name).isChecked());
        await task
          .getByRole('region', { name: name + '导入' })
          .getByRole('table')
          .waitFor();
      }
      await page.getByText('展会和行业名录暂不可加入任务。取消勾选后可运行官网获客。').waitFor();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      assert.doesNotMatch(await page.locator('main').innerText(), /DEMO-CUSTOMS|样例提单|本地预览/);
    },
  );
}

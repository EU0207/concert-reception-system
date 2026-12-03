// 操作用モックで、入力欄と選択欄が同じ内側のフォーカス枠を持つことを確認する。

import { test, expect } from '@playwright/test';
import { expectInsetFieldFocus } from '../fixtures/form-focus.mjs';

test('UIモックの選択欄と公演情報の入力欄で枠が周囲の文字に重ならない', async ({ page }) => {
  await page.goto('http://127.0.0.1:4181/mock/index.html');
  const role = page.getByLabel('操作する役割・端末');
  await role.focus();
  await page.keyboard.press('Tab');
  await expectInsetFieldFocus(page.getByLabel('未読連絡数'));

  await page.getByRole('button', { name: '現在の公演を開く', exact: true }).click();
  const eventInfo = page.locator('section').filter({ has: page.getByRole('heading', { name: '1 公演情報と会場', exact: true }) });
  await eventInfo.getByRole('button', { name: '開く', exact: true }).click();
  const title = page.getByLabel('公演名', { exact: true });
  await expect(title).toBeVisible();
  await title.click();
  await expectInsetFieldFocus(title);
  await page.keyboard.press('Tab');
  await expectInsetFieldFocus(page.getByLabel('開催日時', { exact: true }));
});

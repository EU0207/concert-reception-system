// PCとスマートフォン幅で、変更案の発行から本人確認、管理者確定までの画面を確認する。

import { test, expect } from '@playwright/test';

const first = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000001/roles';
const second = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000002/roles';

test('DEPUTY339-UI01 本人だけに通知し、変更案を確認した本人と管理者がそれぞれ操作する', async ({ page }) => {
  await page.goto(first.replace('/roles', ''));
  await page.getByRole('link', { name: '代理管理者を任命' }).click();
  const row = page.locator('.staff-role-card').filter({ hasText: '受付 花子' });
  await expect(row).toContainText('一般受付担当者');
  await expect(row.getByRole('button', { name: '臨時運営担当者に任命', exact: true })).toBeVisible();
  await row.locator('summary').click();
  await page.getByRole('button', { name: '代理管理者への変更案を作成' }).click();
  await page.getByRole('button', { name: '変更案を発行' }).click();
  await expect(page.getByText('本人確認待ち', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '確定に進む' })).toBeDisabled();

  await page.getByRole('button', { name: '受付 太郎', exact: true }).click();
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText('対応が必要な通知はありません。')).toBeVisible();

  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByRole('button', { name: '通知 対応が必要' })).toBeVisible();
  await page.getByRole('button', { name: '通知 対応が必要' }).click();
  await page.getByRole('button', { name: '代理管理者への変更案を確認' }).click();
  await expect(page.getByRole('dialog').getByText('秋の室内楽コンサート')).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();

  await page.goto(second);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await page.goto(first);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await page.getByRole('button', { name: '通知 対応が必要' }).click();
  await page.getByRole('button', { name: '代理管理者への変更案を確認' }).click();
  await page.getByRole('button', { name: '本人確認する', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('現在のパスワードを入力してください。');
  await page.getByLabel('現在のパスワード').fill('fictional-preview');
  await page.getByRole('button', { name: '本人確認する', exact: true }).click();
  await expect(page.getByText('本人確認が完了しました。', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();

  await page.getByRole('button', { name: '管理者', exact: true }).click();
  await row.locator('summary').click();
  await expect(page.getByText('本人確認済み', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '確定に進む' }).click();
  await expect(page.getByRole('dialog')).toContainText('公演準備や当日の管理操作を代行');
  await page.getByRole('button', { name: '戻る', exact: true }).click();
  await expect(row).toContainText('一般受付担当者');
  await page.getByRole('button', { name: '確定に進む' }).click();
  await page.getByRole('button', { name: '最終確認へ' }).click();
  await page.getByRole('button', { name: '変更を確定', exact: true }).click();
  await expect(page.getByText('代理管理者への変更を確定しました。')).toBeVisible();
  await expect(row.getByText('代理管理者', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
});

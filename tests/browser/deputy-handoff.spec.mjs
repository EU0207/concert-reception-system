// PCとスマートフォン幅で、任命の送信、本人受理、準備完了と取消しを確認する。

import { test, expect } from '@playwright/test';

const first = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000001/roles';
const second = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000002/roles';

/** 最初の確認では通知を出さず、次の確認で任命を送る。 */
async function sendAppointment(page, row) {
  await row.locator('summary').click();
  await page.getByRole('button', { name: '代理管理者の任命を作成' }).click();
  await page.getByRole('button', { name: '任命内容を確認' }).click();
  await expect(page.getByRole('dialog')).toContainText('公演準備や当日の管理操作を代行');
  await expect(row.getByText('本人の受理待ち')).toHaveCount(0);
  await page.getByRole('button', { name: '任命を送る', exact: true }).click();
  await expect(row.getByText('本人の受理待ち', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '確定に進む' })).toHaveCount(0);
}

/** 本人の通知から任命を開く。 */
async function openAppointment(page) {
  await page.getByRole('button', { name: '通知 対応が必要' }).click();
  await page.getByRole('button', { name: '代理管理者への任命を確認' }).click();
}

test('DC343-T04・T07 通知を受けても一般受付を続け、本人が準備を終えると利用が始まる', async ({ page }) => {
  await page.goto(first.replace('/roles', ''));
  await page.getByRole('link', { name: '代理管理者を任命' }).click();
  const row = page.locator('.staff-role-card').filter({ hasText: '受付 花子' });
  await expect(row).toContainText('一般受付担当者');
  await expect(row.getByText('代理管理者候補', { exact: true })).toHaveCount(0);
  await sendAppointment(page, row);

  await page.getByRole('button', { name: '受付 太郎', exact: true }).click();
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText('対応が必要な通知はありません。')).toBeVisible();

  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByText('現在の役割は一般受付担当者です。')).toBeVisible();
  await openAppointment(page);
  await expect(page.getByRole('dialog').getByText('秋の室内楽コンサート')).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();

  await page.goto(second);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await page.goto(first);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await openAppointment(page);
  await expect(page.getByRole('button', { name: '追加準備を完了（見本）' })).toBeHidden();
  await page.getByRole('button', { name: '本人確認して受理する', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('現在のパスワードを入力してください。');
  await page.getByLabel('現在のパスワード').fill('fictional-preview');
  await page.getByRole('button', { name: '本人確認して受理する', exact: true }).click();
  await expect(page.getByText('任命を受理しました。', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(page.getByText('現在の役割は一般受付担当者です。')).toBeVisible();

  await page.getByRole('button', { name: '代理管理者への任命を確認' }).click();
  await page.getByRole('button', { name: '追加準備を完了（見本）' }).click();
  await expect(page.getByText('この端末で代理管理者として利用できます。')).toBeVisible();
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '管理者', exact: true }).click();
  await expect(row.getByText('代理管理者', { exact: true })).toBeVisible();
  await expect(row.getByText('代理管理者候補', { exact: true })).toHaveCount(0);
});

test('DC343-T05 受理後の取消しで追加準備の入口が失効する', async ({ page }) => {
  await page.goto(first);
  const row = page.locator('.staff-role-card').filter({ hasText: '受付 花子' });
  await sendAppointment(page, row);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await openAppointment(page);
  await page.getByLabel('現在のパスワード').fill('fictional-preview');
  await page.getByRole('button', { name: '本人確認して受理する', exact: true }).click();
  await expect(page.getByRole('button', { name: '追加準備を完了（見本）' })).toBeVisible();
  await page.getByRole('button', { name: '閉じる', exact: true }).click();

  await page.getByRole('button', { name: '管理者', exact: true }).click();
  await row.locator('summary').click();
  await expect(row.getByText('端末の追加準備待ち')).toBeVisible();
  await page.getByRole('button', { name: '任命を取り消す', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '変更案を取り消す', exact: true }).click();
  await expect(row.getByText('変更案を取り消しました。')).toBeVisible();
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByText('現在の役割は一般受付担当者です。')).toBeVisible();
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText('対応が必要な通知はありません。')).toBeVisible();
  await expect(page.getByRole('button', { name: '追加準備を完了（見本）' })).toHaveCount(0);
});

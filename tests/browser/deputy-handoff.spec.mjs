// PCとスマートフォン幅で、任命の送信、本人受理、準備完了と取消しを確認する。

import { test, expect } from '@playwright/test';

const first = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000001/roles';
const second = 'http://127.0.0.1:4181/#/events/00000000-0000-4000-8000-000000000002/roles';

/** 同じ変更ボタンから任命する役割を選ぶ。 */
async function chooseRole(page, row, role) {
  await row.getByRole('button', { name: '権限を変更する', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'スタッフの権限を変更' });
  await expect(dialog.getByRole('button', { name: '次へ' })).toBeDisabled();
  await dialog.getByLabel('変更先の役割').selectOption(role);
  await dialog.getByRole('button', { name: '次へ' }).click();
}

/** 最初の確認では通知を出さず、次の確認で任命を送る。 */
async function sendAppointment(page, row) {
  await chooseRole(page, row, 'deputy');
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
  const info = page.getByRole('button', { name: 'スタッフの役割の違いを確認' });
  const help = page.getByRole('region', { name: 'スタッフの役割の違い' });
  await expect(help).toBeHidden();
  await info.focus();
  await page.keyboard.press('Enter');
  await expect(help).toBeInViewport({ ratio: 0.99 });
  await expect(help.locator('dt')).toHaveText(['代理管理者', '臨時運営担当者', '一般受付担当者']);
  await page.keyboard.press('Escape');
  await expect(help).toBeHidden();
  await expect(info).toBeFocused();
  await info.click();
  await expect(help).toBeVisible();
  await page.getByRole('heading', { name: 'スタッフの役割変更', exact: true }).click();
  await expect(help).toBeHidden();
  await sendAppointment(page, row);
  await expect(row.getByRole('button', { name: '権限を変更する', exact: true })).toHaveCount(0);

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

/** 臨時権限を選択し、確認後に本人へ送る。 */
async function sendTemporary(page, row) {
  await chooseRole(page, row, 'temporary');
  await page.getByRole('checkbox', { name: 'すべて選択／解除', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: '手動受付', exact: true }).check();
  await expect(page.getByRole('dialog').getByText('各権限の説明を見る')).toHaveCount(0);
  await page.getByRole('button', { name: '変更内容を確認', exact: true }).click();
  await page.getByRole('button', { name: '任命を送る', exact: true }).click();
  await expect(row.getByText('本人の受理待ち', { exact: true })).toBeVisible();
}

test('臨時と代理の任命を一件ずつ扱い、一般受付を経由せずに双方向で切り替える', async ({ page }) => {
  await page.goto(first);
  const row = page.locator('.staff-role-card').filter({ hasText: '受付 花子' });
  await sendTemporary(page, row);
  await expect(row.getByText('一般受付担当者', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '権限を変更する', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await page.getByRole('button', { name: '通知 対応が必要' }).click();
  await page.getByRole('button', { name: '臨時運営担当者への任命を確認' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('listitem')).toHaveText(['手動受付']);
  await dialog.getByRole('button', { name: '任命を受理する' }).click();
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
  await expect(page.getByText('現在の役割は一般受付担当者です。')).toBeVisible();
  await page.getByRole('button', { name: '臨時運営担当者への任命を確認' }).click();
  await dialog.getByRole('button', { name: '追加準備を完了（見本）' }).click();
  await expect(page.getByText('この端末で臨時運営担当者として利用できます。')).toBeVisible();

  await page.getByRole('button', { name: '管理者', exact: true }).click();
  await sendAppointment(page, row);
  await expect(row.getByRole('button', { name: '権限を変更する', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await openAppointment(page);
  await dialog.getByLabel('現在のパスワード').fill('fictional-preview');
  await dialog.getByRole('button', { name: '本人確認して受理する' }).click();
  await dialog.getByRole('button', { name: '追加準備を完了（見本）' }).click();
  await expect(page.getByText('この端末で代理管理者として利用できます。')).toBeVisible();

  await page.getByRole('button', { name: '管理者', exact: true }).click();
  await sendTemporary(page, row);
  await expect(row.getByText('代理管理者', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await page.getByRole('button', { name: '通知 対応が必要' }).click();
  await page.getByRole('button', { name: '臨時運営担当者への任命を確認' }).click();
  await dialog.getByRole('button', { name: '任命を受理する' }).click();
  await dialog.getByRole('button', { name: '追加準備を完了（見本）' }).click();
  await expect(page.getByText('この端末で臨時運営担当者として利用できます。')).toBeVisible();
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
  await expect(row.getByText('端末の追加準備待ち')).toBeVisible();
  await page.getByRole('button', { name: '任命を取り消す', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '任命を取り消す', exact: true }).click();
  await expect(page.getByText('任命を取り消しました。')).toBeVisible();
  await page.getByRole('button', { name: '受付 花子', exact: true }).click();
  await expect(page.getByText('現在の役割は一般受付担当者です。')).toBeVisible();
  await page.getByRole('button', { name: '通知', exact: true }).click();
  await expect(page.getByText('対応が必要な通知はありません。')).toBeVisible();
  await expect(page.getByRole('button', { name: '追加準備を完了（見本）' })).toHaveCount(0);
});

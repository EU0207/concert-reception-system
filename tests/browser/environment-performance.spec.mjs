// PC・スマートフォン幅で、架空の管理者が公演を作り、代表者が開けることを確認する。

import { test, expect } from '@playwright/test';

test('ENV344-B01 管理者の作成時に代表者も登録し、代理には割り当てない', async ({ page }) => {
  await page.goto('http://127.0.0.1:4181/#/events');
  await page.getByRole('button', { name: '新しい公演を作成' }).click();
  await page.getByLabel('公演名', { exact: true }).fill('架空の新しい公演');
  await page.getByLabel('公演日', { exact: true }).fill('2099-10-10');
  await page.getByLabel('会場名', { exact: true }).fill('架空会場');
  await page.getByRole('dialog').getByRole('button', { name: '公演を作成', exact: true }).click();
  await expect(page.getByRole('heading', { name: '架空の新しい公演' })).toBeVisible();
  await expect(page.getByRole('link', { name: '代理管理者の招待へ' })).toHaveCount(0);
  await page.getByRole('button', { name: 'この端末を登録' }).click();
  await page.getByRole('link', { name: '代理管理者の招待へ' }).click();
  await page.getByRole('button', { name: '代理管理者として招待', exact: true }).click();
  const invitation = page.getByRole('dialog', { name: '代理管理者として招待' });
  await expect(invitation.getByText('参加時の役割は一般受付担当者です。')).toBeVisible();
  await invitation.getByLabel('招待先メールアドレス').fill('candidate@example.invalid');
  await invitation.getByRole('button', { name: '任命内容を確認' }).click();
  await expect(invitation.getByRole('heading', { name: '代理管理者への任命を確認' })).toBeVisible();
  await expect(invitation.getByText('架空の新しい公演', { exact: true })).toBeVisible();
  await expect(invitation.getByLabel('招待先メールアドレス')).toBeHidden();
  const actions = invitation.locator('.dialog-actions');
  const back = actions.getByRole('button', { name: '入力に戻る' });
  const issue = actions.getByRole('button', { name: 'リンクを発行' });
  const [backBox, issueBox] = await Promise.all([back.boundingBox(), issue.boundingBox()]);
  expect(backBox.x + backBox.width).toBeLessThan(issueBox.x);
  expect(Math.abs(backBox.y - issueBox.y)).toBeLessThan(1);
  await back.click();
  await expect(back).toBeHidden();
  await expect(invitation.getByLabel('招待先メールアドレス')).toHaveValue('candidate@example.invalid');
  await invitation.getByRole('button', { name: '任命内容を確認' }).click();
  await invitation.getByRole('button', { name: 'リンクを発行' }).click();
  await page.getByRole('dialog', { name: '招待リンクを発行しました' }).getByRole('button', { name: '閉じる' }).click();
  const candidateRow = page.locator('article').filter({ hasText: 'candidate@example.invalid' });
  const candidateBadge = candidateRow.getByText('代理管理者への任命', { exact: true });
  await expect(candidateBadge).toBeVisible();
  const issuedBackground = await candidateRow.getByText('発行済み', { exact: true })
    .evaluate(badge => getComputedStyle(badge).backgroundColor);
  await expect(candidateBadge).not.toHaveCSS('background-color', issuedBackground);
  await page.getByRole('link', { name: '← 公演の準備へ', exact: true }).click();
  await page.getByRole('link', { name: '代理管理者を任命' }).click();
  await expect(page.getByRole('heading', { name: '代表者（見本）' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '管理者（見本）' })).toBeVisible();
  await page.getByRole('link', { name: '← 公演の準備へ', exact: true }).click();
  await page.getByRole('link', { name: '← 公演一覧へ', exact: true }).click();
  await page.getByRole('button', { name: '代理管理者', exact: true }).click();
  await expect(page.getByRole('button', { name: '新しい公演を作成' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /架空の新しい公演/ })).toHaveCount(0);
  await page.getByRole('button', { name: '代表者', exact: true }).click();
  await page.getByRole('link', { name: /架空の新しい公演/ }).click();
  await expect(page.getByRole('button', { name: 'この端末を登録' })).toBeVisible();
});

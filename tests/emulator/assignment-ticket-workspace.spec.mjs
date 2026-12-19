// 製品の公演詳細から一括座席設定・発券管理画面を通常SDKで操作する。

import { test,expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test('TICKET112-U01 一括割当と一括発券を管理画面で確定する',async({page})=>{
  test.setTimeout(90000);
  const config={schemaVersion:1,appVersion:'0.1.0',environmentId:randomUUID(),environmentType:'evaluation-firebase',
    environmentName:'架空の管理環境',firebase:{apiKey:'demo-key',authDomain:'localhost',projectId:'demo-concert-reception-product',
      appId:'demo-web',databaseURL:'https://demo-concert-reception-product-default-rtdb.firebaseio.com/'}};
  await page.route('**/app-config.json',route=>route.fulfill({json:config}));
  await page.goto('http://127.0.0.1:4181/tests/emulator/assignment-ticket-review.html');
  await expect(page.getByRole('heading',{name:'お客様の席を設定'})).toBeVisible({timeout:60000});
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  const selectAll=page.getByRole('checkbox',{name:'対象のお客様をすべて選択・解除'});
  const first=page.getByRole('checkbox',{name:'架空太郎を選択'});
  await expect(selectAll).not.toBeChecked();
  await first.check();
  await expect(selectAll).toHaveJSProperty('indeterminate',true);
  await selectAll.click();
  await expect(selectAll).toBeChecked();
  await expect(selectAll).toHaveJSProperty('indeterminate',false);
  await expect(page.getByRole('checkbox',{name:'架空花子を選択'})).toBeChecked();
  await selectAll.click();
  await expect(first).not.toBeChecked();
  await expect(selectAll).not.toBeChecked();
  await selectAll.click();
  await expect(selectAll).toBeChecked();
  await page.getByRole('button',{name:'一括割当案を作成'}).click();
  await expect(page.getByText('確定前の割当案',{exact:true})).toHaveCount(8);
  await page.getByRole('button',{name:'席設定を確定',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'確定する',exact:true}).click();
  await expect(page.getByText('8人分の席設定を確定しました。')).toBeVisible();
  await expect(page.locator('td').getByText('席設定済み',{exact:true})).toHaveCount(8);
  await page.getByRole('link',{name:'チケットデータ出力へ'}).click();
  await expect(page.getByRole('heading',{name:'QR資格の発行'})).toBeVisible();
  await expect(selectAll).not.toBeChecked();
  await first.check();
  await expect(selectAll).toHaveJSProperty('indeterminate',true);
  await selectAll.click();
  await expect(selectAll).toBeChecked();
  await expect(selectAll).toHaveJSProperty('indeterminate',false);
  await page.getByRole('button',{name:'選択したお客様のQR資格を発行'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'発行する',exact:true}).click();
  await expect(page.getByText('8人分のQR資格を発行しました。')).toBeVisible();
  await expect(page.locator('td').getByText('QR資格発行済み',{exact:true})).toHaveCount(8);
  await expect(page.locator('td').getByText(/^確認コード /)).toHaveCount(8);
  await page.reload();
  await expect(page.locator('td').getByText('QR資格発行済み',{exact:true})).toHaveCount(8);
  await expect(page.getByRole('button',{name:'選択したお客様のQR資格を発行'})).toBeDisabled();
  await expect(selectAll).toBeDisabled();
});

// 架空の所属索引からグループの全員分を製品画面で確定する試験。
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

test('GROUP106-U01 連席、個別指定と固定、固定解除、再配置、直前取消し',async({page})=>{
  test.setTimeout(90000);
  const businessRequests=[];
  page.on('websocket',socket=>{
    if(new URL(socket.url()).port!=='9100')return;
    socket.on('framesent',({payload})=>{
      try{const request=JSON.parse(payload).d;
        if(['g','p','m'].includes(request?.a)&&/\/performances\/[^/]+(?:\/(event|customer|head)(?:\/|$)|$)/.test(request.b?.p??''))businessRequests.push(request.a);
      }catch{ /* 分割送信の長いフレームは短い操作の計測対象外。 */ }
    });
  });
  const config={schemaVersion:1,appVersion:'0.1.0',environmentId:randomUUID(),environmentType:'evaluation-firebase',
    environmentName:'架空の管理環境',firebase:{apiKey:'demo-key',authDomain:'localhost',projectId:'demo-concert-reception-product',
      appId:'demo-web',databaseURL:'https://demo-concert-reception-product-default-rtdb.firebaseio.com/'}};
  await page.route('**/app-config.json',route=>route.fulfill({json:config}));
  await page.goto('http://127.0.0.1:4181/tests/emulator/assignment-ticket-review.html?groups=1');
  const tab=page.getByRole('tab',{name:'グループ 2件'});
  await expect(tab).toBeVisible({timeout:60000});
  await tab.click();
  const beforePreview=businessRequests.length;
  const canvas=page.locator('.assignment-seat-map');
  const confirm=page.getByRole('button',{name:'グループの席設定を確定'});
  await page.getByRole('button',{name:'連席の割当案を作成'}).click();
  await expect(canvas.locator('.assignment-map-planned.seat-tile')).toHaveCount(3);
  expect(businessRequests.length).toBe(beforePreview);
  await confirm.click();
  await expect(page.getByRole('tab',{name:'席設定済み 3件'})).toBeVisible();
  await page.getByRole('tab',{name:'席設定済み 3件'}).click();
  await expect(page.getByRole('button',{name:'グループの席設定を開く'})).toHaveCount(3);
  await page.getByRole('button',{name:'グループの席設定を開く'}).first().click();
  await page.getByRole('button',{name:'席を個別指定'}).click();
  for(const index of [3,6,12])await canvas.locator('.seat-tile').nth(index).click();
  await page.getByRole('textbox',{name:'個別指定の理由（必須）'}).fill('架空の席希望');
  await page.getByRole('button',{name:'指定した席を確認'}).click();
  await expect(confirm).toBeVisible();
  await confirm.click();
  await expect(page.getByText('固定済み',{exact:true})).toBeVisible();
  const fixedSeats=await page.locator('.assignment-table tbody tr td:nth-child(2)').allTextContents();
  await page.getByRole('button',{name:'固定を解除'}).click();
  await expect(confirm).toBeVisible();await confirm.click();
  await expect(page.getByText('固定なし',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'連席へ再配置'})).toBeEnabled();
  await page.getByRole('button',{name:'連席へ再配置'}).click();
  await expect(confirm).toBeVisible();await confirm.click();
  await expect(page.getByRole('button',{name:'直前の再配置を戻す'})).toBeEnabled();
  await page.reload();
  await expect(tab).toBeVisible();await tab.click();
  await expect(page.getByRole('button',{name:'直前の再配置を戻す'})).toBeEnabled();
  await page.getByRole('button',{name:'直前の再配置を戻す'}).click();
  await expect(confirm).toBeVisible();await confirm.click();
  await expect(page.getByText('固定済み',{exact:true})).toBeVisible();
  expect(await page.locator('.assignment-table tbody tr td:nth-child(2)').allTextContents()).toEqual(fixedSeats);
});

// 緊急席の既存構成情報から変更種別と理由を選択時だけ表示することを確認する。
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

test('ASSIGN106-T35 緊急席の詳細表示は割当や通信を増やさない',async({page})=>{
  test.setTimeout(90000);
  const requests=[];
  page.on('websocket',socket=>{
    if(new URL(socket.url()).port!=='9100')return;
    socket.on('framesent',({payload})=>{
      try{
        const request=JSON.parse(payload).d;
        if(['g','p','m'].includes(request?.a)&&/\/performances\/[^/]+(?:\/(event|customer|head)(?:\/|$)|$)/.test(request.b?.p??''))requests.push(request.a);
      }catch{ /* 分割送信は計測対象外。 */ }
    });
  });
  const config={schemaVersion:1,appVersion:'0.1.0',environmentId:randomUUID(),environmentType:'evaluation-firebase',
    environmentName:'架空の管理環境',firebase:{apiKey:'demo-key',authDomain:'localhost',projectId:'demo-concert-reception-product',
      appId:'demo-web',databaseURL:'https://demo-concert-reception-product-default-rtdb.firebaseio.com/'}};
  await page.route('**/app-config.json',route=>route.fulfill({json:config}));
  await page.goto('http://127.0.0.1:4181/tests/emulator/assignment-ticket-review.html?emergency=1');
  await expect(page.getByRole('heading',{name:'お客様の席を割り当てる'})).toBeVisible({timeout:60000});
  const canvas=page.locator('.assignment-seat-map');
  const marked=canvas.locator('.assignment-emergency-seat');
  const details=canvas.locator('.assignment-emergency-details');
  await expect(marked).toHaveCount(3);
  await expect(details).not.toBeVisible();
  const before=requests.length;
  for(const [index,kind,reason] of [[0,'緊急追加です','追加の補助席'],[1,'緊急の席番号変更です','表記を会場に合わせた'],[2,'緊急の席位置変更です','通路を確保した']]){
    await marked.nth(index).click();
    await expect(marked.nth(index)).toHaveAttribute('aria-pressed','true');
    await expect(details).toContainText(kind);
    await expect(details).toContainText(reason);
  }
  await marked.nth(2).click();
  await expect(details).not.toBeVisible();
  await marked.nth(0).focus();
  await marked.nth(0).press('Enter');
  await expect(details).toContainText('緊急追加です');
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  await page.getByRole('checkbox',{name:'架空太郎を選択'}).check();
  await marked.nth(0).click();
  await expect(marked.nth(0)).toHaveClass(/assignment-map-planned/);
  await expect(details).toContainText('追加の補助席');
  expect(requests.length).toBe(before);
});

// 購入者単位の初回連席と確定後の独立した座席変更を通常画面で確認する。
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

test('BUYER387-U01 初回連席と分割確認、確定後の個別席替え',async({page})=>{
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
  const fixture={schemaVersion:1,appVersion:'0.1.0',environmentId:randomUUID(),environmentType:'evaluation-firebase',environmentName:'架空の確認環境',
    firebase:{apiKey:'demo-key',authDomain:'localhost',projectId:'demo-concert-reception-product',appId:'demo-web',databaseURL:'https://demo-concert-reception-product-default-rtdb.firebaseio.com/'}};
  await page.route('**/app-config.json',route=>route.fulfill({json:fixture}));
  await page.goto('http://127.0.0.1:4181/tests/emulator/assignment-ticket-review.html?buyers=1');
  await expect(page.getByRole('heading',{name:'お客様の席を設定'})).toBeVisible({timeout:60000});
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  const listBounds=await page.locator('.assignment-table').boundingBox();
  const mapBounds=await page.locator('.assignment-seat-map').boundingBox();
  const filterBounds=await page.getByRole('combobox',{name:'表示する対象'}).boundingBox();
  expect(listBounds.y).toBeGreaterThan(filterBounds.y);
  expect(listBounds.x<mapBounds.x||listBounds.y<mapBounds.y).toBeTruthy();
  const beforePreview=businessRequests.length;
  await page.getByRole('checkbox',{name:'架空山田（4席）を選択'}).check();
  await expect(page.getByText('4人を選択中')).toBeVisible();
  const canvas=page.locator('.assignment-seat-map');
  const purchaseRow=page.getByRole('row').filter({has:page.getByRole('checkbox',{name:'架空山田（4席）を選択'})});
  await expect(purchaseRow.getByRole('cell',{name:'4席',exact:true})).toBeVisible();
  const current=canvas.getByRole('status',{name:'選択中のお客様'});
  await expect(current).toContainText('架空山田');
  await expect(current).toContainText('0 / 4席');
  const other=page.getByRole('checkbox',{name:'架空三郎を選択'});
  await other.check();
  await expect(current).toHaveClass(/assignment-selection-multiple/);
  await expect(current).toContainText('複数選択中');
  await expect(current).toContainText('2組・5席');
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'2階 バルコニー'});
  await expect(current).toContainText('2組・5席');
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'1階 ホール'});
  await other.uncheck();
  await expect(current).toHaveClass(/assignment-selection-single/);
  await expect(current).toContainText('架空山田');
  await page.getByRole('checkbox',{name:'架空山田（4席）を選択'}).uncheck();
  await expect(current).toHaveClass(/assignment-selection-none/);
  await expect(current).toContainText('未選択');
  await page.getByRole('checkbox',{name:'架空山田（4席）を選択'}).check();
  for(let i=1;i<=4;i++){
    await canvas.getByRole('button',{name:new RegExp('A-'+i+' 空席')}).click();
    await expect(current).toContainText(i+' / 4席');
  }
  await expect(purchaseRow).toContainText('A-1 他');
  await page.getByRole('button',{name:'一括割当案を作成'}).click();
  for(let i=1;i<=4;i++)await expect(canvas.getByRole('button',{name:new RegExp('A-'+i+' 今回の割当予定 架空山田'+i)})).toBeVisible();
  const plannedSeat=canvas.getByRole('button',{name:/A-1 今回の割当予定/});
  await plannedSeat.click();
  await expect(plannedSeat).toHaveAttribute('aria-pressed','true');
  await plannedSeat.click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await plannedSeat.click();
  await canvas.locator('.seat-stage-label').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await expect(purchaseRow).toContainText('A-1 他');
  await expect(current).toContainText('4 / 4席');
  await plannedSeat.click();
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'2階 バルコニー'});
  await canvas.locator('.seat-tile.assignment-map-available').first().click();
  await page.getByRole('button',{name:'席設定を確定',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('連席を確保できていないお客様がいます。');
  expect(businessRequests.length).toBe(beforePreview);
  await page.getByRole('dialog').getByRole('button',{name:'入力に戻る'}).click();
  await page.getByRole('button',{name:'席設定を確定',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'確定する'}).click();
  await page.getByRole('tab',{name:'席設定済み 4件'}).click();
  const first=page.getByRole('row').filter({has:page.getByText('架空山田1',{exact:true})});
  const before=await first.locator('td').nth(1).innerText();
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.locator('.seat-tile[aria-pressed=true]').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.locator('.seat-stage-label').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'1階 ホール'});
  await canvas.locator('.seat-tile.assignment-map-available').first().click();
  await expect(page.getByRole('dialog')).not.toContainText('連席を確保できていない');
  await page.getByRole('dialog').getByRole('button',{name:'変更を確定'}).click();
  await expect(first.locator('td').nth(1)).not.toHaveText(before);
  for(let i=1;i<=4;i++){
    const row=page.getByRole('row').filter({has:page.getByText('架空山田'+i,{exact:true})});
    await row.getByRole('button',{name:'席設定を解除'}).click();
    await page.getByRole('dialog').getByRole('button',{name:'解除する'}).click();
    await expect(row).toHaveCount(0);
  }
  await page.getByRole('tab',{name:'席未設定 8件'}).click();
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  await page.getByRole('checkbox',{name:'架空山田（4席）を選択'}).check();
  await expect(page.getByText('4人を選択中')).toBeVisible();
  await page.getByRole('button',{name:'一括割当案を作成'}).click();
  await page.getByRole('button',{name:'席設定を確定',exact:true}).click();
  await expect(page.getByRole('dialog')).not.toContainText('連席を確保できていない');
});

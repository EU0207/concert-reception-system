// 購入者単位の初回連席と確定後の独立した座席変更を通常画面で確認する。
import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';

test('BUYER387-U01 初回連席と分割確認、確定後の個別席替え',async({page},testInfo)=>{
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
  await expect(page.getByRole('heading',{name:'お客様の席を割り当てる'})).toBeVisible({timeout:60000});
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  const listBounds=await page.locator('.assignment-table').boundingBox();
  const mapBounds=await page.locator('.assignment-seat-map').boundingBox();
  const filterBounds=await page.getByRole('combobox',{name:'表示する対象'}).boundingBox();
  expect(listBounds.y).toBeGreaterThan(filterBounds.y);
  expect(listBounds.x<mapBounds.x||listBounds.y<mapBounds.y).toBeTruthy();
  const beforePreview=businessRequests.length;
  const unassigned=page.locator('.assignment-customer-column');
  const purchaseRow=unassigned.getByRole('row').filter({hasText:'架空山田'});
  const purchase=page.getByRole('checkbox',{name:'架空山田（4席）を選択'});
  const other=page.getByRole('checkbox',{name:'架空三郎を選択'});
  const canvas=page.locator('.assignment-seat-map');
  const viewport=canvas.getByRole('region',{name:'座席表の表示範囲'});
  const helpTrigger=canvas.getByRole('button',{name:'座席表の見方・操作方法'});
  const help=canvas.locator('.help-popover');
  await expect(help).not.toBeVisible();
  const beforeHelp=await viewport.boundingBox();
  await helpTrigger.click();
  await expect(help).toBeVisible();
  await expect(help).toContainText('今回の割当予定');
  await expect(help.locator('ol li')).toHaveText(['お客様リストから対象者を選ぶ','選択中に空席を選ぶ']);
  await expect(help).toContainText('ドラッグ＆ドロップ（スマートフォンでは長押し）でも席の割当・交換ができます。');
  const legendPositions=await help.locator('.assignment-legend-item').evaluateAll(items=>items.map(item=>item.getBoundingClientRect().top));
  expect(new Set(legendPositions).size).toBe(1);
  await expect(help.locator('h3')).toHaveCSS('margin-bottom','12px');
  await expect(help.locator('p').first()).toHaveCSS('color','rgb(38, 54, 50)');
  expect((await viewport.boundingBox()).height).toBe(beforeHelp.height);
  await helpTrigger.click();
  await expect(help).not.toBeVisible();

  const zoomIn=canvas.getByRole('button',{name:'座席表を拡大'});
  const zoomOut=canvas.getByRole('button',{name:'座席表を縮小'});
  // ボタンへスクロールした後、縮小・拡大で表示枠と操作位置が変わらないことを確認する。
  await zoomIn.scrollIntoViewIfNeeded();
  const initial=await viewport.boundingBox();
  const buttonPosition=await zoomIn.boundingBox();
  await expect(viewport).toHaveCSS('overflow-x','scroll');
  await expect(viewport).toHaveCSS('overflow-y','scroll');
  for(let i=0;i<5;i++)await zoomOut.click();
  await expect(canvas.getByText('表示倍率 50%')).toBeVisible();
  expect((await viewport.boundingBox()).height).toBe(initial.height);
  expect((await zoomIn.boundingBox()).y).toBeCloseTo(buttonPosition.y,0);
  for(let i=0;i<15;i++)await zoomIn.click();
  await expect(canvas.getByText('表示倍率 200%')).toBeVisible();
  expect((await viewport.boundingBox()).height).toBe(initial.height);
  expect((await zoomIn.boundingBox()).y).toBeCloseTo(buttonPosition.y,0);
  await canvas.getByRole('button',{name:'標準倍率で左上へ'}).click();
  const current=canvas.getByRole('status',{name:'選択中のお客様'});
  const draft=page.locator('.assignment-draft-table');
  await purchase.check();
  await expect(current).toContainText('架空山田1');
  await expect(current).toContainText('1 / 4席');
  await other.check();
  await expect(current).toHaveClass(/assignment-selection-multiple/);
  await expect(current).toContainText('2組・残り 5席');
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'2階 バルコニー'});
  await expect(current).toContainText('架空山田1');
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'1階 ホール'});
  await canvas.locator('.seat-stage-label').click();
  await expect(current).toContainText('未選択');
  await expect(purchase).not.toBeChecked();
  await expect(other).not.toBeChecked();
  let firstIndex=1;
  if(testInfo.project.name==='desktop'){
    await purchaseRow.dragTo(canvas.getByRole('button',{name:/A-1 空席/}));
    await expect(draft.locator('tbody tr')).toHaveCount(1);
    await expect(current).toContainText('架空山田2');
    firstIndex=2;
  }else{
    // 実際のタッチ入力で長押し・移動・解除を検証する。
    const destination=canvas.getByRole('button',{name:/A-1 空席/});
    await purchaseRow.scrollIntoViewIfNeeded();
    const source=await purchaseRow.locator('td').nth(1).boundingBox();
    const session=await page.context().newCDPSession(page);
    const start={x:source.x+source.width/2,y:source.y+source.height/2};
    await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
    await expect(purchaseRow).toHaveClass(/assignment-touch-dragging/);
    // スマートフォンでは一覧と座席表が縦に並ぶので、端で自動スクロールする。
    await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x,y:page.viewportSize().height-15}]});
    await expect.poll(async()=>{
      const box=await destination.boundingBox();
      return box.y+box.height/2<page.viewportSize().height-100;
    },{timeout:10000}).toBeTruthy();
    await expect(purchaseRow).toHaveClass(/assignment-touch-dragging/);
    await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:start.x,y:page.viewportSize().height/2}]});
    // 端スクロールを止めてから位置を再取得する。
    await expect.poll(async()=>{
      const end=await destination.boundingBox();
      await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:end.x+end.width/2,y:end.y+end.height/2}]});
      return (await destination.getAttribute('class')).includes('assignment-drop-target');
    }).toBeTruthy();
    await expect(destination).toHaveClass(/assignment-drop-target/);
    await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await expect(draft.locator('tbody tr')).toHaveCount(1);
    await expect(current).toContainText('架空山田2');
    firstIndex=2;
    await session.detach();
  }
  await other.check();
  for(let i=firstIndex;i<=4;i++){
    const empty=canvas.getByRole('button',{name:new RegExp('A-'+i+' 空席')});
    await expect(current).toContainText('架空山田'+i);
    await expect(current).toContainText(i+' / 4席');
    await empty.click();
    await expect(draft.locator('tbody tr')).toHaveCount(i);
    if(i<4)await expect(purchaseRow).toContainText((4-i)+' / 4席');
  }
  await expect(purchaseRow).toHaveCount(0);
  await expect(current).toContainText('架空三郎');
  await canvas.getByRole('button',{name:/B-1 空席/}).click();
  await expect(current).toContainText('割当完了');
  await expect(other).toHaveCount(0);
  // 通常のIDトークン更新を模擬し、同じ本人と端末の割当案が消えないことを確認する。
  const renewed=await page.evaluate(async config=>{
    const {createFirebasePrincipals}=await import('/src/adapters/firebase/principals.ts');
    const {refreshFictionalTokens}=await import('/tests/emulator/sdk-fixture.mjs');
    return refreshFictionalTokens(createFirebasePrincipals(config,9291));
  },fixture);
  expect(renewed).toBeTruthy();
  await expect(draft.locator('tbody tr')).toHaveCount(5);
  await page.getByRole('link',{name:'← 公演詳細へ'}).click();
  const leave=page.getByRole('dialog',{name:'変更が保存されていません'});
  await expect(leave.getByRole('button',{name:'保存せず移動'})).toHaveCSS('background-color','rgb(255, 240, 239)');
  await expect(leave.getByRole('button',{name:'保存して移動'})).toHaveClass('button');
  await expect(leave.getByRole('button',{name:'編集を続ける'})).toHaveClass('button secondary');
  await leave.getByRole('button',{name:'保存せず移動'}).click();
  const discard=page.getByRole('dialog',{name:'編集内容を破棄しますか？'});
  await expect(discard).toContainText('保存していない編集内容が失われます');
  await expect(discard.getByRole('button',{name:'破棄して移動'})).toHaveClass('button danger');
  await expect(discard.getByRole('button',{name:'戻る'})).toBeFocused();
  await discard.getByRole('button',{name:'戻る'}).click();
  await expect(leave).toBeVisible();
  await leave.getByRole('button',{name:'編集を続ける'}).click();
  await expect(draft.locator('tbody tr')).toHaveCount(5);
  const returnRow=draft.getByRole('row').filter({hasText:'架空三郎'});
  await expect(returnRow.getByRole('button',{name:'席を変更'})).toBeVisible();
  await returnRow.getByRole('button',{name:'取り消す'}).click();
  const removal=page.getByRole('dialog',{name:'割当を取り消す'});
  await expect(removal).toContainText('架空三郎');
  await expect(removal).toContainText('B-1');
  await removal.getByRole('button',{name:'キャンセル'}).click();
  await expect(returnRow).toBeVisible();
  await canvas.getByRole('button',{name:/B-1 今回の割当予定/}).click();
  await canvas.getByRole('button',{name:'取り消す'}).click();
  await removal.getByRole('button',{name:'取り消す'}).click();
  await expect(other).toBeVisible();
  await expect(draft.locator('tbody tr')).toHaveCount(4);
  const plannedSeat=canvas.getByRole('button',{name:/A-1 今回の割当予定/});
  if(testInfo.project.name==='desktop'){
    const draftName=draft.getByRole('cell',{name:'架空山田1',exact:true});
    const destination=canvas.getByRole('button',{name:/B-2 空席/});
    // ドラッグ元と移動先をあらかじめ表示し、移動先の自動スクロールで元の座標を失わないようにする。
    await draftName.scrollIntoViewIfNeeded();
    await destination.scrollIntoViewIfNeeded();
    const sourceBox=await draftName.boundingBox();
    const destinationBox=await destination.boundingBox();
    const middle=(Math.min(sourceBox.y,destinationBox.y)+Math.max(sourceBox.y+sourceBox.height,destinationBox.y+destinationBox.height))/2;
    await page.evaluate(y=>window.scrollBy({top:y-window.innerHeight/2,behavior:'instant'}),middle);
    await expect(draftName).toBeInViewport();
    await expect(destination).toBeInViewport();
    await draftName.dragTo(destination);
    await expect(canvas.getByRole('button',{name:/B-2 今回の割当予定 架空山田1/})).toBeVisible();
    await canvas.getByRole('button',{name:/B-2 今回の割当予定/}).dragTo(canvas.getByRole('button',{name:/A-1 空席/}));
    const first=canvas.getByRole('button',{name:/A-1 今回の割当予定/});
    const second=canvas.getByRole('button',{name:/A-2 今回の割当予定/});
    // 隣接席へも通常のマウス移動でドラッグ開始と移動先の強調を確認する。
    const dragSwap=async()=>{
      await first.scrollIntoViewIfNeeded();
      await second.scrollIntoViewIfNeeded();
      // 自動スクロールが発生する画面端を避け、両席を中央付近に置く。
      await first.evaluate(cell=>cell.scrollIntoView({block:'center',inline:'nearest'}));
      const from=await first.boundingBox(),to=await second.boundingBox();
      await page.mouse.move(from.x+from.width/2,from.y+from.height/2);
      await page.mouse.down();
      await page.mouse.move(to.x+to.width/2,to.y+to.height/2,{steps:10});
      await page.mouse.move(to.x+to.width/2+1,to.y+to.height/2);
      await expect(second).toHaveClass(/assignment-drop-target/);
      await page.mouse.up();
    };
    await dragSwap();
    const exchange=page.getByRole('dialog',{name:'席を交換'});
    await expect(exchange).toContainText('架空山田1');
    await expect(exchange.locator('.assignment-swap-person')).toHaveText(['架空山田1','架空山田2']);
    await expect(exchange.locator('.assignment-swap-number')).toHaveText(['A-1','A-2','A-2','A-1']);
    await expect(exchange.locator('.assignment-swap-caption')).toHaveText(['変更前','変更後','変更前','変更後']);
    await expect(exchange.locator('.assignment-swap-after .assignment-swap-number')).toHaveText(['A-2','A-1']);
    await expect(exchange).toContainText('架空山田2');
    await exchange.getByRole('button',{name:'キャンセル'}).click();
    await expect(first).toHaveAccessibleName(/架空山田1/);
    await dragSwap();
    await exchange.getByRole('button',{name:'交換する'}).click();
    await expect(first).toHaveAccessibleName(/架空山田2/);
    await expect(second).toHaveAccessibleName(/架空山田1/);
    await dragSwap();
    await exchange.getByRole('button',{name:'交換する'}).click();
  }else{
    // 座席表上の割当予定席も長押しで移動でき、戻した後に選択状態が残らない。
    const session=await page.context().newCDPSession(page);
    const moveSeat=async(from,to)=>{
      await from.scrollIntoViewIfNeeded();
      await to.scrollIntoViewIfNeeded();
      const source=await from.boundingBox(),destination=await to.boundingBox();
      await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:source.x+source.width/2,y:source.y+source.height/2}]});
      await expect(from).toHaveClass(/assignment-touch-dragging/);
      await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:destination.x+destination.width/2,y:destination.y+destination.height/2}]});
      await expect(to).toHaveClass(/assignment-drop-target/);
      await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    };
    await moveSeat(plannedSeat,canvas.getByRole('button',{name:/B-2 空席/}));
    await expect(canvas.getByRole('button',{name:/B-2 今回の割当予定 架空山田1/})).toBeVisible();
    await moveSeat(canvas.getByRole('button',{name:/B-2 今回の割当予定/}),canvas.getByRole('button',{name:/A-1 空席/}));
    const first=canvas.getByRole('button',{name:/A-1 今回の割当予定/});
    const second=canvas.getByRole('button',{name:/A-2 今回の割当予定/});
    const exchange=page.getByRole('dialog',{name:'席を交換'});
    await moveSeat(first,second);
    await expect(exchange).toContainText('架空山田1');
    await expect(exchange.locator('.assignment-swap-person')).toHaveText(['架空山田1','架空山田2']);
    await expect(exchange.locator('.assignment-swap-number')).toHaveText(['A-1','A-2','A-2','A-1']);
    await expect(exchange.locator('.assignment-swap-caption')).toHaveText(['変更前','変更後','変更前','変更後']);
    await expect(exchange.locator('.assignment-swap-after .assignment-swap-number')).toHaveText(['A-2','A-1']);
    await exchange.getByRole('button',{name:'キャンセル'}).click();
    await expect(first).toHaveAccessibleName(/架空山田1/);
    await moveSeat(first,second);
    await exchange.getByRole('button',{name:'交換する'}).click();
    await expect(first).toHaveAccessibleName(/架空山田2/);
    await expect(second).toHaveAccessibleName(/架空山田1/);
    await moveSeat(first,second);
    await exchange.getByRole('button',{name:'交換する'}).click();
    await session.detach();
  }
  for(let i=1;i<=4;i++)await expect(canvas.getByRole('button',{name:new RegExp('A-'+i+' 今回の割当予定 架空山田'+i)})).toBeVisible();
  const seatBounds=await plannedSeat.boundingBox();
  await plannedSeat.click();
  await expect(plannedSeat).toHaveAttribute('aria-pressed','true');
  const outline=canvas.locator('.assignment-selected-outline');
  const dash=outline.locator('.assignment-selected-dash');
  await expect(outline).toHaveCount(1);
  await expect(dash).toHaveCSS('animation-name','assignment-selected-dash');
  await expect(outline).toHaveCSS('pointer-events','none');
  expect((await plannedSeat.boundingBox()).width).toBe(seatBounds.width);
  expect((await plannedSeat.boundingBox()).height).toBe(seatBounds.height);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(dash).toHaveCSS('animation-name','none');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await plannedSeat.click();
  await expect(outline).toHaveCount(0);
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await expect(current).toContainText('未選択');
  await plannedSeat.click();
  await canvas.locator('.seat-stage-label').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await expect(current).toContainText('未選択');
  await expect(draft.locator('tbody tr')).toHaveCount(4);
  await plannedSeat.click();
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'2階 バルコニー'});
  await canvas.locator('.seat-tile.assignment-map-available').first().click();
  await expect(page.getByText('連席になっていない割当があります。確定前にご確認ください。')).toBeVisible();
  await page.getByRole('button',{name:'席割当を確定',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('連席を確保できていないお客様がいます。');
  expect(businessRequests.length).toBe(beforePreview);
  await page.getByRole('dialog').getByRole('button',{name:'入力に戻る'}).click();
  await page.getByRole('button',{name:'席割当を確定',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'確定する'}).click();
  await page.getByRole('tab',{name:'席割当済み 4件'}).click();
  const first=page.getByRole('row').filter({has:page.getByText('架空山田1',{exact:true})});
  const before=await first.locator('td').nth(1).innerText();
  await first.getByRole('button',{name:/の操作$/}).click();
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.locator('.seat-tile[aria-pressed=true]').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await first.getByRole('button',{name:/の操作$/}).click();
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.locator('.seat-stage-label').click();
  await expect(canvas.locator('.seat-tile[aria-pressed=true]')).toHaveCount(0);
  await first.getByRole('button',{name:/の操作$/}).click();
  await first.getByRole('button',{name:'席替え'}).click();
  await canvas.getByRole('combobox',{name:'表示する区画'}).selectOption({label:'1階 ホール'});
  await canvas.locator('.seat-tile.assignment-map-available').first().click();
  await expect(page.getByRole('dialog')).not.toContainText('連席を確保できていない');
  await page.getByRole('dialog').getByRole('button',{name:'変更を確定'}).click();
  await expect(first.locator('td').nth(1)).not.toHaveText(before);
  for(let i=1;i<=4;i++){
    const row=page.getByRole('row').filter({has:page.getByText('架空山田'+i,{exact:true})});
    await row.getByRole('button',{name:/の操作$/}).click();
    await row.getByRole('button',{name:'席割当を解除'}).click();
    await page.getByRole('dialog').getByRole('button',{name:'解除する'}).click();
    await expect(row).toHaveCount(0);
  }
  await page.getByRole('tab',{name:'席未割当 8件'}).click();
  await page.getByRole('combobox',{name:'表示する対象'}).selectOption('all');
  await page.getByRole('checkbox',{name:'架空山田（4席）を選択'}).check();
  await expect(page.getByText('4人を選択中')).toBeVisible();
  await page.getByRole('button',{name:'一括割当案を作成'}).click();
  await page.getByRole('button',{name:'席割当を確定',exact:true}).click();
  await expect(page.getByRole('dialog')).not.toContainText('連席を確保できていない');
});

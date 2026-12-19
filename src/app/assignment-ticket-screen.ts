// 確定名簿の一括座席割当と初回QR資格の発行を操作する管理画面。

import type { createAssignmentTicketPort, ManagementSnapshot, BatchKind, BatchReceipt } from '../adapters/firebase/assignment-ticket-port.ts';
import { availableGeneralSeatIds } from '../domain/assignments/index.ts';
import { displayNumber } from '../domain/seats/validation.ts';
import { actionGroup,button,el,formError,showDialog } from './dom.ts';
import { createAssignmentSeatCanvas } from './assignment-seat-canvas.ts';

type Port=ReturnType<typeof createAssignmentTicketPort>;
type Selection={personId:string;seatId:string};
type Pending={id:string;kind:BatchKind;targets:Selection[];basis:ManagementSnapshot};

/** 操作対象、確定前の割当案と結果確認を一つの画面で扱う。 */
export function createAssignmentTicketScreen(port:Port,mode:'assignment'|'ticket') {
  const element=el('section','panel stack assignment-management');
  const feedback=formError('操作を確認してください');
  const status=el('p','muted');
  status.setAttribute('role','status');
  const title=mode==='assignment'?'お客様の席を設定':'チケットデータ出力';
  const kind:BatchKind=mode==='assignment'?'assignBatch':'issueBatch';
  let snapshot:ManagementSnapshot|undefined;
  let selected=new Set<string>();
  let proposal:Selection[]=[];
  const seatCanvas=createAssignmentSeatCanvas();
  let activePersonId:string|undefined;
  let pending:Pending|undefined;
  let latestReceipt:BatchReceipt|undefined;
  let filter:'paid'|'unpaid'|'all'='paid';
  let busy=false,disposed=false,locked=false;
  let dialog:HTMLDialogElement|undefined;

  /** 現在表示する対象と一括選択可能な行を取得する。 */
  function candidates() {
    if(!snapshot)return [];
    return snapshot.rows.filter(row=>row.active&&(!row.issued)&&(mode==='assignment'
      ? row.seatId==='none'&&!row.groupId&&(filter==='all'||row.paid===(filter==='paid'))
      : row.seatId!=='none'));
  }

  /** 実在する席番号と区画名を表示する。 */
  function seatLabel(seatId:string) {
    if(seatId==='none')return '席未設定';
    const section=snapshot?.layout.sections.find(item=>item.seats.some(seat=>seat.seatId===seatId));
    const seat=section?.seats.find(item=>item.seatId===seatId);
    return section&&seat?section.section.name+' '+displayNumber(seat):'席番号を確認してください';
  }

  /** 確定済み本文を読み、変更のない版ではSDK側の保持情報を利用する。 */
  async function open() {
    if(disposed||locked||busy)return;
    busy=true; render();
    try {
      const current=await port.readManagement();
      if(disposed||locked)return;
      snapshot=current;
      selected.clear(); proposal=[]; activePersonId=undefined; seatCanvas.clearSelection(); latestReceipt=undefined;
      feedback.show('');
      status.textContent='最新の情報を確認しました。';
    } catch {
      if(!disposed)feedback.show('公演の名簿・確定済み座席を取得できませんでした。公演の準備状況と通信状態を確認してください。');
    } finally {
      busy=false;
      if(!disposed)render();
    }
  }

  /** 入力候補と空席の順序を用いて、確定前の割当案を作る。 */
  function prepare() {
    if(!snapshot)return;
    const people=candidates().filter(row=>selected.has(row.personId));
    const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    const seats=availableGeneralSeatIds(snapshot.layout.sections,occupied);
    if(people.length>seats.length){
      feedback.show('選択したお客様の人数に対して空席が不足しています。対象人数を減らしてください。');
      return;
    }
    proposal=people.map((row,index)=>({personId:row.personId,seatId:seats[index]!}));
    activePersonId=undefined;
    if(proposal[0])seatCanvas.focusSeat(snapshot,proposal[0].seatId,false);
    feedback.show('');
    status.textContent=proposal.length+'人分の席設定案を作成しました。確認して確定してください。';
    render();
  }

  /** 一覧から選んだお客様の割当予定席を座席表で選択する。 */
  function editSeat(personId:string) {
    if(!snapshot||busy||pending)return;
    const row=proposal.find(item=>item.personId===personId);
    if(!row)return;
    activePersonId=personId;
    seatCanvas.focusSeat(snapshot,row.seatId);
    render();
    seatCanvas.revealSelected();
  }

  /** 一人だけ選択されている場合も個別設定の対象にできる。 */
  function targetPerson() {
    if(activePersonId&&proposal.some(row=>row.personId===activePersonId))return activePersonId;
    return selected.size===1?[...selected][0]:undefined;
  }

  /** 割当予定席を選び、続いて空席を押すと端末内の案を変更する。 */
  function chooseSeat(seatId:string) {
    if(!snapshot||busy||pending||locked)return;
    const planned=proposal.find(row=>row.seatId===seatId);
    if(planned){activePersonId=planned.personId;renderMap();return;}
    const personId=targetPerson();
    if(!personId||!candidates().some(row=>row.personId===personId)){
      feedback.show('先に変更する割当予定席、または席を設定するお客様1人を選択してください。');
      return;
    }
    const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    if(!availableGeneralSeatIds(snapshot.layout.sections,occupied).includes(seatId)){
      feedback.show('割当可能な空席を選んでください。');return;
    }
    const existing=proposal.find(row=>row.personId===personId);
    if(existing)existing.seatId=seatId;
    else proposal=[{personId,seatId}];
    activePersonId=personId;
    feedback.show('');
    status.textContent=proposal.length+'人分の席設定案を確認して確定してください。';
    render();
  }

  /** 取得済み座席と端末上の割当案だけを使って描画する。 */
  function renderMap() {
    if(snapshot&&mode==='assignment')seatCanvas.render(snapshot,proposal,targetPerson(),busy||Boolean(pending),chooseSeat);
  }

  /** 確定結果を画面へ反映する。版が一致すれば本文の再読取りは発生しない。 */
  async function applyResult(receipt:BatchReceipt) {
    const count=Object.keys(receipt.targets).length;
    pending=undefined;selected.clear();proposal=[];activePersonId=undefined;seatCanvas.clearSelection();latestReceipt=receipt;
    if(disposed||locked)return;
    status.textContent=mode==='assignment'?count+'人分の席設定を確定しました。':count+'人分のQR資格を発行しました。';
    feedback.show('');
    try { const current=await port.readManagement();if(!disposed&&!locked)snapshot=current; }
    catch { snapshot=undefined;feedback.show('確定結果は保存されました。最新の一覧を確認してください。'); }
  }

  /** 保存した対象全体を明示的に確定または再開する。 */
  async function submit() {
    if(!pending||busy||disposed||locked)return;
    const fixed=pending; busy=true;feedback.show('');render();
    try {
      const receipt=await port.commitBatch(fixed.id,fixed.kind,fixed.targets,fixed.basis);
      await applyResult(receipt);
    } catch {
      if(!disposed&&!locked)feedback.show('確定結果を確認できませんでした。先に「確定結果を確認」を押してください。');
    } finally {busy=false;if(!disposed)render();}
  }

  /** 不明な結果を照会する。照会だけでは新しい書込みを行わない。 */
  async function check() {
    if(!pending||busy||disposed||locked)return;
    busy=true;render();
    try {
      const result=await port.checkBatch(pending.id,pending.kind);
      if(result.status==='confirmed')await applyResult(result.receipt);
      else {feedback.show('確定結果が確認できません。入力の見直し、または同じ操作の再開ができます。');}
    } catch {if(!disposed)feedback.show('確定結果を取得できませんでした。通信状態を確認してください。');}
    finally{busy=false;if(!disposed)render();}
  }

  /** 対象と件数を確定前に明示し、同意後にだけ送信する。 */
  function confirm() {
    if(!snapshot||busy||locked)return;
    const targets=mode==='assignment'?proposal:candidates().filter(row=>selected.has(row.personId))
      .map(row=>({personId:row.personId,seatId:row.seatId}));
    if(!targets.length){feedback.show('対象のお客様を選択してください。');return;}
    const body=el('div','stack');
    body.append(el('p','',mode==='assignment'?targets.length+'人分の席設定を確定します。':targets.length+'人分のQR資格を発行します。'));
    body.append(el('p','muted',mode==='assignment'?'画面に表示された割当案を共有します。':'発行する資格は現在の座席に対応します。'));
    dialog=showDialog(mode==='assignment'?'席設定を確定':'QR資格を発行',body,[button(mode==='assignment'?'確定する':'発行する',()=>{
      if(!snapshot)return;
      pending={id:crypto.randomUUID(),kind,targets:structuredClone(targets),basis:snapshot};
      dialog?.close();void submit();
    })],'入力に戻る');
  }

  /** 一覧の行を組み立て、選択変更で通信しない。 */
  function render() {
    if(disposed)return;
    element.replaceChildren(el('h2','',title));
    if(locked){element.append(el('p','notice','この端末の認可状態が変わりました。公演詳細から開き直してください。'));return;}
    if(!snapshot){
      element.append(el('p','',busy?'確定済みの名簿と座席を確認しています。':'名簿・座席を確認してください。'),
        feedback.element,actionGroup(button('もう一度確認する',()=>{void open()},'button secondary')));
      return;
    }
    if(mode==='ticket')element.append(el('h3','','QR資格の発行'));
    const active=snapshot.rows.filter(row=>row.active);
    const summary=el('div','assignment-summary');
    for(const [label,count] of [['来場予定',active.length],['席設定済み',active.filter(row=>row.seatId!=='none').length],
      ['QR資格発行済み',active.filter(row=>row.issued).length]] as const){
      const item=el('div','assignment-count');item.append(el('span','muted',label),el('strong','',String(count)));summary.append(item);
    }
    element.append(summary);
    const actions=el('div','stack');
    if(mode==='assignment'){
      const picker=el('select');picker.setAttribute('aria-label','表示する対象');
      for(const [value,label] of [['paid','入金確認済み'],['unpaid','入金未確認'],['all','来場予定の席未設定全員']]){
        const option=el('option','',label);option.value=value!;picker.append(option);
      }
      picker.value=filter;picker.disabled=busy||Boolean(pending);
      picker.addEventListener('change',()=>{filter=picker.value as typeof filter;selected.clear();proposal=[];activePersonId=undefined;seatCanvas.clearSelection();render();});
      const label=el('label','field','表示する対象');label.append(picker);actions.append(label);
    }
    const candidatesNow=candidates();
    const available=new Set(candidatesNow.map(row=>row.personId));
    const selectionCount=el('span','muted',selected.size+'人を選択中');
    const selectAll=el('input');
    selectAll.type='checkbox';
    selectAll.setAttribute('aria-label','対象のお客様をすべて選択・解除');
    const rowCheckboxes=new Map<string,HTMLInputElement>();
    selectAll.addEventListener('change',()=>{
      selected=selectAll.checked ? new Set(candidatesNow.map(row=>row.personId)) : new Set();
      activePersonId=undefined;
      seatCanvas.clearSelection();
      if(proposal.length){proposal=[];render();}else{updateSelection();renderMap();}
    });
    const planButton=button('一括割当案を作成',prepare,'button secondary');
    const execute=button(mode==='assignment'?'席設定を確定':'選択したお客様のQR資格を発行',confirm);
    const refresh=button('最新の情報を確認',()=>{void open()},'button secondary');
    /** 選択数と操作ボタンの状態を同期する。 */
    function updateSelection(){
      selectionCount.textContent=selected.size+'人を選択中';
      selectAll.checked=candidatesNow.length>0&&selected.size===candidatesNow.length;
      selectAll.indeterminate=selected.size>0&&selected.size<candidatesNow.length;
      selectAll.disabled=busy||Boolean(pending)||!candidatesNow.length;
      for(const [personId,checkbox] of rowCheckboxes)checkbox.checked=selected.has(personId);
      planButton.disabled=busy||Boolean(pending)||!selected.size;
      execute.disabled=busy||Boolean(pending)||(mode==='assignment'?!proposal.length:!selected.size);
      refresh.disabled=busy||Boolean(pending);
    }
    updateSelection();
    actions.append(selectionCount,feedback.element);
    if(pending){
      const checkButton=button('確定結果を確認',()=>{void check()},'button secondary');
      const retry=button('同じ操作を再開',()=>{void submit()});
      const back=button('入力を見直す',()=>{pending=undefined;void open()},'button secondary');
      checkButton.disabled=retry.disabled=back.disabled=busy;
      actions.append(actionGroup(checkButton,retry,back));
    }else{
      actions.append(mode==='assignment'?actionGroup(planButton,execute,refresh):actionGroup(execute,refresh));
    }
    actions.append(status);
    element.append(actions);
    const table=el('table','assignment-table'),header=el('thead'),headerRow=el('tr');
    const selectionHeader=el('th');
    selectionHeader.scope='col';
    selectionHeader.append(selectAll);
    headerRow.append(selectionHeader);
    for(const name of ['お客様','席','状態'])headerRow.append(el('th','',name));
    header.append(headerRow);table.append(header);
    const tbody=el('tbody');
    const planned=new Map(proposal.map(row=>[row.personId,row.seatId]));
    const shown=mode==='assignment'?snapshot.rows.filter(row=>available.has(row.personId)||row.seatId!=='none'):snapshot.rows;
    for(const row of shown){
      const tr=el('tr'),selectionCell=el('td'),checkbox=el('input');
      checkbox.type='checkbox';checkbox.checked=selected.has(row.personId);
      checkbox.disabled=!available.has(row.personId)||busy||Boolean(pending);
      checkbox.setAttribute('aria-label',row.buyerName+'を選択');
      checkbox.addEventListener('change',()=>{
        if(checkbox.checked)selected.add(row.personId);else selected.delete(row.personId);
        activePersonId=undefined;
        seatCanvas.clearSelection();
        if(proposal.length){proposal=[];render();}else{updateSelection();renderMap();}
      });
      rowCheckboxes.set(row.personId,checkbox);
      selectionCell.append(checkbox);
      const nameCell=el('td');nameCell.append(el('strong','',row.buyerName));
      if(row.displayName!==row.buyerName)nameCell.append(el('small','muted','表示名 '+row.displayName));
      const seatCell=el('td','',seatLabel(planned.get(row.personId)??row.seatId));
      if(planned.has(row.personId)){
        const edit=button('座席表で変更',()=>editSeat(row.personId),'button secondary assignment-small-button');
        edit.disabled=busy||Boolean(pending);seatCell.append(edit);
      }
      const statusCell=el('td');
      const label=!row.active?'不参加':row.issued?'QR資格発行済み':planned.has(row.personId)?'確定前の割当案':row.seatId==='none'?'席未設定':'席設定済み';
      statusCell.append(el('span',row.issued?'pill':'assignment-state',label));
      if(mode==='ticket'&&latestReceipt?.targets[row.personId]?.confirmationCode){
        statusCell.append(el('small','muted','確認コード '+latestReceipt.targets[row.personId]?.confirmationCode));
      }
      tr.append(selectionCell,nameCell,seatCell,statusCell);tbody.append(tr);
    }
    table.append(tbody);
    const scroll=el('div','assignment-table-scroll');
    scroll.append(table);
    const list=shown.length?scroll:el('p','muted','この条件に合うお客様はいません。');
    if(mode==='assignment'){
      const layout=el('div','assignment-map-layout');
      layout.append(seatCanvas.element,list);
      element.append(layout);
      renderMap();
    }else element.append(list);
  }

  /** 認可が失効した画面を閉じ、取得済み情報を表示しない。 */
  function invalidate() {
    locked=true;snapshot=undefined;proposal=[];activePersonId=undefined;selected.clear();dialog?.close();render();
  }

  /** 画面を離れた後の非同期結果を表示しない。 */
  function dispose(){disposed=true;dialog?.close();}
  render();
  return {element,open,invalidate,dispose,isDirty:()=>proposal.length>0||Boolean(pending),isSaving:()=>busy,
    /** 未確定案は画面遷移時に自動確定しない。 */
    save:async()=>false,
    /** 画面上の未確定案を破棄する。固定済み操作の証跡は保持する。 */
    discard:()=>{proposal=[];activePersonId=undefined;selected.clear();pending=undefined;}};
}

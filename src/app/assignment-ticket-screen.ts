// 確定名簿の一括座席割当と初回QR資格の発行を操作する管理画面。

import type { createAssignmentTicketPort, ManagementSnapshot, BatchKind, BatchReceipt, RevisionKind, AssignmentTarget } from '../adapters/firebase/assignment-ticket-port.ts';
import { availableGeneralSeatIds,buyerSeatUnits,planBuyerSeats,buyerSeatWarnings } from '../domain/assignments/index.ts';
import { formatSeatDisplayName } from '../domain/seats/display-name.ts';
import { displayNumber } from '../domain/seats/validation.ts';
import { actionGroup,button,el,formError,showDialog } from './dom.ts';
import { createAssignmentSeatCanvas,type SelectionDisplay } from './assignment-seat-canvas.ts';

type Port=ReturnType<typeof createAssignmentTicketPort>;
type Selection={personId:string;seatId:string};
type Pending={id:string;kind:BatchKind;targets:AssignmentTarget[];basis:ManagementSnapshot;reason?:string};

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
  let savedProposal='[]';
  const seatCanvas=createAssignmentSeatCanvas(clearSeatFocus);
  let activePersonId:string|undefined;
  let pending:Pending|undefined;
  let latestReceipt:BatchReceipt|undefined;
  let tab:'unassigned'|'assigned'='unassigned';
  let revisionPersonId:string|undefined;
  let filter:'paid'|'unpaid'|'all'='paid';
  let busy=false,disposed=false,locked=false;
  let dialog:HTMLDialogElement|undefined;

  /** 現在表示する対象と一括選択可能な行を取得する。 */
  function candidates() {
    if(!snapshot)return [];
    if(mode==='assignment'&&tab==='assigned')return [];
    return snapshot.rows.filter(row=>row.active&&(!row.issued)&&(mode==='assignment'
      ? row.seatId==='none'&&(filter==='all'||row.paid===(filter==='paid'))
      : row.seatId!=='none'));
  }

  /** 初回だけ同一購入者の来場予定者を全員選択する。発券・確定後の選択は個別とする。 */
  function selectCustomer(personId:string,checked:boolean,units:ReturnType<typeof buyerSeatUnits>) {
    const unit=units.get(personId);
    for(const id of unit?.map(row=>row.personId)??[personId]){
      if(checked)selected.add(id);else selected.delete(id);
    }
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
      const initial= !snapshot;
      snapshot=current;
      feedback.show('');
      selected.clear(); activePersonId=undefined; revisionPersonId=undefined; seatCanvas.clearSelection(); latestReceipt=undefined;
      if(mode==='assignment'){
        try {
          const draft=await port.readDraft();
          if(initial) {
            proposal=(draft?.targets??[]).map(target=>({personId:target.personId,seatId:target.seatId}));
            savedProposal=JSON.stringify(proposal);
          }
          restoreProposal();
        } catch { feedback.show('端末に保存した席設定の下書きを読み込めませんでした。'); }
      }

      status.textContent=proposal.length?'下書きの席設定案を確認してください。':'最新の情報を確認しました。';
    } catch {
      if(!disposed)feedback.show('公演の名簿・確定済み座席を取得できませんでした。公演の準備状況と通信状態を確認してください。');
    } finally {
      busy=false;
      if(!disposed)render();
    }
  }

  /** 現在版に対して下書きを再照合し、表示できる対象を復元する。 */
  function restoreProposal() {
    if(!snapshot)return;
    const available=new Set(snapshot.rows.filter(row=>row.active&&!row.issued&&row.seatId==='none').map(row=>row.personId));
    const count=proposal.length;
    proposal=proposal.filter(row=>available.has(row.personId));
    if(proposal.length){
      filter='all';
      const units=buyerSeatUnits(snapshot.rows);
      for(const row of proposal)selectCustomer(row.personId,true,units);
    }
    const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    if(count!==proposal.length||proposal.some(row=>occupied.has(row.seatId)))feedback.show('下書きの保存後に座席や対象者が変更されています。席設定案を見直してください。');
  }

  /** 端末に割当案を保存する。確定処理やRTDBの読書きは行わない。 */
  async function saveLocalDraft():Promise<boolean> {
    if(!snapshot||busy||pending||locked||mode!=='assignment')return false;
    busy=true;render();
    try {
      await port.saveDraft({commitRevision:snapshot.commitRevision,controlRevision:snapshot.controlRevision,
        layoutGeneration:snapshot.layout.generation,layoutRevision:snapshot.layout.layoutRevision,targets:structuredClone(proposal)});
      savedProposal=JSON.stringify(proposal);
      feedback.show('');status.textContent='席設定の下書きをこの端末に保存しました。';return true;
    }catch{
      feedback.show('この端末に下書きを保存できませんでした。');return false;
    }finally{busy=false;render();}
  }

  /** 入力候補と空席の順序を用いて、確定前の割当案を作る。 */
  function prepare() {
    if(!snapshot)return;
    try{
      proposal=planBuyerSeats(snapshot.layout.sections,snapshot.rows,selected);
      selected=new Set(proposal.map(row=>row.personId));
    }catch{
      feedback.show('選択したお客様の人数に対して空席が不足しています。対象人数を減らしてください。');
      return;
    }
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

  /** 選択中の対象が一つの購入者単位かを判定する。 */
  function selectedUnit() {
    if(!snapshot||!selected.size)return undefined;
    const first=[...selected][0]!;
    const unit=buyerSeatUnits(snapshot.rows).get(first);
    return unit&&unit.length===selected.size&&unit.every(row=>selected.has(row.personId))?unit:undefined;
  }

  /** 選択中の購入者の未配置者、または個別変更者を取得する。 */
  function targetPerson() {
    if(activePersonId&&proposal.some(row=>row.personId===activePersonId))return activePersonId;
    return selectedUnit()?.find(row=>!proposal.some(item=>item.personId===row.personId))?.personId;
  }

  /** 座席の選択と変更対象を解除し、一覧での購入者選択と配置案は保持する。 */
  function clearSeatFocus() {
    activePersonId=undefined;
    revisionPersonId=undefined;
    feedback.show('');
    renderMap();
  }

  /** 割当予定席を選び、続いて空席を押すと端末内の案を変更する。 */
  function chooseSeat(seatId:string) {
    if(!snapshot||busy||pending||locked)return;
    const planned=proposal.find(row=>row.seatId===seatId);
    if(planned){activePersonId=planned.personId;renderMap();return;}
    const personId=targetPerson();
    if(!personId||!snapshot.rows.some(row=>row.personId===personId&&row.active&&!row.issued&&row.seatId==='none')){
      seatCanvas.clearSelection();
      feedback.show('先に変更する割当予定席、または席を設定する購入者を1組選択してください。');
      renderMap();
      return;
    }
    const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    if(!availableGeneralSeatIds(snapshot.layout.sections,occupied).includes(seatId)){
      feedback.show('割当可能な空席を選んでください。');return;
    }
    const existing=proposal.find(row=>row.personId===personId);
    if(existing)existing.seatId=seatId;
    else proposal.push({personId,seatId});
    const unit=selectedUnit();
    activePersonId=unit?.some(row=>!proposal.some(item=>item.personId===row.personId))?undefined:personId;
    feedback.show('');
    status.textContent=proposal.length+'人分の席設定案を確認して確定してください。';
    render();
  }

  /** 設定済みの席を変更対象として選び、移動先の席を選択する。 */
  function chooseRevisionSeat(seatId:string) {
    if(!snapshot||busy||pending||locked)return;
    const row=snapshot.rows.find(item=>item.active&&item.seatId===seatId);
    if(!revisionPersonId){
      if(!row){seatCanvas.clearSelection();feedback.show('席替えをするお客様の席を選択してください。');renderMap();return;}
      selectRevisionPerson(row.personId);return;
    }
    const current=snapshot.rows.find(item=>item.personId===revisionPersonId);
    if(!current||current.seatId===seatId){revisionPersonId=undefined;seatCanvas.clearSelection();render();return;}
    if(row) showRevision('swapSeats', [{personId:current.personId,seatId},{personId:row.personId,seatId:current.seatId}]);
    else showRevision('moveSeat',[{personId:current.personId,seatId}]);
  }

  /** 一覧から席替えするお客様を指定する。 */
  function selectRevisionPerson(personId:string) {
    const row=snapshot?.rows.find(item=>item.personId===personId);
    if(!snapshot||!row||busy||pending)return;
    revisionPersonId=personId;
    seatCanvas.focusSeat(snapshot,row.seatId);
    feedback.show('');render();seatCanvas.revealSelected();
  }

  /** 対象・変更前後を表示し、必要な変更理由と入力を検証してから確定する。 */
  function showRevision(revisionKind:RevisionKind,targets:AssignmentTarget[],previousReason='') {
    if(!snapshot||busy||pending)return;
    const basis=snapshot;
    const rows=targets.map(target=>basis.rows.find(row=>row.personId===target.personId)!);
    if(rows.some(row=>!row?.active||row.seatId==='none')){
      feedback.show('変更対象のお客様の席設定が変わりました。最新の席を選び直してください。');return;
    }
    const title={moveSeat:'席を移動',swapSeats:'席を交換',clearSeat:'席設定を解除',renameSeat:'座席表示名を変更'}[revisionKind];
    const body=el('div','stack');
    for(const [index,row] of rows.entries()) {
      body.append(el('p','',row.customerLabel+' ／ '+seatLabel(row.seatId)+(revisionKind==='renameSeat'?'':' → '+seatLabel(targets[index]!.seatId))));
    }
    const name=el('input'); name.value=targets[0]?.displayName??rows[0]!.displayName;
    if(revisionKind==='renameSeat'){
      const field=el('label','field','座席表示名（6文字以内）');field.append(name);body.append(field);
    }
    const requiresReason=revisionKind!=='clearSeat' && (basis.state!=='preparing'||(revisionKind!=='swapSeats'&&rows.some(row=>row.issued)));
    const reason=el('textarea');reason.maxLength=500;reason.value=previousReason;
    if(requiresReason){const field=el('label','field','変更理由（必須）');field.append(reason);body.append(field);}
    if(rows.some(row=>row.issued))body.append(el('p','muted','発行済みのQR資格はそのまま利用できます。'));
    const error=formError('入力を確認してください');body.append(error.element);
    dialog=showDialog(title,body,[button(revisionKind==='clearSeat'?'解除する':'変更を確定',()=>{
      if(requiresReason&&!reason.value.trim()){error.show('変更理由を入力してください。');reason.focus();return;}
      if(revisionKind==='renameSeat'){
        try {
          if(!formatSeatDisplayName(name.value).characterCount||name.value===rows[0]!.displayName)throw Error();
        }catch{error.show('変更する座席表示名を6文字以内で入力してください。');name.focus();return;}
        targets[0]!.displayName=name.value;
      }
      pending={id:crypto.randomUUID(),kind:revisionKind,targets:structuredClone(targets),basis,reason:reason.value.trim()};
      dialog?.close();void submit();
    },revisionKind==='clearSeat'?'button danger':'button primary')],'入力に戻る');
  }

  /** 座席表の端に表示する選択状態と配置数を取得する。 */
  function selectionLabel():SelectionDisplay {
    const unit=selectedUnit();
    if(unit?.length){
      const placed=unit.filter(row=>proposal.some(item=>item.personId===row.personId)).length;
      const first=snapshot?.rows.find(row=>row.personId===unit[0]!.personId);
      return {state:'single',label:(unit.length>1?unit[0]!.buyerName:first?.customerLabel??unit[0]!.buyerName)+'　'+placed+' / '+unit.length+'席'};
    }
    if(selected.size&&snapshot){
      const units=buyerSeatUnits(snapshot.rows);
      const count=new Set([...selected].map(id=>units.get(id)??id)).size;
      return {state:'multiple',label:count+'組・'+selected.size+'席'};
    }
    const active=snapshot?.rows.find(row=>row.personId===activePersonId);
    return active?{state:'single',label:active.customerLabel}:{state:'none',label:'お客様を選択してください'};
  }

  /** 取得済み座席と端末上の割当案だけを使って描画する。 */
  function renderMap() {
    if(snapshot&&mode==='assignment')seatCanvas.render(snapshot,tab==='assigned'?[]:proposal,
      tab==='assigned'?revisionPersonId:targetPerson(),busy||Boolean(pending),tab==='assigned'?chooseRevisionSeat:chooseSeat,tab==='assigned',
      tab==='unassigned'?selectionLabel():undefined);
  }

  /** 確定結果を画面へ反映する。版が一致すれば本文の再読取りは発生しない。 */
  async function applyResult(receipt:BatchReceipt) {
    const count=Object.keys(receipt.targets).length;
    pending=undefined;
    if(receipt.kind==='assignBatch'||receipt.kind==='issueBatch'){selected.clear();proposal=[];activePersonId=undefined;}
    revisionPersonId=undefined;seatCanvas.clearSelection();latestReceipt=receipt;
    if(disposed||locked)return;
    status.textContent=receipt.kind==='assignBatch'?count+'人分の席設定を確定しました。':
      receipt.kind==='issueBatch'?count+'人分のQR資格を発行しました。':'席設定の変更を確定しました。';
    feedback.show('');
    try {
      const current=await port.readManagement();
      if(!disposed&&!locked){
        snapshot=current;
        if(receipt.kind==='assignBatch'){
          try {await port.saveDraft({commitRevision:current.commitRevision,controlRevision:current.controlRevision,
            layoutGeneration:current.layout.generation,layoutRevision:current.layout.layoutRevision,targets:[]}); savedProposal='[]';}
          catch {feedback.show('確定は完了しました。以前の端末下書きの整理ができませんでした。');}
        } else if(mode==='assignment')restoreProposal();
      }
    }
    catch { snapshot=undefined;feedback.show('確定結果は保存されました。最新の一覧を確認してください。'); }
  }

  /** 保存した対象全体を明示的に確定または再開する。 */
  async function submit() {
    if(!pending||busy||disposed||locked)return;
    const fixed=pending; busy=true;feedback.show('');render();
    try {
      const receipt=await port.commitBatch(fixed.id,fixed.kind,fixed.targets,fixed.basis,fixed.reason);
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

  /** 結果が未確定の場合、最新の版を取得して変更内容の確認へ戻る。 */
  async function revisit() {
    if(!pending||busy)return;
    const fixed=pending;
    busy=true;render();
    try {
      const result=await port.checkBatch(fixed.id,fixed.kind);
      if(result.status==='confirmed'){await applyResult(result.receipt);return;}
    }catch(error){
      if(!(error instanceof Error)||error.message!=='ASSIGNMENT_TICKET_OPERATION_REQUIRED'){
        feedback.show('結果を確認できません。通信状態を確認してください。');return;
      }
    }finally{busy=false;render();}
    pending=undefined;
    await open();
    if(fixed.kind==='assignBatch'||fixed.kind==='issueBatch'||!snapshot||locked)return;
    const current=snapshot;
    const unchanged=fixed.targets.every(target=>{
      const original=fixed.basis.rows.find(row=>row.personId===target.personId);
      const latest=current.rows.find(row=>row.personId===target.personId);
      return original?.seatId===latest?.seatId&&latest?.active&&
        (target.seatId==='none'||fixed.kind==='renameSeat'||current.rows.find(row=>row.seatId===target.seatId)?.personId===
          fixed.basis.rows.find(row=>row.seatId===target.seatId)?.personId);
    });
    if(!unchanged){
      revisionPersonId=fixed.targets[0]?.personId;
      feedback.show('変更先の座席やお客様の状態が変わりました。最新の状態を確認し、席を選び直してください。');render();return;
    }
    showRevision(fixed.kind,structuredClone(fixed.targets),fixed.reason);
  }

  /** 対象と件数を確定前に明示し、同意後にだけ送信する。 */
  function confirm() {
    if(!snapshot||busy||locked)return;
    const targets=mode==='assignment'?proposal:candidates().filter(row=>selected.has(row.personId))
      .map(row=>({personId:row.personId,seatId:row.seatId}));
    if(!targets.length){feedback.show('対象のお客様を選択してください。');return;}
    if(mode==='assignment'){
      const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
      const available=new Set(availableGeneralSeatIds(snapshot.layout.sections,occupied));
      if(targets.some(target=>!available.has(target.seatId))){feedback.show('割当案に現在使えない席があります。座席表で変更してください。');return;}
    }
    const body=el('div','stack');
    body.append(el('p','',mode==='assignment'?targets.length+'人分の席設定を確定します。':targets.length+'人分のQR資格を発行します。'));
    body.append(el('p','muted',mode==='assignment'?'画面に表示された割当案を共有します。':'発行する資格は現在の座席に対応します。'));
    const warnings=mode==='assignment'?buyerSeatWarnings(snapshot.layout.sections,snapshot.rows,targets):[];
    if(warnings.length){
      const warning=el('div','notice stack');
      warning.append(el('strong','','連席を確保できていないお客様がいます。'));
      for(const unit of warnings)warning.append(el('p','',unit[0]!.buyerName+'（'+unit.length+'席）'));
      warning.append(el('p','','この席で確定しますか？'));body.append(warning);
    }
    dialog=showDialog(mode==='assignment'?'席設定を確定':'QR資格を発行',body,[button(mode==='assignment'?'確定する':'発行する',()=>{
      if(!snapshot)return;
      pending={id:crypto.randomUUID(),kind,targets:structuredClone(targets),basis:snapshot};
      dialog?.close();void submit();
    })],'入力に戻る');
  }

  /** 一覧の行を組み立て、選択変更で通信しない。 */
  function render() {
    if(disposed)return;
    const previousList=element.querySelector<HTMLElement>('.assignment-table-scroll');
    const previousTop=previousList?.scrollTop??0;
    const previousLeft=previousList?.scrollLeft??0;
    element.replaceChildren(el('h2','',title));
    if(locked){element.append(el('p','notice','この端末の認可状態が変わりました。公演詳細から開き直してください。'));return;}
    if(!snapshot){
      element.append(el('p','',busy?'確定済みの名簿と座席を確認しています。':'名簿・座席を確認してください。'),
        feedback.element,actionGroup(button('もう一度確認する',()=>{void open()},'button secondary')));
      return;
    }
    if(mode==='ticket')element.append(el('h3','','QR資格の発行'));
    const active=snapshot.rows.filter(row=>row.active);
    const summary=el('dl','assignment-summary');
    for(const [label,count] of [['来場予定',active.length],['席設定済み',active.filter(row=>row.seatId!=='none').length],
      ['QR資格発行済み',active.filter(row=>row.issued).length]] as const){
      const item=el('div','assignment-count');item.append(el('dt','muted',label),el('dd','',String(count)));summary.append(item);
    }
    element.append(summary);
    const actions=el('div','stack');
    const filters=el('div','stack');
    if(mode==='assignment'){
      const tabs=el('div','assignment-tabs');
      tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','席設定対象');
      for(const [value,label,count] of [['unassigned','席未設定',active.filter(row=>row.seatId==='none').length],
        ['assigned','席設定済み',active.filter(row=>row.seatId!=='none').length]] as const){
        const tabButton=button(label+' '+count+'件',()=>{
          tab=value;seatCanvas.clearSelection();feedback.show('');
          const focusId=value==='assigned'?revisionPersonId:activePersonId;
          const focusSeat=proposal.find(row=>row.personId===focusId)?.seatId??snapshot?.rows.find(row=>row.personId===focusId)?.seatId;
          if(focusSeat&&snapshot)seatCanvas.focusSeat(snapshot,focusSeat);
          render();
        },'button secondary');
        tabButton.setAttribute('role','tab');tabButton.setAttribute('aria-selected',String(tab===value));
        tabButton.disabled=busy||Boolean(pending);tabs.append(tabButton);
      }
      filters.append(tabs);
    }
    if(mode==='assignment'&&tab==='unassigned'){
      const picker=el('select');picker.setAttribute('aria-label','表示する対象');
      for(const [value,label] of [['paid','入金確認済み'],['unpaid','入金未確認'],['all','来場予定の席未設定全員']]){
        const option=el('option','',label);option.value=value!;picker.append(option);
      }
      picker.value=filter;picker.disabled=busy||Boolean(pending);
      picker.addEventListener('change',()=>{filter=picker.value as typeof filter;render();});
      const label=el('label','field','表示する対象');label.append(picker);filters.append(label);
    }
    const candidatesNow=candidates();
    const units:ReturnType<typeof buyerSeatUnits>=mode==='assignment'&&tab==='unassigned'?buyerSeatUnits(snapshot.rows):new Map();
    const available=new Set(candidatesNow.map(row=>row.personId));
    const selectionCount=el('span','muted',selected.size+'人を選択中');
    const selectAll=el('input');
    selectAll.type='checkbox';
    selectAll.setAttribute('aria-label','対象のお客様をすべて選択・解除');
    const rowCheckboxes=new Map<string,HTMLInputElement>();
    selectAll.addEventListener('change',()=>{
      for(const row of candidatesNow)selectCustomer(row.personId,selectAll.checked,units);
      activePersonId=undefined;
      seatCanvas.clearSelection();
      if(proposal.length){proposal=proposal.filter(row=>selected.has(row.personId));render();}else{updateSelection();renderMap();}
    });
    const planButton=button('一括割当案を作成',prepare,'button secondary');
    const execute=button(mode==='assignment'?'席設定を確定':'選択したお客様のQR資格を発行',confirm);
    const saveDraftButton=button('下書きを保存',()=>{void saveLocalDraft()},'button secondary');
    const refresh=button('最新の情報を確認',()=>{void open()},'button secondary');
    /** 選択数と操作ボタンの状態を同期する。 */
    function updateSelection(){
      const visibleSelected=candidatesNow.filter(row=>selected.has(row.personId)).length;
      const hiddenSelected=selected.size-visibleSelected;
      selectionCount.textContent=selected.size+'人を選択中'+(hiddenSelected?'（表示外 '+hiddenSelected+'人）':'');
      selectAll.checked=candidatesNow.length>0&&visibleSelected===candidatesNow.length;
      selectAll.indeterminate=visibleSelected>0&&visibleSelected<candidatesNow.length;
      selectAll.disabled=busy||Boolean(pending)||!candidatesNow.length;
      for(const [personId,checkbox] of rowCheckboxes)checkbox.checked=selected.has(personId);
      planButton.disabled=busy||Boolean(pending)||!selected.size;
      execute.disabled=busy||Boolean(pending)||(mode==='assignment'?!proposal.length:!selected.size);
      refresh.disabled=busy||Boolean(pending);
      saveDraftButton.disabled=busy||Boolean(pending)||JSON.stringify(proposal)===savedProposal;
    }
    updateSelection();
    if(mode!=='assignment'||tab==='unassigned')actions.append(selectionCount);
    actions.append(feedback.element);
    if(pending){
      const checkButton=button('確定結果を確認',()=>{void check()},'button secondary');
      const retry=button('同じ操作を再開',()=>{void submit()});
      const back=button('入力を見直す',()=>{void revisit()},'button secondary');
      checkButton.disabled=retry.disabled=back.disabled=busy;
      actions.append(actionGroup(checkButton,retry,back));
    }else{
      actions.append(mode==='assignment'?(tab==='assigned'?actionGroup(refresh):actionGroup(planButton,saveDraftButton,execute,refresh)):actionGroup(execute,refresh));
    }
    actions.append(status);
    if(mode==='assignment'&&tab==='assigned'&&active.some(row=>row.issued)){
      actions.append(el('p','muted','発券済みのお客様を席未設定に戻す場合は、お客様対応状況の不参加処理を使用します。'));
    }
    if(mode==='assignment')element.append(filters);
    else element.append(actions);
    const table=el('table','assignment-table'),header=el('thead'),headerRow=el('tr');
    const selectionHeader=el('th');
    selectionHeader.scope='col';
    selectionHeader.append(selectAll);
    if(mode!=='assignment'||tab==='unassigned')headerRow.append(selectionHeader);
    for(const name of (mode==='assignment'&&tab==='assigned'?['お客様','席','状態','操作']:mode==='assignment'?['購入者・お客様','席数','席番','状態']:['お客様','席','状態']))headerRow.append(el('th','',name));
    header.append(headerRow);table.append(header);
    const tbody=el('tbody');
    const planned=new Map(proposal.map(row=>[row.personId,row.seatId]));
    const shownRows=mode==='assignment'?snapshot.rows.filter(row=>tab==='assigned'?
      row.active&&row.seatId!=='none':available.has(row.personId)||planned.has(row.personId)):snapshot.rows;
    const displayedBuyers=new Set<string>();
    const shown=shownRows.filter(row=>{
      const unit=units.get(row.personId);
      if(!unit||unit.length===1)return true;
      if(displayedBuyers.has(row.buyerId))return false;
      displayedBuyers.add(row.buyerId);return true;
    });
    for(const row of shown){
      const tr=el('tr'),selectionCell=el('td'),checkbox=el('input');
      checkbox.type='checkbox';checkbox.checked=selected.has(row.personId);
      checkbox.disabled=!available.has(row.personId)||busy||Boolean(pending);
      const unit=units.get(row.personId),collapsed=unit&&unit.length>1;
      const customerLabel=collapsed?row.buyerName+'（'+unit.length+'席）':row.customerLabel;
      checkbox.setAttribute('aria-label',customerLabel+'を選択');
      checkbox.addEventListener('change',()=>{
        selectCustomer(row.personId,checkbox.checked,units);
        activePersonId=undefined;
        seatCanvas.clearSelection();
        if(proposal.length){proposal=proposal.filter(row=>selected.has(row.personId));render();}else{updateSelection();renderMap();}
      });
      rowCheckboxes.set(row.personId,checkbox);
      selectionCell.append(checkbox);
      const nameCell=el('td');nameCell.append(el('strong','',collapsed?row.buyerName:customerLabel));
      if(!collapsed&&row.displayName!==row.customerLabel)nameCell.append(el('small','muted','表示名 '+row.displayName));
      const plannedMembers=(unit??[row]).filter(member=>planned.has(member.personId));
      const seatNames=plannedMembers.map(member=>seatLabel(planned.get(member.personId)!));
      const seatCell=el('td','',seatNames.length?seatNames[0]+(seatNames.length>1?' 他':''):seatLabel(row.seatId));
      if(seatNames.length>1)seatCell.title=seatNames.join('、');
      if(plannedMembers.length){
        const edit=button('座席表で変更',()=>editSeat(plannedMembers[0]!.personId),'button secondary assignment-small-button');
        edit.disabled=busy||Boolean(pending);seatCell.append(edit);
      }
      const statusCell=el('td');
      const label=!row.active?'不参加':row.issued?'QR資格発行済み':plannedMembers.length?'確定前の割当案':row.seatId==='none'?'席未設定':'席設定済み';
      statusCell.append(el('span',row.issued?'pill':'assignment-state',label));
      if(mode==='ticket'&&latestReceipt?.targets[row.personId]?.confirmationCode){
        statusCell.append(el('small','muted','確認コード '+latestReceipt.targets[row.personId]?.confirmationCode));
      }
      if(mode==='assignment'&&tab==='assigned'){
        const operations=el('td','assignment-row-actions');
        const change=button('席替え',()=>selectRevisionPerson(row.personId),'button secondary assignment-small-button');
        const rename=button('表示名を変更',()=>showRevision('renameSeat',[{personId:row.personId,seatId:row.seatId}]),'button secondary assignment-small-button');
        change.disabled=rename.disabled=busy||Boolean(pending);operations.append(actionGroup(change,rename));
        if(!row.issued&&snapshot.state==='preparing'){
          const clear=button('席設定を解除',()=>showRevision('clearSeat',[{personId:row.personId,seatId:'none'}]),'button danger assignment-small-button');
          clear.disabled=busy||Boolean(pending);operations.append(clear);
        }
        tr.append(nameCell,seatCell,statusCell,operations);
      }else{
        tr.append(selectionCell,nameCell);
        if(mode==='assignment')tr.append(el('td','assignment-seat-count',String(unit?.length??1)+'席'));
        tr.append(seatCell,statusCell);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    const scroll=el('div','assignment-table-scroll');
    scroll.append(table);
    const list=shown.length?scroll:el('p','muted','この条件に合うお客様はいません。');
    if(mode==='assignment'){
      const layout=el('div','assignment-map-layout');
      const customerColumn=el('div','assignment-customer-column stack');
      customerColumn.append(list,actions);
      layout.append(customerColumn,seatCanvas.element);
      element.append(layout);
      scroll.scrollTop=previousTop;
      scroll.scrollLeft=previousLeft;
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
  return {element,open,invalidate,dispose,isDirty:()=>JSON.stringify(proposal)!==savedProposal||Boolean(pending),isSaving:()=>busy,
    /** 未確定案は画面遷移時に自動確定しない。 */
    save:saveLocalDraft,
    /** 画面上の未確定案を破棄する。固定済み操作の証跡は保持する。 */
    discard:()=>{proposal=[];activePersonId=undefined;selected.clear();pending=undefined;}};
}

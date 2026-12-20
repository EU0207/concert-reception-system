// 確定名簿の一括座席割当と初回QR資格の発行を操作する管理画面。

import type { createAssignmentTicketPort, ManagementSnapshot, BatchKind, BatchReceipt, RevisionKind, AssignmentTarget, GroupAction } from '../adapters/firebase/assignment-ticket-port.ts';
import { availableGeneralSeatIds } from '../domain/assignments/index.ts';
import { formatSeatDisplayName } from '../domain/seats/display-name.ts';
import { displayNumber } from '../domain/seats/validation.ts';
import { actionGroup,button,el,formError,showDialog } from './dom.ts';
import { createAssignmentSeatCanvas } from './assignment-seat-canvas.ts';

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
  const seatCanvas=createAssignmentSeatCanvas();
  let activePersonId:string|undefined;
  let pending:Pending|undefined;
  let latestReceipt:BatchReceipt|undefined;
  let tab:'unassigned'|'assigned'|'groups'='unassigned';
  type GroupPlan=Awaited<ReturnType<Port['prepareGroup']>>;
  let groupId:string|undefined;
  let groupPlan:GroupPlan|undefined;
  let groupPending:GroupPlan|undefined;
  let groupResultNotFound=false;
  let manualGroupSeats:string[]|undefined;
  let groupReason='';
  let revisionPersonId:string|undefined;
  let filter:'paid'|'unpaid'|'all'='paid';
  let busy=false,disposed=false,locked=false;
  let dialog:HTMLDialogElement|undefined;

  /** 現在表示する対象と一括選択可能な行を取得する。 */
  function candidates() {
    if(!snapshot)return [];
    if(mode==='assignment'&&tab!=='unassigned')return [];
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
    const available=new Set(snapshot.rows.filter(row=>row.active&&!row.issued&&!row.groupId&&row.seatId==='none').map(row=>row.personId));
    const count=proposal.length;
    proposal=proposal.filter(row=>available.has(row.personId));
    if(proposal.length){filter='all';selected=new Set(proposal.map(row=>row.personId));}
    const occupied=new Set(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    if(count!==proposal.length||proposal.some(row=>occupied.has(row.seatId)))feedback.show('下書きの保存後に座席や対象者が変更されています。席設定案を見直してください。');
  }

  /** 端末に割当案を保存する。確定処理やRTDBの読書きは行わない。 */
  async function saveLocalDraft():Promise<boolean> {
    if(!snapshot||busy||pending||locked||mode!=='assignment')return false;
    if(groupPlan||manualGroupSeats||groupPending){feedback.show('グループの変更案は確定または取り消してから移動してください。');return false;}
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
    const people=snapshot.rows.filter(row=>selected.has(row.personId)&&row.active&&!row.issued&&!row.groupId&&row.seatId==='none');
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
    if(!personId||!snapshot.rows.some(row=>row.personId===personId&&row.active&&!row.issued&&!row.groupId&&row.seatId==='none')){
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

  /** グループ所属の席からは同じ座席表のグループ操作へ移動する。 */
  function openGroup(id:string) {
    if(!snapshot||busy||pending||groupPending)return;
    if(id!==groupId&&(groupPlan||manualGroupSeats)){
      const body=el('p','','編集中のグループ案を取り消して別のグループを開きますか？');
      dialog=showDialog('グループを切り替える',body,[button('切り替える',()=>{
        groupPlan=undefined;manualGroupSeats=undefined;groupReason='';
        dialog?.close();openGroup(id);
      })],'入力に戻る');return;
    }
    groupId=id;tab='groups';revisionPersonId=undefined;seatCanvas.clearSelection();feedback.show('');render();
  }

  /** 設定済みの席を変更対象として選び、移動先の席を選択する。 */
  function chooseRevisionSeat(seatId:string) {
    if(!snapshot||busy||pending||locked)return;
    const row=snapshot.rows.find(item=>item.active&&item.seatId===seatId);
    if(!revisionPersonId){
      if(row?.groupId){openGroup(row.groupId);return;}
      if(!row){feedback.show('席替えをするお客様の席を選択してください。');return;}
      selectRevisionPerson(row.personId);return;
    }
    const current=snapshot.rows.find(item=>item.personId===revisionPersonId);
    if(!current||current.seatId===seatId){revisionPersonId=undefined;seatCanvas.clearSelection();render();return;}
    if(row?.groupId){feedback.show('グループのお客様の席はグループの席設定から変更してください。');return;}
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
    if(rows.some(row=>!row?.active||row.groupId||row.seatId==='none')){
      feedback.show('変更対象のお客様の席設定が変わりました。最新の席を選び直してください。');return;
    }
    const title={moveSeat:'席を移動',swapSeats:'席を交換',clearSeat:'席設定を解除',renameSeat:'座席表示名を変更'}[revisionKind];
    const body=el('div','stack');
    for(const [index,row] of rows.entries()) {
      body.append(el('p','',row.buyerName+' ／ '+seatLabel(row.seatId)+(revisionKind==='renameSeat'?'':' → '+seatLabel(targets[index]!.seatId))));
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

  /** グループの人数・所属を変更せずに、指定した操作の確認案を作る。 */
  async function previewGroup(action:GroupAction) {
    if(!snapshot||!groupId||busy||groupPending)return;
    busy=true;feedback.show('');render();
    try {
      groupPlan=await port.prepareGroup(crypto.randomUUID(),action,groupId,snapshot,manualGroupSeats??[],groupReason.trim());
      manualGroupSeats=undefined;
      status.textContent='グループの変更案を確認して確定してください。';
    }catch(error){
      const code=error instanceof Error?error.message:'';
      const messages:Record<string,string>={GROUP_ISSUED:'発券済みのお客様を含むグループは固定・再配置できません。',
        GROUP_CANCELLED:'不参加のお客様を含むグループです。',GROUP_SIZE:'11名以上のグループは自動配置できません。',
        NO_CONTIGUOUS_GENERAL_SEATS:'連続した一般席が不足しています。',NOT_LAST_GROUP_OPERATION:'直前の固定解除・再配置から別の変更が行われました。',
        GROUP_ALLOCATION_UNAVAILABLE:'このグループの連席を確保できません。個別指定を行ってください。',
        INVALID_REASON:'個別指定の理由を入力してください。',INVALID_GROUP_SEAT_COUNT:'グループ全員の席を指定してください。'};
      feedback.show(messages[code]??'グループの変更案を作成できませんでした。現在の席と設定を確認してください。');
    }finally{busy=false;render();}
  }

  /** 座席表をクリックした順にグループの各メンバーへ席を指定する。 */
  function chooseGroupSeat(seatId:string) {
    if(!snapshot||!groupId||!manualGroupSeats||busy)return;
    const group=snapshot.groups.find(item=>item.groupId===groupId)!;
    if(manualGroupSeats.includes(seatId))manualGroupSeats=manualGroupSeats.filter(id=>id!==seatId);
    else {
      const occupant=snapshot.rows.find(row=>row.seatId===seatId);
      if(occupant&&!group.members.includes(occupant.personId)){feedback.show('他のお客様が使用している席です。');return;}
      if(manualGroupSeats.length>=group.members.length){feedback.show('先に指定済みの席を解除してください。');return;}
      manualGroupSeats.push(seatId);
    }
    feedback.show('');render();
  }

  /** グループの確認済み全員分を同じ操作IDで確定する。 */
  async function saveGroup() {
    if(!groupPlan||busy)return;
    groupPending=groupPlan;groupResultNotFound=false;busy=true;feedback.show('');render();
    try{await applyResult(await port.commitGroup(groupPending));}
    catch{feedback.show('グループの確定結果を確認できませんでした。結果を確認してください。');}
    finally{busy=false;render();}
  }

  /** 応答不明のグループ操作を照会してから、入力または同一操作の再開へ進む。 */
  async function resolveGroup(retry:boolean) {
    if(!groupPending||busy)return;
    const fixed=groupPending;busy=true;render();
    try {
      const result=await port.checkBatch(fixed.operationId,'groupChange');
      if(result.status==='confirmed')await applyResult(result.receipt);
      else if(retry)await applyResult(await port.commitGroup(fixed));
      else {groupResultNotFound=true;feedback.show('確定されていません。同じ操作を再開するか最新の情報を取得してください。');}
    }catch{feedback.show('グループの結果を取得できませんでした。');}
    finally{busy=false;render();}
  }

  /** グループ操作と全員分の席の前後を同一画面に表示する。 */
  function renderGroups() {
    const panel=el('section','stack');
    if(!snapshot||!snapshot.groups.length){panel.append(el('p','muted','グループに所属するお客様はいません。'));return panel;}
    const current=snapshot.groups.find(group=>group.groupId===groupId)??snapshot.groups[0]!;
    groupId=current.groupId;
    const picker=el('select');picker.setAttribute('aria-label','対象グループ');
    for(const [index,group] of snapshot.groups.entries()){
      const option=el('option','',group.importGroupLabel||'グループ '+(index+1));option.value=group.groupId;picker.append(option);
    }
    picker.value=current.groupId;picker.disabled=busy||Boolean(groupPending);
    picker.addEventListener('change',()=>{const id=picker.value;picker.value=current.groupId;openGroup(id);});
    const field=el('label','field','対象グループ');field.append(picker);panel.append(field);
    const members=snapshot.rows.filter(row=>current.members.includes(row.personId));
    const unavailable=members.some(row=>!row.active||row.issued)||snapshot.state!=='preparing';
    const summary=el('div','row');summary.append(el('strong','',members.length+'名'),el('span',current.fixed?'pill':'assignment-state',current.fixed?'固定済み':'固定なし'));
    panel.append(summary);
    if(current.manualReason)panel.append(el('p','muted','固定・分割の理由　'+current.manualReason));
    if(unavailable)panel.append(el('p','notice','発券済み・不参加のお客様がいる場合、または公演開始後はグループの固定・再配置を変更できません。'));
    const controls=el('div','stack');
    if(!unavailable&&members.length>10)controls.append(el('p','muted','11名以上のグループは個別に席を指定してください。'));
    const automatic=button('連席の割当案を作成',()=>{void previewGroup('allocateGroup')},'button secondary');
    const manual=button('席を個別指定',()=>{groupPlan=undefined;manualGroupSeats=[];groupReason='';render()},'button secondary');
    const unlock=button('固定を解除',()=>{void previewGroup('unlockGroup')},'button secondary');
    const reallocate=button('連席へ再配置',()=>{void previewGroup('reallocateGroup')},'button secondary');
    const undo=button('直前の再配置を戻す',()=>{void previewGroup('undoReallocation')},'button secondary');
    automatic.disabled=unavailable||busy||Boolean(groupPending)||current.fixed||members.length>10||members.some(row=>row.seatId!=='none');
    manual.disabled=unlock.disabled=reallocate.disabled=undo.disabled=unavailable||busy||Boolean(groupPending);
    unlock.disabled||=!current.fixed;
    reallocate.disabled||=current.fixed||current.lastAction!=='unlockGroup'||current.revision!==snapshot.commitRevision||members.length>10;
    undo.disabled||=current.fixed||current.lastAction!=='reallocateGroup'||current.revision!==snapshot.commitRevision;
    if(!unavailable&&!groupPending){
      const availableButtons=[automatic,manual,unlock,reallocate,undo].filter(control=>!control.disabled);
      controls.append(actionGroup(...availableButtons));
    }
    if(manualGroupSeats){
      const reason=el('textarea');reason.value=groupReason;reason.maxLength=200;reason.addEventListener('input',()=>{groupReason=reason.value;});
      const label=el('label','field','個別指定の理由（必須）');label.append(reason);
      const error=formError('入力を確認してください');
      const create=button('指定した席を確認',()=>{
        if(!groupReason.trim()){error.show('個別指定の理由を入力してください。');reason.focus();return;}
        void previewGroup('splitGroup');
      },'button secondary');
      create.disabled=manualGroupSeats.length!==members.length||busy;
      controls.append(el('p','muted','名簿順に座席表で '+members.length+' 席を選択してください。'),label,error.element,actionGroup(create,button('入力を取り消す',()=>{manualGroupSeats=undefined;render()},'button secondary')));
    }
    if(groupPlan){
      const label={allocateGroup:'連席の割当案',splitGroup:'個別指定・固定',unlockGroup:'固定解除',reallocateGroup:'連席への再配置',undoReallocation:'直前の再配置取消し'}[groupPlan.group.action];
      controls.append(el('strong','',label+'（確定前）'));
      if(groupPending){
        controls.append(actionGroup(button('確定結果を確認',()=>{void resolveGroup(false)},'button secondary'),button('同じ操作を再開',()=>{void resolveGroup(true)})));
      }else controls.append(actionGroup(button('グループの席設定を確定',()=>{void saveGroup()}),
        button('案を取り消す',()=>{groupPlan=undefined;render()},'button secondary')));
    }
    panel.append(controls);
    const table=el('table','assignment-table'),head=el('thead'),header=el('tr');
    for(const title of ['お客様','現在の席','変更先'])header.append(el('th','',title));head.append(header);table.append(head);
    const body=el('tbody');
    for(const [index,row] of members.entries()){
      const tr=el('tr');tr.append(el('td','',row.buyerName),el('td','',seatLabel(row.seatId)),
        el('td','',seatLabel(groupPlan?.rows.find(item=>item.personId===row.personId)?.seatId??manualGroupSeats?.[index]??row.seatId)));body.append(tr);
    }
    table.append(body);panel.append(table);
    return panel;
  }

  /** 取得済み座席と端末上の割当案だけを使って描画する。 */
  function renderMap() {
    if(snapshot&&mode==='assignment'&&tab==='groups'){
      const group=snapshot.groups.find(item=>item.groupId===groupId);
      const targets=groupPlan?.rows.filter(row=>row.seatId!=='none').map(row=>({personId:row.personId,seatId:row.seatId}))??
        (manualGroupSeats??[]).map((seatId,index)=>({personId:group!.members[index]!,seatId}));
      seatCanvas.render(snapshot,targets,undefined,busy||!manualGroupSeats,chooseGroupSeat,true,true);
    }else if(snapshot&&mode==='assignment')seatCanvas.render(snapshot,tab==='assigned'?[]:proposal,
      tab==='assigned'?revisionPersonId:targetPerson(),busy||Boolean(pending),tab==='assigned'?chooseRevisionSeat:chooseSeat,tab==='assigned');
  }

  /** 確定結果を画面へ反映する。版が一致すれば本文の再読取りは発生しない。 */
  async function applyResult(receipt:BatchReceipt) {
    const count=Object.keys(receipt.targets).length;
    pending=undefined;
    if(receipt.kind==='groupChange'){groupPlan=undefined;groupPending=undefined;manualGroupSeats=undefined;}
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
    if(fixed.kind==='assignBatch'||fixed.kind==='issueBatch'||fixed.kind==='groupChange'||!snapshot||locked)return;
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
      const tabs=el('div','assignment-tabs');
      tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','席設定対象');
      for(const [value,label,count] of [['unassigned','席未設定',active.filter(row=>row.seatId==='none').length],
        ['assigned','席設定済み',active.filter(row=>row.seatId!=='none').length],['groups','グループ',snapshot.groups.length]] as const){
        const tabButton=button(label+' '+count+'件',()=>{
          tab=value;seatCanvas.clearSelection();feedback.show('');
          const focusId=value==='assigned'?revisionPersonId:activePersonId;
          const focusSeat=proposal.find(row=>row.personId===focusId)?.seatId??snapshot?.rows.find(row=>row.personId===focusId)?.seatId;
          if(focusSeat&&snapshot)seatCanvas.focusSeat(snapshot,focusSeat);
          render();
        },'button secondary');
        tabButton.setAttribute('role','tab');tabButton.setAttribute('aria-selected',String(tab===value));
        tabButton.disabled=busy||Boolean(pending)||Boolean(groupPending);tabs.append(tabButton);
      }
      actions.append(tabs);
    }
    if(mode==='assignment'&&tab==='groups'){
      element.append(actions,feedback.element,status);
      const refresh=button('最新の情報を確認',()=>{groupPlan=undefined;manualGroupSeats=undefined;groupPending=undefined;void open()},'button secondary');
      refresh.disabled=busy||(Boolean(groupPending)&&!groupResultNotFound);element.append(refresh);
      const groupPanel=renderGroups(),layout=el('div','assignment-map-layout');
      layout.append(seatCanvas.element,groupPanel);element.append(layout);renderMap();return;
    }
    if(mode==='assignment'&&tab==='unassigned'){
      if(snapshot.groups.length)actions.append(el('p','muted','グループのお客様はグループのタブで席を設定できます。'));
      const picker=el('select');picker.setAttribute('aria-label','表示する対象');
      for(const [value,label] of [['paid','入金確認済み'],['unpaid','入金未確認'],['all','来場予定の席未設定全員']]){
        const option=el('option','',label);option.value=value!;picker.append(option);
      }
      picker.value=filter;picker.disabled=busy||Boolean(pending);
      picker.addEventListener('change',()=>{filter=picker.value as typeof filter;render();});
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
      for(const row of candidatesNow){if(selectAll.checked)selected.add(row.personId);else selected.delete(row.personId);}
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
    element.append(actions);
    const table=el('table','assignment-table'),header=el('thead'),headerRow=el('tr');
    const selectionHeader=el('th');
    selectionHeader.scope='col';
    selectionHeader.append(selectAll);
    if(mode!=='assignment'||tab==='unassigned')headerRow.append(selectionHeader);
    for(const name of (mode==='assignment'&&tab==='assigned'?['お客様','席','状態','操作']:['お客様','席','状態']))headerRow.append(el('th','',name));
    header.append(headerRow);table.append(header);
    const tbody=el('tbody');
    const planned=new Map(proposal.map(row=>[row.personId,row.seatId]));
    const shown=mode==='assignment'?snapshot.rows.filter(row=>tab==='assigned'?
      row.active&&row.seatId!=='none':available.has(row.personId)):snapshot.rows;
    for(const row of shown){
      const tr=el('tr'),selectionCell=el('td'),checkbox=el('input');
      checkbox.type='checkbox';checkbox.checked=selected.has(row.personId);
      checkbox.disabled=!available.has(row.personId)||busy||Boolean(pending);
      checkbox.setAttribute('aria-label',row.buyerName+'を選択');
      checkbox.addEventListener('change',()=>{
        if(checkbox.checked)selected.add(row.personId);else selected.delete(row.personId);
        activePersonId=undefined;
        seatCanvas.clearSelection();
        if(proposal.length){proposal=proposal.filter(row=>selected.has(row.personId));render();}else{updateSelection();renderMap();}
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
      if(mode==='assignment'&&tab==='assigned'){
        const operations=el('td','assignment-row-actions');
        if(row.groupId){
          const groupButton=button('グループの席設定を開く',()=>openGroup(row.groupId!),'button secondary assignment-small-button');
          groupButton.disabled=busy||Boolean(pending);operations.append(groupButton);
          tr.append(nameCell,seatCell,statusCell,operations);tbody.append(tr);continue;
        }
        const change=button('席替え',()=>selectRevisionPerson(row.personId),'button secondary assignment-small-button');
        const rename=button('表示名を変更',()=>showRevision('renameSeat',[{personId:row.personId,seatId:row.seatId}]),'button secondary assignment-small-button');
        change.disabled=rename.disabled=busy||Boolean(pending);operations.append(actionGroup(change,rename));
        if(!row.issued&&snapshot.state==='preparing'){
          const clear=button('席設定を解除',()=>showRevision('clearSeat',[{personId:row.personId,seatId:'none'}]),'button danger assignment-small-button');
          clear.disabled=busy||Boolean(pending);operations.append(clear);
        }
        tr.append(nameCell,seatCell,statusCell,operations);
      }else tr.append(selectionCell,nameCell,seatCell,statusCell);
      tbody.append(tr);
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
  return {element,open,invalidate,dispose,isDirty:()=>JSON.stringify(proposal)!==savedProposal||Boolean(pending)||Boolean(groupPlan)||Boolean(manualGroupSeats)||Boolean(groupPending),isSaving:()=>busy,
    /** 未確定案は画面遷移時に自動確定しない。 */
    save:saveLocalDraft,
    /** 画面上の未確定案を破棄する。固定済み操作の証跡は保持する。 */
    discard:()=>{proposal=[];activePersonId=undefined;selected.clear();pending=undefined;}};
}

// 確定済み座席と今回の割当案を、同じ座席表に表示する。

import type { ManagementSnapshot } from '../adapters/firebase/assignment-ticket-port.ts';
import type { CellKind, Seat } from '../domain/seats/types.ts';
import { displayNumber } from '../domain/seats/validation.ts';
import { formatSeatDisplayName } from '../domain/seats/display-name.ts';
import { button,el,helpPopover } from './dom.ts';
import { createSeatGrid } from './seat-grid.ts';
import { mountSeatCanvasNavigation } from './seat-canvas-navigation.ts';
import type { SeatCanvasView } from './seat-canvas-navigation.ts';

type Target={personId:string;seatId:string};
export type SelectionDisplay={state:'single'|'multiple'|'none'|'complete';heading:string;label:string};
const dragType='application/x-concert-assignment-person';
const swapDragType='application/x-concert-assignment-swap';
const cellLabels={unset:'未',seat:'席',gap:'欠番',space:'空間',aisle:'通路'} satisfies Record<CellKind,string>;
const legends=[['available','空席'],['confirmed','割当済み'],['planned','今回の割当予定'],['unavailable','割当対象外']] as const;

/** 割当対象をドラッグ元へ設定し、他の種類のデータとは区別する。 */
export function enableAssignmentDrag(element:HTMLElement,personId:string,onDropPerson:(personId:string,seatId:string)=>void,canSwap=false) {
  element.draggable=true;
  element.addEventListener('dragstart',event=>{
    if(!event.dataTransfer)return;
    event.dataTransfer.setData(dragType,personId);
    if(canSwap)event.dataTransfer.setData(swapDragType,personId);
    event.dataTransfer.effectAllowed='move';
  });
  enableTouchDrag(element,personId,onDropPerson,canSwap);
}

/** 長押し後の指の移動を配置に使い、通常のタップとスクロールを維持する。 */
function enableTouchDrag(element:HTMLElement,personId:string,onDropPerson:(personId:string,seatId:string)=>void,canSwap:boolean) {
  let touchId:number|undefined;
  let x=0,y=0;
  let timer=0,frame=0;
  let dragging=false;
  let target:HTMLElement|null=null;

  /** 指の下の割当可能席を目立たせる。 */
  function updateTarget() {
    const selector=canSwap?'[data-assignment-drop]':'[data-assignment-drop]:not([data-assignment-swap])';
    const next=document.elementFromPoint(x,y)?.closest<HTMLElement>(selector)??null;
    if(next===target)return;
    target?.classList.remove('assignment-drop-target');
    target=next;
    target?.classList.add('assignment-drop-target');
  }

  /** 画面の端まで指を移動すると、画面をスクロールして離れた席にも到達できる。 */
  function scrollWhileDragging() {
    if(!dragging||!element.isConnected){reset();return;}
    const edge=56;
    const distance=y<edge?-12:y>window.innerHeight-edge?12:0;
    if(distance)window.scrollBy(0,distance);
    const pointed=document.elementFromPoint(x,y);
    const canvas=pointed?.closest<HTMLElement>('.assignment-seat-map .seat-canvas');
    if(canvas&&!pointed?.closest('[data-assignment-drop]')){
      const bounds=canvas.getBoundingClientRect();
      // 空席に指が乗ったら表示を止め、離す位置をずらさない。
      const movement=(position:number,start:number,end:number)=>position<start+32?-8:position>end-32?8:0;
      canvas.scrollBy(movement(x,bounds.left,bounds.right),movement(y,bounds.top,bounds.bottom));
    }
    updateTarget();
    frame=requestAnimationFrame(scrollWhileDragging);
  }

  /** 中断・終了時に見た目と処理を初期状態へ戻す。 */
  function reset() {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    element.classList.remove('assignment-touch-dragging');
    target?.classList.remove('assignment-drop-target');
    target=null;
    touchId=undefined;
    dragging=false;
  }

  element.addEventListener('touchstart',event=>{
    if(event.touches.length!==1||!(event.target instanceof Element)||
      event.target.closest('input, select, a, button:not(.seat-tile)')){reset();return;}
    const touch=event.changedTouches[0];
    if(!touch)return;
    touchId=touch.identifier;
    x=touch.clientX;y=touch.clientY;
    timer=window.setTimeout(()=>{
      if(!element.isConnected){reset();return;}
      dragging=true;
      element.classList.add('assignment-touch-dragging');
      scrollWhileDragging();
    },450);
  },{passive:true});

  element.addEventListener('touchmove',event=>{
    const touch=Array.from(event.changedTouches).find(item=>item.identifier===touchId);
    if(!touch)return;
    if(!dragging){
      if(event.touches.length!==1||Math.hypot(touch.clientX-x,touch.clientY-y)>8)reset();
      return;
    }
    if(event.touches.length!==1){reset();return;}
    if(event.cancelable)event.preventDefault();
    x=touch.clientX;y=touch.clientY;
    updateTarget();
  },{passive:false});

  element.addEventListener('touchend',event=>{
    const touch=Array.from(event.changedTouches).find(item=>item.identifier===touchId);
    if(!touch)return;
    if(dragging){
      if(event.cancelable)event.preventDefault();
      x=touch.clientX;y=touch.clientY;
      updateTarget();
      const seatId=target?.dataset.assignmentDrop;
      reset();
      if(seatId)onDropPerson(personId,seatId);
      return;
    }
    reset();
  },{passive:false});
  element.addEventListener('touchcancel',reset);
  element.addEventListener('contextmenu',event=>{
    if(touchId!==undefined)event.preventDefault();
  });
}

/** 選択された1席だけに、クリックを妨げない動く破線を重ねる。 */
function selectedSeatOutline() {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','assignment-selected-outline');
  svg.setAttribute('viewBox','0 0 70 68');
  svg.setAttribute('preserveAspectRatio','none');
  svg.setAttribute('aria-hidden','true');

  const border=document.createElementNS(svg.namespaceURI,'rect');
  border.setAttribute('x','1.5');
  border.setAttribute('y','1.5');
  border.setAttribute('width','67');
  border.setAttribute('height','65');
  border.setAttribute('rx','6');
  border.setAttribute('fill','none');
  border.setAttribute('stroke-width','3');
  border.setAttribute('stroke','#205b55');
  const dash=border.cloneNode(true) as SVGRectElement;
  dash.setAttribute('class','assignment-selected-dash');
  dash.setAttribute('stroke','#fff');
  dash.setAttribute('stroke-dasharray','6 6');
  svg.append(border,dash);
  return svg;
}

/** 区画・倍率と表示位置を保持しながら、現在の座席表の状態を描画する。 */
export function createAssignmentSeatCanvas(onClearSelection:()=>void,onDropPerson:(personId:string,seatId:string)=>void) {
  const element=el('section','seat-section stack assignment-seat-map');
  const views=new Map<string,SeatCanvasView>();
  let sectionId:string|undefined;
  let selectedCellId:string|undefined;
  let inspectedSeatId:string|undefined;

  /** 選択した緊急変更席の種別と理由を表示する。席の状態や割当は更新しない。 */
  function showEmergencyDetails(seat?:Seat) {
    const details=element.querySelector<HTMLElement>('.assignment-emergency-details');
    if(!details)return;
    details.replaceChildren();
    details.hidden=!seat?.emergencyChange;
    if(!seat?.emergencyChange)return;
    const change=seat.emergencyChange;
    const labels={add:'緊急追加です',number:'緊急の席番号変更です',position:'緊急の席位置変更です'};
    details.append(el('strong','',displayNumber(seat)+' ／ '+labels[change.kind]),el('p','',change.reason));
  }

  /** 一覧から指定された割当予定席を座席表の選択対象にする。 */
  function focusSeat(snapshot:ManagementSnapshot,seatId:string,select=true) {
    const section=snapshot.layout.sections.find(model=>model.seats.some(seat=>seat.seatId===seatId));
    if(!section)return;
    sectionId=section.section.sectionId;
    selectedCellId=select?section.section.cells.find(cell=>cell.seatId===seatId)?.cellId:undefined;
    inspectedSeatId=select?seatId:undefined;
  }

  /** 保存済みの状態と確定前の案を重ね、選択可能な席を表示する。 */
  function render(snapshot:ManagementSnapshot,proposal:readonly Target[],
    disabled:boolean,onSeat:(seatId:string)=>void,revisionMode=false,selectionDisplay?:SelectionDisplay,onRemove?:()=>void,
    hasPlacementTarget=false) {
    const previous=element.querySelector<HTMLElement>('.seat-canvas');
    const previousView=previous?.dataset.sectionId?views.get(previous.dataset.sectionId):undefined;
    if(previous?.isConnected&&previousView){previousView.left=previous.scrollLeft;previousView.top=previous.scrollTop;}
    const heading=el('div','assignment-map-heading');
    heading.append(el('h3','','座席表'));
    element.replaceChildren(heading);
    const models=[...snapshot.layout.sections].sort((a,b)=>a.section.displayOrder-b.section.displayOrder);
    const model=models.find(item=>item.section.sectionId===sectionId)??models[0];
    if(!model){element.append(el('p','muted','確定済みの座席表がありません。'));return;}
    const {section,seats}=model;
    sectionId=section.sectionId;
    const sectionChoice=el('select');
    sectionChoice.setAttribute('aria-label','表示する区画');
    for(const item of models){
      const option=el('option','',item.section.name);
      option.value=item.section.sectionId;
      sectionChoice.append(option);
    }
    sectionChoice.value=sectionId;
    sectionChoice.addEventListener('change',()=>{
      sectionId=sectionChoice.value;
      clearSelection();
      render(snapshot,proposal,disabled,onSeat,revisionMode,selectionDisplay,onRemove,hasPlacementTarget);
    });
    const field=el('label','seat-field','区画');
    field.append(sectionChoice);
    const legend=el('div','assignment-map-legend');
    for(const [state,label] of legends)legend.append(el('span','assignment-legend-item assignment-map-'+state,label));
    const people=new Map(snapshot.rows.map(row=>[row.personId,row]));
    const confirmed=new Map(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>[row.seatId,row]));
    const planned=new Map(proposal.map(row=>[row.seatId,row.personId]));
    const seatsById=new Map(seats.map(seat=>[seat.seatId,seat]));
    const helpContent=el('div','assignment-map-help-content');
    const steps=el('div','assignment-map-help-steps');
    const instructions=el('ol');
    for(const text of (revisionMode
      ? ['席替えするお客様を選ぶ','移動先または交換先の席を選ぶ']
      : ['お客様リストから対象者を選ぶ','選択中に空席を選ぶ'])){
      instructions.append(el('li','',text));
    }
    steps.append(el('strong','','操作方法'),instructions);
    helpContent.append(legend,steps);
    if(seats.some(seat=>seat.emergencyChange))helpContent.append(el('p','','茶色の丸が付いた席は、選択すると緊急変更の内容と理由を確認できます。'));
    if(!revisionMode)helpContent.append(el('p','','ドラッグ＆ドロップ（スマートフォンでは長押し）でも席の割当・交換ができます。'));
    const {trigger,help}=helpPopover('座席表の見方・操作方法','座席表の見方・操作方法',helpContent);
    if(selectionDisplay){
      const selection=el('div','assignment-current-selection assignment-selection-'+selectionDisplay.state);
      selection.setAttribute('role','status');
      selection.setAttribute('aria-label','選択中のお客様');
      selection.append(el('span','',selectionDisplay.heading),el('strong','',selectionDisplay.label));
      heading.append(selection);
    }
    heading.append(trigger,help);
    const controls=el('div','assignment-map-controls');
    controls.append(field);
    if(onRemove)controls.append(button('取り消す',onRemove,'button danger assignment-small-button'));
    const details=el('div','assignment-emergency-details');
    details.setAttribute('role','status');
    element.append(controls,details);
    showEmergencyDetails(inspectedSeatId?seatsById.get(inspectedSeatId):undefined);
    const {canvas,map}=createSeatGrid(section,cell=>{
      const seat=cell.seatId?seatsById.get(cell.seatId):undefined;
      const line=section.lineSettings[section.axis==='horizontal'?cell.row:cell.column];
      const number=seat?displayNumber(seat):cell.consumedNumber===undefined?undefined:`${line?.prefix??''}${cell.consumedNumber}`;
      const label=number??cellLabels[cell.kind];
      const assigned=seat?confirmed.get(seat.seatId):undefined;
      const plannedPerson=seat?planned.get(seat.seatId):undefined;
      const plannedRow=plannedPerson?people.get(plannedPerson):undefined;
      const state=assigned?'confirmed':plannedRow?'planned':seat?.usable&&seat.category==='general'?'available':'unavailable';
      const stateLabel=state==='available'?'空席':state==='confirmed'?'割当済み':state==='planned'?'今回の割当予定':
        seat?.category==='reserved'?'確保席':seat?.category==='special'?'特別席':seat?'利用不可':cellLabels[cell.kind];
      const person=assigned??plannedRow;
      const canOperate=state==='available'||state==='planned'||revisionMode&&state==='confirmed';
      const tile=button(label,()=>{
        if(!seat)return;
        if(selectedCellId===cell.cellId){
          clearSelection();
          onClearSelection();
          return;
        }
        selectedCellId=cell.cellId;
        inspectedSeatId=seat.seatId;
        showEmergencyDetails(seat);
        // 詳細だけを見る場合でも既存の席割当操作と区別する。
        if(seat.emergencyChange&&(!canOperate||state==='available'&&!hasPlacementTarget)){
          render(snapshot,proposal,disabled,onSeat,revisionMode,selectionDisplay,onRemove,hasPlacementTarget);
          element.querySelector<HTMLElement>(`[data-cell-id="${cell.cellId}"]`)?.focus({preventScroll:true});
          return;
        }
        onSeat(seat.seatId);
        inspectedSeatId=seat.seatId;
        showEmergencyDetails(seat);
      },`seat-tile cell-${cell.kind} assignment-map-${state}`);
      tile.dataset.cellId=cell.cellId;
      if(seat)tile.dataset.seatId=seat.seatId;
      tile.disabled=disabled||!seat||(!canOperate&&!seat.emergencyChange);
      if(seat?.emergencyChange)tile.classList.add('assignment-emergency-seat');
      tile.setAttribute('aria-label',`${section.name} ${label} ${stateLabel}${person?' '+person.customerLabel:''}`);
      tile.setAttribute('aria-pressed',String(cell.cellId===selectedCellId));
      tile.title=stateLabel+(person?' ／ '+person.customerLabel:'');
      if(!disabled&&!revisionMode&&plannedPerson)enableAssignmentDrag(tile,plannedPerson,onDropPerson,true);
      if(!disabled&&!revisionMode&&seat&&(state==='available'||state==='planned')){
        tile.dataset.assignmentDrop=seat.seatId;
        if(state==='planned')tile.dataset.assignmentSwap='true';
        tile.addEventListener('dragover',event=>{
          if(!event.dataTransfer?.types.includes(state==='planned'?swapDragType:dragType))return;
          event.preventDefault();
          event.dataTransfer.dropEffect='move';
          tile.classList.add('assignment-drop-target');
        });
        tile.addEventListener('dragleave',event=>{if(!(event.relatedTarget instanceof Node)||!tile.contains(event.relatedTarget))tile.classList.remove('assignment-drop-target');});
        tile.addEventListener('drop',event=>{
          tile.classList.remove('assignment-drop-target');
          const personId=event.dataTransfer?.getData(state==='planned'?swapDragType:dragType);
          if(!personId)return;
          event.preventDefault();
          onDropPerson(personId,seat.seatId);
        });
      }
      if(person){
        for(const nameLine of formatSeatDisplayName(person.displayName).lines)tile.append(el('span','',nameLine));
      }else if(seat||number)tile.append(el('span','',stateLabel));
      if(cell.cellId===selectedCellId)tile.append(selectedSeatOutline());
      return tile;
    });
    // 舞台・通路などの席以外を押したときは、配置案を残して選択枠だけを解除する。
    canvas.addEventListener('click',event=>{
      if(disabled||!(event.target instanceof Element)||event.target.closest('[data-seat-id]'))return;
      clearSelection();
      onClearSelection();
    });
    const view=views.get(section.sectionId)??{scale:1,left:0,top:0};
    views.set(section.sectionId,view);
    element.append(canvas,mountSeatCanvasNavigation(canvas,map,view,()=>selectedCellId));
  }

  /** 一覧で変更を選んだ席を画面内へ戻す。 */
  function revealSelected() {
    if(selectedCellId)element.querySelector<HTMLElement>(`[data-cell-id="${selectedCellId}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'});
  }

  /** 確定や案の解除後には選択枠を外す。 */
  function clearSelection(){
    selectedCellId=undefined;
    inspectedSeatId=undefined;
    showEmergencyDetails();
  }

  return {element,render,focusSeat,revealSelected,clearSelection};
}

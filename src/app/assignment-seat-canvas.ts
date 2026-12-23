// 確定済み座席と今回の割当案を、同じ座席表に表示する。

import type { ManagementSnapshot } from '../adapters/firebase/assignment-ticket-port.ts';
import type { CellKind } from '../domain/seats/types.ts';
import { displayNumber } from '../domain/seats/validation.ts';
import { formatSeatDisplayName } from '../domain/seats/display-name.ts';
import { button,el,helpPopover } from './dom.ts';
import { createSeatGrid } from './seat-grid.ts';
import { mountSeatCanvasNavigation } from './seat-canvas-navigation.ts';
import type { SeatCanvasView } from './seat-canvas-navigation.ts';

type Target={personId:string;seatId:string};
export type SelectionDisplay={state:'single'|'multiple'|'none'|'complete';heading:string;label:string};
const dragType='application/x-concert-assignment-person';
const cellLabels={unset:'未',seat:'席',gap:'欠番',space:'空間',aisle:'通路'} satisfies Record<CellKind,string>;
const legends=[['available','空席'],['confirmed','設定済み'],['planned','今回の割当予定'],['unavailable','割当対象外']] as const;

/** 割当対象をドラッグ元へ設定し、他の種類のデータとは区別する。 */
export function enableAssignmentDrag(element:HTMLElement,personId:string) {
  element.draggable=true;
  element.addEventListener('dragstart',event=>{
    if(!event.dataTransfer)return;
    event.dataTransfer.setData(dragType,personId);
    event.dataTransfer.effectAllowed='move';
  });
}

/** 区画・倍率と表示位置を保持しながら、現在の座席表の状態を描画する。 */
export function createAssignmentSeatCanvas(onClearSelection:()=>void,onDropPerson:(personId:string,seatId:string)=>void) {
  const element=el('section','seat-section stack assignment-seat-map');
  const views=new Map<string,SeatCanvasView>();
  let sectionId:string|undefined;
  let selectedCellId:string|undefined;

  /** 一覧から指定された割当予定席を座席表の選択対象にする。 */
  function focusSeat(snapshot:ManagementSnapshot,seatId:string,select=true) {
    const section=snapshot.layout.sections.find(model=>model.seats.some(seat=>seat.seatId===seatId));
    if(!section)return;
    sectionId=section.section.sectionId;
    selectedCellId=select?section.section.cells.find(cell=>cell.seatId===seatId)?.cellId:undefined;
  }

  /** 保存済みの状態と確定前の案を重ね、選択可能な席を表示する。 */
  function render(snapshot:ManagementSnapshot,proposal:readonly Target[],targetPersonId:string|undefined,
    disabled:boolean,onSeat:(seatId:string)=>void,revisionMode=false,selectionDisplay?:SelectionDisplay) {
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
      selectedCellId=undefined;
      render(snapshot,proposal,targetPersonId,disabled,onSeat,revisionMode,selectionDisplay);
    });
    const field=el('label','seat-field','区画');
    field.append(sectionChoice);
    const legend=el('div','assignment-map-legend');
    for(const [state,label] of legends)legend.append(el('span','assignment-legend-item assignment-map-'+state,label));
    const people=new Map(snapshot.rows.map(row=>[row.personId,row]));
    const confirmed=new Map(snapshot.rows.filter(row=>row.seatId!=='none').map(row=>[row.seatId,row]));
    const planned=new Map(proposal.map(row=>[row.seatId,row.personId]));
    const seatsById=new Map(seats.map(seat=>[seat.seatId,seat]));
    const target=targetPersonId?people.get(targetPersonId):undefined;
    const guide=el('p','muted',target
      ? revisionMode?'移動先の空席、または交換先の席を選んでください。':proposal.some(row=>row.personId===target.personId)?'移動先の空席を選んでください。':'空席をクリックして配置してください。'
      : revisionMode?'席替えするお客様の設定済み席を選んでください。':'一覧で配置するお客様を選び、空席をクリックしてください。割当予定席を選ぶと席を変更できます。');
    const helpContent=el('div','assignment-map-help-content');
    helpContent.append(legend,guide);
    if(!revisionMode)helpContent.append(el('p','muted','PCでは購入者名や配置予定席を空席へドラッグできます。'));
    const {trigger,help}=helpPopover('座席表の見方・操作方法','座席表の見方・操作方法',helpContent);
    if(selectionDisplay){
      const selection=el('div','assignment-current-selection assignment-selection-'+selectionDisplay.state);
      selection.setAttribute('role','status');
      selection.setAttribute('aria-label','選択中のお客様');
      selection.append(el('span','',selectionDisplay.heading),el('strong','',selectionDisplay.label));
      heading.append(selection);
    }
    heading.append(trigger,help);
    element.append(field);
    const {canvas,map}=createSeatGrid(section,cell=>{
      const seat=cell.seatId?seatsById.get(cell.seatId):undefined;
      const line=section.lineSettings[section.axis==='horizontal'?cell.row:cell.column];
      const number=seat?displayNumber(seat):cell.consumedNumber===undefined?undefined:`${line?.prefix??''}${cell.consumedNumber}`;
      const label=number??cellLabels[cell.kind];
      const assigned=seat?confirmed.get(seat.seatId):undefined;
      const plannedPerson=seat?planned.get(seat.seatId):undefined;
      const plannedRow=plannedPerson?people.get(plannedPerson):undefined;
      const state=assigned?'confirmed':plannedRow?'planned':seat?.usable&&seat.category==='general'?'available':'unavailable';
      const stateLabel=state==='available'?'空席':state==='confirmed'?'設定済み':state==='planned'?'今回の割当予定':
        seat?.category==='reserved'?'確保席':seat?.category==='special'?'特別席':seat?'利用不可':cellLabels[cell.kind];
      const person=assigned??plannedRow;
      const tile=button(label,()=>{
        if(!seat)return;
        if(selectedCellId===cell.cellId){
          clearSelection();
          onClearSelection();
          return;
        }
        selectedCellId=cell.cellId;
        onSeat(seat.seatId);
      },`seat-tile cell-${cell.kind} assignment-map-${state}`);
      tile.dataset.cellId=cell.cellId;
      if(seat)tile.dataset.seatId=seat.seatId;
      tile.disabled=disabled||!seat||(state!=='available'&&state!=='planned'&&!(revisionMode&&state==='confirmed'));
      tile.setAttribute('aria-label',`${section.name} ${label} ${stateLabel}${person?' '+person.customerLabel:''}`);
      tile.setAttribute('aria-pressed',String(cell.cellId===selectedCellId));
      tile.title=stateLabel+(person?' ／ '+person.customerLabel:'');
      if(!disabled&&!revisionMode&&plannedPerson)enableAssignmentDrag(tile,plannedPerson);
      if(!disabled&&!revisionMode&&seat&&state==='available'){
        tile.addEventListener('dragover',event=>{
          if(!event.dataTransfer?.types.includes(dragType))return;
          event.preventDefault();
          event.dataTransfer.dropEffect='move';
          tile.classList.add('assignment-drop-target');
        });
        tile.addEventListener('dragleave',event=>{if(!(event.relatedTarget instanceof Node)||!tile.contains(event.relatedTarget))tile.classList.remove('assignment-drop-target');});
        tile.addEventListener('drop',event=>{
          tile.classList.remove('assignment-drop-target');
          const personId=event.dataTransfer?.getData(dragType);
          if(!personId)return;
          event.preventDefault();
          onDropPerson(personId,seat.seatId);
        });
      }
      if(person){
        for(const nameLine of formatSeatDisplayName(person.displayName).lines)tile.append(el('span','',nameLine));
      }else if(seat||number)tile.append(el('span','',stateLabel));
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
  function clearSelection(){selectedCellId=undefined;}

  return {element,render,focusSeat,revealSelected,clearSelection};
}

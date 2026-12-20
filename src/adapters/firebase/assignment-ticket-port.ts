// 確定席への初回割当と、保存済み割当からの初回発券を通常SDKへ接続する。

import { get, ref, update, serverTimestamp, query, orderByKey, startAfter, limitToFirst } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import type { AuthorizationSnapshot, AuthorizedOperation } from '../../domain/authorization/types.ts';
import type { ConfirmedSeatGeneration } from './shared-seat-port.ts';
import { authorizeOnline } from '../../domain/authorization/policy.ts';
import { checkScope, isId, positive, requireValue } from '../../domain/seats/validation.ts';
import { prepareTicketCredential } from '../../domain/seats/ticket-credential.ts';
import { autoAllocate, splitGroup, unlockGroup, reallocateGroup, undoReallocation } from '../../domain/assignments/index.ts';
import type { AllocationSnapshot, AssignmentEvent, AssignmentPlan } from '../../domain/assignments/index.ts';
import { formatSeatDisplayName } from '../../domain/seats/display-name.ts';
import { planTicketIssue } from '../../domain/seats/ticket-issue.ts';
import { createAuthorizationOperationJournal } from '../../storage/authorization-operations.ts';
import { createTicketIssueJournal } from '../../storage/ticket-issue-journal.ts';

type CommitInput = {
  operationId: string; personId: string; seatId: string; expectedRevision: number;
  sourceControlRevision: number; sourceLayoutRevision: number; sourceLayoutGeneration: string;
  actorUid: string; deviceUid: string; displayName: string;
};
type AssignmentInput = CommitInput & { kind: 'assignInitial'; rosterOrder: number };
type TicketPlan = ReturnType<typeof planTicketIssue> & { delivery: CommitInput };

interface PersonRow {
  active: boolean; seatId: string; displayName: string; rosterOrder: number; revision: number; groupId?: string; allocationRevision?: number;
}

export interface ManagementGroup {
  groupId:string; importGroupLabel:string; members:string[];
  fixed:boolean; manualReason:string; revision:number; lastOperationId:string; lastAction?:GroupAction;
}
export type GroupAction='allocateGroup'|'splitGroup'|'unlockGroup'|'reallocateGroup'|'undoReallocation';
type GroupReceipt={groupId:string;action:GroupAction;fixed:boolean;manualReason:string;oldFixed:boolean;oldReason:string;referenceOperationId:string};

export interface ManagementSnapshot {
  scope:Scope; commitRevision:number; controlRevision:number; layout:ConfirmedSeatGeneration;
  rows:(PersonRow & {personId:string;buyerName:string;paid:boolean;issued:boolean;credentialRef:string;currentCycle:number;credentialVersion:number;eligible:boolean})[];
  state:AuthorizationSnapshot['state'];
  groups:ManagementGroup[];
}
export type RevisionKind='moveSeat'|'swapSeats'|'clearSeat'|'renameSeat';
export type BatchKind='assignBatch'|'issueBatch'|RevisionKind|'groupChange';
export type AssignmentTarget={personId:string;seatId:string;displayName?:string};
export interface AssignmentDraft {
  commitRevision:number; controlRevision:number; layoutGeneration:string; layoutRevision:number;
  targets:AssignmentTarget[];
}
interface BatchPlan {
  operationId:string; kind:BatchKind; expectedRevision:number; sourceControlRevision:number;
  sourceLayoutRevision:number; sourceLayoutGeneration:string; actorUid:string; deviceUid:string;
  reason?:string;
  group?:GroupReceipt;
  rows:{personId:string;seatId:string;displayName:string;rosterOrder:number;revision:number;oldSeatId?:string;memberIndex?:number;oldAllocationRevision?:number;allocationRevision?:number;credentialRef?:string;currentCycle?:number;credentialVersion?:number;eligible?:boolean;ticket?:ReturnType<typeof planTicketIssue>}[];
}
export interface BatchReceipt {
  kind:BatchKind; targets:Record<string,{seatId:string;credentialId?:string;confirmationCode?:string;assignmentRevision?:number;oldSeatId?:string;displayName?:string;memberIndex?:number;oldAllocationRevision?:number;allocationRevision?:number}>;
  group?:GroupReceipt;
  reason?:string;
  expectedRevision:number;resultRevision:number;sourceControlRevision:number;sourceLayoutGeneration:string;sourceLayoutRevision:number;
  actorUid:string;deviceUid:string;inputDigest:string;
}

/** 現在認可と暗号化固定入力を使う割当・発券窓口を作る。 */
export function createAssignmentTicketPort(context: {
  scope: Scope; root: string; deviceDatabase: Database;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
  authorizationGeneration(): number;
  readConfirmedLayout(): Promise<ConfirmedSeatGeneration | null>;
}) {
  let managementCache:ManagementSnapshot|undefined;
  let cachedAuthorizationGeneration=-1;
  let draftAccess:Awaited<ReturnType<typeof authorize>>|undefined;
  const draftId='00000000-0000-4000-8000-000000000000';

  /** 対象公演の認可を確認し、失効後のローカル処理も停止する。 */
  async function authorize(operation: AuthorizedOperation) {
    const { snapshot, serverNow } = await context.fetchCurrent();
    checkScope(snapshot, context.scope);
    authorizeOnline(snapshot, operation, serverNow);
    const generation = context.authorizationGeneration();
    /** 現在の認可が変わっていないことを確認する。 */
    const assertCurrent = () => requireValue(context.authorizationGeneration() === generation, 'AUTHORIZATION_CHANGED');
    const binding = { ...context.scope, humanUid: snapshot.role.humanUid, deviceUid: snapshot.deviceAuthUid,
      storageEpoch: snapshot.device.storageEpoch };
    return { snapshot, binding, assertCurrent };
  }

  /** 対象公演の一つの値だけを取得する。 */
  async function read(path: string) {
    return (await get(ref(context.deviceDatabase, context.root + '/' + path))).val();
  }

  /** 固定案をハッシュ化して不変結果と照合できるようにする。 */
  async function digest(input: unknown) {
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    try {
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2,'0')).join('');
    } finally {
      bytes.fill(0);
    }
  }

  /** 取得済み確定構成について対象の一般席を確認する。 */
  function requireSeat(layout: ConfirmedSeatGeneration | null, seatId: string) {
    requireValue(layout && isId(layout.generation) && positive(layout.layoutRevision), 'CONFIRMED_LAYOUT_REQUIRED');
    const seat = layout.sections.flatMap(section => section.seats).find(item => item.seatId === seatId);
    requireValue(seat && seat.usable && seat.category === 'general', 'CONFIRMED_GENERAL_SEAT_REQUIRED');
    return seat;
  }

  /** 公演・名簿・確定座席版を固定する。 */
  async function basis(operationId: string, personId: string, seatId: string, supplied: ConfirmedSeatGeneration | null,
    actor: AuthorizationSnapshot) {
    requireValue(isId(operationId) && isId(personId) && isId(seatId), 'INVALID_ASSIGNMENT_IDS');
    const [revision, control, person, reverse, ticket] = await Promise.all([
      read('event/commit/revision'), read('control/controlRevision'), read('event/people/' + personId),
      read('event/seats/' + seatId), read('event/tickets/' + personId),
    ]);
    const row = person as PersonRow | null;
    requireValue(row && row.active && positive(row.revision) && positive(revision) && positive(control), 'ASSIGNMENT_BASIS_REQUIRED');
    requireSeat(supplied, seatId);
    requireValue(supplied, 'CONFIRMED_LAYOUT_REQUIRED');
    const input = { operationId, personId, seatId, expectedRevision: revision, sourceControlRevision: control,
      sourceLayoutRevision: supplied.layoutRevision, sourceLayoutGeneration: supplied.generation,
      actorUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, displayName: row.displayName };
    return { row, reverse, ticket, input };
  }

  /** 固定された操作の一致を検査する。 */
  async function lookup(input: CommitInput, hash: string, kind: string, ticket?: TicketPlan) {
    const receipt = await read('event/operations/' + input.operationId);
    if (!receipt) return null;
    requireValue(receipt.kind === kind && receipt.personId === input.personId && receipt.seatId === input.seatId &&
      receipt.inputDigest === hash && receipt.actorUid === input.actorUid && receipt.deviceUid === input.deviceUid &&
      receipt.expectedRevision === input.expectedRevision && receipt.resultRevision === input.expectedRevision + 1 &&
      receipt.sourceControlRevision === input.sourceControlRevision && receipt.sourceLayoutRevision === input.sourceLayoutRevision &&
      receipt.sourceLayoutGeneration === input.sourceLayoutGeneration &&
      (!ticket || (receipt.credentialId === ticket.candidate.credentialId && receipt.confirmationCode === ticket.candidate.confirmationCode &&
        receipt.assignmentRevision === ticket.candidate.seatAssignmentRevision)), 'ASSIGNMENT_TICKET_OPERATION_CONFLICT');
    return receipt;
  }

  /** 共通業務版・不変結果・受付用投影を一括送信する。 */
  async function submit(input: CommitInput, kind: 'assignInitial' | 'issueInitial', hash: string,
    writes: Record<string,unknown>, assertCurrent: () => void, previous: boolean, ticket?: TicketPlan) {
    const revision = input.expectedRevision + 1;
    const receipt = { kind, personId: input.personId, seatId: input.seatId, expectedRevision: input.expectedRevision,
      resultRevision: revision, sourceControlRevision: input.sourceControlRevision, sourceLayoutRevision: input.sourceLayoutRevision,
      sourceLayoutGeneration: input.sourceLayoutGeneration, actorUid: input.actorUid, deviceUid: input.deviceUid, inputDigest: hash,
      ...(ticket ? { credentialId: ticket.candidate.credentialId, confirmationCode: ticket.candidate.confirmationCode,
        assignmentRevision: ticket.candidate.seatAssignmentRevision } : {}) };
    const projection = { personId: input.personId, active: true, seatId: input.seatId, displayName: input.displayName,
      credentialRef: ticket?.candidate.credentialId ?? '', currentCycle: ticket?.ticket.cycle ?? 0,
      credentialVersion: ticket?.ticket.credentialVersion ?? 0, eligible: Boolean(ticket), revision };
    assertCurrent();
    if (previous) {
      const stored = await lookup(input, hash, kind, ticket);
      assertCurrent();
      if (stored) return receipt;
    }
    try {
      await update(ref(context.deviceDatabase, context.root), {
        ...writes, 'event/commit': { revision, operationId: input.operationId },
        'event/reception/0000000000': revision, ['event/reception/i-' + input.personId]: projection,
        ['event/operations/' + input.operationId]: { ...receipt, committedAt: serverTimestamp() },
      });
    } catch (error) {
      if (!await lookup(input, hash, kind, ticket).catch(() => { throw error; })) throw error;
    }
    assertCurrent();
    return receipt;
  }

  /** 新規割当を固定保存し、同じ操作IDでは保存した内容だけを使う。 */
  async function assignInitial(operationId: string, personId: string, seatId: string, layout: ConfirmedSeatGeneration | null) {
    const { snapshot,binding,assertCurrent } = await authorize('editAssignments');
    const journal = createAuthorizationOperationJournal(binding,'seat-assignment-operation');
    const previous = await journal.read(operationId,assertCurrent) as AssignmentInput | null;
    let input = previous;
    if (input) {
      requireValue(input.personId === personId && input.seatId === seatId && input.operationId === operationId, 'ASSIGNMENT_OPERATION_CONFLICT');
    } else {
      const {row,reverse,ticket,input: base} = await basis(operationId,personId,seatId,layout,snapshot);
      requireValue(row.seatId === 'none' && !row.groupId && !reverse && !ticket, 'ASSIGNMENT_TARGET_UNAVAILABLE');
      input = { ...base, kind:'assignInitial', rosterOrder:row.rosterOrder };
      await journal.save(operationId,input,assertCurrent);
    }
    const revision = input.expectedRevision + 1;
    return submit(input,'assignInitial',await digest(input),{
      ['event/people/' + personId]: { active:true, seatId, displayName:input.displayName, rosterOrder:input.rosterOrder, revision },
      ['event/seats/' + seatId]: { personId, revision }, ['event/view/' + seatId]: { personId, displayName:input.displayName, revision },
    },assertCurrent,Boolean(previous));
  }

  /** 確定済みの正逆割当を照合し、既存の発券計画を固定保存して一体確定する。 */
  async function issueInitial(operationId: string, personId: string, seatId: string, layout: ConfirmedSeatGeneration | null) {
    const { snapshot,binding,assertCurrent } = await authorize('manageTickets');
    const journal = createTicketIssueJournal(binding,assertCurrent);
    const previous = await journal.read(operationId) as TicketPlan | null;
    let plan = previous;
    if (plan) {
      requireValue(plan.candidate.attendeeId === personId && plan.candidate.seatId === seatId && plan.delivery, 'TICKET_ISSUE_OPERATION_CONFLICT');
    } else {
      const {row,reverse,ticket,input} = await basis(operationId,personId,seatId,layout,snapshot);
      requireValue(row.seatId === seatId && reverse?.personId === personId && reverse.revision === row.revision && !ticket,
        'TICKET_ASSIGNMENT_MISMATCH');
      const scope = context.scope;
      const candidate = prepareTicketCredential(scope,{...scope,attendeeId:personId,active:true},
        {...scope,attendeeId:personId,seatId,fixed:false,revision:row.revision},layout);
      plan = { ...planTicketIssue(operationId,candidate,{commitRevision:input.expectedRevision,controlRevision:input.sourceControlRevision,
        state:snapshot.state,ticket:null,credential:null,code:null},{kind:'initial'}),delivery:input };
      await journal.save(plan);
    }
    return submit(plan.delivery,'issueInitial',await digest(plan),{
      ['event/tickets/' + personId]:plan.ticket, ['event/credentials/' + plan.candidate.credentialId]:plan.credential,
      ['event/codes/' + plan.candidate.confirmationCode]:plan.code,
    },assertCurrent,Boolean(previous),plan);
  }

  /** 結果照会だけを行い、固定案を自動送信しない。 */
  async function check(operationId: string, kind: 'assignInitial' | 'issueInitial') {
    const {binding,assertCurrent} = await authorize(kind === 'assignInitial' ? 'editAssignments' : 'manageTickets');
    const fixed = kind === 'assignInitial'
      ? await createAuthorizationOperationJournal(binding,'seat-assignment-operation').read(operationId,assertCurrent) as AssignmentInput | null
      : await createTicketIssueJournal(binding,assertCurrent).read(operationId) as TicketPlan | null;
    requireValue(fixed,'ASSIGNMENT_TICKET_OPERATION_REQUIRED');
    const input = 'delivery' in fixed ? fixed.delivery : fixed;
    const receipt = await lookup(input,await digest(fixed),kind,'delivery' in fixed ? fixed : undefined);
    assertCurrent();
    return receipt ? {status:'confirmed' as const,receipt} : {status:'notFound' as const};
  }

  /** 同じ取得版の管理用一覧をページ単位で読む。行ごとの追加取得は行わない。 */
  async function readPages<T>(path: string): Promise<Record<string,T>> {
    const rows: Record<string,T> = {};
    let cursor: string | undefined;
    while (true) {
      const constraints = cursor ? [orderByKey(),startAfter(cursor),limitToFirst(100)] : [orderByKey(),limitToFirst(100)];
      const page = await get(query(ref(context.deviceDatabase,context.root+'/'+path),...constraints));
      let count = 0;
      page.forEach(child => {
        rows[child.key!] = child.val() as T;
        cursor = child.key!;
        count++;
      });
      if (count < 100) return rows;
    }
  }

  /** 版が変わった時だけ本文を取得し、購入者名と発券状況を端末で結合する。 */
  async function readManagement(): Promise<ManagementSnapshot> {
    const access=await authorize('editAssignments');
    const {snapshot,assertCurrent}=access;
    const generation = context.authorizationGeneration();
    const [revision,control,layout] = await Promise.all([
      read('event/commit/revision'),read('control/controlRevision'),context.readConfirmedLayout(),
    ]);
    requireValue(positive(revision) && positive(control) && layout,'ASSIGNMENT_BASIS_REQUIRED');
    if (managementCache && cachedAuthorizationGeneration === generation &&
      managementCache.commitRevision === revision && managementCache.controlRevision === control &&
      managementCache.layout.generation === layout.generation && managementCache.layout.layoutRevision === layout.layoutRevision) {
      assertCurrent();
      draftAccess=access;
      return structuredClone(managementCache);
    }
    const [people,profiles,links,buyers,reception] = await Promise.all([
      readPages<PersonRow>('event/people'),readPages<{paid:boolean}>('event/profiles'),
      readPages<string>('customer/personBuyers'),readPages<{name:string}>('customer/buyers'),
      readPages<{credentialRef:string;eligible:boolean;currentCycle:number;credentialVersion:number}>('event/reception'),
    ]);
    const hasGroups=Object.values(people).some(row=>row.groupId);
    const [groupInfo,groupStates]=hasGroups?await Promise.all([
      readPages<{count:number;members:Record<string,string>;importGroupLabel?:string}>('event/groupInfo'),
      readPages<Omit<ManagementGroup,'groupId'|'members'|'importGroupLabel'>>('event/groupStates'),
    ]):[{},{}];
    const [after, head] = await Promise.all([read('event/commit/revision'),read('head')]);
    requireValue(revision === after && head?.generation === layout.generation && head?.revision === layout.layoutRevision,
      'ASSIGNMENT_BASIS_CHANGED');
    assertCurrent();
    const rows = Object.entries(people).map(([personId,row]) => {
      const buyerId=links[personId];
      const buyer = buyerId ? buyers[buyerId] : undefined;
      requireValue(isId(personId) && profiles[personId] && buyer && typeof buyer.name === 'string','INCOMPLETE_MANAGEMENT_ROSTER');
      return { ...row,personId,buyerName:buyer.name,paid:profiles[personId].paid === true,
        issued: Boolean(reception['i-'+personId]?.credentialRef),
        credentialRef:reception['i-'+personId]?.credentialRef??'',eligible:reception['i-'+personId]?.eligible??false,
        currentCycle:reception['i-'+personId]?.currentCycle??0,credentialVersion:reception['i-'+personId]?.credentialVersion??0 };
    }).sort((a,b)=>a.rosterOrder-b.rosterOrder);
    const grouped=new Map<string,string[]>();
    for(const row of rows)if(row.groupId){
      const members=grouped.get(row.groupId)??[];
      members.push(row.personId);grouped.set(row.groupId,members);
    }
    const groups=[...grouped].map(([groupId,members])=>{
      const info=groupInfo[groupId],state=groupStates[groupId];
      requireValue(info&&state&&info.count===members.length&&members.every((id,index)=>info.members['m'+index]===id)&&
        typeof state.fixed==='boolean'&&typeof state.manualReason==='string','INCOMPLETE_GROUP_MEMBERSHIP');
      return {groupId,members,importGroupLabel:info.importGroupLabel??'',...state};
    });
    const result = { scope:context.scope,commitRevision:revision,controlRevision:control,layout,rows,state:snapshot.state,groups };
    managementCache = result;
    draftAccess=access;
    cachedAuthorizationGeneration = generation;
    return structuredClone(result);
  }

  /** 読み込み時の認可と端末鍵で割当下書きを復元する。通信は追加しない。 */
  async function readDraft():Promise<AssignmentDraft|null> {
    requireValue(draftAccess,'ASSIGNMENT_BASIS_REQUIRED');
    const {binding,assertCurrent}=draftAccess;
    return await createAuthorizationOperationJournal(binding,'assignment-draft').read(draftId,assertCurrent) as AssignmentDraft|null;
  }

  /** 明示保存された案を端末内へ上書きする。業務確定版は更新しない。 */
  async function saveDraft(draft:AssignmentDraft) {
    requireValue(draftAccess,'ASSIGNMENT_BASIS_REQUIRED');
    const {binding,assertCurrent}=draftAccess;
    await createAuthorizationOperationJournal(binding,'assignment-draft').save(draftId,draft,assertCurrent);
  }

  /** 一括操作の不変結果と全対象を照合する。 */
  async function lookupBatch(plan: BatchPlan, hash: string) {
    const receipt = await read('event/operations/'+plan.operationId);
    if (!receipt) return null;
    requireValue(receipt.kind===plan.kind && receipt.inputDigest===hash &&
      receipt.actorUid===plan.actorUid && receipt.deviceUid===plan.deviceUid &&
      receipt.expectedRevision===plan.expectedRevision && receipt.resultRevision===plan.expectedRevision+1 &&
      receipt.sourceControlRevision===plan.sourceControlRevision && receipt.sourceLayoutRevision===plan.sourceLayoutRevision &&
      receipt.sourceLayoutGeneration===plan.sourceLayoutGeneration &&
      receipt.reason===plan.reason && (!plan.group||Object.entries(plan.group).every(([key,value])=>receipt.group?.[key]===value)) && Object.keys(receipt.targets??{}).length===plan.rows.length &&
      plan.rows.every(row=>receipt.targets[row.personId]?.seatId===row.seatId &&
        (!row.oldSeatId || (receipt.targets[row.personId]?.oldSeatId===row.oldSeatId &&
          receipt.targets[row.personId]?.displayName===row.displayName)) &&
        (row.memberIndex===undefined||(receipt.targets[row.personId]?.memberIndex===row.memberIndex&&
          receipt.targets[row.personId]?.oldAllocationRevision===row.oldAllocationRevision&&receipt.targets[row.personId]?.allocationRevision===row.allocationRevision)) &&
        (row.ticket ? receipt.targets[row.personId]?.credentialId===row.ticket.candidate.credentialId &&
          receipt.targets[row.personId]?.confirmationCode===row.ticket.candidate.confirmationCode &&
          receipt.targets[row.personId]?.assignmentRevision===row.revision : true)), 'ASSIGNMENT_TICKET_OPERATION_CONFLICT');
    return receipt;
  }

  /** 確定済み結果を端末の管理一覧に反映し、全件再取得を避ける。 */
  function applyBatchReceipt(plan: BatchPlan) {
    if (!managementCache || managementCache.commitRevision!==plan.expectedRevision ||
        managementCache.layout.generation!==plan.sourceLayoutGeneration) return;
    const changed = new Map(plan.rows.map(row=>[row.personId,row]));
    managementCache = { ...managementCache,commitRevision:plan.expectedRevision+1,
      groups:managementCache.groups.map(group=>group.groupId===plan.group?.groupId?
        {...group,fixed:plan.group.fixed,manualReason:plan.group.manualReason,revision:plan.expectedRevision+1,lastOperationId:plan.operationId,lastAction:plan.group.action}:group),
      rows:managementCache.rows.map(row=>{
        const item=plan.group?.action==='unlockGroup'?undefined:changed.get(row.personId);
        return item ? { ...row,seatId:item.seatId,issued:plan.kind==='issueBatch' || row.issued,
          displayName:item.displayName,...(item.allocationRevision!==undefined?{allocationRevision:item.allocationRevision}:{}),
          credentialRef:item.ticket?.candidate.credentialId??row.credentialRef,
          currentCycle:item.ticket?.ticket.cycle??row.currentCycle,
          credentialVersion:item.ticket?.ticket.credentialVersion??row.credentialVersion,
          eligible:item.ticket?true:row.eligible,
          revision:plan.kind==='issueBatch' ? row.revision : plan.expectedRevision+1 } : row;
      }) };
  }

  /** 一操作の全対象を同じ版で固定し、すべてを一度に更新する。 */
  async function submitBatch(plan: BatchPlan, previous: boolean, assertCurrent:()=>void) {
    const hash=await digest(plan), revision=plan.expectedRevision+1;
    assertCurrent();
    if (previous) {
      const found=await lookupBatch(plan,hash);
      assertCurrent();
      if (found) { applyBatchReceipt(plan); return found as BatchReceipt; }
    }
    const targets: BatchReceipt['targets']={};
    const writes:Record<string,unknown>={ 'event/commit':{revision,operationId:plan.operationId},'event/reception/0000000000':revision };
    // 先に移動元を解放する。交換先への書込みで同じキーを上書きする。
    for (const row of plan.rows) {
      if(plan.group?.action!=='unlockGroup'&&row.oldSeatId && row.oldSeatId!=='none' && row.oldSeatId!==row.seatId) {
        writes['event/seats/'+row.oldSeatId]=null;
        writes['event/view/'+row.oldSeatId]=null;
      }
    }
    for (const row of plan.rows) {
      const { personId,seatId,displayName,ticket }=row;
      targets[personId]={seatId,...(row.memberIndex!==undefined?{memberIndex:row.memberIndex,oldAllocationRevision:row.oldAllocationRevision,allocationRevision:row.allocationRevision}:{}),
        ...(row.oldSeatId?{oldSeatId:row.oldSeatId,displayName}:{}),...(ticket?{credentialId:ticket.candidate.credentialId,confirmationCode:ticket.candidate.confirmationCode,
        assignmentRevision:row.revision}:{})};
      if(plan.group?.action==='unlockGroup')continue;
      if (ticket) {
        writes['event/tickets/'+personId]=ticket.ticket;
        writes['event/credentials/'+ticket.candidate.credentialId]=ticket.credential;
        writes['event/codes/'+ticket.candidate.confirmationCode]=ticket.code;
      } else {
        writes['event/people/'+personId]={active:true,seatId,displayName,rosterOrder:row.rosterOrder,revision,
          ...(plan.group?{groupId:plan.group.groupId,allocationRevision:row.allocationRevision}: {})};
        if(seatId!=='none') {
          writes['event/seats/'+seatId]={personId,revision};
          writes['event/view/'+seatId]={personId,displayName,revision};
        }
      }
      writes['event/reception/i-'+personId]={personId,active:true,seatId,displayName,
        credentialRef:ticket?.candidate.credentialId??row.credentialRef??'',currentCycle:ticket?.ticket.cycle??row.currentCycle??0,
        credentialVersion:ticket?.ticket.credentialVersion??row.credentialVersion??0,eligible:Boolean(ticket)||Boolean(row.eligible),revision};
    }
    if(plan.group)writes['event/groupStates/'+plan.group.groupId]={fixed:plan.group.fixed,manualReason:plan.group.manualReason,revision,lastOperationId:plan.operationId,lastAction:plan.group.action};
    const receipt:BatchReceipt={kind:plan.kind,targets,...(plan.group?{group:plan.group}:{}),...(plan.reason!==undefined?{reason:plan.reason}:{}),expectedRevision:plan.expectedRevision,resultRevision:revision,
      sourceControlRevision:plan.sourceControlRevision,sourceLayoutGeneration:plan.sourceLayoutGeneration,
      sourceLayoutRevision:plan.sourceLayoutRevision,actorUid:plan.actorUid,deviceUid:plan.deviceUid,inputDigest:hash};
    writes['event/operations/'+plan.operationId]={...receipt,committedAt:serverTimestamp()};
    requireValue(new TextEncoder().encode(JSON.stringify(writes)).byteLength<16_000_000,'ASSIGNMENT_TICKET_WRITE_BUDGET');
    assertCurrent();
    try {
      await update(ref(context.deviceDatabase,context.root),writes);
    } catch(error) {
      if (!await lookupBatch(plan,hash).catch(()=>{throw error})) throw error;
    }
    assertCurrent();
    applyBatchReceipt(plan);
    return receipt;
  }

  /** 管理画面の同一版全名簿を、既存の配置計算の型へ変換する。 */
  function allocationSnapshot(basis:ManagementSnapshot):AllocationSnapshot {
    const versions={commit:basis.commitRevision,layout:basis.layout.layoutRevision,source:basis.layout.layoutRevision,
      assignment:basis.commitRevision,attendee:1,ticket:1,control:basis.controlRevision,reception:basis.commitRevision};
    const states=new Map(basis.groups.map(group=>[group.groupId,group]));
    return {versions,people:basis.rows.map(row=>({...basis.scope,attendeeId:row.personId,groupId:row.groupId??null,
      rosterOrder:row.rosterOrder,attendancePlan:row.active?'planned':'cancelled',paid:row.paid})),
      groupStates:basis.groups.map(group=>({groupId:group.groupId,fixed:group.fixed,manualReason:group.manualReason||null})),
      layout:{...basis.scope,sections:basis.layout.sections,
        assignments:basis.rows.filter(row=>row.seatId!=='none').map(row=>({...basis.scope,attendeeId:row.personId,seatId:row.seatId,
          ...(row.groupId?{groupId:row.groupId}:{}),fixed:row.groupId?states.get(row.groupId)?.fixed===true:false,
          revision:(row.allocationRevision??row.revision)+(row.groupId&&states.get(row.groupId)?.lastAction==='unlockGroup'?1:0)})),
        ticketProtections:basis.rows.map(row=>({...basis.scope,attendeeId:row.personId,issued:row.issued,sent:false,
          hasIssuedHistory:row.issued,activeCredentialId:row.credentialRef||null}))}};
  }

  /** 確定操作の証跡から計算に必要な旧席・固定状態・直前版を復元する。 */
  function groupHistory(basis:ManagementSnapshot,operationId:string,receipt:BatchReceipt):AssignmentEvent {
    const group=receipt.group;
    requireValue(receipt.kind==='groupChange'&&group&&(group.action==='unlockGroup'||group.action==='reallocateGroup'),'INVALID_GROUP_HISTORY');
    const versions=allocationSnapshot(basis).versions;
    const expectedVersions={...versions,commit:receipt.expectedRevision,assignment:receipt.expectedRevision,reception:receipt.expectedRevision};
    const projection=(before:boolean)=>({
      groups:[{groupId:group.groupId,fixed:before?group.oldFixed:group.fixed,manualReason:(before?group.oldReason:group.manualReason)||null}],
      rows:Object.entries(receipt.targets).map(([attendeeId,target])=>{
        const seatId=before?target.oldSeatId:target.seatId;
        const revision=before?target.oldAllocationRevision:target.allocationRevision;
        return {attendeeId,assignment:seatId&&seatId!=='none'?{...basis.scope,attendeeId,seatId,groupId:group.groupId,
          fixed:before?group.oldFixed:group.fixed,revision:revision!}:null};
      })
    });
    const before=projection(true),after=projection(false);
    return {...basis.scope,operationId,actorId:receipt.actorUid,deviceId:receipt.deviceUid,requestedAt:1,kind:group.action,
      groupId:group.groupId,expectedVersions,resultVersions:versions,before,after,individualOrder:[],problems:[],
      ...(group.action==='reallocateGroup'?{undoTarget:{...before,groups:[{groupId:group.groupId,fixed:true,manualReason:group.oldReason||null}],
        rows:before.rows.map(row=>({attendeeId:row.attendeeId,assignment:row.assignment?{...row.assignment,fixed:true,revision:row.assignment.revision-1}:null}))},
        referenceOperationId:group.referenceOperationId}: {})};
  }

  /** 席案を既存計算から作り、全員の変更を端末の確認画面に返す。 */
  async function prepareGroup(operationId:string,action:GroupAction,groupId:string,basis:ManagementSnapshot,seatIds:string[]=[],reason='') {
    requireValue(basis.state==='preparing','GROUP_OPERATION_UNAVAILABLE');
    const allocation=allocationSnapshot(basis),group=basis.groups.find(item=>item.groupId===groupId);
    requireValue(group,'INVALID_GROUP');
    const access=draftAccess;
    requireValue(access,'ASSIGNMENT_BASIS_REQUIRED');access.assertCurrent();
    const command={...basis.scope,operationId,actorId:access.snapshot.role.humanUid,deviceId:access.snapshot.deviceAuthUid,
      requestedAt:Date.now(),expectedVersions:allocation.versions,groupId};
    let plan:AssignmentPlan;
    if(action==='allocateGroup')plan=autoAllocate(allocation,{...command,mode:'roster'});
    else if(action==='splitGroup')plan=splitGroup(allocation,{...command,seatIds,reason});
    else if(action==='unlockGroup')plan=unlockGroup(allocation,command);
    else {
      const source=await read('event/operations/'+group.lastOperationId) as BatchReceipt;
      access.assertCurrent();
      requireValue(source?.resultRevision===basis.commitRevision&&source.sourceControlRevision===basis.controlRevision&&source.sourceLayoutRevision===basis.layout.layoutRevision&&source.sourceLayoutGeneration===basis.layout.generation,'NOT_LAST_GROUP_OPERATION');
      const history=groupHistory(basis,group.lastOperationId,source);
      const readHistory=(id:string)=>id===history.operationId?history:undefined;
      plan=action==='reallocateGroup'?reallocateGroup(allocation,command,history.operationId,readHistory):
        undoReallocation(allocation,command,history.operationId,readHistory);
    }
    const nextState=plan.after.groupStates.find(state=>state.groupId===groupId)!;
    const assignments=new Map(plan.after.layout.assignments.map(row=>[row.attendeeId,row]));
    const existing=new Map(allocation.layout.assignments.map(row=>[row.attendeeId,row]));
    const rows=group.members.map((personId,memberIndex)=>{
      const row=basis.rows.find(item=>item.personId===personId)!;
      requireValue(row.active&&!row.issued,'GROUP_ISSUED');
      const before=existing.get(personId),after=assignments.get(personId);
      if(action==='allocateGroup')requireValue(after&&!before,'GROUP_ALLOCATION_UNAVAILABLE');
      return {personId,memberIndex,seatId:after?.seatId??'none',oldSeatId:before?.seatId??'none',
        oldAllocationRevision:before?.revision??0,allocationRevision:after?.revision??0,displayName:row.displayName,
        rosterOrder:row.rosterOrder,revision:row.revision,credentialRef:row.credentialRef,currentCycle:row.currentCycle,
        credentialVersion:row.credentialVersion,eligible:row.eligible};
    });
    access.assertCurrent();
    const groupProof:GroupReceipt={groupId,action,fixed:nextState.fixed,manualReason:nextState.manualReason??'',oldFixed:group.fixed,
      oldReason:group.manualReason,referenceOperationId:plan.event.referenceOperationId??''};
    return {operationId,kind:'groupChange' as const,rows,group:groupProof,expectedRevision:basis.commitRevision,sourceControlRevision:basis.controlRevision,
      sourceLayoutRevision:basis.layout.layoutRevision,sourceLayoutGeneration:basis.layout.generation,
      actorUid:access.snapshot.role.humanUid,deviceUid:access.snapshot.deviceAuthUid};
  }

  /** 確認したグループ案を固定してから従来の一体確定へ渡す。 */
  async function commitGroup(plan:Awaited<ReturnType<typeof prepareGroup>>) {
    const {snapshot,binding,assertCurrent}=await authorize('editAssignments');
    requireValue(plan.actorUid===snapshot.role.humanUid&&plan.deviceUid===snapshot.deviceAuthUid,'AUTHORIZATION_CHANGED');
    const journal=createAuthorizationOperationJournal(binding,'assignment-ticket-batch');
    const previous=await journal.read(plan.operationId,assertCurrent) as BatchPlan|null;
    await journal.save(plan.operationId,plan,assertCurrent);
    return submitBatch(plan,Boolean(previous),assertCurrent);
  }

  /** 確定済みの席の前後関係を検証し、受付資格を変えずに修正対象を固定する。 */
  function planRevision(kind:RevisionKind,targets:AssignmentTarget[],basis:ManagementSnapshot,reason:string) {
    requireValue(targets.length===(kind==='swapSeats'?2:1) && reason.length<=500,'INVALID_ASSIGNMENT_REVISION');
    const rows=targets.map(target=>{
      const row=basis.rows.find(item=>item.personId===target.personId);
      requireValue(row?.active && row.seatId!=='none' && !row.groupId,'ASSIGNMENT_TARGET_UNAVAILABLE');
      const occupied=basis.rows.find(item=>item.seatId===target.seatId);
      const displayName=target.displayName??row.displayName;
      requireValue(formatSeatDisplayName(displayName).characterCount>0,'INVALID_DISPLAY_NAME');
      if(kind==='clearSeat')requireValue(!row.issued && target.seatId==='none' && basis.state==='preparing','ASSIGNMENT_CLEAR_FORBIDDEN');
      else requireSeat(basis.layout,target.seatId);
      if(kind==='moveSeat')requireValue(!occupied && (!row.issued||reason.trim().length>0) &&
        (basis.state==='preparing'||reason.trim().length>0),'ASSIGNMENT_TARGET_UNAVAILABLE');
      if(kind==='swapSeats')requireValue(occupied && occupied.personId!==row.personId &&
        targets.some(other=>other.personId===occupied.personId&&other.seatId===row.seatId) &&
        (basis.state==='preparing'||reason.trim().length>0),'INVALID_ASSIGNMENT_SWAP');
      if(kind==='renameSeat')requireValue(target.seatId===row.seatId && displayName!==row.displayName &&
        ((!row.issued&&basis.state==='preparing')||reason.trim().length>0),'INVALID_DISPLAY_NAME');
      if(kind!=='renameSeat')requireValue(displayName===row.displayName,'INVALID_DISPLAY_NAME');
      return {personId:row.personId,seatId:target.seatId,oldSeatId:row.seatId,displayName,rosterOrder:row.rosterOrder,
        revision:row.revision,credentialRef:row.credentialRef,currentCycle:row.currentCycle,credentialVersion:row.credentialVersion,eligible:row.eligible};
    });
    return rows;
  }

  /** 一括割当・発券の確認済み対象を固定保存する。行ごとの通信は行わない。 */
  async function commitBatch(operationId:string,kind:BatchKind,selected:AssignmentTarget[],basis:ManagementSnapshot,reason?:string) {
    const {snapshot,binding,assertCurrent}=await authorize(kind==='issueBatch'?'manageTickets':'editAssignments');
    requireValue(isId(operationId) && selected.length>0 && positive(basis.commitRevision),'INVALID_ASSIGNMENT_BATCH');
    checkScope(basis.scope,context.scope);
    requireValue(kind!=='groupChange','GROUP_OPERATION_REQUIRED');
    const revisionKind=kind!=='assignBatch'&&kind!=='issueBatch';
    if(revisionKind)reason=reason??'';
    else requireValue(reason===undefined,'INVALID_ASSIGNMENT_REVISION');
    const journal=createAuthorizationOperationJournal(binding,'assignment-ticket-batch');
    const previous=await journal.read(operationId,assertCurrent) as BatchPlan|null;
    if (previous) {
      requireValue(previous.kind===kind && previous.reason===reason && previous.rows.length===selected.length &&
        previous.rows.every((row,index)=>row.personId===selected[index]?.personId && row.seatId===selected[index]?.seatId && (selected[index]?.displayName===undefined||row.displayName===selected[index]?.displayName)),
        'ASSIGNMENT_TICKET_OPERATION_CONFLICT');
      return submitBatch(previous,true,assertCurrent);
    }
    requireValue(snapshot.state===basis.state && (snapshot.state==='preparing'||(revisionKind&&['operating','stopped'].includes(snapshot.state))),
      'ASSIGNMENT_TICKET_UNAVAILABLE');
    if(revisionKind) {
      const rows=planRevision(kind,selected,basis,reason??'');
      const plan:BatchPlan={operationId,kind,rows,reason:reason??'',expectedRevision:basis.commitRevision,sourceControlRevision:basis.controlRevision,
        sourceLayoutRevision:basis.layout.layoutRevision,sourceLayoutGeneration:basis.layout.generation,
        actorUid:snapshot.role.humanUid,deviceUid:snapshot.deviceAuthUid};
      await journal.save(operationId,plan,assertCurrent);
      return submitBatch(plan,false,assertCurrent);
    }
    const people=new Map(basis.rows.map(row=>[row.personId,row]));
    const occupied=new Set(basis.rows.filter(row=>row.seatId!=='none').map(row=>row.seatId));
    const persons=new Set<string>(), seats=new Set<string>(), codes=new Set<string>(), credentials=new Set<string>();
    const rows=selected.map(({personId,seatId})=>{
      requireValue(isId(personId)&&isId(seatId)&&!persons.has(personId)&&!seats.has(seatId),'INVALID_ASSIGNMENT_BATCH_TARGET');
      persons.add(personId); seats.add(seatId);
      const row=people.get(personId);
      requireValue(row?.active&&!row.issued,'ASSIGNMENT_TARGET_UNAVAILABLE');
      requireSeat(basis.layout,seatId);
      if (kind==='assignBatch') {
        requireValue(row.seatId==='none'&&!row.groupId&&!occupied.has(seatId),'ASSIGNMENT_TARGET_UNAVAILABLE');
        return {personId,seatId,displayName:row.displayName,rosterOrder:row.rosterOrder,revision:row.revision};
      }
      requireValue(row.seatId===seatId,'TICKET_ASSIGNMENT_MISMATCH');
      const attendee={...context.scope,attendeeId:personId,active:true};
      const assignment={...context.scope,attendeeId:personId,seatId,fixed:false,revision:row.revision};
      let candidate=prepareTicketCredential(context.scope,attendee,assignment,basis.layout);
      while (codes.has(candidate.confirmationCode)||credentials.has(candidate.credentialId)) {
        candidate=prepareTicketCredential(context.scope,attendee,assignment,basis.layout);
      }
      codes.add(candidate.confirmationCode); credentials.add(candidate.credentialId);
      const ticket=planTicketIssue(operationId,candidate,{commitRevision:basis.commitRevision,controlRevision:basis.controlRevision,
        state:basis.state,ticket:null,credential:null,code:null},{kind:'initial'});
      return {personId,seatId,displayName:row.displayName,rosterOrder:row.rosterOrder,revision:row.revision,ticket};
    });
    const plan:BatchPlan={operationId,kind,rows,expectedRevision:basis.commitRevision,sourceControlRevision:basis.controlRevision,
      sourceLayoutRevision:basis.layout.layoutRevision,sourceLayoutGeneration:basis.layout.generation,
      actorUid:snapshot.role.humanUid,deviceUid:snapshot.deviceAuthUid};
    await journal.save(operationId,plan,assertCurrent);
    return submitBatch(plan,false,assertCurrent);
  }

  /** 不明結果の照会だけを行い、明示操作まで書き込まない。 */
  async function checkBatch(operationId:string,kind:BatchKind) {
    const {binding,assertCurrent}=await authorize(kind==='issueBatch'?'manageTickets':'editAssignments');
    const plan=await createAuthorizationOperationJournal(binding,'assignment-ticket-batch').read(operationId,assertCurrent) as BatchPlan|null;
    requireValue(plan&&plan.kind===kind,'ASSIGNMENT_TICKET_OPERATION_REQUIRED');
    const receipt=await lookupBatch(plan,await digest(plan));
    assertCurrent();
    if (receipt) applyBatchReceipt(plan);
    return receipt?{status:'confirmed' as const,receipt:receipt as BatchReceipt}:{status:'notFound' as const};
  }

  return { assignInitial, issueInitial, check, readConfirmedLayout:context.readConfirmedLayout,readManagement,readDraft,saveDraft,prepareGroup,commitGroup,commitBatch,checkBatch };
}

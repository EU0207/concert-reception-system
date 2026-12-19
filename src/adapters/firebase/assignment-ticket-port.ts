// 確定席への初回割当と、保存済み割当からの初回発券を通常SDKへ接続する。

import { get, ref, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import type { AuthorizationSnapshot, AuthorizedOperation } from '../../domain/authorization/types.ts';
import type { ConfirmedSeatGeneration } from './shared-seat-port.ts';
import { authorizeOnline } from '../../domain/authorization/policy.ts';
import { checkScope, isId, positive, requireValue } from '../../domain/seats/validation.ts';
import { prepareTicketCredential } from '../../domain/seats/ticket-credential.ts';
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
  active: boolean; seatId: string; displayName: string; rosterOrder: number; revision: number; groupId?: string;
}

/** 現在認可と暗号化固定入力を使う割当・発券窓口を作る。 */
export function createAssignmentTicketPort(context: {
  scope: Scope; root: string; deviceDatabase: Database;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
  authorizationGeneration(): number;
  readConfirmedLayout(): Promise<ConfirmedSeatGeneration | null>;
}) {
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

  return { assignInitial, issueInitial, check, readConfirmedLayout: context.readConfirmedLayout };
}

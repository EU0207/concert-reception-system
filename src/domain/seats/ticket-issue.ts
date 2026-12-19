// 初回発券・紛失再発行の保存案を作り、券と新旧資格・予約の更新をまとめる。

import type { Scope, TicketProtection } from './types.ts';
import { isTicketConfirmationCode, isTicketCredentialId, prepareTicketCredential } from './ticket-credential.ts';
import { checkScope, isId, positive, requireValue, SEAT_LIMITS, text } from './validation.ts';

type CredentialCandidate = ReturnType<typeof prepareTicketCredential>;

interface TicketState extends Scope {
  attendeeId: string;
  revision: number;
  cycle: number;
  cycleClosed: boolean;
  credentialVersion: number;
  activeCredentialId: string | null;
  confirmationCode: string | null;
  issued: boolean;
  sent: boolean;
  hasIssuedHistory: boolean;
  hasSentHistory: boolean;
}

interface CredentialState extends Scope {
  attendeeId: string;
  credentialId: string;
  confirmationCode: string;
  cycle: number;
  credentialVersion: number;
  active: boolean;
  revision: number;
}

interface CodeReservation extends Scope {
  confirmationCode: string;
  credentialId: string;
  active: boolean;
  revision: number;
}

type IssueAction = { kind: 'initial' } | {
  kind: 'reissue';
  reason: string;
  stoppedTerminalsConfirmed: boolean;
};

interface IssueBasis {
  commitRevision: number;
  controlRevision: number;
  state: 'preparing' | 'operating' | 'stopped' | 'ended' | 'closed';
  ticket: TicketState | null;
  credential: CredentialState | null;
  code: CodeReservation | null;
}

/** 現在券から、席変更で参照する発券済み保護を作る。 */
export function ticketProtection(ticket: TicketState): TicketProtection {
  return {
    environmentId: ticket.environmentId,
    performanceId: ticket.performanceId,
    attendeeId: ticket.attendeeId,
    issued: ticket.issued,
    sent: ticket.sent,
    hasIssuedHistory: ticket.hasIssuedHistory || ticket.hasSentHistory,
    activeCredentialId: ticket.activeCredentialId,
  };
}

/** 固定した資格候補と確認した現在版から、一体で送る発券・再発行入力を作る。 */
export function planTicketIssue(operationId: string, candidate: CredentialCandidate, basis: IssueBasis, action: IssueAction) {
  const { ticket, credential, code } = basis;
  const scope = { environmentId: candidate.environmentId, performanceId: candidate.performanceId };
  requireValue(isId(operationId) && isId(scope.environmentId) && isId(scope.performanceId) &&
    isId(candidate.attendeeId) && isId(candidate.seatId) && isId(candidate.sectionId) && isId(candidate.generation) &&
    positive(candidate.layoutRevision) && positive(candidate.seatAssignmentRevision) &&
    isTicketCredentialId(candidate.credentialId) && isTicketConfirmationCode(candidate.confirmationCode), 'INVALID_TICKET_ISSUE_INPUT');
  const revision = basis.commitRevision + 1;
  requireValue(positive(basis.commitRevision) && positive(revision) && positive(basis.controlRevision), 'INVALID_TICKET_ISSUE_BASIS');
  requireValue(basis.state === 'preparing' || basis.state === 'operating' || basis.state === 'stopped', 'TICKET_ISSUE_UNAVAILABLE');

  if (ticket) {
    checkScope(ticket, scope);
    requireValue(ticket.attendeeId === candidate.attendeeId && positive(ticket.cycle) &&
      positive(ticket.revision) && ticket.revision <= basis.commitRevision, 'TICKET_STATE_MISMATCH');
  }

  const freshCycle = !ticket || ticket.cycleClosed;
  let previous: { credential: CredentialState; code: CodeReservation; reason: string; stoppedTerminalsConfirmed: true } | null = null;

  if (action.kind === 'reissue') {
    requireValue(basis.state === 'stopped' && action.stoppedTerminalsConfirmed === true, 'TICKET_REISSUE_STOP_REQUIRED');
    text(action.reason, SEAT_LIMITS.reason, 'TICKET_REISSUE_REASON_REQUIRED');
    requireValue(ticket && !ticket.cycleClosed && credential?.active === true && code?.active === true, 'TICKET_CURRENT_CREDENTIAL_REQUIRED');
    checkScope(credential, scope);
    checkScope(code, scope);
    requireValue(credential.attendeeId === ticket.attendeeId && credential.cycle === ticket.cycle &&
      positive(ticket.credentialVersion) && credential.credentialVersion === ticket.credentialVersion &&
      isTicketCredentialId(credential.credentialId) && isTicketConfirmationCode(credential.confirmationCode) &&
      credential.credentialId === ticket.activeCredentialId && credential.credentialId === code.credentialId &&
      credential.confirmationCode === ticket.confirmationCode && credential.confirmationCode === code.confirmationCode,
    'TICKET_CURRENT_CREDENTIAL_MISMATCH');
    requireValue(candidate.credentialId !== credential.credentialId && candidate.confirmationCode !== code.confirmationCode,
      'TICKET_REISSUE_REUSED_CREDENTIAL');
    previous = { credential: { ...credential, active: false, revision }, code: { ...code, active: false, revision },
      reason: action.reason.trim(), stoppedTerminalsConfirmed: true };
  } else {
    requireValue(!credential && !code && (!ticket || (ticket.activeCredentialId === null && ticket.confirmationCode === null)),
      'TICKET_CREDENTIAL_ALREADY_EXISTS');
  }

  const cycle = freshCycle ? (ticket?.cycle ?? 0) + 1 : ticket.cycle;
  const credentialVersion = action.kind === 'reissue' ? (ticket?.credentialVersion ?? 0) + 1 : 1;
  requireValue(positive(cycle) && positive(credentialVersion), 'TICKET_VERSION_OVERFLOW');
  const nextTicket: TicketState = {
    ...scope, attendeeId: candidate.attendeeId, revision, cycle, cycleClosed: false, credentialVersion,
    activeCredentialId: candidate.credentialId, confirmationCode: candidate.confirmationCode,
    issued: !freshCycle && ticket.issued, sent: !freshCycle && ticket.sent,
    hasIssuedHistory: !freshCycle && (ticket.hasIssuedHistory || ticket.issued),
    hasSentHistory: !freshCycle && (ticket.hasSentHistory || ticket.sent),
  };
  const nextCredential: CredentialState = {
    ...scope, attendeeId: candidate.attendeeId, credentialId: candidate.credentialId,
    confirmationCode: candidate.confirmationCode, cycle, credentialVersion, active: true, revision,
  };
  const nextCode: CodeReservation = {
    ...scope, confirmationCode: candidate.confirmationCode, credentialId: candidate.credentialId, active: true, revision,
  };

  return {
    operationId, action: action.kind, candidate: { ...candidate }, expectedCommitRevision: basis.commitRevision,
    expectedControlRevision: basis.controlRevision, expectedTicketRevision: ticket?.revision ?? null,
    ticket: nextTicket, credential: nextCredential, code: nextCode, previous,
  };
}

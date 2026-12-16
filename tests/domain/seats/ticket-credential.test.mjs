// 確定席と来場者の組み合わせから作る発券候補の形式と境界を確認する。

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createLayout, createSection, numberInitial } from '../../../src/domain/seats/layout.ts';
import { isTicketConfirmationCode, isTicketCredentialId, prepareTicketCredential } from '../../../src/domain/seats/ticket-credential.ts';
import { planTicketIssue, ticketProtection } from '../../../src/domain/seats/ticket-issue.ts';

/** 画面と同じ座席計算を使って、確定席と割当の入力を作る。 */
function fixture() {
  const scope = { environmentId: randomUUID(), performanceId: randomUUID() };
  const attendee = { ...scope, active: true, attendeeId: randomUUID() };
  const draft = createSection(createLayout(scope), { name: '架空区画', rows: 1, columns: 1, axis: 'horizontal',
    seatOrder: 'forward', lines: [{ name: 'A' }] }).after;
  const { section } = draft.sections[0];
  const { sections } = numberInitial(draft, section.sectionId, { [section.cells[0].cellId]: 'seat' }).after;
  const assignment = { ...scope, attendeeId: attendee.attendeeId, seatId: sections[0].seats[0].seatId, revision: 3, fixed: false };
  const layout = { generation: randomUUID(), layoutRevision: 2, sections };
  return { scope, attendee, assignment, layout };
}

test('DD91-T58 確定席のIDと版を固定し、QR資格と確認コードを承認済みの形式で生成する', () => {
  const { scope, attendee, assignment, layout } = fixture();
  const original = structuredClone({ scope, attendee, assignment, layout });
  const candidate = prepareTicketCredential(scope, attendee, assignment, layout);
  assert.ok(isTicketCredentialId(candidate.credentialId));
  assert.equal(Buffer.from(candidate.credentialId, 'base64url').length, 16);
  assert.ok(isTicketConfirmationCode(candidate.confirmationCode));
  assert.deepEqual({ ...candidate, credentialId: undefined, confirmationCode: undefined }, {
    ...scope, attendeeId: attendee.attendeeId, seatId: assignment.seatId, sectionId: layout.sections[0].section.sectionId,
    generation: layout.generation, layoutRevision: 2, seatAssignmentRevision: 3, credentialId: undefined, confirmationCode: undefined,
  });
  assert.deepEqual({ scope, attendee, assignment, layout }, original);
});

test('DD91-T58 未配置・不参加・未公開・別公演・無関係な席では資格候補を作らない', () => {
  const { scope, attendee, assignment, layout } = fixture();
  assert.throws(() => prepareTicketCredential(scope, attendee, null, layout), /TICKET_SEAT_NOT_ASSIGNED/);
  assert.throws(() => prepareTicketCredential(scope, { ...attendee, active: false }, assignment, layout), /TICKET_ATTENDEE_NOT_ACTIVE/);
  assert.throws(() => prepareTicketCredential(scope, attendee, assignment, null), /TICKET_CONFIRMED_LAYOUT_REQUIRED/);
  assert.throws(() => prepareTicketCredential(scope, attendee, { ...assignment, attendeeId: randomUUID() }, layout), /TICKET_ASSIGNMENT_MISMATCH/);
  assert.throws(() => prepareTicketCredential(scope, attendee, { ...assignment, performanceId: randomUUID() }, layout), /SCOPE_MISMATCH/);
  assert.throws(() => prepareTicketCredential(scope, attendee, { ...assignment, seatId: randomUUID() }, layout), /TICKET_CONFIRMED_SEAT_REQUIRED/);
});

test('DD91-T58 初回の保存案は同じ入力で変わらず、券の発行・送付チェックは未済のまま', () => {
  const { scope, attendee, assignment, layout } = fixture();
  const candidate = prepareTicketCredential(scope, attendee, assignment, layout);
  const basis = { commitRevision: 5, controlRevision: 2, state: 'preparing', ticket: null, credential: null, code: null };
  const id = randomUUID();
  const plan = planTicketIssue(id, candidate, basis, { kind: 'initial' });
  assert.deepEqual(planTicketIssue(id, candidate, basis, { kind: 'initial' }), plan);
  assert.equal(plan.ticket.issued, false);
  assert.equal(plan.ticket.sent, false);
  assert.equal(plan.ticket.cycle, 1);
  assert.equal(plan.ticket.credentialVersion, 1);
  assert.equal(plan.expectedCommitRevision, 5);
  assert.equal(plan.ticket.revision, 6);
  assert.equal(plan.ticket.activeCredentialId, candidate.credentialId);
  assert.equal(plan.code.credentialId, plan.credential.credentialId);
  assert.equal(ticketProtection(plan.ticket).activeCredentialId, candidate.credentialId);
});

test('DD91-T60 再発行で同じcycleの資格版を進め、旧QR・旧確認コードを同じ保存案で失効する', () => {
  const { scope, attendee, assignment, layout } = fixture();
  const baseCandidate = { ...prepareTicketCredential(scope, attendee, assignment, layout),
    credentialId: 'A'.repeat(22), confirmationCode: '23456789' };
  const first = planTicketIssue(randomUUID(), baseCandidate,
    { commitRevision: 5, controlRevision: 2, state: 'preparing', ticket: null, credential: null, code: null }, { kind: 'initial' });
  const secondCandidate = { ...baseCandidate, credentialId: 'B'.repeat(21) + 'Q', confirmationCode: 'ABCDEFGH' };
  const basis = { commitRevision: 6, controlRevision: 3, state: 'stopped',
    ticket: { ...first.ticket, issued: true }, credential: first.credential, code: first.code };
  const action = { kind: 'reissue', reason: '紛失による再発行', stoppedTerminalsConfirmed: true };
  const second = planTicketIssue(randomUUID(), secondCandidate, basis, action);
  assert.equal(second.ticket.cycle, 1);
  assert.equal(second.ticket.credentialVersion, 2);
  assert.equal(second.ticket.issued, true);
  assert.equal(second.previous.credential.active, false);
  assert.equal(second.previous.code.active, false);
  assert.equal(second.previous.reason, action.reason);
  assert.equal(second.previous.stoppedTerminalsConfirmed, true);
  assert.equal(second.credential.active, true);
  assert.throws(() => planTicketIssue(randomUUID(), secondCandidate, { ...basis, state: 'operating' }, action), /TICKET_REISSUE_STOP_REQUIRED/);
  assert.throws(() => planTicketIssue(randomUUID(), secondCandidate, basis, { ...action, stoppedTerminalsConfirmed: false }), /TICKET_REISSUE_STOP_REQUIRED/);
  assert.throws(() => planTicketIssue(randomUUID(), baseCandidate, basis, action), /TICKET_REISSUE_REUSED_CREDENTIAL/);
  assert.throws(() => planTicketIssue(randomUUID(), secondCandidate, basis, { kind: 'initial' }), /TICKET_CREDENTIAL_ALREADY_EXISTS/);
});

test('DD91-T65 終了済みの券から、新しいcycleを発行・送付が未済の状態で始める', () => {
  const { scope, attendee, assignment, layout } = fixture();
  const candidate = prepareTicketCredential(scope, attendee, assignment, layout);
  const ended = { ...scope, attendeeId: attendee.attendeeId, revision: 4, cycle: 3, cycleClosed: true,
    credentialVersion: 2, activeCredentialId: null, confirmationCode: null, issued: false, sent: false,
    hasIssuedHistory: true, hasSentHistory: true };
  const next = planTicketIssue(randomUUID(), candidate,
    { commitRevision: 5, controlRevision: 2, state: 'preparing', ticket: ended, credential: null, code: null }, { kind: 'initial' });
  assert.equal(next.expectedTicketRevision, 4);
  assert.equal(next.ticket.cycle, 4);
  assert.equal(next.ticket.credentialVersion, 1);
  assert.equal(next.ticket.issued, false);
  assert.equal(next.ticket.sent, false);
  assert.equal(next.previous, null);
});

test('DD91-T58 資格の末尾の非正規表現と確認コードに使わない文字を拒否する', () => {
  assert.equal(isTicketCredentialId('A'.repeat(21) + 'B'), false);
  assert.equal(isTicketCredentialId('A'.repeat(22) + '=='), false);
  assert.equal(isTicketConfirmationCode('2345678O'), false);
  assert.equal(isTicketConfirmationCode('23456781'), false);
});

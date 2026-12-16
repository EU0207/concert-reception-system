// 発券対象の確定席を照合し、固定する送信案に使うQR資格と確認コードを作る。

import type { Scope, SeatAssignment, SectionModel } from './types.ts';
import { checkScope, isId, positive, requireValue } from './validation.ts';

const codeAlphabet = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const unbiasedByteLimit = 256 - (256 % codeAlphabet.length);

interface TicketAttendee extends Scope {
  attendeeId: string;
  active: boolean;
}

interface ConfirmedTicketLayout {
  generation: string;
  layoutRevision: number;
  sections: SectionModel[];
}

/** 16バイトの資格を、末尾まで正規のパディングなしBase64urlとして検査する。 */
export function isTicketCredentialId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
}

/** 入力された確認コードが発券時と同じ8文字の形式か検査する。 */
export function isTicketConfirmationCode(value: unknown): value is string {
  return typeof value === 'string' && /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/.test(value);
}

/** 確認コードを資格とは別の乱数で作り、文字ごとの選ばれやすさをそろえる。 */
function createConfirmationCode() {
  let code = '';
  while (code.length < 8) {
    const bytes = crypto.getRandomValues(new Uint8Array(8 - code.length));
    for (const byte of bytes) {
      if (byte < unbiasedByteLimit) code += codeAlphabet.charAt(byte % codeAlphabet.length);
    }
  }
  return code;
}

/** 公演・来場者・現在の席割当を照合し、確定席の版に紐づいた新しい資格候補を作る。 */
export function prepareTicketCredential(
  scope: Scope,
  attendee: TicketAttendee,
  assignment: SeatAssignment | null,
  confirmedLayout: ConfirmedTicketLayout | null,
) {
  checkScope(attendee, scope);
  requireValue(isId(attendee.attendeeId) && attendee.active === true, 'TICKET_ATTENDEE_NOT_ACTIVE');
  requireValue(assignment, 'TICKET_SEAT_NOT_ASSIGNED');
  checkScope(assignment, scope);
  requireValue(assignment.attendeeId === attendee.attendeeId && isId(assignment.seatId) && positive(assignment.revision),
    'TICKET_ASSIGNMENT_MISMATCH');
  requireValue(confirmedLayout && isId(confirmedLayout.generation) && positive(confirmedLayout.layoutRevision),
    'TICKET_CONFIRMED_LAYOUT_REQUIRED');

  const section = confirmedLayout.sections.find(model => model.seats.some(seat => seat.seatId === assignment.seatId));
  const seat = section?.seats.find(item => item.seatId === assignment.seatId);
  requireValue(section && seat?.usable === true && seat.sectionId === section.section.sectionId, 'TICKET_CONFIRMED_SEAT_REQUIRED');
  checkScope(section.section, scope);
  checkScope(seat, scope);

  // 確定前の候補を作るだけなので、再送は呼出元が固定済みの候補を使う。
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

  return {
    ...scope,
    attendeeId: attendee.attendeeId,
    seatId: seat.seatId,
    sectionId: seat.sectionId,
    generation: confirmedLayout.generation,
    layoutRevision: confirmedLayout.layoutRevision,
    seatAssignmentRevision: assignment.revision,
    credentialId,
    confirmationCode: createConfirmationCode(),
  };
}

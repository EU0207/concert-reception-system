// 公演作成後の招待操作を通信なしの架空データで確認する。

import type { StaffInvitationRow } from '../adapters/firebase/staff-invitation-port.ts';
import type { StaffInvitationManagerUiPort } from './staff-invitation-manager-screen.ts';
import { createOwnerDeviceToken } from '../domain/authorization/device-registration.ts';
import { requireValue } from '../domain/seats/validation.ts';

/** 同じ架空公演の画面を開き直しても、発行済みの行を保持する。 */
export function createStaffInvitationPreview(performanceId: string): StaffInvitationManagerUiPort {
  const pending = new Map<string, StaffInvitationRow>();
  const staffDeadline = Date.now() + 7 * 24 * 60 * 60_000;

  return {
    /** 期限内の行を、管理画面が表示できる件数まで返す。 */
    async directory(limit) {
      const serverNow = Date.now();
      const rows = [...pending.values()].filter(row => serverNow < row.expiresAt);
      return { rows: rows.slice(0, limit), hasMore: rows.length > limit, serverNow, staffDeadline, canInviteCandidate: true };
    },

    /** 発行済みの行を一つだけ保持し、再発行では操作対象の行を更新する。 */
    async issue(input, previous) {
      if (previous) requireValue(pending.get(previous.inviteId) === previous, 'INVITATION_NOT_AVAILABLE');

      const email = input.email.trim().toLowerCase();
      const { token } = await createOwnerDeviceToken();
      const now = Date.now();
      requireValue(![...pending.values()].some(row => row.email === email
        && row.inviteId !== previous?.inviteId && now < row.expiresAt), 'STAFF_INVITATION_RECIPIENT_PENDING');
      const inviteId = previous?.inviteId ?? crypto.randomUUID();
      pending.set(inviteId, {
        ...input, email, inviteId, performanceId, revision: (previous?.revision ?? 0) + 1,
        status: 'pending', issuedAt: now, issuedBy: 'preview-manager', changedAt: now, acceptedUid: '',
      });
      return { token };
    },

    /** 取り消した行を見本の一覧から取り除く。 */
    async cancel(row) {
      requireValue(pending.get(row.inviteId) === row, 'INVITATION_NOT_AVAILABLE');
      pending.delete(row.inviteId);
    },

    /** 通信を行わない見本の認可購読を表す。 */
    onInvalidate() {
      /** 見本では外部の購読を作らない。 */
      return function unsubscribe() {};
    },
  };
}

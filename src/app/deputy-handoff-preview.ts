// 代理管理者への変更手順を、同じ公演内の架空アカウントだけで操作する。

import type { RoleGrant } from '../domain/authorization/types.ts';
import type { Scope } from '../domain/seats/types.ts';
import type { DeputyManagerPort, DeputyStaffPort, DeputyChange, DeputyOutcome, DeputyStatus } from './deputy-handoff-types.ts';
import { createStaffRolePreview } from './staff-role-preview.ts';

/** 公演単位の見本データへ、管理者とスタッフの操作を接続する。 */
export function createDeputyHandoffPreview(scope: Scope, initialManagers?: RoleGrant[]) {
  const now = Date.now(), staffDeadline = now + 14 * 86_400_000;
  const targets: RoleGrant[] = initialManagers ?? ['受付 花子', '受付 太郎'].map((displayName, index) => ({
    ...scope, humanUid: `preview-deputy-staff-${index + 1}`, displayName, role: 'receptionist',
    revision: 1, active: true, startsAt: now - 86_400_000, endsAt: staffDeadline, lastOperationId: '',
    ...(index === 0 && { candidateInviteId: '00000000-0000-4000-8000-000000000010' }),
  }));
  const pending = new Map<string, DeputyStatus>();
  const results = new Map<string, { uid: string; outcome: DeputyOutcome }>();
  const listeners = new Map<string, (proposal: DeputyChange | null) => void>();

  /** 同じ本人の有効な変更案だけを、確定または取消しで終了する。 */
  function endAppointment(uid: string, id: string, outcome: DeputyOutcome) {
    pending.delete(uid);
    results.set(id, { uid, outcome });
    listeners.get(uid)?.(null);
  }

  const manager: DeputyManagerPort = {
    activationByStaff: true,
    /** 選ばれたスタッフの見本状態を表示する。 */
    async status(uid) { return pending.get(uid) ?? null; },

    /** 一人分の見本通知を発行する。 */
    async publish(uid, request) {
      const existing = pending.get(uid);
      if (existing && Date.now() < existing.request.endsAt) return existing;
      const status = { request, confirmed: false };
      pending.set(uid, status);
      listeners.get(uid)?.(request);
      return status;
    },

    /** 同じ操作IDの見本結果を返す。 */
    async result(uid, id) {
      const result = results.get(id);
      return result?.uid === uid ? result.outcome : null;
    },

    /** 管理側は送信済みの有効な案を取り消せる。 */
    async finish(uid, id, action) {
      const status = pending.get(uid);
      if (status?.request.operationId !== id || action !== 'cancel') {
        throw new Error('ROLE_REQUEST_MISSING');
      }
      endAppointment(uid, id, 'cancelled');
      return 'cancelled';
    },

    /** 架空データでは認可失効の通知を発行しない。 */
    onInvalidate: () => () => {},
  };

  /** 選ばれた架空スタッフ本人の参照と確認だけを扱う。 */
  function staffPort(target: RoleGrant): DeputyStaffPort {
    const uid = target.humanUid;
    return {
      /** このスタッフの見本通知だけを受け取る。 */
      watch(receive) {
        listeners.set(uid, receive);
        const status = pending.get(uid);
        receive(status && Date.now() < status.request.endsAt ? status.request : null);

        /** 役割切替後に以前のスタッフの案が表示されないようにする。 */
        return () => { listeners.delete(uid); };
      },

      /** 見本の本人確認結果だけを反映する。 */
      async confirmPassword(proposal, password) {
        const current = pending.get(uid);
        if (!password || current?.request.operationId !== proposal.operationId
          || target.revision !== proposal.expectedRevision || Date.now() >= current.request.endsAt) {
          throw new Error('ROLE_REQUEST_MISSING');
        }
        current.confirmed = true;
      },

      preparation: {
        /** 公演内で見本の利用者切替をしても、受理済みの案へ戻れるようにする。 */
        accepted(id) {
          const status = pending.get(uid);
          return status?.request.operationId === id && status.confirmed;
        },

        /** 対象本人の見本の準備完了を、同じ操作IDの任命に反映する。 */
        async complete(proposal) {
          const status = pending.get(uid), current = Date.now();
          if (!status?.confirmed || status.request.operationId !== proposal.operationId
            || target.revision !== status.request.expectedRevision
            || current < status.request.startsAt || current >= status.request.endsAt) {
            throw new Error('ROLE_REQUEST_MISSING');
          }
          target.role = 'deputy';
          target.revision++;
          target.startsAt = status.request.startsAt;
          target.endsAt = status.request.endsAt;
          delete target.candidateInviteId;
          endAppointment(uid, proposal.operationId, 'committed');
        },
      },
    };
  }

  return {
    manager,
    staffRoles: createStaffRolePreview(scope, targets, !initialManagers),
    staff: targets.filter(target => target.role !== 'owner')
      .map(target => ({ label: target.displayName ?? '', target, port: staffPort(target) })),
  };
}

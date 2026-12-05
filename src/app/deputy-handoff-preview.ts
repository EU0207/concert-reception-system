// 代理管理者への変更手順を、同じ公演内の架空アカウントだけで操作する。

import type { RoleGrant, TemporaryProfile } from '../domain/authorization/types.ts';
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
  const profiles = new Map<string, TemporaryProfile | null>();
  const rolePreview = createStaffRolePreview(scope, targets, !initialManagers, profiles);

  /** 現在役割と版が一致する未確定の任命だけを返す。 */
  function activeAppointment(uid: string) {
    const status = pending.get(uid);
    const target = targets.find(role => role.humanUid === uid);
    return target?.active && status && target.revision === status.request.expectedRevision
      && Date.now() < status.request.endsAt ? status : null;
  }

  /** 同じ本人の有効な変更案だけを、確定または取消しで終了する。 */
  function endAppointment(uid: string, id: string, outcome: DeputyOutcome) {
    pending.delete(uid);
    results.set(id, { uid, outcome });
    listeners.get(uid)?.(null);
  }

  const manager: DeputyManagerPort = {
    activationByStaff: true,
    /** 選ばれたスタッフの見本状態を表示する。 */
    async status(uid) { return activeAppointment(uid); },

    /** 一人分の見本通知を発行する。 */
    async publish(uid, request) {
      const existing = activeAppointment(uid);
      if (existing?.request.operationId === request.operationId) return existing;
      const target = targets.find(role => role.humanUid === uid);
      if (existing || !target?.active || target.revision !== request.expectedRevision) {
        throw new Error('ROLE_APPOINTMENT_ALREADY_PENDING');
      }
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
        receive(activeAppointment(uid)?.request ?? null);

        /** 役割切替後に以前のスタッフの案が表示されないようにする。 */
        return () => { listeners.delete(uid); };
      },

      /** 見本の本人確認結果だけを反映する。 */
      async confirmPassword(proposal, password) {
        const current = activeAppointment(uid);
        if (current?.request.operationId !== proposal.operationId || current.request.temporaryPermissions || !password) {
          throw new Error('ROLE_REQUEST_MISSING');
        }
        current.confirmed = true;
      },

      preparation: {
        /** 臨時運営担当者の案は、本人が選択したときだけ受理する。 */
        async acceptTemporary(proposal) {
          const current = activeAppointment(uid);
          if (current?.request.operationId !== proposal.operationId || !current.request.temporaryPermissions) {
            throw new Error('ROLE_REQUEST_MISSING');
          }
          current.confirmed = true;
        },

        /** 公演内で見本の利用者切替をしても、受理済みの案へ戻れるようにする。 */
        accepted(id) {
          const status = activeAppointment(uid);
          return status?.request.operationId === id && status.confirmed;
        },

        /** 対象本人の見本の準備完了を、同じ操作IDの任命に反映する。 */
        async complete(proposal) {
          const status = activeAppointment(uid), current = Date.now();
          if (!status?.confirmed || status.request.operationId !== proposal.operationId
            || target.revision !== status.request.expectedRevision
            || current < status.request.startsAt || current >= status.request.endsAt) {
            throw new Error('ROLE_REQUEST_MISSING');
          }
          const temporaryPermissions = status.request.temporaryPermissions;
          target.role = temporaryPermissions ? 'temporary' : 'deputy';
          target.revision++;
          target.startsAt = status.request.startsAt;
          target.endsAt = status.request.endsAt;
          delete target.candidateInviteId;
          profiles.set(uid, temporaryPermissions ? {
            schemaVersion: 1, humanUid: uid, roleVersion: target.revision, status: 'active',
            validFrom: target.startsAt, validUntil: target.endsAt, permissions: temporaryPermissions,
          } : null);
          endAppointment(uid, proposal.operationId, 'committed');
        },
      },
    };
  }

  return {
    manager,
    staffRoles: {
      ...rolePreview,
      /** 一覧に現在有効な任命を含め、行ごとの照会を避ける。 */
      async load() {
        const view = await rolePreview.load();
        const appointments: Record<string, DeputyStatus> = {};
        for (const uid of pending.keys()) {
          const status = activeAppointment(uid);
          if (status) appointments[uid] = structuredClone(status);
        }
        return { ...view, appointments };
      },
    },
    staff: targets.filter(target => target.role !== 'owner')
      .map(target => ({ label: target.displayName ?? '', target, port: staffPort(target) })),
  };
}

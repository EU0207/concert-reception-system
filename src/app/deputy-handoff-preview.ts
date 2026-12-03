// 代理管理者への変更手順を、同じ公演内の架空アカウントだけで操作する。

import type { RoleGrant } from '../domain/authorization/types.ts';
import type { Scope } from '../domain/seats/types.ts';
import type { DeputyManagerPort, DeputyStaffPort, DeputyChange, DeputyOutcome, DeputyStatus } from './deputy-handoff-types.ts';

/** 公演単位の見本データへ、管理者とスタッフの操作を接続する。 */
export function createDeputyHandoffPreview(scope: Scope) {
  const now = Date.now(), staffDeadline = now + 14 * 86_400_000;
  const targets: RoleGrant[] = ['受付 花子', '受付 太郎'].map((displayName, index) => ({
    ...scope, humanUid: `preview-deputy-staff-${index + 1}`, displayName, role: 'receptionist',
    revision: 1, active: true, startsAt: now - 86_400_000, endsAt: staffDeadline, lastOperationId: '',
  }));
  const pending = new Map<string, DeputyStatus>();
  const results = new Map<string, { uid: string; outcome: DeputyOutcome }>();
  const linked = new Set<string>();
  const listeners = new Map<string, (proposal: DeputyChange | null) => void>();

  const manager: DeputyManagerPort = {
    /** 未任命の架空スタッフを一覧にする。 */
    async load() { return { targets: targets.filter(target => target.role !== 'deputy'), now: Date.now(), staffDeadline }; },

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

    /** 確認済みの変更案だけを任命し、終端結果と同時に見本通知を消す。 */
    async finish(uid, id, action) {
      const status = pending.get(uid), target = targets.find(role => role.humanUid === uid);
      if (!target || status?.request.operationId !== id || (action === 'commit' && !status.confirmed)) {
        throw new Error('ROLE_REQUEST_MISSING');
      }
      if (action === 'commit') {
        target.role = 'deputy';
        target.revision++;
      }
      const outcome = action === 'commit' ? 'committed' : 'cancelled';
      pending.delete(uid);
      results.set(id, { uid, outcome });
      listeners.get(uid)?.(null);
      return outcome;
    },

    /** 架空データでは認可失効の通知を発行しない。 */
    onInvalidate: () => () => {},
  };

  /** 選ばれた架空スタッフ本人の参照と確認だけを扱う。 */
  function staffPort(uid: string): DeputyStaffPort {
    return {
      /** このスタッフの見本通知だけを受け取る。 */
      watch(receive) {
        listeners.set(uid, receive);
        const status = pending.get(uid);
        receive(status && Date.now() < status.request.endsAt ? status.request : null);

        /** 役割切替後に以前のスタッフの案が表示されないようにする。 */
        return () => { listeners.delete(uid); };
      },

      /** 見本でGoogle連携を選択済みか答える。 */
      hasGoogle: () => linked.has(uid),

      /** 架空アカウントで連携した状態を再現する。 */
      async linkGoogle() { linked.add(uid); },

      /** 見本の本人確認結果だけを反映する。 */
      async confirmGoogle(proposal) {
        const current = pending.get(uid);
        if (!linked.has(uid) || current?.request.operationId !== proposal.operationId) throw new Error('ROLE_REQUEST_MISSING');
        current.confirmed = true;
      },
    };
  }

  return { manager, staff: targets.map(target => ({ label: target.displayName ?? '', port: staffPort(target.humanUid) })) };
}

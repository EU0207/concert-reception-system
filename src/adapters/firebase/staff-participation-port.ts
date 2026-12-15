// 公演内の一時停止・解除・除外を、参加台帳と操作履歴にまとめて保存する。

import { get, ref, serverTimestamp, set, update } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { AuthorizationSnapshot, RoleGrant, StaffParticipationAction } from '../../domain/authorization/types.ts';
import { requireValue } from '../../domain/seats/validation.ts';

interface Context {
  database: Database;
  root: string;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot }>;
}

export interface ParticipationChange {
  operationId: string;
  action: StaffParticipationAction;
  target: RoleGrant;
}

/** 対象者と一覧で取得した版を、管理端末の現在認可に結ぶ。 */
export function createStaffParticipationPort(context: Context) {
  /** 対象の版と操作を固定した、比較可能な保存情報を作る。 */
  async function input(change: ParticipationChange) {
    const { snapshot } = await context.fetchCurrent();
    const { target, action } = change;
    requireValue(target.environmentId === snapshot.environmentId && target.performanceId === snapshot.performanceId,
      'STAFF_PARTICIPATION_SCOPE_MISMATCH');

    return {
      snapshot,
      receipt: { action, actorUid: snapshot.role.humanUid, actorDeviceUid: snapshot.deviceAuthUid,
        targetUid: target.humanUid, expectedRevision: target.participationRevision ?? 0,
        expectedRoleRevision: target.revision },
    };
  }

  /** 除外操作を、これから行う本人確認に紐付ける。 */
  async function beginRemoval(change: ParticipationChange) {
    const { snapshot, receipt } = await input(change);
    const { action, targetUid, ...verification } = receipt;
    requireValue(action === 'remove', 'STAFF_REMOVAL_REQUIRED');

    await set(ref(context.database, `${context.root}/staffRemovalIntents/${targetUid}`), {
      ...verification,
      operationId: change.operationId,
      sessionRevision: snapshot.session.revision,
      previousAuthTime: snapshot.session.humanAuthTime,
      startedAt: serverTimestamp(),
    });
  }

  /** 端末情報を書き換えずに確定し、応答が失われた場合は同じ操作の結果を回収する。 */
  async function commit(change: ParticipationChange) {
    const { receipt } = await input(change);
    const { target, action, operationId } = change;
    const participationState = action === 'suspend' ? 'suspended' : action === 'resume' ? 'active' : 'removed';
    const resultPath = `staffParticipationOperations/${operationId}`;

    try {
      await update(ref(context.database, context.root), {
        [`roles/${target.humanUid}`]: {
          ...target,
          active: participationState === 'active',
          revision: target.revision + (action === 'remove' ? 1 : 0),
          participationState,
          participationRevision: receipt.expectedRevision + 1,
          participationOperationId: operationId,
        },
        [resultPath]: { ...receipt, committedAt: serverTimestamp() },
      });
    } catch (error) {
      const stored = (await get(ref(context.database, `${context.root}/${resultPath}`)).catch(() => { throw error; })).val();
      if (!stored || !Object.entries(receipt).every(([key, value]) => stored[key] === value)) throw error;
    }
  }

  return { beginRemoval, commit };
}

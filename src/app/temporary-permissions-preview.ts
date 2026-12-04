// 臨時運営担当者の設定を架空データで確認する。通信・実登録や業務権限の変更は行わない。

import { createDeviceManagementPreview } from './device-management-preview.ts';
import type { Scope } from '../domain/seats/types.ts';
import type { RoleGrant, TemporaryProfile } from '../domain/authorization/types.ts';
import { TEMPORARY_PERMISSIONS } from '../domain/authorization/types.ts';
import { changeTemporaryPermissions } from '../domain/authorization/role-management.ts';
import { createAuthorizationAudit, cancelAuthorizationChange } from '../domain/authorization/role-management.ts';
import type { TemporaryPermissionsUiPort, PendingPermission, PermissionOutcome } from './temporary-permissions-types.ts';

interface PreviewPermissions {
  role: RoleGrant;
  profile: TemporaryProfile;
  saved: Map<string, PendingPermission>;
  results: Map<string, PermissionOutcome>;
}

const previews = new Map<string, PreviewPermissions>();

/** 架空公演の状態を作り、同じ画面へ戻った場合は見本の変更を再利用する。 */
function previewPermissions(scope: Scope): PreviewPermissions {
  const key = `${scope.environmentId}/${scope.performanceId}`;
  const existing = previews.get(key);
  if (existing) return existing;

  const now = Date.now(), endsAt = now + 3 * 3600_000;
  const role: RoleGrant = { ...scope, humanUid: 'preview-temporary-staff', role: 'temporary', active: true, revision: 1, startsAt: now - 1000, endsAt };
  const profile: TemporaryProfile = { schemaVersion: 1, humanUid: role.humanUid, roleVersion: 1, status: 'active',
    validFrom: now - 1000, validUntil: now + 2 * 3600_000, permissions: Object.fromEntries(TEMPORARY_PERMISSIONS.map(key => [key, true])) as TemporaryProfile['permissions'] };
  const result = { role, profile, saved: new Map(), results: new Map() };
  previews.set(key, result);
  return result;
}

/** 検証用の管理者と臨時運営担当者を用意し、共通の業務計算で見本だけを変更する。 */
export function createTemporaryPermissionsPreview(scope: Scope): TemporaryPermissionsUiPort {
  const source = createDeviceManagementPreview(scope);
  const state = previewPermissions(scope), { saved, results } = state;

  return {
    /** 見本の役割一覧と未確定の固定入力を返す。 */
    async load() {
      const current = await source.load();
      const { role } = state;
      const pending = [...saved.values()].filter(item => !results.has(item.input.operationId));
      return structuredClone({ snapshot: current.snapshot, serverNow: Date.now(), targets: [{ role }],
        pending: pending.filter(item => item.input.expectedRevision === role.revision),
        obsolete: pending.filter(item => item.input.expectedRevision !== role.revision) });
    },

    /** 選んだ人の見本の設定だけを返す。 */
    async readProfile(uid) {
      if (uid !== state.role.humanUid) throw Error('TARGET_ROLE_MISSING');
      return structuredClone({ profile: state.profile, serverNow: Date.now() });
    },

    /** 見本の詳細には通信や期限監視の終了処理がない。 */
    closeProfile() {},

    /** 見本の固定入力を、現在の役割条件で検査して保持する。 */
    async prepare(change) {
      const current = await source.load();
      const { role } = state;
      if (change.targetUid !== role.humanUid) throw Error('TARGET_ROLE_MISSING');
      changeTemporaryPermissions(current.snapshot, role, change.input, Date.now());
      saved.set(change.input.operationId, structuredClone(change));
    },

    /** 共通計算と監査形式を使い、見本の役割版・設定を一度だけ更新する。 */
    async commit(id) {
      const prior = results.get(id); if (prior) return prior;
      const change = saved.get(id); if (!change) throw Error('FIXED_OPERATION_REQUIRED');
      const current = await source.load();
      const { role, profile } = state;
      const plan = changeTemporaryPermissions(current.snapshot, role, change.input, Date.now());
      createAuthorizationAudit(plan, role, profile);
      state.role = plan.role; state.profile = plan.profile!; results.set(id, 'committed');
      return 'committed';
    },

    /** 未確定の見本入力だけを取り消し、現在設定を変更しない。 */
    async cancel(id) {
      const prior = results.get(id); if (prior) return prior;
      const change = saved.get(id); if (!change) throw Error('FIXED_OPERATION_REQUIRED');
      const current = await source.load();
      const { role, profile } = state;
      cancelAuthorizationChange(current.snapshot, role, id, change.input.expectedRevision, 'permissionChange', profile, Date.now());
      results.set(id, 'cancelled'); return 'cancelled';
    },

    /** 見本の既知結果だけを返し、照会では送信しない。 */
    receipt: async id => results.get(id) ?? null,

    /** 見本の認可が失効した通知を画面へ渡す。 */
    onInvalidate: listener => source.onInvalidate(listener),

    /** 画面の監視を終了し、架空公演の状態は再表示に使う。 */
    dispose: () => { source.dispose(); },
  };
}

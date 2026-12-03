// 役割変更と臨時権限を扱う。固定入力の暗号化保全、結果照会と一体保存をまとめる。

import { get, onValue, ref, set, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import {
  createRoleChangeRequest,
  createGoogleAcceptance,
  commitRoleChange,
  changeTemporaryPermissions,
  createAuthorizationAudit,
  cancelAuthorizationChange,
  validateTemporaryPermissions,
} from '../../domain/authorization/role-management.ts';
import type {
  RoleChangeRequest,
  GoogleAcceptance,
  RoleManagementPlan,
} from '../../domain/authorization/role-management.ts';
import type {
  AuthorizationSnapshot,
  HumanIdentity,
  RoleGrant,
  TemporaryProfile,
  TemporaryPermission,
} from '../../domain/authorization/types.ts';
import { TEMPORARY_PERMISSIONS } from '../../domain/authorization/types.ts';
import type { AuthorizationOperationJournal } from '../../storage/authorization-operations.ts';
import { isId, requireValue } from '../../domain/seats/validation.ts';
import { authorizeOnline, RECENT_AUTH_WINDOW, validUid } from '../../domain/authorization/policy.ts';
import type { DeputyChange } from '../../app/deputy-handoff-types.ts';

/** 公演内の本人向け案に必要な項目だけを取り出す。 */
function deputyChange(request: RoleChangeRequest): DeputyChange {
  const { operationId, expectedRevision, startsAt, endsAt } = request;
  return { operationId, expectedRevision, startsAt, endsAt };
}

interface Context {
  humanDatabase: Database;
  deviceDatabase: Database;
  root: string;
  verify(): Promise<HumanIdentity>;
  serverNow(): Promise<number>;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
}

type PermissionInput = Parameters<typeof changeTemporaryPermissions>[2];
type RoleInput = Parameters<typeof createRoleChangeRequest>[2] & { initialPermissions?: Record<TemporaryPermission, boolean> | undefined };
type SavedOperation =
  | { kind: 'roleChange'; request: RoleChangeRequest; initialPermissions?: Record<TemporaryPermission, boolean> | undefined }
  | { kind: 'permissionChange'; targetUid: string; input: PermissionInput; requestedAt: number };

/** 役割変更と臨時権限の固定入力・確定・取消しを扱う窓口を作る。 */
export function createRoleManagementPort(context: Context) {
  // 通信中の失効や保存失敗を通過させないため、認可の再検査と暗号化保全を必須にする。

  /** 指定したDBの公演内パスから、現在値を取得する。 */
  const read = async (database: Database, path: string) =>
    (await get(ref(database, `${context.root}/${path}`))).val();

  /** 操作IDが対応するUUID形式か検証する。 */
  const operationId = (id: string) => requireValue(isId(id), 'INVALID_OPERATION_ID');

  /** 対象本人の現在役割を取得し、本人UIDとの一致を確認する。 */
  async function target(uid: string): Promise<RoleGrant> {
    requireValue(validUid(uid), 'INVALID_TARGET_UID');

    const role = (await read(context.deviceDatabase, `roles/${uid}`)) as RoleGrant | null;

    requireValue(role && role.humanUid === uid, 'TARGET_ROLE_MISSING');

    return role;
  }

  /** 臨時管理者の現在版の権限設定を取得する。 */
  async function previousProfile(role: RoleGrant): Promise<TemporaryProfile | null> {
    if (role.role !== 'temporary') return null;

    return await read(
      context.deviceDatabase,
      `temporaryPermissionProfiles/${role.humanUid}/${role.revision}`,
    );
  }

  /** 操作種別とIDに対応する、確定・取消しの結果を照会する。 */
  async function receipt(
    kind: SavedOperation['kind'],
    id: string,
  ): Promise<RoleManagementPlan['result'] | null> {
    operationId(id);
    await context.verify();

    const stored = await read(
      context.deviceDatabase,
      `${kind === 'roleChange' ? 'roleChangeResults' : 'temporaryPermissionOperations'}/${id}`,
    );

    return kind === 'roleChange' ? stored : (stored?.result ?? null);
  }

  /** 現在値で検査した役割変更案を暗号化保全し、通信前に固定する。 */
  async function saveRoleInput(uid: string, input: RoleInput, journal: AuthorizationOperationJournal, assertAuthorized: () => void) {
    const { snapshot, serverNow } = await context.fetchCurrent();
    const request = createRoleChangeRequest(snapshot, await target(uid), input, serverNow);
    const initial = request.nextRole === 'temporary' ? { initialPermissions: validateTemporaryPermissions(input.initialPermissions ??
      Object.fromEntries(TEMPORARY_PERMISSIONS.map(key => [key, true])) as Record<TemporaryPermission, boolean>) } : {};
    await journal.save(request.operationId, { kind: 'roleChange', request, ...initial }, assertAuthorized);
    assertAuthorized();
    return request;
  }

  /** DBの案と固定入力を照合する。発行時刻だけはサーバーの値を採用する。 */
  function matchingRequest(request: RoleChangeRequest, stored: RoleChangeRequest | null) {
    requireValue(stored && Object.entries(request).every(([key, value]) =>
      key === 'requestedAt' || stored[key as keyof RoleChangeRequest] === value), 'ROLE_REQUEST_MISMATCH');
    return stored;
  }

  /** 保全済みの同じ案だけを登録する。保存直後の案はRulesで現在版を再検査する。 */
  async function publishRoleRequest(request: RoleChangeRequest, assertAuthorized: () => void, justSaved = false) {
    if (!justSaved) {
      const { snapshot, serverNow } = await context.fetchCurrent();
      createRoleChangeRequest(snapshot, await target(request.targetUid), request, serverNow);
    }
    assertAuthorized();
    const path = 'roleChangeRequests/' + request.operationId;
    let stored = justSaved ? null : await read(context.deviceDatabase, path) as RoleChangeRequest | null;
    if (!stored) {
      const updates: Record<string, unknown> = { [path]: { ...request, requestedAt: serverTimestamp() } };
      if (request.nextRole === 'deputy') updates[`deputyChangeByTarget/${request.targetUid}`] = deputyChange(request);
      try {
        await update(ref(context.deviceDatabase, context.root), updates);
      } catch (cause) {
        // 同じ操作IDで先に保存された場合だけ、応答を回復する。
        stored = await read(context.deviceDatabase, path) as RoleChangeRequest | null;
        if (!stored) throw cause;
      }
      stored ??= await read(context.deviceDatabase, path) as RoleChangeRequest | null;
    }
    assertAuthorized();
    return matchingRequest(request, stored);
  }

  /** 代理への案は既に発行済みの正本だけを使用し、確定操作から自動で発行しない。 */
  async function requestForResolution(request: RoleChangeRequest, assertAuthorized: () => void) {
    if (request.nextRole !== 'deputy') return publishRoleRequest(request, assertAuthorized);
    const stored = await read(context.deviceDatabase, `roleChangeRequests/${request.operationId}`) as RoleChangeRequest | null;
    assertAuthorized();
    return matchingRequest(request, stored);
  }

  /** 既存利用者向けに、案の保全とサーバー登録を順に行う。 */
  async function saveRoleRequest(uid: string, input: RoleInput, journal: AuthorizationOperationJournal, assertAuthorized: () => void): Promise<RoleChangeRequest> {
    if (input.nextRole === 'deputy') {
      const saved = await journal.read(input.operationId, assertAuthorized) as SavedOperation | null;
      if (saved) {
        requireValue(saved.kind === 'roleChange' && saved.request.targetUid === uid && saved.request.nextRole === 'deputy'
          && saved.request.expectedRevision === input.expectedRevision && saved.request.startsAt === input.startsAt
          && saved.request.endsAt === input.endsAt, 'OPERATION_ID_REUSED');
        return publishRoleRequest(saved.request, assertAuthorized);
      }
    }
    const request = await saveRoleInput(uid, input, journal, assertAuthorized);
    return publishRoleRequest(request, assertAuthorized, request.nextRole === 'deputy');
  }

  /** 対象本人のGoogle認証で、役割変更の本人確認証跡を保存する。 */
  async function acceptGoogle(id: string, expected?: DeputyChange): Promise<GoogleAcceptance> {
    operationId(id);

    const human = await context.verify();
    const request = (await read(
      context.humanDatabase,
      `roleChangeRequests/${id}`,
    )) as RoleChangeRequest;

    requireValue(request && (!expected || Object.entries(deputyChange(request)).every(
      ([key, value]) => expected[key as keyof DeputyChange] === value,
    )), 'ROLE_REQUEST_MISSING');

    const now = await context.serverNow();
    requireValue(now < request.endsAt, 'ROLE_REQUEST_EXPIRED');
    const acceptance = createGoogleAcceptance(request, human, now);
    const path = `roleChangeAcceptances/${id}`;
    try {
      await set(ref(context.humanDatabase, `${context.root}/${path}`), acceptance);
    } catch (cause) {
      // 同じ本人確認が既に保存済みなら、重複して記録せずに結果を返す。
      const stored = await read(context.humanDatabase, path) as GoogleAcceptance | null;
      if (stored?.targetUid !== human.uid || stored.authenticatedAt !== acceptance.authenticatedAt) throw cause;
    }

    return acceptance;
  }

  /** 現在の公演・本人の参照だけを購読し、発行者や監査の情報は取得しない。 */
  function watchDeputyChange(uid: string, receive: (value: DeputyChange | null) => void, fail: () => void) {
    requireValue(validUid(uid), 'INVALID_TARGET_UID');
    return onValue(ref(context.deviceDatabase, `${context.root}/deputyChangeByTarget/${uid}`),
      value => receive(value.val() as DeputyChange | null), fail);
  }

  /** 選択したスタッフの有効な案と、現在使える本人確認だけを照会する。 */
  async function deputyStatus(uid: string) {
    requireValue(validUid(uid), 'INVALID_TARGET_UID');
    const before = await context.serverNow();
    const pending = await read(context.deviceDatabase, `deputyChangeByTarget/${uid}`) as DeputyChange | null;
    if (!pending || pending.endsAt <= before) return null;
    const [role, request, acceptance] = await Promise.all([
      target(uid),
      read(context.deviceDatabase, `roleChangeRequests/${pending.operationId}`) as Promise<RoleChangeRequest | null>,
      read(context.deviceDatabase, `roleChangeAcceptances/${pending.operationId}`) as Promise<GoogleAcceptance | null>,
    ]);
    const now = await context.serverNow();
    if (!request || !role.active || role.startsAt > now || role.endsAt <= now
      || role.revision !== pending.expectedRevision || pending.endsAt <= now) return null;
    return {
      request,
      confirmed: !!acceptance && acceptance.authenticatedAt <= now && now - acceptance.authenticatedAt <= RECENT_AUTH_WINDOW,
    };
  }

  /** 臨時権限の変更入力を、操作IDへ結んで暗号化保存する。 */
  async function savePermissionInput(
    uid: string,
    input: PermissionInput,
    journal: AuthorizationOperationJournal,
    assertAuthorized: () => void,
  ): Promise<void> {
    const { snapshot, serverNow } = await context.fetchCurrent();

    changeTemporaryPermissions(snapshot, await target(uid), input, serverNow);
    await journal.save(
      input.operationId,
      { kind: 'permissionChange', targetUid: uid, input, requestedAt: serverNow },
      assertAuthorized,
    );
  }

  /** 現在の役割と固定入力を照合し、役割・設定と結果・監査を一体保存する。 */
  async function commit(
    id: string,
    journal: AuthorizationOperationJournal,
    assertAuthorized: () => void,
  ): Promise<RoleManagementPlan['result']> {
    operationId(id);

    const saved = (await journal.read(id, assertAuthorized)) as SavedOperation | null;

    requireValue(
      saved && ['roleChange', 'permissionChange'].includes(saved.kind),
      'FIXED_OPERATION_REQUIRED',
    );

    const current = await receipt(saved.kind, id);

    if (current) {
      requireValue(
        current.operationId === id &&
          current.status === 'committed' &&
          current.targetUid ===
            (saved.kind === 'roleChange' ? saved.request.targetUid : saved.targetUid),
        'OPERATION_RESULT_MISMATCH',
      );
      assertAuthorized();

      return current;
    }

    if (saved.kind === 'roleChange' && saved.request.nextRole === 'temporary') {
      requireValue(saved.initialPermissions, 'INITIAL_PERMISSIONS_REQUIRED');
      validateTemporaryPermissions(saved.initialPermissions);
    }
    // 初回送信では案のサーバー時刻が新しくなるため、確定判定の現在時刻は登録後に取得する。
    const published = saved.kind === 'roleChange' ? await requestForResolution(saved.request, assertAuthorized) : null;
    const { snapshot, serverNow } = await context.fetchCurrent();
    const uid = saved.kind === 'roleChange' ? saved.request.targetUid : saved.targetUid;
    const before = await target(uid),
      oldProfile = await previousProfile(before);
    let plan: RoleManagementPlan;
    if (saved.kind === 'roleChange') {
      const request = published!;

      const acceptance =
        request.nextRole === 'deputy'
          ? ((await read(
              context.deviceDatabase,
              `roleChangeAcceptances/${id}`,
            )) as GoogleAcceptance | null)
          : null;

      // 新しい初期設定は保全済み入力だけを使用し、欠損を全ONへ補わない。
      if (request.nextRole === 'temporary') requireValue(saved.initialPermissions, 'INITIAL_PERMISSIONS_REQUIRED');
      plan = commitRoleChange(snapshot, before, request, acceptance, serverNow,
        request.nextRole === 'temporary' ? validateTemporaryPermissions(saved.initialPermissions!) : undefined);
    } else plan = changeTemporaryPermissions(snapshot, before, saved.input, serverNow);

    const audit = createAuthorizationAudit(plan, before, oldProfile);
    const result = { ...plan.result, committedAt: serverTimestamp() };
    const updates: Record<string, unknown> = {
      [`roles/${uid}`]: plan.role,
      [`authorizationAudit/${id}`]: { ...audit, committedAt: serverTimestamp() },
    };

    if (plan.profile)
      updates[`temporaryPermissionProfiles/${uid}/${plan.role.revision}`] = plan.profile;
    if (saved.kind === 'roleChange') {
      updates[`roleChangeResults/${id}`] = result;
      if (saved.request.nextRole === 'deputy') updates[`deputyChangeByTarget/${uid}`] = null;
    }
    else
      updates[`temporaryPermissionOperations/${id}`] = {
        request: {
          ...snapshotScope(snapshot),
          schemaVersion: 1,
          operationId: id,
          actorUid: snapshot.role.humanUid,
          actorDeviceUid: snapshot.deviceAuthUid,
          targetUid: uid,
          expectedRevision: saved.input.expectedRevision,
          validFrom: saved.input.validFrom,
          validUntil: saved.input.validUntil,
          revoke: saved.input.revoke,
          permissions: saved.input.permissions,
          requestedAt: saved.requestedAt,
        },
        result,
      };

    assertAuthorized();
    await update(ref(context.deviceDatabase, context.root), updates);

    const stored = await receipt(saved.kind, id);

    requireValue(
      stored &&
        stored.status === 'committed' &&
        stored.operationId === id &&
        stored.targetUid === uid &&
        stored.resultingRevision === plan.role.revision,
      'OPERATION_RESULT_MISMATCH',
    );
    assertAuthorized();

    return stored;
  }

  /** 未確定の変更案を取り消し、結果と監査を一体保存する。 */
  async function cancel(
    id: string,
    journal: AuthorizationOperationJournal,
    assertAuthorized: () => void,
  ): Promise<RoleManagementPlan['result']> {
    operationId(id);

    const saved = (await journal.read(id, assertAuthorized)) as SavedOperation | null;

    requireValue(
      saved && ['roleChange', 'permissionChange'].includes(saved.kind),
      'FIXED_OPERATION_REQUIRED',
    );

    const prior = await receipt(saved.kind, id);

    if (prior) return prior;

    const { snapshot, serverNow } = await context.fetchCurrent();
    const uid = saved.kind === 'roleChange' ? saved.request.targetUid : saved.targetUid;
    const before = await target(uid),
      oldProfile = await previousProfile(before);
    const expectedRevision =
      saved.kind === 'roleChange' ? saved.request.expectedRevision : saved.input.expectedRevision;
    if (saved.kind === 'roleChange') await requestForResolution(saved.request, assertAuthorized);

    const plan = cancelAuthorizationChange(
      snapshot,
      before,
      id,
      expectedRevision,
      saved.kind,
      oldProfile,
      serverNow,
    );
    const audit = createAuthorizationAudit(plan, before, oldProfile);
    const result = { ...plan.result, committedAt: serverTimestamp() };
    const updates: Record<string, unknown> = {
      [`authorizationAudit/${id}`]: { ...audit, committedAt: serverTimestamp() },
    };

    if (saved.kind === 'roleChange') {
      updates[`roleChangeResults/${id}`] = result;
      if (saved.request.nextRole === 'deputy') updates[`deputyChangeByTarget/${uid}`] = null;
    }
    else
      updates[`temporaryPermissionOperations/${id}`] = {
        request: {
          ...snapshotScope(snapshot),
          schemaVersion: 1,
          operationId: id,
          actorUid: snapshot.role.humanUid,
          actorDeviceUid: snapshot.deviceAuthUid,
          targetUid: uid,
          expectedRevision,
          validFrom: saved.input.validFrom,
          validUntil: saved.input.validUntil,
          revoke: saved.input.revoke,
          permissions: saved.input.permissions,
          requestedAt: saved.requestedAt,
        },
        result,
      };

    assertAuthorized();
    await update(ref(context.deviceDatabase, context.root), updates);

    const stored = await receipt(saved.kind, id);

    requireValue(
      stored && stored.status === 'cancelled' && stored.operationId === id,
      'OPERATION_RESULT_MISMATCH',
    );
    assertAuthorized();

    return stored;
  }

  /** 現在認可を確認し、臨時管理者を役割台帳から一覧取得する。 */
  async function listTemporaryPermissions() {
    const current = await context.fetchCurrent();
    authorizeOnline(current.snapshot, 'manageTemporaryPermissions', current.serverNow);
    const roles = await read(context.deviceDatabase, 'roles') as Record<string, RoleGrant> | null;
    requireValue(roles, 'ROLE_INVENTORY_REQUIRED');
    const targets = Object.values(roles).filter(role => role.role === 'temporary').map(role => ({ role }));
    return { ...current, targets };
  }

  /** 選んだ人の設定を1件取得し、その版が取得後も現在の役割版と一致することを確認する。 */
  async function readTemporaryPermissionProfile(role: RoleGrant) {
    requireValue(role.role === 'temporary' && validUid(role.humanUid), 'STALE_OR_INACTIVE_TARGET');
    const profile = await previousProfile(role);
    const latest = await target(role.humanUid);
    requireValue(latest.role === 'temporary' && latest.revision === role.revision, 'STALE_OR_INACTIVE_TARGET');
    return profile;
  }

  /** 管理者の現在認可で、任命・解除の対象となる公演限定スタッフだけを取得する。 */
  async function listStaffRoles() {
    const current = await context.fetchCurrent();
    authorizeOnline(current.snapshot, 'manageRoles', current.serverNow);
    const roles = await read(context.deviceDatabase, 'roles') as Record<string, RoleGrant> | null;
    requireValue(roles, 'ROLE_INVENTORY_REQUIRED');
    const targets = Object.values(roles).filter(role => role.role === 'temporary' || role.role === 'receptionist')
      .map(role => ({ role }));
    return { ...current, targets };
  }

  return { target, saveRoleRequest, saveRoleInput, acceptGoogle, watchDeputyChange, deputyStatus, savePermissionInput, commit, cancel, receipt,
    listTemporaryPermissions, readTemporaryPermissionProfile, listStaffRoles };
}

/** 認可の現在値から、環境IDと公演IDを取り出す。 */
function snapshotScope(snapshot: AuthorizationSnapshot) {
  return { environmentId: snapshot.environmentId, performanceId: snapshot.performanceId };
}

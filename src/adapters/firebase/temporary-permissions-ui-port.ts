// 現在認可と暗号化された固定入力を、臨時運営担当者の権限設定画面へ接続する。

import type { createAuthorizationPort } from './authorization-port.ts';
import type { DeviceKeyScope } from '../../storage/device-vault.ts';
import { ensureDeviceKey } from '../../storage/device-vault.ts';
import { createAuthorizationOperationJournal } from '../../storage/authorization-operations.ts';
import { authorizeOnline, RECENT_AUTH_WINDOW } from '../../domain/authorization/policy.ts';
import { requireValue } from '../../domain/seats/validation.ts';
import type { TemporaryPermissionsUiPort, PermissionView, PendingPermission } from '../../app/temporary-permissions-types.ts';
import type { RoleGrant, TemporaryProfile } from '../../domain/authorization/types.ts';

type Authorization = Awaited<ReturnType<typeof createAuthorizationPort>>;
type Inventory = Awaited<ReturnType<Authorization['roles']['listTemporaryPermissions']>>;

interface PermissionSession {
  inventory?: { data: Inventory; loadedAt: number } | undefined;
  profiles: Map<string, Promise<TemporaryProfile | null>>;
  revision: number;
}

const permissionSessions = new WeakMap<Authorization, PermissionSession>();

/** 現在認可の窓口と同じ寿命で、ページへ戻ったときに再利用する取得結果を保持する。 */
function permissionSession(authorization: Authorization): PermissionSession {
  const previous = permissionSessions.get(authorization);
  if (previous) return previous;

  const session: PermissionSession = { profiles: new Map(), revision: 0 };
  permissionSessions.set(authorization, session);
  authorization.onInvalidate(() => clearSession(session));
  return session;
}

/** 再確認時は古い版と通信中の応答を再利用しない。 */
function clearSession(session: PermissionSession) {
  session.revision++;
  session.inventory = undefined;
  session.profiles.clear();
}

/** 準備済み端末の鍵を使い、設定の一回確定・取消しと再起動後の回収を提供する。 */
export function createTemporaryPermissionsUiPort(
  authorization: Authorization, binding: DeviceKeyScope,
): TemporaryPermissionsUiPort {
  const session = permissionSession(authorization);
  const journal = createAuthorizationOperationJournal(binding), known = new Set<string>();
  const listeners = new Set<() => void>();
  let current: PermissionView | undefined, locked = true, disposed = false, generation = 0, loadedAt = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let detailVersion = 0;
  let sessionRevision = session.revision;

  /** 通信断・失効では平文の設定を破棄し、遅い応答も無効にする。 */
  function invalidate() {
    clearTimeout(expiry); locked = true; current = undefined; generation++; detailVersion++;
    for (const listener of listeners) listener();
  }

  const unsubscribe = authorization.onInvalidate(invalidate);

  /** 本人・端末・保存領域と、期限を含む現在認可を照合する。 */
  function assertAuthorized() {
    requireValue(!disposed && !locked && current && sessionRevision === session.revision, 'AUTHORIZATION_RECHECK_REQUIRED');
    const identity = authorization.identity();
    requireValue(identity.human?.uid === binding.humanUid && identity.deviceUid === binding.deviceUid, 'PRINCIPAL_CHANGED');
    authorizeOnline(current.snapshot, 'manageTemporaryPermissions', serverNow());
  }

  /** 保持した一覧が現在の本人・端末と有効時間に一致する場合だけ使う。 */
  function canReuse(cached: NonNullable<PermissionSession['inventory']>) {
    const actor = cached.data.snapshot, identity = authorization.identity();
    if (actor.device.storageEpoch !== binding.storageEpoch || identity.human?.uid !== binding.humanUid
      || identity.deviceUid !== binding.deviceUid) return false;
    try {
      authorizeOnline(actor, 'manageTemporaryPermissions',
        cached.data.serverNow + Math.max(0, Math.floor(performance.now() - cached.loadedAt)));
      return true;
    } catch {
      return false;
    }
  }

  /** 成功した詳細と通信中の要求を共有する。未取得・失敗した設定は再試行できる。 */
  function profileRequest(role: RoleGrant) {
    const uid = role.humanUid, previous = session.profiles.get(uid);
    if (previous) return previous;

    const request = authorization.roles.readTemporaryPermissionProfile(role);
    session.profiles.set(uid, request);
    const forget = () => { if (session.profiles.get(uid) === request) session.profiles.delete(uid); };
    void request.then(profile => { if (!profile) forget(); }, forget);
    return request;
  }

  /** 一覧のサーバー時刻から、経過時間を反映した現在時刻を求める。 */
  function serverNow() {
    return current!.serverNow + Math.max(0, Math.floor(performance.now() - loadedAt));
  }

  /** 操作者の認可期限と、選択中の人の役割・設定の境界を監視する。 */
  function watchExpiry(role?: RoleGrant, profile?: TemporaryProfile | null) {
    const actor = current!.snapshot, now = serverNow();
    const boundaries = [role?.startsAt, role?.endsAt, profile?.validFrom, profile?.validUntil]
      .filter((value): value is number => typeof value === 'number' && value > now);
    const until = Math.min(actor.role.endsAt, actor.session.expiresAt, actor.session.humanAuthTime + RECENT_AUTH_WINDOW + 1, ...boundaries);
    clearTimeout(expiry);
    expiry = setTimeout(invalidate, Math.max(0, until - now));
  }

  /** 役割台帳と保存済み入力を照合し、自動再送せずに未確定・旧版を分ける。 */
  async function load(refresh = false): Promise<PermissionView> {
    requireValue(!disposed, 'AUTHORIZATION_DISPOSED');
    clearTimeout(expiry); locked = true; detailVersion++;
    const version = ++generation;
    const previous = session.inventory;
    if (refresh || (previous && !canReuse(previous))) clearSession(session);
    sessionRevision = session.revision;
    const cached = session.inventory;
    const result = cached?.data ?? await authorization.roles.listTemporaryPermissions();
    const actor = result.snapshot;
    requireValue(version === generation && sessionRevision === session.revision && !disposed && actor.environmentId === binding.environmentId &&
      actor.performanceId === binding.performanceId && actor.role.humanUid === binding.humanUid &&
      actor.deviceAuthUid === binding.deviceUid && actor.device.storageEpoch === binding.storageEpoch, 'KEY_BINDING_MISMATCH');
    loadedAt = cached?.loadedAt ?? performance.now();
    current = { ...result, pending: [], obsolete: [] }; locked = false;
    try {
      for (const id of await journal.list(assertAuthorized)) {
        const saved = await journal.read(id, assertAuthorized) as { kind?: string; targetUid?: string; input?: PendingPermission['input'] } | null;
        if (saved?.kind !== 'permissionChange') continue;
        requireValue(saved.targetUid && saved.input?.operationId === id, 'FIXED_OPERATION_REQUIRED');
        known.add(id);
        const outcome = await authorization.roles.receipt('permissionChange', id);
        assertAuthorized();
        if (outcome) continue;
        const pending = { targetUid: saved.targetUid, input: saved.input };
        const role = current.targets.find(item => item.role.humanUid === saved.targetUid)?.role;
        (role?.revision === saved.input.expectedRevision ? current.pending : current.obsolete).push(pending);
      }
      assertAuthorized();
      session.inventory = { data: result, loadedAt };
      watchExpiry();
      return structuredClone(current);
    } catch (cause) { locked = true; current = undefined; throw cause; }
  }

  return {
    load,

    /** 選択項目の現在版だけを照会し、一覧の更新・失効後に古い結果を返さない。 */
    async readProfile(uid, retry = false) {
      assertAuthorized();
      const role = current!.targets.find(item => item.role.humanUid === uid)?.role;
      requireValue(role, 'STALE_OR_INACTIVE_TARGET');
      const version = ++detailVersion;
      watchExpiry(role);
      if (retry) session.profiles.delete(uid);
      const profile = await profileRequest(role);
      requireValue(version === detailVersion, 'AUTHORIZATION_RECHECK_REQUIRED');
      assertAuthorized();
      watchExpiry(role, profile);
      return { profile: structuredClone(profile), serverNow: serverNow() };
    },

    /** 詳細を閉じ、対象者の期限監視を操作者の期限監視へ戻す。 */
    closeProfile() {
      detailVersion++;
      if (!locked && current) watchExpiry();
    },

    /** 既存鍵を確認し、固定入力の保存が成功してから送信を許す。 */
    async prepare(change) {
      assertAuthorized(); await ensureDeviceKey(binding, false); assertAuthorized();
      await authorization.roles.savePermissionInput(change.targetUid, change.input, journal, assertAuthorized);
      known.add(change.input.operationId);
    },

    /** 同じIDの入力だけを現在の認可・版で再検査して確定する。 */
    async commit(id) {
      assertAuthorized(); requireValue(known.has(id), 'FIXED_OPERATION_REQUIRED');
      return (await authorization.roles.commit(id, journal, assertAuthorized)).status;
    },

    /** 保存済みの未確定案を、既存の結果・監査の一体更新で取り消す。 */
    async cancel(id) {
      assertAuthorized(); requireValue(known.has(id), 'FIXED_OPERATION_REQUIRED');
      return (await authorization.roles.cancel(id, journal, assertAuthorized)).status;
    },

    /** 既知のIDを照会し、結果照会から変更を送信しない。 */
    async receipt(id) {
      requireValue(!disposed && known.has(id), 'FIXED_OPERATION_REQUIRED');
      return (await authorization.roles.receipt('permissionChange', id))?.status ?? null;
    },

    /** 現在の認可が失効したことを画面へ通知する。 */
    onInvalidate: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },

    /** 画面の購読だけを終了し、暗号化された入力と鍵は保持する。 */
    dispose() { disposed = true; locked = true; generation++; clearTimeout(expiry); unsubscribe(); listeners.clear(); current = undefined; },
  };
}

// 代理への変更案を、端末の現在認可と同一UIDのGoogle認証に接続する。

import type { FirebasePrincipals } from './principals.ts';
import { linkHumanGoogle, reauthenticateHumanGoogle, readHumanIdentity } from './principals.ts';
import type { createAuthorizationPort } from './authorization-port.ts';
import type { DeviceKeyScope } from '../../storage/device-vault.ts';
import { ensureDeviceKey } from '../../storage/device-vault.ts';
import { createAuthorizationOperationJournal } from '../../storage/authorization-operations.ts';
import { authorizeOnline, validateAuthorization } from '../../domain/authorization/policy.ts';
import { requireValue } from '../../domain/seats/validation.ts';
import type { DeputyManagerPort, DeputyStaffPort, DeputyChange } from '../../app/deputy-handoff-types.ts';

type AuthorizationPort = Awaited<ReturnType<typeof createAuthorizationPort>>;

/** 発行した管理者端末で、固定入力と正本から同じ変更案を扱う。 */
export function createDeputyManagerPort(authorization: AuthorizationPort, binding: DeviceKeyScope): DeputyManagerPort {
  const journal = createAuthorizationOperationJournal(binding);

  /** 現在の管理権限と暗号化領域の結合を検査し、操作中の失効を監視する。 */
  async function withAuthorization<T>(action: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    let invalidated = false;
    const unsubscribe = authorization.onInvalidate(() => { invalidated = true; });
    try {
      const { snapshot, serverNow } = await authorization.fetchCurrent();
      requireValue(snapshot.role.role === 'owner' && snapshot.role.humanUid === binding.humanUid
        && snapshot.deviceAuthUid === binding.deviceUid && snapshot.device.storageEpoch === binding.storageEpoch
        && snapshot.environmentId === binding.environmentId && snapshot.performanceId === binding.performanceId,
      'KEY_BINDING_MISMATCH');
      const loadedAt = performance.now();

      /** 認可の失効や期限を、保全・送信・表示の直前に検査する。 */
      function assertCurrent() {
        requireValue(!invalidated, 'AUTHORIZATION_RECHECK_REQUIRED');
        authorizeOnline(snapshot, 'manageRoles', serverNow + Math.floor(performance.now() - loadedAt));
      }

      assertCurrent();
      const result = await action(assertCurrent);
      assertCurrent();
      return result;
    } finally {
      unsubscribe();
    }
  }

  return {
    /** 同じ公演で現在割当済みのスタッフと、初期値に使う公演期限を取得する。 */
    async load() {
      const { snapshot, serverNow, targets } = await authorization.roles.listStaffRoles();
      requireValue(snapshot.role.role === 'owner' && snapshot.role.humanUid === binding.humanUid
        && snapshot.performanceId === binding.performanceId && snapshot.environmentId === binding.environmentId
        && snapshot.deviceAuthUid === binding.deviceUid, 'ROLE_CHANGE_FORBIDDEN');
      return {
        targets: targets.map(item => item.role).filter(role => role.active && role.startsAt <= serverNow && serverNow < role.endsAt),
        now: serverNow,
        staffDeadline: snapshot.staffDeadline,
      };
    },

    /** 選択した人の現在の案を照会する。親パスの一覧読取りは行わない。 */
    async status(uid) {
      return authorization.roles.deputyStatus(uid);
    },

    /** 案を固定してから発行し、競合時にはすでにある案を表示する。 */
    async publish(uid, proposal) {
      return withAuthorization(async assertCurrent => {
        await ensureDeviceKey(binding, false);
        assertCurrent();
        try {
          const request = await authorization.roles.saveRoleRequest(uid, { ...proposal, nextRole: 'deputy' }, journal, assertCurrent);
          return { request, confirmed: false };
        } catch (cause) {
          const prior = await authorization.roles.deputyStatus(uid);
          if (prior) return prior;
          throw cause;
        }
      });
    },

    /** 対象者と操作IDの確定結果を読み、変更は送信しない。 */
    async result(uid, operationId) {
      const outcome = await authorization.roles.receipt('roleChange', operationId);
      return outcome?.targetUid === uid ? outcome.status : null;
    },

    /** 同じ操作IDの結果を照会したうえで、確認済みの案だけを確定する。 */
    async finish(uid, operationId, action) {
      return withAuthorization(async assertCurrent => {
        const result = await authorization.roles.receipt('roleChange', operationId);
        if (result?.targetUid === uid) return result.status;
        const pending = await authorization.roles.deputyStatus(uid);
        requireValue(pending?.request.operationId === operationId, 'ROLE_REQUEST_MISSING');
        requireValue(action === 'cancel' || pending.confirmed, 'GOOGLE_IDENTITY_REQUIRED');
        requireValue(pending.request.actorUid === binding.humanUid && pending.request.actorDeviceUid === binding.deviceUid,
          'DEPUTY_ISSUER_DEVICE_REQUIRED');
        await ensureDeviceKey(binding, false);
        if (!await journal.read(operationId, assertCurrent))
          await journal.save(operationId, { kind: 'roleChange', request: pending.request }, assertCurrent);
        return (await authorization.roles[action](operationId, journal, assertCurrent)).status;
      });
    },

    onInvalidate: authorization.onInvalidate,
  };
}

/** 対象スタッフの現在の公演で、通知とGoogle本人確認を提供する。 */
export function createDeputyStaffPort(
  authorization: AuthorizationPort,
  principals: FirebasePrincipals,
  binding: DeviceKeyScope,
): DeputyStaffPort {
  let selected: DeputyChange | null = null;
  let watching = false;

  /** ログインの切替後に以前の本人宛ての案を使わない。 */
  function assertIdentity() {
    requireValue(principals.humanAuth.currentUser?.uid === binding.humanUid
      && principals.deviceAuth.currentUser?.uid === binding.deviceUid, 'PRINCIPAL_CHANGED');
  }

  return {
    /** 担当公演の一件だけ購読し、認可失効や画面離脱時に表示を破棄する。 */
    watch(receive, fail) {
      watching = true;
      let disposed = false, stopWatching: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unavailable = false;
      const unsubscribe = authorization.onInvalidate(reason => {
        // Google認証でトークンが変わる場合もUIDを維持する。通信断とログアウト時は直ちに閉じる。
        if (reason !== 'identity' || principals.humanAuth.currentUser?.uid !== binding.humanUid
          || principals.deviceAuth.currentUser?.uid !== binding.deviceUid) {
          unavailable = true;
          selected = null;
          clearTimeout(timer);
          stopWatching?.();
          if (!disposed) fail();
        }
      });
      void authorization.fetchCurrent().then(({ snapshot, serverNow }) => {
        if (disposed || unavailable) return;
        assertIdentity();
        requireValue(snapshot.role.humanUid === binding.humanUid && snapshot.performanceId === binding.performanceId
          && snapshot.environmentId === binding.environmentId && snapshot.deviceAuthUid === binding.deviceUid
          && (snapshot.role.role === 'receptionist' || snapshot.role.role === 'temporary'), 'ROLE_CHANGE_FORBIDDEN');
        validateAuthorization(snapshot, serverNow);
        const serverOffset = serverNow - Date.now();
        const validUntil = Math.min(snapshot.role.endsAt, snapshot.session.expiresAt, snapshot.staffDeadline);
        stopWatching = authorization.roles.watchDeputyChange(binding.humanUid, proposal => {
          clearTimeout(timer);
          const remaining = Math.min(proposal?.endsAt ?? 0, validUntil) - (Date.now() + serverOffset);
          selected = proposal?.expectedRevision === snapshot.role.revision && remaining > 0 ? proposal : null;
          receive(selected);
          if (selected) timer = setTimeout(() => { selected = null; receive(null); }, Math.min(remaining, 2147483647));
        }, () => { selected = null; clearTimeout(timer); fail(); });
      }).catch(() => { if (!disposed) fail(); });

      /** 離脱後には以前の公演の案を表示・確認しない。 */
      return () => {
        disposed = true;
        watching = false;
        selected = null;
        clearTimeout(timer);
        stopWatching?.();
        unsubscribe();
      };
    },

    /** 現在のアカウントのGoogle連携状態を答える。 */
    hasGoogle() {
      return principals.humanAuth.currentUser?.uid === binding.humanUid
        && principals.humanAuth.currentUser.providerData.some(item => item.providerId === 'google.com');
    },

    /** 現在のUIDにGoogleを連携する。 */
    async linkGoogle() {
      assertIdentity();
      requireValue(watching && selected, 'ROLE_REQUEST_MISSING');
      await linkHumanGoogle(principals);
      assertIdentity();
    },

    /** 連携済みの本人を再認証し、現在の案と一致する証跡を作る。 */
    async confirmGoogle(proposal) {
      assertIdentity();
      requireValue(watching && selected?.operationId === proposal.operationId, 'ROLE_REQUEST_MISSING');
      await reauthenticateHumanGoogle(principals);
      assertIdentity();
      const identity = await readHumanIdentity(principals, true);
      requireValue(identity.uid === binding.humanUid && identity.emailVerified && identity.provider === 'google.com',
        'GOOGLE_IDENTITY_REQUIRED');
      requireValue(watching && selected?.operationId === proposal.operationId, 'ROLE_REQUEST_MISSING');
      await authorization.roles.acceptGoogle(proposal.operationId, proposal);
    },
  };
}

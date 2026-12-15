// 新端末の仮登録と本人証明を保存する。業務操作を許可する承認とは段階を分ける。

import { get, ref, set, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import type { DeviceGrant, HumanIdentity, RoleGrant } from '../../domain/authorization/types.ts';
import {
  createDeviceRegistrationRequest,
  bindRegisteredHuman,
} from '../../domain/authorization/device-registration.ts';
import type {
  DeviceRegistrationRequest,
  DeviceRegistrationProof,
} from '../../domain/authorization/device-registration.ts';
import { requireValue } from '../../domain/seats/validation.ts';
import { ensureDeviceKey } from '../../storage/device-vault.ts';
import { requireRecentAuthentication } from '../../domain/authorization/policy.ts';

interface Context {
  root: string;
  scope: Scope;
  deviceUid: string;
  humanDatabase: Database;
  deviceDatabase: Database;
  verify(): Promise<HumanIdentity>;
  serverNow(): Promise<number>;
}

/** 端末の仮登録と本人証明を保存する窓口を作る。 */
export function createDeviceRegistrationPort(context: Context) {
  /** 指定したDBの公演内パスから登録情報を読む。 */
  const read = async (database: Database, path: string) =>
    (await get(ref(database, `${context.root}/${path}`))).val();

  /** 既存の自端末を照合し、登録済みなら同じ申請を作り直さない。 */
  async function status(): Promise<'unregistered' | 'pending' | 'approved' | 'stopped' | 'retired'> {
    const human = await context.verify();
    const device = await read(context.deviceDatabase, `devices/${context.deviceUid}`) as DeviceGrant | null;
    if (!device) return 'unregistered';

    requireValue(device.humanUid === human.uid && typeof device.retired === 'boolean' &&
      typeof device.approved === 'boolean' && typeof device.active === 'boolean', 'DEVICE_REGISTRATION_NOT_AVAILABLE');
    if (device.retired) return 'retired';
    if (device.approved) return device.active ? 'approved' : 'stopped';
    requireValue(!device.active, 'DEVICE_REGISTRATION_NOT_AVAILABLE');
    return 'pending';
  }

  /** 本人と保存領域を結んだ仮登録を作成・更新する。 */
  async function request(participationId?: string, reusePending = false): Promise<DeviceRegistrationRequest> {
    const human = await context.verify();
    const [device, previous] = (await Promise.all([
      read(context.deviceDatabase, `devices/${context.deviceUid}`),
      read(context.deviceDatabase, `deviceRegistrationRequests/${context.deviceUid}`),
    ])) as [DeviceGrant | null, DeviceRegistrationRequest | null];

    requireValue(
      !device || (device.active === false && device.approved === false && device.retired === false),
      'DEVICE_ALREADY_REGISTERED',
    );
    // 既存行の欠落を新規登録へ読み替えると、保存済みの鍵や記録の主体を失うため止める。
    requireValue(!device || previous, 'REGISTERED_REQUEST_MISSING');

    const now = await context.serverNow();
    const next = createDeviceRegistrationRequest(
      context.scope,
      context.deviceUid,
      human.uid,
      previous?.storageEpoch ?? crypto.randomUUID(),
      now,
      previous,
      participationId,
    );
    // 端末の申請を再開するときは、同じ本人と端末で有効な仮登録があれば本人証明から続ける。
    if (reusePending && !device && previous?.participationId === participationId && previous &&
      previous.requestedAt <= now && now < previous.expiresAt) return previous;

    await set(
      ref(
        context.deviceDatabase,
        `${context.root}/deviceRegistrationRequests/${context.deviceUid}`,
      ),
      // 時刻推定の誤差で上限を超えないよう、要求の期限は上限より1秒短くする。
      { ...next, expiresAt: next.expiresAt - 1000, requestedAt: serverTimestamp() },
    );

    const stored = (await read(
      context.deviceDatabase,
      `deviceRegistrationRequests/${context.deviceUid}`,
    )) as DeviceRegistrationRequest;

    requireValue(
      stored &&
        stored.revision === next.revision &&
        stored.storageEpoch === next.storageEpoch &&
        stored.humanUid === human.uid,
      'REGISTRATION_RESULT_MISMATCH',
    );

    return stored;
  }

  /** 本人Authで登録対象を確認し、本人証明と承認待ち台帳を保存する。 */
  async function bindHuman(): Promise<DeviceRegistrationProof> {
    const human = await context.verify();
    const [request, role, previous, device] = (await Promise.all([
      read(context.humanDatabase, `deviceRegistrationRequests/${context.deviceUid}`),
      read(context.humanDatabase, `roles/${human.uid}`),
      read(context.deviceDatabase, `deviceRegistrationProofs/${context.deviceUid}`),
      read(context.deviceDatabase, `devices/${context.deviceUid}`),
    ])) as [
      DeviceRegistrationRequest | null,
      RoleGrant | null,
      DeviceRegistrationProof | null,
      DeviceGrant | null,
    ];

    requireValue(request && role, 'REGISTRATION_OR_ROLE_MISSING');

    const now = Math.max(await context.serverNow(), request.requestedAt);
    const next = bindRegisteredHuman(request, human, role, now, previous);
    const changes: Record<string, unknown> = {
      [`deviceRegistrationProofs/${context.deviceUid}`]: {
        ...next.proof,
        issuedAt: serverTimestamp(),
      },
    };

    if (!device) changes[`devices/${context.deviceUid}`] = next.device;
    else
      requireValue(
        device.active === false &&
          device.approved === false &&
          device.retired === false &&
          device.storageEpoch === request.storageEpoch &&
          device.participationId === request.participationId &&
          device.humanUid === human.uid,
        'DEVICE_ALREADY_REGISTERED',
      );

    await update(ref(context.humanDatabase, context.root), changes);

    const stored = (await read(
      context.humanDatabase,
      `deviceRegistrationProofs/${context.deviceUid}`,
    )) as DeviceRegistrationProof;

    requireValue(
      stored &&
        stored.revision === next.proof.revision &&
        stored.humanUid === human.uid &&
        stored.storageEpoch === request.storageEpoch &&
        stored.roleRevision === role.revision,
      'REGISTRATION_RESULT_MISMATCH',
    );

    return stored;
  }

  /** 新規公演で、環境割当済みの本人が最初の1台だけを利用できる状態にする。 */
  async function approveInitialManagementDevice(): Promise<DeviceGrant> {
    const human = await context.verify();
    requireValue(human.provider === 'google.com' && human.emailVerified, 'ENVIRONMENT_MANAGER_REQUIRED');
    requireRecentAuthentication(human.authenticatedAt, await context.serverNow());
    const devicePath = `devices/${context.deviceUid}`;
    const [device, role] = await Promise.all([
      read(context.deviceDatabase, devicePath) as Promise<DeviceGrant | null>,
      read(context.humanDatabase, `roles/${human.uid}`) as Promise<RoleGrant | null>,
    ]);
    requireValue(role?.role === 'owner' && role.environmentRole && role.active && device?.humanUid === human.uid
      && device.retired === false, 'ENVIRONMENT_MANAGER_REQUIRED');
    if (device.active && device.approved) return device;
    requireValue(device.revision === 1 && !device.active && !device.approved, 'DEVICE_REGISTRATION_NOT_AVAILABLE');
    await ensureDeviceKey({ ...context.scope, deviceUid: context.deviceUid, humanUid: human.uid, storageEpoch: device.storageEpoch }, true);
    const approved: DeviceGrant = { ...device, active: true, approved: true, revision: 2,
      preparedRole: 'owner', preparedRoleRevision: role.revision };
    try {
      await update(ref(context.humanDatabase, context.root), {
        [devicePath]: approved, [`initialManagementDevices/${human.uid}`]: context.deviceUid,
      });
    } catch (cause) {
      const saved = await read(context.deviceDatabase, devicePath) as DeviceGrant | null;
      if (saved?.active && saved.approved && saved.humanUid === human.uid && saved.storageEpoch === device.storageEpoch) return saved;
      throw cause;
    }
    return approved;
  }

  return { request, bindHuman, status, approveInitialManagementDevice };
}

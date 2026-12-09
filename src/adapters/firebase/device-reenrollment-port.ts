// 廃止済みの端末登録の再申請を許可し、新しい端末資格と結び付ける。

import { get, ref, serverTimestamp, set, update } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { AuthorizationSnapshot, HumanIdentity } from '../../domain/authorization/types.ts';
import type { DeviceReenrollmentPermit } from '../../domain/authorization/device-reenrollment.ts';
import { authorizeOnline, validUid } from '../../domain/authorization/policy.ts';
import { REGISTRATION_LIFETIME } from '../../domain/authorization/device-registration.ts';
import { isId, requireValue } from '../../domain/seats/validation.ts';

interface Context {
  root: string;
  deviceUid: string;
  deviceDatabase: Database;
  verify(): Promise<HumanIdentity>;
  serverNow(): Promise<number>;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
}

/** 公演に限定して、管理側の許可と本人側の申請を扱う。 */
export function createDeviceReenrollmentPort(context: Context) {
  const path = (part: string, uid: string) => `deviceReenrollment/${part}/${uid}`;

  /** 管理端末の認可と対象公演を照合する。 */
  async function manager() {
    const current = await context.fetchCurrent();
    authorizeOnline(current.snapshot, 'manageDevices', current.serverNow);
    requireValue(['owner', 'deputy'].includes(current.snapshot.role.role), 'REENROLLMENT_MANAGER_REQUIRED');
    return current;
  }

  /** 指定した旧端末の現在の許可を読む。 */
  async function readPermit(oldUid: string): Promise<DeviceReenrollmentPermit | null> {
    requireValue(validUid(oldUid), 'INVALID_REENROLLMENT_DEVICE');
    return (await get(ref(context.deviceDatabase, `${context.root}/${path('permits', oldUid)}`))).val();
  }

  /** 本人確認を始める前に、対象端末、管理端末と現在セッション版を固定する。 */
  async function begin(oldUid: string, permitId: string) {
    requireValue(validUid(oldUid) && isId(permitId), 'INVALID_REENROLLMENT_TARGET');
    const { snapshot } = await manager();
    await set(ref(context.deviceDatabase, `${context.root}/deviceReenrollmentIntents/${oldUid}`), {
      permitId, actorDeviceUid: snapshot.deviceAuthUid, actorUid: snapshot.role.humanUid,
      sessionRevision: snapshot.session.revision, previousAuthTime: snapshot.session.humanAuthTime,
      startedAt: serverTimestamp(),
    });
  }

  /** 同じ操作IDの許可を再利用し、本人確認の後に期限付き許可を保存する。 */
  async function allow(oldUid: string, permitId: string, humanUid: string) {
    requireValue(validUid(oldUid) && validUid(humanUid) && isId(permitId), 'INVALID_REENROLLMENT_TARGET');
    const prior = await readPermit(oldUid);
    if (prior?.permitId === permitId && prior.humanUid === humanUid && prior.stage !== 'cancelled') return;
    const { serverNow } = await manager();
    const permit: DeviceReenrollmentPermit = {
      permitId, humanUid, newDeviceUid: '', expiresAt: serverNow + REGISTRATION_LIFETIME - 1000,
      stage: 'allowed', resultId: '',
    };
    await set(ref(context.deviceDatabase, `${context.root}/${path('permits', oldUid)}`), permit);
  }

  /** 管理者が指定した現在の許可を取り消す。 */
  async function cancel(oldUid: string, permit: DeviceReenrollmentPermit) {
    requireValue(validUid(oldUid) && isId(permit.permitId), 'INVALID_REENROLLMENT_TARGET');
    await manager();
    await set(ref(context.deviceDatabase, `${context.root}/${path('permits', oldUid)}`), { ...permit, stage: 'cancelled' });
  }

  /** 旧端末の資格で、本人と新しい仮登録を対象公演の許可に結び付ける。 */
  async function claim(permit: DeviceReenrollmentPermit, newDeviceUid: string) {
    const human = await context.verify();
    requireValue(human.uid === permit.humanUid && validUid(newDeviceUid) && isId(permit.permitId), 'INVALID_REENROLLMENT_TARGET');
    const oldDeviceUid = context.deviceUid;
    await update(ref(context.deviceDatabase, context.root), {
      [path('permits', oldDeviceUid)]: { ...permit, stage: 'claimed', newDeviceUid },
      [path('targets', newDeviceUid)]: { oldDeviceUid, permitId: permit.permitId, humanUid: human.uid },
    });
  }

  /** 本人が照会した旧端末の許可を、接続確認済みのサーバー時刻で選別する。 */
  async function currentPermit() {
    const human = await context.verify();
    const permit = await readPermit(context.deviceUid);
    if (!permit || permit.humanUid !== human.uid || permit.stage === 'cancelled') return null;

    return permit.stage === 'approved' || permit.expiresAt > await context.serverNow() ? permit : null;
  }

  return { begin, allow, cancel, claim, currentPermit };
}

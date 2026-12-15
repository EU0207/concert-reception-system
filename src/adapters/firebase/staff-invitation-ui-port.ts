// 招待受諾画面を既存の本人認証と、招待・端末申請の通常SDKへ接続する。

import { createUserWithEmailAndPassword, updateProfile } from 'firebase/auth';
import type { StaffInvitationUiPort } from '../../app/staff-invitation-screen.ts';
import { isId, requireValue, SeatDomainError } from '../../domain/seats/validation.ts';
import { createAuthenticationUiPort } from './authentication-ui-port.ts';
import { createAuthorizationPort, createFirebaseInvitationAcceptance, verifyStaffInvitationForRegistration } from './authorization-port.ts';
import {
  createReenrolledDevicePrincipals, ensureDeviceIdentity, rememberReenrolledDevice, selectPerformanceDevicePrincipals,
} from './principals.ts';
import type { FirebasePrincipals } from './principals.ts';

/** 公演の割当前から使用でき、招待受諾後に必要な端末申請だけを扱う。 */
export function createStaffInvitationUiPort(
  principals: FirebasePrincipals,
  environmentId: string,
  options: Parameters<typeof createAuthorizationPort>[2],
): StaffInvitationUiPort {
  let invitation: Awaited<ReturnType<typeof createFirebaseInvitationAcceptance>> | undefined;

  /** ログイン済み本人の要求時まで、招待用DBの接続準備を始めない。 */
  async function invitationPort() {
    invitation ??= await createFirebaseInvitationAcceptance(principals, environmentId, options);
    return invitation;
  }

  /** 管理者が許可した旧端末から再申請を進め、承認された資格を選択する。 */
  async function reenrollment(old: Awaited<ReturnType<typeof createAuthorizationPort>>, device: FirebasePrincipals, performanceId: string, submit: boolean, participationId?: string) {
    const scope = { environmentId, performanceId };
    const permit = await old.deviceReenrollment.currentPermit();
    if (!permit) return 'retired';
    if (!submit && permit.stage === 'allowed') return 'reapplicationAvailable';

    const replacement = createReenrolledDevicePrincipals(device, performanceId, permit.permitId);
    await replacement.deviceAuth.authStateReady();
    if (permit.stage === 'allowed' && submit) await ensureDeviceIdentity(replacement);
    else if (replacement.deviceAuth.currentUser?.uid !== permit.newDeviceUid) return 'retired';

    const candidate = await createAuthorizationPort(replacement, scope, options);
    try {
      const state = await candidate.registration.status();
      if (permit.stage === 'approved' && state !== 'unregistered' && state !== 'pending') {
        rememberReenrolledDevice(replacement, participationId);
        return state;
      }
      if (state === 'pending') return state;
      if (state !== 'unregistered') return 'retired';
      if (!submit) return 'reapplicationAvailable';

      await candidate.registration.request(participationId);
      if (permit.stage === 'allowed') await old.deviceReenrollment.claim(permit, await ensureDeviceIdentity(replacement));
      await candidate.registration.bindHuman();
      return 'pending';
    } finally {
      candidate.dispose();
    }
  }

  /** 元の端末を維持し、再申請の資格を公演準備に使うのは承認後に限定する。 */
  async function requestDevice(performanceId: string, submit: boolean) {
    const role = await (await invitationPort()).currentRole(performanceId);
    if (role?.participationState === 'suspended') return 'participationSuspended';
    if (!role?.active) return 'participationUnavailable';
    const { participationId } = role;
    await principals.humanAuth.authStateReady();
    const remembered = selectPerformanceDevicePrincipals(principals, performanceId, participationId);
    const device = participationId && !remembered.reenrollment
      ? createReenrolledDevicePrincipals(principals, performanceId, participationId) : remembered;
    if (device !== remembered) await ensureDeviceIdentity(device);
    const authorization = await createAuthorizationPort(device, { environmentId, performanceId }, options);
    try {
      const status = await authorization.registration.status();
      if (status === 'retired') return await reenrollment(authorization, device, performanceId, submit, participationId);
      if (status !== 'unregistered') {
        if (participationId && (status === 'approved' || status === 'stopped')) rememberReenrolledDevice(device, participationId);
        return status;
      }

      requireValue(!submit, 'REENROLLMENT_NOT_AVAILABLE');
      await authorization.registration.request(participationId, true);
      await authorization.registration.bindHuman();
      return 'pending';
    } finally {
      authorization.dispose();
    }
  }

  return {
    authentication: createAuthenticationUiPort(principals),

    /** 招待画面で照合の手掛かりを表示するため、現在の本人のアドレスを返す。 */
    currentEmail(uid) {
      const user = principals.humanAuth.currentUser;
      return user?.uid === uid ? user.email : null;
    },

    /** 現在有効な招待を確認してからFirebase Authアカウントを作成する。 */
    async register(token, email, password, displayName) {
      await principals.humanAuth.authStateReady();
      requireValue(!principals.humanAuth.currentUser, 'ALREADY_SIGNED_IN');
      const name = displayName.trim();
      requireValue(name.length > 0 && name.length <= 80 && !/[\r\n]/.test(name), 'STAFF_DISPLAY_NAME_REQUIRED');
      await verifyStaffInvitationForRegistration(principals, environmentId, options, token).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'INVITATION_NOT_AVAILABLE') throw error;
        throw Error('INVITATION_CHECK_FAILED');
      });
      const credential = await createUserWithEmailAndPassword(principals.humanAuth, email.trim().toLowerCase(), password);
      await updateProfile(credential.user, { displayName: name });
    },

    /** 参加前の招待だけを1件確認する。使用済みリンクは一覧や権限を開かない。 */
    async inspect(token) {
      const access = await invitationPort();
      const link = await access.open(token);
      requireValue(link, 'INVITATION_NOT_AVAILABLE');
      const hasProfile = !principals.humanAuth.currentUser?.displayName && await access.hasProfile();
      return { kind: 'available', link, hasProfile };
    },

    /** 受諾の状態とこの公演の役割を一括確定する。 */
    async accept(token, link, displayName) {
      return (await invitationPort()).accept(token, link, displayName);
    },

    /** 招待URLを使わず、現在の本人の公演権限から手続きを再開する。 */
    async resume(performanceId) {
      const receipt = await (await invitationPort()).participation(performanceId);
      requireValue(receipt, 'STAFF_PARTICIPATION_REQUIRED');
      return receipt;
    },

    requestDevice: (performanceId) => requestDevice(performanceId, false),
    reapplyDevice: (performanceId) => requestDevice(performanceId, true),

    /** 同じ端末で準備を再開し、利用確定までは処理結果を成功として表示させない。 */
    async startDeputy(receipt) {
      requireValue(receipt.deputyAppointment && principals.humanAuth.currentUser?.uid === receipt.humanUid,
        'INVITED_DEPUTY_APPOINTMENT_REQUIRED');
      const authorization = await createAuthorizationPort(principals, { environmentId, performanceId: receipt.performanceId }, options);
      try {
        if (!receipt.deputyAppointment.preparationId) await authorization.ensureInvitedDeputySession();
        const retryKey = `deputy-preparation:${environmentId}:${receipt.performanceId}:${receipt.inviteId}`;
        const previous = localStorage.getItem(retryKey);
        const preparationId = receipt.deputyAppointment.preparationId ?? (isId(previous) ? previous : receipt.inviteId);
        try {
          await authorization.activateUnpublishedInvitedDeputy(preparationId);
          localStorage.removeItem(retryKey);
        } catch (cause) {
          if (!(cause instanceof SeatDomainError) || cause.code !== 'ROLE_PREPARATION_CALENDAR_CHANGED') throw cause;
          // 版が変わった場合は別の準備IDを固定し、次の本人操作で取得し直す。
          localStorage.setItem(retryKey, crypto.randomUUID());
          throw cause;
        }
      } finally {
        authorization.dispose();
      }
    },
  };
}

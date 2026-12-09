// 招待受諾画面を既存の本人認証と、招待・端末申請の通常SDKへ接続する。

import { createUserWithEmailAndPassword, updateProfile } from 'firebase/auth';
import type { StaffInvitationUiPort } from '../../app/staff-invitation-screen.ts';
import { isId, requireValue, SeatDomainError } from '../../domain/seats/validation.ts';
import { createAuthenticationUiPort } from './authentication-ui-port.ts';
import { createAuthorizationPort, createFirebaseInvitationAcceptance, verifyStaffInvitationForRegistration } from './authorization-port.ts';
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

    /** 受諾した本人で端末申請を行い、同じ端末の既存申請は再利用する。 */
    async requestDevice(performanceId) {
      const authorization = await createAuthorizationPort(principals, { environmentId, performanceId }, options);
      try {
        const status = await authorization.registration.status();
        if (status !== 'unregistered') return status;

        await authorization.registration.request(true);
        await authorization.registration.bindHuman();
        return 'pending';
      } finally {
        authorization.dispose();
      }
    },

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

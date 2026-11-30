// 招待受諾画面を既存の本人認証と、招待・端末申請の通常SDKへ接続する。

import { createUserWithEmailAndPassword } from 'firebase/auth';
import type { StaffInvitationUiPort } from '../../app/staff-invitation-screen.ts';
import { requireValue } from '../../domain/seats/validation.ts';
import { createAuthenticationUiPort } from './authentication-ui-port.ts';
import { createAuthorizationPort, createFirebaseInvitationAcceptance } from './authorization-port.ts';
import type { FirebasePrincipals } from './principals.ts';

/** 認可で取得できない招待に限り、本人の既存受諾結果を照会できるようにする。 */
function denied(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';

  return /permission[_ ]denied/i.test(`${code} ${error.message}`);
}

/** 公演の割当前から使用でき、招待受諾後に必要な端末申請だけを扱う。 */
export function createStaffInvitationUiPort(
  principals: FirebasePrincipals,
  environmentId: string,
  options: Parameters<typeof createAuthorizationPort>[2],
): StaffInvitationUiPort {
  let invitation: Awaited<ReturnType<typeof createFirebaseInvitationAcceptance>> | undefined;

  /** 確認済み本人の要求時まで、招待用DBの接続準備を始めない。 */
  async function invitationPort() {
    invitation ??= await createFirebaseInvitationAcceptance(principals, environmentId, options);
    return invitation;
  }

  return {
    authentication: createAuthenticationUiPort(principals),

    /** Firebase Authアカウントを作成し、公演の役割や端末は変更しない。 */
    async register(email, password) {
      await principals.humanAuth.authStateReady();
      requireValue(!principals.humanAuth.currentUser, 'ALREADY_SIGNED_IN');
      await createUserWithEmailAndPassword(principals.humanAuth, email.trim(), password);
    },

    /** 有効な招待を1件取得し、使用済みの場合は同じ本人の結果だけを照会する。 */
    async inspect(token) {
      const access = await invitationPort();
      try {
        const link = await access.open(token);
        if (link) return { kind: 'available', link };
      } catch (error) {
        if (!denied(error)) throw error;
      }

      const receipt = await access.receipt(token);
      requireValue(receipt, 'INVITATION_NOT_AVAILABLE');
      return { kind: 'accepted', receipt };
    },

    /** 受諾の状態とこの公演の役割を一括確定する。 */
    async accept(token, link) {
      return (await invitationPort()).accept(token, link);
    },

    /** 受諾した本人で端末申請を行い、同じ端末の既存申請は再利用する。 */
    async requestDevice(performanceId) {
      const authorization = await createAuthorizationPort(principals, { environmentId, performanceId }, options);
      try {
        const status = await authorization.registration.status();
        if (status !== 'unregistered') return status;

        await authorization.registration.request();
        await authorization.registration.bindHuman();
        return 'pending';
      } finally {
        authorization.dispose();
      }
    },
  };
}

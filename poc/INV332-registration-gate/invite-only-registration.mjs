// 承認済みの個別招待を使い、メール確認を省くスタッフ初回登録を検証する。

import { randomUUID } from 'node:crypto';

// 招待の照合と予約は、サーバー側の保存処理に任せる。
export function createInviteOnlyRegistration({ invitations, authentication, now }) {
  // フォーム表示に必要な可否だけを返す。
  async function canOpen(key) {
    if (typeof key !== 'string' || !key.trim()) return false;
    const invite = await invitations.read(key);
    return invite?.state === 'open' && invite.expiresAt > now();
  }

  // 入力を確認してから招待を予約し、予約したUIDでアカウントを作る。
  async function register(key, input) {
    if (typeof key !== 'string' || !key.trim()) return 'unavailable';
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    const name = typeof input?.displayName === 'string' ? input.displayName.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    if (!email) return 'invalid-email';
    if (!name) return 'invalid-display-name';
    if (password.length < 6 || password.length > 20 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      return 'invalid-password';
    }

    const uid = randomUUID();
    const reserved = await invitations.reserve(key, email, uid, now());
    if (!reserved) return 'unavailable';

    // 作成結果を受け取れなくても、予約を維持して別のUIDによる再作成を防ぐ。
    await authentication.createUnverifiedUser({ uid, email, password, displayName: name });
    return await invitations.completeReservation(key, uid) ? 'created' : 'pending';
  }

  // 応答を失った予約を管理処理で照合する。認証サービスへの作成要求は繰り返さない。
  async function reconcile(key) {
    const invite = await invitations.read(key);
    if (invite?.state !== 'registering') return false;

    const account = await authentication.findByUid(invite.uid);
    if (account?.email !== invite.email) return false;
    return invitations.completeReservation(key, invite.uid);
  }

  return { canOpen, register, reconcile };
}

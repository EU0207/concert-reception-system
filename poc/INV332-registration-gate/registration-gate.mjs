// 公演招待の有効性とメール受信確認をそろえてから、認証アカウント作成へ進める試作。

import { createHash, randomBytes } from 'node:crypto';

// 照合用に確認値をハッシュ化し、メールに含める原文と保存値を分離する。
function digest(verification) {
  return createHash('sha256').update(verification).digest('hex');
}

// 招待を知る利用者だけが、招待先への確認送信と登録確定を進められるようにする。
export function createRegistrationGate({ invitations, delivery, authentication, now }) {
  // 公演や宛先の詳細を返さず、初回登録フォームを表示できるか判定する。
  async function canOpen(invitationKey) {
    const invite = await invitations.read(invitationKey);
    return invite?.state === 'open' && invite.expiresAt > now();
  }

  // 招待先にだけ確認値を送る。送信前に失効したリンクからは開始できない。
  async function sendVerification(invitationKey) {
    const proof = randomBytes(32).toString('base64url');
    const invitation = await invitations.replaceVerification(invitationKey, digest(proof), now());
    if (!invitation) return false;

    await delivery.send(invitation.email, proof);
    return true;
  }

  // 招待と確認値の照合に成功した1件だけを、認証サービスの作成処理へ渡す。
  async function register(invitationKey, proof, password, displayName) {
    const name = typeof displayName === 'string' ? displayName.trim() : '';
    if (!name) return 'invalid-display-name';

    const claim = await invitations.claim(invitationKey, digest(proof), now());
    if (!claim) return 'unavailable';

    // 作成結果が不明でも、別の処理がその招待を使って作成し直せない状態を維持する。
    const uid = await authentication.createVerifiedUser(claim.email, password, name);
    await invitations.complete(invitationKey, uid);
    return 'created';
  }

  return { canOpen, sendVerification, register };
}

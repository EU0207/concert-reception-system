// 初回登録・公演参加で、招待が利用できない場合の次の操作を案内する。

const unavailable = 'この招待リンクは利用できません。期限切れ、取消し、または使用済みの可能性があります。管理者に連絡し、最新の招待リンクをご確認ください。';
const checkFailed = '招待を確認できませんでした。通信状態を確認して、もう一度お試しください。解決しない場合は、管理者に連絡してください。';

/** 招待の拒否と、通信などで結果を確認できなかった場合を区別する。 */
export function invitationFeedback(cause: unknown, checkRecipient = false): string | undefined {
  const message = cause instanceof Error ? cause.message : '';
  if (message === 'INVITATION_CHECK_FAILED') return checkFailed;
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
  // RTDBの単件取得は拒否をcodeなしのErrorとして返す場合がある。
  if (code !== 'PERMISSION_DENIED' && code !== 'permission-denied'
    && message !== 'INVITATION_NOT_AVAILABLE' && !/^permission[ _-]denied[.!]?$/i.test(message)) return undefined;

  return checkRecipient
    ? 'この招待リンクは利用できません。期限切れ、取消し、使用済み、またはログイン中のメールアドレスが招待先と異なる可能性があります。別のアカウントでログインしている場合は、招待されたメールアドレスでログインし直してください。解決しない場合は、管理者に連絡し、招待先と最新の招待リンクをご確認ください。'
    : unavailable;
}

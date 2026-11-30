// 公演IDやメールを含めず、QR受付スタッフ用の招待トークンだけをURL断片で渡す。

import { requireValue } from '../domain/seats/validation.ts';

const prefix = '#staff-invitation=';
const tokenFormat = /^[A-Za-z0-9_-]{43}$/;

/** 招待先と公演の情報を含めず、トークンだけをリンクの断片に設定する。 */
export function staffInvitationUrl(base: string, token: string): string {
  requireValue(tokenFormat.test(token), 'INVALID_STAFF_INVITATION_TOKEN');
  const url = new URL(base);
  url.search = '';
  url.hash = `${prefix}${token}`;

  return url.href;
}

/** 招待を読み取ったタブから秘密の断片を消し、画面へトークンだけを渡す。 */
export function takeStaffInvitationToken(url: URL, stripFragment: () => void): string | null {
  if (!url.hash.startsWith(prefix)) return null;

  const token = url.hash.slice(prefix.length);
  stripFragment();
  requireValue(tokenFormat.test(token), 'INVALID_STAFF_INVITATION_TOKEN');
  return token;
}

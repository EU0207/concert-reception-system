// 招待されたスタッフの本人登録・受諾と、この端末の承認申請を表示する。

import { createAuthenticationScreen } from './authentication-screen.ts';
import type { AuthenticationUiPort } from './authentication-screen.ts';
import { actionGroup, button, el, formError } from './dom.ts';
import type { HumanIdentity } from '../domain/authorization/types.ts';
import type { StaffInvitationLink, StaffInvitationReceipt } from '../adapters/firebase/staff-invitation-port.ts';

export type StaffInvitationState =
  | { kind: 'available'; link: StaffInvitationLink }
  | { kind: 'accepted'; receipt: StaffInvitationReceipt };

export interface StaffInvitationUiPort {
  authentication: AuthenticationUiPort;
  register(email: string, password: string): Promise<void>;
  inspect(token: string): Promise<StaffInvitationState>;
  accept(token: string, link: StaffInvitationLink): Promise<StaffInvitationReceipt>;
  requestDevice(performanceId: string): Promise<'pending' | 'approved'>;
}

/** 未確認の本人へ公演情報を出さず、受諾後にこの端末の申請だけを案内する。 */
export function createStaffInvitationScreen(port: StaffInvitationUiPort, token: string, openTestVerificationLink?: () => Promise<void>) {
  const root = el('section', 'stack staff-invitation-screen');
  const panel = el('section', 'panel stack');
  let identity: HumanIdentity | null = null;
  let invitation: StaffInvitationState | undefined;
  let device: 'pending' | 'approved' | undefined;
  let busy = false, disposed = false, version = 0, error = '';

  /** 本人が変わったときは以前の招待表示と応答を破棄する。 */
  function identityChanged(next: HumanIdentity | null) {
    if (disposed || (next?.uid === identity?.uid && next?.emailVerified === identity?.emailVerified
      && next?.provider === identity?.provider)) return;

    identity = next;
    version++;
    invitation = device = undefined;
    busy = false;
    error = '';
    render();
    if (next?.emailVerified && next.provider === 'password') void inspect();
  }

  /** 重複操作を防ぎ、同じ本人・同じ画面で受け取った結果だけを採用する。 */
  async function act<T>(work: () => Promise<T>, apply: (result: T) => void, failure: string) {
    if (busy || disposed || !identity?.emailVerified || identity.provider !== 'password') return;
    const current = ++version;
    busy = true;
    error = '';
    render();

    try {
      const result = await work();
      if (!disposed && current === version) apply(result);
    } catch {
      if (!disposed && current === version) error = failure;
    } finally {
      if (!disposed && current === version) { busy = false; render(); }
    }
  }

  /** メール確認後、本人が使える招待か確定済み結果を照会する。 */
  function inspect() {
    return act(() => port.inspect(token), (result) => { invitation = result; },
      '招待を確認できません。招待されたメールでログインしているか、最新のリンクかをご確認ください。');
  }

  /** 招待を明示的に受諾し、役割と同じ操作で確定した結果を表示する。 */
  function accept(link: StaffInvitationLink) {
    return act(() => port.accept(token, link), (receipt) => { invitation = { kind: 'accepted', receipt }; },
      '公演スタッフとして参加できませんでした。最新の招待と接続状態をご確認ください。');
  }

  /** 受諾した公演で、本人が今使っている端末の承認を申請する。 */
  function requestDevice(performanceId: string) {
    return act(() => port.requestDevice(performanceId), (result) => { device = result; },
      '端末の承認申請を確認できません。接続状態を確認して、もう一度お試しください。');
  }

  /** 本人の確認状態に合わせて、現在進められる操作と次の案内を出す。 */
  function render() {
    panel.replaceChildren();
    panel.hidden = !identity?.emailVerified || identity.provider !== 'password';
    panel.setAttribute('aria-busy', String(busy));
    if (panel.hidden) return;
    const actions = actionGroup();
    if (invitation?.kind === 'available') {
      const link = invitation.link;
      const role = link.role === 'temporary' ? '臨時管理者' : '一般受付担当者';
      const until = new Date(link.expiresAt).toLocaleString('ja-JP');
      panel.append(el('h2', '', '公演スタッフとして参加'), el('p', '', `この公演での役割は「${role}」です。`),
        el('p', 'muted', `招待リンクの有効期限は ${until} です。`));
      actions.append(button('公演スタッフとして参加する', () => { void accept(link); }));
    } else if (invitation?.kind === 'accepted') {
      const { performanceId } = invitation.receipt;
      panel.append(el('h2', '', '公演スタッフとして参加しました'));
      if (device === 'pending') {
        panel.append(el('p', 'notice', '端末の承認待ちです。'),
          el('p', '', '申請が承認されない場合は、管理者に直接連絡してください。'));
      } else if (device === 'approved') panel.append(el('p', 'notice', '端末承認済みです。公演の事前準備に進めます。'));
      else {
        const guidance = el('p', '', '続いて「この端末の承認を申請」を押してください。');
        guidance.append(el('br'), '管理者の承認後、この端末で公演の事前準備に進めます。');
        panel.append(el('h3', '', '端末の承認申請'), guidance);
        actions.append(button('この端末の承認を申請', () => { void requestDevice(performanceId); }));
      }
    } else {
      panel.append(el('h2', '', '招待の確認'));
      if (!busy) actions.append(button('招待をもう一度確認', () => { void inspect(); }, 'button secondary'));
    }

    if (busy) {
      const status = el('p', 'muted', '確認しています…');
      status.setAttribute('role', 'status');
      panel.append(status);
    }
    if (actions.childElementCount) panel.append(actions);
    if (error) {
      const feedback = formError('操作を確認してください');
      feedback.show(error);
      panel.append(feedback.element);
    }
    for (const action of actions.querySelectorAll('button')) action.disabled = busy;
  }

  const authentication = createAuthenticationScreen(port.authentication, false, {
    register: (email, password) => port.register(email, password),
    onIdentity: identityChanged,
    openTestVerificationLink,
  });
  root.append(el('h1', '', '公演スタッフの招待'), authentication.element, panel);
  render();

  /** 離脱時には平文の案内や入力を持ち越さず、途中の応答を無視する。 */
  function dispose() {
    disposed = true;
    version++;
    authentication.dispose();
    root.replaceChildren();
  }

  return { element: root, dispose };
}

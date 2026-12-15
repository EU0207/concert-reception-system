// 招待されたスタッフの本人登録・受諾と、この端末の承認申請を表示する。

import { createAuthenticationScreen } from './authentication-screen.ts';
import type { AuthenticationUiPort } from './authentication-screen.ts';
import { actionGroup, button, el, formError } from './dom.ts';
import { invitationFeedback } from './staff-invitation-feedback.ts';
import type { HumanIdentity } from '../domain/authorization/types.ts';
import type { StaffInvitationLink, StaffInvitationReceipt } from '../adapters/firebase/staff-invitation-port.ts';
import { SeatDomainError } from '../domain/seats/validation.ts';

export type StaffInvitationState =
  | { kind: 'available'; link: StaffInvitationLink; hasProfile: boolean }
  | { kind: 'accepted'; receipt: StaffInvitationReceipt };

type StaffDeviceState = 'pending' | 'approved' | 'stopped' | 'retired' | 'reapplicationAvailable'
  | 'participationSuspended' | 'participationUnavailable';

export interface StaffInvitationUiPort {
  authentication: AuthenticationUiPort;
  currentEmail(uid: string): string | null;
  register(token: string, email: string, password: string, displayName: string): Promise<void>;
  inspect(token: string): Promise<StaffInvitationState>;
  accept(token: string, link: StaffInvitationLink, displayName?: string): Promise<StaffInvitationReceipt>;
  resume(performanceId: string): Promise<StaffInvitationReceipt>;
  requestDevice(performanceId: string): Promise<StaffDeviceState>;
  reapplyDevice(performanceId: string): Promise<StaffDeviceState>;
  startDeputy?(receipt: StaffInvitationReceipt): Promise<void>;
}

/** 未確認の本人へ公演情報を出さず、受諾後にこの端末の申請だけを案内する。 */
export function createStaffInvitationScreen(
  port: StaffInvitationUiPort,
  entry: { token: string } | { performanceId: string },
  onParticipation?: (performanceId: string) => void,
) {
  const root = el('section', 'stack staff-invitation-screen');
  const panel = el('section', 'panel stack');
  let identity: HumanIdentity | null = null;
  let invitation: StaffInvitationState | undefined;
  let device: StaffDeviceState | undefined;
  let deputyReady = false;
  let busy = false, disposed = false, version = 0, error = '', displayName = '';

  /** 本人が変わったときは以前の招待表示と応答を破棄する。 */
  function identityChanged(next: HumanIdentity | null) {
    if (disposed || (next?.uid === identity?.uid && next?.provider === identity?.provider)) return;

    identity = next;
    displayName = next?.displayName ?? '';
    version++;
    invitation = device = undefined;
    deputyReady = false;
    busy = false;
    error = '';
    render();
    if (next?.provider === 'password') void inspect();
  }

  /** 重複操作を防ぎ、同じ本人・同じ画面で受け取った結果だけを採用する。 */
  async function act<T>(work: () => Promise<T>, apply: (result: T) => void, failure: string | ((cause: unknown) => string), checkRecipient = false) {
    if (busy || disposed || identity?.provider !== 'password') return;
    const current = ++version;
    busy = true;
    error = '';
    render();

    try {
      const result = await work();
      if (!disposed && current === version) apply(result);
    } catch (cause) {
      if (!disposed && current === version) {
        const fallback = typeof failure === 'function' ? failure(cause) : failure;
        error = checkRecipient ? invitationFeedback(cause, true) ?? fallback : fallback;
      }
    } finally {
      if (!disposed && current === version) { busy = false; render(); }
    }
  }

  /** ログイン後に、本人が使える有効な招待だけを照会する。 */
  function inspect() {
    if ('token' in entry) return act(() => port.inspect(entry.token), (result) => { invitation = result; },
      '招待を確認できませんでした。通信状態を確認して、もう一度お試しください。解決しない場合は、管理者に連絡してください。', true);

    return act(() => port.resume(entry.performanceId), (receipt) => { invitation = { kind: 'accepted', receipt }; },
      '参加状況を確認できません。この公演に参加したアカウントでログインしてください。');
  }

  /** 招待を明示的に受諾し、役割と同じ操作で確定した結果を表示する。 */
  async function accept(link: StaffInvitationLink) {
    if (!('token' in entry)) return;
    const token = entry.token;
    let joined: StaffInvitationReceipt | undefined;
    await act(() => port.accept(token, link, displayName), (receipt) => {
      joined = receipt;
      invitation = { kind: 'accepted', receipt };
      onParticipation?.(receipt.performanceId);
    },
      '公演スタッフとして参加できませんでした。最新の招待と接続状態をご確認ください。解決しない場合は、管理者に連絡してください。', true);
    if (joined && link.purpose === 'deputyAppointment' && identity?.uid === joined.humanUid) {
      await requestDevice(joined.performanceId);
    }
  }

  /** 受諾した公演で、本人が今使っている端末の承認を申請する。 */
  function requestDevice(performanceId: string) {
    return act(() => port.requestDevice(performanceId), (result) => { device = result; },
      '端末の承認申請を確認できません。接続状態を確認して、もう一度お試しください。');
  }

  /** 承認後に本人が選んだときだけ、追加準備と利用確定を進める。 */
  function startDeputy(receipt: StaffInvitationReceipt) {
    const start = port.startDeputy;
    if (!start) return;
    return act(() => start(receipt), () => { deputyReady = true; }, deputyStartError);
  }

  /** 再ログイン・任期開始・データ更新のいずれが必要かを案内する。 */
  function deputyStartError(cause: unknown) {
    const code = cause instanceof SeatDomainError ? cause.code : '';
    if (code === 'RECENT_AUTH_REQUIRED') return '本人確認の有効時間が過ぎました。ログインし直してから、もう一度お試しください。';
    if (code === 'DEPUTY_APPOINTMENT_NOT_STARTED') return '代理管理者の任期はまだ始まっていません。任期の開始後にお試しください。';
    if (code === 'ROLE_PREPARATION_CALENDAR_CHANGED') return '公演の暦が更新されました。もう一度押して、最新のデータで準備してください。';
    return '代理管理者として利用を開始できませんでした。解決しない場合は管理者に連絡してください。';
  }

  /** 本人の確認状態に合わせて、現在進められる操作と次の案内を出す。 */
  function render() {
    panel.replaceChildren();
    panel.hidden = identity?.provider !== 'password';
    panel.setAttribute('aria-busy', String(busy));
    if (panel.hidden) return;
    const actions = actionGroup();
    if (invitation?.kind === 'available') {
      const link = invitation.link;
      const role = link.role === 'temporary' ? '臨時運営担当者' : '一般受付担当者';
      const until = new Date(link.expiresAt).toLocaleString('ja-JP');
      panel.append(el('h2', '', '公演スタッフとして参加'), el('p', '', `この公演での役割は「${role}」です。`),
        el('p', 'muted', `招待リンクの有効期限は ${until} です。`));
      if (link.purpose === 'deputyCandidate') {
        panel.append(el('p', '', '代理管理者候補としての招待です。任命の案内は、公演スタッフとして参加した後に届きます。'));
      } else if (link.purpose === 'deputyAppointment' && link.appointmentStartsAt !== undefined && link.appointmentEndsAt !== undefined) {
        const start = new Date(link.appointmentStartsAt).toLocaleString('ja-JP');
        const end = new Date(link.appointmentEndsAt).toLocaleString('ja-JP');
        panel.append(el('h3', '', '代理管理者への任命'), el('p', '', link.performanceName),
          el('p', '', `任期 ${start} ～ ${end}`),
          el('p', '', '公演の準備や当日の管理操作を代行します。端末が承認され、追加準備を終えると利用できます。'));
      }
      if (!identity?.displayName && !invitation.hasProfile) {
        const label = el('label', 'seat-field', '表示名');
        const input = el('input');
        input.maxLength = 80;
        input.value = displayName;
        input.disabled = busy;
        input.addEventListener('input', () => { displayName = input.value; });
        label.append(input);
        panel.append(label, el('p', 'muted', '設定した表示名はシステムを利用する他の利用者にも共有されます。'));
      }
      const joinLabel = link.purpose === 'deputyAppointment' ? '任命を受け、端末の承認を申請する' : '公演スタッフとして参加する';
      actions.append(button(joinLabel, () => {
        if (!invitation || invitation.kind !== 'available') return;
        if (!displayName.trim() && !invitation.hasProfile) {
          error = '表示名を入力してください。';
          render();
          panel.querySelector('input')?.focus();
          return;
        }
        void accept(link);
      }));
    } else if (invitation?.kind === 'accepted') {
      const { performanceId } = invitation.receipt;
      const participationBlocked = device === 'participationSuspended' || device === 'participationUnavailable';
      panel.append(el('h2', '', participationBlocked ? 'この公演を利用できません' : '公演スタッフとして参加しました'));
      if (participationBlocked) {
        panel.append(el('p', 'notice', device === 'participationSuspended' ? 'この公演への参加が一時停止されています。'
          : 'この公演への参加が終了しています。再参加が必要な場合は、管理者に新しい招待を依頼してください。'));
        actions.append(button('参加状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else if (device === 'pending') {
        panel.append(el('p', 'notice', '端末の承認待ちです。'),
          el('p', '', 'しばらく待っても申請が承認されない場合は、管理者に直接連絡してください。'));
        actions.append(button('承認状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else if (device === 'approved') {
        if (deputyReady) panel.append(el('p', 'notice', 'この端末で代理管理者として利用できます。'));
        else if (invitation.receipt.deputyAppointment && port.startDeputy) {
          panel.append(el('p', 'notice', '端末承認済みです。準備ができたら、この端末で代理管理者の利用を開始してください。'));
          const receipt = invitation.receipt;
          actions.append(button('代理管理者として利用を開始', () => { void startDeputy(receipt); }));
        } else panel.append(el('p', 'notice', '端末承認済みです。公演の事前準備に進めます。'));
        actions.append(button('承認状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else if (device === 'stopped') {
        panel.append(el('p', 'notice', 'この端末は、この公演で停止されています。'),
          el('p', '', 'この端末を使うには、管理者に停止解除を依頼してください。'));
        actions.append(button('承認状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else if (device === 'reapplicationAvailable') {
        panel.append(el('p', 'notice', 'この端末の再申請が許可されています。'),
          el('p', '', '再申請のあと、管理者の再承認が必要です。'));
        actions.append(button('この端末を再申請', () => {
          void act(() => port.reapplyDevice(performanceId), (result) => { device = result; },
            '再申請できませんでした。「承認状況を確認」で状態を確認してください。解決しない場合は、管理者に連絡してください。');
        }), button('承認状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else if (device === 'retired') {
        panel.append(el('p', 'notice', 'この端末は、この公演で廃止されています。'),
          el('p', '', 'この端末を再び使う場合は、管理者に再申請の許可を依頼してください。'));
        actions.append(button('承認状況を確認', () => { void requestDevice(performanceId); }, 'button secondary'));
      } else {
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
    ...('token' in entry ? { register: (email: string, password: string, name: string) => port.register(entry.token, email, password, name) } : {}),
    currentEmail: port.currentEmail,
    onIdentity: identityChanged,
  });
  root.append(el('h1', '', 'token' in entry ? '公演スタッフの招待' : '公演スタッフの端末承認'), authentication.element, panel);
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

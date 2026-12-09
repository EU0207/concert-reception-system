// 公演の代表者・管理者が、この端末の初回登録を開始する画面を作る。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { actionGroup, button, el, formError } from './dom.ts';

type RegistrationConnection = Awaited<ReturnType<typeof createAuthorizationPort>>;

/** 登録の確認を利用者の操作時に行い、本人確認の後で同じ端末を承認する。 */
export function createInitialManagementDeviceScreen(
  connect: () => Promise<RegistrationConnection>,
  reauthenticate: () => Promise<void>,
) {
  const element = el('section', 'stack');
  const feedback = formError('この端末の登録を確認してください');
  const status = el('p', '', 'この公演で利用する、本人の最初の端末を登録できます。');
  status.setAttribute('role', 'status');
  let connection: RegistrationConnection | undefined;
  let disposed = false;
  let verificationAttempt = 0;

  /** 選択公演の接続を使い回し、既に承認済みの端末はその状態だけを表示する。 */
  async function checkRegistration() {
    check.disabled = true;
    feedback.show('');
    try {
      if (!connection) {
        const current = await connect();
        if (disposed) {
          current.dispose();
          return;
        }
        connection = current;
      }
      const registered = await connection.registration.status();
      if (disposed) return;
      if (registered === 'approved') {
        showRegistered();
        return;
      }
      if (registered === 'retired' || registered === 'stopped') {
        feedback.show(registered === 'retired'
          ? 'この端末は、この公演で廃止されています。利用できる別の管理端末から公演を開いてください。'
          : 'この端末は、この公演で停止されています。別の管理端末から停止を解除してください。');
        return;
      }

      status.textContent = '登録を進めると、Googleの本人確認画面が開きます。';
      check.hidden = true;
      register.hidden = false;
      register.focus();
    } catch {
      if (!disposed) feedback.show('この端末の状態を確認できませんでした。通信とログイン中のアカウントを確認してください。');
    } finally {
      check.disabled = false;
    }
  }

  /** 承認の完了を表示し、受付データの準備は別の操作として示す。 */
  function showRegistered() {
    status.textContent = 'この端末は、この公演で使う端末として登録済みです。';
    check.hidden = register.hidden = true;
  }

  /** 承認に必要な本人確認を操作のたびに行い、完了後にだけ申請と承認を実行する。 */
  async function registerCurrentDevice() {
    if (!connection || register.disabled || disposed) return;
    const attempt = ++verificationAttempt;
    register.disabled = true;
    cancel.hidden = false;
    feedback.show('');
    try {
      await reauthenticate();
    } catch {
      if (!disposed && attempt === verificationAttempt) cancelVerification();
      return;
    }
    if (disposed || attempt !== verificationAttempt) return;
    cancel.hidden = true;
    status.textContent = 'この端末を登録しています。';

    try {
      const registration = connection.registration;
      await registration.request();
      if (disposed) return;
      await registration.bindHuman();
      if (disposed) return;
      await registration.approveInitialManagementDevice();
      if (!disposed) showRegistered();
    } catch {
      if (!disposed) {
        feedback.show('登録を完了できませんでした。登録状況を確認してください。2台目以降は登録済みの端末から追加します。');
        status.textContent = 'この端末の登録状況を確認できます。';
        register.hidden = true;
        check.hidden = false;
      }
    } finally {
      register.disabled = false;
    }
  }

  /** 中止した本人確認から後で結果が戻っても端末登録に使わない。 */
  function cancelVerification() {
    verificationAttempt++;
    cancel.hidden = true;
    register.disabled = false;
    feedback.show('本人確認が完了しませんでした。この画面からやり直せます。');
    register.focus();
  }

  const check = button('この端末の登録状況を確認', () => { void checkRegistration(); }, 'button secondary');
  const register = button('本人確認してこの端末を登録', () => { void registerCurrentDevice(); });
  const cancel = button('本人確認を中止', cancelVerification, 'button secondary');
  register.hidden = cancel.hidden = true;
  element.append(el('h2', '', 'この公演で使う端末'), status, feedback.element, actionGroup(check, register, cancel));

  /** 別画面へ移った後に古い登録接続を使わないよう破棄する。 */
  function dispose() {
    disposed = true;
    connection?.dispose();
  }

  return { element, dispose };
}

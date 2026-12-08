// 本人認証の入力・確認画面を組み立てる。公演の業務認可や端末準備の代わりにはしない。

import { button, el, formError } from './dom.ts';
import { invitationFeedback } from './staff-invitation-feedback.ts';
import type { HumanIdentity } from '../domain/authorization/types.ts';

export interface AuthenticationUiPort {
  identity(): Promise<HumanIdentity | null>;
  google(): Promise<void>;
  password(email: string, password: string): Promise<void>;
  verification(): Promise<void>;
  refresh(): Promise<void>;
  resetPassword(email: string): Promise<void>;
  reauthenticate(password?: string): Promise<void>;
  signOut(): Promise<void>;
  onChange(listener: () => void): () => void;
}

/** 招待画面が既存のメール認証に初回登録を加え、本人確認を受け取る契約。 */
interface InvitationAuthentication {
  register?(email: string, password: string, displayName: string): Promise<void>;
  currentEmail(uid: string): string | null;
  onIdentity(identity: HumanIdentity | null): void;
}

type InvitationEntry = 'register' | 'login';
type LoginMethod = 'email' | 'google';

/** 資格情報を表示・保存せず、利用者が対処できる認証エラーだけを返す。 */
function errorMessage(error: unknown, method?: LoginMethod): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(code)) return 'ログインをキャンセルしました。';
  if (code === 'auth/popup-blocked') return 'ポップアップを許可して、もう一度お試しください。';
  if (code === 'auth/network-request-failed') return '接続を確認して、もう一度お試しください。';
  if (code === 'auth/too-many-requests') return 'しばらく待ってから、もう一度お試しください。';
  if (method === 'email' && ['auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/user-not-found',
    'auth/wrong-password', 'auth/user-disabled', 'auth/invalid-email'].includes(code)) {
    return 'メールアドレスとパスワードを確認して、もう一度お試しください。';
  }
  return '本人確認ができませんでした。入力内容や接続を確認して、もう一度お試しください。';
}

/** 承認済みのパスワード条件で、不足しているものだけを返す。 */
function passwordError(value: string): string {
  const missing: string[] = [];
  if (value.length < 6 || value.length > 20) missing.push('6～20文字にしてください');
  if (!/[A-Za-z]/.test(value)) missing.push('半角英字を含めてください');
  if (!/[0-9]/.test(value)) missing.push('数字を含めてください');
  return missing.join('。');
}

/** 認証操作の重複と古い応答を防ぎ、入力画面と本人確認状態を表示する。 */
export function createAuthenticationScreen(
  port: AuthenticationUiPort, preview = false, invitation?: InvitationAuthentication,
  options?: { onIdentity(identity: HumanIdentity | null): void; acceptUnverifiedPassword?: boolean },
) {
  const root = el('section', 'panel authentication-screen');
  let identity: HumanIdentity | null = null, initialized = false, busy = false, disposed = false, version = 0;
  let email = '', password = '', displayName = '', reauth = false, error = '', notice = '';
  let invitationEntry: InvitationEntry | undefined;
  let failedLogin: LoginMethod | undefined;
  let inputError: { field: 'email' | 'password' | 'text'; reason: string } | undefined;

  /** メールとパスワードをDOMの値として入力し、HTML属性や保存先へ書き出さない。 */
  function field(label: string, type: 'email' | 'password' | 'text', value: string, update: (value: string) => void) {
    const wrapper = el('label', 'seat-field', label), input = el('input');
    input.type = type;
    input.value = value;
    input.disabled = busy;
    input.setAttribute('autocomplete', type === 'password'
      ? (invitationEntry === 'register' && !identity ? 'new-password' : 'current-password')
      : type === 'email' ? 'username' : 'nickname');
    input.maxLength = type === 'password' ? 20 : type === 'text' ? 80 : 254;
    const validation = formError(`${label}を確認してください`);
    if (inputError?.field === type) validation.show(inputError.reason, [input]);
    input.addEventListener('input', () => {
      update(input.value);
      if (inputError?.field === type) inputError = undefined;
      validation.show('');
    });
    wrapper.append(input);
    const fragment = document.createDocumentFragment();
    fragment.append(wrapper, validation.element);
    return fragment;
  }

  /** 入力欄に案内を表示し、修正する欄へフォーカスを移す。 */
  function showInputError(field: 'email' | 'password' | 'text', reason: string) {
    error = notice = '';
    failedLogin = undefined;
    inputError = { field, reason };
    render();
    root.querySelector<HTMLInputElement>(`input[type="${field}"]`)?.focus();
    return false;
  }

  /** 入力条件の不足だけを表示し、利用者の入力値をメッセージへ含めない。 */
  function validate(needsPassword: boolean): boolean {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return showInputError('email', 'メールアドレスを正しい形式で入力してください。');
    }
    const missing = needsPassword ? passwordError(password) : '';
    return missing ? showInputError('password', `${missing}。`) : true;
  }

  /** 処理中は操作を止め、完了後の現在の本人だけを表示する。 */
  async function act(action: () => Promise<void>, success = '', method?: LoginMethod) {
    if (busy || disposed) return;
    const current = ++version;
    busy = true; error = notice = ''; password = ''; inputError = undefined; failedLogin = undefined;
    render();
    try {
      await action();
      const result = await port.identity();
      if (disposed || current !== version) return;
      identity = result;
      invitation?.onIdentity(identity);
      options?.onIdentity(identity);
      notice = success;
      reauth = false;
    } catch (cause) {
      if (!disposed && current === version) {
        error = invitationFeedback(cause) ?? errorMessage(cause, method);
        failedLogin = method;
      }
    } finally {
      if (!disposed && current === version) {
        busy = false;
        render();
        if (failedLogin) root.querySelector<HTMLElement>('[data-login-feedback]')?.focus();
      }
    }
  }

  /** 本人認証の状態だけを復元し、未確認でも業務画面を開かない。 */
  async function refreshState() {
    if (busy || disposed) return;
    const current = ++version;
    try {
      const result = await port.identity();
      if (!disposed && current === version) {
        identity = result; initialized = true; reauth = false; inputError = undefined;
        invitation?.onIdentity(identity);
        options?.onIdentity(identity);
        render();
      }
    } catch {
      if (!disposed && current === version) { initialized = true; error = '本人の状態を確認できません。接続を確認して、もう一度お試しください。'; render(); }
    }
  }

  /** 招待の入口を切り替え、パスワードと直前のエラーを次のフォームへ持ち越さない。 */
  function chooseInvitationEntry(entry?: InvitationEntry) {
    invitationEntry = entry;
    password = error = notice = '';
    inputError = undefined;
    failedLogin = undefined;
    render();
    root.querySelector('h2')?.focus();
  }

  /** ログイン全体の失敗を、実行したボタンの近くで案内する。 */
  function loginFeedback() {
    const feedback = formError('ログインできませんでした');
    feedback.element.tabIndex = -1;
    feedback.element.dataset.loginFeedback = '';
    feedback.show(error);
    return feedback.element;
  }

  /** 選択した手続きの入力欄と送信ボタンだけを表示する。 */
  function renderEmailForm(actions: HTMLDivElement, registration: InvitationAuthentication['register'] | undefined) {
    const form = el('form', 'authentication-form');
    form.noValidate = true;
    form.append(field('メールアドレス', 'email', email, (value) => { email = value; }),
      field('パスワード', 'password', password, (value) => { password = value; }),
      el('p', 'muted', '半角英字と数字を含む6～20文字'));
    if (registration) form.append(field('表示名', 'text', displayName, (value) => { displayName = value; }),
      el('p', 'muted', '設定した表示名はシステムを利用する他の利用者にも共有されます。'));
    const submit = button(registration ? '初回登録' : 'メールでログイン', () => {});
    submit.type = 'submit';
    actions.append(submit);
    if (!registration) actions.append(button('パスワードを忘れた場合', () => {
      if (!validate(false)) return;
      const address = email;
      void act(() => port.resetPassword(address), '該当するアカウントがある場合、再設定メールを送信しました。メールをご確認ください。');
    }, 'button secondary'));
    if (invitation?.register) actions.append(button('戻る', () => chooseInvitationEntry(), 'button secondary'));
    if (failedLogin === 'email' && error) form.append(loginFeedback());
    form.append(actions);
    if (registration && error) {
      const feedback = formError('登録を確認してください');
      feedback.show(error);
      form.append(feedback.element);
    }
    root.append(form);

    // Enterキーでも、選択した手続きだけを実行する。
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!validate(true)) return;
      const address = email, credential = password;
      if (registration) {
        const name = displayName.trim();
        if (!name) { showInputError('text', '表示名を入力してください。'); return; }
        void act(() => registration(address, credential, name), 'アカウントを作成しました。');
      } else {
        void act(() => port.password(address, credential), '', 'email');
      }
    });
  }

  /** 状態に応じて認証・メール確認・再認証のフォームを表示する。 */
  function render() {
    if (disposed) return;
    root.setAttribute('aria-busy', String(busy || !initialized));
    const registration = invitationEntry === 'register' ? invitation?.register : undefined;
    let title = 'ログインと本人確認';
    if (!identity && invitation?.register) {
      if (invitationEntry === 'register') title = '初回登録';
      else if (invitationEntry === 'login') title = 'メールでログイン';
      else title = '招待の手続きを選ぶ';
    }
    const heading = el('h2', '', title);
    heading.tabIndex = -1;
    root.replaceChildren(heading);
    if (preview) root.append(el('p', 'notice', '画面確認用の見本です。実際のGoogleログインやメール送信は行いません。'));
    const status = el('p', 'muted', busy || !initialized ? '確認しています…' : notice);
    if (error && !failedLogin && (!registration || identity)) {
      const alert = el('p', 'field-error', error);
      alert.setAttribute('role', 'alert');
      root.append(alert);
    }
    status.setAttribute('role', 'status');
    root.append(status);
    const actions = el('div', 'authentication-actions');
    if (!identity && invitation?.register && !invitationEntry) {
      actions.append(button('初めて利用する方', () => chooseInvitationEntry('register')),
        button('アカウントをお持ちの方', () => chooseInvitationEntry('login'), 'button secondary'));
      root.append(actions);
    } else if (!identity) {
      if (invitation) root.append(el('p', '', invitation.register
        ? '招待されたメールアドレスを入力してください。' : 'この公演に参加したメールアドレスを入力してください。'));
      else {
        const google = button('Googleでログイン', () => { void act(() => port.google(), '', 'google'); });
        root.append(el('p', '', '代表者・管理者はGoogleでログインします。スタッフ登録済みの方は、登録したメールアドレスとパスワードを使用できます。'), google);
        if (failedLogin === 'google' && error) root.append(loginFeedback());
      }
      renderEmailForm(actions, registration);
    } else {
      const needsVerification = !identity.emailVerified && (identity.provider !== 'password' || (!invitation && !options?.acceptUnverifiedPassword));
      root.append(el('p', 'pill', needsVerification ? 'メール確認が必要です'
        : preview ? '見本：本人認証後の表示' : invitation ? 'ログイン済み' : '本人認証済み'));
      const signedInEmail = identity.provider === 'password' ? invitation?.currentEmail(identity.uid) : null;
      if (signedInEmail) root.append(el('p', 'muted', `ログイン中のメールアドレス：${signedInEmail}`));
      if (needsVerification) {
        root.append(el('p', '', '確認メールのリンクを開いた後、「確認状況を更新」を押してください。'));
        actions.append(button('確認メールを再送', () => {
          void act(() => port.verification(), '確認メールを送信しました。');
        }, 'button secondary'));
        actions.append(button('確認状況を更新', () => { void act(() => port.refresh()); }, 'button secondary'));
      } else if (!invitation) {
        root.append(el('p', '', '公演の権限と端末準備は未確認です。本人認証だけでは業務操作を開始できません。'));
        if (reauth) {
          if (identity.provider === 'password') root.append(
            field('本人確認用パスワード', 'password', password, (value) => { password = value; }),
            el('p', 'muted', '半角英字と数字を含む6～20文字'),
          );
          actions.append(button('本人確認する', () => {
            const missing = identity?.provider === 'password' ? passwordError(password) : '';
            if (missing) { showInputError('password', `${missing}。`); return; }
            const credential = password;
            void act(() => port.reauthenticate(credential), '本人確認を更新しました。');
          }));
          actions.append(button('戻る', () => { reauth = false; password = ''; error = ''; inputError = undefined; render(); }, 'button secondary'));
        } else actions.append(button('本人確認をやり直す', () => { reauth = true; notice = error = ''; render(); }, 'button secondary'));
      } else if (identity.provider !== 'password') root.append(el('p', '', 'メールとパスワードでログインし直してください。'));
      actions.append(button('ログアウト', () => {
        void act(async () => { await port.signOut(); invitationEntry = undefined; displayName = ''; }, 'ログアウトしました。端末に保存したデータは保持しています。');
      }, 'button secondary'));
      root.append(actions);
    }
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button,input')) control.disabled = busy || !initialized;
  }

  /** 画面終了後は資格を消さず、購読と平文入力だけを破棄する。 */
  function dispose() { disposed = true; version++; password = email = displayName = ''; unsubscribe(); root.replaceChildren(); }

  render();
  const unsubscribe = port.onChange(() => { if (!busy) void refreshState(); });
  void refreshState();
  return { element: root, dispose };
}

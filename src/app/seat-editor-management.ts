// 現在の本人・端末・公演の認可を確認してから座席編集を開き、失効時は表示をロックする。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { requireValue } from '../domain/seats/validation.ts';
import { AuthorizationController } from '../security/authorization-controller.ts';
import { actionGroup, button, el } from './dom.ts';
import { createAuthenticationScreen } from './authentication-screen.ts';
import type { AuthenticationUiPort } from './authentication-screen.ts';
import { NavigationGate } from './navigation.ts';
import type { EditorSession, LeaveChoice } from './navigation.ts';
import { openSeatEditor } from './seat-editor.ts';

type Authorization = Awaited<ReturnType<typeof createAuthorizationPort>>;

/** 公演の認可と座席編集を接続し、画面を離れるときに購読を解放する。 */
export function createSeatEditorManagement(
  authorization: Authorization,
  appVersion: string,
  confirmLeave: () => Promise<LeaveChoice>,
) {
  const element = el('section', 'stack');
  let editor: EditorSession | undefined;
  let opening = false;
  let disposed = false;

  /** 認可を失った編集画面と、そこから開いたダイアログの平文表示を閉じる。 */
  function clearEditor() {
    if (element.isConnected && element.querySelector('.seat-editor-panel')) {
      for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
    }
    editor = undefined;
    element.replaceChildren();
  }

  /** 端末データを保持し、現在認可を確認し直せる案内を出す。 */
  function lock(message: string) {
    if (disposed || !element.isConnected) return;
    clearEditor();
    const retry = button('もう一度確認する', () => { void open(); }, 'button secondary');
    element.append(el('p', 'notice', message), retry);
  }

  const controller = new AuthorizationController(authorization, appVersion, (reason) => {
    if (reason === 'recheck' || opening) return;
    lock(reason === 'network' ? '通信が途切れました。接続を確認してから開き直してください。'
      : '本人・端末または権限の状態が変わりました。座席編集を開き直してください。');
  });

  /** 同じ本人・準備済み端末の現在認可で、準備中の公演の座席を開く。 */
  async function open() {
    if (opening || disposed || !element.isConnected) return;
    opening = true;
    element.replaceChildren(el('p', '', 'この端末で座席編集を利用できるか確認しています。'));

    try {
      const current = await controller.reconnect();
      const assertAuthorized = controller.access('editSeatLayout');
      requireValue(current.state === 'preparing', 'SEAT_EDITOR_PREPARATION_REQUIRED');
      const scope = { environmentId: current.environmentId, performanceId: current.performanceId };
      const binding = { ...scope, humanUid: current.role.humanUid, deviceUid: current.deviceAuthUid,
        storageEpoch: current.device.storageEpoch };
      const shared = authorization.sharedSeats;
      const basis = await shared.initialPublication.basisForEditor();
      assertAuthorized();
      if (disposed || !element.isConnected) return;
      const panel = el('div', 'seat-editor-panel seat-editor-page');
      element.replaceChildren(panel);

      editor = await openSeatEditor(panel, scope, confirmLeave, {
        binding, basis, roleRevision: current.role.revision,
        preparedRoleRevision: current.device.preparedRoleRevision, imageHeads: {},
        transport: shared.initialPublication.transport,
        ...(basis ? { sharing: { basis, transport: shared.transport, receiver: shared } } : {}),
        assertAuthorized,
        readImageHeads: authorization.images.readHeads,
      });
      assertAuthorized();
    } catch {
      lock('座席編集を開けませんでした。ログイン中のアカウントと、この公演の権限・端末準備を確認してください。');
    } finally {
      opening = false;
    }
  }

  /** 画面終了時に認可の監視と平文表示を解放する。 */
  function dispose() {
    disposed = true;
    controller.dispose();
    clearEditor();
  }

  /** 認可の失効をまたいで古い編集セッションを受け取らない。 */
  const getEditor = () => editor;

  return { element, open, dispose, getEditor };
}

/** 選択済み公演に対し、通常のログインと承認済み管理端末の座席編集を順に接続する。 */
export function createSeatEditorEntry(
  authentication: AuthenticationUiPort,
  connect: () => Promise<Authorization>,
  appVersion: string,
  confirmLeave: () => Promise<LeaveChoice>,
) {
  const element = el('section', 'stack');
  const content = el('div', 'stack');
  const gate = new NavigationGate();
  let authorization: Authorization | undefined;
  let management: ReturnType<typeof createSeatEditorManagement> | undefined;
  let uid: string | undefined;
  let version = 0;
  let opening = false;

  /** 開いていた業務画面を閉じ、古い本人の接続を破棄する。 */
  function close() {
    version++;
    opening = false;
    management?.dispose();
    management = undefined;
    authorization?.dispose();
    authorization = undefined;
    login.element.hidden = false;
    openButton.hidden = !uid;
    openButton.disabled = false;
    content.replaceChildren();
  }

  /** 現在の本人だけを選んだ公演の認可窓口へ引き渡す。 */
  async function open() {
    if (!uid || opening || !element.isConnected) return;
    const request = ++version;
    opening = true;
    openButton.disabled = true;
    try {
      const next = await connect();
      if (request !== version || !element.isConnected) {
        next.dispose();
        return;
      }
      authorization = next;
      management = createSeatEditorManagement(next, appVersion, confirmLeave);
      login.element.hidden = true;
      openButton.hidden = true;
      content.replaceChildren(actionGroup(button('ログイン画面に戻る', () => { void leave(); }, 'button secondary')), management.element);
      await management.open();
    } catch {
      if (request === version) content.replaceChildren(el('p', 'notice', '公演に接続できませんでした。通信状態とログイン中のアカウントを確認してください。'));
    } finally {
      if (request === version) {
        opening = false;
        openButton.disabled = false;
      }
    }
  }

  /** 編集中なら普段の離脱確認を通してから、ログインの表示へ戻る。 */
  async function leave() {
    gate.editor = management?.getEditor();
    if (await gate.leave(confirmLeave)) close();
  }

  const openButton = button('座席編集を開く', () => { void open(); });
  openButton.hidden = true;
  const login = createAuthenticationScreen(authentication, false, undefined, {
    acceptUnverifiedPassword: true,
    onIdentity(identity) {
      const next = identity && (identity.provider === 'password' || identity.emailVerified) ? identity.uid : undefined;
      if (uid === next) return;
      uid = next;
      close();
    },
  });
  element.append(login.element, openButton, content);

  /** 公演から離れるときに本人画面と認可接続を解放する。 */
  function dispose() {
    close();
    login.dispose();
    element.replaceChildren();
  }

  return { element, dispose };
}

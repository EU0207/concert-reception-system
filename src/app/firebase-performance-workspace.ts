// 担当公演の準備画面と、スタッフの招待・参加を通常の認証と認可へ接続する。

import { createAuthenticationUiPort } from '../adapters/firebase/authentication-ui-port.ts';
import { createAuthorizationPort, createFirebasePerformanceDirectory } from '../adapters/firebase/authorization-port.ts';
import { createStaffInvitationUiPort } from '../adapters/firebase/staff-invitation-ui-port.ts';
import { authorizeOnline } from '../domain/authorization/policy.ts';
import type { FirebasePrincipals } from '../adapters/firebase/principals.ts';
import type { PerformanceSummary } from '../domain/authorization/performance-directory.ts';
import { isId } from '../domain/seats/validation.ts';
import { createAssignmentTicketScreen } from './assignment-ticket-screen.ts';
import { createAuthenticationScreen } from './authentication-screen.ts';
import { APP_VERSION } from './config.ts';
import { actionGroup, button, el, formError } from './dom.ts';
import { createInitialManagementDeviceScreen } from './initial-management-device-screen.ts';
import type { EditorSession, LeaveChoice } from './navigation.ts';
import { openPerformanceCreation } from './performance-creation-screen.ts';
import { createSeatEditorManagement } from './seat-editor-management.ts';
import { createStaffInvitationManagement } from './staff-invitation-management.ts';
import { createStaffInvitationScreen } from './staff-invitation-screen.ts';

interface View {
  routeLink(label: string, route: string, className?: string): HTMLAnchorElement;
  confirmLeave(): Promise<LeaveChoice>;
  navigate(route: string): Promise<void>;
  rememberStaffParticipation(performanceId: string): void;
  setEditor(editor: EditorSession | undefined): void;
}

/** 選択公演ごとの認可接続と、同じ本人の公演一覧の再利用を管理する。 */
export function createFirebasePerformanceWorkspace(
  principals: FirebasePrincipals, environmentId: string, emulatorDatabasePort: number, view: View,
) {
  const authentication = createAuthenticationUiPort(principals);
  const options = { emulatorDatabasePort };
  let version = 0;
  let observedUid = principals.humanAuth.currentUser?.uid;
  let activePage: { host: HTMLElement; route: string } | undefined;
  let directoryUid: string | undefined;
  let directory: Promise<(PerformanceSummary & { performanceId: string })[]> | undefined;
  let login: ReturnType<typeof createAuthenticationScreen> | undefined;
  let authorization: Awaited<ReturnType<typeof createAuthorizationPort>> | undefined;
  let management: ReturnType<typeof createSeatEditorManagement> | undefined;
  let creation: HTMLDialogElement | undefined;
  let staffScreen: { dispose(): void } | undefined;
  let assignmentScreen: ReturnType<typeof createAssignmentTicketScreen> | undefined;
  let initialDevice: ReturnType<typeof createInitialManagementDeviceScreen> | undefined;

  /** 離れた画面の処理・認可が後から反映されないよう接続を閉じる。 */
  function disposePage() {
    version++;
    activePage = undefined;
    creation?.close();
    creation = undefined;
    assignmentScreen?.dispose();
    assignmentScreen=undefined;
    staffScreen?.dispose();
    staffScreen = undefined;
    initialDevice?.dispose();
    initialDevice = undefined;
    login?.dispose();
    login = undefined;
    management?.dispose();
    management = undefined;
    authorization?.dispose();
    authorization = undefined;
    view.setEditor(undefined);
  }

  /** 公演ごとの読取りを発生させず、本人の一覧を一括取得する。 */
  async function loadDirectory(uid: string) {
    if (!directory || directoryUid !== uid) {
      directoryUid = uid;
      directory = createFirebasePerformanceDirectory(principals, environmentId, options)
        .then(async (port) => (await port.list()).performances);
    }
    const current = directory;
    try {
      return await current;
    } catch (error) {
      if (directory === current) directory = undefined;
      throw error;
    }
  }

  /** ログイン・担当公演の一覧・選択公演の各画面を、同じ認可経路で表示する。 */
  async function render(host: HTMLElement, route: string, staffToken?: string) {
    disposePage();
    const participation = /^\/staff-participation\/([^/]+)$/.exec(route);
    if (route === '/staff-invitation' || participation) {
      document.title = '公演スタッフの招待 | コンサート受付';
      const performanceId = participation?.[1];
      const entry = staffToken ? { token: staffToken } : isId(performanceId) ? { performanceId } : undefined;
      const back = view.routeLink('← 公演一覧へ', '/events', 'back-link');
      if (entry) {
        const port = createStaffInvitationUiPort(principals, environmentId, options);
        const screen = createStaffInvitationScreen(port, entry, view.rememberStaffParticipation);
        staffScreen = screen;
        host.replaceChildren(back, screen.element);
      } else {
        const feedback = formError('招待リンクを確認してください');
        feedback.show('管理者から届いた最新の招待リンクを開いてください。');
        host.replaceChildren(back, feedback.element);
      }
      return;
    }

    activePage = { host, route };
    document.title = '公演一覧 | コンサート受付';
    const request = version;
    const body = el('section', 'stack');
    host.replaceChildren(body);
    body.append(el('p', '', '現在のログイン状態を確認しています。'));
    /** 古い画面と本人が変わった後の応答を破棄する。 */
    const isCurrent = () => request === version && body.isConnected;
    /** 操作の近くに再試行できる案内を表示する。 */
    function failure(message: string) {
      const feedback = formError('公演の状態を確認してください');
      feedback.show(message);
      body.replaceChildren(feedback.element, actionGroup(
        button('もう一度確認する', () => { directory = undefined; void render(host, route); }, 'button secondary'),
        button('ログアウト', () => { void signOut(); }, 'button secondary'),
      ));
    }
    /** 保存済みのデータを保持して本人のログインを終了する。 */
    async function signOut() {
      try {
        await authentication.signOut();
        if (!isCurrent()) return;
        directory = undefined;
        directoryUid = undefined;
        void render(host, route);
      } catch {
        if (isCurrent()) failure('ログアウトできませんでした。もう一度お試しください。');
      }
    }

    try {
      const identity = await authentication.identity();
      if (!isCurrent()) return;
      if (!identity || identity.provider !== 'google.com' || !identity.emailVerified) {
        directory = undefined;
        directoryUid = undefined;
        login = createAuthenticationScreen(authentication, false, undefined, {
          onIdentity(next) {
            if (next?.provider === 'google.com' && next.emailVerified && isCurrent()) void render(host, route);
          },
        });
        body.replaceChildren(el('h1', '', '公演一覧'), login.element);
        return;
      }

      const uid = identity.uid;
      if (principals.humanAuth.currentUser?.uid !== uid) return;
      observedUid = uid;
      const rows = await loadDirectory(uid);
      if (!isCurrent() || principals.humanAuth.currentUser?.uid !== uid) return;
      const [, , performanceId, screen] = route.split('/');
      /** 最新の作成資格は保存窓口に委ね、確定結果だけを表示済みの一覧へ加える。 */
      function startCreation() {
        if (!isCurrent() || principals.humanAuth.currentUser?.uid !== uid) return;
        creation = openPerformanceCreation({
          async create(performanceId, input) {
            const port = await createFirebasePerformanceDirectory(principals, environmentId, options);
            if (!isCurrent() || principals.humanAuth.currentUser?.uid !== uid) throw Error('PERFORMANCE_PAGE_CHANGED');
            return port.create(performanceId, input);
          },
        }, environmentId, (created) => {
          if (!isCurrent() || principals.humanAuth.currentUser?.uid !== uid) return;
          directory = Promise.resolve([...rows.filter(row => row.performanceId !== created.performanceId), created]);
          void view.navigate('/events/' + created.performanceId);
        });
      }

      if (route === '/events') {
        const list = el('div', 'event-list');
        for (const row of rows.filter((row) => isId(row.performanceId))) {
          const card = view.routeLink('', '/events/' + row.performanceId, 'event-card');
          card.append(el('div', 'event-details'), el('span', 'card-arrow', '→'));
          card.firstElementChild?.append(el('h2', '', row.name), el('p', '', row.performanceDate + ' ／ ' + row.venueName));
          list.append(card);
        }
        body.replaceChildren(el('h1', '', '公演一覧'), actionGroup(
          button('新しい公演を作成', startCreation),
          button('最新の公演を確認', () => { directory = undefined; void render(host, route); }, 'button secondary'),
          button('ログアウト', () => { void signOut(); }, 'button secondary'),
        ), list.childElementCount ? list : el('p', '', '担当する公演はありません。'));
        return;
      }

      const row = rows.find((candidate) => candidate.performanceId === performanceId);
      if (!row || !isId(performanceId) || ![undefined, 'seats', 'staff-invitations', 'assignments', 'ticket-output'].includes(screen) ||
        route !== '/events/' + performanceId + (screen ? '/' + screen : '')) {
        body.replaceChildren(view.routeLink('← 公演一覧へ', '/events', 'back-link'),
          el('p', 'notice', '担当する公演を公演一覧から選んでください。'));
        return;
      }

      document.title = row.name + ' | コンサート受付';
      body.replaceChildren(view.routeLink('← 公演一覧へ', '/events', 'back-link'), el('h1', '', row.name),
        el('p', '', row.performanceDate + ' ／ ' + row.venueName));
      const scope = { environmentId, performanceId };
      if (!screen) {
        initialDevice = createInitialManagementDeviceScreen(
          () => createAuthorizationPort(principals, scope, options),
          () => authentication.reauthenticate(),
        );
        body.append(initialDevice.element, actionGroup(
          view.routeLink('座席編集を開く', '/events/' + performanceId + '/seats', 'button'),
          view.routeLink('お客様の席を割り当てる', '/events/' + performanceId + '/assignments', 'button secondary'),
          view.routeLink('チケットデータ出力', '/events/' + performanceId + '/ticket-output', 'button secondary'),
          view.routeLink('スタッフ招待を開く', '/events/' + performanceId + '/staff-invitations', 'button secondary'),
        ));
        return;
      }

      const next = await createAuthorizationPort(principals, scope, options);
      if (!isCurrent()) { next.dispose(); return; }
      authorization = next;
      if (screen === 'staff-invitations') {
        const panel = el('div', 'stack');
        body.append(view.routeLink('← 公演詳細へ', '/events/' + performanceId, 'back-link'), panel);
        await openStaffManagement(next, panel, isCurrent, row.name);
        return;
      }

      if(screen==='assignments'||screen==='ticket-output') {
        const mode=screen==='assignments'?'assignment':'ticket';
        const editor=createAssignmentTicketScreen(next.assignmentTickets,mode);
        assignmentScreen=editor;
        next.onInvalidate(reason=>{if(reason!=='network')editor.invalidate()});
        body.append(actionGroup(view.routeLink('← 公演詳細へ','/events/'+performanceId,'button secondary'),
          view.routeLink(mode==='assignment'?'チケットデータ出力へ':'お客様の席を割り当てる',
            '/events/'+performanceId+(mode==='assignment'?'/ticket-output':'/assignments'),'button secondary')),editor.element);
        view.setEditor(editor);
        await editor.open();
        return;
      }

      const editor = createSeatEditorManagement(next, APP_VERSION, view.confirmLeave);
      management = editor;
      body.append(editor.element);
      view.setEditor({
        isDirty: () => editor.getEditor()?.isDirty() ?? false,
        isSaving: () => editor.getEditor()?.isSaving?.() ?? false,
        save: async () => editor.getEditor()?.save() ?? false,
        discard: () => editor.getEditor()?.discard(),
      });
      await editor.open();
    } catch {
      if (isCurrent()) failure('公演を開けませんでした。通信状態と、環境の公演管理権限を確認してください。');
    }
  }

  /** 承認済み管理端末の既存セッションで、招待と端末管理を同じ接続に載せる。 */
  async function openStaffManagement(
    port: Awaited<ReturnType<typeof createAuthorizationPort>>, panel: HTMLElement, isCurrent: () => boolean, performanceName: string,
  ) {
    panel.replaceChildren(el('p', '', 'この端末のスタッフ招待の権限を確認しています。'));
    try {
      const { snapshot, serverNow } = await port.fetchCurrent();
      authorizeOnline(snapshot, 'manageDevices', serverNow);
      if (!isCurrent()) return;
      const binding = { environmentId: snapshot.environmentId, performanceId: snapshot.performanceId,
        humanUid: snapshot.role.humanUid, deviceUid: snapshot.deviceAuthUid, storageEpoch: snapshot.device.storageEpoch };
      const screen = createStaffInvitationManagement(port, binding, location.href, async (password) => {
        await authentication.reauthenticate(password);
        if (!isCurrent() || principals.humanAuth.currentUser?.uid !== binding.humanUid) throw Error('PERFORMANCE_PAGE_CHANGED');
        // 本人確認時刻を更新しても、開き直す前の利用期限を延ばさない。
        await port.issueSession(snapshot.session.expiresAt);
      }, false, performanceName);
      staffScreen = screen;
      panel.replaceChildren(screen.element);
    } catch {
      if (!isCurrent()) return;
      const feedback = formError('この端末ではスタッフ招待を開けません');
      feedback.show('公演を操作できるアカウントと、登録済み端末の準備状況を確認してください。');
      panel.replaceChildren(feedback.element);
    }
  }

  // アプリ起動中は本人の切替を監視し、別タブのログアウトでも公演名や座席を閉じる。
  authentication.onChange(() => {
    const uid = principals.humanAuth.currentUser?.uid;
    if (uid === observedUid) return;
    observedUid = uid;
    directory = undefined;
    directoryUid = undefined;

    if (activePage) {
      const { host, route } = activePage;
      void render(host, route);
    }
  });

  return { render, disposePage };
}

// 共通画面の入口。起動設定を確認した後、URLに応じた画面と操作を組み立てる。

import './styles.css';
import { startApplication } from './bootstrap.ts';
import type { StartupResult } from './bootstrap.ts';
import { evaluationFirebasePorts } from './firebase-evaluation-options.ts';
import type { createFirebasePerformanceWorkspace } from './firebase-performance-workspace.ts';
import { APP_VERSION, StartupError } from './config.ts';
import { actionGroup, button, el, showDialog } from './dom.ts';
import { NavigationGate } from './navigation.ts';
import type { LeaveChoice } from './navigation.ts';
import { registerPwa } from './pwa.ts';
import { openSeatEditor } from './seat-editor.ts';
import { createAuthenticationScreen } from './authentication-screen.ts';
import { createAuthenticationPreview } from './authentication-preview.ts';
import { createDeviceManagementScreen } from './device-management-screen.ts';
import { createDeviceManagementPreview } from './device-management-preview.ts';
import { createStaffRoleScreen } from './staff-role-screen.ts';
import { createDeputyHandoffPreview } from './deputy-handoff-preview.ts';
import { createDeputyNotification } from './deputy-handoff-screen.ts';
import { createTemporaryPermissionsScreen } from './temporary-permissions-screen.ts';
import { createTemporaryPermissionsPreview } from './temporary-permissions-preview.ts';
import { createOwnerDeviceScreen } from './owner-device-screen.ts';
import { createOwnerDevicePreview } from './owner-device-preview.ts';
import { takeOwnerDeviceToken } from '../domain/authorization/device-registration.ts';
import { isId } from '../domain/seats/validation.ts';
import { planPerformanceCreation } from '../domain/authorization/performance-directory.ts';
import { openPerformanceCreation } from './performance-creation-screen.ts';
import { createStaffInvitationManagerScreen } from './staff-invitation-manager-screen.ts';
import { createStaffInvitationPreview } from './staff-invitation-preview.ts';
import { takeStaffInvitationToken } from './staff-invitation-url.ts';
import type { EnvironmentManagement, NewPerformance } from '../domain/authorization/performance-directory.ts';

// 設定・共有状態：起動処理で設定し、画面と操作の各関数から参照する。
let root: HTMLElement;
let gate: NavigationGate;

// 保存機能の接続前に画面移動を確認するための架空データ。
const events = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: '秋の室内楽コンサート',
    date: '2026年11月22日（日）14:00',
    venue: '架空市民ホール 小ホール',
    series: '室内楽シリーズ',
    seats: '座席の準備前',
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: '冬のピアノリサイタル',
    date: '2026年12月13日（日）14:00',
    venue: '架空文化センター',
    series: 'リサイタル',
    seats: '座席の準備前',
  },
];
const newPreviewEvents = new Map<string, Set<string>>();
const previewUsers = [
  { uid: 'preview-representative', label: '代表者' },
  { uid: 'preview-manager', label: '管理者' },
  { uid: 'preview-deputy', label: '代理管理者' },
  { uid: 'preview-temporary', label: '臨時運営担当者' },
];
let previewUser = previewUsers[1]!;
const previewDeviceRegistration = new Set<string>();
let performanceCreationDialog: HTMLDialogElement | undefined;
let startup: StartupResult;
let firebaseWorkspace: ReturnType<typeof createFirebasePerformanceWorkspace> | undefined;
let currentRoute: string;
let main: HTMLElement, statusButton: HTMLButtonElement, updateBanner: HTMLElement;
let headerActions: HTMLElement;
let pwaReady = false;
let authenticationScreen: ReturnType<typeof createAuthenticationScreen> | undefined;
let deviceManagementScreen: ReturnType<typeof createDeviceManagementScreen> | undefined;
let staffRoleScreen: ReturnType<typeof createStaffRoleScreen> | undefined;
let deputyScreen: { dispose(): void } | undefined;
const deputyPreviews = new Map<string, ReturnType<typeof createDeputyHandoffPreview>>();
const invitationPreviews = new Map<string, ReturnType<typeof createStaffInvitationPreview>>();
let staffInvitationManagerScreen: ReturnType<typeof createStaffInvitationManagerScreen> | undefined;
let temporaryPermissionsScreen: ReturnType<typeof createTemporaryPermissionsScreen> | undefined;
let ownerDeviceScreen: ReturnType<typeof createOwnerDeviceScreen> | undefined;
let incomingStaffInvitation: string | undefined;
let incomingOwnerLink: { token: string; environmentId: string; performanceId: string } | undefined;

// 関数の定義：処理内容を定義し、下部の起動処理や画面操作から使用する。

/** ブラウザーの通信状態と設定の取得元から、接続状態の表示を選ぶ。 */
function connectionLabel() {
  return !navigator.onLine
    ? '通信できません'
    : startup?.source === 'device'
      ? '接続を確認できません'
      : 'ローカル確認';
}

/** 接続状態と端末準備の確認範囲を表示する。未接続の機能は成功扱いにしない。 */
function connectionDialog() {
  const body = el('div');

  body.append(
    el('p', 'pill', connectionLabel()),
    el('p', '', 'この環境は外部サービスへ接続しません。架空の公演で画面移動を確認できます。'),
    el('p', '', '端末準備：未実施 ／ 未送信件数：未取得'),
    el('p', '', '起動用ファイルと、席編集で保存した下書きは、このブラウザーで利用できます。'),
  );
  showDialog('接続と端末の状態', body);
}

/** 未保存の変更があるときに、保存・破棄・編集続行の選択を受け取る。 */
async function leaveDialog(): Promise<LeaveChoice> {
  return new Promise((resolve) => {
    let choice: LeaveChoice = 'continue';
    const body = el('p', '', 'この画面で変更した内容があります。保存してから移動できます。');
    const dialog = showDialog('変更が保存されていません', body);
    const footer = dialog.querySelector('.dialog-actions')!;
    const heading = dialog.querySelector('h2')!;

    /** 選ばれた離脱方法を記録し、確認ダイアログを閉じる。 */
    const decide = (value: LeaveChoice) => {
      choice = value;
      dialog.close();
    };

    /** 未保存変更の破棄について、最後にもう一度確認する。 */
    function confirmDiscard() {
      heading.textContent = '編集内容を破棄しますか？';
      body.textContent = '保存していない編集内容が失われます。このまま移動してもよろしいですか？';
      const back = button('戻る', showChoices, 'button secondary');
      footer.replaceChildren(button('破棄して移動', () => decide('discard'), 'button danger'), back);
      back.focus();
    }

    /** 保存・破棄の選択肢を表示し、安全な編集続行を初期選択にする。 */
    function showChoices() {
      heading.textContent = '変更が保存されていません';
      body.textContent = 'この画面で変更した内容があります。保存してから移動できます。';
      const stay = button('編集を続ける', () => decide('continue'), 'button secondary');
      footer.replaceChildren(button('保存して移動', () => decide('save')),
        button('保存せず移動', confirmDiscard, 'button caution'), stay);
      stay.focus();
    }

    showChoices();
    dialog.addEventListener('close', () => resolve(choice), { once: true });
  });
}

/** 未保存の変更を確認してから、URLの履歴と表示画面を切り替える。 */
async function navigate(route: string, fromHistory = false) {
  if (route === currentRoute) return;

  try {
    if (!(await gate.leave(leaveDialog))) {
      if (fromHistory) history.replaceState(null, '', `#${currentRoute}`);

      return;
    }

    currentRoute = route;

    if (!fromHistory) history.pushState(null, '', `#${route}`);

    renderPage();
  } catch {
    if (fromHistory) history.replaceState(null, '', `#${currentRoute}`);

    const text = el('p', '', '保存できませんでした。入力はそのまま残っています。');

    showDialog('保存できません', text);
  }
}

/** アプリ内の移動リンクを作る。修飾キー付きの操作はブラウザーに任せる。 */
function routeLink(label: string, route: string, className = '') {
  const a = el('a', className, label);

  a.href = `#${route}`;
  a.addEventListener('click', (e) => {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) {
      e.preventDefault();
      void navigate(route);
    }
  });

  return a;
}

/** サイドメニューの移動先を作る。 */
function menuItems() {
  const nav = el('nav', 'menu-links');

  nav.setAttribute('aria-label', 'メインメニュー');
  nav.append(routeLink('公演一覧', '/events'), routeLink('このアプリについて', '/about'));

  return nav;
}

/** メニュー・ヘッダー・本文領域からなる共通の画面枠を作る。 */
function renderShell() {
  const shell = el('div', 'shell'),
    side = el('aside', 'side');

  side.id = 'app-menu';
  side.setAttribute('aria-label', '画面メニュー');

  const brand = el('div', 'brand');

  brand.append(el('span', 'brand-icon', '▦'), el('span', '', 'コンサート受付'));

  const heading = el('div', 'side-heading');
  const closeButton = button('×', () => setMenu(false), 'button secondary menu-close');

  closeButton.setAttribute('aria-label', 'メニューを閉じる');
  heading.append(brand, closeButton);
  side.append(
    heading,
    el('p', 'side-caption', '準備から、当日の受付まで'),
    menuItems(),
    el('p', 'side-footer', '架空データでのローカル確認'),
  );

  // ヘッダーと本文を、メニュー表示中に操作を止められる共通領域へまとめる。
  const content = el('div', 'content'),
    environment = el('div', 'environment', `${startup.config.environmentName} · 架空データのみ`);
  const header = el('header', 'topbar');
  const start = el('div', 'header-start');
  const menuButton = button('☰', () => setMenu(true), 'button secondary mobile-menu');

  menuButton.setAttribute('aria-label', 'メニューを開く');
  menuButton.setAttribute('aria-controls', side.id);
  menuButton.setAttribute('aria-expanded', 'false');
  start.append(menuButton, routeLink('公演一覧', '/events', 'home-link'));

  const backdrop = button('', () => setMenu(false), 'drawer-backdrop');

  backdrop.hidden = true;
  backdrop.tabIndex = -1;
  backdrop.setAttribute('aria-label', 'メニューを閉じる');

  const narrow = matchMedia('(max-width: 900px)');
  let menuOpen = false;

  /** 小画面のメニューを開閉する。表示中は背景操作を止め、閉じた後はフォーカスを戻す。 */
  function setMenu(open: boolean, restoreFocus = true) {
    menuOpen = open && narrow.matches;
    side.classList.toggle('open', menuOpen);
    backdrop.hidden = !menuOpen;
    content.inert = menuOpen;
    document.body.classList.toggle('menu-open', menuOpen);
    menuButton.setAttribute('aria-expanded', String(menuOpen));

    if (menuOpen) closeButton.focus();
    else if (restoreFocus) menuButton.focus();
  }

  side.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('a') && menuOpen) setMenu(false);
  });
  // Escapeで閉じ、Tab移動は開いているメニュー内に保つ。
  document.addEventListener('keydown', (e) => {
    if (!menuOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setMenu(false);
    }
    if (e.key === 'Tab') {
      const focusable = [...side.querySelectorAll<HTMLElement>('button, a[href]')];
      const first = focusable[0]!,
        last = focusable.at(-1)!;

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  narrow.addEventListener('change', () => {
    if (menuOpen) {
      setMenu(false, false);
      main.focus({ preventScroll: true });
    }
  });
  window.addEventListener('popstate', () => {
    if (menuOpen) setMenu(false, false);
  });

  // 接続状態・更新通知と本文の入れ物を作り、完成した共通枠を画面へ配置する。
  statusButton = button(connectionLabel(), connectionDialog, 'status-button');
  statusButton.setAttribute('aria-label', '接続と端末の状態');
  headerActions = el('div', 'header-actions');
  headerActions.append(statusButton);
  header.append(start, headerActions);
  updateBanner = el('div', 'update-banner');
  updateBanner.hidden = true;
  updateBanner.setAttribute('role', 'status');
  main = el('main', 'main');
  main.id = 'main';
  main.tabIndex = -1;
  content.append(environment, header, updateBanner, main);
  shell.append(side, backdrop, content);
  root.replaceChildren(shell);
  renderPage();
}

/** 画面の見出しと説明を共通の構造で作る。 */
function pageHeading(eyebrow: string, title: string, description: string) {
  const heading = el('div', 'page-heading');

  heading.append(el('p', 'eyebrow', eyebrow), el('h1', '', title), el('p', 'lead', description));

  return heading;
}

/** ローカル評価の公演だけを対象に、席編集の端末保存を初期化する。 */
async function mountSeatEditor(panel: HTMLElement, performanceId: string) {
  try {
    const editor = await openSeatEditor(panel, { environmentId: startup.config.environmentId, performanceId }, leaveDialog);
    if (panel.isConnected) gate.editor = editor;
  } catch {
    if (!panel.isConnected) return;

    const error = el('p', '', '端末の下書きを確認できませんでした。保存データを保持したまま画面を開き直してください。');
    error.setAttribute('role', 'alert');
    panel.replaceChildren(error);
  }
}

/** 現在のURLに対応する本文を描画し、選択中のメニューとページ名を更新する。 */
function renderPage() {
  performanceCreationDialog?.close();
  performanceCreationDialog = undefined;
  deputyScreen?.dispose();
  deputyScreen = undefined;
  headerActions.replaceChildren(statusButton);
  ownerDeviceScreen?.dispose(); ownerDeviceScreen = undefined;
  staffRoleScreen?.dispose();
  staffRoleScreen = undefined;
  staffInvitationManagerScreen?.dispose();
  staffInvitationManagerScreen = undefined;
  temporaryPermissionsScreen?.dispose();
  temporaryPermissionsScreen = undefined;
  deviceManagementScreen?.dispose();
  deviceManagementScreen = undefined;
  authenticationScreen?.dispose();
  authenticationScreen = undefined;
  gate.editor = undefined;
  firebaseWorkspace?.disposePage();
  main.classList.remove('seat-editor-page');
  main.replaceChildren();

  if (currentRoute !== '/staff-invitation') incomingStaffInvitation = undefined;
  if (firebaseWorkspace && currentRoute !== '/about') {
    void firebaseWorkspace.render(main, currentRoute, incomingStaffInvitation);
    return;
  }

  const performanceId = currentRoute.split('/')[2];
  const assignedPreview = performanceId ? newPreviewEvents.get(performanceId) : undefined;
  if (assignedPreview && !assignedPreview.has(previewUser.uid)) {
    main.append(routeLink('← 公演一覧へ', '/events', 'back-link'), el('p', 'notice', '担当する公演を選んでください。'));
    document.title = '公演一覧 | コンサート受付';
    return;
  }

  // 公演一覧・アプリ情報・公演準備の順で、URLに対応する本文を選ぶ。
  if (currentRoute === '/events') {
    main.append(pageHeading('CONCERT RECEPTION', '公演一覧', '確認する公演を選んでください。'));

    if (startup.config.environmentType === 'evaluation-local') {
      const session = el('div', 'panel stack');
      const controls = actionGroup(...previewUsers.map(user => {
        const control = button(user.label, () => { previewUser = user; renderPage(); }, 'button secondary');
        control.setAttribute('aria-pressed', String(user === previewUser));
        return control;
      }));
      controls.classList.add('management-toolbar');
      session.append(el('p', 'muted', '操作する利用者を切り替え（架空データ）'), controls);
      if (previewUser === previewUsers[0] || previewUser === previewUsers[1])
        session.append(actionGroup(button('新しい公演を作成', openPreviewPerformanceCreation)));
      main.append(session);
    }
    const notice = el('div', 'notice');

    notice.append(
      el('strong', '', '共通画面の操作を確認できます'),
      el(
        'p',
        '',
        '公演を選択すると、会場席の編集と端末への下書き保存を試せます。',
      ),
    );
    main.append(notice);

    const list = el('div', 'event-list');

    for (const event of events) {
      const assigned = newPreviewEvents.get(event.id);
      if (assigned && !assigned.has(previewUser.uid)) continue;
      const card = routeLink('', `/events/${event.id}`, 'event-card');
      const date = el('div', 'date-tile');
      const match = event.date.match(/(\d+)月(\d+)日/)!;

      date.append(el('span', '', `${match[1]}月`), el('strong', '', match[2]!));

      const details = el('div', 'event-details');

      details.append(
        el('span', 'pill', '準備中'),
        el('h2', '', event.name),
        el('p', 'event-date', event.date),
        el('p', 'muted', event.venue),
      );
      card.append(date, details, el('span', 'card-arrow', '→'));
      list.append(card);
    }

    main.append(
      list,
      el('p', 'footnote', '公演と会場はすべて架空です。実際の公演情報は登録されていません。'),
    );
    document.title = '公演一覧 | コンサート受付';
  } else if (startup.config.environmentType === 'evaluation-local'
    && performanceId && currentRoute === `/events/${performanceId}/staff-invitations`
    && events.some(event => event.id === performanceId)) {
    const allowed = (previewUser === previewUsers[0] || previewUser === previewUsers[1])
      && (!assignedPreview || previewDeviceRegistration.has(`${performanceId}:${previewUser.uid}`));
    main.append(routeLink('← 公演の準備へ', `/events/${performanceId}`, 'back-link'));
    if (allowed) {
      let port = invitationPreviews.get(performanceId);
      if (!port) {
        port = createStaffInvitationPreview(performanceId);
        invitationPreviews.set(performanceId, port);
      }
      staffInvitationManagerScreen = createStaffInvitationManagerScreen(port, location.href,
        () => { void navigate(`/events/${performanceId}/devices`); });
      main.append(el('p', 'notice', '架空の招待操作です。発行したリンクは実際の招待には使えません。'),
        staffInvitationManagerScreen.element);
    } else {
      main.append(el('p', 'notice', '招待は、登録済みの端末から代表者または管理者が操作できます。'));
    }
    document.title = 'スタッフ招待 | コンサート受付';
  } else if (startup.config.environmentType === 'evaluation-local' && events.some(event =>
    [`/events/${event.id}/roles`, `/events/${event.id}/deputy-change`].includes(currentRoute))) {
    const event = events.find(item => [`/events/${item.id}/roles`, `/events/${item.id}/deputy-change`].includes(currentRoute))!;
    let preview = deputyPreviews.get(event.id);
    if (!preview) {
      preview = createDeputyHandoffPreview({ environmentId: startup.config.environmentId, performanceId: event.id });
      deputyPreviews.set(event.id, preview);
    }
    const panel = el('div'), controls = el('div', 'action-group management-toolbar');
    const names = ['管理者', ...preview.staff.map(item => item.label)];

    /** 架空の利用者だけを切り替え、同じ公演の変更案で操作を確かめる。 */
    function show(index: number) {
      deputyScreen?.dispose();
      deputyScreen = undefined;
      staffRoleScreen?.dispose();
      staffRoleScreen = undefined;
      [...controls.children].forEach((control, item) => control.setAttribute('aria-pressed', String(item === index)));
      headerActions.replaceChildren(statusButton);
      const staff = preview!.staff[index - 1];
      if (staff) {
        const target = staff.target;
        const roleStatus = el('p', 'pill');
        roleStatus.setAttribute('role', 'status');
        /** 見本の端末で現在使える役割を、任命の確定に合わせて表示する。 */
        function showRole() {
          const role = target.role;
          roleStatus.textContent = role === 'deputy' ? 'この端末で代理管理者として利用できます。'
            : role === 'temporary' && Date.now() < target.endsAt ? 'この端末で臨時運営担当者として利用できます。'
              : '現在の役割は一般受付担当者です。';
        }
        const notification = createDeputyNotification(staff.port, event.name, true, showRole);
        deputyScreen = notification;
        headerActions.prepend(notification.element);
        panel.replaceChildren(pageHeading('公演スタッフ', event.name, '右上の通知から、対応が必要な手続きを確認できます。'), roleStatus);
        showRole();
      } else {
        staffRoleScreen = createStaffRoleScreen(preview!.staffRoles, true, { port: preview!.manager, performanceName: event.name });
        panel.replaceChildren(staffRoleScreen.element);
      }
    }

    controls.append(...names.map((name, index) => button(name, () => show(index), 'button secondary')));
    main.append(routeLink('← 公演の準備へ', `/events/${event.id}`, 'back-link'),
      el('p', 'muted', '操作する利用者を切り替え（架空データ）'), controls, panel);
    show(0);
    document.title = 'スタッフの役割変更 | コンサート受付';
  } else if (startup.config.environmentType === 'evaluation-local' && events.some(event => currentRoute === `/events/${event.id}/permissions`)) {
    const event = events.find(item => currentRoute === `/events/${item.id}/permissions`)!;
    temporaryPermissionsScreen = createTemporaryPermissionsScreen(createTemporaryPermissionsPreview({ environmentId: startup.config.environmentId, performanceId: event.id }), true);
    main.append(routeLink('← スタッフ・端末へ', `/events/${event.id}/devices`, 'back-link'), el('p', 'muted', event.name), temporaryPermissionsScreen.element);
    document.title = '臨時運営担当者の権限設定 | コンサート受付';
  } else if (startup.config.environmentType === 'evaluation-local' && events.some(event => currentRoute === `/events/${event.id}/devices`)) {
    const event = events.find(item => currentRoute === `/events/${item.id}/devices`)!;
    deviceManagementScreen = createDeviceManagementScreen(createDeviceManagementPreview({
      environmentId: startup.config.environmentId, performanceId: event.id,
    }), true);
    main.append(routeLink('← 公演の準備へ', `/events/${event.id}`, 'back-link'),
      el('p', 'muted', event.name), deviceManagementScreen.element);
    document.title = 'スタッフ・端末 | コンサート受付';
    const staffLinks = actionGroup(routeLink('スタッフの役割変更', `/events/${event.id}/roles`, 'button secondary'),
      routeLink('臨時運営担当者の権限設定', `/events/${event.id}/permissions`, 'button secondary'),
      routeLink('管理者の追加端末', `/events/${event.id}/owner-devices`, 'button secondary'));
    staffLinks.classList.add('management-links'); main.append(staffLinks);
  } else if (startup.config.environmentType === 'evaluation-local' && events.some(event => currentRoute === `/events/${event.id}/owner-devices`)) {
    const event = events.find(item => currentRoute === `/events/${item.id}/owner-devices`)!;
    const preview = createOwnerDevicePreview({ environmentId: startup.config.environmentId, performanceId: event.id });
    const panel = el('div'), incoming = incomingOwnerLink;
    incomingOwnerLink = undefined;
    /** 見本だけで端末側を切り替え、実認証や承認済み状態を変更しない。 */
    function show(port: typeof preview.issuer, token?: string) {
      ownerDeviceScreen?.dispose();
      ownerDeviceScreen = createOwnerDeviceScreen(port, true, token);
      panel.replaceChildren(ownerDeviceScreen.element);
    }

    const controls = actionGroup(button('既存端末の見本', () => show(preview.issuer), 'button secondary'),
      ...preview.receivers.map(({ name, port }) => button(name, () => show(port), 'button secondary')));
    controls.classList.add('management-toolbar');
    main.append(routeLink('← スタッフ・端末へ', `/events/${event.id}/devices`, 'back-link'),
      el('p', 'muted', '見本で操作する端末を選択：'), controls, panel);
    show(incoming ? preview.receivers[0]!.port : preview.issuer, incoming?.token);
    document.title = '管理者の追加端末 | コンサート受付';
  } else if (currentRoute === '/login' && startup.config.environmentType === 'evaluation-local') {
    authenticationScreen = createAuthenticationScreen(createAuthenticationPreview(), true);
    main.append(routeLink('← 公演一覧へ', '/events', 'back-link'), authenticationScreen.element);
    document.title = 'ログイン画面の確認 | コンサート受付';
  } else if (currentRoute === '/about') {
    main.append(
      routeLink('← 公演一覧へ', '/events', 'back-link'),
      pageHeading('INFORMATION', 'このアプリについて', '利用環境と、現在確認できる範囲です。'),
    );

    const card = el('section', 'panel');

    card.append(
      el('h2', '', '利用環境'),
      el('p', '', startup.config.environmentName),
      el('p', '', `アプリ版 ${APP_VERSION}`),
      el(
        'p',
        '',
        pwaReady
          ? '起動に必要なファイルをこの端末に保存しました。'
          : 'オフライン起動の準備状況を確認しています。',
      ),
      el('p', 'muted', 'ローカル評価では、会場席の下書きをこの端末へ保存できます。'),
    );
    const licenses = el('a', '', '写真変換のライセンス');
    licenses.href = '/licenses/photo-conversion.html';
    card.append(licenses);
    if (startup.config.environmentType === 'evaluation-local') {
      card.append(el('p', '', '本人認証画面は、通信しない見本として確認できます。'),
        routeLink('ログイン画面を確認', '/login'));
    }
    main.append(card);
    document.title = 'このアプリについて | コンサート受付';
  } else {
    const localEvaluation = startup.config.environmentType === 'evaluation-local';
    const editingEvent = localEvaluation
      ? events.find((item) => currentRoute === `/events/${item.id}/seats`)
      : undefined;
    const event = events.find((item) => currentRoute === `/events/${item.id}`);

    if (editingEvent) {
      main.classList.add('seat-editor-page');
      const panel = el('section', 'seat-editor-panel');
      main.append(
        routeLink('← 公演の準備へ', `/events/${editingEvent.id}`, 'back-link'),
        pageHeading('公演準備', '会場席の編集', editingEvent.name),
        el('p', 'notice', '架空公演の操作確認です。下書き保存はこの端末に行います。共有と確定は試験操作です。'),
        panel,
      );
      document.title = '会場席の編集 | コンサート受付';
      void mountSeatEditor(panel, editingEvent.id);
    } else if (!event) {
      main.append(
        routeLink('← 公演一覧へ', '/events', 'back-link'),
        pageHeading(
          'NOT FOUND',
          '画面が見つかりません',
          '公演一覧から、もう一度公演を選んでください。',
        ),
      );
    } else {
      const assigned = newPreviewEvents.get(event.id);
      main.append(
        routeLink('← 公演一覧へ', '/events', 'back-link'),
        pageHeading('公演準備', event.name, `${event.date} ／ ${event.venue}`),
      );

      if (assigned) {
        const key = `${event.id}:${previewUser.uid}`;
        if (!previewDeviceRegistration.has(key)) {
          const firstDevice = el('section', 'panel stack');
          firstDevice.append(el('h2', '', 'この公演で使う端末'), el('p', '', 'この端末を登録して公演準備を始めます。'),
            actionGroup(button('この端末を登録', () => { previewDeviceRegistration.add(key); renderPage(); })));
          main.append(firstDevice);
          document.title = event.name + ' | コンサート受付';
          return;
        }
      }

      const card = el('section', 'panel');

      card.append(
        el('span', 'pill', '準備中'),
        el('h2', '', '公演の準備'),
        el('p', '', '公演を選択しました。準備の各機能は、順次利用できるようになります。'),
      );

      if (localEvaluation) {
        const staffing = actionGroup(routeLink('代理管理者を任命', `/events/${event.id}/roles`, 'button secondary'));
        if (previewUser === previewUsers[0] || previewUser === previewUsers[1]) {
          staffing.append(routeLink('代理管理者候補の招待へ', `/events/${event.id}/staff-invitations`, 'button secondary'));
        }
        staffing.classList.add('management-toolbar');
        card.append(staffing);
      }
      const grid = el('div', 'feature-grid');

      for (const label of [
        'お客様情報',
        '会場席の編集',
        'お客様の席を割り当てる',
        'チケットデータ出力',
        'スタッフ・端末',
      ]) {
        const item = el('div', 'feature');

        if (localEvaluation && label === '会場席の編集') {
          item.append(routeLink(label, `/events/${event.id}/seats`, 'button secondary feature-link'));
        } else if (localEvaluation && label === 'スタッフ・端末') {
          item.append(routeLink(label, `/events/${event.id}/devices`, 'button secondary feature-link'));
        } else {
          const b = button(label, () => {}, 'button secondary');
          b.disabled = true;
          item.append(b, el('span', 'muted', '準備中'));
        }

        grid.append(item);
      }

      card.append(grid);
      main.append(card, el('p', 'footnote', '端末準備：未実施 ／ 利用者の認証：未接続'));
      document.title = `${event.name} | コンサート受付`;
    }
  }

  document.querySelectorAll<HTMLAnchorElement>('.menu-links a').forEach((a) => {
    if (a.hash === `#${currentRoute}`) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

/** 架空の管理権限で公演を作成し、代表者と作成者を同時に役割一覧へ追加する。 */
function openPreviewPerformanceCreation() {
  const representative = previewUsers[0]!, creator = previewUser;
  if (creator !== representative && creator !== previewUsers[1]) return;
  const environmentId = startup.config.environmentId;
  const grant: EnvironmentManagement = creator === representative
    ? { role: 'representative', representativeUid: representative.uid, revision: 1 }
    : { role: 'manager', representativeUid: representative.uid, revision: 1 };
  const port = {
    /** 表示中の見本でだけ、公演と作成時の役割割当を記録する。 */
    async create(performanceId: string, input: NewPerformance) {
      const scope = { environmentId, performanceId };
      const { summary, roles } = planPerformanceCreation(scope, input, creator.uid, grant, Date.now());
      const grants = Object.values(roles).map(role => ({ ...role, displayName: role.environmentRole === 'representative' ? '代表者（見本）' : '管理者（見本）' }));
      deputyPreviews.set(performanceId, createDeputyHandoffPreview(scope, grants));
      newPreviewEvents.set(performanceId, new Set(Object.keys(roles)));
      const [, month, day] = summary.performanceDate.split('-');
      events.push({ id: performanceId, name: summary.name, date: `${Number(month)}月${Number(day)}日`, venue: summary.venueName,
        series: '新しく作成した公演', seats: '座席の準備前' });
      return { performanceId, ...summary };
    },
  };
  performanceCreationDialog = openPerformanceCreation(port, environmentId, result => { void navigate(`/events/${result.performanceId}`); });
}

/** 起動を止めた理由を表示する。端末に保存済みのデータは削除しない。 */
function showStartupError(error: unknown) {
  const code = error instanceof StartupError ? error.code : 'STORAGE_UNAVAILABLE';
  const messages: Record<string, string> = {
    INVALID_CONFIG:
      '利用環境の設定が正しくありません。管理者に設定とアプリ版の確認を依頼してください。',
    CONFIG_UNAVAILABLE:
      '利用環境の設定を取得できません。初回は通信できる状態で設定を確認してください。',
    ENVIRONMENT_MISMATCH:
      'このブラウザーに保存された利用環境と設定が異なります。保存データは削除せず、管理者に確認してください。',
    INVALID_STORED_CONFIG:
      'この端末の設定を確認できません。保存データは削除せず、管理者に確認してください。',
    SECURE_STORAGE_REQUIRED:
      '安全な接続と端末内保存が必要です。HTTPSで開くか、PCではlocalhostから開いてください。',
    AUTH_ADAPTER_REQUIRED:
      'この版では実環境の認証に接続できません。管理者に対応するアプリ版を確認してください。',
    STORAGE_UNAVAILABLE:
      'この端末へ設定を保存できません。ブラウザーの保存設定と空き容量を確認してください。',
  };
  const page = el('main', 'startup-error');

  page.append(
    el('p', 'eyebrow', 'コンサート受付'),
    el('h1', '', '利用を開始できません'),
    el('p', '', messages[code] ?? messages.STORAGE_UNAVAILABLE!),
    button('もう一度確認する', () => location.reload()),
  );
  root.replaceChildren(page);
}

/** 招待トークンを履歴から取り除き、同じ画面が開いている間だけメモリに保持する。 */
function readStaffInvitationRoute(): string | undefined {
  const source = new URL(location.href);
  if (!source.hash.startsWith('#staff-invitation=')) return;

  try {
    incomingStaffInvitation = takeStaffInvitationToken(source, () => {
      source.hash = '/staff-invitation';
      history.replaceState(null, '', source);
    }) ?? undefined;
  } catch {
    incomingStaffInvitation = undefined;
  }

  return '/staff-invitation';
}

/** 受諾後のURLを公演単位の再開先に替え、表示中の申請画面は維持する。 */
function rememberStaffParticipation(performanceId: string) {
  incomingStaffInvitation = undefined;
  currentRoute = '/staff-participation/' + performanceId;
  history.replaceState(null, '', '#' + currentRoute);
}

/** 画面の状態を初期化し、操作の登録と起動設定の確認を行う。 */
async function runApplication(): Promise<void> {
  root = document.querySelector<HTMLElement>('#app')!;
  gate = new NavigationGate();
  currentRoute = readStaffInvitationRoute() ?? (location.hash.slice(1) || '/events');
  // 秘密の断片は非同期の設定取得より前に消し、PWA・履歴へ受渡し値を残さない。
  if (location.hash.startsWith('#owner-device-link=')) {
    const source = new URL(location.href), environmentId = source.searchParams.get('environment') ?? '',
      performanceId = source.searchParams.get('performance') ?? '';
    currentRoute = isId(environmentId) && isId(performanceId) ? `/events/${performanceId}/owner-devices` : '/events';
    try {
      const token = takeOwnerDeviceToken(source, () => {
        const clean = new URL(source); clean.search = ''; clean.hash = currentRoute;
        history.replaceState(null, '', clean);
      });
      if (token && isId(environmentId) && isId(performanceId)) incomingOwnerLink = { token, environmentId, performanceId };
    } catch { incomingOwnerLink = undefined; }
  }

  // 通信状態やブラウザーの履歴操作を、画面表示へ反映する。
  window.addEventListener('online', () => {
    if (statusButton) statusButton.textContent = connectionLabel();
  });
  window.addEventListener('offline', () => {
    if (statusButton) statusButton.textContent = connectionLabel();
  });
  window.addEventListener('popstate', () => {
    const invitationRoute = readStaffInvitationRoute();
    const route = invitationRoute ?? (location.hash.slice(1) || '/events');
    // 設定の取得中に開いたリンクは、初回の描画先だけを更新する。
    if (!main) {
      currentRoute = route;
      return;
    }
    if (invitationRoute && route === currentRoute) renderPage();
    else void navigate(route, true);
  });
  window.addEventListener('beforeunload', (e) => {
    if (gate.isDirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.querySelector<HTMLAnchorElement>('a.skip')?.addEventListener('click', (event) => {
    event.preventDefault();
    main?.focus();
  });

  // 起動確認が成功した後だけ画面を作り、オフライン起動の準備を進める。
  try {
    const env = (import.meta as ImportMeta & { env?: Record<string, string> }).env;
    const authPort = env?.VITE_REVIEW_FIREBASE_AUTH_PORT, databasePort = env?.VITE_REVIEW_FIREBASE_DATABASE_PORT;
    startup = await startApplication(config => !!evaluationFirebasePorts(config, location.hostname, authPort, databasePort));
    const ports = evaluationFirebasePorts(startup.config, location.hostname, authPort, databasePort);
    if (ports) {
      const [{ createFirebasePrincipals }, { createFirebasePerformanceWorkspace: createWorkspace }] = await Promise.all([
        import('../adapters/firebase/principals.ts'), import('./firebase-performance-workspace.ts'),
      ]);
      const principals = createFirebasePrincipals(startup.config, ports.emulatorAuthPort);
      firebaseWorkspace = createWorkspace(principals, startup.config.environmentId, ports.emulatorDatabasePort, {
        routeLink, confirmLeave: leaveDialog, navigate, rememberStaffParticipation,
        setEditor(editor) { gate.editor = editor; },
      });
    }
    if (incomingOwnerLink?.environmentId !== startup.config.environmentId) incomingOwnerLink = undefined;
    renderShell();
    void registerPwa(
      () => {
        updateBanner.textContent =
          '新しいアプリ版の準備ができました。作業と送信を終えてから、すべてのアプリ画面を閉じて開き直してください。';
        updateBanner.hidden = false;
      },
      () => {
        pwaReady = true;

        if (currentRoute === '/about') renderPage();
      },
    ).catch(() => {
      updateBanner.textContent =
        'オフライン起動の準備を完了できませんでした。通信できる状態で開き直してください。';
      updateBanner.hidden = false;
    });
  } catch (error) {
    incomingOwnerLink = undefined;
    showStartupError(error);
  }
}

// # 本文：共通画面のアプリを起動する

await runApplication();

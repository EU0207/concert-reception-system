// 公演に参加したスタッフと、端末の申請状況を取得済みの台帳から表示する。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { matchingDeviceReenrollment } from '../domain/authorization/device-reenrollment.ts';
import { RECENT_AUTH_WINDOW } from '../domain/authorization/policy.ts';
import type { DeviceGrant, RoleGrant, StaffParticipationAction } from '../domain/authorization/types.ts';
import { actionGroup, button, el, formError, showDialog } from './dom.ts';
import { createRoleDisplayClock, staffRoleDisplayName } from './staff-role-display.ts';

type AuthorizationPort = Awaited<ReturnType<typeof createAuthorizationPort>>;
type StaffView = Awaited<ReturnType<AuthorizationPort['devices']['list']>>;

interface Options {
  renewVerification?: ((password?: string) => Promise<void>) | undefined;
  performanceName?: string | undefined;
  passwordVerification?: boolean;
  openInvitations?: () => void;
}

const operationLabel = { suspend: '一時停止', resume: '一時停止を解除', remove: '公演から外す' };
const operationMessage = {
  suspend: 'このスタッフは全端末でこの公演を利用できなくなります。個々の端末の承認は保持されます。',
  resume: '承認済みの端末がこの公演を利用できる状態に戻ります。個別に停止・廃止した端末はその状態を保持します。',
  remove: 'このスタッフは全端末でこの公演を利用できなくなります。再招待した場合は、端末の再承認が必要です。',
};

/** 再申請の状態を照合し、端末を参加者ごとにまとめる。 */
function staffDevices(view: StaffView, now: number) {
  const grouped = new Map<string, DeviceGrant[]>();
  for (const device of view.inventory.devices) {
    const linked = matchingDeviceReenrollment(view.inventory.reenrollment, device.deviceUid);
    if (linked && !device.approved && !device.retired &&
      (linked.permit?.stage !== 'claimed' || linked.permit.expiresAt <= now)) continue;

    const devices = grouped.get(device.humanUid);
    if (devices) devices.push(device);
    else grouped.set(device.humanUid, [device]);
  }
  return grouped;
}

/** 台帳から分かる端末の承認状況を、受付用データの準備とは分けて示す。 */
function deviceStatus(device: DeviceGrant, role: RoleGrant) {
  if (role.participationState === 'removed' || device.participationId !== role.participationId) return '前回の登録';
  if (device.retired) return '廃止済み';
  if (!device.approved) return '承認待ち';
  return device.active ? '承認済み' : '停止中';
}

/** 取得済みのスタッフを役割ごとに採番し、同じ台帳では同じ番号を表示する。 */
function staffDisplayLabels(roles: RoleGrant[], now: number, deadline: number) {
  const labels = new Map<string, { roleName: string; fallbackName: string }>();
  const countByRole = new Map<string, number>();
  for (const role of roles.toSorted((a, b) => a.humanUid.localeCompare(b.humanUid, 'en'))) {
    const roleName = staffRoleDisplayName(role, now, deadline);
    const number = (countByRole.get(roleName) ?? 0) + 1;
    countByRole.set(roleName, number);
    const shortName = roleName === '一般受付担当者' ? '一般受付スタッフ' : roleName;
    labels.set(role.humanUid, { roleName, fallbackName: `${shortName}${number}` });
  }
  return labels;
}

/** 公演内の参加者を表示し、必要に応じて既存の端末管理へつなぐ。 */
export function createPerformanceStaffScreen(authorization: AuthorizationPort, openDevices: () => void, options: Options = {}) {
  const root = el('section', 'panel stack');
  const list = el('div', 'stack');
  const status = el('p', 'muted');
  status.setAttribute('role', 'status');
  const error = formError('スタッフ管理を確認してください');
  const refresh = button('最新の状態を確認', () => { void load(); }, 'button secondary');
  root.append(el('h2', '', 'スタッフ管理'),
    el('p', '', 'この公演に参加したスタッフと、端末の承認状況を確認できます。'),
    actionGroup(refresh, button('端末管理', openDevices, 'button secondary')), status, error.element, list);

  let view: StaffView | undefined;
  let clock: ReturnType<typeof createRoleDisplayClock> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;
  let dialog: HTMLDialogElement | undefined;
  let submitting = false;

  /** 画面離脱や認可の失効時に台帳と処理中の応答を破棄する。 */
  function clear() {
    generation++;
    clearTimeout(expiry);
    clock?.dispose();
    clock = undefined;
    view = undefined;
    list.replaceChildren();
    refresh.disabled = false;
  }

  /** 対象と影響を確認し、除外のときは同じ操作に本人確認を結び付ける。 */
  function confirmParticipation(action: StaffParticipationAction, target: RoleGrant, name: string) {
    if (!view || dialog?.open) return;
    const change = { action, target, operationId: crypto.randomUUID() };
    const label = operationLabel[action];
    const text = el('div', 'stack');
    const feedback = formError('スタッフの参加状態を確認してください');
    const field = el('label', 'seat-field', 'パスワード');
    const password = el('input');
    password.type = 'password';
    password.autocomplete = 'current-password';
    field.append(password);
    field.hidden = true;
    text.append(el('p', '', `対象公演　${options.performanceName ?? target.performanceId}`),
      el('p', '', `対象スタッフ　${name}`), el('p', 'notice', operationMessage[action]), field, feedback.element);

    let verificationReady = false;
    const confirm = button(action === 'remove' ? '本人確認へ' : label, async () => {
      if (!current.open || disposed || submitting) return;
      if (verificationReady && options.passwordVerification && !password.value) {
        feedback.show('パスワードを入力してください。', [password]);
        password.focus();
        return;
      }
      submitting = true;
      confirm.disabled = true;
      feedback.show('');
      try {
        if (action === 'remove' && !verificationReady) {
          await authorization.staffParticipation.beginRemoval(change);
          // 本人確認時刻が秒単位なので、開始時刻を過ぎてから認証を案内する。
          await new Promise<void>(resolve => setTimeout(resolve, 1000));
          if (!current.open || disposed) return;
          verificationReady = true;
          field.hidden = !options.passwordVerification;
          confirm.textContent = options.passwordVerification ? '本人確認して公演から外す' : 'Googleで本人確認して公演から外す';
          if (options.passwordVerification) password.focus();
          return;
        }
        if (action === 'remove') await options.renewVerification?.(options.passwordVerification ? password.value : undefined);
        if (!current.open || disposed) return;
        await authorization.staffParticipation.commit(change);
        current.close();
        await load();
      } catch {
        feedback.show('変更を確定できませんでした。管理権限と通信状態を確認してください。状態が変わっていた場合は、一覧を更新してから操作してください。');
      } finally {
        password.value = '';
        submitting = false;
        confirm.disabled = false;
      }
    }, action === 'resume' ? 'button' : 'button danger');
    const current = showDialog(label, text, [confirm], 'キャンセル');
    dialog = current;
    current.addEventListener('close', () => { password.value = ''; }, { once: true });
    if (action !== 'resume') current.querySelector<HTMLButtonElement>('.dialog-actions button:last-child')?.focus();
  }

  /** 取得済みの役割と端末から、各スタッフの行と詳細を組み立てる。 */
  function render() {
    if (!view || !clock) return;
    const now = clock.now(), deadline = view.snapshot.staffDeadline;
    const grouped = staffDevices(view, now);
    const labels = staffDisplayLabels(view.inventory.roles, now, deadline);
    const cards = document.createDocumentFragment();
    const history = el('details', 'staff-history');
    const historyList = el('ul', 'staff-history-list');
    historyList.setAttribute('role', 'list');
    const former = view.inventory.roles.filter(role => role.participationState === 'removed');
    history.append(el('summary', '', `公演から外したスタッフ（${former.length}人）`));
    for (const role of view.inventory.roles) {
      const { roleName, fallbackName } = labels.get(role.humanUid)!;
      const name = role.displayName?.trim() ||
        (role.humanUid === view.snapshot.role.humanUid ? authorization.identity().human?.displayName?.trim() : '') || fallbackName;
      const devices = grouped.get(role.humanUid) ?? [];
      if (role.participationState === 'removed') {
        const item = el('li');
        item.append(el('span', 'staff-history-name', name),
          el('span', 'staff-history-meta muted', devices.length ? `${roleName} ／ 端末登録 ${devices.length}台` : roleName));
        historyList.append(item);
        continue;
      }
      const suspended = role.participationState === 'suspended';
      const entry = el('article', 'panel stack');
      const counts = new Map<string, number>();

      for (const device of devices) {
        const state = deviceStatus(device, role);
        counts.set(state, (counts.get(state) ?? 0) + 1);
      }
      const summary = ['承認済み', '承認待ち', '停止中', '廃止済み', '前回の登録'].filter(state => counts.has(state))
        .map(state => `${state} ${counts.get(state)}台`).join(' ／ ');
      const state = !suspended && !role.active ? ' ／ 権限停止中' : '';
      const heading = el('div', 'staff-card-heading');
      heading.append(el('h3', '', name));
      if (suspended) heading.append(el('span', 'staff-suspended-badge', '一時停止中'));
      entry.append(heading, el('p', 'muted', roleName + state),
        el('p', '', summary || '端末申請なし'));

      if (devices.length) {
        const details = el('details');
        const registrations = el('ul');
        for (const device of devices) registrations.append(el('li', '', `端末 ${device.deviceUid.slice(-8)} ／ ${deviceStatus(device, role)}`));
        details.append(el('summary', '', '端末の詳細'), registrations);
        entry.append(details);
      }
      const allowed = role.humanUid !== view.snapshot.role.humanUid && !role.environmentRole &&
        (role.role === 'receptionist' || role.role === 'temporary' || (role.role === 'deputy' && view.snapshot.role.role === 'owner'));
      if (allowed && (role.active || role.participationState === 'suspended') &&
        ['preparing', 'operating', 'stopped'].includes(view.snapshot.state)) {
        const actions = actionGroup();
        if (role.participationState === 'suspended' && now < role.endsAt)
          actions.append(button(operationLabel.resume, () => confirmParticipation('resume', role, name), 'button secondary'));
        if (role.active) actions.append(button(operationLabel.suspend, () => confirmParticipation('suspend', role, name), 'button caution'));
        if (options.renewVerification) actions.append(button(operationLabel.remove, () => confirmParticipation('remove', role, name), 'button danger'));
        entry.append(actions);
      }
      cards.append(entry);
    }
    if (former.length) {
      history.append(historyList);
      const canInvite = now < deadline && ['preparing', 'operating', 'stopped'].includes(view.snapshot.state);
      if (canInvite && options.openInvitations) {
        history.append(el('p', 'muted', '同じアカウントを再招待できます。再参加後は端末の承認が必要です。'),
          button('スタッフ招待を開く', options.openInvitations, 'button secondary'));
      }
      cards.append(history);
    }
    list.replaceChildren(cards);
    const count = view.inventory.roles.length - former.length;
    status.textContent = count ? `スタッフ ${count}人` : '参加済みのスタッフはいません。';
  }

  /** 画面を開いた時と明示更新時に、公演内の台帳をまとめて取得する。 */
  async function load() {
    if (disposed || refresh.disabled) return;
    clear();
    const current = generation;
    refresh.disabled = true;
    status.textContent = 'スタッフの参加状況を確認しています…';
    error.show('');
    try {
      const result = await authorization.devices.list();
      if (disposed || current !== generation) return;
      view = result;
      const { role, session, staffDeadline } = result.snapshot;
      const boundaries = Object.values(result.inventory.reenrollment?.permits ?? {}).map(item => item.expiresAt);
      clock = createRoleDisplayClock(result.inventory.roles, staffDeadline, result.serverNow, render, boundaries);

      // 表示にも既存の端末管理と同じ本人確認・役割・端末セッションの期限を適用する。
      const until = Math.min(role.endsAt, session.expiresAt, session.humanAuthTime + RECENT_AUTH_WINDOW + 1);
      if (until <= result.serverNow) {
        invalidate();
        return;
      }
      expiry = setTimeout(invalidate, until - result.serverNow);
      render();
    } catch {
      if (disposed || current !== generation) return;
      status.textContent = '';
      error.show('スタッフの参加状況を取得できません。通信と現在の管理権限を確認してください。');
    } finally {
      if (!disposed && current === generation) refresh.disabled = false;
    }
  }

  /** 古い一覧を隠し、明示更新で認可を確認し直せるようにする。 */
  function invalidate() {
    if (!submitting) dialog?.close();
    clear();
    status.textContent = '';
    error.show('スタッフ管理の状態を確認できません。「最新の状態を確認」を押してください。');
  }

  const unsubscribe = authorization.onInvalidate(invalidate);
  void load();

  /** タイマーと購読を終了し、公演の台帳を画面から取り除く。 */
  function dispose() {
    disposed = true;
    dialog?.close();
    clear();
    unsubscribe();
  }

  return { element: root, dispose };
}

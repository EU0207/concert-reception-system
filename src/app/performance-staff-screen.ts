// 公演に参加したスタッフと、端末の申請状況を取得済みの台帳から表示する。

import type { createAuthorizationPort } from '../adapters/firebase/authorization-port.ts';
import { matchingDeviceReenrollment } from '../domain/authorization/device-reenrollment.ts';
import { RECENT_AUTH_WINDOW } from '../domain/authorization/policy.ts';
import type { DeviceGrant } from '../domain/authorization/types.ts';
import { actionGroup, button, el, formError } from './dom.ts';
import { createRoleDisplayClock, staffRoleDisplayName } from './staff-role-display.ts';

type AuthorizationPort = Awaited<ReturnType<typeof createAuthorizationPort>>;
type StaffView = Awaited<ReturnType<AuthorizationPort['devices']['list']>>;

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
function deviceStatus(device: DeviceGrant) {
  if (device.retired) return '廃止済み';
  if (!device.approved) return '承認待ち';
  return device.active ? '承認済み' : '停止中';
}

/** 公演内の参加者を表示し、希望したときだけ対象者の端末管理へ進む。 */
export function createPerformanceStaffScreen(authorization: AuthorizationPort, openDevices: (humanUid: string) => void) {
  const root = el('section', 'panel stack');
  const list = el('div', 'stack');
  const status = el('p', 'muted');
  status.setAttribute('role', 'status');
  const error = formError('スタッフ管理を確認してください');
  const refresh = button('最新の状態を確認', () => { void load(); }, 'button secondary');
  root.append(el('h2', '', 'スタッフ管理'), actionGroup(refresh), status, error.element, list);

  let view: StaffView | undefined;
  let clock: ReturnType<typeof createRoleDisplayClock> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;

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

  /** 取得済みの役割と端末から、各スタッフの行と詳細を組み立てる。 */
  function render() {
    if (!view || !clock) return;
    const now = clock.now(), deadline = view.snapshot.staffDeadline;
    const grouped = staffDevices(view, now);
    const cards = document.createDocumentFragment();
    for (const role of view.inventory.roles) {
      const name = role.displayName || (role.humanUid === view.snapshot.role.humanUid ? authorization.identity().human?.displayName : '') || '表示名未登録';
      const entry = el('article', 'panel stack');
      const devices = grouped.get(role.humanUid) ?? [];
      const counts = new Map<string, number>();

      for (const device of devices) {
        const state = deviceStatus(device);
        counts.set(state, (counts.get(state) ?? 0) + 1);
      }
      const summary = ['承認済み', '承認待ち', '停止中', '廃止済み'].filter(state => counts.has(state))
        .map(state => `${state} ${counts.get(state)}台`).join(' ／ ');
      entry.append(el('h3', '', name),
        el('p', 'muted', staffRoleDisplayName(role, now, deadline) + (role.active ? '' : ' ／ 権限停止中')),
        el('p', '', summary || '端末申請なし'));

      const details = el('details');
      details.append(el('summary', '', '詳細'));
      if (devices.length) {
        const registrations = el('ul');
        for (const device of devices) registrations.append(el('li', '', `端末 ${device.deviceUid.slice(-8)} ／ ${deviceStatus(device)}`));
        details.append(registrations);
      }
      details.append(actionGroup(button('このスタッフの端末管理を開く', () => openDevices(role.humanUid), 'button secondary')));
      entry.append(details);
      cards.append(entry);
    }
    list.replaceChildren(cards);
    status.textContent = view.inventory.roles.length ? `スタッフ ${view.inventory.roles.length}人` : '参加済みのスタッフはいません。';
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
    clear();
    status.textContent = '';
    error.show('スタッフ管理の状態を確認できません。「最新の状態を確認」を押してください。');
  }

  const unsubscribe = authorization.onInvalidate(invalidate);
  void load();

  /** タイマーと購読を終了し、公演の台帳を画面から取り除く。 */
  function dispose() {
    disposed = true;
    clear();
    unsubscribe();
  }

  return { element: root, dispose };
}

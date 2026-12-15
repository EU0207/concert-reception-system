// 端末台帳と確認ダイアログを表示し、固定入力の保全・結果照会と明示操作を接続する。

import { actionGroup, button, el, formError, showDialog } from './dom.ts';
import { createRoleDisplayClock, staffRoleDisplayName } from './staff-role-display.ts';
import type { DeviceManagementUiPort, DeviceManagementView } from './device-management-types.ts';
import { matchingDeviceReenrollment } from '../domain/authorization/device-reenrollment.ts';
import type { DeviceReenrollmentPermit } from '../domain/authorization/device-reenrollment.ts';
import type { DeviceGrant, RoleGrant } from '../domain/authorization/types.ts';
import { createDeviceChangePlan } from '../domain/authorization/device-safety.ts';
import type { DeviceChangeInput } from '../domain/authorization/device-safety.ts';

const operations = { approve: '承認', stop: '停止', resume: '停止解除', retire: '廃止' } as const;

/** 申請の種類を、色と記号付きの短いラベルで示す。 */
function reapplicationBadge() {
  const badge = el('span', 'device-reapplication-badge');
  const icon = el('span', 'device-reapplication-icon', '↻');
  icon.setAttribute('aria-hidden', 'true');
  badge.append(icon, '廃止済み端末の再申請');
  return badge;
}

/** 表示名と端末番号で、同じ本人の端末も区別する。 */
function label(device: DeviceGrant, view: DeviceManagementView, role = view.inventory.roles.find(item => item.humanUid === device.humanUid)) {
  const name = role?.displayName || (device.humanUid === view.snapshot.role.humanUid ? view.currentDisplayName : undefined);
  return `${name ? name + 'の' : ''}端末（${device.deviceUid.slice(-8)}）`;
}

/** 端末情報がなければ、操作中のブラウザーが示す端末の種類だけを使う。 */
function deviceModel(device: DeviceGrant, view: DeviceManagementView, current: boolean) {
  const model = view.deviceModels?.[device.deviceUid];
  if (model || !current) return model ?? '機種未登録';

  const agent = navigator.userAgent;
  if (/iPhone/i.test(agent)) return 'iPhone';
  if (/iPad/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/i.test(agent)) return 'Android端末';
  if (/Windows|Linux|CrOS/i.test(agent)) return 'PC';
  if (/Macintosh/i.test(agent)) return 'Mac';
  return '機種未登録';
}

/** 内部値を表示せず、確認や再認証につながるエラー文へ変換する。 */
function errorMessage(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
  if (code === 'RECENT_AUTH_REQUIRED') return '本人確認の更新が必要です。再認証してから開き直してください。';
  if (['REPLACEMENT_OWNER_DEVICE_REQUIRED', 'LAST_MANAGEMENT_DEVICE', 'REPLACEMENT_DEVICE_REQUIRED'].includes(code))
    return '廃止後も使える、準備済みの管理端末を確認してください。管理者には同じ管理者の別端末が必要です。';
  if (code === 'OWNER_DEVICE_PAIRING_REQUIRED') return '管理者の追加端末は、専用の関連付け手順で登録してください。';
  return '操作を完了できませんでした。接続・権限と最新の端末状態を確認してください。';
}

/** 状態を記号と短い説明で示し、未確認を正常・失敗と区別する。 */
function statusMark(field: string, title: string, tone: 'ok' | 'attention' | 'blocked' | 'unknown', description: string) {
  const item = el('div', `device-status-item device-status-${tone}`);
  item.dataset.deviceStatus = field;
  const value = el('dd'), mark = el('span', 'device-status-mark', tone === 'ok' ? '○' : tone === 'attention' ? '△' : tone === 'blocked' ? '×' : '—');
  mark.setAttribute('aria-hidden', 'true');
  item.title = `${title}：${description}`;
  value.append(mark, el('span', 'device-status-description', description));
  item.append(el('dt', '', title), value);
  return item;
}

/** 台帳の表示から端末変更の確定・応答不明後の回収までを扱う。 */
export function createDeviceManagementScreen(
  port: DeviceManagementUiPort, preview = false, humanUid?: string,
  options: { renewVerification?: (password?: string) => Promise<void>; performanceName?: string; passwordVerification?: boolean } = {},
) {
  const root = el('section', 'device-management-screen');
  let view: DeviceManagementView | undefined, busy = false, locked = true, disposed = false, version = 0;
  let pending: DeviceChangeInput[] = [], notice = '', error = '', dialog: HTMLDialogElement | undefined;
  let permissionDialog: HTMLDialogElement | undefined;
  let displayClock: ReturnType<typeof createRoleDisplayClock> | undefined;

  /** 台帳を採用し、任期境界では役割名の表示だけを更新する。 */
  function applyView(result: DeviceManagementView) {
    displayClock?.dispose(); view = result; pending = result.pending; locked = false;
    const reenrollmentBoundaries = Object.values(result.inventory.reenrollment?.permits ?? {}).map(item => item.expiresAt);
    displayClock = createRoleDisplayClock(result.inventory.roles, result.snapshot.staffDeadline, result.serverNow,
      () => { if (!disposed && !locked && !busy) render(); }, reenrollmentBoundaries);
  }

  /** 最新認可と台帳を読み、未完了操作がある場合は通常変更より結果確認を優先する。 */
  async function load() {
    if (disposed || busy) return;
    displayClock?.dispose(); displayClock = undefined;
    const current = ++version;
    busy = true; locked = true; error = ''; render();
    try {
      const result = await port.load();
      if (disposed || current !== version) return;
      applyView(result);
    } catch (cause) {
      if (!disposed && current === version) { view = undefined; error = errorMessage(cause); }
    } finally {
      if (!disposed && current === version) { busy = false; render(); }
    }
  }

  /** 確定結果を保持し、最新認可・台帳を再取得して完了を案内する。 */
  async function confirmed(id: string, current: number) {
    displayClock?.dispose(); displayClock = undefined;
    pending = pending.filter(item => item.operationId !== id);
    notice = '端末の変更が確定しました。';
    view = undefined; locked = true;
    render();
    try {
      const result = await port.load();
      if (disposed || current !== version) return;
      applyView(result);
    } catch {
      if (disposed || current !== version) return;
      error = '変更は確定しましたが、最新の端末一覧を取得できませんでした。接続・権限を確認して「最新の状態を確認」を押してください。';
    }
    if (disposed || current !== version) return;
    const body = el('div');
    body.append(el('p', '', locked ? error : '端末の変更が確定しました。最新の端末一覧を表示します。'));
    dialog = showDialog('変更しました', body);
  }

  /** 保存が完了するまで送信せず、失敗後も同じ固定入力を保持する。 */
  async function perform(input: DeviceChangeInput, retry = false) {
    if (busy || locked || disposed) return;
    const current = ++version;
    busy = true; error = notice = ''; render();
    let prepared = retry;
    try {
      if (!retry) {
        await port.prepare(input);
        prepared = true;
        if (disposed) return;
        if (!pending.some(item => item.operationId === input.operationId)) pending.push(input);
      }
      if (disposed || locked || current !== version) return;
      if (!retry || !(await port.receipt(input.operationId))) await port.commit(input.operationId);
      if (!disposed && current === version) await confirmed(input.operationId, current);
    } catch (cause) {
      if (!disposed && current === version) error = prepared ? '変更の結果を確認できません。「結果を確認」で確認してください。自動再送は行いません。' : errorMessage(cause);
    } finally {
      if (!disposed && current === version) { busy = false; render(); }
    }
  }

  /** 結果照会では書き込まず、未確定なら利用者の明示再試行を待つ。 */
  async function query(input: DeviceChangeInput) {
    if (busy || disposed) return;
    const current = ++version;
    busy = true; error = ''; render();
    try {
      const done = await port.receipt(input.operationId);
      if (disposed || current !== version) return;
      if (done) await confirmed(input.operationId, current);
      else notice = '確定結果はまだ確認できません。最新状態の確認、または同じ操作の再試行ができます。';
    } catch { if (!disposed && current === version) error = '結果を確認できませんでした。接続を確認して、もう一度お試しください。'; }
    finally { if (!disposed && current === version) { busy = false; render(); } }
  }

  /** 変更前後と代替端末を確認する。管理者の停止は最終確認まで保存しない。 */
  function choose(device: DeviceGrant, kind: DeviceChangeInput['kind']) {
    if (busy || locked || !view || pending.length) return;
    const basis = structuredClone(view);
    basis.serverNow = displayClock?.now() ?? basis.serverNow;
    const body = el('div');
    const beforeState = device.retired ? '廃止済み' : !device.approved ? '承認待ち' : device.active ? '有効' : '停止中';
    const afterState = kind === 'retire' ? '廃止済み' : kind === 'stop' ? '停止中' : '有効';
    body.append(el('p', '', `${label(device, basis)}を${operations[kind]}します。`),
      el('p', '', `承認：${device.approved ? '承認済み' : '承認待ち'} → ${kind === 'approve' || device.approved ? '承認済み' : '承認待ち'}`),
      el('p', '', `状態：${beforeState} → ${afterState}`),
      el('p', '', kind === 'approve' ? '承認しても、端末ごとの事前準備が完了するまで業務には使えません。' :
        kind === 'retire' ? '廃止すると、この公演で使っていた端末登録は無効になります。一時的に利用を止める場合は「停止」を選んでください。端末内の記録や暗号鍵は保持します。' :
        kind === 'stop' ? '端末の業務操作を止めます。保存済みの記録は保持します。' : '停止を解除します。準備状態と現在の権限は別途確認されます。'));
    if (kind === 'approve') {
      const link = matchingDeviceReenrollment(basis.inventory.reenrollment, device.deviceUid);
      if (link) {
        body.prepend(reapplicationBadge());
        body.append(el('p', '', `以前の端末番号 ${link.target.oldDeviceUid.slice(-8)} → 今回の端末番号 ${device.deviceUid.slice(-8)}`),
          el('p', '', '廃止した理由と申請者の本人確認を済ませてから、再承認してください。'));
      }
      body.append(el('p', 'notice', '申請者が承認対象の本人であることを確認してから、承認してください。'));
    }

    const select = el('select');
    const wrapper = el('label', 'seat-field', '代わりに使用する管理端末');
    const targetRole = basis.inventory.roles.find(role => role.humanUid === device.humanUid)?.role;
    const needsReplacement = kind === 'retire' && ['owner', 'deputy'].includes(targetRole ?? '');
    if (needsReplacement) {
      const eligible: DeviceGrant[] = [];
      const empty = el('option', '', '選択してください'); empty.value = ''; select.append(empty);
      for (const candidate of basis.inventory.devices.filter(item => item.deviceUid !== device.deviceUid && item.active && item.approved && !item.retired)) {
        const role = basis.inventory.roles.find(item => item.humanUid === candidate.humanUid);
        if (!role || !['owner', 'deputy'].includes(role.role) || !role.active || role.startsAt > basis.serverNow ||
          role.endsAt <= basis.serverNow || candidate.preparedRole !== role.role || candidate.preparedRoleRevision !== role.revision ||
          (targetRole === 'owner' && (role.role !== 'owner' || role.humanUid !== device.humanUid))) continue;
        eligible.push(candidate);
        const option = el('option', '', label(candidate, basis)); option.value = candidate.deviceUid; select.append(option);
      }
      if (targetRole === 'deputy') {
        // 引継ぎ先の指定ではなく管理端末が残ることの保護なので、手動選択を求めない。
        const replacement = eligible.find(candidate => basis.inventory.roles.some(role => role.humanUid === candidate.humanUid && role.role === 'owner')) ?? eligible[0];
        select.value = replacement?.deviceUid ?? '';
        body.append(el('p', '', replacement ? `廃止後も利用できる管理端末：${label(replacement, basis)}（自動確認）` : '廃止後も利用できる、準備済みの管理端末が確認できません。'));
      } else {
        wrapper.append(select); body.append(wrapper);
      }
    }
    const validation = formError('端末の操作を確認してください');
    body.append(validation.element);
    select.addEventListener('change', () => validation.show(''));
    const input: DeviceChangeInput = { operationId: crypto.randomUUID(), targetDeviceUid: device.deviceUid,
      expectedRevision: device.revision ?? 1, kind, replacementDeviceUid: '' };
    const needsFinalConfirmation = kind === 'stop' && targetRole === 'owner';
    const restrictsUse = kind === 'stop' || kind === 'retire';
    dialog = showDialog(`端末の${operations[kind]}`, body, [button(needsFinalConfirmation ? '最終確認へ' : `${operations[kind]}する`, () => {
      if (locked || disposed) return;
      input.replacementDeviceUid = select.value;
      try { createDeviceChangePlan(basis.snapshot, basis.inventory, input, basis.serverNow); }
      catch (cause) {
        validation.show(errorMessage(cause), needsReplacement && targetRole === 'owner' && !select.value ? [select] : []);
        return;
      }
      dialog?.close();
      if (needsFinalConfirmation) {
        const finalBody = el('div');
        const warning = el('p', 'device-stop-warning');
        const warningIcon = el('span', 'device-stop-warning-icon', '⚠');
        warningIcon.setAttribute('aria-hidden', 'true');
        warning.append(warningIcon, el('span', '', '重要：管理者端末の業務を停止します'));
        finalBody.append(warning,
          el('p', '', `${label(device, basis)}を本当に停止しますか？`),
          el('p', '', '停止すると、この管理者端末では管理操作や受付ができなくなります。対象端末をもう一度確認してください。'),
          el('p', '', '管理者の役割や他の端末は停止しません。保存済みの記録は保持します。'));
        dialog = showDialog('管理者端末の停止・最終確認', finalBody, [button('管理者の端末を停止する', () => {
          if (locked || disposed || busy) return;
          dialog?.close(); void perform(input);
        }, 'button danger')], 'キャンセル');
        dialog.classList.add('device-stop-dialog');
        // 最終確認の初期フォーカスは取消しにし、Enterの連続入力で停止しない。
        dialog.querySelector<HTMLButtonElement>('.dialog-actions button:last-child')?.focus();
      } else void perform(input);
    }, restrictsUse ? (needsFinalConfirmation ? 'button caution' : 'button danger') : 'button')], 'キャンセル');
    if (restrictsUse) dialog.querySelector<HTMLButtonElement>('.dialog-actions button:last-child')?.focus();
  }

  /** 対象を確認してから本人確認を行い、期限付きの再申請許可を発行する。 */
  function allowReapplication(device: DeviceGrant) {
    const reenrollment = port.reenrollment, renew = options.renewVerification;
    if (busy || locked || disposed || !view || !reenrollment || !renew) return;

    const permitId = crypto.randomUUID();
    const feedback = formError('再申請の許可を確認してください');
    const body = el('div', 'stack');
    body.append(el('p', '', `${label(device, view)}の再申請を許可します。`),
      el('p', '', `対象公演　${options.performanceName ?? view.snapshot.performanceId}`),
      el('p', 'notice', '回収した端末と使用する本人を確認してください。再申請の許可は約15分間有効です。受付には再承認と事前準備が必要です。'));
    const passwordField = el('label', 'seat-field', 'パスワード');
    const password = el('input');
    password.type = 'password'; password.autocomplete = 'current-password';
    passwordField.append(password);
    passwordField.hidden = true;
    if (options.passwordVerification) body.append(passwordField);
    body.append(feedback.element);

    let started = false;
    const next = button('本人確認へ', async () => {
      if (!currentDialog.open || disposed) return;
      next.disabled = true;
      feedback.show('');
      try {
        if (!started) {
          await reenrollment.begin(device.deviceUid, permitId);
          next.textContent = '本人確認を準備しています…';
          // Authの本人確認時刻は秒単位なので、許可の操作開始より後の秒に進める。
          await new Promise<void>(resolve => setTimeout(resolve, 1000));
          if (!currentDialog.open || disposed) return;
          started = true;
          next.textContent = options.passwordVerification ? '本人確認して許可する' : 'Googleで本人確認して許可する';
          passwordField.hidden = false;
          if (options.passwordVerification) password.focus();
          return;
        }

        if (options.passwordVerification && !password.value) {
          feedback.show('パスワードを入力してください。', [password]);
          password.focus();
          return;
        }
        await renew(options.passwordVerification ? password.value : undefined);
        password.value = '';
        if (!currentDialog.open || disposed) return;
        await reenrollment.allow(device.deviceUid, permitId, device.humanUid);
        if (disposed) return;
        currentDialog.close();
        notice = '再申請を許可しました。スタッフに再申請を案内してください。';
        await load();
      } catch {
        password.value = '';
        feedback.show('再申請を許可できませんでした。通信状態と管理権限を確認し、もう一度お試しください。すでに操作した場合は、最新の状態を確認してください。');
      } finally {
        next.disabled = false;
      }
    });
    const currentDialog = showDialog('端末の再申請を許可', body, [next], 'キャンセル');
    permissionDialog = currentDialog;
    currentDialog.addEventListener('close', () => { password.value = ''; }, { once: true });
  }

  /** 許可を取り消して、承認前の再申請を失効させる。 */
  function cancelReapplication(device: DeviceGrant, permit: DeviceReenrollmentPermit) {
    const reenrollment = port.reenrollment;
    if (busy || locked || disposed || !view || !reenrollment) return;
    const feedback = formError('再申請の許可を確認してください');
    const body = el('div', 'stack');
    body.append(el('p', '', `${label(device, view)}の再申請の許可を取り消します。`), feedback.element);
    const confirm = button('許可を取り消す', async () => {
      if (locked || disposed) return;
      confirm.disabled = true;
      try {
        await reenrollment.cancel(device.deviceUid, permit);
        if (disposed) return;
        dialog?.close();
        notice = '再申請の許可を取り消しました。';
        await load();
      } catch {
        feedback.show('許可を取り消せませんでした。最新の状態を確認して、もう一度お試しください。');
      } finally {
        confirm.disabled = false;
      }
    });
    dialog = showDialog('再申請の許可を取り消す', body, [confirm], 'キャンセル');
  }

  /** モックのカード配置を参考に、承認・準備・停止・廃止を別々に表示する。 */
  function render() {
    if (disposed) return;
    root.replaceChildren(el('h2', '', 'スタッフ・端末'));
    if (preview) root.append(el('p', 'notice', '画面確認用の見本です。実際の端末登録や権限は変更しません。'));
    const alert = formError('端末管理の状態を確認してください');
    alert.show(error);
    const status = el('p', 'muted', busy ? '確認しています…' : notice);
    status.setAttribute('role', 'status');
    const toolbar = actionGroup(button('最新の状態を確認', () => { void load(); }, 'button secondary'));
    toolbar.classList.add('management-toolbar'); root.append(toolbar, alert.element, status);
    if (locked) root.append(el('p', 'notice', '端末管理は最新の認可確認が必要です。確認が終わるまで変更できません。'));
    for (const item of pending) {
      const box = el('section', 'panel device-operation-pending'), actions = actionGroup(button('結果を確認', () => { void query(item); }, 'button secondary'));
      box.append(el('h3', '', `未完了の${operations[item.kind]}（端末 ${item.targetDeviceUid.slice(-8)}）`),
        el('p', '', '保存した入力を保持しています。結果照会では再送しません。'),
        actions);
      if (!locked) actions.append(button('同じ操作を再試行', () => { void perform(item, true); }, 'button secondary'));
      root.append(box);
    }
    if (view && !locked) {
      const now = displayClock?.now() ?? view.serverNow;
      const enrollment = view.inventory.reenrollment;
      const roles = new Map(view.inventory.roles.map(role => [role.humanUid, role]));
      const history = [];
      const displayed = [];
      for (const device of view.inventory.devices) {
        if (humanUid && device.humanUid !== humanUid) continue;
        const role = roles.get(device.humanUid);
        if (role?.participationState === 'removed' || role?.participationId !== device.participationId) {
          history.push(device);
          continue;
        }
        const previous = enrollment?.permits?.[device.deviceUid];
        if (device.retired && previous?.stage === 'approved') {
          history.push(device);
          continue;
        }
        const link = matchingDeviceReenrollment(enrollment, device.deviceUid);
        if (link && !device.approved && !device.retired &&
          (link.permit?.stage !== 'claimed' || link.permit.expiresAt <= now)) continue;
        displayed.push(device);
      }
      const legend = el('p', 'device-status-legend');
      legend.append(el('span', 'device-legend-ok', '○ 確認済み'),
        el('span', 'device-legend-attention', '△ 要対応'), el('span', 'device-legend-blocked', '× 停止・廃止'),
        el('span', '', '— 未確認・対象外'));
      root.append(legend, el('p', 'muted', '「通常」は停止されていない状態です。受付には承認と受付準備が必要です。'),
        el('p', 'muted', '端末を停止・廃止しても受付記録は保持されます。'));
      if (view.obsolete.length) {
        const previous = el('details', 'notice');
        previous.append(el('summary', '', `以前の未確定操作${view.obsolete.length}件は端末の版が変わったため再送しません。`),
          el('p', '', '保存済み入力は保持しています。現在の状態で確認し直してください。'));
        for (const item of view.obsolete) previous.append(el('p', '', `以前の操作：${operations[item.kind]} ／ 端末 ${item.targetDeviceUid.slice(-8)}`));
        root.append(previous);
      }
      const cards = el('div', 'device-cards');
      const retired = el('details', 'device-retired');
      const retiredCards = el('div', 'device-cards');
      retired.append(el('summary', '', `廃止済み端末一覧（${displayed.filter(device => device.retired).length}台）`),
        el('p', 'muted', '廃止済みの端末も、未送信記録の回収確認のため残しています。'), retiredCards);
      if (humanUid && !displayed.length) cards.append(el('p', 'muted', 'このスタッフからの端末申請はありません。'));
      for (const device of displayed) {
        const role = roles.get(device.humanUid);
        const current = device.deviceUid === view.snapshot.deviceAuthUid;
        const card = el('section', current ? 'panel device-card device-card-current' : 'panel device-card');
        const heading = el('div', 'device-card-heading');
        heading.append(el('h3', '', label(device, view, role)));
        if (current) heading.append(el('span', 'device-current-badge', 'この端末'));
        if (!device.approved && !device.retired && enrollment?.targets?.[device.deviceUid]) {
          heading.append(reapplicationBadge());
        }
        const metadata = el('p', 'device-card-meta');
        const roleName = role ? staffRoleDisplayName(role, displayClock?.now() ?? view.serverNow, view.snapshot.staffDeadline) : '役割未確認';
        metadata.append(el('span', '', roleName), el('span', '', deviceModel(device, view, current)));
        const indicators = el('dl', 'device-status-grid');
        indicators.append(statusMark('approval', '承認', device.approved ? 'ok' : 'attention', device.approved ? '承認済み' : '承認待ち'),
          // 役割準備版だけではデータ・カメラ等の準備完了を証明できない。接続までは未確認とする。
          statusMark('preparation', '受付準備', 'unknown', device.retired ? '利用終了' : !device.approved ? '承認後に準備' : '未確認'),
          statusMark('state', '端末の利用設定', device.retired || (device.approved && !device.active) ? 'blocked' : 'ok',
            device.retired ? '廃止済み' : device.approved && !device.active ? '停止中' : '通常'));
        card.append(heading, metadata, indicators);
        const controls = el('div', 'authentication-actions');
        if (!device.retired && !pending.length) {
          if (!device.approved && role?.active && role.role !== 'owner') controls.append(button('承認', () => choose(device, 'approve')));
          if (device.approved && !current) controls.append(button(device.active ? '停止' : '停止解除', () => choose(device, device.active ? 'stop' : 'resume'), device.active ? 'button caution' : 'button secondary'));
          if (current) card.append(el('p', 'muted', '使用中のこの端末は停止できません。停止は別の管理端末から行ってください。'));
          controls.append(button('廃止', () => choose(device, 'retire'), 'button danger'));
        }
        if (device.retired && !pending.length && port.reenrollment && options.renewVerification &&
          ['owner', 'deputy'].includes(view.snapshot.role.role) && role?.active &&
          ['receptionist', 'temporary'].includes(role.role) && role.startsAt <= now &&
          role.endsAt > now && view.snapshot.staffDeadline > now) {
          const permit = enrollment?.permits?.[device.deviceUid];
          if (permit && (permit.stage === 'allowed' || permit.stage === 'claimed') && permit.expiresAt > now) {
            card.append(el('p', 'muted', permit.stage === 'claimed' ? '再申請を受け付けました。通常一覧の承認待ちをご確認ください。' : '再申請を許可済みです。'));
            controls.append(button('許可を取り消す', () => cancelReapplication(device, permit), 'button secondary'));
          } else {
            controls.append(button('再申請を許可', () => allowReapplication(device), 'button secondary'));
          }
        }
        card.append(controls); (device.retired ? retiredCards : cards).append(card);
      }
      root.append(cards, retired);
      if (history.length) {
        const previous = el('details', 'device-retired');
        const priorParticipation = history.some(device => {
          const role = roles.get(device.humanUid);
          return role?.participationState === 'removed' || role?.participationId !== device.participationId;
        });
        const historyLabel = priorParticipation ? '以前の端末登録の履歴' : '再承認前の端末登録の履歴';
        previous.append(el('summary', '', `${historyLabel}（${history.length}件）`));
        for (const device of history) {
          const role = roles.get(device.humanUid);
          const reason = role?.participationState === 'removed' || role?.participationId !== device.participationId
            ? '以前の公演参加' : '廃止済み';
          previous.append(el('p', 'muted', `${label(device, view, role)} ／ ${reason}`));
        }
        root.append(previous);
      }
    }
    for (const control of root.querySelectorAll<HTMLButtonElement>('button')) control.disabled = busy;
  }

  // 失効通知では平文の台帳表示を外し、保存済みの未完了入力は削除しない。
  const unsubscribe = port.onInvalidate(() => {
    displayClock?.dispose(); displayClock = undefined;
    version++; locked = true; busy = false; view = undefined; dialog?.close(); render();
  });

  /** 画面と購読を終了し、端末内の鍵・記録は保持する。 */
  function dispose() { disposed = true; displayClock?.dispose(); version++; dialog?.close(); permissionDialog?.close(); unsubscribe(); port.dispose(); view = undefined; pending = []; root.replaceChildren(); }

  render(); void load();
  return { element: root, dispose };
}

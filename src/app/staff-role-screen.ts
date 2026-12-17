// 一般受付と臨時運営担当者の任命・解除を表示し、固定入力の保存と結果回収へ接続する。

import { actionGroup, button, el, formError, showDialog } from './dom.ts';
import { watchDialogValidity } from './dialog-validation.ts';
import { createRoleDisplayClock, staffRoleDisplayName, temporaryTermEnded } from './staff-role-display.ts';
import { TEMPORARY_PERMISSIONS } from '../domain/authorization/types.ts';
import { temporaryPermissionLabels as labels } from './temporary-permission-labels.ts';
import type { RoleGrant, TemporaryPermission } from '../domain/authorization/types.ts';
import { createRoleChangeRequest } from '../domain/authorization/role-management.ts';
import { SeatDomainError } from '../domain/seats/validation.ts';
import type { StaffRoleView, PendingStaffRole, StaffRoleOutcome, StaffRoleUiPort } from './staff-role-types.ts';
import type { DeputyManagerPort, DeputyStatus } from './deputy-handoff-types.ts';
import { createDeputyManagerScreen } from './deputy-handoff-screen.ts';
import { roleChangeTransition } from './role-change-transition.ts';

/** 端末のタイムゾーンで、秒単位の日時入力値を作る。保存時は元のミリ秒を維持する。 */
function localDate(value: number): string {
  const date = new Date(value), parts = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()];
  return `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}T${String(parts[3]).padStart(2, '0')}:${String(parts[4]).padStart(2, '0')}:${String(parts[5]).padStart(2, '0')}`;
}

/** 内部のエラーや識別情報を出さず、利用者が再確認できる案内へ変換する。 */
function message(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : '';
  if (code === 'RECENT_AUTH_REQUIRED') return '本人確認の更新が必要です。再認証してから開き直してください。';
  if (code === 'INVALID_ROLE_PERIOD') return '有効期間を入力し、終了を開始より後、公演のスタッフ利用期限以内にしてください。期限切れの期間は保存できません。';
  if (code === 'STALE_OR_INACTIVE_TARGET') return '設定や対象の役割が更新されています。最新の役割を確認してください。';
  return '設定を変更できませんでした。接続・権限と最新の役割を確認してください。';
}

/** スタッフ一覧の見出しから、3つの公演内の役割の違いを確認できるようにする。 */
function roleHeading() {
  const header = el('div', 'staff-role-heading');
  const trigger = el('button', 'staff-role-info');
  const glyph = el('span', '', 'i');
  glyph.setAttribute('aria-hidden', 'true');
  trigger.append(glyph);
  trigger.type = 'button';
  trigger.setAttribute('aria-label', 'スタッフの役割の違いを確認');

  const help = el('section', 'staff-role-help');
  const title = el('h3', '', 'スタッフの役割の違い');
  const list = el('dl');
  for (const [name, text] of [
    ['代理管理者', '公演準備や当日の管理操作を、管理者に代わって行います。'],
    ['臨時運営担当者', '通常の受付に加え、任期中に割り当てられた当日の運営業務を行います。'],
    ['一般受付担当者', 'QR受付や、受付で発生した例外の報告など、通常の受付業務を行います。'],
  ]) list.append(el('dt', '', name), el('dd', '', text));
  help.id = `staff-role-help-${crypto.randomUUID()}`;
  title.id = `${help.id}-title`;
  help.setAttribute('popover', 'auto');
  help.setAttribute('aria-labelledby', title.id);
  trigger.setAttribute('popovertarget', help.id);
  header.append(el('h2', '', 'スタッフの役割変更'), trigger, help);
  help.append(title, list);
  return header;
}

/** 設定の一覧・編集確認と、応答不明時の同一ID回収を表示する。 */
export function createStaffRoleScreen(
  port: StaffRoleUiPort, preview = false, deputy?: { port: DeputyManagerPort; performanceName: string },
) {
  const root = el('section', 'temporary-permissions-screen');
  const heading = roleHeading();
  let view: StaffRoleView | undefined, pending: PendingStaffRole[] = [], busy = false, locked = true, disposed = false, version = 0;
  let displayClock: ReturnType<typeof createRoleDisplayClock> | undefined;
  let error = '', notice = '', dialog: HTMLDialogElement | undefined;
  const deputyDetails = new Map<string, { revision: number; disclosure: HTMLDetailsElement; dispose(): void }>();
  const staffAppointment = deputy?.port.activationByStaff ? deputy.port : undefined;
  let deputyEditor: ReturnType<typeof createDeputyManagerScreen> | undefined;

  /** 失効や離脱を受けた案の画面と購読を終了する。 */
  function clearDeputyDetails() {
    deputyEditor?.dispose();
    deputyEditor = undefined;
    for (const details of deputyDetails.values()) details.dispose();
    deputyDetails.clear();
  }

  /** 現在の一覧を採用し、任期境界で表示だけを更新する。 */
  function applyView(result: StaffRoleView) {
    displayClock?.dispose(); view = result; pending = result.pending; locked = false;
    for (const [uid, details] of deputyDetails) {
      const role = result.targets.find(item => item.role.humanUid === uid)?.role;
      if (role?.revision === details.revision && result.snapshot.role.role === 'owner') continue;
      details.dispose();
      deputyDetails.delete(uid);
    }
    displayClock = createRoleDisplayClock(result.targets.map(item => item.role), result.snapshot.staffDeadline, result.serverNow,
      () => { if (!disposed && !locked && !busy) render(); });
  }

  /** 選択した行でだけ、代理への変更案の表示と照会を始める。 */
  function deputyActions(role: RoleGrant) {
    const existing = deputyDetails.get(role.humanUid);
    if (existing) return existing.disclosure;
    const disclosure = el('details', 'staff-deputy-details');
    const heading = el('summary', '', '代理管理者への変更');
    const state = el('span', 'pill staff-deputy-status');
    state.hidden = true;
    heading.append(state);
    disclosure.append(heading);
    let screen: ReturnType<typeof createDeputyManagerScreen> | undefined;

    // 最初の展開でだけ案を照会し、開閉では取得済み表示を再利用する。
    disclosure.addEventListener('toggle', () => {
      if (!deputy || !view || !disclosure.open || screen || disposed || locked) return;
      screen = createDeputyManagerScreen(deputy.port, deputy.performanceName, role, {
        now: displayClock?.now() ?? view.serverNow, staffDeadline: view.snapshot.staffDeadline,
      }, () => {
        notice = '代理管理者への変更を確定しました。';
        void load();
      }, status => {
        state.hidden = !status;
        state.textContent = status?.acceptedInvitation ? '端末の追加準備待ち' : status ? status.confirmed ? '本人確認済み' : '本人確認待ち' : '';
      });
      disclosure.append(screen.element);
    });
    deputyDetails.set(role.humanUid, { revision: role.revision, disclosure, dispose: () => screen?.dispose() });
    return disclosure;
  }

  /** 現在の役割と選択可能な変更先を表示し、選択後に対応する入力へ進む。 */
  function chooseRole(role: RoleGrant, roleLabel: string, expired: boolean) {
    if (!view || !deputy || !staffAppointment || locked || busy || view.appointments?.[role.humanUid]) return;
    const body = el('div', 'stack');
    const select = el('select');
    const label = el('label', 'seat-field', '変更先の役割');
    const help = el('p', 'muted');
    help.hidden = true;
    help.id = `role-choice-${crypto.randomUUID()}`;
    select.setAttribute('aria-describedby', help.id);
    const choices = [
      { value: 'temporary', name: '臨時運営担当者', help: '当日の運営に必要な権限と任期を選びます。' },
      { value: 'deputy', name: '代理管理者', help: '公演準備や当日の管理操作を任せます。' },
      { value: 'receptionist', name: '一般受付担当者', help: '追加の権限を解除し、一般受付の操作に戻します。' },
    ].filter(choice => expired ? choice.value === 'temporary' : choice.value !== role.role);
    const placeholder = el('option', '', '役割を選んでください');
    placeholder.value = '';
    placeholder.disabled = true;
    placeholder.selected = true;
    select.append(placeholder);
    for (const choice of choices) {
      const option = el('option', '', choice.name);
      option.value = choice.value;
      select.append(option);
    }
    const next = button('次へ', () => {
      const selected = select.value;
      if (!selected || !view || locked || busy) return;
      dialog?.close();
      if (selected === 'temporary') edit(role);
      else if (selected === 'receptionist') release(role);
      else {
        deputyEditor?.dispose();
        deputyEditor = createDeputyManagerScreen(staffAppointment, deputy.performanceName, role, {
          now: displayClock?.now() ?? view.serverNow, staffDeadline: view.snapshot.staffDeadline,
        }, () => { void load(); }, (status) => {
          if (!status || disposed) return;
          notice = '代理管理者の任命を送りました。';
          void load();
        }, true);
      }
    });
    next.disabled = true;
    select.addEventListener('change', () => {
      next.disabled = !select.value;
      help.hidden = !select.value;
      help.textContent = choices.find(choice => choice.value === select.value)?.help ?? '';
    });
    label.append(select);
    body.append(el('p', '', `${role.displayName || role.humanUid.slice(-8)}さん`),
      el('p', '', `現在の役割：${roleLabel}`), label, help);
    dialog = showDialog('スタッフの権限を変更', body, [next], 'キャンセル');
  }

  /** 未確定の任命を、現在の役割と分けて一覧に表示する。 */
  function appointmentProgress(role: RoleGrant, status: DeputyStatus) {
    const request = status.request;
    const name = request.temporaryPermissions ? '臨時運営担当者' : '代理管理者';
    const row = el('div', 'stack');
    row.append(el('p', '', `${name}への任命`),
      el('p', 'pill', status.confirmed ? '端末の追加準備待ち' : '本人の受理待ち'),
      el('p', 'muted', `予定期間：${new Date(request.startsAt).toLocaleString('ja-JP')} ～ ${new Date(request.endsAt).toLocaleString('ja-JP')}`));
    row.append(actionGroup(button('任命を取り消す', () => confirmCancellation(role, status, name), 'button secondary')));
    return row;
  }

  /** 任命の取消し前に、対象と現在の役割が続くことを確認する。 */
  function confirmCancellation(role: RoleGrant, status: DeputyStatus, name: string) {
    if (!staffAppointment || busy || locked || disposed) return;
    const body = el('div', 'stack');
    const feedback = formError('任命の状態を確認してください');
    body.append(el('p', '', `${role.displayName || role.humanUid.slice(-8)}さんへの${name}の任命を取り消します。現在の役割で作業を続けられます。`),
      feedback.element);
    const submit = button('任命を取り消す', () => {
      if (submit.disabled) return;
      submit.disabled = true;
      void staffAppointment.finish(role.humanUid, status.request.operationId, 'cancel').then(() => {
        if (disposed) return;
        dialog?.close();
        notice = '任命を取り消しました。';
        return load();
      }).catch(() => feedback.show('任命を取り消せませんでした。最新の役割を確認してください。'))
        .finally(() => { submit.disabled = false; });
    });
    dialog = showDialog('任命を取り消しますか？', body, [submit], '戻る');
  }

  /** 指定した臨時権限を未確定の案として送り、対象者の通知に表示する。 */
  async function sendTemporary(change: PendingStaffRole, submit: HTMLButtonElement, feedback: ReturnType<typeof formError>) {
    if (!staffAppointment || submit.disabled || locked || disposed) return;
    const { operationId, expectedRevision, startsAt, endsAt, initialPermissions } = change.input;
    if (!initialPermissions) return;
    submit.disabled = true;
    feedback.show('');
    try {
      await staffAppointment.publish(change.targetUid, {
        operationId, expectedRevision, startsAt, endsAt, temporaryPermissions: initialPermissions,
      });
      if (disposed) return;
      dialog?.close();
      notice = '任命を送りました。本人の受理と端末の追加準備を待っています。';
      await load();
    } catch {
      if (!disposed) feedback.show('任命を送れませんでした。同じスタッフに未確定の任命がないか、最新の状態を確認してください。');
    } finally {
      submit.disabled = false;
    }
  }

  /** 最新の認可・設定を取得し、失敗や古い応答では一覧を表示しない。 */
  async function load() {
    if (disposed || busy) return;
    displayClock?.dispose(); displayClock = undefined;
    const current = ++version; busy = true; locked = true; error = ''; render();
    try {
      const result = await port.load();
      if (disposed || current !== version) return;
      applyView(result);
    } catch (cause) { if (!disposed && current === version) { view = undefined; error = message(cause); } }
    finally { if (!disposed && current === version) { busy = false; render(); } }
  }

  /** 確定・取消しの結果を案内し、最新設定の取得失敗とは区別する。 */
  async function completed(id: string, outcome: StaffRoleOutcome, current: number) {
    displayClock?.dispose(); displayClock = undefined;
    pending = pending.filter(item => item.input.operationId !== id); locked = true; view = undefined;
    notice = outcome === 'committed' ? '役割の変更が確定しました。' : '未確定の変更案を取り消しました。現在の役割は変更していません。';
    try {
      const result = await port.load();
      if (disposed || current !== version) return;
      applyView(result);
    } catch { if (!disposed && current === version) error = '結果は確定しましたが、最新設定を取得できません。接続・権限を確認して再取得してください。'; }
    if (disposed || current !== version) return;
    const body = el('div'); body.append(el('p', '', notice), el('p', '', error || '最新の役割を表示します。'));
    dialog = showDialog('結果を確認しました', body);
  }

  /** 固定入力を保存してから確定し、再試行・照会・取消しでも新しいIDを作らない。 */
  async function act(change: PendingStaffRole, action: 'save' | 'retry' | 'query' | 'cancel') {
    if (busy || disposed || (locked && action !== 'query')) return;
    const current = ++version, id = change.input.operationId;
    let prepared = action !== 'save';
    busy = true; error = notice = ''; render();
    try {
      if (action === 'save') {
        await port.prepare(change); prepared = true;
        if (disposed) return;
        if (!pending.some(item => item.input.operationId === id)) pending.push(change);
      }
      if (disposed || current !== version || (locked && action !== 'query')) return;
      let outcome: StaffRoleOutcome | null = null;
      if (action !== 'save') outcome = await port.receipt(id);
      if (!outcome && action !== 'query') outcome = action === 'cancel' ? await port.cancel(id) : await port.commit(id);
      if (disposed || current !== version) return;
      if (outcome) await completed(id, outcome, current);
      else notice = '確定結果はまだ確認できません。同じ操作の再試行、または未確定案の取消しができます。';
    } catch (cause) {
      if (!disposed && current === version) error = prepared ? '結果を確認できません。「結果を確認」してください。自動再送は行いません。' : message(cause);
    } finally { if (!disposed && current === version) { busy = false; render(); } }
  }

  /** 任命・再任命時の期間と9項目を編集し、選んだ設定だけを一体保存する。 */
  function edit(role: RoleGrant) {
    if (busy || locked || !view || pending.length) return;
    if (view.appointments?.[role.humanUid]) return;
    const basis = structuredClone(view), basisAt = performance.now(), body = el('div', 'permission-edit-body');
    basis.serverNow = displayClock?.now() ?? basis.serverNow;
    const operationId = crypto.randomUUID(), originalStart = basis.serverNow, originalEnd = basis.snapshot.staffDeadline;
    const values = Object.fromEntries(TEMPORARY_PERMISSIONS.map(key => [key, true])) as Record<TemporaryPermission, boolean>;
    const reappointment = role.role === 'temporary';
    const previousRole = role.role === 'deputy' ? '代理管理者' : '一般受付担当者';
    body.append(el('p', '', `対象：${role.displayName || role.humanUid.slice(-8)}`),
      roleChangeTransition(previousRole, '臨時運営担当者'));
    if (reappointment) body.append(el('p', '', '任期終了した臨時運営担当者を、権限を設定し直して再任命します。'));
    const start = el('input'), end = el('input');
    for (const input of [start, end]) { input.type = 'datetime-local'; input.step = '1'; }
    start.value = localDate(originalStart); end.value = localDate(originalEnd);
    const initialStart = start.value, initialEnd = end.value;
    const startLabel = el('label', 'seat-field', '有効開始'), endLabel = el('label', 'seat-field', '有効終了');
    startLabel.append(start); endLabel.append(end);
    const period = el('div', 'permission-period'); period.append(startLabel, endLabel); body.append(period,
      el('p', 'muted', `日時はこの端末の時刻（${Intl.DateTimeFormat().resolvedOptions().timeZone}）で入力します。`),
      el('p', 'muted', `スタッフ利用期限：${new Date(basis.snapshot.staffDeadline).toLocaleString('ja-JP')}`),
      el('h3', '', '許可する権限'), el('p', 'muted', 'チェックした権限を、任命する内容に含めます。'));
    const allLabel = el('label', 'permission-all'), all = el('input'); all.type = 'checkbox'; all.checked = true;
    allLabel.append(all, el('span', '', 'すべて選択／解除')); body.append(allLabel);
    const checks = new Map<TemporaryPermission, HTMLInputElement>();

    /** 個別の選択数を一括チェックの三状態へ反映する。 */
    function selection() {
      const count = TEMPORARY_PERMISSIONS.filter(key => values[key]).length;
      all.checked = count === 9; all.indeterminate = count > 0 && count < 9;
    }

    for (const key of TEMPORARY_PERMISSIONS) {
      const label = el('label', 'permission-option'), input = el('input'); input.type = 'checkbox'; input.checked = true;
      input.addEventListener('change', () => { values[key] = input.checked; selection(); });
      checks.set(key, input); label.append(input, el('span', '', labels[key])); body.append(label);
    }
    all.addEventListener('change', () => {
      for (const key of TEMPORARY_PERMISSIONS) { values[key] = all.checked; checks.get(key)!.checked = all.checked; }
      selection();
    });
    const validation = formError('任命の設定を確認してください');

    /** 現在の入力をコピーし、確認した9項目を固定案へ含める。 */
    function change(): PendingStaffRole {
      return { targetUid: role.humanUid, input: { operationId, expectedRevision: role.revision, nextRole: 'temporary',
        startsAt: start.value === initialStart ? originalStart : Date.parse(start.value),
        endsAt: end.value === initialEnd ? originalEnd : Date.parse(end.value), initialPermissions: structuredClone(values) } };
    }

    /** 不正な日時と期限を入力中に検出し、確認ボタンの隣に理由を示す。 */
    function validate() {
      const now = basis.serverNow + Math.max(0, Math.floor(performance.now() - basisAt)), input = change().input;
      const missing = [start, end].filter((_, index) => !Number.isFinite(index === 0 ? input.startsAt : input.endsAt));
      if (missing.length) return { reason: '有効開始と有効終了を入力してください。', fields: missing };
      if (input.startsAt >= input.endsAt) return { reason: '有効終了は、有効開始より後の日時にしてください。', fields: [end] };
      if (input.endsAt <= now) return { reason: '有効終了が過去になっています。現在より後の日時にしてください。', fields: [end] };
      if (input.endsAt > basis.snapshot.staffDeadline) return { reason: `有効終了をスタッフ利用期限（${new Date(basis.snapshot.staffDeadline).toLocaleString('ja-JP')}）までにしてください。`, fields: [end] };
      // 見本の本人確認時刻を入力中にも更新し、ページを開いた時刻に左右されないようにする。
      if (preview && now < basis.snapshot.session.expiresAt) {
        basis.snapshot.session.issuedAt = now;
        basis.snapshot.session.humanAuthTime = now;
      }
      try { createRoleChangeRequest(basis.snapshot, role, input, now); return { reason: '' }; }
      catch (cause) { return { reason: message(cause), fields: cause instanceof SeatDomainError && cause.code === 'INVALID_ROLE_PERIOD' ? [start, end] : [] }; }
    }

    /** 変更内容を読み直し、期間と選択した権限を確認してから保存へ進む。 */
    function confirm() {
      if (locked || disposed || !refresh()) return;
      const pending = change(), summary = el('div');
      summary.append(el('p', '', `対象：${role.displayName || role.humanUid.slice(-8)}`),
        roleChangeTransition(previousRole, '臨時運営担当者'),
        el('p', '', `有効期間：${new Date(pending.input.startsAt).toLocaleString('ja-JP')} ～ ${new Date(pending.input.endsAt).toLocaleString('ja-JP')}`));
      const permissions = el('ul', 'appointment-permission-summary'); permissions.setAttribute('aria-label', '任命する権限');
      for (const key of TEMPORARY_PERMISSIONS) {
        const row = el('li', values[key] ? '' : 'permission-summary-off');
        const mark = el('span', `permission-mark ${values[key] ? 'permission-mark-on' : 'permission-mark-off'}`, values[key] ? '○' : '×');
        mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', values[key] ? 'ON' : 'OFF');
        row.append(mark, el('span', '', labels[key])); permissions.append(row);
      }
      summary.append(permissions);
      const feedback = formError('任命の状況を確認してください');
      summary.append(el('p', '', staffAppointment
        ? '本人が任命を受け、使う端末の追加準備を完了すると切り替わります。'
        : 'このスタッフの全ての端末に反映します。'), feedback.element);
      const submit = button(staffAppointment ? '任命を送る' : reappointment ? '再任命する' : '任命する', () => {
        if (staffAppointment) void sendTemporary(pending, submit, feedback);
        else { dialog?.close(); void act(pending, 'save'); }
      });
      dialog?.close(); dialog = showDialog(reappointment ? '再任命の確認' : '任命の確認', summary,
        [submit], 'キャンセル');
    }

    const action = button('変更内容を確認', confirm);
    dialog = showDialog(reappointment ? '臨時運営担当者に再任命' : '臨時運営担当者に任命', body, [action], 'キャンセル');
    dialog.classList.add('permission-edit-dialog'); dialog.querySelector('.dialog-actions')!.before(validation.element);
    const refresh = watchDialogValidity(dialog, [start, end], action, validation, validate);
  }

  /** 解除は期間編集を出さず、直ちに一般受付へ戻す一つの確認操作とする。 */
  function release(role: RoleGrant) {
    if (busy || locked || !view || pending.length) return;
    const basis = structuredClone(view), basisAt = performance.now(), summary = el('div');
    basis.serverNow = displayClock?.now() ?? basis.serverNow;
    const previousRole = role.role === 'deputy' ? '代理管理者' : '臨時運営担当者';
    summary.append(el('p', '', `対象：${role.displayName || role.humanUid.slice(-8)}`),
      roleChangeTransition(previousRole, '一般受付担当者'),
      el('p', '', `${previousRole}を解除し、一般受付に戻します。`),
      el('p', '', `一般受付の利用期限：${new Date(basis.snapshot.staffDeadline).toLocaleString('ja-JP')}`),
      el('p', '', 'このスタッフの全ての端末に反映します。'));
    const id = crypto.randomUUID(), validation = formError('解除の状況を確認してください');

    /** 解除時点の開始時刻を使い、現在の期限・認可を再検査する。 */
    function change(): PendingStaffRole {
      return { targetUid: role.humanUid, input: { operationId: id, expectedRevision: role.revision, nextRole: 'receptionist',
        startsAt: basis.serverNow + Math.max(0, Math.floor(performance.now() - basisAt)), endsAt: basis.snapshot.staffDeadline } };
    }

    /** 解除できない理由を表示し、確定操作も無効にする。 */
    function validate() {
      const pending = change();
      if (role.endsAt <= pending.input.startsAt) return { reason: '臨時任期は終了しました。解除は不要です。' };
      if (preview && pending.input.startsAt < basis.snapshot.session.expiresAt) {
        basis.snapshot.session.issuedAt = pending.input.startsAt;
        basis.snapshot.session.humanAuthTime = pending.input.startsAt;
      }
      try { createRoleChangeRequest(basis.snapshot, role, pending.input, pending.input.startsAt); return { reason: '' }; }
      catch (cause) { return { reason: message(cause) }; }
    }

    const action = button('解除して一般受付へ戻す', () => { if (!refresh()) return; const pending = change(); dialog?.close(); void act(pending, 'save'); });
    dialog = showDialog(`${previousRole}の解除`, summary, [action], 'キャンセル');
    dialog.querySelector('.dialog-actions')!.before(validation.element);
    const refresh = watchDialogValidity(dialog, [], action, validation, validate);
  }


  /** 現在役割と結果未確認の案を分離し、新規変更の重ね送りを防ぐ。 */
  function render() {
    if (disposed) return;
    root.replaceChildren(heading);
    if (preview) root.append(el('p', 'notice', '画面確認用の見本です。実際の権限やスタッフ登録は変更しません。'));
    const alert = formError('スタッフ権限の状態を確認してください');
    alert.show(error);
    const status = el('p', 'muted', busy ? '確認しています…' : notice);
    status.setAttribute('role', 'status');
    const toolbar = actionGroup(button('最新の役割を確認', () => { void load(); }, 'button secondary'));
    toolbar.classList.add('management-toolbar'); root.append(toolbar, alert.element, status);
    if (locked) root.append(el('p', 'notice', '役割変更には最新の認可確認が必要です。'));
    for (const change of pending) {
      const box = el('div', 'notice');
      const actions = actionGroup(button('結果を確認', () => { void act(change, 'query'); }, 'button secondary'));
      box.append(el('p', '', `結果未確認：スタッフ（${change.targetUid.slice(-8)}）`), actions);
      if (!locked) actions.append(button('同じ操作を再試行', () => { void act(change, 'retry'); }, 'button secondary'), button('未確定案を取り消す', () => { void act(change, 'cancel'); }, 'button secondary'));
      root.append(box);
    }
    if (view && !locked) {
      const now = displayClock?.now() ?? view.serverNow;
      if (view.obsolete.length) root.append(el('p', 'notice', `再確認が必要な未確定入力${view.obsolete.length}件は保持しています。再送せず、現在の役割を確認してください。`));
      if (!view.targets.length) root.append(el('p', '', 'この公演のスタッフは登録されていません。'));
      for (const { role } of view.targets) {
        const card = el('section', 'panel staff-role-card');
        const actions = actionGroup();
        const expired = temporaryTermEnded(role, now, view.snapshot.staffDeadline);
        const roleLabel = staffRoleDisplayName(role, now, view.snapshot.staffDeadline);
        const appointment = view.appointments?.[role.humanUid];
        card.append(el('h3', '', role.displayName || roleLabel + '（' + role.humanUid.slice(-8) + '）'));
        if (role.displayName) card.append(el('p', 'pill', roleLabel));
        card.append(
          el('p', 'muted', expired ? '臨時任期は終了しました。' : '有効期間：' + new Date(role.startsAt).toLocaleString('ja-JP') + ' ～ ' + new Date(role.endsAt).toLocaleString('ja-JP')));
        if (!role.active) card.append(el('p', 'notice', 'この本人の役割は無効です。任命で停止解除はできません。'));
        else if (role.role === 'owner' || (role.role === 'deputy' && !staffAppointment)) { root.append(card); continue; }
        else if (now >= view.snapshot.staffDeadline) card.append(el('p', 'notice', '公演のスタッフ利用期限を過ぎています。この公演では任命できません。'));
        else if (role.startsAt > now) card.append(el('p', 'notice', '役割の有効開始前です。'));
        else if (role.endsAt <= now && !expired) card.append(el('p', 'notice', '一般受付の利用期限が過ぎています。再招待の手続きが必要です。'));
        else if (!pending.length) {
          if (staffAppointment) {
            if (appointment) card.append(appointmentProgress(role, appointment));
            else actions.append(button('権限を変更する', () => chooseRole(role, roleLabel, expired), 'button secondary'));
          } else {
            if (expired) actions.append(button('臨時運営担当者に再任命', () => edit(role)));
            else if (role.role === 'receptionist') actions.append(button('臨時運営担当者に任命', () => edit(role)));
            if (role.role === 'temporary' && !expired) actions.append(button('臨時運営担当者を解除', () => release(role), 'button secondary'));
          }
        }
        if (actions.childElementCount) card.append(actions);
        if (deputy && !staffAppointment && !pending.length && view.snapshot.role.role === 'owner'
          && (role.role === 'receptionist' || role.role === 'temporary') && role.active
          && role.startsAt <= now && now < role.endsAt && now < view.snapshot.staffDeadline)
          card.append(deputyActions(role));
        root.append(card);
      }
    }
    for (const control of root.querySelectorAll<HTMLButtonElement>('button'))
      if (!control.closest('.deputy-handoff')) control.disabled = busy;
  }

  // 失効通知では編集中のダイアログも閉じ、保存済み入力と鍵は保持する。
  const unsubscribe = port.onInvalidate(() => { clearDeputyDetails(); displayClock?.dispose(); displayClock = undefined; version++; locked = true; busy = false; view = undefined; dialog?.close(); render(); });

  /** 表示と購読を終了し、保存済みの固定入力・鍵を削除しない。 */
  function dispose() { disposed = true; clearDeputyDetails(); displayClock?.dispose(); version++; dialog?.close(); unsubscribe(); port.dispose(); view = undefined; pending = []; root.replaceChildren(); }

  render(); void load();
  return { element: root, dispose };
}

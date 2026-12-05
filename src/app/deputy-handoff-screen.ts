// 代理管理者への変更案の送信、本人通知と利用開始の画面を扱う。

import { actionGroup, button, el, formError, showDialog } from './dom.ts';
import type { RoleGrant } from '../domain/authorization/types.ts';
import type { DeputyManagerPort, DeputyStaffPort, DeputyChange, DeputyStatus } from './deputy-handoff-types.ts';
import { temporaryPermissionLabels } from './temporary-permission-labels.ts';
import { TEMPORARY_PERMISSIONS } from '../domain/authorization/types.ts';
import { roleChangeTransition } from './role-change-transition.ts';

/** 案に含まれる日時を、この端末のタイムゾーンで表示する。 */
const displayTime = (value: number) => new Date(value).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

/** 日時入力の初期値をこの端末の年月日・時刻で表す。 */
function localDate(value: number) {
  const date = new Date(value);
  return new Date(value - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** 案の確認に必要な公演・役割・期間を表示する。 */
function summary(performance: string, proposal: DeputyChange, includeRole = true) {
  const details = el('dl', 'deputy-details');
  for (const [label, value] of [
    ['公演', performance],
    ...(includeRole ? [['変更後の役割', proposal.temporaryPermissions ? '臨時運営担当者' : '代理管理者']] : []),
    ['有効開始', displayTime(proposal.startsAt)], ['有効終了', displayTime(proposal.endsAt)],
  ]) details.append(el('dt', '', label), el('dd', '', value));
  return details;
}

/** 任命で付与される臨時運営の権限を本人に表示する。 */
function temporaryAccess(proposal: DeputyChange) {
  const permissions = proposal.temporaryPermissions;
  const body = el('div', 'stack');
  if (!permissions) return body;
  body.append(el('h3', '', '付与される権限'));
  const selected = TEMPORARY_PERMISSIONS.filter(key => permissions[key]);
  if (selected.length === 0) body.append(el('p', '', '追加の権限はありません。'));
  else {
    const list = el('ul');
    for (const key of selected) list.append(el('li', '', temporaryPermissionLabels[key]));
    body.append(list);
  }
  return body;
}

/** 状態に応じて、管理者が次に行う操作を案内する。 */
function managerError(cause: unknown) {
  if (cause instanceof Error && cause.message === 'ROLE_APPOINTMENT_ALREADY_PENDING') {
    return 'このスタッフには未確定の任命があります。最新の状態を確認し、必要に応じて先の任命を取り消してください。';
  }
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : '';
  if (code === 'RECENT_AUTH_REQUIRED') return '管理者の本人確認の有効時間が過ぎました。再認証してから開き直してください。';
  if (code === 'DEPUTY_ISSUER_DEVICE_REQUIRED') return 'この変更案を発行した端末で操作してください。';
  return '結果を確認できませんでした。接続と権限を確認し、「最新の状態を確認」で結果を照会してください。';
}

/** 管理者の案作成・結果照会・確定を、別々の明示操作として表示する。 */
export function createDeputyManagerScreen(
  port: DeputyManagerPort, performanceName: string, target: RoleGrant,
  defaults: { now: number; staffDeadline: number }, onCommitted: () => void,
  onStatus: (status: DeputyStatus | null) => void,
  openEditor = false,
) {
  const root = el('section', 'deputy-handoff');
  const detail = el('div', 'deputy-panel');
  const inputErrors = formError('操作を確認してください');
  const message = el('p', 'deputy-status');
  message.setAttribute('role', 'status');
  let pending: DeputyStatus | null = null, statusLoaded = false;
  let draft: { uid: string; proposal: DeputyChange } | undefined;
  let lastAction: { uid: string; id: string } | undefined;
  let busy = false, disposed = false, generation = 0;
  let dialog: HTMLDialogElement | undefined;
  const staffActivation = port.activationByStaff === true;

  /** 古い非同期操作の応答を採用せず、ボタン付近に操作エラーを出す。 */
  async function run(action: (current: () => boolean) => Promise<void>, errors = inputErrors) {
    if (busy || disposed) return;
    busy = true;
    const version = ++generation;
    const current = () => !disposed && version === generation;
    errors.show('');
    root.setAttribute('aria-busy', 'true');
    for (const control of detail.querySelectorAll('button')) control.disabled = true;
    try {
      await action(current);
    } catch (cause) {
      if (current()) errors.show(managerError(cause));
    } finally {
      if (current()) {
        busy = false;
        root.setAttribute('aria-busy', 'false');
        for (const control of detail.querySelectorAll('button')) {
          control.disabled = control.dataset['requiresConfirmation'] === 'true' && !pending?.confirmed;
        }
      }
    }
  }

  /** 選択した人の案だけを照会し、結果不明の操作は同じIDから回復する。 */
  function refresh() {
    void run(async current => {
      const retry = lastAction?.uid === target.humanUid ? lastAction : undefined;
      const result = retry ? await port.result(retry.uid, retry.id) : null;
      const latest = await port.status(target.humanUid);
      if (!current()) return;
      if (result) {
        lastAction = undefined;
        message.textContent = result === 'committed' ? '代理管理者への変更を確定しました。' : '変更案を取り消しました。';
        if (result === 'committed') {
          onCommitted();
          return;
        }
      }
      pending = latest;
      statusLoaded = true;
      if (latest) draft = undefined;
      render();
    });
  }

  /** 入力を確認して案を発行する。通信結果が不明な間は同じ操作IDを維持する。 */
  function edit(target: RoleGrant, reviewed?: DeputyChange) {
    const body = el('div', 'permission-edit-body');
    const errors = formError('入力を確認してください');
    const start = el('input'), end = el('input');
    start.type = end.type = 'datetime-local';
    const existing = draft?.uid === target.humanUid ? draft.proposal : undefined;
    const now = Math.max(Date.now(), defaults.now);
    start.value = localDate(existing?.startsAt ?? reviewed?.startsAt ?? now);
    end.value = localDate(existing?.endsAt ?? reviewed?.endsAt ?? Math.max(defaults.staffDeadline, now + 86_400_000));
    const starts = el('label', 'seat-field', '有効開始'), ends = el('label', 'seat-field', '有効終了');
    starts.append(start);
    ends.append(end);
    const period = el('div', 'permission-period');
    period.append(starts, ends);
    body.append(el('p', '', `${target.displayName || target.humanUid.slice(-8)}さんへの変更案`), period, errors.element);
    const submit = button(staffActivation ? '任命内容を確認' : '変更案を発行', () => {
      const startsAt = new Date(start.value).getTime(), endsAt = new Date(end.value).getTime();
      if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= Math.max(startsAt, Date.now())) {
        errors.show('開始と終了を入力し、終了を開始より後の日時にしてください。', [start, end]);
        return;
      }
      const prior = draft?.uid === target.humanUid ? draft.proposal : undefined;
      const proposal = prior ?? { operationId: crypto.randomUUID(), expectedRevision: target.revision, startsAt, endsAt };
      if (staffActivation && !prior) {
        dialog?.close();
        reviewPublication(proposal);
        return;
      }
      start.disabled = end.disabled = true;
      void publish(proposal, submit, errors);
    });
    if (existing) {
      start.disabled = end.disabled = true;
      submit.textContent = staffActivation ? '同じ任命を送る' : '同じ変更案で再試行';
    }
    dialog = showDialog(staffActivation ? '代理管理者の任命内容を入力' : '代理管理者への変更案', body, [submit]);
  }

  /** 対象者と影響を確認した後の操作でだけ、任命を送る。 */
  function reviewPublication(proposal: DeputyChange) {
    const body = el('div', 'permission-edit-body');
    const errors = formError('操作を確認してください');
    body.append(el('p', '', target.displayName || target.humanUid.slice(-8)),
      roleChangeTransition(target.role === 'temporary' ? '臨時運営担当者' : '一般受付担当者', '代理管理者'),
      summary(performanceName, proposal, false),
      el('p', '', '代理管理者は公演準備や当日の管理操作を代行できます。本人の受理と端末の追加準備が完了すると、任命が確定します。'),
      errors.element);
    const send = button('任命を送る', () => { void publish(proposal, send, errors); });
    const back = button('入力に戻る', () => {
      dialog?.close();
      edit(target, proposal);
    }, 'button secondary');
    dialog = showDialog('代理管理者の任命を確認', body, [send, back]);
  }

  /** 送信した内容を固定し、応答が不明なら同じ操作IDを使う。 */
  async function publish(proposal: DeputyChange, submit: HTMLButtonElement, errors: ReturnType<typeof formError>) {
    if (busy || disposed) return;
    draft = { uid: target.humanUid, proposal };
    submit.disabled = true;
    try {
      await run(async current => {
        const result = await port.publish(target.humanUid, proposal);
        if (!current()) return;
        draft = undefined;
        pending = result;
        message.textContent = staffActivation
          ? '任命を送りました。本人が受理して追加準備を完了すると利用できます。'
          : '変更案を保存しました。対象スタッフの通知に表示されます。';
        render();
        dialog?.close();
      }, errors);
    } finally {
      submit.disabled = false;
    }
  }

  /** 変更案の確定・取消しは、対象と期間を確認してから実行する。 */
  function finish(target: RoleGrant, proposal: DeputyChange, action: 'commit' | 'cancel') {
    const committing = action === 'commit';
    const body = el('div', 'permission-edit-body');
    const errors = formError('操作を確認してください');
    body.append(el('p', '', target.displayName || target.humanUid.slice(-8)), summary(performanceName, proposal),
      el('p', '', committing ? '確定後、スタッフは使用する端末ごとに再準備が必要です。' : '変更案はスタッフの通知から消えます。'), errors.element);
    const submit = button(committing ? '変更を確定' : '変更案を取り消す', () => {
      lastAction = { uid: target.humanUid, id: proposal.operationId };
      submit.disabled = true;
      void run(async current => {
        const outcome = await port.finish(target.humanUid, proposal.operationId, action);
        if (!current()) return;
        lastAction = undefined;
        pending = null;
        message.textContent = outcome === 'committed' ? '代理管理者への変更を確定しました。' : '変更案を取り消しました。';
        dialog?.close();
        if (outcome === 'committed') {
          onCommitted();
          return;
        }
        render();
      }, errors).finally(() => { submit.disabled = false; });
    });
    dialog = showDialog(committing ? '最終確認：代理管理者に変更しますか？' : 'この変更案を取り消しますか？', body, [submit], '戻る');
  }

  /** 本人確認済みの対象と権限の影響を確認し、別の操作で最終確定に進む。 */
  function reviewCommit(proposal: DeputyChange) {
    const body = el('div', 'permission-edit-body');
    body.append(el('p', '', target.displayName || target.humanUid.slice(-8)), summary(performanceName, proposal),
      el('p', '', '代理管理者は公演準備や当日の管理操作を代行できます。このスタッフに任せる内容を確認してください。'));
    const next = button('最終確認へ', () => {
      dialog?.close();
      finish(target, proposal, 'commit');
    });
    dialog = showDialog('代理管理者への変更内容を確認', body, [next], '戻る');
  }

  /** 選んだスタッフの現在の案を表示し、展開だけで再読取りしない。 */
  function render() {
    detail.replaceChildren();
    const status = pending;
    if (statusLoaded || status) onStatus(status);
    const latest = button('最新の状態を確認', refresh, 'button secondary');
    if (!statusLoaded) detail.append(latest);
    else if (!status) {
      const actions = actionGroup(latest);
      if (target.role !== 'deputy') {
        actions.prepend(button(staffActivation ? '代理管理者の任命を作成' : '代理管理者への変更案を作成',
          () => edit(target)));
      }
      detail.append(actions);
    } else if (staffActivation || status.acceptedInvitation) {
      if (status.acceptedInvitation) detail.append(el('p', 'notice', '端末の追加準備待ち'));
      detail.append(summary(performanceName, status.request), actionGroup(latest,
        button('任命を取り消す', () => finish(target, status.request, 'cancel'), 'button secondary')));
    }
    else {
      const commit = button('確定に進む', () => reviewCommit(status.request));
      commit.dataset['requiresConfirmation'] = 'true';
      commit.disabled = !status.confirmed;
      detail.append(summary(performanceName, status.request),
        actionGroup(commit, latest, button('変更案を取り消す', () => finish(target, status.request, 'cancel'), 'button secondary')));
    }
  }

  root.append(inputErrors.element, message, detail);
  const unsubscribe = port.onInvalidate(() => {
    generation++;
    busy = false;
    root.setAttribute('aria-busy', 'false');
    pending = null;
    onStatus(null);
    dialog?.close();
    inputErrors.show('現在の本人・端末を確認し直してから、スタッフ一覧を更新してください。');
    detail.replaceChildren();
  });
  render();
  if (openEditor) edit(target);
  else refresh();

  return {
    element: root,

    /** 公演や利用者の切替時点で表示を終了する。 */
    dispose() { disposed = true; unsubscribe(); dialog?.close(); },
  };
}

/** 通知ベルと、対象スタッフ本人が操作する変更案の画面を作る。 */
export function createDeputyNotification(
  port: DeputyStaffPort, performanceName: string, preview = false, onActivated?: () => void,
) {
  const region = el('div', 'deputy-notification');
  const menu = el('section', 'panel deputy-notification-menu');
  const error = formError('操作を確認してください');
  const status = el('span', 'pill deputy-badge', '対応が必要');
  status.hidden = true;
  let active: DeputyChange | null = null, confirmedId = '', opened = false, failed = false, disposed = false;
  let review: { id: string; render: () => void; dialog: HTMLDialogElement } | undefined;
  let unsubscribe: (() => void) | undefined;

  /** 通知パネルの開閉では追加の読取りを行わない。 */
  function toggle() {
    opened = !opened;
    render();
  }

  const bell = button('通知', toggle, 'button secondary deputy-bell');
  const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  glyph.setAttribute('viewBox', '0 0 24 24');
  glyph.setAttribute('width', '18');
  glyph.setAttribute('height', '18');
  glyph.setAttribute('aria-hidden', 'true');
  const outline = document.createElementNS(glyph.namespaceURI, 'path');
  outline.setAttribute('d', 'M6 9a6 6 0 0 1 12 0v5l2 3H4l2-3zm4 11h4');
  outline.setAttribute('fill', 'none');
  outline.setAttribute('stroke', 'currentColor');
  outline.setAttribute('stroke-width', '1.7');
  outline.setAttribute('stroke-linejoin', 'round');
  glyph.append(outline);
  bell.prepend(glyph);
  bell.append(status);
  menu.id = `deputy-notification-${crypto.randomUUID()}`;
  bell.setAttribute('aria-controls', menu.id);
  region.append(bell, menu);

  /** 案が消えた場合はその場で知らせ、古い案から認証を始めない。 */
  function open(proposal: DeputyChange) {
    const body = el('div', 'permission-edit-body');
    const errors = formError('操作を確認してください');
    const hint = el('p');
    const field = el('label', 'seat-field', '現在のパスワード');
    const password = el('input');
    password.type = 'password';
    password.autocomplete = 'current-password';
    field.append(password);
    const period = el('div', 'permission-period');
    period.append(field);
    let busy = false;
    const preparation = port.preparation;
    const temporary = preparation && Boolean(proposal.temporaryPermissions);
    const action = button('本人確認する', () => {
      if (busy || active?.operationId !== proposal.operationId || disposed) return;
      const value = password.value;
      if (!temporary && !value) {
        errors.show('現在のパスワードを入力してください。', [password]);
        password.focus();
        return;
      }
      password.value = '';
      busy = true;
      errors.show('');
      update();
      const response = temporary ? preparation.acceptTemporary(proposal) : port.confirmPassword(proposal, value);
      void response.then(() => {
        if (active?.operationId === proposal.operationId) confirmedId = proposal.operationId;
      }).catch(cause => {
        if (active?.operationId !== proposal.operationId || !dialog.open) return;
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : '';
        if (['auth/wrong-password', 'auth/invalid-credential', 'auth/invalid-login-credentials'].includes(String(code))) {
          errors.show('パスワードを確認して、もう一度入力してください。', [password]);
          return;
        }
        errors.show('本人確認できませんでした。接続を確認し、解決しない場合は管理者に連絡してください。');
      }).finally(() => { busy = false; if (!disposed && dialog.open) update(); });
    });
    const complete = preparation ? button('追加準備を完了（見本）', () => {
      if (busy || disposed || active?.operationId !== proposal.operationId) return;
      busy = true;
      errors.show('');
      update();
      void preparation.complete(proposal).then(() => {
        if (disposed) return;
        dialog.close();
        onActivated?.();
      }).catch(() => {
        if (!disposed && dialog.open) {
          errors.show('追加準備を確定できませんでした。任命の有効期間と最新の通知を確認してください。');
        }
      }).finally(() => { busy = false; if (!disposed && dialog.open) update(); });
    }) : undefined;
    password.addEventListener('keydown', event => {
      if (event.key === 'Enter') action.click();
    });

    /** 本人確認の進み具合と、この端末で次にできる操作を表示する。 */
    function update() {
      const expired = active?.operationId !== proposal.operationId;
      const confirmed = preparation ? preparation.accepted(proposal.operationId) : confirmedId === proposal.operationId;
      action.hidden = expired || confirmed;
      period.hidden = action.hidden || Boolean(temporary);
      password.disabled = action.disabled = busy;
      action.textContent = busy ? '確認中…' : temporary ? '任命を受理する' : preparation ? '本人確認して受理する' : '本人確認する';
      if (complete) {
        complete.hidden = expired || !confirmed;
        complete.disabled = busy;
      }
      if (expired) {
        password.value = '';
        errors.show('この変更案は終了したか、最新の状態を確認できません。解決しない場合は管理者に連絡してください。');
        hint.textContent = '';
      } else if (confirmed) hint.textContent = preparation
        ? '任命を受理しました。この端末の追加準備が完了するまでは、現在の役割で作業を続けられます。'
        : '本人確認が完了しました。管理者が変更を確定するまで、現在の役割で作業を続けられます。';
      else if (temporary) hint.textContent = '任命内容を確認し、準備できるタイミングで受理してください。';
      else hint.textContent = preview
        ? '見本用の文字を入力してください。実際のパスワードは使用しないでください。'
        : 'スタッフアカウントのパスワードで本人確認します。本人確認の後、管理者が変更を確定します。';
    }

    body.append(summary(performanceName, proposal));
    if (temporary) body.append(temporaryAccess(proposal));
    body.append(hint, period, errors.element);
    const dialog = showDialog(temporary ? '臨時運営担当者への任命' : preparation ? '代理管理者への任命' : '代理管理者への変更案',
      body, complete ? [action, complete] : [action]);
    review = { id: proposal.operationId, render: update, dialog };
    dialog.addEventListener('close', () => { if (review?.dialog === dialog) review = undefined; }, { once: true });
    update();
  }

  /** ベルとパネルへ、現在の案・空状態・確認失敗を反映する。 */
  function render() {
    bell.setAttribute('aria-expanded', String(opened));
    status.hidden = !active;
    menu.hidden = !opened;
    menu.replaceChildren(el('h2', '', '通知'));
    if (active && opened) {
      const proposal = active;
      const label = proposal.temporaryPermissions ? '臨時運営担当者への任命を確認'
        : port.preparation ? '代理管理者への任命を確認' : '代理管理者への変更案を確認';
      menu.append(el('h3', '', '対応が必要'), button(label,
        () => open(proposal), 'button secondary'));
    } else if (failed) {
      menu.append(error.element, button('通知を確認し直す', connect, 'button secondary'));
    } else menu.append(el('p', 'muted', '対応が必要な通知はありません。'));
    review?.render();
  }

  /** この公演に入ったとき、または利用者が確認し直したときに一件だけ購読する。 */
  function connect() {
    unsubscribe?.();
    failed = false;
    unsubscribe = port.watch(proposal => { active = proposal; failed = false; render(); }, () => {
      active = null;
      failed = true;
      error.show('通知を確認できません。接続と端末の状態をご確認ください。');
      render();
    });
    render();
  }

  connect();
  return {
    element: region,

    /** 公演を離れるとき、購読と開いた確認画面を終了する。 */
    dispose() { disposed = true; review?.dialog.close(); unsubscribe?.(); },
  };
}

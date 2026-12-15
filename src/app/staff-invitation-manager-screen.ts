// 管理者が対象公演の招待を発行・再発行・取消しし、端末承認画面へ進む。

import { actionGroup, button, el, formError, issuedLinkCopy, showDialog } from './dom.ts';
import { staffInvitationUrl } from './staff-invitation-url.ts';
import { SeatDomainError } from '../domain/seats/validation.ts';
import type { StaffInvitationInput, StaffInvitationRow } from '../adapters/firebase/staff-invitation-port.ts';

const pageSize = 30;
const defaultInvitationDuration = 30 * 60_000;

export interface StaffInvitationManagerUiPort {
  directory(limit: number): Promise<{
    rows: StaffInvitationRow[]; hasMore: boolean; serverNow: number; staffDeadline: number; canInviteCandidate: boolean;
  }>;
  issue(input: StaffInvitationInput, previous?: StaffInvitationRow): Promise<{ token: string }>;
  cancel(row: StaffInvitationRow): Promise<void>;
  onInvalidate(listener: () => void): () => void;
  renewVerification?: (() => Promise<void>) | undefined;
}

/** 再認証が必要な期限切れを、入力エラーと区別する。 */
function verificationExpired(cause: unknown): boolean {
  return cause instanceof SeatDomainError &&
    ['RECENT_AUTH_REQUIRED', 'SESSION_EXPIRED_OR_INVALID'].includes(cause.code);
}

/** この端末の日時入力に使う分単位の文字列を作る。 */
function localDateTime(time: number) {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** 公演に限った既存招待と、本人へ渡す一回限りのリンク発行を表示する。 */
export function createStaffInvitationManagerScreen(
  port: StaffInvitationManagerUiPort, publicUrl: string, openDevices: () => void, openStaff?: () => void, performanceName?: string,
) {
  const root = el('section', 'panel stack staff-invitation-manager');
  const status = el('p', 'muted');
  status.setAttribute('role', 'status');
  const feedback = formError('スタッフ招待を確認してください');
  let rows: StaffInvitationRow[] = [], more = false, serverNow = 0, staffDeadline = 0, loadedAt = 0, count = pageSize;
  let busy = false, authorized = false, disposed = false, generation = 0;
  let canInviteCandidate = false;
  let dialog: HTMLDialogElement | undefined;
  let renewingDialog: HTMLDialogElement | undefined;

  /** 照会後の版が一致する行だけ表示する。 */
  async function load(limit = count) {
    if (disposed || busy) return;
    const current = ++generation;
    busy = true;
    status.textContent = '招待を確認しています…';
    feedback.show('');
    render();
    try {
      const page = await port.directory(limit);
      if (disposed || current !== generation) return;
      rows = page.rows; more = page.hasMore; serverNow = page.serverNow; staffDeadline = page.staffDeadline;
      canInviteCandidate = page.canInviteCandidate;
      loadedAt = performance.now(); count = limit; authorized = true;
      status.textContent = `${rows.length}件を表示しています。`;
    } catch (cause) {
      if (disposed || current !== generation) return;
      authorized = false; rows = []; more = false;
      feedback.show(invitationError(cause, '最新の招待を確認できません。本人確認または通信状態を確認してください。'));
    } finally {
      if (!disposed && current === generation) { busy = false; render(); }
    }
  }

  /** 本人確認の期限切れと送信結果が不明な状態で、次の操作を案内する。 */
  function invitationError(cause: unknown, fallback: string): string {
    if (verificationExpired(cause)) {
      return '管理者の本人確認の有効時間が過ぎました。再認証してから、もう一度操作してください。';
    }
    return fallback;
  }

  /** 発行直後にだけURLを表示し、コピーしてスタッフ本人へ共有できるようにする。 */
  function showLink(token: string) {
    const body = el('div', 'stack');
    const label = el('label', 'seat-field staff-invitation-link', '招待URL');
    const value = el('input');
    value.readOnly = true; value.value = staffInvitationUrl(publicUrl, token); label.append(value);
    const { guidance, status, copy } = issuedLinkCopy(value);
    body.append(el('p', '', '招待したスタッフ本人に、このリンクを送ってください。'), guidance, label, status);
    dialog = showDialog('招待リンクを発行しました', body, [copy]);
    dialog.addEventListener('close', () => { value.value = ''; }, { once: true });
  }

  /** 発行内容を入力し、同じダイアログで宛先と期限を確認してから送信する。 */
  function showIssue(previous?: StaffInvitationRow, purpose = previous?.purpose) {
    const appointment = purpose === 'deputyAppointment';
    const form = el('form', 'authentication-form');
    const email = el('input');
    email.type = 'email'; email.required = true; email.maxLength = 254; email.value = previous?.email ?? '';
    email.readOnly = Boolean(previous);
    const role = el('select');
    for (const [value, label] of [['receptionist', '一般受付担当者'], ['temporary', '臨時運営担当者']]) {
      const option = el('option', '', label); option.value = value!; role.append(option);
    }
    role.value = previous?.role ?? 'receptionist';
    role.disabled = Boolean(purpose);
    const start = el('input'), end = el('input'), expiry = el('input');
    const openedAt = Math.floor(serverNow + (performance.now() - loadedAt));
    const fields = [
      { field: start, time: (appointment ? previous?.appointmentStartsAt : previous?.startsAt) ?? openedAt },
      { field: end, time: (appointment ? previous?.appointmentEndsAt : previous?.endsAt) ?? staffDeadline },
      { field: expiry, time: previous?.expiresAt ?? Math.min(openedAt + defaultInvitationDuration, staffDeadline) },
    ].map(({ field, time }) => {
      field.type = 'datetime-local';
      field.required = true;
      field.value = localDateTime(time);
      return { field, time, initialValue: field.value };
    });
    const error = formError('入力を確認してください');
    const verificationError = formError('管理者の本人確認が必要です');
    const verificationStatus = el('p', 'muted');
    verificationStatus.setAttribute('role', 'status');
    verificationStatus.hidden = true;
    const renew = port.renewVerification;

    /** 操作可能な入力欄を日本語のラベルに結び付ける。 */
    function label(name: string, control: HTMLElement) {
      const wrapper = el('label', 'seat-field', name);
      wrapper.append(control);
      return wrapper;
    }

    const action = previous ? 'リンクを再発行' : 'リンクを発行';
    const submit = button(appointment ? '任命内容を確認' : action, () => form.requestSubmit());
    const back = button('入力に戻る', returnToInput, 'button secondary invitation-review-back');
    back.hidden = true;
    const confirmation = el('div', 'stack');
    confirmation.hidden = true;
    const refresh = button('本人確認を更新', () => { void refreshVerification(); }, 'button secondary');
    refresh.hidden = true;
    const deadlineHelp = el('p', 'muted', `利用終了は、この公演のスタッフ利用期限（${new Date(staffDeadline).toLocaleString('ja-JP')}）までに設定してください。`);
    deadlineHelp.id = `invitation-deadline-${crypto.randomUUID()}`;
    end.setAttribute('aria-describedby', deadlineHelp.id);
    form.noValidate = true;
    form.append(label('招待先メールアドレス', email));
    form.append(purpose
      ? el('p', 'muted', '参加時の役割は一般受付担当者です。')
      : label('割り当てる役割', role));
    form.append(
      label(appointment ? '任期の開始' : '役割の利用開始', start),
      label(appointment ? '任期の終了' : '役割の利用終了', end), deadlineHelp,
      label('招待リンクの有効期限', expiry), error.element, verificationError.element, verificationStatus);
    const body = el('div', 'stack');
    body.append(form, confirmation);
    dialog = showDialog(previous ? '招待リンクを再発行' : appointment ? '代理管理者として招待' : 'スタッフを招待',
      body, [back, submit, refresh], 'キャンセル');
    const currentDialog = dialog;

    /** 同じ本人の確認を更新し、再送せずに入力中のフォームを操作できる状態へ戻す。 */
    async function refreshVerification() {
      if (!renew || refresh.disabled || disposed || !currentDialog.open) return;
      renewingDialog = currentDialog;
      refresh.disabled = true;
      submit.disabled = true;
      try {
        await renew();
        await load();
        if (!authorized) throw new Error('AUTHORIZATION_RECHECK_REQUIRED');
        if (!currentDialog.open || disposed) return;

        verificationError.show('');
        verificationStatus.textContent = '本人確認を更新しました。入力内容を確認して、リンクを発行してください。';
        verificationStatus.hidden = false;
        submit.disabled = false;
        submit.focus();
        refresh.hidden = true;
      } catch {
        if (currentDialog.open && !disposed) {
          verificationError.show('本人確認を更新できませんでした。接続を確認して、もう一度更新してください。');
        }
      } finally {
        renewingDialog = undefined;
        refresh.disabled = false;
      }
    }

    /** 期限と日時の順序を照合し、修正すべき欄を特定する。 */
    function validate(startsAt: number, endsAt: number, expiresAt: number) {
      if (!email.validity.valid) {
        return { message: 'メールアドレスを正しい形式で入力してください。', fields: [email] };
      }
      const missing = [start, end, expiry].filter((field) => !field.validity.valid);
      if (missing.length) {
        return { message: '利用開始・終了と招待の有効期限を入力してください。', fields: missing };
      }
      if (endsAt > staffDeadline) {
        return { message: '役割の利用終了を、この公演のスタッフ利用期限までに設定してください。', fields: [end] };
      }
      if (startsAt >= endsAt) {
        return { message: '役割の利用終了を、利用開始より後に設定してください。', fields: [end] };
      }
      const now = serverNow + (performance.now() - loadedAt);
      if (expiresAt <= now || expiresAt > endsAt) {
        return { message: '招待リンクの有効期限は、現在より後で役割の利用終了までに設定してください。', fields: [expiry] };
      }
    }

    /** 任命の確認から元の入力へ戻り、宛先や時刻を保持する。 */
    function returnToInput() {
      confirmation.hidden = true;
      form.hidden = false;
      back.hidden = true;
      submit.textContent = '任命内容を確認';
      submit.focus();
    }

    /** 発行前に宛先、任期と付与する役割を表示する。 */
    function reviewAppointment(startsAt: number, endsAt: number, expiresAt: number) {
      const startLabel = new Date(startsAt).toLocaleString('ja-JP');
      const endLabel = new Date(endsAt).toLocaleString('ja-JP');
      const expiryLabel = new Date(expiresAt).toLocaleString('ja-JP');
      confirmation.replaceChildren(el('h3', '', '代理管理者への任命を確認'));
      if (performanceName) confirmation.append(el('p', '', performanceName));
      confirmation.append(
        el('p', '', email.value.trim()),
        el('p', '', `任期 ${startLabel} ～ ${endLabel}`),
        el('p', '', `招待リンクの有効期限 ${expiryLabel}`),
        el('p', '', '追加準備が完了すると、公演の準備や当日の管理操作を代行できるようになります。'));
      form.hidden = true;
      confirmation.hidden = false;
      back.hidden = false;
      submit.textContent = action;
    }

    // 明示的な送信だけを受け取り、入力を作り直さずにエラーを知らせる。
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled || !authorized || disposed) return;
      // 未編集の値は、分表示で省略される秒やミリ秒を維持する。
      const values = fields.map(({ field, time, initialValue }) =>
        field.value === initialValue ? time : new Date(field.value).getTime());
      const [startsAt, endsAt, expiresAt] = values as [number, number, number];
      const validation = validate(startsAt, endsAt, expiresAt);
      if (validation) {
        if (!confirmation.hidden) returnToInput();
        error.show(validation.message, validation.fields);
        validation.fields[0]?.focus();
        return;
      }
      if (appointment && confirmation.hidden) {
        reviewAppointment(startsAt, endsAt, expiresAt);
        return;
      }

      submit.disabled = true;
      error.show('');
      verificationError.show('');
      verificationStatus.hidden = true;
      try {
        const result = await port.issue({
          email: email.value, role: role.value as StaffInvitationInput['role'], expiresAt,
          ...(appointment
            ? { startsAt: openedAt, endsAt: staffDeadline, appointmentStartsAt: startsAt, appointmentEndsAt: endsAt }
            : { startsAt, endsAt }),
          ...(purpose && { purpose }),
        }, previous);
        if (disposed || !authorized || !currentDialog.open) return;
        currentDialog.close();
        showLink(result.token);
        void load();
      } catch (cause) {
        if (!confirmation.hidden) returnToInput();
        if (cause instanceof SeatDomainError && cause.code === 'INVITATION_STAFF_DEADLINE_EXCEEDED') {
          error.show('公演のスタッフ利用期限が変更されました。最新の状態を確認し、利用終了を設定し直してください。', [end]);
          end.focus();
        } else if (cause instanceof SeatDomainError && cause.code === 'STAFF_INVITATION_RECIPIENT_PENDING') {
          error.show('このメールアドレスには招待を発行済みです。一覧の「リンクを再発行」を使ってください。', [email]);
        } else if (cause instanceof SeatDomainError && cause.code === 'STAFF_INVITATION_RECIPIENT_JOINED') {
          error.show('このスタッフはすでにこの公演に参加しています。スタッフ・端末一覧をご確認ください。', [email]);
        } else if (verificationExpired(cause)) {
          verificationError.show(renew
            ? '本人確認の有効時間が過ぎました。「本人確認を更新」を押してください。'
            : '本人確認の有効時間が過ぎました。再認証してから、もう一度操作してください。');
          if (renew) {
            refresh.hidden = false;
            refresh.focus();
          }
        } else {
          error.show('リンクを発行できませんでした。結果が不明な場合は一覧を更新してください。');
        }
      } finally {
        submit.disabled = !refresh.hidden;
      }
    });
  }

  /** 取り消す相手とリンクへの影響を確認し、対象行だけの取消しを依頼する。 */
  function confirmCancel(row: StaffInvitationRow) {
    const body = el('div', 'stack');
    const error = formError('取消しを確認してください');
    body.append(el('p', '', `${row.email} に発行済みのリンクが使えなくなります。`), error.element);
    const execute = button('招待を取り消す', () => { void cancel(); });
    dialog = showDialog('発行済みの招待を取り消す', body, [execute], '戻る');
    const currentDialog = dialog;

    /** 最新版の取消しを確定してから一覧を更新する。 */
    async function cancel() {
      if (execute.disabled || !authorized || disposed) return;
      execute.disabled = true;
      try {
        await port.cancel(row);
        if (disposed) return;
        currentDialog.close();
        void load();
      } catch {
        error.show('招待を取り消せませんでした。現在の一覧を再度確認してください。');
      } finally {
        execute.disabled = false;
      }
    }
  }

  /** カードは1行につき手元の一覧情報だけから描画する。 */
  function render() {
    if (disposed) return;
    root.replaceChildren(el('h1', '', 'スタッフ招待'), status, feedback.element);
    const toolbar = actionGroup(button('最新の状態を確認', () => { void load(); }, 'button secondary'));
    if (authorized) toolbar.prepend(button('スタッフを招待', () => showIssue()),
      ...(openStaff ? [button('スタッフ管理', openStaff, 'button secondary')] : []),
      button('端末管理', openDevices, 'button secondary'));
    if (authorized && canInviteCandidate) {
      toolbar.prepend(button('代理管理者として招待', () => showIssue(undefined, 'deputyAppointment')));
    }
    root.append(toolbar);
    for (const row of rows) {
      const card = el('article', 'panel stack');
      const display = row.expiresAt <= serverNow ? '期限切れ' : '発行済み';
      card.append(el('h2', '', row.email), el('p', 'pill', display));
      if (row.purpose) {
        card.append(el('p', 'pill pill--candidate', row.purpose === 'deputyAppointment' ? '代理管理者への任命' : '代理管理者候補'));
        if (!canInviteCandidate) { root.append(card); continue; }
      }
      const actions = actionGroup();
      actions.append(button('リンクを再発行', () => showIssue(row), 'button secondary'),
        button('取消し', () => confirmCancel(row), 'button secondary'));
      card.append(actions); root.append(card);
    }
    if (more) root.append(button('次の30件を表示', () => { void load(count + pageSize); }, 'button secondary'));
    for (const control of root.querySelectorAll('button')) control.disabled = busy;
  }

  const unsubscribe = port.onInvalidate(() => {
    generation++; authorized = false; rows = []; more = busy = false;
    if (dialog !== renewingDialog) dialog?.close();
    status.textContent = '現在の認可を確認し直してください。';
    render();
  });
  void load();

  /** 離脱時に管理一覧の表示と招待URLを閉じる。 */
  function dispose() {
    disposed = true; generation++;
    dialog?.close(); unsubscribe(); root.replaceChildren();
  }

  return { element: root, dispose };
}

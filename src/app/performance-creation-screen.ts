// 公演基本情報を入力し、作成結果を確認して公演準備へ進む。

import { button, el, formError, showDialog } from './dom.ts';
import { createPerformanceCalendar } from '../domain/authorization/performance-calendar.ts';
import type { NewPerformance, PerformanceSummary } from '../domain/authorization/performance-directory.ts';

type CreatedPerformance = PerformanceSummary & { performanceId: string };
export interface PerformanceCreationPort {
  create(performanceId: string, input: NewPerformance): Promise<CreatedPerformance>;
}

/** 入力を確認し、通信結果が不明な場合も同じ公演IDで確認し直す。 */
export function openPerformanceCreation(
  port: PerformanceCreationPort, environmentId: string, onCreated: (event: CreatedPerformance) => void,
) {
  const body = el('div', 'permission-edit-body');
  const fields = el('div', 'permission-period');
  const error = formError('公演の内容を確認してください');
  const id = crypto.randomUUID();
  let pending = false;
  let fixed: NewPerformance | undefined;

  /** 入力欄と読み上げ用のラベルを一緒に追加する。 */
  function addField(name: string, type = 'text') {
    const label = el('label', 'seat-field', name);
    const input = el('input');
    input.type = type;
    label.append(input);
    fields.append(label);
    return input;
  }

  const name = addField('公演名'), date = addField('公演日', 'date');
  const venue = addField('会場名'), zone = addField('会場のタイムゾーン');
  name.maxLength = venue.maxLength = 120;
  zone.maxLength = 100;
  zone.value = 'Asia/Tokyo';
  body.append(fields, error.element);
  const save = button('公演を作成', () => {
    if (pending) return;
    const input = fixed ?? {
      name: name.value.trim(), performanceDate: date.value, venueName: venue.value.trim(), venueTimeZone: zone.value.trim(),
    };
    if (!input.name || !input.venueName) {
      error.show('公演名と会場名を入力してください。', [name, venue].filter(field => !field.value.trim()));
      return;
    }
    try {
      createPerformanceCalendar({ environmentId, performanceId: id }, input.performanceDate, input.venueTimeZone, 1);
    } catch {
      error.show('公演日と会場のタイムゾーンを確認してください。', [date, zone]);
      return;
    }

    fixed = input;
    pending = true;
    error.show('');
    save.disabled = true;
    close.disabled = true;
    for (const field of [name, date, venue, zone]) field.disabled = true;
    void port.create(id, input).then(result => {
      dialog.close();
      onCreated(result);
    }).catch(() => {
      error.show('公演の作成結果を確認できませんでした。同じ入力で確認し直してください。');
      save.textContent = '同じ公演の結果を確認';
    }).finally(() => { save.disabled = false; close.disabled = false; pending = false; });
  });
  const dialog = showDialog('新しい公演', body, [save], '閉じる');
  const close = dialog.querySelector<HTMLButtonElement>('.dialog-actions button:last-child')!;
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  dialog.addEventListener('click', event => {
    if (pending && event.target === dialog) event.stopImmediatePropagation();
  }, { capture: true });
  return dialog;
}

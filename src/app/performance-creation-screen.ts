// 公演基本情報を入力し、作成結果を確認して公演準備へ進む。

import { button, el, formError, showDialog } from './dom.ts';
import { SeatDomainError } from '../domain/seats/validation.ts';
import { offlineDeadline } from '../domain/authorization/deadline.ts';
import { createPerformanceCalendar } from '../domain/authorization/performance-calendar.ts';
import type { NewPerformance, PerformanceSummary } from '../domain/authorization/performance-directory.ts';

type CreatedPerformance = PerformanceSummary & { performanceId: string };
export interface PerformanceCreationPort {
  create(performanceId: string, input: NewPerformance): Promise<CreatedPerformance>;
  renewVerification?(): Promise<void>;
}

const defaultTimeZone = 'Asia/Tokyo';
const regionLabels: Record<string, string> = {
  Africa: 'アフリカ',
  America: 'アメリカ大陸',
  Antarctica: '南極',
  Arctic: '北極',
  Asia: 'アジア',
  Atlantic: '大西洋',
  Australia: 'オーストラリア',
  Europe: 'ヨーロッパ',
  Indian: 'インド洋',
  Pacific: '太平洋',
};

/** 日本時間を先頭に置き、会場に応じて地域別のタイムゾーンを選べるようにする。 */
function createVenueTimeZoneSelect() {
  const select = el('select');
  select.add(new Option('日本（東京）', defaultTimeZone));
  select.add(new Option('協定世界時（UTC）', 'UTC'));

  const groups = new Map<string, HTMLOptGroupElement>();
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    if (zone === defaultTimeZone || zone === 'UTC') continue;
    const [region, ...places] = zone.split('/');
    const key = region ?? '';
    let group = groups.get(key);
    if (!group) {
      group = el('optgroup');
      group.label = regionLabels[key] ?? 'その他';
      groups.set(key, group);
      select.append(group);
    }
    const name = places.length ? places.join(' / ').replaceAll('_', ' ') : zone;
    group.append(new Option(name, zone));
  }
  select.value = defaultTimeZone;
  return select;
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
  const venue = addField('会場名');
  name.maxLength = venue.maxLength = 120;
  const zoneLabel = el('label', 'seat-field', '会場のタイムゾーン');
  const zone = createVenueTimeZoneSelect();
  zoneLabel.append(zone);
  fields.append(zoneLabel);
  body.append(fields, error.element);
  const save = button('公演を作成', () => {
    if (pending) return;
    const input = fixed ?? {
      name: name.value.trim(), performanceDate: date.value, venueName: venue.value.trim(), venueTimeZone: zone.value,
    };
    if (!input.name || !input.venueName) {
      error.show('公演名と会場名を入力してください。', [name, venue].filter(field => !field.value.trim()));
      return;
    }
    try {
      const calendar = createPerformanceCalendar({ environmentId, performanceId: id }, input.performanceDate, input.venueTimeZone, 1);
      if (Date.now() >= offlineDeadline(calendar.performanceDate, calendar.venueTimeZone)) {
        error.show('公演日を確認してください。スタッフの利用期限を過ぎています。', [date]);
        return;
      }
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
      if (!dialog.open) return;
      dialog.close();
      onCreated(result);
    }).catch((cause: unknown) => {
      if (!dialog.open) return;
      if (cause instanceof SeatDomainError && cause.code === 'INVALID_PERFORMANCE_DATE') {
        fixed = undefined;
        for (const field of [name, date, venue, zone]) field.disabled = false;
        save.textContent = '公演を作成';
        error.show('公演日を確認してください。スタッフの利用期限を過ぎています。', [date]);
      } else if (port.renewVerification && cause instanceof SeatDomainError && cause.code === 'RECENT_AUTH_REQUIRED') {
        error.show('本人確認の有効時間が過ぎました。「本人確認を更新」を押してください。');
        renew.hidden = false;
        renew.focus();
      } else {
        error.show('公演の作成結果を確認できませんでした。同じ入力で確認し直してください。');
        save.textContent = '同じ公演の結果を確認';
      }
    }).finally(() => { save.disabled = !renew.hidden; close.disabled = false; pending = false; });
  });
  const renew = button('本人確認を更新', async () => {
    if (pending || !port.renewVerification) return;
    pending = true;
    renew.disabled = close.disabled = true;
    try {
      await port.renewVerification();
      if (!dialog.open) return;
      renew.hidden = true;
      save.disabled = false;
      error.show('');
      save.focus();
    } catch {
      if (dialog.open) error.show('本人確認を更新できませんでした。もう一度お試しください。');
    } finally {
      renew.disabled = close.disabled = pending = false;
    }
  }, 'button secondary');
  renew.hidden = true;
  const dialog = showDialog('新しい公演', body, [save, renew], '閉じる');
  const close = dialog.querySelector<HTMLButtonElement>('.dialog-actions button:last-child')!;
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  dialog.addEventListener('click', event => {
    if (pending && event.target === dialog) event.stopImmediatePropagation();
  }, { capture: true });
  return dialog;
}

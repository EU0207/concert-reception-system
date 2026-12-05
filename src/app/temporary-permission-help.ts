// 臨時運営担当者へ付与する各権限の説明を、必要なときに表示する。

import { TEMPORARY_PERMISSIONS } from '../domain/authorization/types.ts';
import { el } from './dom.ts';
import { temporaryPermissionDescriptions, temporaryPermissionLabels } from './temporary-permission-labels.ts';

/** 権限を選ぶ入力を保持したまま、全項目の説明を開閉できるようにする。 */
export function temporaryPermissionHelp() {
  const help = el('details', 'temporary-permission-help');
  const list = el('dl');
  for (const key of TEMPORARY_PERMISSIONS) {
    list.append(el('dt', '', temporaryPermissionLabels[key]), el('dd', '', temporaryPermissionDescriptions[key]));
  }
  help.append(el('summary', '', '各権限の説明を見る'), list);
  return help;
}

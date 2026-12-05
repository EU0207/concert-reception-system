// 役割変更のダイアログで、現在の役割と変更先を表示する。

import { el } from './dom.ts';

/** 変更前と変更後を文字でも区別し、変更先を強調する。 */
export function roleChangeTransition(previous: string, next: string) {
  const transition = el('dl', 'role-change-transition');
  const from = el('div', 'role-change-from');
  const arrow = el('span', 'role-change-arrow', '→');
  const to = el('div', 'role-change-to');
  arrow.setAttribute('aria-hidden', 'true');
  const fromName = el('dd', '', previous);
  fromName.append(arrow);
  from.append(el('dt', '', '変更前'), fromName);
  to.append(el('dt', '', '変更後'), el('dd', '', next));
  transition.append(from, to);
  return transition;
}

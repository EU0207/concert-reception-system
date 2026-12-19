// 区画の舞台位置・現行の座標順から、共通の座席キャンバスを構築する。

import type { LayoutCell,LayoutSection } from '../domain/seats/types.ts';
import { el } from './dom.ts';

/** 用途ごとのセルを同じ座標・舞台方向のキャンバスに配置する。 */
export function createSeatGrid(section:LayoutSection,renderCell:(cell:LayoutCell)=>HTMLElement) {
  const canvas=el('div','seat-canvas');
  canvas.dataset.sectionId=section.sectionId;
  const map=el('div',`seat-map stage-${section.stagePosition}`);
  const grid=el('div','seat-grid');
  const rows=Array.from({length:section.rows},()=>el('div','seat-row'));
  // セルの保存順に依存せず、スライドや編集後の現行座標を使用する。
  for(const cell of [...section.cells].sort((a,b)=>a.row-b.row||a.column-b.column)){
    rows[cell.row]?.append(renderCell(cell));
  }
  grid.append(...rows);
  map.append(el('div','seat-stage-label','舞台'),grid);
  canvas.append(map);
  return {canvas,map};
}

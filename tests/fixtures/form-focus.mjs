// フォーカス枠の境界と入力文字までの余白を、実際のブラウザー上で測る。

import { expect } from '@playwright/test';

/** 選択中であること、枠全体が内側にあり文字まで余白があることを確認する。 */
export async function expectInsetFieldFocus(field) {
  await expect(field).toBeFocused();
  const box = await field.evaluate((control) => {
    const style = getComputedStyle(control);
    return {
      visible: style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0,
      outerEdge: Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset),
      innerEdge: -Number.parseFloat(style.outlineOffset),
      textInset: Math.min(
        Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.borderLeftWidth),
        Number.parseFloat(style.paddingRight) + Number.parseFloat(style.borderRightWidth),
        Number.parseFloat(style.paddingTop) + Number.parseFloat(style.borderTopWidth),
        Number.parseFloat(style.paddingBottom) + Number.parseFloat(style.borderBottomWidth),
      ),
    };
  });
  expect(box.visible).toBe(true);
  expect(box.outerEdge).toBeLessThanOrEqual(0);
  expect(box.textInset).toBeGreaterThan(box.innerEdge);
}

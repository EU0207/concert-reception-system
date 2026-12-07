// 認可済みの座席編集画面から、途中で止まった初回確定を同じ下書きで再開する。

import { expect, test } from '@playwright/test';
import { setup } from './management-fixture.mjs';

test('EDITOR105-B01 座席編集画面の確定保存と中断復帰を通常SDKで行う', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await page.evaluate(async ({ scope, binding }) => {
      const { openSeatEditor } = await import('/src/app/seat-editor.ts');
      const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
      const { createLayout, createSection, numberInitial } = await import('/src/domain/seats/layout.ts');
      const port = window.managementPort;
      await port.initializePerformanceControl();
      await port.initializePerformanceBusiness(1);
      const basis = await port.sharedSeats.initialPublication.basis();
      const draft = createSection(createLayout(scope), { name: '架空のホール', rows: 1, columns: 4,
        axis: 'horizontal', seatOrder: 'forward', lines: [{ name: 'A' }] }).after;
      const section = draft.sections[0].section;
      const layout = numberInitial(draft, section.sectionId, Object.fromEntries(section.cells.map((cell) => [cell.cellId, 'seat']))).after;
      const versions = { layoutRevision: 0, controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision,
        assignmentRevision: 0, attendeeRevision: 0, ticketRevision: 0 };
      await createSeatDraftStore(binding, () => {}).saveLocalDraft({ draftId: crypto.randomUUID(), layout, baseVersions: versions }, 0);
      let interrupt = true;
      const transport = port.sharedSeats.initialPublication.transport;
      const publication = { binding, basis, roleRevision: 1, preparedRoleRevision: 1, imageHeads: {},
        assertAuthorized() {}, transport: { ...transport,
          /** 最初の送信の応答が得られず、再度画面を開くまで結果が不明な状態にする。 */
          async send(operation) {
            if (interrupt) {
              interrupt = false;
              throw Error('FICTIONAL_CONNECTION_INTERRUPTED');
            }
            return transport.send(operation);
          },
        } };
      /** 画面の表示を作り直し、メモリーの状態に頼らず端末保存から復帰する。 */
      window.mountLiveSeatEditor = async () => {
        const panel = document.createElement('main');
        panel.className = 'seat-editor-page';
        document.body.replaceChildren(panel);
        return openSeatEditor(panel, scope, async () => 'continue', publication);
      };
      await window.mountLiveSeatEditor();
    }, { scope: fixture.scope, binding: fixture.binding });

    await page.getByRole('button', { name: '確定保存', exact: true }).click();
    await page.getByRole('dialog', { name: '確定保存の確認' }).getByRole('button', { name: '確定する' }).click();
    await expect(page.getByText('確定結果を確認できませんでした。', { exact: false })).toBeVisible();
    await page.evaluate(async () => { await window.mountLiveSeatEditor(); });
    await expect(page.getByText('前回の座席の確定結果を確認できていません。')).toBeVisible();
    const check = page.getByRole('button', { name: '確定結果を確認', exact: true });
    const resume = page.getByRole('button', { name: '座席の確定を再開', exact: true });
    await expect(check).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(resume).toBeDisabled();
    await check.click();
    await expect(resume).toBeEnabled();
    await expect(resume).toHaveCSS('background-color', 'rgb(36, 89, 76)');
    await expect(page.getByText('前回の座席の確定結果を確認できていません。')).toBeVisible();
    const before = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(before.head).toBeUndefined();
    await resume.click();
    await expect(page.getByText('座席を確定しました。座席版 1', { exact: true })).toBeVisible();
    await expect(page.getByText(/この端末に保存済み・確定済み/)).toBeVisible();
    const after = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(after.head.revision).toBe(1);
    expect(Object.keys(after.operations)).toHaveLength(1);
    await page.evaluate(async () => { await window.mountLiveSeatEditor(); });
    await expect(page.getByText('座席を確定しました。座席版 1', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '確定保存', exact: true })).toBeDisabled();
  } finally {
    await fixture.other.close();
  }
});

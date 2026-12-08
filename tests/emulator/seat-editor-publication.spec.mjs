// 認可済みの座席編集画面から、中断した初回確定・下書き共有を同じ操作で再開する。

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
    const interruption = page.getByText('前回の座席確定は結果を受け取る前に中断されました。', { exact: true });
    await expect(interruption).toBeVisible();
    const check = page.getByRole('button', { name: '確定結果を確認', exact: true });
    const resume = page.getByRole('button', { name: '座席の確定を再開', exact: true });
    await expect(check).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(resume).toBeDisabled();
    await check.click();
    await expect(resume).toBeEnabled();
    await expect(resume).toHaveCSS('background-color', 'rgb(36, 89, 76)');
    await expect(interruption).toBeVisible();
    await expect(page.getByText('確定済みの記録が見つかりませんでした。保存済みの座席で確定を再開できます。')).toBeVisible();
    const before = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(before.head).toBeUndefined();
    // 本人確認だけを期限切れにして、RTDBの座席準備へ進む前に原因を案内する。
    const sessionUrl = new URL(fixture.root);
    sessionUrl.pathname = sessionUrl.pathname.replace(/\.json$/, `/sessions/${fixture.binding.deviceUid}/humanAuthTime.json`);
    const oldAuthentication = Date.now() - 16 * 60_000;
    const stale = await fetch(sessionUrl, { method: 'PUT', body: JSON.stringify(oldAuthentication),
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json' } });
    expect(stale.ok).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await window.managementPort.fetchCurrent()).snapshot.session.humanAuthTime)).toBe(oldAuthentication);
    await resume.click();
    await expect(page.getByText('本人確認の有効時間が過ぎました。', { exact: false })).toBeVisible();
    const rejected = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(rejected.head).toBeUndefined();
    expect(rejected.sharedDrafts).toBeUndefined();
    await page.evaluate(async google => {
      const { reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      await reauthenticateFictionalGoogle(window.devicePrincipals, google);
      await window.managementPort.issueSession(Date.now() + 10 * 60_000);
    }, fixture.ownerGoogle);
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

test('EDITOR105-B02 座席編集画面で共有結果を照会し、未確定の下書きを同じIDで共有する', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await page.evaluate(async ({ scope, binding }) => {
      const { openSeatEditor } = await import('/src/app/seat-editor.ts');
      const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
      const { createLayout, createSection } = await import('/src/domain/seats/layout.ts');
      const port = window.managementPort;
      await port.initializePerformanceControl();
      await port.initializePerformanceBusiness(1);
      const initial = port.sharedSeats.initialPublication;
      const basis = await initial.basis();
      const layout = createSection(createLayout(scope), { name: '共有する架空区画', rows: 1, columns: 4,
        axis: 'horizontal', seatOrder: 'forward', lines: [{ name: 'A' }] }).after;
      const baseVersions = { layoutRevision: 0, controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision,
        assignmentRevision: 0, attendeeRevision: 0, ticketRevision: 0 };
      const store = createSeatDraftStore(binding, () => {});
      await store.saveLocalDraft({ draftId: crypto.randomUUID(), layout, baseVersions }, 0);

      let interrupt = true;
      const transport = port.sharedSeats.transport;
      const sharing = { basis, transport: { ...transport,
        /** 最初の共有は送信前に中断し、保留したIDを確認できるようにする。 */
        async send(operation) {
          if (interrupt) {
            interrupt = false;
            throw Error('FICTIONAL_CONNECTION_INTERRUPTED');
          }
          return transport.send(operation);
        } } };
      window.getPendingShareId = async () => (await store.loadLocalDraft()).pendingShareId;
      /** 画面を作り直し、端末保存された共有操作から再開する。 */
      window.mountLiveSeatEditor = async () => {
        const panel = document.createElement('main');
        panel.className = 'seat-editor-page';
        document.body.replaceChildren(panel);
        return openSeatEditor(panel, scope, async () => 'continue', { binding, basis, sharing, transport: initial.transport,
          roleRevision: 1, preparedRoleRevision: 1, imageHeads: {}, assertAuthorized() {} });
      };
      await window.mountLiveSeatEditor();
    }, { scope: fixture.scope, binding: fixture.binding });

    const share = page.getByRole('button', { name: '下書きを共有', exact: true });
    await share.click();
    await page.getByRole('dialog').getByRole('button', { name: '共有する', exact: true }).click();
    await expect(page.getByText('共有結果を確認できませんでした。', { exact: false })).toBeVisible();
    const operationId = await page.evaluate(() => window.getPendingShareId());
    expect(operationId).toBeTruthy();

    await page.evaluate(async () => { await window.mountLiveSeatEditor(); });
    await expect(page.getByText('前回の下書き共有は結果を受け取る前に中断されました。')).toBeVisible();
    const resume = page.getByRole('button', { name: '下書きの共有を再開', exact: true });
    await expect(resume).toBeDisabled();
    await page.getByRole('button', { name: '共有結果を確認', exact: true }).click();
    await expect(resume).toBeEnabled();
    const before = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(before.sharedHead).toBeUndefined();

    await resume.click();
    await expect(page.getByText('下書きを共有しました。共有版 1（未確定）')).toBeVisible();
    const after = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(after.sharedHead).toMatchObject({ operationId, revision: 1 });
    expect(Object.keys(after.sharedOperations)).toEqual([operationId]);
    expect(after.head).toBeUndefined();
    await page.evaluate(async () => { await window.mountLiveSeatEditor(); });
    await expect(page.getByText('下書きを共有しました。共有版 1（未確定）')).toBeVisible();
    await share.click();
    await expect(page.getByRole('dialog')).toContainText('共有版 1 を更新します。');
  } finally {
    await fixture.other.close();
  }
});

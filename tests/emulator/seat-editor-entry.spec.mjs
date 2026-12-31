// 通常のログイン画面と同じFirebase SDKで、端末準備と座席編集の状態境界を確認する。

import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { setup } from './management-fixture.mjs';

test('SEAT263-B01 ログインしても未承認端末の座席編集は開かず、準備後に開き停止時に閉じる', async ({ page, browser }) => {
  const fixture = await setup(page, browser, false);
  const { target, scope, staff, staffDevice } = fixture;
  const binding = { ...scope, humanUid: staff.uid, deviceUid: staffDevice, storageEpoch: randomUUID() };
  const headers = { authorization: 'Bearer owner', 'content-type': 'application/json' };
  try {
    await page.evaluate(async () => {
      await window.managementPort.initializePerformanceControl();
      await window.managementPort.initializePerformanceBusiness(1);
    });
    await target.evaluate(async (scope) => {
      const { createAuthenticationUiPort } = await import('/src/adapters/firebase/authentication-ui-port.ts');
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const { createSeatEditorEntry } = await import('/src/app/seat-editor-management.ts');
      const { signOutHuman } = await import('/src/adapters/firebase/principals.ts');
      const principals = window.devicePrincipals;
      window.staffPort.dispose();
      await signOutHuman(principals);
      window.seatConnections = 0;
      const entry = createSeatEditorEntry(createAuthenticationUiPort(principals), () => {
        window.seatConnections++;
        return createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
      }, '0.1.0', async () => 'continue');
      document.body.replaceChildren(entry.element);
    }, scope);

    const open = target.getByRole('button', { name: '座席編集を開く', exact: true });
    await expect(open).toBeHidden();
    await target.getByLabel('メールアドレス').fill(staff.email);
    await target.getByLabel('パスワード', { exact: true }).fill(staff.password);
    await target.getByRole('button', { name: 'メールでログイン' }).click();
    await expect(open).toBeVisible();
    expect(await target.evaluate(() => window.seatConnections)).toBe(0);
    await open.click();
    await expect(target.getByText('座席編集を開けませんでした。', { exact: false })).toBeVisible();
    await expect(target.getByRole('button', { name: '区画を追加' })).toBeHidden();
    await target.getByRole('button', { name: 'ログイン画面に戻る' }).click();

    const now = Date.now();
    const approved = await fetch(fixture.root, { method: 'PATCH', headers, body: JSON.stringify({
      ['roles/' + staff.uid]: { ...scope, humanUid: staff.uid, role: 'deputy', revision: 1, active: true,
        startsAt: now - 1000, endsAt: now + 10 * 60_000 },
      ['devices/' + staffDevice]: { ...binding, schemaVersion: 2, active: true, approved: true, retired: false,
        preparedRole: 'deputy', preparedRoleRevision: 1, revision: 1 },
    }) });
    expect(approved.ok).toBe(true);
    await target.evaluate(async (binding) => {
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const { createLayout, createSection } = await import('/src/domain/seats/layout.ts');
      const scope = { environmentId: binding.environmentId, performanceId: binding.performanceId };
      const port = await createAuthorizationPort(window.devicePrincipals, scope, { emulatorDatabasePort: 9100 });
      await port.issueSession(Date.now() + 5 * 60_000);
      await ensureDeviceKey(binding, true);
      const basis = await port.sharedSeats.initialPublication.basis();
      const layout = createSection(createLayout(scope), { name: '架空の座席区画', rows: 1, columns: 2,
        axis: 'horizontal', seatOrder: 'forward', lines: [{ name: 'A' }] }).after;
      const baseVersions = { layoutRevision: 0, controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision,
        assignmentRevision: 0, attendeeRevision: 0, ticketRevision: 0 };
      const store = createSeatDraftStore(binding, () => {});
      await store.saveLocalDraft({ draftId: crypto.randomUUID(), layout, baseVersions }, 0);
      window.draftStillSaved = async () => (await store.loadLocalDraft()).localRevision === 2;
      port.dispose();
    }, binding);

    await open.click();
    await expect(target.getByRole('heading', { name: '架空の座席区画' })).toBeVisible();
    const renewed=await target.evaluate(async ()=>{
      const {refreshFictionalTokens}=await import('/tests/emulator/sdk-fixture.mjs');
      return refreshFictionalTokens(window.devicePrincipals);
    });
    expect(renewed).toBeTruthy();
    await expect(target.getByRole('heading', { name: '架空の座席区画' })).toBeVisible();
    await target.getByRole('button', { name: '下書きを共有', exact: true }).click();
    await target.getByRole('dialog').getByRole('button', { name: '共有する' }).click();
    await expect(target.getByText('下書きを共有しました。共有版 1（未確定）')).toBeVisible();
    await target.getByRole('button', { name: '区画名を変更' }).click();
    await expect(target.getByRole('dialog')).toBeVisible();
    const stopped = await fetch(fixture.root, { method: 'PATCH', headers,
      body: JSON.stringify({ ['devices/' + staffDevice + '/active']: false }) });
    expect(stopped.ok).toBe(true);
    await expect(target.getByRole('dialog')).toBeHidden();
    await expect(target.getByRole('heading', { name: '架空の座席区画' })).toBeHidden();
    await expect(target.getByText('本人・端末または権限の状態が変わりました。', { exact: false })).toBeVisible();
    expect(await target.evaluate(() => window.draftStillSaved())).toBe(true);
  } finally {
    await fixture.other.close();
  }
});

// 架空本人とローカルAuth・RTDBで、代理変更の通知・パスワード再認証・確定を一続きに試験する。

import { test, expect } from '@playwright/test';
import { setup } from './management-fixture.mjs';

/** 本人向けの参照だけを計測し、Auth・通信の付帯データは含めない。 */
function measureDeputyNotification(page) {
  const measurements = { subscriptions: [], detached: [], reads: [], bytes: [] };
  page.on('websocket', socket => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const { d: message } = JSON.parse(payload);
      const path = message?.b?.p;
      if (!path?.includes('/deputyChangeByTarget')) return;
      if (message.a === 'q') measurements.subscriptions.push(path);
      if (message.a === 'n') measurements.detached.push(path);
      if (message.a === 'g') measurements.reads.push(path);
    });
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const { d: message } = JSON.parse(payload);
      if (message?.a === 'd' && message.b?.p?.includes('/deputyChangeByTarget/') && message.b.d)
        measurements.bytes.push(Buffer.byteLength(JSON.stringify(message.b.d)));
    });
  });
  return measurements;
}

/** 承認済みの端末で、製品の管理画面とスタッフ通知を開く。 */
async function mount(page, f) {
  await page.evaluate(async ({ binding, deviceUid }) => {
    const { createStaffRoleManagement } = await import('/src/app/staff-role-management.ts');
    const { createAuthorizationOperationJournal } = await import('/src/storage/authorization-operations.ts');
    const journal = createAuthorizationOperationJournal(binding);
    const id = crypto.randomUUID();
    await window.managementPort.devices.prepare({
      operationId: id, targetDeviceUid: deviceUid, expectedRevision: 1, kind: 'approve', replacementDeviceUid: '',
    }, journal, () => {});
    await window.managementPort.devices.commit(id, journal, () => {});
    const roles = window.managementPort.roles;
    const commit = roles.commit;
    roles.commit = async (...input) => {
      const result = await commit(...input);
      if (window.loseDeputyCommitReply) {
        window.loseDeputyCommitReply = false;
        throw Error('FICTIONAL_REPLY_LOST');
      }
      return result;
    };
    const screen = createStaffRoleManagement(window.managementPort, binding, '架空公演');
    document.body.replaceChildren(screen.element);
  }, { binding: f.binding, deviceUid: f.staffDevice });
  await f.target.evaluate(async ({ scope, uid }) => {
    const { createDeputyStaffPort } = await import('/src/adapters/firebase/deputy-handoff-ui-port.ts');
    const { createDeputyNotification } = await import('/src/app/deputy-handoff-screen.ts');
    await window.staffPort.issueSession(Date.now() + 600_000);
    const { snapshot } = await window.staffPort.fetchCurrent();
    window.deputyNotification = createDeputyNotification(createDeputyStaffPort(window.staffPort, window.devicePrincipals, {
      ...scope, humanUid: uid, deviceUid: snapshot.deviceAuthUid, storageEpoch: snapshot.device.storageEpoch,
    }), '架空公演');
    document.body.replaceChildren(window.deputyNotification.element);
  }, { scope: f.scope, uid: f.staff.uid });
}

/** テスト公演の記録をローカルのエミュレーター管理経路で照合する。 */
async function data(f) {
  return (await fetch(f.root, { headers: { authorization: 'Bearer owner' } })).json();
}

test('DEPUTY339-S01 メール未確認のスタッフが通知を開き、同一UIDのパスワード再認証後に管理者が確定する', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const instrumentation = [];
  const managerReads = measureDeputyNotification(page);
  // 端末ページがSDKを起動する前から購読を測る。
  const trackedBrowser = {
    async newContext() {
      const context = await browser.newContext();
      context.on('page', target => instrumentation.push(measureDeputyNotification(target)));
      return context;
    },
  };
  const f = await setup(page, trackedBrowser, false);
  try {
    await mount(page, f);
    const { target } = f;
    const row = page.locator('.staff-role-card').filter({ hasText: f.staff.uid.slice(-8) });
    await expect(page.locator('.staff-role-card')).toHaveCount(2);
    expect(managerReads.reads).toEqual([]);
    await row.locator('summary').click();
    await expect(row.getByRole('button', { name: '代理管理者への変更案を作成' })).toBeVisible();
    expect(managerReads.reads).toHaveLength(1);
    await row.locator('summary').click();
    await row.locator('summary').click();
    await expect(row.getByRole('button', { name: '代理管理者への変更案を作成' })).toBeVisible();
    expect(managerReads.reads).toHaveLength(1);
    await page.getByRole('button', { name: '代理管理者への変更案を作成' }).click();
    await page.getByRole('button', { name: '変更案を発行' }).click();
    await expect(page.getByText('本人確認待ち', { exact: true })).toBeVisible();
    await row.locator('summary').click();
    await expect(row.getByText('本人確認待ち', { exact: true })).toBeVisible();
    await row.locator('summary').click();
    await expect(page.getByRole('button', { name: '確定に進む' })).toBeDisabled();
    await expect(target.getByRole('button', { name: '通知 対応が必要' })).toBeVisible();
    for (let attempt = 0; attempt < 2; attempt++) {
      await target.getByRole('button', { name: '通知 対応が必要' }).click();
      await target.getByRole('button', { name: '代理管理者への変更案を確認' }).click();
      await expect(target.getByRole('dialog').getByText('架空公演')).toBeVisible();
      if (attempt === 0) {
        await target.getByRole('button', { name: '閉じる', exact: true }).click();
        await target.getByRole('button', { name: '通知 対応が必要' }).click();
      }
    }
    const measurements = instrumentation[0], path = `/environments/${f.scope.environmentId}/performances/${f.scope.performanceId}/deputyChangeByTarget/${f.staff.uid}`;
    expect(measurements.subscriptions).toEqual([path]);
    expect(measurements.reads).toEqual([]);
    const proposed = (await data(f)).deputyChangeByTarget[f.staff.uid];
    expect(measurements.bytes).toEqual([Buffer.byteLength(JSON.stringify(proposed))]);
    console.info(`DEPUTY339 usage: 1 subscription, ${measurements.bytes[0]} JSON bytes, 0 get on reopen`);

    await target.getByLabel('現在のパスワード').fill('incorrect-fictional-password');
    await target.getByRole('button', { name: '本人確認する', exact: true }).click();
    await expect(target.getByRole('dialog').getByRole('alert')).toContainText('パスワードを確認して');
    expect((await data(f)).roleChangeAcceptances).toBeUndefined();

    await target.getByLabel('現在のパスワード').fill(f.staff.password);
    await target.getByRole('button', { name: '本人確認する', exact: true }).click();
    await expect(target.getByText('本人確認が完了しました。', { exact: false })).toBeVisible();
    expect(await target.evaluate(() => window.devicePrincipals.humanAuth.currentUser.uid)).toBe(f.staff.uid);
    expect((await data(f)).roles[f.staff.uid].role).toBe('receptionist');
    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    await expect(page.getByText('本人確認済み', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '確定に進む' }).click();
    await page.getByRole('button', { name: '最終確認へ' }).click();
    await page.evaluate(() => { window.loseDeputyCommitReply = true; });
    await page.getByRole('button', { name: '変更を確定', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('結果を確認できませんでした。');
    await page.getByRole('button', { name: '戻る', exact: true }).click();
    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    await expect(page.getByText('代理管理者への変更を確定しました。')).toBeVisible();
    const committed = await data(f);
    expect(committed.roles[f.staff.uid]).toMatchObject({ role: 'deputy', revision: 2 });
    expect(committed.devices[f.staffDevice].preparedRoleRevision).not.toBe(2);
    expect(committed.deputyChangeByTarget).toBeUndefined();
    expect(committed.roleChangeAcceptances[proposed.operationId]).toMatchObject({ provider: 'password', targetUid: f.staff.uid });
    const session = await target.evaluate(async () => window.staffPort.issueSession(Date.now() + 300_000));
    expect(session).toMatchObject({ authProvider: 'password', emailVerified: false, roleRevision: 2 });
    await expect(target.evaluate(async () => window.staffPort.roles.listStaffRoles())).rejects.toThrow();
    expect(Object.keys(committed.authorizationAudit)).toEqual([proposed.operationId]);
    await target.evaluate(() => window.deputyNotification.dispose());
    await expect.poll(() => measurements.detached).toEqual([path]);
  } finally {
    await f.other.close();
  }
});

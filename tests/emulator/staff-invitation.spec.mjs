// 通常SDKで公演招待を発行し、役割のないスタッフが受諾して端末申請する経路を確認する。

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { person, principals, setup } from './management-fixture.mjs';
import { staffInvitationUrl } from '../../src/app/staff-invitation-url.ts';
import { ownerDeviceLinkDigest } from '../../src/domain/authorization/device-registration.ts';
import { expectInsetFieldFocus } from '../fixtures/form-focus.mjs';

/** 試験用の公演台帳から、受諾後の役割と端末状態を照合する。 */
async function readPerformance(fixture) {
  return (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
}

/** 公演の割当がない状態で、対象スタッフのブラウザーから招待を開く。 */
async function openInvitation(page, scope, token) {
  return page.evaluate(async ({ scope, token }) => {
    const { createFirebaseInvitationAcceptance } = await import('/src/adapters/firebase/authorization-port.ts');
    window.invitationPort = await createFirebaseInvitationAcceptance(window.devicePrincipals, scope.environmentId, { emulatorDatabasePort: 9100 });
    return window.invitationPort.open(token);
  }, { scope, token });
}

/** 招待URLから、公開情報を表示せずに受諾画面をローカル試験用の入口へ接続する。 */
async function mountInvitation(page, url, settings, interruptDeviceRequest = false) {
  await page.goto(url);
  await page.waitForFunction(() => window.deviceFixtureReady === true);
  await page.evaluate(async ({ settings, interruptDeviceRequest }) => {
    const { takeStaffInvitationToken } = await import('/src/app/staff-invitation-url.ts');
    const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
    const { createStaffInvitationUiPort } = await import('/src/adapters/firebase/staff-invitation-ui-port.ts');
    const { createStaffInvitationScreen } = await import('/src/app/staff-invitation-screen.ts');
    const token = takeStaffInvitationToken(new URL(location.href), () => history.replaceState(null, '', '#/staff-invitation'));
    const principals = createFirebasePrincipals(settings, 9291);
    const port = createStaffInvitationUiPort(principals, settings.environmentId, { emulatorDatabasePort: 9100 });
    if (interruptDeviceRequest) {
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      /** 仮登録の応答を受けた後、本人証明の前に端末申請が中断した状態を作る。 */
      port.requestDevice = async (performanceId) => {
        const authorization = await createAuthorizationPort(principals, { environmentId: settings.environmentId, performanceId }, { emulatorDatabasePort: 9100 });
        try { await authorization.registration.request(); }
        finally { authorization.dispose(); }
        throw Error('TEST_DEVICE_REQUEST_INTERRUPTED');
      };
    }
    const performanceId = /^#\/staff-participation\/([a-f0-9-]{36})$/.exec(location.hash)?.[1];
    const screen = createStaffInvitationScreen(port, token ? { token } : { performanceId }, id => {
      history.replaceState(null, '', '#/staff-participation/' + id);
    });
    document.body.replaceChildren(screen.element);
    window.invitedHumanAuth = principals.humanAuth;
    window.invitationPrincipals = principals;
  }, { settings, interruptDeviceRequest });
}

/** 初回登録・既存ログインの両方で、受理後の復帰と準備前の取消しを確認する。 */
async function verifyDeputyInvitation(page, browser, existingAccount, activate = false) {
  const fixture = await setup(page, browser);
  const incomingContext = await browser.newContext();
  try {
    // 座席編集にも進むケースでは、製品SDKで公演作成時の保存基盤を初期化する。
    if (activate) await page.evaluate(async () => {
      await window.managementPort.initializePerformanceControl();
      await window.managementPort.initializePerformanceBusiness(1);
    });
    const incoming = await incomingContext.newPage();
    const preparationReads = [];
    incoming.on('websocket', socket => {
      if (new URL(socket.url()).port !== '9100') return;
      socket.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string' || !payload.startsWith('{')) return;
        const { d: request } = JSON.parse(payload);
        if (request?.a !== 'g') return;
        const path = request.b?.p;
        if (typeof path === 'string' && /\/invitedDeputyAppointments\/[^/]+$/.test(path)) preparationReads.push('appointment');
        if (typeof path === 'string' && /\/invitedDeputyActivationResults\/[^/]+$/.test(path)) preparationReads.push('activation-result');
        for (const field of ['summary/name', 'control/calendar', 'control/calendar/calendarRevision']) {
          if (path?.endsWith('/' + field)) preparationReads.push(field);
        }
      });
    });
    const recipient = existingAccount ? await person(false) : { email: `fictional-${randomUUID()}@example.invalid`, password: 'Fictional123' };
    const summaryUrl = new URL(fixture.root);
    summaryUrl.pathname = summaryUrl.pathname.replace(/\.json$/, '/summary/name.json');
    const summary = await fetch(summaryUrl, { method: 'PUT', headers: { authorization: 'Bearer owner' },
      body: JSON.stringify('架空の公演') });
    expect(summary.status).toBe(200);

    const { token, inviteId } = await page.evaluate(({ email, activate }) => {
      const now = Date.now();
      return window.managementPort.staffInvitations.issue({
        email, role: 'receptionist', purpose: 'deputyAppointment',
        startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 300_000,
        appointmentStartsAt: activate ? now - 1000 : now + 10_000, appointmentEndsAt: now + 240_000,
      });
    }, { email: recipient.email, activate });
    const publicPage = 'http://127.0.0.1:4181/tests/emulator/device-management-fixture.html';
    await mountInvitation(incoming, staffInvitationUrl(publicPage, token), fixture.settings, true);
    await incoming.getByRole('button', { name: existingAccount ? 'アカウントをお持ちの方' : '初めて利用する方' }).click();
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(recipient.email);
    await incoming.getByLabel('パスワード', { exact: true }).fill(recipient.password);
    if (!existingAccount) await incoming.getByLabel('表示名').fill('代理の確認スタッフ');
    await incoming.getByRole('button', { name: existingAccount ? 'メールでログイン' : '初回登録', exact: true }).click();
    await expect(incoming.getByText('架空の公演', { exact: true })).toBeVisible();
    if (existingAccount) await incoming.getByLabel('表示名').fill('代理の確認スタッフ');
    const uid = await incoming.evaluate(() => window.invitedHumanAuth.currentUser.uid);
    await incoming.getByRole('button', { name: '任命を受け、端末の承認を申請する' }).click();
    await expect(incoming.getByText(/端末の承認申請を確認できません/)).toBeVisible();

    const accepted = await readPerformance(fixture);
    expect(accepted.roles[uid]).toMatchObject({ role: 'receptionist', lastOperationId: inviteId, revision: 1 });
    expect(accepted.staffInvitations?.[inviteId]).toBeUndefined();
    expect(accepted.invitedDeputyAppointments[uid]).toMatchObject({ invitationId: inviteId, invitationRevision: 1, roleRevision: 1 });
    const request = Object.values(accepted.deviceRegistrationRequests).find(entry => entry.humanUid === uid);
    expect(request).toBeTruthy();
    expect(accepted.devices[request.deviceUid]).toBeUndefined();
    await mountInvitation(incoming, publicPage + '#/staff-participation/' + fixture.scope.performanceId, fixture.settings);
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('端末の承認待ちです。', { exact: true })).toBeVisible();
    const resumed = await readPerformance(fixture);
    expect(resumed.deviceRegistrationRequests[request.deviceUid]).toEqual(request);
    expect(resumed.devices[request.deviceUid]).toMatchObject({ approved: false, preparedRoleRevision: 0 });
    expect(resumed.invitedDeputyAppointments[uid]).toEqual(accepted.invitedDeputyAppointments[uid]);
    const preparationId = randomUUID();
    await expect(prepareInvitedDevice(incoming, fixture.scope, preparationId)).rejects.toThrow(/DEVICE_UNAVAILABLE/);
    expect(preparationReads).toEqual([]);

    await mountManager(page, fixture);
    await page.getByRole('button', { name: '端末管理' }).click();
    const device = page.locator('.device-card').filter({ hasText: request.deviceUid.slice(-8) });
    await device.getByRole('button', { name: '承認', exact: true }).click();
    await page.getByRole('dialog', { name: '端末の承認' }).getByRole('button', { name: '承認する' }).click();
    await expect(page.getByRole('dialog', { name: '変更しました' })).toBeVisible();
    const approved = await readPerformance(fixture);
    expect(approved.devices[request.deviceUid]).toMatchObject({ approved: true, preparedRoleRevision: 0 });
    expect(approved.roles[uid].role).toBe('receptionist');
    await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();

    if (activate) {
      await expect(readDeputySeatEditingBasis(incoming, fixture.scope)).rejects.toThrow();
      await incoming.getByRole('button', { name: '承認状況を確認', exact: true }).click();
      const start = incoming.getByRole('button', { name: '代理管理者として利用を開始', exact: true });
      await expect(start).toBeVisible();
      expect(preparationReads).toEqual([]);
      await start.click();
      await expect(incoming.getByText('この端末で代理管理者として利用できます。', { exact: true })).toBeVisible();
      const saved = await readPerformance(fixture);
      expect(saved.invitedDeputyAppointments?.[uid]).toBeUndefined();
      expect(saved.roles[uid]).toMatchObject({ role: 'deputy', revision: 2 });
      expect(saved.devices[request.deviceUid]).toMatchObject({ approved: true, preparedRole: 'deputy', preparedRoleRevision: 2 });
      expect(saved.sessions[request.deviceUid]).toMatchObject({ active: true, roleRevision: 2 });
      expect(saved.invitedDeputyActivationResults[inviteId]).toMatchObject({ preparationId: inviteId, appointmentId: inviteId,
        deviceUid: request.deviceUid, humanUid: uid, roleRevision: 2 });
      await expect(readDeputySeatEditingBasis(incoming, fixture.scope)).resolves.toMatchObject({ ...fixture.scope,
        baseLayoutRevision: 0, expectedSharedRevision: 0, calendarRevision: 1 });
      preparationReads.length = 0;
      await mountInvitation(incoming, publicPage + '#/staff-participation/' + fixture.scope.performanceId, fixture.settings);
      await incoming.getByRole('button', { name: 'この端末の承認を申請', exact: true }).click();
      await start.click();
      await expect(incoming.getByText('この端末で代理管理者として利用できます。', { exact: true })).toBeVisible();
      expect(preparationReads).toEqual(['activation-result']);
      const verified = await readPerformance(fixture);
      expect(verified.invitedDeputyActivationResults[inviteId]).toEqual(saved.invitedDeputyActivationResults[inviteId]);
      return;
    }

    const prepared = await prepareInvitedDevice(incoming, fixture.scope, preparationId, true);
    expect(prepared).toMatchObject({ preparationId, appointmentId: inviteId, humanUid: uid, deviceUid: request.deviceUid,
      dataVersion: { layoutRevision: 0, commitRevision: 0, viewRevision: 0, calendarRevision: 1 }, recordCount: 2 });
    const retried = await prepareInvitedDevice(incoming, fixture.scope, preparationId);
    expect(retried).toEqual(prepared);
    expect(preparationReads.sort()).toEqual(['appointment', 'appointment', 'control/calendar', 'control/calendar/calendarRevision', 'summary/name']);
    if (!existingAccount) {
      const layoutUrl = new URL(fixture.root);
      layoutUrl.pathname = layoutUrl.pathname.replace(/\.json$/, '/head/revision.json');
      const initialized = await fetch(layoutUrl, { method: 'PUT', headers: { authorization: 'Bearer owner' }, body: '1' });
      expect(initialized.status).toBe(200);
      await expect(prepareInvitedDevice(incoming, fixture.scope, preparationId)).rejects.toThrow(/permission/i);
    }

    await page.evaluate(async binding => {
      const { createStaffRoleManagement } = await import('/src/app/staff-role-management.ts');
      const screen = createStaffRoleManagement(window.managementPort, binding, '架空の公演');
      document.body.replaceChildren(screen.element);
    }, fixture.binding);
    const row = page.locator('.staff-role-card').filter({ hasText: '代理の確認スタッフ' });
    await row.getByText('代理管理者への変更', { exact: true }).click();
    await expect(row.getByText('端末の追加準備待ち').first()).toBeVisible();
    await expect(row.getByRole('button', { name: '確定に進む' })).toHaveCount(0);
    await row.getByRole('button', { name: '任命を取り消す' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '変更案を取り消す' }).click();
    await expect(row.getByText('変更案を取り消しました。')).toBeVisible();
    const cancelled = await readPerformance(fixture);
    expect(cancelled.invitedDeputyAppointments?.[uid]).toBeUndefined();
    expect(cancelled.roles[uid]).toEqual(approved.roles[uid]);
    expect(cancelled.devices[request.deviceUid]).toEqual(approved.devices[request.deviceUid]);
    await expect(prepareInvitedDevice(incoming, fixture.scope, preparationId)).rejects.toThrow(/permission/i);
    await expect(prepareInvitedDevice(incoming, fixture.scope, preparationId, false, true)).rejects.toThrow(/permission/i);
  } finally {
    await incomingContext.close();
    await fixture.other.close();
  }
}

/** 本人端末から座席編集の共有基準版を製品SDKで取得する。 */
async function readDeputySeatEditingBasis(page, scope) {
  return page.evaluate(async scope => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const port = await createAuthorizationPort(window.invitationPrincipals, scope, { emulatorDatabasePort: 9100 });
    try {
      return await port.sharedSeats.basis();
    } finally {
      port.dispose();
    }
  }, scope);
}

/** 使用中の匿名端末と本人を既存の証跡で結び、未公開公演の準備を行う。 */
async function prepareInvitedDevice(page, scope, preparationId, issueSession = false, activate = false) {
  return page.evaluate(async ({ scope, preparationId, issueSession, activate }) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const port = await createAuthorizationPort(window.invitationPrincipals, scope, { emulatorDatabasePort: 9100 });
    try {
      if (issueSession) await port.issueSession(Date.now() + 60_000);
      if (activate) return await port.activateUnpublishedInvitedDeputy(preparationId);
      return await port.prepareUnpublishedDeputyDevice(preparationId);
    } finally {
      port.dispose();
    }
  }, { scope, preparationId, issueSession, activate });
}

test('DA352-T01〜T04 既存アカウントで受理し、端末保存を再利用して利用確定前に取り消す', async ({ page, browser }) => {
  await verifyDeputyInvitation(page, browser, true);
});

test('DA352-T02〜T04 初回登録で受理し、公開済みの版を未公開扱いしない', async ({ page, browser }) => {
  await verifyDeputyInvitation(page, browser, false);
});

test('DA352-T04 未公開公演の利用を本人端末で確定し、同じ準備IDで結果を回収する', async ({ page, browser }) => {
  await verifyDeputyInvitation(page, browser, true, true);
});

test('DA352-T02 再発行で旧リンクを無効にし、宛先不一致と任命の二重保存を防ぐ', async ({ page, browser }) => {
  let nameReads = 0;
  page.on('websocket', socket => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const { d: request } = JSON.parse(payload);
      if (request?.a === 'g' && request.b?.p?.endsWith('/summary/name')) nameReads++;
    });
  });
  const fixture = await setup(page, browser);
  const incomingContext = await browser.newContext();
  try {
    const recipient = await person(false);
    const incoming = await incomingContext.newPage();
    const summaryUrl = new URL(fixture.root);
    summaryUrl.pathname = summaryUrl.pathname.replace(/\.json$/, '/summary/name.json');
    const summary = await fetch(summaryUrl, { method: 'PUT', headers: { authorization: 'Bearer owner' },
      body: JSON.stringify('再発行を確認する架空公演') });
    expect(summary.status).toBe(200);
    const { previous, current } = await page.evaluate(async email => {
      const now = Date.now();
      const input = { email, role: 'receptionist', purpose: 'deputyAppointment',
        startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 300_000,
        appointmentStartsAt: now, appointmentEndsAt: now + 240_000 };
      const port = window.managementPort.staffInvitations;
      const previous = await port.issue(input);
      const row = (await port.directory(30)).rows.find(item => item.inviteId === previous.inviteId);
      const current = await port.issue(input, row);
      await port.issue({ ...input, email: `another-${crypto.randomUUID()}@example.invalid` });
      return { previous, current };
    }, recipient.email);
    expect(nameReads).toBe(1);
    expect(current).toMatchObject({ inviteId: previous.inviteId, revision: 2 });
    await expect(openInvitation(fixture.target, fixture.scope, current.token)).rejects.toThrow(/permission/i);
    await principals(incoming, fixture.settings, recipient, false);
    await expect(openInvitation(incoming, fixture.scope, previous.token)).rejects.toThrow(/permission/i);
    const link = await openInvitation(incoming, fixture.scope, current.token);
    expect(link).toMatchObject({ inviteId: current.inviteId, revision: 2, purpose: 'deputyAppointment' });
    const accept = () => incoming.evaluate(({ token, link }) => window.invitationPort.accept(token, link, '再発行の確認スタッフ'),
      { token: current.token, link });
    await accept();
    await expect(openInvitation(incoming, fixture.scope, current.token)).rejects.toThrow(/permission/i);
    await expect(accept()).resolves.toMatchObject({ inviteId: current.inviteId });
    const saved = await readPerformance(fixture);
    expect(saved.roles[recipient.uid]).toMatchObject({ role: 'receptionist', revision: 1 });
    expect(saved.invitedDeputyAppointments[recipient.uid]).toMatchObject({ invitationId: current.inviteId, invitationRevision: 2, roleRevision: 1 });
  } finally {
    await incomingContext.close();
    await fixture.other.close();
  }
});

/** 通常の管理者画面と既存の端末管理画面を、同じ公演のSDKへ接続する。 */
async function mountManager(page, fixture) {
  await page.evaluate(async ({ scope, binding, google }) => {
    const { createStaffInvitationManagerPort } = await import('/src/adapters/firebase/staff-invitation-port.ts');
    const { createStaffInvitationManagement } = await import('/src/app/staff-invitation-management.ts');
    const { getFictionalDeviceDatabase, reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    const database = getFictionalDeviceDatabase(window.devicePrincipals);
    const authorization = window.managementPort;
    window.invitationMetrics = [];
    window.makeDirectory = () => createStaffInvitationManagerPort({ scope, database,
      fetchCurrent: () => authorization.fetchCurrent(), measure: sample => window.invitationMetrics.push(sample) });
    const currentTime = Date.now;
    const screen = createStaffInvitationManagement(authorization, binding, location.href, async () => {
      Date.now = currentTime;
      await reauthenticateFictionalGoogle(window.devicePrincipals, google);
      await authorization.issueSession(Date.now() + 30 * 60_000);
    });
    document.body.replaceChildren(screen.element);
  }, { scope: fixture.scope, binding: fixture.binding, google: fixture.ownerGoogle });
}

/** 同じ端末時刻で入力する日時を、設定用の文字列にする。 */
function localInput(time) {
  const value = new Date(time);
  return new Date(time - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** 描画後の隣接パネルの外枠を測り、余白が確保されていることを確認する。 */
async function expectPanelGap(panels) {
  const first = await panels.nth(0).boundingBox();
  const next = await panels.nth(1).boundingBox();
  expect(next.y - (first.y + first.height)).toBeGreaterThanOrEqual(16);
}

test('INV330-S01 DC343-T02 候補の招待を一度だけ消費し、一般受付として端末を申請する', async ({ page, browser }) => {
  const fixture = await setup(page, browser), recipient = await person();
  const invitedContext = await browser.newContext(), invited = await invitedContext.newPage();
  const secondContext = await browser.newContext(), second = await secondContext.newPage();

  try {
    const deviceUid = await principals(invited, fixture.settings, recipient, false);
    const secondDeviceUid = await principals(second, fixture.settings, recipient, false);
    expect(secondDeviceUid).not.toBe(deviceUid);
    const { before, invitation } = await page.evaluate(async (email) => {
      const now = Date.now();
      const input = {
        email: email.toUpperCase(), role: 'receptionist', purpose: 'deputyCandidate',
        startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 180_000,
      };
      const port = window.managementPort.staffInvitations;
      const before = await port.issue(input);
      const [row] = await port.list();
      const invitation = await port.issue(input, row);
      return { before, invitation };
    }, recipient.email);

    await expect(openInvitation(invited, fixture.scope, before.token)).rejects.toThrow(/permission.denied/i);
    const firstLink = await openInvitation(invited, fixture.scope, invitation.token);
    const secondLink = await openInvitation(second, fixture.scope, invitation.token);
    expect(firstLink).toMatchObject({ purpose: 'deputyCandidate', role: 'receptionist', revision: 2 });
    const [applied, concurrent] = await Promise.all([
      invited.evaluate(({ token, link }) => window.invitationPort.accept(token, link, '確認スタッフ'), { token: invitation.token, link: firstLink }),
      second.evaluate(({ token, link }) => window.invitationPort.accept(token, link, '確認スタッフ'), { token: invitation.token, link: secondLink }),
    ]);
    const receipt = await invited.evaluate(async ({ scope, inviteId }) => {
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const receipt = await window.invitationPort.participation(scope.performanceId, inviteId);
      const authorization = await createAuthorizationPort(window.devicePrincipals, scope, { emulatorDatabasePort: 9100 });
      try {
        await authorization.registration.request();
        await authorization.registration.bindHuman();
      } finally {
        authorization.dispose();
      }

      return receipt;
    }, { scope: fixture.scope, inviteId: invitation.inviteId });

    expect(applied).toMatchObject({ inviteId: invitation.inviteId, humanUid: recipient.uid, roleRevision: 1 });
    expect(concurrent).toEqual(applied);
    expect(receipt).toEqual(applied);
    const stored = await readPerformance(fixture);
    expect(stored.roles[recipient.uid]).toMatchObject({
      role: 'receptionist', revision: 1, candidateInviteId: invitation.inviteId,
    });
    expect(stored.devices[deviceUid]).toMatchObject({ humanUid: recipient.uid, approved: false, active: false, preparedRoleRevision: 0 });
    expect(stored.devices[secondDeviceUid]).toBeUndefined();
    const rows = await page.evaluate(() => window.managementPort.staffInvitations.list());
    expect(rows).toEqual([]);
    expect(stored.staffInvitationKeys?.[invitation.inviteId]).toBeUndefined();
  } finally {
    await secondContext.close();
    await invitedContext.close();
    await fixture.other.close();
  }
});

test('INV330-S05 本人確認切れを更新し、入力済みの招待を明示操作で発行する', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await mountManager(page, fixture);
    await page.getByRole('button', { name: 'スタッフを招待' }).click();
    const form = page.getByRole('dialog', { name: 'スタッフを招待' });
    const email = form.getByLabel('招待先メールアドレス');
    const expiry = form.getByLabel('招待リンクの有効期限');
    const expiryValue = await expiry.inputValue();
    const recipient = 'invitation-review@example.invalid';
    await email.fill(recipient);

    // 入力中に30分が経過した状態を、実時間の待機を挟まず作る。
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 31 * 60_000;
    });
    const issue = form.getByRole('button', { name: 'リンクを発行', exact: true });
    await issue.click();
    await expect(form.getByText('管理者の本人確認が必要です')).toBeVisible();
    await expect(form.getByText('入力を確認してください')).toHaveCount(0);
    await form.getByRole('button', { name: '本人確認を更新', exact: true }).click();
    await expect(form.getByText('本人確認を更新しました。', { exact: false })).toBeVisible();
    await expect(email).toHaveValue(recipient);
    await expect(expiry).toHaveValue(expiryValue);
    expect((await readPerformance(fixture)).staffInvitations).toBeUndefined();
    await issue.click();
    const issued = page.getByRole('dialog', { name: '招待リンクを発行しました' });
    await expect(issued).toBeVisible();
    await issued.getByRole('button', { name: '閉じる' }).click();
    await expect(page.getByText(recipient, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '取消し', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '招待を取り消す', exact: true }).click();
    await expect(page.getByText('0件を表示しています。')).toBeVisible();
    expect((await readPerformance(fixture)).staffInvitations).toBeUndefined();
  } finally {
    await fixture.other.close();
  }
});

test('INV330-S02 確認メールなしで初回登録から受諾・端末承認申請へ進む', async ({ page, browser }) => {
  const fixture = await setup(page, browser), wrong = await person();
  const invitedContext = await browser.newContext(), incoming = await invitedContext.newPage();
  const email = `invited-${randomUUID()}@example.invalid`;
  const dbConnections = [];
  const registrationChecks = [];
  incoming.on('websocket', socket => { if (new URL(socket.url()).port === '9100') dbConnections.push(true); });
  incoming.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/expiresAt.json')) registrationChecks.push(true);
  });

  try {
    const invitation = await page.evaluate(email => {
      const now = Date.now();
      return window.managementPort.staffInvitations.issue({
        email, role: 'receptionist', purpose: 'deputyCandidate',
        startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 180_000,
      });
    }, email);
    const url = staffInvitationUrl('http://127.0.0.1:4181/tests/emulator/device-management-fixture.html', invitation.token);
    expect(new URL(url).search).toBe('');
    await mountInvitation(incoming, url, fixture.settings);
    await expect(incoming.getByRole('heading', { name: '公演スタッフの招待' })).toBeVisible();
    await expect(incoming.getByLabel('メールアドレス', { exact: true })).toHaveCount(0);
    expect(new URL(incoming.url()).hash).toBe('#/staff-invitation');
    await expect(incoming.getByRole('button', { name: '公演スタッフとして参加する' })).toHaveCount(0);
    expect(dbConnections).toHaveLength(0);

    await incoming.getByRole('button', { name: 'アカウントをお持ちの方' }).click();
    await expect(incoming.getByRole('button', { name: '初回登録', exact: true })).toHaveCount(0);
    const passwordField = incoming.getByLabel('パスワード', { exact: true });
    await expect(passwordField).toHaveAttribute('autocomplete', 'current-password');
    await passwordField.fill('Fictional123');
    await incoming.getByRole('button', { name: '戻る', exact: true }).click();
    await incoming.getByRole('button', { name: '初めて利用する方' }).click();
    await expect(incoming.getByRole('button', { name: 'メールでログイン', exact: true })).toHaveCount(0);
    await expect(passwordField).toHaveAttribute('autocomplete', 'new-password');
    await expect(passwordField).toHaveValue('');
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(email);
    await incoming.getByLabel('パスワード', { exact: true }).fill('Fictional123');
    await incoming.getByRole('button', { name: '初回登録' }).click();
    await expect(incoming.getByLabel('表示名')).toHaveAttribute('aria-invalid', 'true');
    expect(registrationChecks).toHaveLength(0);
    await expect(incoming.getByText('設定した表示名はシステムを利用する他の利用者にも共有されます。')).toBeVisible();
    await incoming.getByLabel('表示名').fill('確認スタッフ');
    await incoming.getByRole('button', { name: '初回登録' }).click();
    await expect(incoming.getByRole('button', { name: '公演スタッフとして参加する' })).toBeVisible();
    await expect(incoming.getByText('代理管理者候補としての招待です。', { exact: false })).toBeVisible();
    expect(registrationChecks).toHaveLength(1);
    await expect(incoming.getByRole('button', { name: /確認メール/ })).toHaveCount(0);
    const humanUid = await incoming.evaluate(() => {
      const user = window.invitedHumanAuth.currentUser;
      if (user.emailVerified || user.displayName !== '確認スタッフ') throw Error('UNEXPECTED_STAFF_IDENTITY');
      return user.uid;
    });
    expect((await readPerformance(fixture)).roles[humanUid]).toBeUndefined();
    await incoming.getByRole('button', { name: '公演スタッフとして参加する' }).click();
    await expect(incoming.getByRole('heading', { name: '公演スタッフとして参加しました' })).toBeVisible();
    await expect(incoming.getByRole('heading', { name: '端末の承認申請', exact: true })).toBeVisible();
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('しばらく待っても申請が承認されない場合は、管理者に直接連絡してください。')).toBeVisible();
    const before = await readPerformance(fixture);
    expect(before.roles[humanUid]).toMatchObject({ role: 'receptionist', candidateInviteId: invitation.inviteId });
    const deviceUid = Object.keys(before.devices).find(uid => before.devices[uid].humanUid === humanUid);
    expect(before.devices[deviceUid]).toMatchObject({ active: false, approved: false, preparedRoleRevision: 0 });

    await incoming.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(incoming.getByText('しばらく待っても申請が承認されない場合は、管理者に直接連絡してください。')).toBeVisible();
    expect((await readPerformance(fixture)).deviceRegistrationRequests[deviceUid]).toEqual(before.deviceRegistrationRequests[deviceUid]);

    await incoming.getByRole('button', { name: 'ログアウト' }).click();
    await incoming.getByRole('button', { name: 'アカウントをお持ちの方' }).click();
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(wrong.email);
    await incoming.getByLabel('パスワード', { exact: true }).fill(wrong.password);
    await incoming.getByRole('button', { name: 'メールでログイン' }).click();
    await expect(incoming.getByText(/管理者に連絡し、招待先と最新の招待リンク/)).toBeVisible();
    await expect(incoming.getByText(`ログイン中のメールアドレス：${wrong.email}`, { exact: true })).toBeVisible();
    await expect(incoming.getByText(/招待されたメールアドレスでログインし直してください/)).toBeVisible();
    expect(registrationChecks).toHaveLength(1);
    await expect(incoming.getByRole('heading', { name: '公演スタッフとして参加しました' })).toHaveCount(0);
    expect((await readPerformance(fixture)).roles[wrong.uid]).toBeUndefined();
  } finally {
    await invitedContext.close();
    await fixture.other.close();
  }
});

test('INV330-S06 開いた後に期限切れの招待ではAuthに登録要求を送らない', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  const context = await browser.newContext(), incoming = await context.newPage();
  const email = `expired-${randomUUID()}@example.invalid`;
  const authRequests = [];
  incoming.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/accounts:signUp')) authRequests.push(true);
  });

  try {
    const invitation = await page.evaluate(email => {
      const now = Date.now();
      return window.managementPort.staffInvitations.issue({
        email, role: 'receptionist', startsAt: now - 120_000, expiresAt: now + 120_000, endsAt: now + 180_000,
      });
    }, email);
    const digest = await ownerDeviceLinkDigest(invitation.token);
    const url = staffInvitationUrl('http://127.0.0.1:4181/tests/emulator/device-management-fixture.html', invitation.token);
    await mountInvitation(incoming, url, fixture.settings);
    await incoming.getByRole('button', { name: '初めて利用する方' }).click();
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(email);
    await incoming.getByLabel('パスワード', { exact: true }).fill('Fictional123');
    await incoming.getByLabel('表示名').fill('期限確認スタッフ');

    // 開いた後に期限を迎えた台帳を再現し、ブラウザー時刻には依存しない。
    const environment = new URL(fixture.root);
    environment.pathname = `/environments/${fixture.scope.environmentId}.json`;
    const link = new URL(environment);
    link.pathname = `/environments/${fixture.scope.environmentId}/staffInvitationLinks/${digest}.json`;
    expect((await fetch(link)).status).toBe(401);
    await incoming.route('**/expiresAt.json?*', route => route.abort(), { times: 1 });
    const formAlert = incoming.locator('form').getByRole('alert').filter({ hasText: '登録を確認してください' });
    await incoming.getByRole('button', { name: '初回登録', exact: true }).click();
    await expect(formAlert).toContainText('通信状態を確認して、もう一度お試しください。');
    expect(authRequests).toHaveLength(0);
    await incoming.getByLabel('パスワード', { exact: true }).fill('Fictional123');

    const expiresAt = Date.now() - 1;
    const expired = await fetch(environment, { method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify({
        [`staffInvitationLinks/${digest}/expiresAt`]: expiresAt,
        [`performances/${fixture.scope.performanceId}/staffInvitations/${invitation.inviteId}/expiresAt`]: expiresAt,
      }),
    });
    expect(expired.ok).toBe(true);
    await incoming.getByRole('button', { name: '初回登録', exact: true }).click();
    await expect(formAlert).toContainText('期限切れ、取消し、または使用済みの可能性があります。管理者に連絡');
    expect(authRequests).toHaveLength(0);
    expect(await incoming.evaluate(() => window.invitedHumanAuth.currentUser)).toBeNull();
  } finally {
    await context.close();
    await fixture.other.close();
  }
});

test('INV330-S03 管理画面でリンク発行と再発行を行い、対象者の端末だけを承認する', async ({ page, browser }) => {
  const fixture = await setup(page, browser), recipient = await person(false);
  const guest = await browser.newContext(), incoming = await guest.newPage();
  try {
    await mountManager(page, fixture);
    await page.getByRole('button', { name: 'スタッフを招待', exact: true }).click();
    const form = page.getByRole('dialog');
    const startDefault = await form.getByLabel('役割の利用開始').inputValue();
    const endDefault = await form.getByLabel('役割の利用終了').inputValue();
    const expiryDefault = await form.getByLabel('招待リンクの有効期限').inputValue();
    expect(endDefault).toBe(localInput((await readPerformance(fixture)).control.staffDeadline));
    const defaultLinkMinutes = (Date.parse(expiryDefault) - Date.parse(startDefault)) / 60_000;
    expect(defaultLinkMinutes).toBe(30);
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    await expect(form.getByLabel('招待先メールアドレス')).toHaveAttribute('aria-invalid', 'true');
    await form.getByLabel('招待先メールアドレス').click();
    await expectInsetFieldFocus(form.getByLabel('招待先メールアドレス'));
    await form.getByLabel('招待先メールアドレス').fill(recipient.email);
    await page.keyboard.press('Tab');
    const role = form.getByLabel('割り当てる役割');
    await expectInsetFieldFocus(role);
    await page.keyboard.press('Space');
    await expect(page.locator('.authentication-form select:open')).toHaveCount(1);
    const picker = await role.evaluate((control) => {
      const style = getComputedStyle(control, '::picker(select)');
      return { border: style.borderTopWidth, margin: style.marginBlockStart };
    });
    expect(picker).toEqual({ border: '1px', margin: '6px' });
    await page.keyboard.press('Escape');
    await expect(page.locator('.authentication-form select:open')).toHaveCount(0);
    await expect(role).toBeFocused();
    await page.keyboard.press('Tab');
    await expectInsetFieldFocus(form.getByLabel('役割の利用開始'));
    await form.getByLabel('役割の利用開始').click({ position: { x: 20, y: 22 } });
    await expectInsetFieldFocus(form.getByLabel('役割の利用開始'));
    const now = Date.now();
    await form.getByLabel('役割の利用終了').fill(localInput(now + 120 * 60_000));
    await form.getByLabel('招待リンクの有効期限').fill(localInput(now + 20 * 60_000));
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    await expect(form.getByText('役割の利用終了を、この公演のスタッフ利用期限までに設定してください。')).toBeVisible();
    await expect(form.getByLabel('役割の利用終了')).toBeFocused();
    expect((await readPerformance(fixture)).staffInvitations).toBeUndefined();
    await form.getByLabel('役割の利用終了').fill(endDefault);
    await form.getByLabel('招待リンクの有効期限').fill(expiryDefault);
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    const link = page.getByRole('dialog', { name: '招待リンクを発行しました' });
    const firstUrl = await link.getByLabel('招待URL').inputValue();
    await expect(link.getByText('閉じると、このリンクは再表示できません。')).toBeVisible();
    await page.evaluate(() => {
      window.linkCopyCount = 0;
      Object.defineProperty(navigator.clipboard, 'writeText', { value: async () => { window.linkCopyCount++; } });
    });
    const copy = link.getByRole('button', { name: 'リンクをコピー', exact: true });
    await copy.click();
    await expect(link.getByRole('status')).toHaveText('コピーしました。');
    await copy.click();
    expect(await page.evaluate(() => window.linkCopyCount)).toBe(2);
    await link.getByRole('button', { name: '閉じる' }).click();
    await expect(page.getByText('発行済み', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'スタッフを招待', exact: true }).click();
    await form.getByLabel('招待先メールアドレス').fill(recipient.email.toUpperCase());
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    await expect(form.getByText(/このメールアドレスには招待を発行済みです/)).toBeVisible();
    expect(Object.keys((await readPerformance(fixture)).staffInvitations)).toHaveLength(1);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'リンクを再発行', exact: true }).click();
    await page.getByRole('dialog', { name: '招待リンクを再発行' }).getByRole('button', { name: 'リンクを再発行', exact: true }).click();
    const newUrl = await link.getByLabel('招待URL').inputValue();
    expect(firstUrl === newUrl).toBe(false);
    await link.getByRole('button', { name: '閉じる' }).click();
    await mountInvitation(incoming, newUrl, fixture.settings);
    await incoming.getByRole('button', { name: 'アカウントをお持ちの方' }).click();
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(recipient.email);
    await incoming.getByLabel('パスワード', { exact: true }).fill(recipient.password);
    await incoming.getByRole('button', { name: 'メールでログイン' }).click();
    await expect(incoming.getByRole('heading', { name: '公演スタッフとして参加', exact: true })).toBeVisible();
    await expectPanelGap(incoming.locator('.staff-invitation-screen > .panel'));
    await incoming.getByLabel('表示名').fill('管理確認スタッフ');
    await incoming.getByRole('button', { name: '公演スタッフとして参加する' }).click();
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('しばらく待っても申請が承認されない場合は、管理者に直接連絡してください。')).toBeVisible();

    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    await expect(page.getByText('0件を表示しています。')).toBeVisible();
    await page.getByRole('button', { name: 'スタッフを招待', exact: true }).click();
    await form.getByLabel('招待先メールアドレス').fill(recipient.email);
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    await expect(form.getByText(/このスタッフはすでにこの公演に参加しています/)).toBeVisible();
    expect((await readPerformance(fixture)).staffInvitations).toBeUndefined();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '端末管理' }).click();
    const pending = await readPerformance(fixture);
    const pendingUid = Object.values(pending.devices).find(device => device.humanUid === recipient.uid).deviceUid;
    const card = page.locator('.device-card').filter({ hasText: pendingUid.slice(-8) });
    await card.getByRole('button', { name: '承認', exact: true }).click();
    const approval = page.getByRole('dialog', { name: '端末の承認' });
    await expect(approval.getByText(/管理確認スタッフ/)).toBeVisible();
    await expect(approval.getByText('申請者が承認対象の本人であることを確認してから、承認してください。')).toBeVisible();
    await approval.getByRole('button', { name: '承認する' }).click();
    await expect(page.getByRole('dialog', { name: '変更しました' })).toBeVisible();
    const saved = await readPerformance(fixture);
    const assigned = Object.values(saved.devices).find(device => device.humanUid === recipient.uid);
    expect(assigned).toMatchObject({ active: true, approved: true, preparedRoleRevision: 0 });
    expect(saved.devices[fixture.staffDevice].approved).toBe(false);

    await incoming.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(incoming.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
    const resumed = incoming.url();
    expect(new URL(resumed).hash).toBe('#/staff-participation/' + fixture.scope.performanceId);
    await mountInvitation(incoming, resumed, fixture.settings);
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
    const confirmed = await incoming.evaluate(async ({ settings, scope }) => {
      const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const principals = createFirebasePrincipals(settings, 9291);
      const authorization = await createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
      try {
        await authorization.issueSession(Date.now() + 300_000);
        const { snapshot } = await authorization.fetchCurrent();
        return { name: snapshot.role.displayName, emailVerified: snapshot.session.emailVerified };
      } finally {
        authorization.dispose();
      }
    }, { settings: fixture.settings, scope: fixture.scope });
    expect(confirmed).toEqual({ name: '管理確認スタッフ', emailVerified: false });

    await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();
    for (const [operation, expected] of [
      ['停止', 'この端末は、この公演で停止されています。'],
      ['停止解除', '端末承認済みです。公演の事前準備に進めます。'],
      ['廃止', 'この端末は、この公演で廃止されています。'],
    ]) {
      await card.getByRole('button', { name: operation, exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: operation + 'する', exact: true }).click();
      await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();
      await incoming.getByRole('button', { name: '承認状況を確認' }).click();
      await expect(incoming.getByText(expected, { exact: true })).toBeVisible();
    }
    await expect(incoming.getByRole('button', { name: 'この端末の承認を申請' })).toHaveCount(0);
    await expect(incoming.getByText(/管理者に再申請の許可を依頼/)).toBeVisible();
    await expect(incoming.getByRole('button', { name: '承認状況を確認' })).toBeVisible();
    await expect(page.getByText('廃止済み端末一覧（1台）')).toBeVisible();
    await page.getByRole('button', { name: 'スタッフ招待に戻る' }).click();
    const sessionUrl = new URL(fixture.root);
    sessionUrl.pathname = sessionUrl.pathname.replace(/\.json$/, `/sessions/${fixture.binding.deviceUid}/humanAuthTime.json`);
    const expired = await fetch(sessionUrl, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify(now - 31 * 60_000) });
    expect(expired.status).toBe(200);
    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    await expect(page.getByText('管理者の本人確認の有効時間が過ぎました。', { exact: false })).toBeVisible();
  } finally {
    await guest.close();
    await fixture.other.close();
  }
});

test('INV330-S04 一覧をページ単位で取得し、同版再訪では本文0回、更新では該当行だけを読む', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await mountManager(page, fixture);
    await expect(page.getByText('0件を表示しています。')).toBeVisible();
    const samples = await page.evaluate(async () => {
      const directory = window.makeDirectory();
      const measurements = window.invitationMetrics;
      const cases = [];
      const now = Date.now();
      for (let i = 1; i <= 31; i++) {
        await directory.issue({ email: `staff-${i}@example.invalid`, role: 'receptionist', startsAt: now - 1000,
          expiresAt: now + 120_000, endsAt: now + 180_000, ...(i % 2 && { purpose: 'deputyCandidate' }) });
        if ([1, 10, 30, 31].includes(i)) {
          measurements.length = 0;
          const data = await window.makeDirectory().directory();
          cases.push({ count: i, rows: data.rows.length, hasMore: data.hasMore, reads: [...measurements] });
        }
      }
      await directory.directory();
      measurements.length = 0;
      const all = await directory.directory(60);
      const next = [...measurements];
      measurements.length = 0;
      await directory.directory(60);
      const repeated = [...measurements];
      const { reconnectFictionalDevice } = await import('/tests/emulator/sdk-fixture.mjs');
      await reconnectFictionalDevice(window.devicePrincipals);
      measurements.length = 0;
      await directory.directory(60);
      const reconnected = [...measurements];
      await directory.issue({ email: all.rows[0].email, role: 'receptionist', startsAt: now - 1000,
        expiresAt: now + 120_000, endsAt: now + 180_000, purpose: all.rows[0].purpose }, all.rows[0]);
      measurements.length = 0;
      const updated = await directory.directory(60);
      const delta = [...measurements];
      return { cases, next, repeated, reconnected, delta, changed: updated.rows[0].revision };
    });
    expect(samples.cases.map(({ rows, hasMore }) => ({ rows, hasMore }))).toEqual([
      { rows: 1, hasMore: false }, { rows: 10, hasMore: false }, { rows: 30, hasMore: false }, { rows: 30, hasMore: true },
    ]);
    for (const entry of samples.cases) expect(entry.reads.map(read => read.kind)).toEqual(['head', 'page', 'head']);
    expect(samples.next.filter(read => read.kind === 'page').map(read => read.records)).toEqual([1]);
    expect(samples.repeated.map(read => read.kind)).toEqual(['head']);
    expect(samples.reconnected.map(read => read.kind)).toEqual(['head']);
    expect(samples.changed).toBe(2);
    expect(samples.delta.filter(read => read.kind !== 'head').every(read => read.kind === 'delta' && read.records <= 2)).toBe(true);
    expect(samples.delta.some(read => read.kind === 'delta')).toBe(true);
    console.log('INV330-S04 SDK本文計測', JSON.stringify(samples));
    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    const panels = page.locator('.staff-invitation-manager > article.panel');
    await expect(panels).toHaveCount(30);
    await expectPanelGap(panels);
  } finally {
    await fixture.other.close();
  }
});

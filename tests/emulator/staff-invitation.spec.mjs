// 通常SDKで公演招待を発行し、役割のないスタッフが受諾して端末申請する経路を確認する。

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { person, principals, setup } from './management-fixture.mjs';
import { staffInvitationUrl } from '../../src/app/staff-invitation-url.ts';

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
async function mountInvitation(page, url, settings) {
  await page.goto(url);
  await page.waitForFunction(() => window.deviceFixtureReady === true);
  await page.evaluate(async (settings) => {
    const { takeStaffInvitationToken } = await import('/src/app/staff-invitation-url.ts');
    const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
    const { createStaffInvitationUiPort } = await import('/src/adapters/firebase/staff-invitation-ui-port.ts');
    const { createStaffInvitationScreen } = await import('/src/app/staff-invitation-screen.ts');
    const token = takeStaffInvitationToken(new URL(location.href), () => history.replaceState(null, '', '#/staff-invitation'));
    const principals = createFirebasePrincipals(settings, 9291);
    const port = createStaffInvitationUiPort(principals, settings.environmentId, { emulatorDatabasePort: 9100 });
    const screen = createStaffInvitationScreen(port, token);
    document.body.replaceChildren(screen.element);
    window.invitedHumanAuth = principals.humanAuth;
  }, settings);
}

/** 送信された確認メールの代わりに、利用者が押す検証コードをローカルAuthへ適用する。 */
async function verifyEmail(project, email) {
  const emulator = 'http://127.0.0.1:9291';
  const messages = await fetch(`${emulator}/emulator/v1/projects/${project}/oobCodes`);
  const verification = (await messages.json()).oobCodes.find((entry) => entry.email === email && entry.requestType === 'VERIFY_EMAIL');
  expect(Boolean(verification)).toBe(true);
  const response = await fetch(`${emulator}/identitytoolkit.googleapis.com/v1/accounts:update?key=demo-key`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oobCode: verification.oobCode }),
  });
  expect(response.status).toBe(200);
}

test('INV330-S01 通常SDKで一度だけ割当を確定し、本人が同じ結果を回収して端末を申請する', async ({ page, browser }) => {
  const fixture = await setup(page, browser), recipient = await person();
  const invitedContext = await browser.newContext(), invited = await invitedContext.newPage();
  const secondContext = await browser.newContext(), second = await secondContext.newPage();

  try {
    const deviceUid = await principals(invited, fixture.settings, recipient, false);
    const secondDeviceUid = await principals(second, fixture.settings, recipient, false);
    expect(secondDeviceUid).not.toBe(deviceUid);
    const invitation = await page.evaluate(async (email) => {
      const now = Date.now();
      return window.managementPort.staffInvitations.issue({
        email: email.toUpperCase(), role: 'receptionist',
        startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 180_000,
      });
    }, recipient.email);

    const firstLink = await openInvitation(invited, fixture.scope, invitation.token);
    const secondLink = await openInvitation(second, fixture.scope, invitation.token);
    const [applied, concurrent] = await Promise.all([
      invited.evaluate(({ token, link }) => window.invitationPort.accept(token, link), { token: invitation.token, link: firstLink }),
      second.evaluate(({ token, link }) => window.invitationPort.accept(token, link), { token: invitation.token, link: secondLink }),
    ]);
    const receipt = await invited.evaluate(async ({ scope, token }) => {
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const receipt = await window.invitationPort.receipt(token);
      const authorization = await createAuthorizationPort(window.devicePrincipals, scope, { emulatorDatabasePort: 9100 });
      try {
        await authorization.registration.request();
        await authorization.registration.bindHuman();
      } finally {
        authorization.dispose();
      }

      return receipt;
    }, { scope: fixture.scope, token: invitation.token });

    expect(applied).toMatchObject({ inviteId: invitation.inviteId, humanUid: recipient.uid, roleRevision: 1 });
    expect(concurrent).toEqual(applied);
    expect(receipt).toEqual(applied);
    const stored = await readPerformance(fixture);
    expect(stored.roles[recipient.uid]).toMatchObject({ role: 'receptionist', revision: 1 });
    expect(stored.devices[deviceUid]).toMatchObject({ humanUid: recipient.uid, approved: false, active: false, preparedRoleRevision: 0 });
    expect(stored.devices[secondDeviceUid]).toBeUndefined();
    const rows = await page.evaluate(() => window.managementPort.staffInvitations.list());
    expect(rows).toEqual([expect.objectContaining({ inviteId: invitation.inviteId, status: 'accepted', email: recipient.email })]);
    expect(rows[0]).not.toHaveProperty('digest');
  } finally {
    await secondContext.close();
    await invitedContext.close();
    await fixture.other.close();
  }
});

test('INV330-S02 同じ招待URLで初回登録、メール確認、受諾と端末承認申請に進む', async ({ page, browser }) => {
  const fixture = await setup(page, browser), wrong = await person();
  const invitedContext = await browser.newContext(), incoming = await invitedContext.newPage();
  const email = `invited-${randomUUID()}@example.invalid`;
  const dbConnections = [];
  incoming.on('websocket', socket => { if (new URL(socket.url()).port === '9100') dbConnections.push(true); });

  try {
    const invitation = await page.evaluate(email => {
      const now = Date.now();
      return window.managementPort.staffInvitations.issue({
        email, role: 'receptionist', startsAt: now - 1000, expiresAt: now + 120_000, endsAt: now + 180_000,
      });
    }, email);
    const url = staffInvitationUrl('http://127.0.0.1:4181/tests/emulator/device-management-fixture.html', invitation.token);
    expect(new URL(url).search).toBe('');
    await mountInvitation(incoming, url, fixture.settings);
    await expect(incoming.getByRole('heading', { name: '公演スタッフの招待' })).toBeVisible();
    expect(new URL(incoming.url()).hash).toBe('#/staff-invitation');
    await expect(incoming.getByRole('button', { name: '招待を受諾する' })).toHaveCount(0);
    expect(dbConnections).toHaveLength(0);

    await incoming.getByLabel('メールアドレス', { exact: true }).fill(email);
    await incoming.getByLabel('パスワード', { exact: true }).fill('Fictional123');
    await incoming.getByRole('button', { name: '初回登録' }).click();
    await expect(incoming.getByText('メール確認が必要です', { exact: true })).toBeVisible();
    await incoming.getByRole('button', { name: '確認メールを送信' }).click();
    await expect(incoming.getByRole('status')).toContainText('確認メールを送信しました');
    expect(dbConnections).toHaveLength(0);
    await expect(incoming.getByRole('button', { name: '招待を受諾する' })).toHaveCount(0);

    await incoming.goto('about:blank');
    await mountInvitation(incoming, url, fixture.settings);
    await expect(incoming.getByText('メール確認が必要です', { exact: true })).toBeVisible();
    await verifyEmail(fixture.settings.firebase.projectId, email);
    await incoming.getByRole('button', { name: '確認状況を更新' }).click();
    await expect(incoming.getByRole('button', { name: '招待を受諾する' })).toBeVisible();
    const humanUid = await incoming.evaluate(() => window.invitedHumanAuth.currentUser.uid);
    expect((await readPerformance(fixture)).roles[humanUid]).toBeUndefined();
    await incoming.getByRole('button', { name: '招待を受諾する' }).click();
    await expect(incoming.getByRole('heading', { name: '招待を受諾しました' })).toBeVisible();
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('端末の承認待ちです。管理者に承認を依頼してください。')).toBeVisible();
    const before = await readPerformance(fixture);
    const deviceUid = Object.keys(before.devices).find(uid => before.devices[uid].humanUid === humanUid);
    expect(before.devices[deviceUid]).toMatchObject({ active: false, approved: false, preparedRoleRevision: 0 });

    await incoming.goto('about:blank');
    await mountInvitation(incoming, url, fixture.settings);
    await expect(incoming.getByRole('heading', { name: '招待を受諾しました' })).toBeVisible();
    await incoming.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(incoming.getByText('端末の承認待ちです。管理者に承認を依頼してください。')).toBeVisible();
    expect((await readPerformance(fixture)).deviceRegistrationRequests[deviceUid]).toEqual(before.deviceRegistrationRequests[deviceUid]);

    await incoming.getByRole('button', { name: 'ログアウト' }).click();
    await incoming.getByLabel('メールアドレス', { exact: true }).fill(wrong.email);
    await incoming.getByLabel('パスワード', { exact: true }).fill(wrong.password);
    await incoming.getByRole('button', { name: 'メールでログイン' }).click();
    await expect(incoming.getByText(/招待を確認できません。/)).toBeVisible();
    await expect(incoming.getByRole('heading', { name: '招待を受諾しました' })).toHaveCount(0);
    expect((await readPerformance(fixture)).roles[wrong.uid]).toBeUndefined();
  } finally {
    await invitedContext.close();
    await fixture.other.close();
  }
});

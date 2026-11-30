// 通常SDKで公演招待を発行し、役割のないスタッフが受諾して端末申請する経路を確認する。

import { expect, test } from '@playwright/test';
import { person, principals, setup } from './management-fixture.mjs';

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

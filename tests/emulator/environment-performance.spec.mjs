// ローカルAuth・RTDBの通常SDKで、代表者と管理者の公演登録・初回端末・失効を試験する。

import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { person, principals } from './management-fixture.mjs';

test('ENV344-S01 管理者が作成し、代表者と管理者がそれぞれ最初の端末で公演を開く', async ({ page, browser }) => {
  const representative = await person(), manager = await person();
  const environmentId = randomUUID(), performanceId = randomUUID(), secondId = randomUUID();
  const project = 'demo-concert-reception-product';
  const settings = { schemaVersion: 1, appVersion: '0.1.0', environmentId, environmentType: 'evaluation-firebase',
    environmentName: '架空の環境管理確認', firebase: { apiKey: 'demo-key', projectId: project, appId: 'demo-web',
      authDomain: 'localhost', databaseURL: `https://${project}-default-rtdb.firebaseio.com/` } };
  const venue = { name: '架空の新規公演', venueName: '架空会場', performanceDate: '2099-10-10', venueTimeZone: 'Asia/Tokyo' };
  const alternate = await browser.newContext(), managerPage = await alternate.newPage();
  const additional = await browser.newContext(), secondDevice = await additional.newPage();
  const managerGoogle = { sub: randomUUID(), email: manager.email };
  try {
    await principals(page, settings, representative, true);
    await principals(managerPage, settings, manager, managerGoogle);
    await principals(secondDevice, settings, manager, false);
    const address = `http://127.0.0.1:9100/environments/${environmentId}/administration/representativeUid.json?ns=${project}-default-rtdb`;
    const seeded = await fetch(address, { method: 'PUT', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify(representative.uid) });
    expect(seeded.status).toBe(200);

    for (const target of [page, managerPage]) {
      await target.evaluate(async environmentId => {
        const { createFirebasePerformanceDirectory } = await import('/src/adapters/firebase/authorization-port.ts');
        window.directory = await createFirebasePerformanceDirectory(window.devicePrincipals, environmentId, { emulatorDatabasePort: 9100 });
      }, environmentId);
    }
    await expect(managerPage.evaluate(async () => window.directory.list())).rejects.toThrow();
    await page.evaluate(uid => window.directory.setManager(uid, true), manager.uid);
    const created = await managerPage.evaluate(({ performanceId, venue }) => window.directory.create(performanceId, venue), { performanceId, venue });
    const repeated = await managerPage.evaluate(({ performanceId, venue }) => window.directory.create(performanceId, venue), { performanceId, venue });
    expect(repeated).toEqual(created);
    await page.evaluate(({ secondId, venue }) => window.directory.create(secondId, { ...venue, name: '代表者の公演' }), { secondId, venue });
    expect((await page.evaluate(async () => window.directory.list())).performances.map(item => item.performanceId).sort()).toEqual([performanceId, secondId].sort());
    expect((await managerPage.evaluate(async () => window.directory.list())).performances.map(item => item.performanceId)).toEqual([performanceId]);

    for (const target of [page, managerPage]) {
      const result = await target.evaluate(async ({ environmentId, performanceId }) => {
        const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
        window.performancePort = await createAuthorizationPort(window.devicePrincipals, { environmentId, performanceId }, { emulatorDatabasePort: 9100 });
        await window.performancePort.registration.request();
        await window.performancePort.registration.bindHuman();
        const device = await window.performancePort.registration.approveInitialManagementDevice();
        await window.performancePort.issueSession(Date.now() + 60_000);
        const { targets } = await window.performancePort.roles.listStaffRoles(true);
        return { prepared: device.preparedRole, roles: targets.map(({ role }) => role.environmentRole).sort() };
      }, { environmentId, performanceId });
      expect(result).toEqual({ prepared: 'owner', roles: ['manager', 'representative'] });
    }
    for (const target of [page, managerPage]) {
      const issued = await target.evaluate(async (email) => {
        const invitations = window.performancePort.staffInvitations;
        const now = Date.now();
        await invitations.issue({
          email, role: 'receptionist', purpose: 'deputyCandidate',
          startsAt: now, expiresAt: now + 600_000, endsAt: now + 3_600_000,
        });
        const [row] = await invitations.list();
        await invitations.cancel(row);
        return { purpose: row.purpose, remaining: (await invitations.list()).length };
      }, `candidate-${randomUUID()}@example.invalid`);
      expect(issued).toEqual({ purpose: 'deputyCandidate', remaining: 0 });
    }
    await managerPage.evaluate(async () => {
      await window.performancePort.initializePerformanceControl();
      await window.performancePort.initializePerformanceBusiness(1);
    });
    await secondDevice.evaluate(async ({ environmentId, performanceId, managerGoogle, managerUid }) => {
      const { signInFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      // エミュレーターの同じ本人で認証し、2台目には既存の追加端末手順を必要とする。
      const account = await signInFictionalGoogle(window.devicePrincipals, managerGoogle);
      if (account.user.uid !== managerUid) throw Error('FICTIONAL_UID_CHANGED');
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      window.performancePort = await createAuthorizationPort(window.devicePrincipals, { environmentId, performanceId }, { emulatorDatabasePort: 9100 });
      await window.performancePort.registration.request();
      await window.performancePort.registration.bindHuman();
    }, { environmentId, performanceId, managerGoogle, managerUid: manager.uid });
    await expect(secondDevice.evaluate(() => window.performancePort.registration.approveInitialManagementDevice())).rejects.toThrow(/PERMISSION_DENIED/i);
    await page.evaluate(uid => window.directory.setManager(uid, false), manager.uid);
    await expect(managerPage.evaluate(async () => window.performancePort.roles.listStaffRoles(true))).rejects.toThrow();
    expect((await page.evaluate(async () => window.performancePort.roles.listStaffRoles(true))).targets).toHaveLength(2);
  } finally {
    await additional.close();
    await alternate.close();
  }
});

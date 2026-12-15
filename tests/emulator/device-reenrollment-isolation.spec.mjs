// ローカルAuthで公演ごとの端末資格を分け、現行RTDBの公演別読取りを照合する。
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { setup } from './management-fixture.mjs';

const authPort = 9291;
const databasePort = 9100;

/** 同じブラウザーで、新しい公演別端末資格と従来の本人・端末資格を読み出す。 */
async function inspectPrincipals(page, input, create) {
  return page.evaluate(async ({ input, create, authPort, databasePort }) => {
    const { initializeApp, getApps, connectAuthEmulator, indexedDBLocalPersistence, initializeAuth, signInAnonymously,
      connectDatabaseEmulator, getDatabase, get, ref } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createFirebasePrincipals, ensureDeviceIdentity, setPreparedPersistence } = await import('/src/adapters/firebase/principals.ts');
    const existing = window.devicePrincipals ?? createFirebasePrincipals(input.settings, authPort);
    if (create) await setPreparedPersistence(existing, true);

    const name = 'review:' + input.settings.environmentId + ':' + input.scope.performanceId;
    const app = getApps().find(candidate => candidate.name === name) ?? initializeApp(input.settings.firebase, name);
    const next = initializeAuth(app, { persistence: indexedDBLocalPersistence });
    if (!next.emulatorConfig) connectAuthEmulator(next, 'http://127.0.0.1:' + authPort, { disableWarnings: true });
    await Promise.all([next.authStateReady(), existing.humanAuth.authStateReady(), existing.deviceAuth.authStateReady()]);
    const newUid = create ? (next.currentUser ?? (await signInAnonymously(next)).user).uid : next.currentUser?.uid;
    const oldUid = await ensureDeviceIdentity(existing);
    const db = getDatabase(app);
    connectDatabaseEmulator(db, '127.0.0.1', databasePort);

    /** 新しい資格から、別公演の従来端末の台帳を取得できるか照合する。 */
    async function readLegacyDevice() {
      try {
        await get(ref(db, 'environments/' + input.scope.environmentId + '/performances/' + input.other + '/devices/' + oldUid));
        return 'allowed';
      } catch (error) {
        return /permission.denied/i.test(error.message) ? 'denied' : 'unexpected-error';
      }
    }

    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const other = await createAuthorizationPort(existing, { ...input.scope, performanceId: input.other }, { emulatorDatabasePort: databasePort });
    const retired = await createAuthorizationPort(existing, input.scope, { emulatorDatabasePort: databasePort });
    try {
      return { oldUid, newUid, humanUid: existing.humanAuth.currentUser?.uid,
        retirement: await retired.registration.status(), otherApproval: await other.registration.status(),
        newCrossPerformanceRead: await readLegacyDevice() };
    } finally {
      other.dispose();
      retired.dispose();
    }
  }, { input, create, authPort, databasePort });
}

/** 廃止済みの公演と別公演のテスト用台帳を、事前条件として作る。 */
async function seedScopes(fixture, other) {
  const url = new URL(fixture.root);
  const initial = await (await fetch(url, { headers: { authorization: 'Bearer owner' } })).json();
  const device = initial.devices[fixture.staffDevice];
  const retired = await fetch(url, { method: 'PATCH', headers: { authorization: 'Bearer owner' },
    body: JSON.stringify({ ['devices/' + fixture.staffDevice]: { ...device, retired: true, approved: false, active: false } }) });
  expect(retired.ok).toBe(true);

  url.pathname = url.pathname.replace(fixture.scope.performanceId, other);
  const copied = await fetch(url, { method: 'PUT', headers: { authorization: 'Bearer owner' }, body: JSON.stringify({
    devices: { [fixture.staffDevice]: { ...device, performanceId: other, active: true, approved: true } },
    roles: { [fixture.staff.uid]: { ...initial.roles[fixture.staff.uid], performanceId: other } },
  }) });
  expect(copied.ok).toBe(true);
}

test('DE371-S01 同じブラウザーの新旧端末資格が再読込み後も分離し、別公演の既存端末を維持する', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    const other = randomUUID();
    await seedScopes(fixture, other);
    const input = { settings: fixture.settings, scope: fixture.scope, other };
    const first = await inspectPrincipals(fixture.target, input, true);
    expect(first).toMatchObject({ oldUid: fixture.staffDevice, humanUid: fixture.staff.uid, retirement: 'retired',
      otherApproval: 'approved', newCrossPerformanceRead: 'denied' });
    expect(first.newUid).toBeTruthy();
    expect(first.newUid).not.toBe(first.oldUid);
    expect(first.newUid).not.toBe(first.humanUid);
    await fixture.target.reload();
    expect(await inspectPrincipals(fixture.target, input, false)).toEqual(first);
  } finally {
    await fixture.other.close();
  }
});

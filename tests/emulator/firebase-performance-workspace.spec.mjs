// 同じ起動設定を使う通常のアプリ画面で、公演一覧と座席編集の認可を検証する。

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const project = 'demo-concert-reception-product';
const origin = 'http://127.0.0.1:4181';

test('APP258-B11 起動から担当公演だけを表示し、承認済み端末の座席編集を開く', async ({ page, browser }) => {
  const environmentId = randomUUID();
  const config = { schemaVersion: 1, appVersion: '0.1.0', environmentType: 'evaluation-firebase', environmentId,
    environmentName: '架空の管理環境', firebase: { apiKey: 'demo-key', authDomain: 'localhost', projectId: project, appId: 'demo-web',
      databaseURL: 'https://' + project + '-default-rtdb.firebaseio.com/' } };
  const performanceId = randomUUID(), otherPerformanceId = randomUUID();
  const second = await browser.newContext();
  try {
    await page.route('**/app-config.json', route => route.fulfill({ json: config }));
    await page.goto(origin + '/#/events');
    await expect(page.getByRole('button', { name: 'Googleでログイン' })).toBeVisible();
    await expect(page.getByText('秋の室内楽コンサート')).toBeHidden();

    await page.goto(origin + '/tests/emulator/device-management-fixture.html');
    await page.waitForFunction(() => window.deviceFixtureReady);
    await page.evaluate(async ({ config, performanceId, otherPerformanceId }) => {
      const { createFirebasePrincipals, ensureDeviceIdentity, setPreparedPersistence } = await import('/src/adapters/firebase/principals.ts');
      const { createAuthorizationPort, createFirebasePerformanceDirectory } = await import('/src/adapters/firebase/authorization-port.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
      const { createLayout, createSection } = await import('/src/domain/seats/layout.ts');
      const { signInFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      const principals = createFirebasePrincipals(config, 9291);
      const owner = await signInFictionalGoogle(principals, { sub: crypto.randomUUID(), email: 'owner-' + config.environmentId + '@example.invalid' });
      const uid = owner.user.uid, deviceUid = await ensureDeviceIdentity(principals);
      const root = 'http://127.0.0.1:9100/environments/' + config.environmentId;
      const project = config.firebase.projectId;
      const response = await fetch(root + '/administration/representativeUid.json?ns=' + project + '-default-rtdb',
        { method: 'PUT', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify(uid) });
      if (!response.ok) throw Error('FIXTURE_REPRESENTATIVE_REQUIRED');

      const directory = await createFirebasePerformanceDirectory(principals, config.environmentId, { emulatorDatabasePort: 9100 });
      const venue = { performanceDate: '2099-10-10', venueName: '架空の会場', venueTimeZone: 'Asia/Tokyo' };
      await directory.create(performanceId, { ...venue, name: '準備済みの架空公演' });
      await directory.create(otherPerformanceId, { ...venue, name: '未準備の架空公演' });
      const scope = { environmentId: config.environmentId, performanceId };
      const port = await createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
      await port.registration.request();
      await port.registration.bindHuman();
      const device = await port.registration.approveInitialManagementDevice();
      await port.issueSession(Date.now() + 5 * 60_000);
      await port.initializePerformanceControl();
      await port.initializePerformanceBusiness(1);
      const binding = { ...scope, humanUid: uid, deviceUid, storageEpoch: device.storageEpoch };
      await ensureDeviceKey(binding, true);
      const basis = await port.sharedSeats.initialPublication.basis();
      const versions = { layoutRevision: 0, assignmentRevision: 0, ticketRevision: 0, attendeeRevision: 0,
        controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision };
      const layout = createSection(createLayout(scope), { name: '準備済みの架空座席', rows: 2, columns: 3,
        axis: 'horizontal', seatOrder: 'forward', lines: [{ name: 'A' }, { name: 'B' }] }).after;
      await createSeatDraftStore(binding, () => {}).saveLocalDraft({ draftId: crypto.randomUUID(), layout, baseVersions: versions }, 0);
      await setPreparedPersistence(principals, true);
      port.dispose();
    }, { config, performanceId, otherPerformanceId });

    await page.goto(origin + '/#/events');
    const ready = page.getByRole('link').filter({ hasText: '準備済みの架空公演' });
    await expect(ready).toBeVisible();
    await ready.click();
    await page.getByRole('link', { name: '座席編集を開く' }).click();
    await expect(page.getByRole('heading', { name: '準備済みの架空座席' })).toBeVisible();
    await page.getByRole('link', { name: '← 公演一覧へ' }).click();
    await page.getByRole('link').filter({ hasText: '未準備の架空公演' }).click();
    await page.getByRole('link', { name: '座席編集を開く' }).click();
    await expect(page.getByText('座席編集を開けませんでした。', { exact: false })).toBeVisible();

    const unauthorized = await second.newPage();
    await unauthorized.route('**/app-config.json', route => route.fulfill({ json: config }));
    await unauthorized.goto(origin + '/#/events/' + performanceId + '/seats');
    await expect(unauthorized.getByRole('button', { name: 'Googleでログイン' })).toBeVisible();
    await expect(unauthorized.getByText('準備済みの架空座席')).toBeHidden();

    // 同じブラウザーの別タブでログアウトし、表示済みの一覧・座席編集・公演名が閉じることを確認する。
    const listTab = await page.context().newPage();
    const logoutTab = await page.context().newPage();
    try {
      await page.getByRole('link', { name: '← 公演一覧へ' }).click();
      await ready.click();
      await page.getByRole('link', { name: '座席編集を開く' }).click();
      await expect(page.getByRole('heading', { name: '準備済みの架空座席' })).toBeVisible();
      for (const peer of [listTab, logoutTab]) {
        await peer.route('**/app-config.json', route => route.fulfill({ json: config }));
        await peer.goto(origin + '/#/events');
        await expect(peer.getByRole('button', { name: 'ログアウト' })).toBeVisible();
      }
      await expect(listTab.getByText('準備済みの架空公演')).toBeVisible();
      await logoutTab.getByRole('button', { name: 'ログアウト' }).click();
      for (const peer of [page, listTab]) {
        await expect(peer.getByRole('button', { name: 'Googleでログイン' })).toBeVisible();
        await expect(peer.getByText('準備済みの架空公演')).toBeHidden();
        await expect(peer.getByText('準備済みの架空座席')).toBeHidden();
        await expect(peer).toHaveTitle('公演一覧 | コンサート受付');
      }
    } finally {
      await Promise.all([listTab.close(), logoutTab.close()]);
    }
  } finally {
    await second.close();
  }
});

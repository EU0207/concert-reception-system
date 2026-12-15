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


// 公演一覧から通常の管理者権限で公演を作り、代表者への自動割当も確認する。
test('PERF263-B01 公演を作成し、担当者と代表者の一覧に反映する', async ({ page, browser }) => {
  const environmentId = randomUUID();
  const config = { schemaVersion: 1, appVersion: '0.1.0', environmentType: 'evaluation-firebase', environmentId,
    environmentName: '架空の公演作成', firebase: { apiKey: 'demo-key', authDomain: 'localhost', projectId: project, appId: 'demo-web',
      databaseURL: 'https://' + project + '-default-rtdb.firebaseio.com/' } };
  const manager = await browser.newPage();
  const reads = [];
  manager.on('websocket', socket => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return;
      const { d: message } = JSON.parse(payload);
      if (message?.a === 'g' && typeof message.b?.p === 'string') reads.push(message.b.p);
    });
  });

  try {
    const identities = [];
    for (const person of [page, manager]) {
      await person.route('**/app-config.json', route => route.fulfill({ json: config }));
      await person.goto(origin + '/tests/emulator/device-management-fixture.html');
      await person.waitForFunction(() => window.deviceFixtureReady);
      identities.push(await person.evaluate(async config => {
        const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
        const { signInFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
        const principals = createFirebasePrincipals(config, 9291);
        const email = crypto.randomUUID() + '@example.invalid';
        const identity = { sub: crypto.randomUUID(), email };
        const { user } = await signInFictionalGoogle(principals, identity);
        return { uid: user.uid, identity };
      }, config));
    }
    const [{ uid: representativeUid }, { uid: managerUid, identity: managerIdentity }] = identities;
    const db = 'http://127.0.0.1:9100/environments/' + environmentId;
    const ns = '?ns=' + project + '-default-rtdb';
    const seeded = await page.request.put(db + '/administration/representativeUid.json' + ns, {
      headers: { authorization: 'Bearer owner' }, data: JSON.stringify(representativeUid),
    });
    expect(seeded.ok()).toBe(true);
    await page.evaluate(async ({ config, managerUid }) => {
      const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
      const { createFirebasePerformanceDirectory } = await import('/src/adapters/firebase/authorization-port.ts');
      const principals = createFirebasePrincipals(config, 9291);
      await (await createFirebasePerformanceDirectory(principals, config.environmentId, { emulatorDatabasePort: 9100 })).setManager(managerUid, true);
    }, { config, managerUid });

    await page.goto(origin + '/#/events');
    await expect(page.getByText('担当する公演はありません。')).toBeVisible();
    // エミュレーターの認証結果を一定の順で返し、中止後に届くケースも画面で再現する。
    await manager.route(/\/src\/adapters\/firebase\/authentication-ui-port\.ts(?:\?|$)/, async route => {
      const response = await route.fetch();
      const module = await response.text();
      const call = 'await reauthenticateHumanGoogle(principals);';
      expect(module).toContain(call);
      await route.fulfill({ response, body: module.replace(call, 'await window.initialDeviceTestAuthentication(principals);') });
    });
    await manager.goto(origin + '/#/events');
    await expect(manager.getByText('担当する公演はありません。')).toBeVisible();
    expect(reads.filter(path => path.includes('/performanceByUser/'))).toHaveLength(1);
    const initialReads = reads.length;
    await manager.getByRole('button', { name: '新しい公演を作成' }).click();
    const dialog = manager.getByRole('dialog', { name: '新しい公演' });
    const submit = dialog.getByRole('button', { name: '公演を作成', exact: true });
    const zone = dialog.getByRole('combobox', { name: '会場のタイムゾーン' });
    await expect(zone).toHaveValue('Asia/Tokyo');
    await expect(zone.locator('option')).toHaveCount(13);
    for (const [label, value] of [
      ['シンガポール', 'Asia/Singapore'],
      ['インド（コルカタ）', 'Asia/Kolkata'],
      ['ハワイ（ホノルル）', 'Pacific/Honolulu'],
    ]) {
      await zone.selectOption({ label });
      await expect(zone).toHaveValue(value);
    }
    await zone.selectOption({ label: 'フランス（パリ）' });
    await submit.click();
    await expect(dialog.getByText('公演名と会場名を入力してください。')).toBeVisible();
    await dialog.getByLabel('公演名', { exact: true }).fill('架空の新規公演');
    await dialog.getByLabel('会場名', { exact: true }).fill('架空のコンサートホール');
    await dialog.getByLabel('公演日', { exact: true }).fill('2020-12-08');
    await submit.click();
    await expect(dialog.getByText('公演日を確認してください。スタッフの利用期限を過ぎています。')).toBeVisible();
    await expect(dialog.getByLabel('公演名', { exact: true })).toHaveValue('架空の新規公演');
    expect(reads).toHaveLength(initialReads);
    await dialog.getByLabel('公演日', { exact: true }).fill('2099-12-08');

    // 割当と認証が有効なら、最後の本人確認から30分を超えていても作成できる。
    await manager.evaluate(() => {
      const actual = Date.now;
      Date.now = () => actual() + 31 * 60_000;
      window.restoreReviewClock = () => { Date.now = actual; };
    });
    await submit.click();
    await expect(manager.getByRole('heading', { name: '架空の新規公演' })).toBeVisible();
    const performanceId = new URL(manager.url()).hash.split('/').at(-1);
    await manager.getByRole('link', { name: '← 公演一覧へ' }).click();
    await expect(manager.getByRole('link', { name: /架空の新規公演/ })).toHaveCount(1);
    expect(reads.slice(initialReads)).toEqual([
      '/environments/' + environmentId + '/administration/representativeUid',
      '/environments/' + environmentId + '/administration/managers/' + managerUid,
      '/environments/' + environmentId + '/performanceByUser/' + managerUid + '/1/' + performanceId,
    ]);

    await expect(page.getByText('担当する公演はありません。')).toBeVisible();
    await page.getByRole('button', { name: '最新の公演を確認' }).click();
    await expect(page.getByRole('link', { name: /架空の新規公演/ })).toHaveCount(1);

    const stored = await page.request.get(db + '/performances/' + performanceId + '.json' + ns, {
      headers: { authorization: 'Bearer owner' },
    });
    expect(stored.ok()).toBe(true);
    const { control, roles, devices, summary } = await stored.json();
    expect(control.state).toBe('preparing');
    expect(control.calendar.venueTimeZone).toBe('Europe/Paris');
    expect(control.calendar.dayStartsAt).toBe(Date.parse('2099-12-07T23:00:00Z'));
    expect(summary.venueTimeZone).toBe('Europe/Paris');
    expect(roles[representativeUid].environmentRole).toBe('representative');
    expect(roles[managerUid].environmentRole).toBe('manager');
    expect(devices).toBeUndefined();

    // 公演作成とは別に、本人確認を開始したときだけ同じ端末を登録する。
    await manager.evaluate(() => window.restoreReviewClock());
    await manager.getByRole('link', { name: /架空の新規公演/ }).click();
    const check = manager.getByRole('button', { name: 'この端末の登録状況を確認' });
    const register = manager.getByRole('button', { name: '本人確認してこの端末を登録' });
    const registered = manager.getByText('この端末は、この公演で使う端末として登録済みです。');
    await check.click();
    await expect(register).toBeVisible();

    // ポップアップを閉じた通知が届かず、確認の古い応答が後から返る場合を再現する。
    await manager.evaluate(() => {
      window.initialDeviceTestAuthentication = () => new Promise(resolve => { window.finishAbandonedVerification = resolve; });
    });
    await register.click();
    await manager.getByRole('button', { name: '本人確認を中止' }).click();
    await expect(manager.getByText('本人確認が完了しませんでした。', { exact: false })).toBeVisible();
    await manager.evaluate(() => window.finishAbandonedVerification());
    const noDevice = await page.request.get(db + '/performances/' + performanceId + '/devices.json' + ns,
      { headers: { authorization: 'Bearer owner' } });
    expect(await noDevice.json()).toBeNull();

    await manager.evaluate(identity => {
      window.initialDeviceTestAuthentication = async principals => {
        const { reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
        await reauthenticateFictionalGoogle(principals, identity);
      };
    }, managerIdentity);
    await register.click();
    await expect(registered).toBeVisible();
    const deviceResult = await page.request.get(db + '/performances/' + performanceId + '.json' + ns,
      { headers: { authorization: 'Bearer owner' } });
    const saved = await deviceResult.json();
    const deviceUid = saved.initialManagementDevices[managerUid];
    expect(saved.devices[deviceUid]).toMatchObject({ humanUid: managerUid, active: true, approved: true });
    expect(saved.sessions).toBeUndefined();

    await manager.getByRole('link', { name: '← 公演一覧へ' }).click();
    await manager.getByRole('link', { name: /架空の新規公演/ }).click();
    await check.click();
    await expect(registered).toBeVisible();
    await expect(register).toBeHidden();
  } finally {
    await manager.close();
  }
});

/** 招待から端末を承認し、廃止後の同じブラウザーでの再申請まで確認する。 */
test('INV263-B01 公演詳細から参加・端末再申請・除外後の再招待を操作する', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const environmentId = randomUUID(), performanceId = randomUUID();
  const config = { schemaVersion: 1, appVersion: '0.1.0', environmentType: 'evaluation-firebase', environmentId,
    environmentName: '架空の管理環境', firebase: { apiKey: 'demo-key', authDomain: 'localhost', projectId: project, appId: 'demo-web',
      databaseURL: 'https://' + project + '-default-rtdb.firebaseio.com/' } };
  const scope = { environmentId, performanceId };
  const ownerIdentity = { sub: randomUUID(), email: 'owner-' + environmentId + '@example.invalid' };
  const staffContext = await browser.newContext();
  const staff = await staffContext.newPage();
  try {
    for (const tab of [page, staff]) await tab.route('**/app-config.json', route => route.fulfill({ json: config }));
    await page.route('**/src/adapters/firebase/authentication-ui-port.ts*', async route => {
      const response = await route.fetch();
      const original = await response.text();
      const patched = original.replace('await reauthenticateHumanGoogle(principals);',
        'await window.reauthenticateReenrollmentOwner(principals);');
      expect(patched).not.toBe(original);
      await route.fulfill({ response, body: patched });
    });
    await page.addInitScript(identity => {
      window.reauthenticateReenrollmentOwner = async principals => {
        const { reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
        await reauthenticateFictionalGoogle(principals, identity);
      };
    }, ownerIdentity);
    await page.goto(origin + '/tests/emulator/device-management-fixture.html');
    await page.evaluate(async ({ config, scope, ownerIdentity }) => {
      const { createFirebasePrincipals, ensureDeviceIdentity, setPreparedPersistence } = await import('/src/adapters/firebase/principals.ts');
      const { signInFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      const { createAuthorizationPort, createFirebasePerformanceDirectory } = await import('/src/adapters/firebase/authorization-port.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const principals = createFirebasePrincipals(config, 9291);
      const uid = (await signInFictionalGoogle(principals, ownerIdentity)).user.uid;
      const deviceUid = await ensureDeviceIdentity(principals);
      const root = 'http://127.0.0.1:9100/environments/' + scope.environmentId;
      const stored = await fetch(root + '/administration/representativeUid.json?ns=' + config.firebase.projectId + '-default-rtdb',
        { method: 'PUT', headers: { authorization: 'Bearer owner' }, body: JSON.stringify(uid) });
      if (!stored.ok) throw Error('FIXTURE_REPRESENTATIVE_REQUIRED');
      const directory = await createFirebasePerformanceDirectory(principals, scope.environmentId, { emulatorDatabasePort: 9100 });
      await directory.create(scope.performanceId, { name: '招待確認の架空公演', performanceDate: '2099-10-10',
        venueName: '架空の会場', venueTimeZone: 'Asia/Tokyo' });
      const port = await createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
      try {
        await port.registration.request();
        await port.registration.bindHuman();
        const device = await port.registration.approveInitialManagementDevice();
        await port.issueSession(Date.now() + 60 * 60_000);
        await port.initializePerformanceControl();
        await ensureDeviceKey({ ...scope, humanUid: uid, deviceUid, storageEpoch: device.storageEpoch }, true);
        await setPreparedPersistence(principals, true);
      } finally {
        port.dispose();
      }
    }, { config, scope, ownerIdentity });

    const detail = origin + '/#/events/' + performanceId;
    await page.goto(detail);
    await page.getByRole('link', { name: 'スタッフ招待を開く' }).click();
    await page.getByRole('button', { name: 'スタッフを招待', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'スタッフを招待' });
    const email = 'staff-' + environmentId + '@example.invalid';
    await form.getByLabel('招待先メールアドレス').fill(email);
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    const issued = page.getByRole('dialog', { name: '招待リンクを発行しました' });
    const url = await issued.getByLabel('招待URL').inputValue();
    await issued.getByRole('button', { name: '閉じる' }).click();

    await staff.goto(detail + '/staff-invitations');
    await expect(staff.getByRole('button', { name: 'Googleでログイン' })).toBeVisible();
    await expect(staff.getByRole('button', { name: 'スタッフを招待', exact: true })).toBeHidden();
    // 同じタブで別の画面から招待URLの断片へ移動しても、秘密はすぐにURLから除く。
    await staff.goto(url);
    await expect(staff.getByRole('heading', { name: '公演スタッフの招待' })).toBeVisible();
    await expect(staff).toHaveURL(origin + '/#/staff-invitation');
    await expect(staff.getByRole('dialog')).toHaveCount(0);
    await staff.getByRole('button', { name: '初めて利用する方' }).click();
    await staff.getByLabel('メールアドレス', { exact: true }).fill(email);
    await staff.getByLabel('パスワード', { exact: true }).fill('FictionalStaff123');
    await staff.getByLabel('表示名', { exact: true }).fill('招待確認スタッフ');
    await staff.getByRole('button', { name: '初回登録' }).click();
    await staff.getByRole('button', { name: '公演スタッフとして参加する' }).click();
    await expect(staff).toHaveURL(origin + '/#/staff-participation/' + performanceId);
    await page.getByRole('button', { name: 'スタッフ管理', exact: true }).click();
    const staffEntry = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '招待確認スタッフ', exact: true }) });
    await expect(staffEntry.getByText('端末申請なし')).toBeVisible();
    const pause = staffEntry.getByRole('button', { name: '一時停止', exact: true });
    const remove = staffEntry.getByRole('button', { name: '公演から外す', exact: true });
    await expect(pause).toHaveClass(/caution/);
    await expect(remove).toHaveClass(/danger/);
    await remove.click();
    const removal = page.getByRole('dialog', { name: '公演から外す' });
    await expect(removal.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await expect(removal.getByText('再招待した場合は、端末の再承認が必要です。', { exact: false })).toBeVisible();
    await removal.getByRole('button', { name: 'キャンセル' }).click();
    await pause.click();
    const suspension = page.getByRole('dialog', { name: '一時停止', exact: true });
    await expect(suspension.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await suspension.getByRole('button', { name: '一時停止', exact: true }).click();
    const suspensionBadge = staffEntry.locator('.staff-card-heading').getByText('一時停止中', { exact: true });
    await expect(suspensionBadge).toBeVisible();
    await expect(suspensionBadge).toHaveCSS('background-color', 'rgb(252, 233, 236)');
    const resumePause = staffEntry.getByRole('button', { name: '一時停止を解除', exact: true });
    await expect(resumePause).toBeVisible();
    await resumePause.click();
    await page.getByRole('dialog', { name: '一時停止を解除' }).getByRole('button', { name: '一時停止を解除' }).click();
    await expect(pause).toBeVisible();
    await expect(suspensionBadge).toBeHidden();
    await expect(page.getByRole('heading', { name: '代表者1', exact: true })).toBeVisible();

    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末の承認待ちです。')).toBeVisible();
    // 取得済み台帳の表示を保ち、明示更新で別端末からの申請を反映する。
    await expect(staffEntry.getByText('端末申請なし')).toBeVisible();
    await expect(staffEntry.getByText('端末の詳細', { exact: true })).toBeHidden();
    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    await expect(staffEntry.getByText('承認待ち 1台')).toBeVisible();
    const staffDetails = staffEntry.getByText('端末の詳細', { exact: true });
    await staffDetails.click();
    await expect(staffEntry.getByRole('listitem')).toContainText('承認待ち');
    await expect(staffEntry.getByRole('button', { name: 'このスタッフの端末管理を開く' })).toBeHidden();
    await staffDetails.click();

    await page.getByRole('button', { name: '端末管理', exact: true }).click();
    await expect(page.locator('.device-card')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'スタッフ管理に戻る', exact: true })).toBeVisible();
    const card = page.locator('.device-card').filter({ hasText: '招待確認スタッフ' });
    await card.getByRole('button', { name: '承認', exact: true }).click();
    await page.getByRole('dialog', { name: '端末の承認' }).getByRole('button', { name: '承認する' }).click();
    await expect(page.getByRole('dialog', { name: '変更しました' })).toBeVisible();
    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
    await staff.reload();
    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();

    await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();
    const oldDeviceName = await card.getByRole('heading').textContent();
    const retire = card.getByRole('button', { name: '廃止', exact: true });
    await expect(retire).toHaveCSS('background-color', 'rgb(159, 38, 49)');
    await retire.click();
    const retireDialog = page.getByRole('dialog', { name: '端末の廃止' });
    await expect(retireDialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await retireDialog.getByRole('button', { name: '廃止する' }).click();
    await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();

    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('この端末は、この公演で廃止されています。')).toBeVisible();
    await expect(staff.getByRole('button', { name: 'この端末を再申請' })).toBeHidden();

    const retired = page.getByText('廃止済み端末一覧（1台）', { exact: true });
    await retired.click();
    await card.getByRole('button', { name: '再申請を許可' }).click();
    const allow = page.getByRole('dialog', { name: '端末の再申請を許可' });
    await expect(allow.getByText('招待確認の架空公演', { exact: false })).toBeVisible();
    await allow.getByRole('button', { name: '本人確認へ' }).click();
    await expect(allow.getByRole('button', { name: 'Googleで本人確認して許可する' })).toBeEnabled();
    await allow.getByRole('button', { name: 'キャンセル' }).click();
    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('この端末は、この公演で廃止されています。')).toBeVisible();

    /** 本人確認後に管理側から再申請の有効期限付き許可を出す。 */
    async function grantReapplication() {
      await card.getByRole('button', { name: '再申請を許可' }).click();
      await allow.getByRole('button', { name: '本人確認へ' }).click();
      await allow.getByRole('button', { name: 'Googleで本人確認して許可する' }).click();
      await expect(page.getByText('再申請を許可しました。スタッフに再申請を案内してください。')).toBeVisible();
    }

    await grantReapplication();
    await retired.click();
    await card.getByRole('button', { name: '許可を取り消す' }).click();
    await page.getByRole('dialog', { name: '再申請の許可を取り消す' }).getByRole('button', { name: '許可を取り消す' }).click();
    await expect(page.getByText('再申請の許可を取り消しました。')).toBeVisible();
    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('この端末は、この公演で廃止されています。')).toBeVisible();

    await retired.click();
    await grantReapplication();

    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await staff.getByRole('button', { name: 'この端末を再申請' }).click();
    await expect(staff.getByText('端末の承認待ちです。')).toBeVisible();
    await staff.reload();
    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末の承認待ちです。')).toBeVisible();

    await page.getByRole('button', { name: '最新の状態を確認' }).click();
    const reapplication = page.locator('.device-card').filter({ hasText: '廃止済み端末の再申請' });
    await expect(reapplication.locator('.device-card-heading .device-reapplication-badge')).toHaveCSS('background-color', 'rgb(245, 239, 251)');
    await reapplication.getByRole('button', { name: '承認', exact: true }).click();
    const approval = page.getByRole('dialog', { name: '端末の承認' });
    await expect(approval.getByText(/以前の端末番号.+今回の端末番号/)).toBeVisible();
    await approval.getByRole('button', { name: '承認する' }).click();
    await page.getByRole('dialog', { name: '変更しました' }).getByRole('button', { name: '閉じる' }).click();
    await expect(card).toHaveCount(1);
    await expect(card.getByRole('heading')).not.toHaveText(oldDeviceName);
    await expect(page.getByText('廃止済み端末一覧（0台）')).toBeVisible();
    await page.getByText('再承認前の端末登録の履歴（1件）').click();
    await expect(page.getByText(oldDeviceName + ' ／ 廃止済み')).toBeVisible();

    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
    await staff.reload();
    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();

    await page.getByRole('button', { name: 'スタッフ管理に戻る' }).click();
    await remove.click();
    await removal.getByRole('button', { name: '本人確認へ' }).click();
    await removal.getByRole('button', { name: 'Googleで本人確認して公演から外す' }).click();
    const history = page.locator('details.staff-history');
    const formerStaff = history.getByRole('listitem').filter({ hasText: '招待確認スタッフ' });
    await expect(staffEntry).toHaveCount(0);
    await expect(formerStaff).toBeHidden();
    await page.getByText('公演から外したスタッフ（1人）').click();
    await expect(formerStaff).toBeVisible();
    await expect(formerStaff).toHaveCSS('display', 'flex');
    await expect(formerStaff).toHaveCSS('flex-wrap', 'wrap');
    await expect(formerStaff.getByText(/端末登録 2台/)).toBeVisible();
    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText(/この公演への参加が終了しています/)).toBeVisible();

    await history.getByRole('button', { name: 'スタッフ招待を開く' }).click();
    await page.getByRole('button', { name: 'スタッフを招待', exact: true }).click();
    await form.getByLabel('招待先メールアドレス').fill(email);
    await form.getByRole('button', { name: 'リンクを発行', exact: true }).click();
    await staff.goto(await issued.getByLabel('招待URL').inputValue());
    await issued.getByRole('button', { name: '閉じる' }).click();
    await staff.getByRole('button', { name: '公演スタッフとして参加する' }).click();
    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末の承認待ちです。')).toBeVisible();
    await page.getByRole('button', { name: '端末管理', exact: true }).click();
    const currentApplication = page.locator('.device-card').filter({ hasText: '招待確認スタッフ' });
    await expect(currentApplication).toHaveCount(1);
    await currentApplication.getByRole('button', { name: '承認', exact: true }).click();
    await page.getByRole('dialog', { name: '端末の承認' }).getByRole('button', { name: '承認する' }).click();
    await expect(page.getByRole('dialog', { name: '変更しました' })).toBeVisible();
    await staff.getByRole('button', { name: '承認状況を確認' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
    await staff.reload();
    await staff.getByRole('button', { name: 'この端末の承認を申請' }).click();
    await expect(staff.getByText('端末承認済みです。公演の事前準備に進めます。')).toBeVisible();
  } finally {
    await staffContext.close();
  }
});

// ローカルAuth・RTDBで、再申請の許可と通常の端末承認を一体化できる条件を確認する。
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { person, setup } from '../../tests/emulator/management-fixture.mjs';

/** 既存スタッフ端末の廃止記録をテスト前提として用意する。 */
async function retireFixture(fixture) {
  const headers = { authorization: 'Bearer owner' };
  const data = await (await fetch(fixture.root, { headers })).json();
  const device = data.devices[fixture.staffDevice];
  const response = await fetch(fixture.root, {
    method: 'PATCH', headers, body: JSON.stringify({
      ['devices/' + fixture.staffDevice]: { ...device, active: false, retired: true },
    }),
  });
  expect(response.ok).toBe(true);
}

/** 各端末資格と公演内の通常SDKをブラウザーに用意する。 */
async function prepareCandidates(fixture, candidates) {
  await fixture.target.evaluate(async ({ scope, settings, candidates }) => {
    const { initializeApp, initializeAuth, connectAuthEmulator, signInAnonymously,
      getDatabase, connectDatabaseEmulator, ref, update } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createDeviceRegistrationPort } = await import('/src/adapters/firebase/device-registration-port.ts');
    const { readHumanIdentity } = await import('/src/adapters/firebase/principals.ts');
    const old = window.devicePrincipals;
    const oldDatabase = getDatabase(old.deviceApp);
    const humanDatabase = getDatabase(old.humanApp);
    const root = 'environments/' + scope.environmentId + '/performances/' + scope.performanceId;
    const human = await readHumanIdentity(old);
    const oldUid = old.deviceAuth.currentUser.uid;

    /** 新端末の匿名資格で仮登録し、旧資格を使った関連付けを返す。 */
    async function createCandidate(name) {
      const app = initializeApp(settings.firebase, 'trial:' + name);
      const auth = initializeAuth(app, { persistence: [] });
      connectAuthEmulator(auth, 'http://127.0.0.1:9291', { disableWarnings: true });
      const { user } = await signInAnonymously(auth);
      const db = getDatabase(app);
      connectDatabaseEmulator(db, '127.0.0.1', 9100);
      const registration = createDeviceRegistrationPort({
        root, scope, deviceUid: user.uid, humanDatabase, deviceDatabase: db,
        verify: () => readHumanIdentity(old), serverNow: async () => Date.now(),
      });
      await registration.request();

      return {
        uid: user.uid,
        registration,
        /** 旧端末の資格で申請先を一度だけ確定する。 */
        async claim(permit) {
          await update(ref(oldDatabase, root), {
            ['trialReenrollmentPermits/' + oldUid]: {
              ...permit, stage: 'claimed', newDeviceUid: user.uid,
            },
            ['trialReenrollmentTargets/' + user.uid]: {
              oldDeviceUid: oldUid, permitId: permit.permitId, humanUid: human.uid,
            },
          });
        },
      };
    }

    window.trialCandidates = await Promise.all(candidates.map(createCandidate));
  }, { scope: fixture.scope, settings: fixture.settings, candidates });
}

/** 既存の管理端末資格で、回収した端末への再申請を許可する。 */
async function issuePermit(page, fixture) {
  const permit = { permitId: randomUUID(), humanUid: fixture.staff.uid, newDeviceUid: '',
    expiresAt: Date.now() + 60_000, stage: 'allowed', resultId: '' };
  const args = { permit, scope: fixture.scope, retired: fixture.staffDevice, google: fixture.ownerGoogle };
  await page.evaluate(async ({ permit, scope, retired }) => {
    const { getFictionalDeviceDatabase, ref, get, set, serverTimestamp } = await import('/tests/emulator/sdk-fixture.mjs');
    const db = getFictionalDeviceDatabase(window.devicePrincipals);
    const root = 'environments/' + scope.environmentId + '/performances/' + scope.performanceId;
    const { snapshot } = await window.managementPort.fetchCurrent();
    const draft = ref(db, root + '/trialReenrollmentIntents/' + retired);
    await set(draft, { permitId: permit.permitId, actorDeviceUid: snapshot.deviceAuthUid, actorUid: snapshot.role.humanUid,
      sessionRevision: snapshot.session.revision, previousAuthTime: snapshot.session.humanAuthTime, startedAt: serverTimestamp() });
    window.trialIntent = (await get(draft)).val();
  }, args);

  /** 許可を保存する。同じ端末の新しい本人確認が済むまでサーバーが拒否する。 */
  async function storePermit() {
    await page.evaluate(async ({ permit, scope, retired }) => {
      const { getFictionalDeviceDatabase, ref, set } = await import('/tests/emulator/sdk-fixture.mjs');
      const db = getFictionalDeviceDatabase(window.devicePrincipals);
      const root = 'environments/' + scope.environmentId + '/performances/' + scope.performanceId;
      await set(ref(db, root + '/trialReenrollmentPermits/' + retired), permit);
    }, args);
  }

  await expect(storePermit()).rejects.toThrow(/permission.denied/i);
  // Firebaseの本人確認時刻は秒精度のため、確実に開始時刻より後になる秒まで待つ。
  await page.waitForFunction(() => Math.floor(Date.now() / 1000) * 1000 > window.trialIntent.startedAt);
  await page.evaluate(async google => {
    const { reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    await reauthenticateFictionalGoogle(window.devicePrincipals, google);
    await window.managementPort.issueSession(Date.now() + 30 * 60_000);
  }, fixture.ownerGoogle);
  await storePermit();
  return permit;
}

/** 現行の端末承認の入力と、同じ書込みで消費する許可を固定する。 */
async function prepareApproval(page, fixture, permit, operationId, consume) {
  return page.evaluate(async ({ retired, permit, operationId, consume }) => {
    const { serverTimestamp } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createDeviceChangePlan } = await import('/src/domain/authorization/device-safety.ts');
    const { snapshot, inventory, serverNow } = await window.managementPort.devices.list();
    const plan = createDeviceChangePlan(snapshot, inventory, {
      operationId, kind: 'approve', targetDeviceUid: permit.newDeviceUid,
      expectedRevision: 1, replacementDeviceUid: '',
    }, serverNow);

    const changes = {
      ['devices/' + permit.newDeviceUid]: plan.device,
      ['deviceAuthorizationOperations/' + operationId]: { ...plan.operation, committedAt: serverTimestamp() },
    };
    if (consume) changes['trialReenrollmentPermits/' + retired] = { ...permit, stage: 'approved', resultId: operationId };
    return changes;
  }, { retired: fixture.staffDevice, permit, operationId, consume });
}

/** 固定済みの書込みを送信し、現行SDKから同じ操作IDの結果を読む。 */
async function commitApproval(page, scope, operationId, changes) {
  return page.evaluate(async ({ scope, operationId, changes }) => {
    const { getFictionalDeviceDatabase, ref, update } = await import('/tests/emulator/sdk-fixture.mjs');
    const db = getFictionalDeviceDatabase(window.devicePrincipals);
    const root = 'environments/' + scope.environmentId + '/performances/' + scope.performanceId;
    await update(ref(db, root), changes);
    const result = await window.managementPort.devices.receipt(operationId);
    return result?.targetDeviceUid;
  }, { scope, operationId, changes });
}

/** 検証用の書込みを用意し、同じ操作IDで送信する。 */
async function approve(page, fixture, permit, operationId, consume) {
  const changes = await prepareApproval(page, fixture, permit, operationId, consume);
  return commitApproval(page, fixture.scope, operationId, changes);
}

test('DE371-S02 旧端末で1件だけ新申請を結び付け、承認と許可の消費を同時に行う', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await retireFixture(fixture);
    await prepareCandidates(fixture, [randomUUID(), randomUUID()]);

    const missing = { permitId: randomUUID(), humanUid: fixture.staff.uid, expiresAt: Date.now() + 60_000 };
    await expect(fixture.target.evaluate(permit => window.trialCandidates[0].claim(permit), missing))
      .rejects.toThrow(/permission.denied/i);
    const permit = await issuePermit(page, fixture);

    const winner = await fixture.target.evaluate(async permit => {
      const results = await Promise.allSettled(window.trialCandidates.map(candidate => candidate.claim(permit)));
      const accepted = results.flatMap((result, index) => result.status === 'fulfilled' ? [index] : []);
      if (accepted.length !== 1) throw Error('EXPECTED_ONE_ACCEPTED_CLAIM');
      const candidate = window.trialCandidates[accepted[0]];
      window.trialWinner = candidate;
      return candidate.uid;
    }, permit);

    const wrongPerson = await person(false);
    await expect(fixture.target.evaluate(async ({ wrongPerson, original }) => {
      const { signInHumanPassword } = await import('/src/adapters/firebase/principals.ts');
      try {
        await signInHumanPassword(window.devicePrincipals, wrongPerson.email, wrongPerson.password);
        await window.trialWinner.registration.bindHuman();
      } finally {
        await signInHumanPassword(window.devicePrincipals, original.email, original.password);
      }
    }, { wrongPerson, original: fixture.staff })).rejects.toThrow(/permission.denied/i);
    await fixture.target.evaluate(() => window.trialWinner.registration.bindHuman());

    const claimed = { ...permit, stage: 'claimed', newDeviceUid: winner };
    await expect(approve(page, fixture, claimed, randomUUID(), false)).rejects.toThrow(/permission.denied/i);

    const operation = randomUUID();
    expect(await approve(page, fixture, claimed, operation, true)).toBe(winner);
    expect(await page.evaluate(id => window.managementPort.devices.receipt(id), operation))
      .toMatchObject({ operationId: operation, kind: 'approve', targetDeviceUid: winner });

    const stored = await (await fetch(fixture.root, { headers: { authorization: 'Bearer owner' } })).json();
    expect(stored.trialReenrollmentPermits[fixture.staffDevice]).toMatchObject({ stage: 'approved', resultId: operation });
    expect(stored.devices[fixture.staffDevice]).toMatchObject({ active: false, retired: true });
    expect(stored.devices[winner]).toMatchObject({ approved: true, preparedRoleRevision: 0 });
  } finally {
    await fixture.other.close();
  }
});

test('DE371-S03 取消後の本人証明と、管理権限を失った端末の再承認を拒否する', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await retireFixture(fixture);
    await prepareCandidates(fixture, [randomUUID()]);
    const permit = await issuePermit(page, fixture);

    const winner = await fixture.target.evaluate(async permit => {
      const [candidate] = window.trialCandidates;
      await candidate.claim(permit);
      await candidate.registration.bindHuman();
      return candidate.uid;
    }, permit);

    const claimed = { ...permit, stage: 'claimed', newDeviceUid: winner };
    const state = new URL(fixture.root);
    state.pathname = state.pathname.replace(/\.json$/, '/roles/' + fixture.owner.uid + '/active.json');
    const headers = { authorization: 'Bearer owner' };
    const operation = randomUUID();
    const changes = await prepareApproval(page, fixture, claimed, operation, true);
    expect((await fetch(state, { method: 'PUT', headers, body: 'false' })).ok).toBe(true);
    await expect(commitApproval(page, fixture.scope, operation, changes)).rejects.toThrow(/permission.denied/i);
    expect((await fetch(state, { method: 'PUT', headers, body: 'true' })).ok).toBe(true);

    await page.evaluate(async ({ scope, oldUid, claimed }) => {
      const { getFictionalDeviceDatabase, ref, set } = await import('/tests/emulator/sdk-fixture.mjs');
      const db = getFictionalDeviceDatabase(window.devicePrincipals);
      const root = 'environments/' + scope.environmentId + '/performances/' + scope.performanceId;
      await set(ref(db, root + '/trialReenrollmentPermits/' + oldUid), { ...claimed, stage: 'cancelled' });
    }, { scope: fixture.scope, oldUid: fixture.staffDevice, claimed });
    await expect(approve(page, fixture, claimed, randomUUID(), true)).rejects.toThrow(/permission.denied/i);
    await expect(fixture.target.evaluate(() => window.trialCandidates[0].registration.bindHuman()))
      .rejects.toThrow(/permission.denied/i);
    const stored = await (await fetch(fixture.root, { headers })).json();
    expect(stored.devices[winner].approved).toBe(false);
    expect(stored.trialReenrollmentPermits[fixture.staffDevice].stage).toBe('cancelled');
  } finally {
    await fixture.other.close();
  }
});


test('DE371-S04 期限の過ぎた許可は、条件の一致した旧端末からも使えない', async ({ page, browser }) => {
  const fixture = await setup(page, browser);
  try {
    await retireFixture(fixture);
    await prepareCandidates(fixture, [randomUUID()]);
    const permit = await issuePermit(page, fixture);
    const expired = { ...permit, expiresAt: Date.now() - 1000 };
    const path = new URL(fixture.root);
    path.pathname = path.pathname.replace(/\.json$/, '/trialReenrollmentPermits/' + fixture.staffDevice + '.json');
    const headers = { authorization: 'Bearer owner' };
    expect((await fetch(path, { method: 'PUT', headers, body: JSON.stringify(expired) })).ok).toBe(true);
    await expect(fixture.target.evaluate(permit => window.trialCandidates[0].claim(permit), expired))
      .rejects.toThrow(/permission.denied/i);
    expect((await (await fetch(path, { headers })).json()).stage).toBe('allowed');
  } finally {
    await fixture.other.close();
  }
});

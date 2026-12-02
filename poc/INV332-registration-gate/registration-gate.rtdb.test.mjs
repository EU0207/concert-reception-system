// ローカルRTDBで同じ招待に対する条件付き更新の結果を確認する。

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRegistrationGate } from './registration-gate.mjs';

// エミュレーター内の、この試験専用の招待だけに接続する。
function createStore() {
  const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  assert.match(host ?? '', /^127\.0\.0\.1:\d+$/);

  const key = randomUUID();
  const url = 'http://' + host + '/registrationProofs/' + key + '.json?ns=demo-inv332-registration';
  const email = 'rtdb-staff@example.invalid';
  const headers = { Authorization: 'Bearer owner', 'X-Firebase-ETag': 'true' };
  let conflicts = 0;
  let claimBarrier;

  // この試験専用の招待を読み、書込みで照合に使う版を取得する。
  async function readCurrent() {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    return { value: await response.json(), etag: response.headers.get('etag') };
  }

  // GET後に同じ値を見ていた書込みが競合したら、古い状態を上書きしない。
  async function save(value, etag) {
    const response = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : {}) },
      body: JSON.stringify(value),
    });
    await response.arrayBuffer();
    if (response.status === 412) {
      conflicts++;
      return false;
    }
    assert.equal(response.status, 200);
    return true;
  }

  // 招待の更新は、読み取った版が現在も有効なときに限る。
  async function update(makeNext, beforeSave) {
    const { value, etag } = await readCurrent();
    const next = makeNext(value);
    if (!next) return undefined;
    assert(etag);
    await beforeSave?.();
    return await save(next, etag) ? next : undefined;
  }

  // 招待を初回登録に使えるか、現在の状態で判断する。
  function eligible(value, at) {
    return value?.state === 'open' && value.expiresAt > at;
  }

  return {
    key,
    email,
    // 架空の招待を試験専用キーへ保存する。
    async seed() { await save({ email, state: 'open', expiresAt: 2_000 }); },
    // 対象の招待を登録可能な状態から取り消す。
    async cancel() {
      return update(value => value?.state === 'open' ? { ...value, state: 'cancelled' } : undefined);
    },
    readCurrent,
    // 作成予約の要求を、全件が同じ版を取得するまで待機させる。
    holdConcurrentClaims(expected) {
      const ready = Promise.withResolvers();
      let count = 0;
      claimBarrier = async () => {
        count++;
        if (count === expected) ready.resolve();
        await ready.promise;
      };
    },
    // 異なる要求が同じ版へ書き込んだときの競合数を確認する。
    conflicts() { return conflicts; },
    invitations: {
      // 権限判定に必要な範囲だけを、この試験専用の保存先から取得する。
      async read(invitationKey) {
        assert.equal(invitationKey, key);
        return (await readCurrent()).value;
      },
      // 確認値を条件付きで保存する。
      async replaceVerification(invitationKey, verification, at) {
        assert.equal(invitationKey, key);
        return update(value => eligible(value, at) ? { ...value, verification } : undefined);
      },
      // 現行の招待と確認値を照合し、作成予約を一体で保存する。
      async claim(invitationKey, verification, at) {
        assert.equal(invitationKey, key);
        return update(value => eligible(value, at) && value.verification === verification
          ? { ...value, state: 'registering' }
          : undefined, claimBarrier);
      },
      // 予約した認証アカウントの作成結果を確定する。
      async complete(invitationKey, uid) {
        assert.equal(invitationKey, key);
        const completed = await update(value => value?.state === 'registering'
          ? { ...value, state: 'created', uid }
          : undefined);
        assert(completed);
      },
    },
  };
}

// 実際のメールと認証サービスに接続せず、RTDBの競合制御だけを評価する。
async function fixture() {
  const store = createStore();
  const proofs = [];
  let creations = 0;
  const gate = createRegistrationGate({
    invitations: store.invitations,
    delivery: {
      // 確認値を架空宛先へのメッセージとして記録する。
      async send(email, proof) {
        assert.equal(email, store.email);
        proofs.push(proof);
      },
    },
    authentication: {
      // 作成要求が実行された件数を記録する。
      async createVerifiedUser(email) {
        assert.equal(email, store.email);
        creations++;
        return 'sample-rtdb-uid';
      },
    },
    now: () => 1_000,
  });

  await store.seed();
  assert(await gate.sendVerification(store.key));
  return {
    ...store,
    gate,
    proof: proofs[0],
    // 認証サービスへ届いた作成要求の件数を返す。
    creations() { return creations; },
  };
}

test('RTDBで同じ招待に競合する登録を一件だけ確定できる', { timeout: 10_000 }, async () => {
  const { gate, key, proof, readCurrent, creations, conflicts, holdConcurrentClaims } = await fixture();
  holdConcurrentClaims(3);
  const results = await Promise.all([
    gate.register(key, proof, 'sample-password'),
    gate.register(key, proof, 'sample-password'),
    gate.register(key, proof, 'sample-password'),
  ]);

  assert.deepEqual(results.toSorted(), ['created', 'unavailable', 'unavailable']);
  assert.equal(creations(), 1);
  assert.equal(conflicts(), 2);
  assert.equal((await readCurrent()).value.uid, 'sample-rtdb-uid');
});

test('RTDBで先に確定した招待取消しを確認値で覆せない', async () => {
  const { gate, key, proof, cancel, readCurrent, creations } = await fixture();
  assert(await cancel());

  assert.equal(await gate.register(key, proof, 'sample-password'), 'unavailable');
  assert.equal(creations(), 0);
  assert.equal((await readCurrent()).value.state, 'cancelled');
});

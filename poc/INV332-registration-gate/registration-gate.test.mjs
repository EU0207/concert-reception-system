// 架空の招待とメールを用い、初回登録の認可と取消しの境界を確認する。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRegistrationGate } from './registration-gate.mjs';

// 同じテスト用招待に対する照合と状態変更を、同期処理で一体化する。
function fixture() {
  const invitationKey = 'sample-invitation';
  const email = 'invited-staff@example.invalid';
  const initialTime = 1_000;
  let time = initialTime;
  let failCreation = false;
  let holdCreation;
  const invite = { state: 'open', email, expiresAt: initialTime + 1_000 };
  const messages = [];
  const creations = [];

  // 招待を初回登録に使えるか、現在の状態で検査する。
  function eligible(key, at) {
    return key === invitationKey && invite.state === 'open' && at < invite.expiresAt;
  }

  const invitations = {
    // 利用できる個別招待の情報を取得する。
    async read(key) {
      return key === invitationKey ? { ...invite } : undefined;
    },
    // 有効な招待の確認値を置き換え、以前の確認値を失効させる。
    async replaceVerification(key, value, at) {
      if (!eligible(key, at)) return undefined;
      invite.verification = value;
      return { email: invite.email };
    },
    // 有効な招待と確認値を一体で検査し、重複登録を防ぐ状態に移す。
    async claim(key, value, at) {
      if (!eligible(key, at) || invite.verification !== value) return undefined;
      invite.state = 'registering';
      return { email: invite.email };
    },
    // 作成済みの認証アカウントを確認結果に結び付ける。
    async complete(key, uid) {
      assert.equal(key, invitationKey);
      assert.equal(invite.state, 'registering');
      invite.state = 'created';
      invite.uid = uid;
    },
  };
  const delivery = {
    // 実際のメール配信に代えて、今回送る宛先と確認値を記録する。
    async send(address, proof) {
      messages.push({ address, proof });
    },
  };
  const authentication = {
    // 認証サービスの呼出し回数と、並行中・応答不明の状態を作る。
    async createVerifiedUser(address, _password, displayName) {
      creations.push({ address, displayName });
      await holdCreation;
      if (failCreation) throw new Error('作成結果を受信できませんでした');
      return 'sample-uid';
    },
  };

  return {
    invitationKey, invite, email, messages, creations,
    gate: createRegistrationGate({ invitations, delivery, authentication, now: () => time }),
    // 期限切れちょうどの状態へ進める。
    expire() { time = invite.expiresAt; },
    // 作成処理が返るまでの時間を、テスト中だけ制御する。
    hold(promise) { holdCreation = promise; },
    // 認証サービスの作成結果を受信できなかった状態にする。
    loseCreationResponse() { failCreation = true; },
  };
}

test('招待なしや期限切れではフォームとメール送信へ進めない', async () => {
  const { gate, invitationKey, messages } = fixture();

  assert.equal(await gate.canOpen('unknown'), false);
  assert.equal(await gate.sendVerification('unknown'), false);
  assert.equal(messages.length, 0);
  assert.equal(await gate.canOpen(invitationKey), true);

  const expired = fixture();
  expired.expire();
  assert.equal(await expired.gate.canOpen(expired.invitationKey), false);
  assert.equal(await expired.gate.sendVerification(expired.invitationKey), false);
});

test('確認値を受け取った招待先だけが一度登録できる', async () => {
  const { gate, invitationKey, invite, email, messages, creations } = fixture();

  assert.equal(await gate.sendVerification(invitationKey), true);
  assert.equal(messages[0].address, email);
  assert.equal(await gate.register(invitationKey, 'incorrect-proof', 'sample-password', '受付スタッフ'), 'unavailable');
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'created');
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'unavailable');
  assert.deepEqual(creations, [{ address: email, displayName: '受付スタッフ' }]);
  assert.equal(invite.uid, 'sample-uid');
});

test('メール送信後に取り消された招待からは作成できない', async () => {
  const { gate, invitationKey, invite, messages, creations } = fixture();

  await gate.sendVerification(invitationKey);
  invite.state = 'cancelled';
  assert.equal(await gate.canOpen(invitationKey), false);
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'unavailable');
  assert.equal(creations.length, 0);
});

test('再送後は最新の確認値でだけ登録できる', async () => {
  const { gate, invitationKey, messages, creations } = fixture();

  await gate.sendVerification(invitationKey);
  await gate.sendVerification(invitationKey);
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'unavailable');
  assert.equal(await gate.register(invitationKey, messages[1].proof, 'sample-password', '受付スタッフ'), 'created');
  assert.equal(creations.length, 1);
});

test('同時要求や応答喪失後の再試行でアカウントを作り直さない', async () => {
  const { gate, invitationKey, invite, messages, creations, hold, loseCreationResponse } = fixture();
  const release = Promise.withResolvers();

  await gate.sendVerification(invitationKey);
  hold(release.promise);
  loseCreationResponse();

  const pending = gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ');
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'unavailable');
  release.resolve();
  await assert.rejects(pending, /作成結果を受信できませんでした/);

  assert.equal(invite.state, 'registering');
  assert.equal(await gate.register(invitationKey, messages[0].proof, 'sample-password', '受付スタッフ'), 'unavailable');
  assert.equal(creations.length, 1);
});

test('表示名が空白の場合は招待を消費せず、再入力できる', async () => {
  const { gate, invitationKey, invite, messages, creations, email } = fixture();

  await gate.sendVerification(invitationKey);
  const { proof } = messages[0];
  assert.equal(await gate.register(invitationKey, proof, 'sample-password', '   '), 'invalid-display-name');
  assert.equal(invite.state, 'open');
  assert.equal(creations.length, 0);

  assert.equal(await gate.register(invitationKey, proof, 'sample-password', '  サンプル受付  '), 'created');
  assert.deepEqual(creations, [{ address: email, displayName: 'サンプル受付' }]);
});

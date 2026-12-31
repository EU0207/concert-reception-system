// Authエミュレーター専用の架空Google資格。実Googleのログイン処理には使用しない。
import {
  GoogleAuthProvider,
  linkWithCredential,
  reauthenticateWithCredential,
  signInWithCredential,
} from 'firebase/auth';
import { getDatabase, goOffline, goOnline, onValue, ref } from 'firebase/database';
export { initializeApp, getApps } from 'firebase/app';
export { connectAuthEmulator, indexedDBLocalPersistence, initializeAuth, signInAnonymously } from 'firebase/auth';
export { connectDatabaseEmulator, getDatabase, ref, get, set, onValue, update, serverTimestamp } from 'firebase/database';

/** ローカルの既存Google資格で別ブラウザーの同じ架空本人にログインする。 */
export async function signInFictionalGoogle(principals, identity) {
  if (principals.humanAuth.emulatorConfig?.host !== '127.0.0.1' || !principals.humanApp.options.projectId.startsWith('demo-'))
    throw Error('EMULATOR_REQUIRED');
  return signInWithCredential(principals.humanAuth, GoogleAuthProvider.credential(JSON.stringify({ ...identity, email_verified: true })));
}

/** 同一の本人・端末のIDトークンを更新し、認証時刻と資格が変わらないことを確認する。 */
export async function refreshFictionalTokens(principals) {
  if (principals.humanAuth.emulatorConfig?.host !== '127.0.0.1' ||
      principals.deviceAuth.emulatorConfig?.host !== '127.0.0.1') throw Error('EMULATOR_REQUIRED');
  const users=[principals.humanAuth.currentUser,principals.deviceAuth.currentUser];
  const before=await Promise.all(users.map(user=>user.getIdTokenResult()));
  // エミュレーターの発行時刻が秒単位なので、新しい発行時刻になるまで待つ。
  await new Promise(resolve=>setTimeout(resolve,1100));
  const after=await Promise.all(users.map(user=>user.getIdTokenResult(true)));
  return before.every((token,index)=>token.token!==after[index].token&&token.authTime===after[index].authTime);
}

/** ローカルdemoに接続した端末DBだけを、直接要求の試験へ渡す。 */
export function getFictionalDeviceDatabase(principals) {
  if (principals.deviceAuth.emulatorConfig?.host !== '127.0.0.1' || !principals.deviceApp.options.projectId.startsWith('demo-')) {
    throw Error('EMULATOR_REQUIRED');
  }

  return getDatabase(principals.deviceApp);
}

export function disconnectFictionalDevice(principals) {
  if (principals.deviceAuth.emulatorConfig?.host !== '127.0.0.1') throw Error('EMULATOR_REQUIRED');
  goOffline(getDatabase(principals.deviceApp));
}

/** ローカル端末を再接続し、RTDBの接続が戻ってから確認を再開する。 */
export async function reconnectFictionalDevice(principals) {
  const database = getFictionalDeviceDatabase(principals);
  goOffline(database);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(Error('EMULATOR_RECONNECT_TIMEOUT'));
    }, 10_000);
    const unsubscribe = onValue(ref(database, '.info/connected'), snapshot => {
      if (snapshot.val() !== true) return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
    goOnline(database);
  });
}

export async function reauthenticateFictionalGoogle(principals, identity) {
  if (
    principals.humanAuth.emulatorConfig?.host !== '127.0.0.1' ||
    !principals.humanApp.options.projectId.startsWith('demo-')
  )
    throw Error('EMULATOR_REQUIRED');
  const credential = GoogleAuthProvider.credential(
    JSON.stringify({ ...identity, email_verified: true }),
  );
  await reauthenticateWithCredential(principals.humanAuth.currentUser, credential);
}

export async function linkFictionalGoogle(principals, identity) {
  if (
    principals.humanAuth.emulatorConfig?.host !== '127.0.0.1' ||
    !principals.humanApp.options.projectId.startsWith('demo-')
  )
    throw Error('EMULATOR_REQUIRED');
  const user = principals.humanAuth.currentUser;
  const credential = GoogleAuthProvider.credential(
    JSON.stringify({ ...identity, email_verified: true }),
  );
  const linked = await linkWithCredential(user, credential);
  await reauthenticateWithCredential(linked.user, credential);
  return linked.user.uid;
}

// 現行Rulesに再申請の試験用境界を加える。生成物はローカル検証専用。
import { mkdir, writeFile } from 'node:fs/promises';
import { generateDatabaseRules, preparedAuthorization } from '../../firebase/authorization-rules.mjs';

const performanceRoot = "root.child('environments/'+$environmentId+'/performances/'+$performanceId)";
const intentCollection = 'trialReenrollmentIntents';
const permitCollection = 'trialReenrollmentPermits';
const targetCollection = 'trialReenrollmentTargets';
const intentFields = ['permitId', 'actorDeviceUid', 'actorUid', 'sessionRevision', 'previousAuthTime', 'startedAt'];
const permitFields = ['permitId', 'humanUid', 'newDeviceUid', 'expiresAt', 'stage', 'resultId'];
const targetFields = ['permitId', 'oldDeviceUid', 'humanUid'];

/** 指定した子キーの値を読むRules式を作る。 */
const field = (node, key) => `${node}.child('${key}').val()`;

/** 指定した項目が二つのレコードで一致することを検証する。 */
const same = (left, right, keys) => keys.map(key => `${field(left, key)} === ${field(right, key)}`).join(' && ');

/** 必須項目以外を受け付けない検証用レコードを作る。 */
function record(fields, read, write) {
  return {
    '.read': read,
    '.write': `newData.exists() && newData.hasChildren(${JSON.stringify(fields)}) && (${write})`,
    ...Object.fromEntries(fields.map(key => [key, { '.validate': true }])),
    $other: { '.validate': false },
  };
}

/** 現行のローカルRulesに、許可・申請の結び付け・承認の検証条件を重ねる。 */
export function trialRules() {
  const database = generateDatabaseRules();
  const performance = database.rules.environments.$environmentId.performances.$performanceId;

  /** 公演内の対象端末・許可・申請参照を取り出す式を作る。 */
  const deviceAt = (base, uid) => `${base}.child('devices').child(${uid})`;

  /** 廃止端末IDに対応する許可を取り出す式を作る。 */
  const permitAt = (base, uid) => `${base}.child('${permitCollection}').child(${uid})`;

  /** 新しい端末IDから申請参照を取り出す式を作る。 */
  const targetAt = (base, uid) => `${base}.child('${targetCollection}').child(${uid})`;

  const oldDevice = deviceAt(performanceRoot, '$oldUid');
  const actor = deviceAt(performanceRoot, 'auth.uid');
  const actorRole = `${performanceRoot}.child('roles').child(${field(actor, 'humanUid')})`;
  const session = `${performanceRoot}.child('sessions').child(auth.uid)`;
  const manager = `(${preparedAuthorization()} && (${field(actorRole, 'role')} === 'owner'
    || ${field(actorRole, 'role')} === 'deputy'))`;
  const recentManager = `${manager} && now - ${field(session, 'humanAuthTime')} <= 900000`;
  const oldOwner = `auth != null && auth.token.firebase.sign_in_provider === 'anonymous' && auth.uid === $oldUid`;
  const post = 'newData.parent().parent()';
  const oldRegistration = `${oldDevice}.exists() && ${field(oldDevice, 'retired')} === true
    && ${field(oldDevice, 'active')} === false && ${field(oldDevice, 'humanUid')} === ${field('newData', 'humanUid')}`;
  const targetRole = `${performanceRoot}.child('roles').child(${field('newData', 'humanUid')})`;
  const staffDeadline = field(`${performanceRoot}.child('control')`, 'staffDeadline');
  const staff = `${field(targetRole, 'environmentId')} === $environmentId
    && ${field(targetRole, 'performanceId')} === $performanceId && ${field(targetRole, 'active')} === true
    && (${field(targetRole, 'role')} === 'receptionist' || ${field(targetRole, 'role')} === 'temporary')
    && ${field(targetRole, 'startsAt')} <= now && now < ${field(targetRole, 'endsAt')} && now < ${staffDeadline}`;
  const stable = same('newData', 'data', ['permitId', 'humanUid', 'expiresAt']);
  const targetUid = field('newData', 'newDeviceUid');
  const request = `${performanceRoot}.child('deviceRegistrationRequests').child(${targetUid})`;
  const linked = targetAt(post, targetUid);
  const newGrant = deviceAt(post, targetUid);
  const resultId = field('newData', 'resultId');
  const receipt = `${post}.child('deviceAuthorizationOperations').child(${resultId})`;

  const intent = `${performanceRoot}.child('${intentCollection}').child($oldUid)`;
  const actorUid = field(actor, 'humanUid');
  const confirmedForIntent = `${intent}.exists() && ${field(intent, 'permitId')} === ${field('newData', 'permitId')}
    && ${field(intent, 'actorDeviceUid')} === auth.uid && ${field(intent, 'actorUid')} === ${actorUid}
    && ${field(session, 'revision')} > ${field(intent, 'sessionRevision')}
    && ${field(session, 'humanAuthTime')} > ${field(intent, 'previousAuthTime')}
    && ${field(session, 'humanAuthTime')} >= ${field(intent, 'startedAt')}
    && now - ${field(intent, 'startedAt')} <= 900000`;

  const issue = `(${recentManager} && ${staff} && ${oldRegistration} && ${confirmedForIntent}
    && (!data.exists() || (${field('data', 'stage')} !== 'approved'
      && (${field('data', 'stage')} === 'cancelled' || now >= ${field('data', 'expiresAt')})))
    && ${field('newData', 'stage')} === 'allowed' && ${targetUid} === '' && ${resultId} === ''
    && newData.child('permitId').isString()
    && ${field('newData', 'permitId')}.matches(/^[0-9a-f-]{36}$/)
    && ${field('newData', 'permitId')} !== ${field('data', 'permitId')}
    && newData.child('expiresAt').isNumber() && now < ${field('newData', 'expiresAt')}
    && ${field('newData', 'expiresAt')} <= now + 900000)`;
  const claim = `(${oldOwner} && ${staff} && ${oldRegistration} && ${stable}
    && ${field('data', 'stage')} === 'allowed' && now < ${field('data', 'expiresAt')}
    && ${field('newData', 'stage')} === 'claimed' && ${targetUid} !== $oldUid && ${resultId} === ''
    && ${request}.exists() && ${field(request, 'humanUid')} === ${field('newData', 'humanUid')}
    && ${field(request, 'deviceUid')} === ${targetUid} && now < ${field(request, 'expiresAt')}
    && !${deviceAt(performanceRoot, targetUid)}.exists() && !${targetAt(performanceRoot, targetUid)}.exists()
    && ${linked}.exists() && ${field(linked, 'oldDeviceUid')} === $oldUid
    && ${same(linked, 'newData', ['permitId', 'humanUid'])})`;
  const cancel = `(${recentManager} && ${oldRegistration} && ${stable}
    && (${field('data', 'stage')} === 'allowed' || ${field('data', 'stage')} === 'claimed')
    && ${field('newData', 'stage')} === 'cancelled' && ${targetUid} === ${field('data', 'newDeviceUid')}
    && ${resultId} === '')`;
  const approve = `(${recentManager} && ${staff} && ${oldRegistration} && ${stable}
    && ${field('data', 'stage')} === 'claimed' && now < ${field('data', 'expiresAt')}
    && ${field('newData', 'stage')} === 'approved' && ${targetUid} === ${field('data', 'newDeviceUid')}
    && !${performanceRoot}.child('deviceAuthorizationOperations').child(${resultId}).exists()
    && ${field(receipt, 'kind')} === 'approve' && ${field(receipt, 'targetDeviceUid')} === ${targetUid}
    && ${field(newGrant, 'approved')} === true && ${field(newGrant, 'lastOperationId')} === ${resultId})`;

  performance[intentCollection] = {
    $oldUid: record(intentFields, manager, `${manager} && ${field(oldDevice, 'retired')} === true
      && ${field('newData', 'actorDeviceUid')} === auth.uid && ${field('newData', 'actorUid')} === ${actorUid}
      && ${field('newData', 'sessionRevision')} === ${field(session, 'revision')}
      && ${field('newData', 'previousAuthTime')} === ${field(session, 'humanAuthTime')}
      && ${field('newData', 'startedAt')} === now && newData.child('permitId').isString()
      && ${field('newData', 'permitId')}.matches(/^[0-9a-f-]{36}$/)`),
  };
  performance[permitCollection] = {
    '.read': manager,
    $oldUid: record(permitFields, `${oldOwner} || (auth != null && auth.uid === ${field('data', 'humanUid')})`,
      `${issue} || ${claim} || ${cancel} || ${approve}`),
  };

  const linkedOldUid = field('newData', 'oldDeviceUid');
  const priorPermit = permitAt(performanceRoot, linkedOldUid);
  const claimedPermit = permitAt(post, linkedOldUid);
  performance[targetCollection] = {
    $deviceUid: record(targetFields, 'false', `!data.exists() && auth != null
      && auth.token.firebase.sign_in_provider === 'anonymous' && auth.uid === ${linkedOldUid}
      && ${field(priorPermit, 'stage')} === 'allowed' && ${field(claimedPermit, 'stage')} === 'claimed'
      && ${field(claimedPermit, 'newDeviceUid')} === $deviceUid
      && ${same(claimedPermit, 'newData', ['permitId', 'humanUid'])}`),
  };

  const index = targetAt(performanceRoot, '$deviceUid');
  const current = permitAt(performanceRoot, field(index, 'oldDeviceUid'));
  const approved = permitAt(post, field(index, 'oldDeviceUid'));
  const validClaim = `${field(current, 'stage')} === 'claimed' && now < ${field(current, 'expiresAt')}
    && ${field(current, 'newDeviceUid')} === $deviceUid && ${same(index, current, ['permitId', 'humanUid'])}`;

  // 既存の仮登録・本人証明・端末運用の条件に追加し、許可のない通常の端末操作は同じ入口を通す。
  const proof = performance.deviceRegistrationProofs.$deviceUid;
  proof['.write'] = `(${proof['.write']}) && (!${index}.exists() || (${validClaim}))`;
  const device = performance.devices.$deviceUid;
  device['.write'] = `(${device['.write']}) && (!${index}.exists()
    || (!data.exists() && (${validClaim}))
    || (data.exists() && ${field('data', 'approved')} === true)
    || (data.exists() && ${field('newData', 'retired')} === true)
    || ((${validClaim}) && ${field(approved, 'stage')} === 'approved'
      && ${field(approved, 'resultId')} === ${field('newData', 'lastOperationId')}))`;

  return database;
}

/** 検証Rulesをエミュレーター専用の成果物へ書き出す。 */
async function main() {
  const directory = new URL('../../tests/emulator/artifacts/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const config = { database: { rules: 'device-reenrollment-trial.rules.json' },
    emulators: { auth: { host: '127.0.0.1', port: 9291 }, database: { host: '127.0.0.1', port: 9100 },
      ui: { enabled: false }, singleProjectMode: true } };
  await writeFile(new URL('device-reenrollment-trial.rules.json', directory), JSON.stringify(trialRules(), null, 2) + '\n');
  await writeFile(new URL('device-reenrollment-trial.firebase.json', directory), JSON.stringify(config, null, 2) + '\n');
}

// # 本文：ローカルの検証用Rulesを生成する。
await main();

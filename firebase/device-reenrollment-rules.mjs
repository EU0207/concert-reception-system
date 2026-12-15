// 廃止端末の再申請の許可、申請の関連付け、既存端末承認との一体確定を検査する。

import { RECENT_AUTH_WINDOW } from '../src/domain/authorization/reauthentication-window.ts';

const intentCollection = 'deviceReenrollmentIntents';
const permitCollection = 'permits';
const targetCollection = 'targets';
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

/** 既存の本人証明と端末承認に、再申請の許可・失効・一体確定の検査を加える。 */
export function addDeviceReenrollmentRules(performance, { root: performanceRoot, manager }) {

  /** 公演内の対象端末・許可・申請参照を取り出す式を作る。 */
  const deviceAt = (base, uid) => `${base}.child('devices').child(${uid})`;

  /** 廃止端末IDに対応する許可を取り出す式を作る。 */
  const permitAt = (base, uid) => `${base}.child('deviceReenrollment').child('${permitCollection}').child(${uid})`;

  /** 新しい端末IDから申請参照を取り出す式を作る。 */
  const targetAt = (base, uid) => `${base}.child('deviceReenrollment').child('${targetCollection}').child(${uid})`;

  const oldDevice = deviceAt(performanceRoot, '$oldUid');
  const actor = deviceAt(performanceRoot, 'auth.uid');
  const session = `${performanceRoot}.child('sessions').child(auth.uid)`;
  const recentManager = `${manager} && ${field(session, 'humanAuthTime')} <= now && now - ${field(session, 'humanAuthTime')} <= ${RECENT_AUTH_WINDOW}`;
  const oldOwner = `auth != null && auth.token.firebase.sign_in_provider === 'anonymous' && auth.uid === $oldUid`;
  const post = 'newData.parent().parent().parent()';
  const targetRole = `${performanceRoot}.child('roles').child(${field('newData', 'humanUid')})`;
  const oldRegistration = `${oldDevice}.exists() && ${field(oldDevice, 'retired')} === true
    && ${field(oldDevice, 'participationId')} === ${field(targetRole, 'participationId')}
    && ${field(oldDevice, 'active')} === false && ${field(oldDevice, 'humanUid')} === ${field('newData', 'humanUid')}`;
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
    && ${field('newData', 'permitId')}.matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    && ${field('newData', 'permitId')} !== ${field('data', 'permitId')}
    && newData.child('expiresAt').isNumber() && now < ${field('newData', 'expiresAt')}
    && ${field('newData', 'expiresAt')} <= now + 900000)`;
  const claim = `(${oldOwner} && ${staff} && ${oldRegistration} && ${stable}
    && ${field('data', 'stage')} === 'allowed' && now < ${field('data', 'expiresAt')}
    && ${field('newData', 'stage')} === 'claimed' && ${targetUid} !== $oldUid && ${resultId} === ''
    && ${request}.exists() && ${field(request, 'participationId')} === ${field(targetRole, 'participationId')}
    && ${field(request, 'humanUid')} === ${field('newData', 'humanUid')}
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

  const reenrollment = { '.read': manager };
  const retiredRole = `${performanceRoot}.child('roles').child(${field(oldDevice, 'humanUid')})`;
  performance[intentCollection] = {
    $oldUid: record(intentFields, 'false', `${manager} && ${field(oldDevice, 'retired')} === true
      && ${field(retiredRole, 'active')} === true
      && ${field(oldDevice, 'participationId')} === ${field(retiredRole, 'participationId')}
      && ${field('newData', 'actorDeviceUid')} === auth.uid && ${field('newData', 'actorUid')} === ${actorUid}
      && ${field('newData', 'sessionRevision')} === ${field(session, 'revision')}
      && ${field('newData', 'previousAuthTime')} === ${field(session, 'humanAuthTime')}
      && ${field('newData', 'startedAt')} === now && newData.child('permitId').isString()
      && ${field('newData', 'permitId')}.matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)`),
  };
  reenrollment[permitCollection] = {
    '.read': manager,
    $oldUid: record(permitFields, `${oldOwner} || (auth != null && auth.uid === ${field('data', 'humanUid')})`,
      `${issue} || ${claim} || ${cancel} || ${approve}`),
  };

  const linkedOldUid = field('newData', 'oldDeviceUid');
  const priorPermit = permitAt(performanceRoot, linkedOldUid);
  const claimedPermit = permitAt(post, linkedOldUid);
  reenrollment[targetCollection] = {
    $deviceUid: record(targetFields, 'false', `!data.exists() && auth != null
      && auth.token.firebase.sign_in_provider === 'anonymous' && auth.uid === ${linkedOldUid}
      && ${field(priorPermit, 'stage')} === 'allowed' && ${field(claimedPermit, 'stage')} === 'claimed'
      && ${field(claimedPermit, 'newDeviceUid')} === $deviceUid
      && ${same(claimedPermit, 'newData', ['permitId', 'humanUid'])}`),
  };

  const index = targetAt(performanceRoot, '$deviceUid');
  const current = permitAt(performanceRoot, field(index, 'oldDeviceUid'));
  const approved = permitAt('newData.parent().parent()', field(index, 'oldDeviceUid'));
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

  performance.deviceReenrollment = reenrollment;
}

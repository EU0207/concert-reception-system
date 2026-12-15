// 公演単位の参加状態と操作結果を、端末を書き換えず同じ更新で確定する。

/** 指定した子キーの値を参照するRules式を返す。 */
const field = (node, key) => `${node}.child('${key}').val()`;

/** 指定項目が変更前後で変わらないことを照合する。 */
const same = (keys, before, after) =>
  keys.map(key => `${field(before, key)} === ${field(after, key)}`).join(' && ');

const participationFields = ['participationId', 'participationState', 'participationRevision', 'participationOperationId'];
const roleFields = ['environmentId', 'performanceId', 'humanUid', 'role', 'startsAt', 'endsAt',
  'displayName', 'candidateInviteId', 'invitedDeputyInviteId', 'environmentRole', 'environmentRoleRevision', 'lastOperationId', 'participationId'];
const operations = 'staffParticipationOperations';
const intents = 'staffRemovalIntents';
const uuid = '/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/';

/** 操作者の範囲、対象版、本人確認および操作結果の一体保存を検査する。 */
export function staffParticipationRules({ root, manager, integer, strictRecord }) {
  const actor = field(`${root}.child('devices').child(auth.uid)`, 'humanUid');
  const actorRole = field(`${root}.child('roles').child(${actor})`, 'role');
  const session = `${root}.child('sessions').child(auth.uid)`;
  const post = 'newData.parent().parent()';

  /** 公演内の対象者と操作を管理できるか判定する。 */
  function eligible(uid, role) {
    const kind = field(role, 'role');
    const control = field(`${root}.child('control')`, 'state');

    return `(${manager} && ${uid} !== ${actor} && ${role}.exists()
      && ${field(role, 'humanUid')} === ${uid}
      && ${field(role, 'environmentId')} === $environmentId && ${field(role, 'performanceId')} === $performanceId
      && ${field(role, 'environmentRole')} === null
      && (${kind} === 'receptionist' || ${kind} === 'temporary' || (${kind} === 'deputy' && ${actorRole} === 'owner'))
      && (${control} === 'preparing' || ${control} === 'operating' || ${control} === 'stopped'))`;
  }

  /** 変更前の参加版を得る。未導入の参加は0として照合する。 */
  const revision = role => `(${field(role, 'participationRevision')} === null ? 0 : ${field(role, 'participationRevision')})`;

  /** 変更の開始後に同じ管理端末で行った本人確認を照合する。 */
  function reauthenticated(uid, id, before) {
    const intent = `${root}.child('${intents}').child(${uid})`;

    return `(${field(intent, 'operationId')} === ${id} && ${field(intent, 'actorUid')} === ${actor}
      && ${field(intent, 'actorDeviceUid')} === auth.uid && ${field(intent, 'expectedRevision')} === ${revision(before)}
      && ${field(intent, 'expectedRoleRevision')} === ${field(before, 'revision')}
      && ${field(session, 'revision')} > ${field(intent, 'sessionRevision')}
      && ${field(session, 'humanAuthTime')} > ${field(intent, 'previousAuthTime')}
      && ${field(session, 'humanAuthTime')} >= ${field(intent, 'startedAt')}
      && now - ${field(intent, 'startedAt')} <= 900000)`;
  }

  /** 役割台帳と監査結果の両方から同じ原子的な状態変更を検査する。 */
  function change(uid, id, result, after) {
    const before = `${root}.child('roles').child(${uid})`;
    const oldResult = `${root}.child('${operations}').child(${id})`;
    const next = field(after, 'participationState');
    const old = field(before, 'participationState');
    const action = field(result, 'action');
    const remove = `${action} === 'remove'`;
    const active = `${field(before, 'active')} === true && (${old} === null || ${old} === 'active')`;

    return `(${eligible(uid, before)} && ${after}.exists() && !${oldResult}.exists() && ${result}.exists()
      && ${id}.matches(${uuid}) && ${field(after, 'participationOperationId')} === ${id}
      && ${field(result, 'actorUid')} === ${actor} && ${field(result, 'actorDeviceUid')} === auth.uid
      && ${field(result, 'targetUid')} === ${uid} && ${field(result, 'committedAt')} === now
      && ${field(result, 'expectedRevision')} === ${revision(before)}
      && ${field(result, 'expectedRoleRevision')} === ${field(before, 'revision')}
      && ${field(after, 'participationRevision')} === ${revision(before)} + 1
      && ${integer(field(after, 'participationRevision'), 1)}
      && ${field(after, 'active')} === (${next} === 'active')
      && ${field(after, 'revision')} === ${field(before, 'revision')} + (${remove} ? 1 : 0)
      && ${integer(field(after, 'revision'), 1)} && ${same(roleFields, before, after)}
      && ((${action} === 'suspend' && ${active} && ${next} === 'suspended')
        || (${action} === 'resume' && ${old} === 'suspended' && ${next} === 'active'
          && now < ${field(before, 'endsAt')})
        || (${remove} && (${active} || ${old} === 'suspended') && ${next} === 'removed'
          && ${reauthenticated(uid, id, before)})))`;
  }

  const target = `${root}.child('roles').child($humanUid)`;
  const id = field('newData', 'participationOperationId');
  const receipt = `${post}.child('${operations}').child(${id})`;
  const recipient = field('newData', 'targetUid');

  return {
    unchanged: same(participationFields, 'data', 'newData'),
    roleWrite: change('$humanUid', id, receipt, 'newData'),
    [operations]: {
      $operationId: strictRecord(['action', 'actorUid', 'actorDeviceUid', 'targetUid', 'expectedRevision', 'expectedRoleRevision', 'committedAt'],
        manager, change(recipient, '$operationId', 'newData', `${post}.child('roles').child(${recipient})`)),
    },
    [intents]: {
      $humanUid: strictRecord(['operationId', 'actorUid', 'actorDeviceUid', 'expectedRevision', 'expectedRoleRevision',
        'sessionRevision', 'previousAuthTime', 'startedAt'], 'false',
      `${eligible('$humanUid', target)} && ${field(target, 'participationState')} !== 'removed'
        && ${field('newData', 'operationId')}.matches(${uuid})
        && ${field('newData', 'actorUid')} === ${actor} && ${field('newData', 'actorDeviceUid')} === auth.uid
        && ${field('newData', 'expectedRevision')} === ${revision(target)}
        && ${field('newData', 'expectedRoleRevision')} === ${field(target, 'revision')}
        && ${field('newData', 'sessionRevision')} === ${field(session, 'revision')}
        && ${field('newData', 'previousAuthTime')} === ${field(session, 'humanAuthTime')}
        && ${field('newData', 'startedAt')} === now`),
    },
  };
}

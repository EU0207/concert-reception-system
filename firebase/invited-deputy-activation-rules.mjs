// 未公開公演の代理管理者任命を、準備した端末と本人証跡の更新と一緒に確定する。

/** ノードの項目を参照するRules式を作る。 */
const value = (node, key) => `${node}.child('${key}').val()`;

/** 該当レコードに対する更新前後の不変項目を照合する。 */
function unchanged(before, after, fields) {
  return fields.map(key => `${value(before, key)} === ${value(after, key)}`).join(' && ');
}

/** 任命・権限・端末版・結果を、同じRTDB書込みでのみ更新できるようにする。 */
export function invitedDeputyActivationRules({ root, manager, integer, strictRecord, eligible, ownDevice, ownSession, ownRole }) {
  const humanUid = value(ownDevice, 'humanUid');
  const appointment = `${root}.child('invitedDeputyAppointments').child(${humanUid})`;
  const calendar = `${root}.child('control/calendar')`;

  /** 同じ準備IDで送った一体更新を、更新後の各レコードから照合する。 */
  function commit(post) {
    const role = `${post}.child('roles').child(${humanUid})`;
    const device = `${post}.child('devices').child(auth.uid)`;
    const session = `${post}.child('sessions').child(auth.uid)`;
    const operationId = value(role, 'lastOperationId');
    const result = `${post}.child('invitedDeputyActivationResults').child(${operationId})`;
    const nextRoleRevision = `(${value(ownRole, 'revision')} + 1)`;

    return `(${eligible} && ${value(appointment, 'startsAt')} <= now
      && ${operationId}.matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      && !${root}.child('invitedDeputyActivationResults').child(${operationId}).exists()
      && !${post}.child('invitedDeputyAppointments').child(${humanUid}).exists()
      && ${unchanged(ownRole, role, ['environmentId','performanceId','humanUid','active','displayName',
        'candidateInviteId','invitedDeputyInviteId','environmentRole','environmentRoleRevision',
        'participationId','participationState','participationRevision','participationOperationId'])}
      && ${value(role, 'role')} === 'deputy' && ${value(role, 'revision')} === ${nextRoleRevision}
      && ${value(role, 'startsAt')} === ${value(appointment, 'startsAt')} && ${value(role, 'endsAt')} === ${value(appointment, 'endsAt')}
      && ${unchanged(ownDevice, device, ['environmentId','performanceId','deviceUid','humanUid','schemaVersion',
        'storageEpoch','active','approved','retired','participationId'])}
      && ${value(device, 'revision')} === ${value(ownDevice, 'revision')} + 1
      && ${value(device, 'lastOperationId')} === ${operationId}
      && ${value(device, 'preparedRole')} === 'deputy' && ${value(device, 'preparedRoleRevision')} === ${nextRoleRevision}
      && ${unchanged(ownSession, session, ['environmentId','performanceId','deviceUid','humanUid','schemaVersion',
        'active','emailVerified','authProvider','issuedAt','humanAuthTime'])}
      && ${value(session, 'revision')} === ${value(ownSession, 'revision')} + 1
      && ${value(session, 'roleRevision')} === ${nextRoleRevision}
      && ${value(session, 'expiresAt')} === (${value(ownSession, 'expiresAt')} < ${value(role, 'endsAt')}
        ? ${value(ownSession, 'expiresAt')} : ${value(role, 'endsAt')})
      && ${value(result, 'preparationId')} === ${operationId}
      && ${value(result, 'appointmentId')} === ${value(appointment, 'invitationId')}
      && ${value(result, 'invitationRevision')} === ${value(appointment, 'invitationRevision')}
      && ${value(result, 'humanUid')} === ${humanUid} && ${value(result, 'deviceUid')} === auth.uid
      && ${value(result, 'storageEpoch')} === ${value(ownDevice, 'storageEpoch')}
      && ${value(result, 'environmentId')} === $environmentId && ${value(result, 'performanceId')} === $performanceId
      && ${value(result, 'roleRevision')} === ${nextRoleRevision}
      && ${value(result, 'calendarRevision')} === ${value(calendar, 'calendarRevision')}
      && ${integer(value(result, 'calendarRevision'), 1)} && ${value(result, 'committedAt')} === now)`;
  }

  const fields = ['preparationId','appointmentId','invitationRevision','environmentId','performanceId','humanUid','deviceUid',
    'storageEpoch','roleRevision','calendarRevision','committedAt'];
  const result = strictRecord(fields,
    `(${manager}) || (auth != null && auth.token.firebase.sign_in_provider === 'anonymous'
      && auth.uid === ${value('data', 'deviceUid')} && ${humanUid} === ${value('data', 'humanUid')}
      && ${value(ownDevice, 'active')} === true && ${value(ownDevice, 'approved')} === true
      && ${value(ownDevice, 'retired')} === false
      && ${value(ownDevice, 'storageEpoch')} === ${value('data', 'storageEpoch')})`,
    `!data.exists() && $preparationId === ${value('newData', 'preparationId')}
      && ${commit('newData.parent().parent()')}`);

  return { commit, results: { $preparationId: result } };
}

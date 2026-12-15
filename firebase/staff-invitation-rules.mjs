// 公演スタッフ招待の一覧、リンク照合と本人による一回限りの受諾を検査する。

import { RECENT_AUTH_WINDOW } from '../src/domain/authorization/reauthentication-window.ts';

/** 指定した子キーの値を取り出すRules式を作る。 */
const value = (node, key) => `${node}.child('${key}').val()`;

const environment = "root.child('environments').child($environmentId)";
const performanceRoot = `${environment}.child('performances').child($performanceId)`;
const links = 'staffInvitationLinks';
const rows = 'staffInvitations';
const keys = 'staffInvitationKeys';
const recipients = 'staffInvitationRecipients';
const head = 'staffInvitationHead';
const staffProfiles = 'staffProfiles';
const appointments = 'invitedDeputyAppointments';
const linkFields = ['performanceId', 'inviteId', 'revision', 'role', 'startsAt', 'endsAt', 'expiresAt'];
const appointmentPeriodFields = ['appointmentStartsAt', 'appointmentEndsAt'];
const appointmentLinkFields = [...appointmentPeriodFields, 'performanceName'];
const matchingLinkFields = [...linkFields, 'purpose', ...appointmentLinkFields];
const appointmentFields = ['invitationId', 'invitationRevision', 'roleRevision', 'startsAt', 'endsAt', 'acceptedAt'];
const rowFields = [...linkFields, 'email', 'status', 'issuedAt', 'issuedBy', 'changedAt', 'acceptedUid'];
const inviteIdPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const permissionKeys = [
  'exceptionManage', 'manualReception', 'arrivalCorrection', 'seatDisplayNameEdit',
  'receptionConflictResolve', 'rereadManagementMemo', 'dayManagementRead', 'staffNoticeManage', 'dayAuditRead',
];

/** 既存の厳密なレコードと同じように、必須項目・削除・追加項目を制限する。 */
function record(fields, read, write, remove = 'false', optional = []) {
  return {
    '.read': read,
    '.write': `(newData.exists() && newData.hasChildren(${JSON.stringify(fields)}) && (${write})) || (!newData.exists() && (${remove}))`,
    ...Object.fromEntries([...fields, ...optional].map((key) => [key, { '.validate': true }])),
    $other: { '.validate': false },
  };
}

/** 2つのレコードで、引き継ぐフィールドが同じかを検査する。 */
const equal = (a, b, fields) => fields.map((key) => `${value(a, key)} === ${value(b, key)}`).join(' && ');

/** 任命を含む場合だけ、照合リンクにサーバーの発行時刻も保持する。 */
function matchingInvitation(link, row) {
  return `(${equal(link, row, matchingLinkFields)} &&
    (${value(row, 'purpose')} === 'deputyAppointment' ? ${equal(link, row, ['issuedAt'])} : ${value(link, 'issuedAt')} === null))`;
}

/** 共通の公演ルートから、対象招待の一覧行を指す。 */
const rowAt = (performance, id) => `${performance}.child('${rows}').child(${id})`;

/** 管理操作時にだけ取得できる、現行リンクの照合キーを指す。 */
const keyAt = (performance, id) => `${performance}.child('${keys}').child(${id})`;

/** RTDBのキーに使えない文字を一意に符号化する。 */
function recipientKey(row) {
  const email = value(row, 'email');
  return `${email}.toLowerCase().replace('%', '%25').replace('.', '%2E').replace('#', '%23').replace('$', '%24').replace('[', '%5B').replace(']', '%5D').replace('/', '%2F')`;
}

/** 公演内の宛先索引から、招待行に対応する記録を指す。 */
function recipientAt(performance, row) {
  return `${performance}.child('${recipients}').child(${recipientKey(row)})`;
}

/** 招待先の本人を、Firebase Authenticationが発行した値で検査する。 */
const invitee = (row) => `auth != null && auth.token.firebase.sign_in_provider === 'password'
  && auth.token.email === ${value(row, 'email')}`;

/** 保存済みかつ現行の招待を、リンクと公演台帳の両方から確認する。 */
function open(link, performance, digest) {
  const id = value(link, 'inviteId');
  const row = rowAt(performance, id);

  return `${link}.exists() && ${row}.exists() && ${matchingInvitation(link, row)}
    && ${keyAt(performance, id)}.val() === ${digest} && ${value(row, 'status')} === 'pending'
    && ${value(row, 'issuedAt')} <= now && now < ${value(row, 'expiresAt')}
    && now < ${value(row, 'endsAt')} && now < ${value(`${performance}.child('control')`, 'staffDeadline')}
    && (${value(`${performance}.child('control')`, 'state')} === 'preparing'
      || ${value(`${performance}.child('control')`, 'state')} === 'operating'
      || ${value(`${performance}.child('control')`, 'state')} === 'stopped')`;
}

/** 招待の管理操作で、現在の権限と同じ端末の直近の本人認証を要求する。 */
function recentManager(performance, manager) {
  const authTime = value(`${performance}.child('sessions').child(auth.uid)`, 'humanAuthTime');

  return `(${manager} && ${authTime} <= now && now - ${authTime} <= ${RECENT_AUTH_WINDOW})`;
}

/** 管理者に限る操作では、現在の端末に対応する公演の役割を照合する。 */
function isOwnerRole(performance) {
  const actor = value(`${performance}.child('devices').child(auth.uid)`, 'humanUid');
  const actorRole = value(`${performance}.child('roles').child(${actor})`, 'role');
  return `${actorRole} === 'owner'`;
}

/** 代理管理者の招待を扱う操作では、この公演の代表者・管理者を要求する。 */
function canManagePurpose(performance, row) {
  const purpose = value(row, 'purpose');
  return `(${purpose} === null || ((${purpose} === 'deputyCandidate' || ${purpose} === 'deputyAppointment')
    && ${value(row, 'role')} === 'receptionist' && ${isOwnerRole(performance)}))`;
}

/** 一覧の更新版は1だけ進め、同時に保存する1行と紐付ける。 */
function nextHead(before, after, id, row) {
  const old = `${before}.child('${head}')`;
  const next = `${after}.child('${head}')`;
  const previous = rowAt(before, id);
  return `${value(next, 'inviteId')} === ${id} && ${value(next, 'revision')} === (${old}.exists() ? ${value(old, 'revision')} + 1 : 1)
    && ${value(next, 'count')} === ((${old}.exists() ? ${value(old, 'count')} : 0) + (${row}.exists() ? 1 : 0) - (${previous}.exists() ? 1 : 0))
    && ${value(next, 'changedAt')} === now && (!${row}.exists() || ${value(row, 'changedAt')} === now)`;
}

/** 取消しも受諾も、現行の一覧行・参照・照合先を同じ書込みで削除する。 */
function consume({ before, after, postEnvironment, id, digest }) {
  const row = rowAt(after, id);
  return `(${rowAt(before, id)}.exists() && ${keyAt(before, id)}.val() === ${digest}
    && !${row}.exists() && !${keyAt(after, id)}.exists()
    && !${postEnvironment}.child('${links}').child(${digest}).exists()
    && ${nextHead(before, after, id, row)})`;
}

/** 有効な管理端末が操作し、未使用の招待に対する削除をまとめて確定する。 */
function cancellation(change, manager) {
  const { before, after, id } = change;
  const row = rowAt(before, id);
  const prior = recipientAt(before, row);
  const next = recipientAt(after, row);
  return `(${recentManager(before, manager)} && ${value(row, 'status')} === 'pending'
    && ${canManagePurpose(before, row)}
    && (${value(prior, 'inviteId')} === ${id}
      ? (${value(prior, 'acceptedUid')} === '' ? !${next}.exists()
        : (${equal(prior, next, ['inviteId', 'acceptedUid'])} && ${value(next, 'expiresAt')} === 0))
      : (${equal(prior, next, ['inviteId', 'acceptedUid', 'expiresAt'])}))
    && ${consume(change)})`;
}

/** 同じ宛先への有効な別の招待と、参加済みの記録を上書きさせない。 */
function reserveRecipient(before, after, row, id) {
  const prior = recipientAt(before, row);
  const next = recipientAt(after, row);

  const uid = value(prior, 'acceptedUid');
  const previousRole = `${before}.child('roles').child(${uid})`;

  return `(!${prior}.exists() || ((${uid} === '' || ${value(previousRole, 'participationState')} === 'removed')
    && (${value(prior, 'inviteId')} === ${id} || ${value(prior, 'expiresAt')} <= now)))
    && ${value(next, 'inviteId')} === ${id} && ${value(next, 'acceptedUid')} === (${prior}.exists() ? ${uid} : '')
    && ${value(next, 'expiresAt')} === ${value(row, 'expiresAt')}`;
}

/** 承認済み管理端末の現在の操作者と招待の入力を照合する。 */
function issuance(performance, id, row, previous, manager, integer) {
  const control = `${performance}.child('control')`;
  const actorDevice = `${performance}.child('devices').child(auth.uid)`;
  const appointmentStart = value(row, 'appointmentStartsAt');
  const appointmentEnd = value(row, 'appointmentEndsAt');

  return `(${recentManager(performance, manager)} && ${value(row, 'inviteId')} === ${id}
    && ${id}.matches(/${inviteIdPattern}/) && ${value(row, 'status')} === 'pending' && ${value(row, 'acceptedUid')} === ''
    && (!${previous}.exists() || ${value(previous, 'status')} === 'pending' || ${value(previous, 'status')} === 'cancelled')
    && (!${previous}.exists() || (${equal(row, previous, ['email', 'purpose'])}))
    && ${canManagePurpose(performance, row)}
    && ${value(row, 'revision')} === (${previous}.exists() ? ${value(previous, 'revision')} + 1 : 1)
    && ${value(row, 'issuedAt')} === now && ${value(row, 'issuedBy')} === ${value(actorDevice, 'humanUid')}
    && ${row}.child('email').isString() && ${value(row, 'email')}.length <= 254
    && ${value(row, 'email')} === ${value(row, 'email')}.toLowerCase()
    && ${value(row, 'email')}.matches(/^[^@ ]+@[^@ ]+$/)
    && (${value(row, 'role')} === 'receptionist' || ${value(row, 'role')} === 'temporary')
    && ${integer(value(row, 'startsAt'))} && ${integer(value(row, 'endsAt'), 1)} && ${integer(value(row, 'expiresAt'), 1)}
    && ${value(row, 'startsAt')} < ${value(row, 'endsAt')} && now < ${value(row, 'expiresAt')}
    && ${value(row, 'expiresAt')} <= ${value(row, 'endsAt')} && ${value(row, 'endsAt')} <= ${value(control, 'staffDeadline')}
    && (${value(row, 'purpose')} === 'deputyAppointment'
      ? (${integer(appointmentStart)} && ${integer(appointmentEnd, 1)} && ${appointmentStart} < ${appointmentEnd}
        && ${value(row, 'expiresAt')} <= ${appointmentEnd} && ${appointmentEnd} <= ${value(control, 'staffDeadline')}
        && ${value(row, 'startsAt')} <= now
        && ${row}.child('performanceName').isString()
        && ${value(row, 'performanceName')} === ${value(`${performance}.child('summary')`, 'name')})
      : (${appointmentStart} === null && ${appointmentEnd} === null && ${value(row, 'performanceName')} === null))
    && (${value(control, 'state')} === 'preparing' || ${value(control, 'state')} === 'operating' || ${value(control, 'state')} === 'stopped'))`;
}

/** 同じ一括更新で、受諾・役割・現在版の参照すべてが成立することを検査する。 */
function acceptance({ before, after, postEnvironment, id, digest, uid, performanceId }) {
  const previous = rowAt(before, id);
  const role = `${after}.child('roles').child(${uid})`;
  const priorRole = `${before}.child('roles').child(${uid})`;
  const link = `${environment}.child('${links}').child(${digest})`;
  const revision = value(role, 'revision');
  const profile = `${after}.child('temporaryPermissionProfiles').child(${uid}).child(${revision} + '')`;
  const staff = `${postEnvironment}.child('${staffProfiles}').child(${uid})`;
  const priorStaff = `${environment}.child('${staffProfiles}').child(${uid})`;
  const priorRecipient = recipientAt(before, previous);
  const nextRecipient = recipientAt(after, previous);
  const appointment = `${after}.child('${appointments}').child(${uid})`;
  const priorAppointment = `${before}.child('${appointments}').child(${uid})`;
  const authTime = '(auth.token.auth_time * 1000)';

  return `(${invitee(previous)} && auth.uid === ${uid} && ${open(link, before, digest)}
    && ${value(link, 'inviteId')} === ${id} && ${value(link, 'performanceId')} === ${performanceId}
    && ${consume({ before, after, postEnvironment, id, digest })}
    && (!${priorRecipient}.exists() || (${value(priorRecipient, 'inviteId')} === ${id}
      && ${value(priorRecipient, 'acceptedUid')} === (${priorRole}.exists() ? ${uid} : '')))
    && ${value(nextRecipient, 'inviteId')} === ${id} && ${value(nextRecipient, 'acceptedUid')} === ${uid}
    && ${value(nextRecipient, 'expiresAt')} === 0
    && (!${priorRole}.exists() ? (${revision} === 1 && ${value(role, 'participationId')} === null
      && ${value(role, 'participationState')} === null && ${value(role, 'participationRevision')} === null)
      : (${value(priorRole, 'participationState')} === 'removed' && ${value(priorRecipient, 'acceptedUid')} === ${uid}
        && ${revision} === ${value(priorRole, 'revision')} + 1
        && ${value(role, 'participationId')} === ${id} && ${value(role, 'participationState')} === 'active'
        && ${value(role, 'participationRevision')} === ${value(priorRole, 'participationRevision')} + 1))
    && ${value(role, 'participationOperationId')} === null
    && ${value(role, 'environmentId')} === $environmentId && ${value(role, 'performanceId')} === ${performanceId}
    && ${value(role, 'humanUid')} === ${uid} && ${value(role, 'lastOperationId')} === ${id}
    && ${value(role, 'candidateInviteId')} === (${value(previous, 'purpose')} === 'deputyCandidate' ? ${id} : null)
    && ${value(role, 'invitedDeputyInviteId')} === (${value(previous, 'purpose')} === 'deputyAppointment' ? ${id} : null)
    && (${value(previous, 'purpose')} !== 'deputyAppointment' || (
      (!${priorAppointment}.exists() || ${value(priorRole, 'participationState')} === 'removed')
      && ${authTime} + 999 >= ${value(previous, 'issuedAt')}
      && ${authTime} <= now && now - ${authTime} <= 900000
      && ${value(appointment, 'invitationId')} === ${id}
      && ${value(appointment, 'invitationRevision')} === ${value(previous, 'revision')}
      && ${value(appointment, 'roleRevision')} === ${revision}
      && ${value(appointment, 'startsAt')} === ${value(previous, 'appointmentStartsAt')}
      && ${value(appointment, 'endsAt')} === ${value(previous, 'appointmentEndsAt')}
      && ${value(appointment, 'acceptedAt')} === now))
    && ${value(role, 'active')} === true && ${equal(role, previous, ['role', 'startsAt', 'endsAt'])}
    && ${role}.child('displayName').isString() && ${value(role, 'displayName')} === ${value(staff, 'displayName')}
    && (${priorStaff}.exists() || (${staff}.exists() && ${value(staff, 'firstInvitationId')} === ${id}
      && ${value(staff, 'firstPerformanceId')} === ${performanceId}))
    && (${value(role, 'role')} !== 'temporary' || (${profile}.exists()
      && ${value(profile, 'schemaVersion')} === 1 && ${value(profile, 'humanUid')} === ${uid}
      && ${value(profile, 'roleVersion')} === ${revision} && ${value(profile, 'status')} === 'active'
      && ${value(profile, 'validFrom')} === ${value(role, 'startsAt')} && ${value(profile, 'validUntil')} === ${value(role, 'endsAt')}
      && ${permissionKeys.map((k) => `${value(`${profile}.child('permissions')`, k)} === true`).join(' && ')})))`;
}

/** 公演内の一覧・照合先と、既存役割への受諾書込みを組み立てる。 */
export function invitationPerformanceRules({ manager, integer }) {
  const post = 'newData.parent().parent()';
  const postEnvironment = `${post}.parent().parent()`;
  const digest = `${keyAt(post, '$inviteId')}.val()`;
  const newLink = `${postEnvironment}.child('${links}').child(${digest})`;
  const oldLink = `${environment}.child('${links}').child(${digest})`;
  const priorDigest = `${keyAt(performanceRoot, '$inviteId')}.val()`;
  const issued = `${issuance(performanceRoot, '$inviteId', 'newData', 'data', manager, integer)}
    && ${reserveRecipient(performanceRoot, post, 'newData', '$inviteId')}
    && !${oldLink}.exists() && ${newLink}.exists() && ${matchingInvitation(newLink, 'newData')}
    && (!data.exists() || !${postEnvironment}.child('${links}').child(${priorDigest}).exists())
    && ${value('newData', 'performanceId')} === $performanceId`;
  const change = { before: performanceRoot, after: post, postEnvironment, id: '$inviteId', digest: priorDigest,
    uid: 'auth.uid', performanceId: '$performanceId' };
  const remove = `(${cancellation(change, manager)}) || (${acceptance(change)})`;
  const recipientId = value('newData', 'inviteId');
  const recipientUid = value('newData', 'acceptedUid');
  const recipientRow = rowAt(post, recipientId);
  const oldRecipientRow = rowAt(performanceRoot, recipientId);
  const appointmentId = value('newData', 'invitationId');
  const appointmentRow = rowAt(performanceRoot, appointmentId);
  /** 宛先索引と行の更新を、同じ操作の前後で照合する。 */
  const recipientChange = (id, uid) => ({ before: performanceRoot, after: post, postEnvironment, id, uid,
    digest: `${keyAt(performanceRoot, id)}.val()`, performanceId: '$performanceId' });

  /** 役割またはプロファイルの書込み後ルートから、同じ受諾の成立を判定する。 */
  function roleAdmission(after) {
    const id = value(`${after}.child('roles').child($humanUid)`, 'lastOperationId');

    return acceptance({ before: performanceRoot, after, postEnvironment: `${after}.parent().parent()`,
      id, digest: `${keyAt(performanceRoot, id)}.val()`, uid: '$humanUid', performanceId: '$performanceId' });
  }

  return {
    rows: {
      '.read': `${manager} && (query.orderByKey || query.orderByChild === 'changedAt') && query.limitToFirst > 0 && query.limitToFirst <= 30`,
      '.indexOn': ['changedAt'],
      $inviteId: record(rowFields, manager, `(${nextHead(performanceRoot, post, '$inviteId', 'newData')}) && (${issued})`, remove, ['purpose', ...appointmentLinkFields]),
    },
    appointments: {
      $humanUid: record(appointmentFields,
        `auth != null && ((auth.uid === $humanUid && auth.token.firebase.sign_in_provider === 'password')
          || (${manager} && ${isOwnerRole(performanceRoot)}))`,
        `(!data.exists() || ${value(`${performanceRoot}.child('roles').child($humanUid)`, 'participationState')} === 'removed')
          && ${value(appointmentRow, 'purpose')} === 'deputyAppointment'
          && ${acceptance(recipientChange(appointmentId, '$humanUid'))}`,
        `data.exists() && ${recentManager(performanceRoot, manager)} && ${isOwnerRole(performanceRoot)}`),
    },
    head: record(['inviteId', 'revision', 'changedAt', 'count'], manager, `(${nextHead(performanceRoot, 'newData.parent()', value('newData', 'inviteId'), rowAt('newData.parent()', value('newData', 'inviteId')))})
      && (${value(rowAt(performanceRoot, value('newData', 'inviteId')), 'status')} !== ${value(rowAt('newData.parent()', value('newData', 'inviteId')), 'status')}
        || ${value(rowAt(performanceRoot, value('newData', 'inviteId')), 'revision')} !== ${value(rowAt('newData.parent()', value('newData', 'inviteId')), 'revision')})`),
    keys: {
      $inviteId: {
        '.read': manager,
        '.write': `(!newData.exists() && (${remove})) || (${manager} && newData.isString() && newData.val().matches(/^[0-9a-f]{64}$/)
          && (!data.exists() || newData.val() !== data.val())
          && !${environment}.child('${links}').child(newData.val()).exists()
          && ${postEnvironment}.child('${links}').child(newData.val()).exists()
          && ${value(`${postEnvironment}.child('${links}').child(newData.val())`, 'performanceId')} === $performanceId
          && ${value(`${postEnvironment}.child('${links}').child(newData.val())`, 'inviteId')} === $inviteId
          && ${value(rowAt(post, '$inviteId'), 'revision')} === (data.exists() ? ${value(rowAt(performanceRoot, '$inviteId'), 'revision')} + 1 : 1))`,
      },
    },
    recipients: {
      $emailKey: record(['inviteId', 'expiresAt', 'acceptedUid'], manager,
        `(${recipientRow}.exists() && $emailKey === ${recipientKey(recipientRow)}
          && ${issuance(performanceRoot, recipientId, recipientRow, oldRecipientRow, manager, integer)}
          && ${reserveRecipient(performanceRoot, post, recipientRow, recipientId)})
        || (${recipientUid} !== '' && ${oldRecipientRow}.exists() && $emailKey === ${recipientKey(oldRecipientRow)}
          && ${acceptance(recipientChange(recipientId, recipientUid))})
        || (${recipientUid} !== '' && ${oldRecipientRow}.exists() && $emailKey === ${recipientKey(oldRecipientRow)}
          && ${cancellation(recipientChange(recipientId, recipientUid), manager)})`,
        `${value('data', 'acceptedUid')} === ''
          && $emailKey === ${recipientKey(rowAt(performanceRoot, value('data', 'inviteId')))}
          && ${cancellation(recipientChange(value('data', 'inviteId'), 'auth.uid'), manager)}`),
    },
    roleWrite: roleAdmission(post),
    profileWrite: `!data.exists() && ${value('newData', 'roleVersion')} + '' === $roleVersion
      && ${value('newData', 'roleVersion')} === ${value("newData.parent().parent().parent().child('roles').child($humanUid)", 'revision')}
      && ${value("newData.parent().parent().parent().child('roles').child($humanUid)", 'role')} === 'temporary'
      && (${roleAdmission('newData.parent().parent().parent()')})`,
  };
}

/** 招待URLからの単件照合と、発行・再発行・消費時の照合先更新を許可する。 */
export function invitationEnvironmentRules({ managerFor, integer }) {
  const performanceId = value('newData', 'performanceId');
  const lookupPerformance = `${environment}.child('performances').child(${value('data', 'performanceId')})`;
  const registrationLink = 'data.parent()';
  const registrationPerformance = `${environment}.child('performances').child(${value(registrationLink, 'performanceId')})`;
  const before = `${environment}.child('performances').child(${performanceId})`;
  const post = 'newData.parent().parent()';
  const after = `${post}.child('performances').child(${performanceId})`;
  const id = value('newData', 'inviteId');
  const row = rowAt(after, id);
  const oldPerformanceId = value('data', 'performanceId');
  const oldId = value('data', 'inviteId');
  const oldAfter = `${post}.child('performances').child(${oldPerformanceId})`;
  const oldManager = managerFor(oldPerformanceId);
  const replacementRow = rowAt(oldAfter, oldId);
  const deletion = { before: lookupPerformance, after: oldAfter, postEnvironment: post,
    id: oldId, digest: '$digest', uid: 'auth.uid', performanceId: oldPerformanceId };
  const replace = `${keyAt(lookupPerformance, oldId)}.val() === $digest
    && ${keyAt(oldAfter, oldId)}.val() !== $digest
    && ${issuance(lookupPerformance, oldId, replacementRow, rowAt(lookupPerformance, oldId), oldManager, integer)}
    && ${nextHead(lookupPerformance, oldAfter, oldId, replacementRow)}`;
  const firstPerformance = value('newData', 'firstPerformanceId');
  const firstInvitation = value('newData', 'firstInvitationId');
  const staffBefore = `${environment}.child('performances').child(${firstPerformance})`;
  const staffAfter = `${post}.child('performances').child(${firstPerformance})`;
  const staffAdmission = acceptance({ before: staffBefore, after: staffAfter, postEnvironment: post,
    id: firstInvitation, digest: `${keyAt(staffBefore, firstInvitation)}.val()`, uid: '$humanUid', performanceId: firstPerformance });

  return {
    [staffProfiles]: {
      $humanUid: record(['displayName', 'firstPerformanceId', 'firstInvitationId'],
        `auth != null && auth.uid === $humanUid && auth.token.firebase.sign_in_provider === 'password'`,
        `!data.exists() && newData.child('displayName').isString()
          && ${value('newData', 'displayName')}.length <= 80
          && ${value('newData', 'displayName')}.matches(/.*[^ ].*/)
          && ${staffAdmission}`),
    },
    [links]: {
      $digest: {
        ...record(linkFields,
        `data.exists() && ${open('data', lookupPerformance, '$digest')}
          && ${invitee(rowAt(lookupPerformance, value('data', 'inviteId')))}`,
        `!data.exists() && $digest.matches(/^[0-9a-f]{64}$/)
          && ${issuance(before, id, row, rowAt(before, id), managerFor(performanceId), integer)}
          && ${matchingInvitation('newData', row)} && ${keyAt(after, id)}.val() === $digest`,
        `data.exists() && ((${replace}) || (${cancellation(deletion, oldManager)}) || (${acceptance(deletion)}))`, ['purpose', 'issuedAt', ...appointmentLinkFields]),
        expiresAt: {
          '.validate': true,
          // 初回登録前は有効なリンクの期限だけを返し、公演や招待先は開示しない。
          '.read': open(registrationLink, registrationPerformance, '$digest'),
        },
      },
    },
  };
}

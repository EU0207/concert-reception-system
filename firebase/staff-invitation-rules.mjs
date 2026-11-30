// 公演スタッフ招待の一覧、リンク照合と本人による一回限りの受諾を検査する。

/** 指定した子キーの値を取り出すRules式を作る。 */
const value = (node, key) => `${node}.child('${key}').val()`;

const environment = "root.child('environments').child($environmentId)";
const performanceRoot = `${environment}.child('performances').child($performanceId)`;
const links = 'staffInvitationLinks';
const receipts = 'staffInvitationReceipts';
const rows = 'staffInvitations';
const keys = 'staffInvitationKeys';
const head = 'staffInvitationHead';
const linkFields = ['performanceId', 'inviteId', 'revision', 'role', 'startsAt', 'endsAt', 'expiresAt'];
const rowFields = [...linkFields, 'email', 'status', 'issuedAt', 'issuedBy', 'changedAt', 'acceptedUid'];
const stableRowFields = rowFields.filter((key) => key !== 'status' && key !== 'changedAt');
const acceptanceRowFields = stableRowFields.filter((key) => key !== 'acceptedUid');
const receiptFields = ['performanceId', 'inviteId', 'revision', 'humanUid', 'roleRevision', 'acceptedAt'];
const inviteIdPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const permissionKeys = [
  'exceptionManage', 'manualReception', 'arrivalCorrection', 'seatDisplayNameEdit',
  'receptionConflictResolve', 'rereadManagementMemo', 'dayManagementRead', 'staffNoticeManage', 'dayAuditRead',
];

/** 既存の厳密なレコードと同じように、必須項目・削除・追加項目を制限する。 */
function record(fields, read, write) {
  return {
    '.read': read,
    '.write': `newData.exists() && newData.hasChildren(${JSON.stringify(fields)}) && (${write})`,
    ...Object.fromEntries(fields.map((key) => [key, { '.validate': true }])),
    $other: { '.validate': false },
  };
}

/** 2つのレコードで、引き継ぐフィールドが同じかを検査する。 */
const equal = (a, b, fields) => fields.map((key) => `${value(a, key)} === ${value(b, key)}`).join(' && ');

/** 共通の公演ルートから、対象招待の一覧行を指す。 */
const rowAt = (performance, id) => `${performance}.child('${rows}').child(${id})`;

/** 管理操作時にだけ取得できる、現行リンクの照合キーを指す。 */
const keyAt = (performance, id) => `${performance}.child('${keys}').child(${id})`;

/** 招待先の本人を、Firebase Authenticationが発行した値で検査する。 */
const invitee = (row) => `auth != null && auth.token.firebase.sign_in_provider === 'password'
  && auth.token.email_verified === true && auth.token.email === ${value(row, 'email')}`;

/** 保存済みかつ現行の招待を、リンクと公演台帳の両方から確認する。 */
function open(link, performance, digest) {
  const id = value(link, 'inviteId');
  const row = rowAt(performance, id);

  return `${link}.exists() && ${row}.exists() && ${equal(link, row, linkFields)}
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

  return `(${manager} && ${authTime} <= now && now - ${authTime} <= 900000)`;
}

/** 一覧の更新版は1だけ進め、同時に保存する1行と紐付ける。 */
function nextHead(before, after, id, row) {
  const old = `${before}.child('${head}')`;
  const next = `${after}.child('${head}')`;
  const previous = rowAt(before, id);
  return `${value(next, 'inviteId')} === ${id} && ${value(next, 'revision')} === (${old}.exists() ? ${value(old, 'revision')} + 1 : 1)
    && ${value(next, 'count')} === ((${old}.exists() ? ${value(old, 'count')} : 0) + (${previous}.exists() ? 0 : 1))
    && ${value(next, 'changedAt')} === now && ${value(row, 'changedAt')} === now`;
}

/** 承認済み管理端末の現在の操作者と招待の入力を照合する。 */
function issuance(performance, id, row, previous, manager, integer) {
  const control = `${performance}.child('control')`;
  const actorDevice = `${performance}.child('devices').child(auth.uid)`;

  return `(${recentManager(performance, manager)} && ${value(row, 'inviteId')} === ${id}
    && ${id}.matches(/${inviteIdPattern}/) && ${value(row, 'status')} === 'pending' && ${value(row, 'acceptedUid')} === ''
    && (!${previous}.exists() || ${value(previous, 'status')} === 'pending' || ${value(previous, 'status')} === 'cancelled')
    && ${value(row, 'revision')} === (${previous}.exists() ? ${value(previous, 'revision')} + 1 : 1)
    && ${value(row, 'issuedAt')} === now && ${value(row, 'issuedBy')} === ${value(actorDevice, 'humanUid')}
    && ${row}.child('email').isString() && ${value(row, 'email')}.length <= 254
    && ${value(row, 'email')}.matches(/^[^@ ]+@[^@ ]+$/)
    && (${value(row, 'role')} === 'receptionist' || ${value(row, 'role')} === 'temporary')
    && ${integer(value(row, 'startsAt'))} && ${integer(value(row, 'endsAt'), 1)} && ${integer(value(row, 'expiresAt'), 1)}
    && ${value(row, 'startsAt')} < ${value(row, 'endsAt')} && now < ${value(row, 'expiresAt')}
    && ${value(row, 'expiresAt')} <= ${value(row, 'endsAt')} && ${value(row, 'endsAt')} <= ${value(control, 'staffDeadline')}
    && (${value(control, 'state')} === 'preparing' || ${value(control, 'state')} === 'operating' || ${value(control, 'state')} === 'stopped'))`;
}

/** 同じ一括更新で、受諾・役割・現在版の参照すべてが成立することを検査する。 */
function acceptance({ before, after, postEnvironment, id, digest, uid, performanceId }) {
  const previous = rowAt(before, id);
  const row = rowAt(after, id);
  const role = `${after}.child('roles').child(${uid})`;
  const priorRole = `${before}.child('roles').child(${uid})`;
  const link = `${environment}.child('${links}').child(${digest})`;
  const receipt = `${postEnvironment}.child('${receipts}').child(${digest})`;
  const priorReceipt = `${environment}.child('${receipts}').child(${digest})`;
  const revision = value(role, 'revision');
  const profile = `${after}.child('temporaryPermissionProfiles').child(${uid}).child(${revision} + '')`;

  return `(${invitee(previous)} && auth.uid === ${uid} && ${open(link, before, digest)}
    && ${value(link, 'inviteId')} === ${id} && ${value(link, 'performanceId')} === ${performanceId}
    && ${value(row, 'status')} === 'accepted' && ${value(row, 'acceptedUid')} === ${uid}
    && ${equal(row, previous, acceptanceRowFields)}
    && !${priorRole}.exists() && ${revision} === 1
    && ${value(role, 'environmentId')} === $environmentId && ${value(role, 'performanceId')} === ${performanceId}
    && ${value(role, 'humanUid')} === ${uid} && ${value(role, 'lastOperationId')} === ${id}
    && ${value(role, 'active')} === true && ${equal(role, previous, ['role', 'startsAt', 'endsAt'])}
    && !${priorReceipt}.exists() && ${receipt}.exists() && ${value(receipt, 'acceptedAt')} === now
    && ${value(receipt, 'humanUid')} === ${uid} && ${value(receipt, 'roleRevision')} === ${revision}
    && ${equal(receipt, link, ['performanceId', 'inviteId', 'revision'])}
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
  const issued = `${issuance(performanceRoot, '$inviteId', 'newData', 'data', manager, integer)}
    && !${oldLink}.exists() && ${newLink}.exists() && ${equal('newData', newLink, linkFields)}
    && ${value('newData', 'performanceId')} === $performanceId`;
  const cancelled = `${recentManager(performanceRoot, manager)} && ${value('data', 'status')} === 'pending'
    && ${value('newData', 'status')} === 'cancelled' && ${equal('newData', 'data', stableRowFields)}`;
  const accepted = acceptance({ before: performanceRoot, after: post, postEnvironment, id: '$inviteId',
    digest: `${keyAt(performanceRoot, '$inviteId')}.val()`, uid: 'auth.uid', performanceId: '$performanceId' });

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
      $inviteId: record(rowFields, manager, `(${nextHead(performanceRoot, post, '$inviteId', 'newData')})
        && ((${issued}) || (${cancelled}) || (${accepted}))`),
    },
    head: record(['inviteId', 'revision', 'changedAt', 'count'], manager, `(${nextHead(performanceRoot, 'newData.parent()', value('newData', 'inviteId'), rowAt('newData.parent()', value('newData', 'inviteId')))})
      && (${value(rowAt(performanceRoot, value('newData', 'inviteId')), 'status')} !== ${value(rowAt('newData.parent()', value('newData', 'inviteId')), 'status')}
        || ${value(rowAt(performanceRoot, value('newData', 'inviteId')), 'revision')} !== ${value(rowAt('newData.parent()', value('newData', 'inviteId')), 'revision')})`),
    keys: {
      $inviteId: {
        '.read': manager,
        '.write': `${manager} && newData.isString() && newData.val().matches(/^[0-9a-f]{64}$/)
          && (!data.exists() || newData.val() !== data.val())
          && !${environment}.child('${links}').child(newData.val()).exists()
          && ${postEnvironment}.child('${links}').child(newData.val()).exists()
          && ${value(`${postEnvironment}.child('${links}').child(newData.val())`, 'performanceId')} === $performanceId
          && ${value(`${postEnvironment}.child('${links}').child(newData.val())`, 'inviteId')} === $inviteId
          && ${value(rowAt(post, '$inviteId'), 'revision')} === (data.exists() ? ${value(rowAt(performanceRoot, '$inviteId'), 'revision')} + 1 : 1)`,
      },
    },
    roleWrite: roleAdmission(post),
    profileWrite: `!data.exists() && ${value('newData', 'roleVersion')} + '' === $roleVersion
      && ${value('newData', 'roleVersion')} === ${value("newData.parent().parent().parent().child('roles').child($humanUid)", 'revision')}
      && ${value("newData.parent().parent().parent().child('roles').child($humanUid)", 'role')} === 'temporary'
      && (${roleAdmission('newData.parent().parent().parent()')})`,
  };
}

/** 招待URLに公演情報を載せずに、環境内の単件照合と本人専用の結果照会を許可する。 */
export function invitationEnvironmentRules({ managerFor, integer }) {
  const performanceId = value('newData', 'performanceId');
  const lookupPerformance = `${environment}.child('performances').child(${value('data', 'performanceId')})`;
  const before = `${environment}.child('performances').child(${performanceId})`;
  const post = 'newData.parent().parent()';
  const after = `${post}.child('performances').child(${performanceId})`;
  const id = value('newData', 'inviteId');
  const row = rowAt(after, id);

  return {
    [links]: {
      $digest: record(linkFields,
        `data.exists() && ${open('data', lookupPerformance, '$digest')}
          && ${invitee(rowAt(lookupPerformance, value('data', 'inviteId')))}`,
        `!data.exists() && $digest.matches(/^[0-9a-f]{64}$/)
          && ${issuance(before, id, row, rowAt(before, id), managerFor(performanceId), integer)}
          && ${equal('newData', row, linkFields)} && ${keyAt(after, id)}.val() === $digest`),
    },
    [receipts]: {
      $digest: record(receiptFields,
        `auth != null && auth.token.firebase.sign_in_provider === 'password'
          && auth.token.email_verified === true && auth.uid === ${value('data', 'humanUid')}`,
        acceptance({ before, after, postEnvironment: post, id, digest: '$digest', uid: 'auth.uid', performanceId })),
    },
  };
}

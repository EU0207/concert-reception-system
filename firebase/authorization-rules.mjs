// 製品の認可境界を生成し、本人証跡と実装済みの保存だけを許可して未接続の業務は拒否する。

import { staffParticipationRules } from './staff-participation-rules.mjs';
import { roleManagementRules } from './role-management-rules.mjs';
import { deviceManagementRules } from './device-management-rules.mjs';
import { addDeviceReenrollmentRules } from './device-reenrollment-rules.mjs';
import { ownerHandoverRules } from './owner-handover-rules.mjs';
import { deviceRegistrationRules, registrationProofValid } from './device-registration-rules.mjs';
import { ownerDeviceLinkRules } from './owner-device-link-rules.mjs';
import { performanceInitializationRules } from './performance-initialization-rules.mjs';
import { receptionPreparationRules } from './reception-preparation-rules.mjs';
import { receptionStopRules } from './reception-stop-rules.mjs';
import { performanceBusinessInitializationRules } from './performance-business-initialization-rules.mjs';
import { performanceVenueRules } from './performance-venue-rules.mjs';
import { venueImageRules } from './venue-image-rules.mjs';
import { sharedSeatRules } from './shared-seat-rules.mjs';
import { initialSeatPublicationRules } from './initial-seat-publication-rules.mjs';
import { invitationEnvironmentRules, invitationPerformanceRules } from './staff-invitation-rules.mjs';
import { environmentManagementBound, environmentManagementRules, environmentPerformanceCreationRules, initialManagementDeviceRules } from './environment-management-rules.mjs';
import { invitedDeputyActivationRules } from './invited-deputy-activation-rules.mjs';

/** 指定した子キーの値を参照するRules式を作る。 */
const field = (node, key) => `${node}.child('${key}').val()`;

/** 指定した子キーを参照するRules式を作る。 */
const child = (node, key) => `${node}.child('${key}')`;

const root = "root.child('environments/'+$environmentId+'/performances/'+$performanceId)";
const ownDevice = `${root}.child('devices').child(auth.uid)`;
const ownSession = `${root}.child('sessions').child(auth.uid)`;
const ownRole = `${root}.child('roles').child(${field(ownDevice, 'humanUid')})`;

/** 環境IDと公演IDの一致を検査するRules式を作る。 */
function scope(node, performance = '$performanceId') {
  return `${field(node, 'environmentId')} === $environmentId && ${field(node, 'performanceId')} === ${performance}`;
}

/** 指定した下限以上の安全な整数か検査するRules式を作る。 */
function integer(expression, minimum = 0) {
  return `(${expression} >= ${minimum} && ${expression} % 1 === 0 && ${expression} <= 9007199254740991)`;
}

/** 役割の所属・形式と有効期間を検査するRules式を作る。 */
function roleValid(node, performance = '$performanceId') {
  return `(${scope(node, performance)} && ${field(node, 'active')} === true
    && (${['owner', 'deputy', 'temporary', 'receptionist'].map((role) => `${field(node, 'role')} === '${role}'`).join(' || ')})
    && ${child(node, 'revision')}.isNumber() && ${integer(field(node, 'revision'), 1)}
    && ${child(node, 'startsAt')}.isNumber() && ${child(node, 'endsAt')}.isNumber()
    && ${field(node, 'startsAt')} <= now && now < ${field(node, 'endsAt')}
    && ${environmentManagementBound(node)})`;
}

/** 役割に対応する本人の認証方式を検査するRules式を作る。 */
function provider(role, providerExpression) {
  return `((${providerExpression} === 'google.com' && (${field(role, 'role')} === 'owner' || ${field(role, 'role')} === 'deputy'))
    || (${providerExpression} === 'password' && ${field(role, 'role')} !== 'owner'))`;
}

/** 本人と端末の結合・現在役割と期限を検査する共通Rules式を作る。 */
export function currentAuthorization(performance = '$performanceId') {
  const performanceRoot = `root.child('environments/'+$environmentId+'/performances/'+${performance})`;
  const ownDevice = `${performanceRoot}.child('devices').child(auth.uid)`;
  const ownSession = `${performanceRoot}.child('sessions').child(auth.uid)`;
  const ownRole = `${performanceRoot}.child('roles').child(${field(ownDevice, 'humanUid')})`;

  return `(auth != null && auth.token.firebase.sign_in_provider === 'anonymous'
    && ${scope(ownDevice, performance)} && ${scope(ownSession, performance)}
    && ${field(ownDevice, 'schemaVersion')} === 2 && ${field(ownSession, 'schemaVersion')} === 2
    && ${field(ownDevice, 'deviceUid')} === auth.uid && ${field(ownSession, 'deviceUid')} === auth.uid
    && ${field(ownDevice, 'humanUid')} !== auth.uid
    && ${field(ownDevice, 'humanUid')} === ${field(ownSession, 'humanUid')}
    && ${field(ownDevice, 'active')} === true && ${field(ownDevice, 'approved')} === true
    && ${field(ownDevice, 'retired')} === false
    && ${field(ownSession, 'active')} === true
    && (${field(ownSession, 'authProvider')} === 'password' || ${field(ownSession, 'emailVerified')} === true)
    && ${child(ownSession, 'issuedAt')}.isNumber() && ${child(ownSession, 'expiresAt')}.isNumber()
    && ${field(ownSession, 'issuedAt')} <= now && now < ${field(ownSession, 'expiresAt')}
    && ${field(ownSession, 'humanAuthTime')} <= ${field(ownSession, 'issuedAt')}
    && ${field(ownSession, 'expiresAt')} <= ${field(ownSession, 'issuedAt')} + 43200000
    && ${field(ownDevice, 'participationId')} === ${field(ownRole, 'participationId')}
    && ${roleValid(ownRole, performance)} && ${provider(ownRole, field(ownSession, 'authProvider'))}
    && ((${field(ownRole, 'role')} === 'owner' || ${field(ownRole, 'role')} === 'deputy')
      || now < ${field(`${performanceRoot}.child('control')`, 'staffDeadline')}))`;
}

/** 現在認可に加えて、端末と本人証跡の準備版を検査する式を作る。 */
export function preparedAuthorization(performance = '$performanceId') {
  const performanceRoot = `root.child('environments/'+$environmentId+'/performances/'+${performance})`;
  const ownDevice = `${performanceRoot}.child('devices').child(auth.uid)`;
  const ownSession = `${performanceRoot}.child('sessions').child(auth.uid)`;
  const ownRole = `${performanceRoot}.child('roles').child(${field(ownDevice, 'humanUid')})`;

  return `(${currentAuthorization(performance)} && ${field(ownDevice, 'preparedRoleRevision')} === ${field(ownRole, 'revision')}
    && ${field(ownSession, 'roleRevision')} === ${field(ownRole, 'revision')}
    && ${field(ownDevice, 'preparedRole')} === ${field(ownRole, 'role')})`;
}

/** 対象公演の現在の管理権限を、環境直下の招待リンクから照合する。 */
function invitationManager(performance) {
  const performanceRoot = `root.child('environments').child($environmentId).child('performances').child(${performance})`;
  const device = `${performanceRoot}.child('devices').child(auth.uid)`;
  const role = field(`${performanceRoot}.child('roles').child(${field(device, 'humanUid')})`, 'role');

  return `(${preparedAuthorization(performance)} && (${role} === 'owner' || ${role} === 'deputy'))`;
}

/** 未公開の公演で、任命を受けた本人の承認済み端末から準備の照会を許可する。 */
function unpublishedDeputyPreparation() {
  const appointment = `${root}.child('invitedDeputyAppointments').child(${field(ownDevice, 'humanUid')})`;
  const control = `${root}.child('control')`;
  const event = `${root}.child('event')`;

  // 初期化で作る空名簿は公開済みデータとは区別する。未知の業務状態に取得許可を広げない。
  return `(${currentAuthorization()} && ${field(ownRole, 'role')} === 'receptionist'
    && ${field(ownSession, 'roleRevision')} === ${field(ownRole, 'revision')}
    && ${field(ownSession, 'authProvider')} === 'password'
    && ${field(ownSession, 'humanAuthTime')} >= now - 900000
    && ${appointment}.exists() && now < ${field(appointment, 'endsAt')}
    && ${field(appointment, 'invitationId')} === ${field(ownRole, 'lastOperationId')}
    && ${field(appointment, 'roleRevision')} === ${field(ownRole, 'revision')}
    && ${field(control, 'state')} === 'preparing' && !${root}.child('head').exists()
    && (!${event}.exists() || (${field(event, 'commit/revision')} === 1
      && ${field(event, 'commit/operationId')} === 'initialize' && ${field(event, 'roster/count')} === 0)))`;
}

/** 必須項目と許可・拒否の条件を持つ、厳密なレコード規則を作る。 */
function strictRecord(fields, read, write) {
  return {
    '.read': read,
    '.write': `newData.exists() && newData.hasChildren(${JSON.stringify(fields)}) && (${write})`,
    ...Object.fromEntries(fields.map((key) => [key, { '.validate': true }])),
    $other: { '.validate': false },
  };
}

/** 本人証跡と役割・端末管理の、公演内の規則を組み立てる。 */
export function authorizationRules() {
  const selectedDevice = `${root}.child('devices').child($deviceUid)`;
  const humanRole = `${root}.child('roles').child(auth.uid)`;
  const n = 'newData';
  const fields = [
    'schemaVersion',
    'environmentId',
    'performanceId',
    'deviceUid',
    'humanUid',
    'active',
    'emailVerified',
    'authProvider',
    'roleRevision',
    'revision',
    'issuedAt',
    'expiresAt',
    'humanAuthTime',
  ];
  const humanProvider =
    "(auth.token.firebase.sign_in_provider === 'google.com' || auth.token.firebase.sign_in_provider === 'password')";
  const boundHuman = `auth != null && ${humanProvider} && ${field(selectedDevice, 'humanUid')} === auth.uid
    && ${scope(selectedDevice)} && ${field(selectedDevice, 'deviceUid')} === $deviceUid`;
  const issue = `${boundHuman} && (auth.token.firebase.sign_in_provider === 'password' || auth.token.email_verified === true)
    && ${roleValid(humanRole)}
    && ${field(selectedDevice, 'participationId')} === ${field(humanRole, 'participationId')}
    && ${provider(humanRole, 'auth.token.firebase.sign_in_provider')}
    && ${field(selectedDevice, 'active')} === true && ${field(selectedDevice, 'approved')} === true
    && ${field(selectedDevice, 'retired')} === false
    && ${scope(n)} && ${field(n, 'schemaVersion')} === 2
    && ${field(n, 'humanUid')} === auth.uid && ${field(n, 'deviceUid')} === $deviceUid
    && auth.uid !== $deviceUid && ${field(n, 'active')} === true && ${field(n, 'emailVerified')} === (auth.token.email_verified === true)
    && ${field(n, 'authProvider')} === auth.token.firebase.sign_in_provider
    && ${field(n, 'roleRevision')} === ${field(humanRole, 'revision')}
    && ${integer(field(n, 'revision'), 1)} && ${integer(field(n, 'roleRevision'), 1)}
    && ${field(n, 'revision')} === (data.exists() ? data.child('revision').val() + 1 : 1)
    && ${field(n, 'issuedAt')} === now
    && ${field(n, 'humanAuthTime')} === auth.token.auth_time * 1000
    && ${field(n, 'humanAuthTime')} <= now
    && ${child(n, 'expiresAt')}.isNumber() && ${field(n, 'expiresAt')} > now && ${integer(field(n, 'expiresAt'), 1)}
    && ${field(n, 'expiresAt')} <= now + 43200000
    && ${field(n, 'expiresAt')} <= ${field(humanRole, 'endsAt')}`;
  const immutable = fields
    .filter((key) => key !== 'active' && key !== 'revision')
    .map((key) => `${field(n, key)} === ${field('data', key)}`)
    .join(' && ');
  const revoke = `${boundHuman} && data.exists() && ${field('data', 'humanUid')} === auth.uid
    && ${field(n, 'active')} === false && ${integer(field(n, 'revision'), 1)}
    && ${field(n, 'revision')} === ${field('data', 'revision')} + 1 && ${immutable}`;
  const ownMetadata = `auth != null && ((auth.uid === $deviceUid && auth.token.firebase.sign_in_provider === 'anonymous')
    || (${boundHuman}))`;
  const roleRead = `auth != null && ((auth.uid === $humanUid && ${humanProvider})
    || (auth.token.firebase.sign_in_provider === 'anonymous' && ${field(ownDevice, 'humanUid')} === $humanUid
      && ${scope(ownDevice)} && ${field(ownDevice, 'deviceUid')} === auth.uid))`;
  const profileRead = `${currentAuthorization()} && ${field(ownRole, 'humanUid')} === $humanUid
    && ${field(ownRole, 'role')} === 'temporary' && ${field(ownRole, 'revision')} + '' === $roleVersion`;
  const { manager, ...managementRules } = roleManagementRules({
    root,
    preparedAuthorization,
    currentAuthorization,
    roleRead,
    profileRead,
  });
  const { roleWrite, ownerUidWrite, pointerWrite, ...handoverRules } = ownerHandoverRules({
    root,
    preparedAuthorization,
    manager,
  });
  const invitations = invitationPerformanceRules({ manager, integer });
  const activation = invitedDeputyActivationRules({ root, manager, integer, strictRecord,
    eligible: unpublishedDeputyPreparation(), ownDevice, ownSession, ownRole });
  const appointmentRead = invitations.appointments.$humanUid;
  appointmentRead['.read'] = `(${appointmentRead['.read']}) || (${unpublishedDeputyPreparation()}
    && ${field(ownDevice, 'humanUid')} === $humanUid)`;
  appointmentRead['.write'] = `(${appointmentRead['.write']}) || (!newData.exists()
    && ${field(ownDevice, 'humanUid')} === $humanUid && ${activation.commit('newData.parent().parent()')})`;

  const roleRecord = managementRules.roles.$humanUid;
  const { roleWrite: participationWrite, unchanged: participationUnchanged, ...participation } = staffParticipationRules({ root, manager, integer, strictRecord });
  // 役割変更で表示名を改変させず、招待で登録した名前をそのまま引き継ぐ。
  roleRecord['.write'] = `((newData.child('participationOperationId').isString()
    && newData.child('participationOperationId').val() !== data.child('participationOperationId').val()
    && (${participationWrite})) || (((${roleRecord['.write']}) || (${roleWrite}))
    && newData.child('displayName').val() === data.child('displayName').val()
    && newData.child('candidateInviteId').val() === data.child('candidateInviteId').val()
    && (!newData.child('invitedDeputyInviteId').exists()
      || newData.child('invitedDeputyInviteId').val() === data.child('invitedDeputyInviteId').val())
    && (${participationUnchanged})
    && (data.child('participationState').val() === null || data.child('participationState').val() === 'active')) || (${invitations.roleWrite}))
    && newData.child('environmentRole').val() === data.child('environmentRole').val()
    && newData.child('environmentRoleRevision').val() === data.child('environmentRoleRevision').val()`;
  roleRecord.displayName = { '.validate': "newData.isString() && newData.val().length <= 80" };
  roleRecord.candidateInviteId = { '.validate': 'newData.isString()' };
  roleRecord.invitedDeputyInviteId = { '.validate': 'newData.isString()' };
  roleRecord['.write'] = `(${roleRecord['.write']}) || (${field(ownDevice, 'humanUid')} === $humanUid
    && ${activation.commit('newData.parent().parent()')})`;
  roleRecord.participationState = { '.validate': "newData.val() === 'active' || newData.val() === 'suspended' || newData.val() === 'removed'" };
  roleRecord.participationId = { '.validate': 'newData.isString()' };
  roleRecord.participationOperationId = { '.validate': 'newData.isString()' };
  roleRecord.participationRevision = { '.validate': `newData.isNumber() && ${integer('newData.val()', 1)}` };
  const profiles = managementRules.temporaryPermissionProfiles.$humanUid.$roleVersion;
  profiles['.write'] = `(${profiles['.write']}) || (${invitations.profileWrite})`;

  const { pendingDeviceWrite, ...registrationRules } = deviceRegistrationRules({
    root,
    manager,
    roleValid,
    provider,
  });
  const { firstDeviceWrite, ...initialDevices } = initialManagementDeviceRules({ root, roleValid });
  const deviceRules = deviceManagementRules({
    root,
    manager,
    ownMetadata,
    roleValid,
    /** 端末に結んだ本人証明が、現在役割に一致するか検査する式を返す。 */
    registrationProof: (device, role) => registrationProofValid(root, device, role, provider),
  });

  deviceRules.devices.$deviceUid['.write'] =
    `(${deviceRules.devices.$deviceUid['.write']}) || (${pendingDeviceWrite}) || (${firstDeviceWrite})`;

  const { approveDeviceWrite, ...ownerLinkRules } = ownerDeviceLinkRules({
    root,
    preparedAuthorization,
    /** 端末に結んだ本人証明が、現在役割に一致するか検査する式を返す。 */
    registrationProof: (device, role) => registrationProofValid(root, device, role, provider),
  });

  deviceRules.devices.$deviceUid['.write'] =
    `((${deviceRules.devices.$deviceUid['.write']}) || (${approveDeviceWrite})
      || (auth.uid === $deviceUid && ${activation.commit('newData.parent().parent()')}))
      && (data.exists() ? (${field('newData', 'participationId')} === ${field('data', 'participationId')})
        : (${field('newData', 'participationId')} === null || (${pendingDeviceWrite})))`;
  deviceRules.devices.$deviceUid.participationId = { '.validate': 'newData.isString()' };

  const initialization = performanceInitializationRules({ root, preparedAuthorization, integer });
  const preparation = receptionPreparationRules({ root, manager, integer, strictRecord });
  const business = performanceBusinessInitializationRules({ root, manager, integer });
  const { controlWrites, receptionStopAudits } = receptionStopRules({ root, manager, integer, strictRecord });
  const venueImages = venueImageRules({ root, manager, preparedAuthorization, integer });
  const sharedSeats = sharedSeatRules({ root, manager, integer });
  const initialSeatPublication = initialSeatPublicationRules({ root, manager, integer, strictRecord });
  venueImages.images.$slot.references = sharedSeats.imageReferences;
  const imageBank = venueImages.images.$slot.banks.$bank;
  imageBank['.read'] = `(${imageBank['.read']}) || (${sharedSeats.retainedImageRead})`;
  const controlRevisionWrite = `(${initialization.controlRevision['.write']}) || (${controlWrites.controlRevision}) || (${venueImages.controlRevisionWrite})`;

  return {
    '.read': false,
    '.write': false,
    ...managementRules,
    ...participation,
    ...handoverRules,
    ...deviceRules,
    ...registrationRules,
    ...initialDevices,
    ...ownerLinkRules,
    staffInvitations: invitations.rows,
    staffInvitationKeys: invitations.keys,
    staffInvitationRecipients: invitations.recipients,
    staffInvitationHead: invitations.head,
    invitedDeputyAppointments: invitations.appointments,
    invitedDeputyActivationResults: activation.results,
    performanceVenue: performanceVenueRules({ root, manager, preparedAuthorization, integer }),
    images: venueImages.images,
    ...sharedSeats.seatRules,
    ...preparation,
    ...initialSeatPublication,
    event: {
      ...business.event,
      commit: {
        ...business.event.commit,
        revision: preparation.event.commit.revision,
      },
    },
    receptionStopAudits,
    sessions: {
      $deviceUid: strictRecord(fields, ownMetadata, `(${issue}) || (${revoke})
        || (auth.uid === $deviceUid && ${activation.commit('newData.parent().parent()')})`),
    },
    control: {
      '.read': currentAuthorization(),
      '.write': false,
      calendar: { '.write': false },
      ...initialization,
      ...business.control,
      state: { '.write': controlWrites.state },
      controlRevision: { '.write': controlRevisionWrite },
      lastReceptionOperationId: { '.write': controlWrites.lastReceptionOperationId },
      ownerUid: { '.write': ownerUidWrite },
      ownerHandoverOperationId: { '.write': pointerWrite },
    },
  };
}

/** 環境・公演の名前空間へ、既定拒否の認可規則を配置する。 */
export function generateDatabaseRules() {
  const performance = authorizationRules();
  addDeviceReenrollmentRules(performance, { root, manager: invitationManager('$performanceId') });
  Object.assign(performance, environmentPerformanceCreationRules(performance, integer));
  // 任命の発行と未公開公演の準備には、公演名だけを読めるようにする。
  performance.summary.name['.read'] = `(${invitationManager('$performanceId')}) || ${unpublishedDeputyPreparation()}`;
  return {
    rules: {
      '.read': false,
      '.write': false,
      environments: {
        $environmentId: {
          ...invitationEnvironmentRules({ managerFor: invitationManager, integer }),
          ...environmentManagementRules(integer),
          performances: { $performanceId: performance },
        },
      },
    },
  };
}

// 環境の代表者・管理者と、新規公演の一体作成・本人別一覧のRTDB規則を生成する。

import { RECENT_AUTH_WINDOW } from '../src/domain/authorization/reauthentication-window.ts';

import { validPerformanceCalendar } from './performance-calendar-rules.mjs';

/** 指定した項目を参照するRules式を作る。 */
const f = (node, field) => `${node}.child('${field}').val()`;
const environment = "root.child('environments').child($environmentId)";
const administration = `${environment}.child('administration')`;
const representative = f(administration, 'representativeUid');
const authManager = `${administration}.child('managers').child(auth.uid)`;
const google = "auth != null && auth.token.firebase.sign_in_provider === 'google.com' && auth.token.email_verified === true";
const recent = `${google} && auth.token.auth_time * 1000 <= now && now - auth.token.auth_time * 1000 <= ${RECENT_AUTH_WINDOW}`;
const summaryFields = ['name', 'performanceDate', 'venueName', 'venueTimeZone', 'createdBy', 'createdAt'];

/** 新規公演に作成した権限を、現在の環境台帳に結ぶ。旧公演の割当も照合可能にする。 */
export function environmentManagementBound(role) {
  const uid = f(role, 'humanUid');
  const assigned = `${administration}.child('managers').child(${uid})`;
  return `((${f(role, 'environmentRole')} === null && ${f(role, 'environmentRoleRevision')} === null)
    || (${f(role, 'role')} === 'owner' && ((${f(role, 'environmentRole')} === 'representative'
      && ${uid} === ${representative} && ${f(role, 'environmentRoleRevision')} === 1)
    || (${f(role, 'environmentRole')} === 'manager' && ${f(assigned, 'active')} === true
      && ${f(role, 'environmentRoleRevision')} === ${f(assigned, 'revision')}))))`;
}

/** 新規公演に必須の2つの初期割当と、本人別一覧の一体更新を組み立てる。 */
export function environmentPerformanceCreationRules(existing, integer) {
  const post = 'newData.parent().parent()';
  const prior = `${environment}.child('performances').child($performanceId)`;
  const control = "newData.child('control')";
  const calendar = `${control}.child('calendar')`;
  const summary = "newData.child('summary')";
  const creatorRevision = `(auth.uid === ${representative} ? '1' : ${f(authManager, 'revision')} + '')`;
  const repRow = `${post}.child('performanceByUser').child(${representative}).child('1').child($performanceId)`;
  const creatorRow = `${post}.child('performanceByUser').child(auth.uid).child(${creatorRevision}).child($performanceId)`;
  const creator = `(${google} && (${representative} === auth.uid || ${f(authManager, 'active')} === true))`;
  const roleKeys = ['environmentId', 'performanceId', 'humanUid', 'role', 'active', 'revision', 'startsAt', 'endsAt', 'environmentRole', 'environmentRoleRevision'];

  /** 新規公演の役割1件を、本人と現在の環境割当へ固定する。 */
  function initialRole(uid, kind, revision) {
    const node = `newData.child('roles').child(${uid})`;
    return `(${node}.hasChildren(${JSON.stringify(roleKeys)})
      && ${f(node, 'environmentId')} === $environmentId && ${f(node, 'performanceId')} === $performanceId
      && ${f(node, 'humanUid')} === ${uid} && ${f(node, 'role')} === 'owner' && ${f(node, 'active')} === true
      && ${f(node, 'revision')} === 1 && ${f(node, 'startsAt')} === 0 && ${f(node, 'endsAt')} === 253402300799999
      && ${f(node, 'lastOperationId')} === null && ${f(node, 'displayName')} === null
      && ${f(node, 'participationId')} === null && ${f(node, 'participationState')} === null
      && ${f(node, 'participationRevision')} === null && ${f(node, 'participationOperationId')} === null
      && ${f(node, 'environmentRole')} === '${kind}' && ${f(node, 'environmentRoleRevision')} === ${revision})`;
  }

  const initialKeys = ['roles', 'control'];
  const existingBranches = Object.keys(existing).filter(key => !key.startsWith('.') && !key.startsWith('$') && !initialKeys.includes(key));
  const allowedControl = ['environmentId', 'performanceId', 'ownerUid', 'state', 'staffDeadline', 'calendar'];
  const allowedCalendar = ['environmentId', 'performanceId', 'schemaVersion', 'performanceDate', 'venueTimeZone', 'dayStartsAt', 'dayEndsAt', 'calendarRevision'];
  const roleRecord = existing.roles.$humanUid;
  roleRecord['.validate'] = `${prior}.exists() || ($humanUid === ${representative} || $humanUid === auth.uid)`;
  roleRecord.environmentRole = { '.validate': "newData.val() === 'manager' || newData.val() === 'representative'" };
  roleRecord.environmentRoleRevision = { '.validate': integer('newData.val()', 1) };
  for (const key of Object.keys(existing.control)) {
    if (key.startsWith('.') || allowedControl.includes(key)) continue;
    existing.control[key]['.validate'] = `${prior}.exists()`;
  }
  existing.control.$other = { '.validate': `${prior}.exists()` };
  existing.control.calendar.$other = { '.validate': `${prior}.exists()` };
  for (const key of allowedCalendar) existing.control.calendar[key] = { '.validate': true };
  for (const key of allowedControl) if (!existing.control[key]) existing.control[key] = { '.validate': true };

  return {
    '.write': `!data.exists() && newData.exists() && ${creator}
      && $performanceId.matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      && ${administration}.child('representativeUid').isString()
      && ${f(control, 'environmentId')} === $environmentId && ${f(control, 'performanceId')} === $performanceId
      && ${f(control, 'ownerUid')} === auth.uid && ${f(control, 'state')} === 'preparing'
      && ${validPerformanceCalendar('newData', integer)}
      && ${f(calendar, 'calendarRevision')} === 1
      && ${integer(f(control, 'staffDeadline'), 1)} && ${f(control, 'staffDeadline')} > now
      && ${f(control, 'staffDeadline')} > ${f(calendar, 'dayEndsAt')}
      && ${f(control, 'staffDeadline')} - ${f(calendar, 'dayEndsAt')} <= 172800000
      && ${summary}.hasChildren(${JSON.stringify(summaryFields)}) && ${f(summary, 'createdBy')} === auth.uid
      && ${f(summary, 'createdAt')} === now
      && ${f(summary, 'performanceDate')} === ${f(calendar, 'performanceDate')}
      && ${f(summary, 'venueTimeZone')} === ${f(calendar, 'venueTimeZone')}
      && ${sameSummary(summary, repRow)} && ${sameSummary(summary, creatorRow)}
      && ${initialRole(representative, 'representative', '1')}
      && (auth.uid === ${representative} || ${initialRole('auth.uid', 'manager', f(authManager, 'revision'))})
      && !${environment}.child('performanceByUser').child(${representative}).child('1').child($performanceId).exists()
      && !${environment}.child('performanceByUser').child(auth.uid).child(${creatorRevision}).child($performanceId).exists()
      && ${existingBranches.map(key => `!newData.child('${key}').exists()`).join(' && ')}`,
    summary: summaryValidation(),
    $other: { '.validate': false },
  };
}

/** 一覧に複製する項目の値だけを、公演の概要と照合する。 */
function sameSummary(a, b) {
  return summaryFields.map(key => `${f(a, key)} === ${f(b, key)}`).join(' && ');
}

/** 概要には公演の選択に必要な項目以外を保存しない。 */
function summaryValidation() {
  return {
    ...Object.fromEntries(summaryFields.map(key => [key, { '.validate': true }])),
    name: { '.validate': 'newData.isString() && newData.val().length > 0 && newData.val().length <= 120' },
    venueName: { '.validate': 'newData.isString() && newData.val().length > 0 && newData.val().length <= 120' },
    $other: { '.validate': false },
  };
}

/** 代表者が管理者を任免し、新規公演だけが一覧の初期項目を追加できる。 */
export function environmentManagementRules(integer) {
  const manager = {
    '.read': `${google} && auth.uid === $humanUid`,
    '.write': `${recent} && auth.uid === ${representative} && $humanUid !== auth.uid && newData.exists()
      && newData.hasChildren(['active','revision']) && newData.child('active').isBoolean()
      && ${integer("newData.child('revision').val()", 1)}
      && newData.child('revision').val() === (data.exists() ? data.child('revision').val() + 1 : 1)`,
    active: { '.validate': true },
    revision: { '.validate': true },
    $other: { '.validate': false },
  };
  const post = 'newData.parent().parent().parent().parent()';
  const summary = `${post}.child('performances').child($performanceId).child('summary')`;
  const listedManager = `${administration}.child('managers').child($humanUid)`;
  const listBinding = `(($humanUid === ${representative} && $revision === '1')
    || (${f(listedManager, 'active')} === true && $revision === ${f(listedManager, 'revision')} + ''))`;
  return {
    administration: {
      representativeUid: { '.read': `${google} && (auth.uid === ${representative} || ${f(authManager, 'active')} === true)` },
      managers: {
        '.read': `${google} && auth.uid === ${representative}`,
        $humanUid: manager,
      },
    },
    performanceByUser: {
      $humanUid: {
        $revision: {
          '.read': `${google} && auth.uid === $humanUid && ${listBinding}`,
          $performanceId: {
            '.write': `${google} && !data.exists() && newData.exists() && ${listBinding}
              && ($humanUid === auth.uid || $humanUid === ${representative}) && ${f(summary, 'createdBy')} === auth.uid
              && !${environment}.child('performances').child($performanceId).exists()
              && ${summary}.exists() && newData.hasChildren(${JSON.stringify(summaryFields)}) && ${sameSummary('newData', summary)}`,
            ...summaryValidation(),
          },
        },
      },
    },
  };
}

/** 既存の本人証明に限り、公演ごとの管理者本人の最初の1台を有効化する。 */
export function initialManagementDeviceRules({ root, roleValid }) {
  const role = `${root}.child('roles').child(auth.uid)`;
  const oldDevice = id => `${root}.child('devices').child(${id})`;

  /** 端末と初回登録の印を同じ要求で保存し、2台目以降と混同しない。 */
  function write(post, id) {
    const marker = `${post}.child('initialManagementDevices').child(auth.uid)`;
    const proof = `${root}.child('deviceRegistrationProofs').child(${id})`;
    const before = oldDevice(id);
    const after = `${post}.child('devices').child(${id})`;
    return `(${recent} && ${roleValid(role)} && ${f(role, 'role')} === 'owner'
      && (${f(role, 'environmentRole')} === 'representative' || ${f(role, 'environmentRole')} === 'manager')
      && !${root}.child('initialManagementDevices').child(auth.uid).exists() && ${marker}.val() === ${id}
      && ${f(before, 'humanUid')} === auth.uid && ${f(before, 'deviceUid')} === ${id}
      && ${f(before, 'active')} === false && ${f(before, 'approved')} === false && ${f(before, 'retired')} === false
      && ${f(before, 'revision')} === 1 && ${f(before, 'preparedRoleRevision')} === 0
      && ${f(proof, 'humanUid')} === auth.uid && ${f(proof, 'deviceUid')} === ${id}
      && ${f(proof, 'storageEpoch')} === ${f(before, 'storageEpoch')}
      && ${f(proof, 'roleRevision')} === ${f(role, 'revision')} && ${f(proof, 'authProvider')} === 'google.com'
      && ${f(proof, 'issuedAt')} <= now && now - ${f(proof, 'issuedAt')} <= 900000
      && ${f(after, 'approved')} === true && ${f(after, 'active')} === true && ${f(after, 'revision')} === 2
      && ${f(after, 'preparedRole')} === 'owner' && ${f(after, 'preparedRoleRevision')} === ${f(role, 'revision')}
      && ${f(after, 'lastOperationId')} === null
      && ${['environmentId','performanceId','humanUid','deviceUid','schemaVersion','retired','storageEpoch']
        .map(key => `${f(after, key)} === ${f(before, key)}`).join(' && ')})`;
  }

  return {
    firstDeviceWrite: write('newData.parent().parent()', '$deviceUid'),
    initialManagementDevices: {
      $humanUid: {
        '.write': `auth != null && auth.uid === $humanUid && newData.isString() && ${write('newData.parent().parent()', 'newData.val()')}`,
      },
    },
  };
}

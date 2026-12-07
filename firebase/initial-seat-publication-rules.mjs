// 初回の座席構成・検査証跡・履歴を、同じ公演の現在版で一体確定する。

/** レコードの値を参照するRules式を作る。 */
const value = (node, path) => `${node}.child('${path}').val()`;

/** 旧確定構成がない場合専用の公開規則を組み立てる。 */
export function initialSeatPublicationRules({ root, manager, integer, strictRecord }) {
  const control = `${root}.child('control')`, session = `${root}.child('sessions').child(auth.uid)`;
  const device = `${root}.child('devices').child(auth.uid)`, humanUid = value(session, 'humanUid');
  const role = `${root}.child('roles').child(${humanUid})`;
  const eventRevision = value(root, 'event/commit/revision');
  const scopeKeys = ['environmentId', 'performanceId'];
  const versionKeys = ['sourceControlRevision', 'calendarRevision', 'sourceEventRevision'];
  const headFields = [...scopeKeys, 'schemaVersion', 'generation', 'operationId', 'publicationCheckId', 'revision', 'viewRevision'];
  const proofFields = [...scopeKeys, ...versionKeys, 'operationId', 'candidateGeneration', 'phase', 'deviceUid', 'humanUid', 'sourceHeadRevision'];
  const resultFields = [...scopeKeys, ...versionKeys, 'operationId', 'publicationCheckId', 'generation', 'kind', 'resultRevision',
    'inputDigest', 'deviceUid', 'humanUid', 'committedAt'];

  /** 公演IDと環境IDの自己申告を、書込みパスと照合する。 */
  function scope(node) {
    return `${value(node, 'environmentId')} === $environmentId && ${value(node, 'performanceId')} === $performanceId`;
  }

  /** 3レコードのどこから送っても、更新後の全体と旧版の対応を照合する。 */
  function together(post, id) {
    const head = `${post}.child('head')`, proof = `${post}.child('publicationChecks').child(${id})`;
    const result = `${post}.child('operations').child(${id})`;
    const candidate = `${root}.child('generations').child(${id}).child('meta')`;
    const editor = `${root}.child('sharedDrafts').child(${id})`, meta = `${editor}.child('meta')`;
    const reservation = `${root}.child('references').child(${id})`;
    const sameVersions = versionKeys.map((key) => `${value(result, key)} === ${value(proof, key)}`).join(' && ');

    // 初回は検査すべき旧座席がない。既存の構成検査と現在版の照合を確定要求で再利用する。
    return `${manager} && ${value(session, 'humanAuthTime')} >= now - 900000
      && ${value(control, 'state')} === 'preparing' && !${control}.child('firstReceptionStartedAt').exists()
      && ${value(control, 'layoutSchemaVersion')} === 2 && ${value(control, 'businessSchemaVersion')} === 3
      && !${root}.child('head').exists() && !${root}.child('publicationChecks').child(${id}).exists()
      && !${root}.child('operations').child(${id}).exists()
      && ${id}.matches(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/)
      && ${scope(head)} && ${scope(proof)} && ${scope(result)}
      && ${value(head, 'schemaVersion')} === 2 && ${value(head, 'operationId')} === ${id}
      && ${value(head, 'generation')} === ${id} && ${value(head, 'publicationCheckId')} === ${id}
      && ${value(head, 'revision')} === 1 && ${value(head, 'viewRevision')} === 1
      && ${value(proof, 'operationId')} === ${id} && ${value(proof, 'candidateGeneration')} === ${id}
      && ${value(proof, 'phase')} === 'published' && ${value(proof, 'sourceHeadRevision')} === 0
      && ${value(proof, 'deviceUid')} === auth.uid && ${value(proof, 'humanUid')} === ${humanUid}
      && ${value(proof, 'sourceControlRevision')} === ${value(control, 'controlRevision')}
      && ${value(proof, 'sourceControlRevision')} === ${value(post, 'control/controlRevision')}
      && ${value(proof, 'calendarRevision')} === ${value(control, 'calendar/calendarRevision')}
      && ${value(proof, 'calendarRevision')} === ${value(post, 'control/calendar/calendarRevision')}
      && ${integer(eventRevision, 1)} && ${value(proof, 'sourceEventRevision')} === ${eventRevision}
      && ${value(proof, 'sourceEventRevision')} === ${value(post, 'event/commit/revision')}
      && ${value(result, 'kind')} === 'publishInitialLayout' && ${value(result, 'operationId')} === ${id}
      && ${value(result, 'generation')} === ${id} && ${value(result, 'publicationCheckId')} === ${id}
      && ${value(result, 'deviceUid')} === auth.uid && ${value(result, 'humanUid')} === ${humanUid}
      && ${value(result, 'resultRevision')} === 1 && ${value(result, 'committedAt')} === now
      && ${sameVersions}
      && ${value(reservation, 'active')} === true && ${value(reservation, 'deviceUid')} === auth.uid
      && ${value(candidate, 'phase')} === 'ready' && ${value(candidate, 'schemaVersion')} === 2
      && ${value(meta, 'baseLayoutRevision')} === 0 && ${value(meta, 'sourceControlRevision')} === ${value(proof, 'sourceControlRevision')}
      && ${value(meta, 'calendarRevision')} === ${value(proof, 'calendarRevision')}
      && ${value(meta, 'sourceEventRevision')} === ${value(proof, 'sourceEventRevision')}
      && ${value(meta, 'roleRevision')} === ${value(role, 'revision')}
      && ${value(meta, 'deviceRevision')} === ${value(device, 'preparedRoleRevision')}
      && ${value(meta, 'humanUid')} === ${humanUid} && ${value(meta, 'deviceUid')} === auth.uid
      && ${value(candidate, 'expectedSections')} === ${value(meta, 'sectionCount')}
      && ${value(editor, 'progress/sections')} === ${value(meta, 'sectionCount')}
      && ${value(editor, 'progress/reasons')} === ${value(meta, 'reasonCount')}
      && ${value(result, 'inputDigest')} === ${value(meta, 'inputDigest')}`;
  }

  return {
    head: strictRecord(headFields, manager, together('newData.parent()', value('newData', 'operationId'))),
    publicationChecks: { $operation: strictRecord(proofFields, manager, together('newData.parent().parent()', '$operation')) },
    operations: { $operation: strictRecord(resultFields, manager, together('newData.parent().parent()', '$operation')) },
  };
}

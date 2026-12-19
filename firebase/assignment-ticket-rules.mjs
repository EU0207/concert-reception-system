// 確定座席への初回割当と初回QR資格を、業務版・正逆対応と一体確定する。

/** RTDBの子の値を参照する。 */
const v = (node, path) => `${node}.child('${path}').val()`;
const child = (node, key) => `${node}.child(${key})`;
const uuid = '/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/';

/** 現在の確定構成と業務操作の認可規則を生成する。 */
export function assignmentTicketRules({ root, manager }) {
  const prior = root + ".child('event')";
  const oldCommit = v(prior,'commit/revision');
  const next = '(' + oldCommit + '+1)';
  const head = root + ".child('head')";
  const actor = v(root + ".child('devices').child(auth.uid)",'humanUid');

  /** 同一確定の参照を組み立てる。 */
  function refs(post, targetPerson) {
    const event = post + ".child('event')";
    const id = v(event,'commit/operationId');
    const op = child(event + ".child('operations')",id);
    const person = targetPerson ?? v(op,'personId');
    const target = targetPerson ? child(op + ".child('targets')",person) : op;
    const seat = v(target,'seatId');
    return { event,id,op,target,person,seat,
      row: child(event + ".child('people')",person), priorRow: child(prior + ".child('people')",person),
      reverse: child(event + ".child('seats')",seat), priorReverse: child(prior + ".child('seats')",seat),
      projection: child(event + ".child('reception')","'i-'+ " + person),
      view: child(event + ".child('view')",seat),
      ticket: child(event + ".child('tickets')",person), priorTicket: child(prior + ".child('tickets')",person),
      credentialId: v(target,'credentialId'), code: v(target,'confirmationCode') };
  }

  /** 現行世代の既存ID索引から座席実体を照合する。 */
  function confirmedSeat(seat) {
    const generation = child(root + ".child('generations')",v(head,'generation'));
    const index = child(generation + ".child('ids')",seat);
    const item = child(child(generation + ".child('parts')",v(index,'part')) + ".child('slots')",v(index,'slot'));
    return `(${v(generation,'meta/phase')} === 'ready' && ${v(item,'id')} === ${seat}
      && ${v(item,'seatId')} === ${seat} && ${v(item,'kind')} === 'seat' && ${v(item,'usable')} === true
      && ${v(item,'category')} === 'general')`;
  }

  /** 現在認可・既存操作ID・業務版・構成版の共通条件を確認する。 */
  function common(post) {
    const {event,id,op} = refs(post);
    return `(${manager} && ${prior}.exists() && ${v(root,'control/state')} === 'preparing'
      && ${id}.matches(${uuid})
      && !${child(prior + ".child('operations')",id)}.exists()
      && !${child(post + ".child('customer/operations')",id)}.exists()
      && ${op}.exists() && ${v(op,'expectedRevision')} === ${oldCommit} && ${v(op,'resultRevision')} === ${next}
      && ${v(event,'commit/revision')} === ${next} && ${v(event,'reception/0000000000')} === ${next}
      && ${v(op,'sourceControlRevision')} === ${v(root,'control/controlRevision')}
      && ${v(op,'sourceLayoutRevision')} === ${v(head,'revision')} && ${v(op,'sourceLayoutGeneration')} === ${v(head,'generation')}
      && ${v(op,'actorUid')} === ${actor} && ${v(op,'deviceUid')} === auth.uid && ${v(op,'committedAt')} === now
      && ${v(op,'inputDigest')}.matches(/^[a-f0-9]{64}$/))`;
  }

  /** 操作に含む一人と確定席の対象を照合する。 */
  function targetCommon(post, targetPerson) {
    const {person,seat,priorRow,target} = refs(post,targetPerson);
    return `(${target}.exists() && ${person}.matches(${uuid}) && ${seat}.matches(${uuid})
      && ${priorRow}.exists() && ${v(priorRow,'active')} === true && ${confirmedSeat(seat)})`;
  }

  /** 業務版の更新を必須とし、操作全体の検査を各レコードで繰り返さない。 */
  function gate(post, kind) {
    const {event,id,op} = refs(post);
    return `(${prior}.exists() && ${v(event,'commit/revision')} === ${next}
      && ${op}.exists() && !${child(prior + ".child('operations')",id)}.exists()
      && !${child(post + ".child('customer/operations')",id)}.exists()
      && ${kind ? '(' + v(op,'kind') + " === '" + kind + "Initial' || " + v(op,'kind') + " === '" + kind + "Batch')" : '(' + ['assignInitial','issueInitial','assignBatch','issueBatch'].map(k => v(op,'kind') + " === '" + k + "'").join(' || ') + ')'})`;
  }

  /** 受付用投影を同じ確定版に結び付ける。未発券は受付不可とする。 */
  function reception(post, issued, targetPerson) {
    const {projection,person,seat,priorRow,credentialId} = refs(post,targetPerson);
    return `(${v(projection,'personId')} === ${person} && ${v(projection,'active')} === true
      && ${v(projection,'seatId')} === ${seat} && ${v(projection,'displayName')} === ${v(priorRow,'displayName')}
      && ${v(projection,'revision')} === ${next} && ${v(projection,'eligible')} === ${issued}
      && ${v(projection,'credentialRef')} === ${issued ? credentialId : "''"}
      && ${v(projection,'currentCycle')} === ${issued ? 1 : 0} && ${v(projection,'credentialVersion')} === ${issued ? 1 : 0})`;
  }

  /** 初回割当は未設定・空席だけを対象にして、正逆対応と投影を同時検査する。 */
  function assign(post, targetPerson) {
    const {op,target,person,seat,row,priorRow,reverse,priorReverse,view,priorTicket} = refs(post,targetPerson);
    return `(${targetCommon(post,targetPerson)} && ${v(op,'kind')} === '${targetPerson ? 'assignBatch' : 'assignInitial'}'
      && ${v(target,'credentialId')} === null && ${v(target,'confirmationCode')} === null && ${v(target,'assignmentRevision')} === null
      && ${v(priorRow,'seatId')} === 'none' && ${v(priorRow,'groupId')} === null
      && !${priorTicket}.exists() && !${priorReverse}.exists()
      && ${v(row,'active')} === true && ${v(row,'seatId')} === ${seat}
      && ${v(row,'displayName')} === ${v(priorRow,'displayName')} && ${v(row,'rosterOrder')} === ${v(priorRow,'rosterOrder')}
      && ${v(row,'groupId')} === null && ${v(row,'revision')} === ${next}
      && ${v(reverse,'personId')} === ${person} && ${v(reverse,'revision')} === ${next}
      && ${v(view,'personId')} === ${person} && ${v(view,'displayName')} === ${v(priorRow,'displayName')}
      && ${v(view,'revision')} === ${next} &&  ${reception(post,false,targetPerson)})`;
  }

  /** 初回発券は現在割当と未使用資格・コードを一体検査する。 */
  function issue(post, targetPerson) {
    const {event,op,target,person,seat,priorRow,priorReverse,ticket,priorTicket,credentialId,code} = refs(post,targetPerson);
    const credential = child(event + ".child('credentials')",credentialId);
    const reservation = child(event + ".child('codes')",code);
    const scoped = node => `(${v(node,'environmentId')} === $environmentId && ${v(node,'performanceId')} === $performanceId)`;
    return `(${targetCommon(post,targetPerson)} && ${v(op,'kind')} === '${targetPerson ? 'issueBatch' : 'issueInitial'}'
      && ${v(priorRow,'seatId')} === ${seat} && ${v(priorReverse,'personId')} === ${person}
      && ${v(priorReverse,'revision')} === ${v(priorRow,'revision')} && ${v(target,'assignmentRevision')} === ${v(priorRow,'revision')}
      && !${priorTicket}.exists() && !${child(prior + ".child('credentials')",credentialId)}.exists()
      && !${child(prior + ".child('codes')",code)}.exists()
      && ${credentialId}.matches(/^[A-Za-z0-9_-]{21}[AQgw]$/) && ${code}.matches(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/)
      && ${scoped(ticket)} && ${v(ticket,'attendeeId')} === ${person} && ${v(ticket,'revision')} === ${next}
      && ${v(ticket,'cycle')} === 1 && ${v(ticket,'cycleClosed')} === false && ${v(ticket,'credentialVersion')} === 1
      && ${v(ticket,'activeCredentialId')} === ${credentialId} && ${v(ticket,'confirmationCode')} === ${code}
      && ${v(ticket,'issued')} === false && ${v(ticket,'sent')} === false && ${v(ticket,'hasIssuedHistory')} === false && ${v(ticket,'hasSentHistory')} === false
      && ${scoped(credential)} && ${v(credential,'attendeeId')} === ${person} && ${v(credential,'credentialId')} === ${credentialId}
      && ${v(credential,'confirmationCode')} === ${code} && ${v(credential,'cycle')} === 1 && ${v(credential,'credentialVersion')} === 1
      && ${v(credential,'active')} === true && ${v(credential,'revision')} === ${next}
      && ${scoped(reservation)} && ${v(reservation,'confirmationCode')} === ${code}
      && ${v(reservation,'credentialId')} === ${credentialId} && ${v(reservation,'active')} === true
      && ${v(reservation,'revision')} === ${next} && ${reception(post,true,targetPerson)})`;
  }

  /** 新規レコード以外を変更させず、定義外フィールドも拒否する。 */
  function record(fields, write, optional = []) {
    return { '.read': manager, '.write': `newData.exists() && (${write})`,
      '.validate': `${prior}.exists() && newData.hasChildren(${JSON.stringify(fields)})`,
      ...Object.fromEntries([...fields,...optional].map(key => [key,{'.validate':true}])), $other:{'.validate':false} };
  }

  const post = 'newData.parent().parent().parent()', rootPost = 'newData.parent().parent()';
  const {person,seat,id,credentialId,code} = refs(post);
  /** 単一操作と全行検査付き一括操作の確定条件をまとめる。 */
  function either(p) {
    const {op} = refs(p);
    const batch = `(${op}.child('targets').exists() && ${v(op,'personId')} === null && ${v(op,'seatId')} === null
      && ${v(op,'credentialId')} === null && ${v(op,'confirmationCode')} === null && ${v(op,'assignmentRevision')} === null
      && (${v(op,'kind')} === 'assignBatch' || ${v(op,'kind')} === 'issueBatch'))`;
    return `(${common(p)} && (${op}.child('targets').exists() ? ${batch} : (${assign(p)} || ${issue(p)})))`;
  }

  /** 単一または一括の対象行を特定して、対象外レコードへの書込みを拒否する。 */
  function targetMatch(p, personKey, field, value) {
    const single = refs(p), batch = refs(p,personKey);
    return `((${single.person} === ${personKey} && ${v(single.target,field)} === ${value})
      || (${batch.target}.exists() && ${v(batch.target,field)} === ${value}))`;
  }

  const proofPost = 'newData.parent().parent().parent().parent().parent()';
  const opRecord = record(['kind','expectedRevision','resultRevision','sourceControlRevision','sourceLayoutRevision','sourceLayoutGeneration',
    'actorUid','deviceUid','committedAt','inputDigest'], `!data.exists() && $operationId === ${id} && ${gate(post)}`,
    ['personId','seatId','credentialId','confirmationCode','assignmentRevision','targets']);
  opRecord.targets = { '.validate':'newData.hasChildren()', $personId: {
    '.validate': `newData.hasChildren(['seatId']) && (${assign(proofPost,'$personId')} || ${issue(proofPost,'$personId')})`,
    seatId: {'.validate':true}, credentialId:{'.validate':true}, confirmationCode:{'.validate':true}, assignmentRevision:{'.validate':true},
    $other:{'.validate':false},
  }};
  const scope = ['environmentId','performanceId'];
  return {
    commitWrite: either(rootPost),
    markerWrite: gate(post),
    personWrite: `(${person} === $personId || ${refs(post,'$personId').target}.exists()) && ${gate(post,'assign')}`,
    event: {
      operations: { $operationId: opRecord },
      seats: { $seatId: record(['personId','revision'],`!data.exists() && ${targetMatch(post,v('newData','personId'),'seatId','$seatId')} && ${gate(post,'assign')}`) },
      view: { $seatId: record(['personId','displayName','revision'],`!data.exists() && ${targetMatch(post,v('newData','personId'),'seatId','$seatId')} && ${gate(post,'assign')}`) },
      tickets: { $personId: record([...scope,'attendeeId','revision','cycle','cycleClosed','credentialVersion','activeCredentialId',
        'confirmationCode','issued','sent','hasIssuedHistory','hasSentHistory'],`!data.exists() && (${person} === $personId || ${refs(post,'$personId').target}.exists()) && ${gate(post,'issue')}`) },
      credentials: { $credentialId: record([...scope,'attendeeId','credentialId','confirmationCode','cycle','credentialVersion','active','revision'],
        `!data.exists() && ${targetMatch(post,v('newData','attendeeId'),'credentialId','$credentialId')} && ${gate(post,'issue')}`) },
      codes: { $code: record([...scope,'confirmationCode','credentialId','active','revision'],
        `!data.exists() && ${targetMatch(post,v(child(refs(post).event + ".child('credentials')",v('newData','credentialId')),'attendeeId'),'confirmationCode','$code')} && ${gate(post,'issue')}`) },
    },
    reception: { $row: record(['personId','active','seatId','displayName','credentialRef','currentCycle','credentialVersion','eligible','revision'],
      `$row === 'i-'+${v('newData','personId')} && (${person} === ${v('newData','personId')} || ${refs(post,v('newData','personId')).target}.exists()) && ${gate(post)}`) },
  };
}

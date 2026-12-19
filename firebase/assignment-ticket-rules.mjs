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
  function refs(post) {
    const event = post + ".child('event')";
    const id = v(event,'commit/operationId');
    const op = child(event + ".child('operations')",id);
    const person = v(op,'personId'), seat = v(op,'seatId');
    return { event,id,op,person,seat,
      row: child(event + ".child('people')",person), priorRow: child(prior + ".child('people')",person),
      reverse: child(event + ".child('seats')",seat), priorReverse: child(prior + ".child('seats')",seat),
      projection: child(event + ".child('reception')","'i-'+ " + person),
      view: child(event + ".child('view')",seat),
      ticket: child(event + ".child('tickets')",person), priorTicket: child(prior + ".child('tickets')",person),
      credentialId: v(op,'credentialId'), code: v(op,'confirmationCode') };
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
    const {event,id,op,person,seat,priorRow} = refs(post);
    return `(${manager} && ${prior}.exists() && ${v(root,'control/state')} === 'preparing'
      && ${id}.matches(${uuid}) && ${person}.matches(${uuid}) && ${seat}.matches(${uuid})
      && !${child(prior + ".child('operations')",id)}.exists()
      && !${child(post + ".child('customer/operations')",id)}.exists()
      && ${op}.exists() && ${v(op,'expectedRevision')} === ${oldCommit} && ${v(op,'resultRevision')} === ${next}
      && ${v(event,'commit/revision')} === ${next} && ${v(event,'reception/0000000000')} === ${next}
      && ${v(op,'sourceControlRevision')} === ${v(root,'control/controlRevision')}
      && ${v(op,'sourceLayoutRevision')} === ${v(head,'revision')} && ${v(op,'sourceLayoutGeneration')} === ${v(head,'generation')}
      && ${v(op,'actorUid')} === ${actor} && ${v(op,'deviceUid')} === auth.uid && ${v(op,'committedAt')} === now
      && ${v(op,'inputDigest')}.matches(/^[a-f0-9]{64}$/)
      && ${priorRow}.exists() && ${v(priorRow,'active')} === true && ${confirmedSeat(seat)})`;
  }

  /** 業務版の更新を必須とし、操作全体の検査を各レコードで繰り返さない。 */
  function gate(post, kind) {
    const {event,id,op} = refs(post);
    return `(${prior}.exists() && ${v(event,'commit/revision')} === ${next}
      && ${op}.exists() && !${child(prior + ".child('operations')",id)}.exists()
      && !${child(post + ".child('customer/operations')",id)}.exists()
      && ${kind ? v(op,'kind') + " === '" + kind + "'" : '(' + v(op,'kind') + " === 'assignInitial' || " + v(op,'kind') + " === 'issueInitial')"})`;
  }

  /** 受付用投影を同じ確定版に結び付ける。未発券は受付不可とする。 */
  function reception(post, issued) {
    const {projection,person,seat,priorRow,credentialId} = refs(post);
    return `(${v(projection,'personId')} === ${person} && ${v(projection,'active')} === true
      && ${v(projection,'seatId')} === ${seat} && ${v(projection,'displayName')} === ${v(priorRow,'displayName')}
      && ${v(projection,'revision')} === ${next} && ${v(projection,'eligible')} === ${issued}
      && ${v(projection,'credentialRef')} === ${issued ? credentialId : "''"}
      && ${v(projection,'currentCycle')} === ${issued ? 1 : 0} && ${v(projection,'credentialVersion')} === ${issued ? 1 : 0})`;
  }

  /** 初回割当は未設定・空席だけを対象にして、正逆対応と投影を同時検査する。 */
  function assign(post) {
    const {op,person,seat,row,priorRow,reverse,priorReverse,view,priorTicket} = refs(post);
    return `(${common(post)} && ${v(op,'kind')} === 'assignInitial'
      && ${v(op,'credentialId')} === null && ${v(op,'confirmationCode')} === null && ${v(op,'assignmentRevision')} === null
      && ${v(priorRow,'seatId')} === 'none' && ${v(priorRow,'groupId')} === null
      && !${priorTicket}.exists() && !${priorReverse}.exists()
      && ${v(row,'active')} === true && ${v(row,'seatId')} === ${seat}
      && ${v(row,'displayName')} === ${v(priorRow,'displayName')} && ${v(row,'rosterOrder')} === ${v(priorRow,'rosterOrder')}
      && ${v(row,'groupId')} === null && ${v(row,'revision')} === ${next}
      && ${v(reverse,'personId')} === ${person} && ${v(reverse,'revision')} === ${next}
      && ${v(view,'personId')} === ${person} && ${v(view,'displayName')} === ${v(priorRow,'displayName')}
      && ${v(view,'revision')} === ${next} && ${reception(post,false)})`;
  }

  /** 初回発券は現在割当と未使用資格・コードを一体検査する。 */
  function issue(post) {
    const {event,op,person,seat,priorRow,priorReverse,ticket,priorTicket,credentialId,code} = refs(post);
    const credential = child(event + ".child('credentials')",credentialId);
    const reservation = child(event + ".child('codes')",code);
    const scoped = node => `(${v(node,'environmentId')} === $environmentId && ${v(node,'performanceId')} === $performanceId)`;
    return `(${common(post)} && ${v(op,'kind')} === 'issueInitial'
      && ${v(priorRow,'seatId')} === ${seat} && ${v(priorReverse,'personId')} === ${person}
      && ${v(priorReverse,'revision')} === ${v(priorRow,'revision')} && ${v(op,'assignmentRevision')} === ${v(priorRow,'revision')}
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
      && ${v(reservation,'revision')} === ${next} && ${reception(post,true)})`;
  }

  /** 新規レコード以外を変更させず、定義外フィールドも拒否する。 */
  function record(fields, write, optional = []) {
    return { '.read': manager, '.write': `newData.exists() && (${write})`,
      '.validate': `${prior}.exists() && newData.hasChildren(${JSON.stringify(fields)})`,
      ...Object.fromEntries([...fields,...optional].map(key => [key,{'.validate':true}])), $other:{'.validate':false} };
  }

  const post = 'newData.parent().parent().parent()', rootPost = 'newData.parent().parent()';
  const {person,seat,id,credentialId,code} = refs(post);
  const either = p => `(${assign(p)} || ${issue(p)})`;
  const scope = ['environmentId','performanceId'];
  return {
    commitWrite: either(rootPost),
    markerWrite: gate(post),
    personWrite: `$personId === ${person} && ${gate(post,'assignInitial')}`,
    event: {
      operations: { $operationId: record(['kind','personId','seatId','expectedRevision','resultRevision','sourceControlRevision',
        'sourceLayoutRevision','sourceLayoutGeneration','actorUid','deviceUid','committedAt','inputDigest'],
        `!data.exists() && $operationId === ${id} && ${gate(post)}`,['credentialId','confirmationCode','assignmentRevision']) },
      seats: { $seatId: record(['personId','revision'],`!data.exists() && $seatId === ${seat} && ${gate(post,'assignInitial')}`) },
      view: { $seatId: record(['personId','displayName','revision'],`!data.exists() && $seatId === ${seat} && ${gate(post,'assignInitial')}`) },
      tickets: { $personId: record([...scope,'attendeeId','revision','cycle','cycleClosed','credentialVersion','activeCredentialId',
        'confirmationCode','issued','sent','hasIssuedHistory','hasSentHistory'],`!data.exists() && $personId === ${person} && ${gate(post,'issueInitial')}`) },
      credentials: { $credentialId: record([...scope,'attendeeId','credentialId','confirmationCode','cycle','credentialVersion','active','revision'],
        `!data.exists() && $credentialId === ${credentialId} && ${gate(post,'issueInitial')}`) },
      codes: { $code: record([...scope,'confirmationCode','credentialId','active','revision'],
        `!data.exists() && $code === ${code} && ${gate(post,'issueInitial')}`) },
    },
    reception: { $row: record(['personId','active','seatId','displayName','credentialRef','currentCycle','credentialVersion','eligible','revision'],
      `$row === 'i-'+${person} && ${gate(post)}`) },
  };
}

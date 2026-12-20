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
  function confirmedSeat(seat,general=true) {
    const generation = child(root + ".child('generations')",v(head,'generation'));
    const index = child(generation + ".child('ids')",seat);
    const item = child(child(generation + ".child('parts')",v(index,'part')) + ".child('slots')",v(index,'slot'));
    return `(${v(generation,'meta/phase')} === 'ready' && ${v(item,'id')} === ${seat}
      && ${v(item,'seatId')} === ${seat} && ${v(item,'kind')} === 'seat' && ${v(item,'usable')} === true
      && ${general?`${v(item,'category')} === 'general'`:`${v(item,'category')} !== 'unusable'`})`;
  }

  /** 席変更の操作種別を判定する。 */
  function isRevision(op) {
    return '('+['moveSeat','swapSeats','clearSeat','renameSeat'].map(kind=>v(op,'kind')+" === '"+kind+"'").join(' || ')+')';
  }

  /** 現在認可・既存操作ID・業務版・構成版の共通条件を確認する。 */
  function common(post) {
    const {event,id,op} = refs(post);
    return `(${manager} && ${prior}.exists() && (${v(root,'control/state')} === 'preparing' || (${isRevision(op)} &&
        (${v(root,'control/state')} === 'operating' || ${v(root,'control/state')} === 'stopped')))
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
      && ${kind==='issue' ? '(' + ['issueInitial','issueBatch'].map(k => v(op,'kind') + " === '" + k + "'").join(' || ') + ')'
        : '(' + (kind==='assign'?['assignInitial','assignBatch','moveSeat','swapSeats','clearSeat','renameSeat','groupChange']:['assignInitial','issueInitial','assignBatch','issueBatch','moveSeat','swapSeats','clearSeat','renameSeat','groupChange']).map(k => v(op,'kind') + " === '" + k + "'").join(' || ') + ')'})`;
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
      && ${v(target,'memberIndex')} === null && ${v(target,'oldSeatId')} === null && ${v(target,'displayName')} === null && ${v(target,'credentialId')} === null && ${v(target,'confirmationCode')} === null && ${v(target,'assignmentRevision')} === null
      && ${v(priorRow,'seatId')} === 'none' && ${v(priorRow,'groupId')} === null
      && !${priorTicket}.exists() && !${priorReverse}.exists()
      && ${v(row,'active')} === true && ${v(row,'seatId')} === ${seat}
      && ${v(row,'displayName')} === ${v(priorRow,'displayName')} && ${v(row,'rosterOrder')} === ${v(priorRow,'rosterOrder')}
      && ${v(row,'groupId')} === null && ${v(row,'allocationRevision')} === null && ${v(row,'revision')} === ${next}
      && ${v(reverse,'personId')} === ${person} && ${v(reverse,'revision')} === ${next}
      && ${v(view,'personId')} === ${person} && ${v(view,'displayName')} === ${v(priorRow,'displayName')}
      && ${v(view,'revision')} === ${next} &&  ${reception(post,false,targetPerson)})`;
  }

  /** 席変更の前後、正逆対応、受付資格の維持を一体検査する。 */
  function revise(post, personKey) {
    const {event,op,target,person,seat,row,priorRow,reverse,priorReverse,view,projection,priorTicket} = refs(post,personKey);
    const oldSeat=v(target,'oldSeatId'), name=v(target,'displayName'), kind=v(op,'kind');
    const oldReverse=child(prior+".child('seats')",oldSeat);
    const oldView=child(prior+".child('view')",oldSeat);
    const nextOldReverse=child(event+".child('seats')",oldSeat);
    const nextOldView=child(event+".child('view')",oldSeat);
    const oldProjection=child(prior+".child('reception')","'i-'+ "+person);
    const other=v(priorReverse,'personId');
    const otherTarget=child(op+".child('targets')",other);
    const reason=v(op,'reason');
    const reasonPresent=`(${op}.child('reason').isString() && ${reason}.matches(/.*[^ 　].*/) && ${reason}.length <= 500)`;
    const beforeStart=`(!${root}.child('control/firstReceptionStartedAt').exists() && ${v(root,'control/state')} === 'preparing')`;
    const destination=`(${seat}.matches(${uuid}) && ${confirmedSeat(seat)} && ${v(reverse,'personId')} === ${person}
      && ${v(reverse,'revision')} === ${next} && ${v(view,'personId')} === ${person} && ${v(view,'displayName')} === ${name}
      && ${v(view,'revision')} === ${next})`;
    const clearOld=`(!${nextOldReverse}.exists() && !${nextOldView}.exists())`;
    const rename=`(${kind} === 'renameSeat' && ${seat} === ${oldSeat} && ${name} !== ${v(priorRow,'displayName')}
      && ${destination} && ((!${priorTicket}.exists() && ${beforeStart}) || ${reasonPresent}))`;
    const clear=`(${kind} === 'clearSeat' && ${seat} === 'none' && !${priorTicket}.exists() && ${beforeStart} && ${clearOld})`;
    const move=`(${kind} === 'moveSeat' && ${destination} && !${priorReverse}.exists() && ${clearOld}
      && ((!${priorTicket}.exists() && ${beforeStart}) || ${reasonPresent}))`;
    const swap=`(${kind} === 'swapSeats' && ${destination} && ${other}.matches(${uuid}) && ${other} !== ${person}
      && ${otherTarget}.exists() && ${v(otherTarget,'seatId')} === ${oldSeat} && ${v(otherTarget,'oldSeatId')} === ${seat}
      && (${beforeStart} || ${reasonPresent}))`;
    return `(${isRevision(op)} && ${target}.exists() && ${person}.matches(${uuid}) && ${oldSeat}.matches(${uuid})
      && ${priorRow}.exists() && ${v(priorRow,'active')} === true && ${v(priorRow,'groupId')} === null
      && ${v(priorRow,'seatId')} === ${oldSeat} && ${v(oldReverse,'personId')} === ${person} && ${v(oldView,'personId')} === ${person}
      && ${v(target,'credentialId')} === null && ${v(target,'confirmationCode')} === null && ${v(target,'assignmentRevision')} === null
      && ${target}.child('displayName').isString() && ${name}.matches(/^[ 　]*([^ 　][ 　]*){1,6}$/)
      && ${v(row,'active')} === true && ${v(row,'seatId')} === ${seat} && ${v(row,'displayName')} === ${name}
      && ${v(row,'rosterOrder')} === ${v(priorRow,'rosterOrder')} && ${v(row,'groupId')} === null && ${v(row,'allocationRevision')} === null && ${v(row,'revision')} === ${next}
      && ${v(projection,'personId')} === ${person} && ${v(projection,'active')} === true
      && ${v(projection,'seatId')} === ${seat} && ${v(projection,'displayName')} === ${name} && ${v(projection,'revision')} === ${next}
      && ${['credentialRef','currentCycle','credentialVersion','eligible'].map(field=>v(projection,field)+' === '+v(oldProjection,field)).join(' && ')}
      && (${rename} || (${name} === ${v(priorRow,'displayName')} && ${seat} !== ${oldSeat} && (${clear} || ${move} || ${swap}))))`;
  }

  /** 削除は変更対象の旧席だけ、追加・置換は変更先だけに許可する。 */
  function reviseSeatWrite(post) {
    const {op}=refs(post);
    const previous=child(op+".child('targets')",v('data','personId'));
    const target=child(op+".child('targets')",v('newData','personId'));
    return `((${isRevision(op)} || (${v(op,'kind')} === 'groupChange' && ${v(op,'group/action')} !== 'unlockGroup')) && ${gate(post,'assign')} &&
      (newData.exists() ? (${target}.exists() && ${v(target,'seatId')} === $seatId)
      : (data.exists() && ${previous}.exists() && ${v(previous,'oldSeatId')} === $seatId && ${v(previous,'seatId')} !== $seatId)))`;
  }

  /** 空白だけの理由を拒否する。Rulesの文字列置換でUnicode空白も除去する。 */
  function nonblank(value) {
    const whitespace=[' ','\t','\n','\r','\v','\f','\u00a0','\u1680',...Array.from({length:11},(_,i)=>String.fromCharCode(0x2000+i)),
      '\u2028','\u2029','\u202f','\u205f','\u3000','\ufeff'];
    const literal=character=>JSON.stringify(character).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
    return `${value}${whitespace.map(character=>'.replace('+literal(character)+', "")').join('')}.length > 0`;
  }

  /** グループの全所属を最終メンバーの証跡と各行の前行照合で検査する。 */
  function groupCommon(post) {
    const {event,op,id}=refs(post), g=op+".child('group')", groupId=v(g,'groupId'), action=v(g,'action');
    const info=child(prior+".child('groupInfo')",groupId), count=v(info,'count');
    const oldState=child(prior+".child('groupStates')",groupId), state=child(event+".child('groupStates')",groupId);
    const source=child(prior+".child('operations')",v(g,'referenceOperationId'));
    const lastPerson=child(info+".child('members')","'m'+("+count+"-1)")+'.val()';
    const sourceType=v(source,'group/action');
    const sameSource=`(${v(g,'referenceOperationId')} === ${v(prior,'commit/operationId')} && ${v(source,'kind')} === 'groupChange'
      && ${v(source,'group/groupId')} === ${groupId} && ${v(source,'resultRevision')} === ${oldCommit}
      && ${v(source,'sourceControlRevision')} === ${v(root,'control/controlRevision')}
      && ${v(source,'sourceLayoutGeneration')} === ${v(head,'generation')} && ${v(source,'sourceLayoutRevision')} === ${v(head,'revision')})`;
    const retained=`${v(g,'manualReason')} === ${v(oldState,'manualReason')}`;
    const split=`(${action} === 'splitGroup' && ${v(g,'fixed')} === true && ${nonblank(v(g,'manualReason'))}
      && ${v(g,'referenceOperationId')} === '')`;
    const unlock=`(${action} === 'unlockGroup' && ${v(oldState,'fixed')} === true && ${v(g,'fixed')} === false && ${retained}
      && ${v(g,'referenceOperationId')} === '')`;
    const allocate=`(${action} === 'allocateGroup' && ${count} <= 10 && ${v(oldState,'fixed')} === false && ${v(g,'fixed')} === false
      && ${retained} && ${v(g,'referenceOperationId')} === '')`;
    const reallocate=`(${action} === 'reallocateGroup' && ${count} <= 10 && ${v(oldState,'fixed')} === false && ${v(g,'fixed')} === false
      && ${retained} && ${sameSource} && ${sourceType} === 'unlockGroup')`;
    const undo=`(${action} === 'undoReallocation' && ${v(oldState,'fixed')} === false && ${v(g,'fixed')} === true
      && ${retained} && ${sameSource} && ${sourceType} === 'reallocateGroup')`;
    return `(${v(op,'kind')} === 'groupChange' && ${groupId}.matches(${uuid}) && ${count} > 0 && ${count} % 1 === 0
      && ${oldState}.exists() && ${v(g,'oldFixed')} === ${v(oldState,'fixed')} && ${v(g,'oldReason')} === ${v(oldState,'manualReason')}
      && ${g}.child('manualReason').isString() && ${v(g,'manualReason')}.length <= 200
      && ${child(op+".child('targets')",lastPerson)}.exists()
      && ${v(state,'fixed')} === ${v(g,'fixed')} && ${v(state,'manualReason')} === ${v(g,'manualReason')}
      && ${v(state,'revision')} === ${next} && ${v(state,'lastOperationId')} === ${id} && ${v(state,'lastAction')} === ${action}
      && (${split} || ${unlock} || ${allocate} || ${reallocate} || ${undo}))`;
  }

  /** 同一区画・同一列の隣接セルを検証する。 */
  function adjacent(seat,previousSeat) {
    const generation=child(root+".child('generations')",v(head,'generation'));
    const slot=id=>{const index=child(generation+".child('ids')",id);return child(child(generation+".child('parts')",v(index,'part'))+".child('slots')",v(index,'slot'));};
    const current=slot(seat),previous=slot(previousSeat),section=child(generation+".child('sections')",v(current,'sectionId'));
    const step=`(${v(section,'seatOrder')} === 'forward' ? 1 : -1)`;
    return `(${v(current,'sectionId')} === ${v(previous,'sectionId')} && ${v(current,'lineId')} === ${v(previous,'lineId')}
      && (${v(section,'axis')} === 'horizontal' ?
        (${v(current,'row')} === ${v(previous,'row')} && ${v(current,'column')} === ${v(previous,'column')}+${step}) :
        (${v(current,'column')} === ${v(previous,'column')} && ${v(current,'row')} === ${v(previous,'row')}+${step})))`;
  }

  /** 各メンバーの席・版・受付投影と直前履歴を検証して部分確定を拒否する。 */
  function groupMember(post,personKey) {
    const {event,op,target,person,seat,row,priorRow,reverse,view,priorReverse,projection,priorTicket}=refs(post,personKey);
    const g=op+".child('group')",gid=v(g,'groupId'),action=v(g,'action'),index=v(target,'memberIndex');
    const info=child(prior+".child('groupInfo')",gid),oldSeat=v(target,'oldSeatId'),name=v(target,'displayName');
    const previousPerson=child(info+".child('members')","'m'+("+index+"-1)")+'.val()';
    const previousTarget=child(op+".child('targets')",previousPerson);
    const oldReverse=child(prior+".child('seats')",oldSeat);
    const nextOldReverse=child(event+".child('seats')",oldSeat),nextOldView=child(event+".child('view')",oldSeat);
    const source=child(prior+".child('operations')",v(g,'referenceOperationId'));
    const old=child(source+".child('targets')",person);
    const auto=`(${action} === 'allocateGroup' || ${action} === 'reallocateGroup')`;
    const oldState=child(prior+".child('groupStates')",gid);
    const unlocking=`${action} === 'unlockGroup'`;
    const allocationRev=`(${oldSeat} === 'none' ? 0 : (${priorRow}.child('allocationRevision').exists() ? ${v(priorRow,'allocationRevision')} : ${v(priorRow,'revision')})+(${v(oldState,'lastAction')} === 'unlockGroup' ? 1 : 0))`;
    const dest=`(${seat}.matches(${uuid}) && ${confirmedSeat(seat,false)} && (!${auto} || ${confirmedSeat(seat)})
      && (!${priorReverse}.exists() || ${child(op+".child('targets')",v(priorReverse,'personId'))}.exists())
      && ${v(reverse,'personId')} === ${person} && ${v(reverse,'revision')} === ${next}
      && ${v(view,'personId')} === ${person} && ${v(view,'displayName')} === ${name} && ${v(view,'revision')} === ${next})`;
    return `(${v(op,'kind')} === 'groupChange' && ${person}.matches(${uuid}) && ${index} >= 0 && ${index} % 1 === 0 && ${index} < ${v(info,'count')}
      && ${child(info+".child('members')","'m'+ "+index)}.val() === ${person} && (${index} === 0 || ${previousTarget}.exists())
      && ${v(priorRow,'active')} === true && ${v(priorRow,'groupId')} === ${gid} && !${priorTicket}.exists()
      && ${v(target,'credentialId')} === null && ${v(target,'confirmationCode')} === null && ${v(target,'assignmentRevision')} === null
      && ${v(priorRow,'seatId')} === ${oldSeat} && ${v(priorRow,'displayName')} === ${name}
      && (${oldSeat} === 'none' || ${v(oldReverse,'personId')} === ${person})
      && ${v(target,'oldAllocationRevision')} === ${allocationRev}
      && (${seat} === 'none' ? (${action} === 'unlockGroup' || ${action} === 'undoReallocation') && ${v(target,'allocationRevision')} === 0
        : (${unlocking} || ${dest}) && ${v(target,'allocationRevision')} === (${action} === 'undoReallocation' && ${allocationRev} < ${v(old,'oldAllocationRevision')} ? ${v(old,'oldAllocationRevision')} : ${allocationRev})+1)
      && (${oldSeat} === 'none' || ${oldSeat} === ${seat} || (${v(nextOldReverse,'personId')} !== ${person} && ${v(nextOldView,'personId')} !== ${person}))
      && (${action} !== 'unlockGroup' || ${seat} === ${oldSeat}) && (${action} !== 'allocateGroup' || ${oldSeat} === 'none')
      && (${action} !== 'undoReallocation' || (${seat} === ${v(old,'oldSeatId')} && ${oldSeat} === ${v(old,'seatId')}))
      && (!${auto} || ${index} === 0 || ${adjacent(seat,v(previousTarget,'seatId'))})
      && ${v(row,'active')} === true && ${v(row,'groupId')} === ${gid} && ${v(row,'seatId')} === ${seat}
      && ${v(row,'displayName')} === ${name} && ${v(row,'rosterOrder')} === ${v(priorRow,'rosterOrder')}
      && (${unlocking} ? (${v(row,'revision')} === ${v(priorRow,'revision')} && ${v(row,'allocationRevision')} === ${v(priorRow,'allocationRevision')})
        : (${v(row,'revision')} === ${next} && ${v(row,'allocationRevision')} === ${v(target,'allocationRevision')} && ${reception(post,false,personKey)})))`;
  }

  /** 初回発券は現在割当と未使用資格・コードを一体検査する。 */
  function issue(post, targetPerson) {
    const {event,op,target,person,seat,priorRow,priorReverse,ticket,priorTicket,credentialId,code} = refs(post,targetPerson);
    const credential = child(event + ".child('credentials')",credentialId);
    const reservation = child(event + ".child('codes')",code);
    const scoped = node => `(${v(node,'environmentId')} === $environmentId && ${v(node,'performanceId')} === $performanceId)`;
    return `(${targetCommon(post,targetPerson)} && ${v(op,'kind')} === '${targetPerson ? 'issueBatch' : 'issueInitial'}'
      && ${v(target,'memberIndex')} === null && ${v(target,'oldSeatId')} === null && ${v(target,'displayName')} === null && ${v(priorRow,'seatId')} === ${seat} && ${v(priorReverse,'personId')} === ${person}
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
      && (${v(op,'kind')} === 'assignBatch' || ${v(op,'kind')} === 'issueBatch' || (${isRevision(op)} && ${op}.child('reason').isString() && ${v(op,'reason')}.length <= 500) || ${groupCommon(p)}))`;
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
    ['personId','seatId','credentialId','confirmationCode','assignmentRevision','targets','reason','group']);
  opRecord.targets = { '.validate':'newData.hasChildren()', $personId: {
    '.validate': `newData.hasChildren(['seatId']) && (${assign(proofPost,'$personId')} || ${issue(proofPost,'$personId')} || ${revise(proofPost,'$personId')} || ${groupMember(proofPost,'$personId')})`,
    seatId: {'.validate':true}, memberIndex:{'.validate':true}, oldAllocationRevision:{'.validate':true}, allocationRevision:{'.validate':true}, oldSeatId:{'.validate':true}, displayName:{'.validate':true}, credentialId:{'.validate':true}, confirmationCode:{'.validate':true}, assignmentRevision:{'.validate':true},
    $other:{'.validate':false},
  }};
  const seatRecord=record(['personId','revision'],`!data.exists() && ${targetMatch(post,v('newData','personId'),'seatId','$seatId')} && ${gate(post,'assign')}`);
  const viewRecord=record(['personId','displayName','revision'],`!data.exists() && ${targetMatch(post,v('newData','personId'),'seatId','$seatId')} && ${gate(post,'assign')}`);
  for(const item of [seatRecord,viewRecord])item['.write']='('+item['.write']+') || '+reviseSeatWrite(post);
  const groupFields=['groupId','action','fixed','manualReason','oldFixed','oldReason','referenceOperationId'];
  opRecord.group={'.validate':`newData.hasChildren(${JSON.stringify(groupFields)})`,...Object.fromEntries(groupFields.map(key=>[key,{'.validate':true}])),$other:{'.validate':false}};
  const scope = ['environmentId','performanceId'];
  return {
    commitWrite: either(rootPost),
    markerWrite: gate(post),
    personWrite: `(${person} === $personId || ${refs(post,'$personId').target}.exists()) && ${gate(post,'assign')} && ${v(refs(post).op,'group/action')} !== 'unlockGroup'`,
    event: {
      operations: { $operationId: opRecord },
      groupInfo: {'.read':manager},
      groupStates: {'.read':manager,$groupId:record(['fixed','manualReason','revision','lastOperationId','lastAction'],
        `${gate(post)} && ${v(refs(post).op,'kind')} === 'groupChange' && ${v(refs(post).op,'group/groupId')} === $groupId`) },
      seats: { $seatId: seatRecord },
      view: { $seatId: viewRecord },
      tickets: { $personId: record([...scope,'attendeeId','revision','cycle','cycleClosed','credentialVersion','activeCredentialId',
        'confirmationCode','issued','sent','hasIssuedHistory','hasSentHistory'],`!data.exists() && (${person} === $personId || ${refs(post,'$personId').target}.exists()) && ${gate(post,'issue')}`) },
      credentials: { $credentialId: record([...scope,'attendeeId','credentialId','confirmationCode','cycle','credentialVersion','active','revision'],
        `!data.exists() && ${targetMatch(post,v('newData','attendeeId'),'credentialId','$credentialId')} && ${gate(post,'issue')}`) },
      codes: { $code: record([...scope,'confirmationCode','credentialId','active','revision'],
        `!data.exists() && ${targetMatch(post,v(child(refs(post).event + ".child('credentials')",v('newData','credentialId')),'attendeeId'),'confirmationCode','$code')} && ${gate(post,'issue')}`) },
    },
    reception: { $row: record(['personId','active','seatId','displayName','credentialRef','currentCycle','credentialVersion','eligible','revision'],
      `$row === 'i-'+${v('newData','personId')} && (${person} === ${v('newData','personId')} || ${refs(post,v('newData','personId')).target}.exists()) && ${gate(post)} && ${v(refs(post).op,'group/action')} !== 'unlockGroup'`) },
  };
}

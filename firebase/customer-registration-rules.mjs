// 個別登録の全来場者・購入者・名簿順を一つの確定に制限する。

/** RTDB内の特定フィールドへの参照式を作る。 */
const val = (node, key) => node + ".child('" + key + "').val()";
const child = (node, key) => node + ".child(" + key + ")";
const uuid = '/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/';

/** 名簿と購入者の一体保存規則を生成する。 */
export function customerRegistrationRules({ root, manager }) {
  const priorEvent = root + ".child('event')";
  const priorCustomer = root + ".child('customer')";
  const oldRevision = val(priorEvent, 'commit/revision');
  const oldCount = val(priorEvent, 'roster/count');
  const oldCustomerRevision = '(' + priorCustomer + ".child('head').exists() ? " + val(priorCustomer, 'head/revision') + ' : 0)';
  const actor = val(root + ".child('devices').child(auth.uid)", 'humanUid');
  const next = '(' + oldRevision + '+1)', customerRevision = '(' + oldCustomerRevision + '+1)';

  /** 更新後の共通ルートから同じ登録操作を参照する。 */
  function refs(post) {
    const event = post + ".child('event')", customer = post + ".child('customer')";
    const id = val(event, 'commit/operationId');
    return { event, customer, id, op: child(customer + ".child('operations')", id) };
  }

  /** 各条件を一体確定の検査式へまとめる。 */
  const all = (conditions) => '(' + conditions.join(' && ') + ')';
  /** 指定した子の値を照合する。 */
  const equals = (node, key, expected) => val(node, key) + ' === ' + expected;
  /** 未登録であることを検査する。 */
  const absent = (node) => '!' + node + '.exists()';

  /** 共通版と名簿の最終行を照合する。各行の直前の行も別途検査する。 */
  function atomic(post) {
    const { event, customer, id, op } = refs(post);
    const count = val(op, 'rowCount'), end = '(' + oldCount + '+' + count + ')';
    return all([
      manager, priorEvent + '.exists()', op + '.exists()', equals(root, 'control/state', "'preparing'"),
      id + '.matches(' + uuid + ')', absent(child(priorCustomer + ".child('operations')", id)),
      absent(child(event + ".child('operations')",id)),
      equals(op, 'kind', "'register'"), equals(op, 'source', "'individual'"),
      count + ' >= 1', count + ' % 1 === 0', end + ' <= 9007199254740991',
      equals(op, 'expectedCommitRevision', oldRevision), equals(op, 'expectedCustomerRevision', oldCustomerRevision),
      equals(op, 'expectedControlRevision', val(root,'control/controlRevision')), equals(op,'expectedRosterCount',oldCount),
      equals(op,'resultRevision',next), equals(op,'customerRevision',customerRevision),
      equals(op,'actorUid',actor), equals(op,'deviceUid','auth.uid'), equals(op,'committedAt','now'),
      val(op,'inputDigest') + '.matches(/^[0-9a-f]{64}$/)',
      equals(event,'commit/revision',next), equals(event,'reception/0000000000',next),
      equals(event,'roster/count',end), child(event + ".child('roster/byOrder')", "'n'+(" + end + '-1)') + '.exists()',
      equals(customer,'schemaVersion','1'), equals(customer,'head/revision',customerRevision), equals(customer,'head/operationId',id),
    ]);
  }

  /** 新しい業務コミットが必須なので、共通検査を行ごとに繰り返さない。 */
  function operationGate(post) {
    const { event, id, op } = refs(post);
    return all([priorEvent + '.exists()', equals(event,'commit/revision',next),
      op + '.exists()', absent(child(priorCustomer + ".child('operations')",id)), absent(child(event + ".child('operations')",id))]);
  }

  /** 操作に含まれる来場者か確認する。各証跡自身の検査で全参照を照合する。 */
  function rowGate(post, person) {
    return child(refs(post).op + ".child('rows')",person) + '.exists()';
  }

  /** 操作に含まれる購入者か確認する。 */
  function buyerGate(post, buyer) {
    return child(refs(post).op + ".child('buyers')",buyer) + '.exists()';
  }

  /** 購入者版と一件以上の新規来場者との対応を検査する。 */
  function buyerAtomic(post, buyer) {
    const { customer, id, op } = refs(post);
    const proof = child(op + ".child('buyers')", buyer);
    const purchaser = child(customer + ".child('buyers')", buyer);
    const oldBuyer = child(priorCustomer + ".child('buyers')", buyer);
    const expected = val(proof,'expectedRevision'), membership = val(proof,'expectedMembershipRevision');
    const anchor = val(proof,'personId');
    const newBuyer = all([expected + ' === 0', membership + ' === 0', absent(oldBuyer)]);
    const existingBuyer = all([oldBuyer + '.exists()', expected + ' === ' + val(oldBuyer,'revision'),
      membership + ' === ' + val(oldBuyer,'membershipRevision'), equals(oldBuyer,'name',val(purchaser,'name'))]);
    return all([
      buyer + '.matches(' + uuid + ')', anchor + '.matches(' + uuid + ')',
      equals(child(op + ".child('rows')",anchor),'buyerId',buyer),
      '(' + newBuyer + ' || ' + existingBuyer + ')',
      equals(purchaser,'revision',customerRevision), equals(purchaser,'membershipRevision','(' + membership + '+1)'),
      equals(purchaser,'operationId',id),
    ]);
  }

  /** 一行の正逆参照と連続した名簿順を検査する。 */
  function rowAtomic(post, person) {
    const { event, customer, op } = refs(post);
    const proof = child(op + ".child('rows')",person), buyer = val(proof,'buyerId'), order = val(proof,'rosterOrder');
    const row = child(event + ".child('people')",person), profile = child(event + ".child('profiles')",person);
    const orders = event + ".child('roster/byOrder')";
    return all([
      person + '.matches(' + uuid + ')', buyer + '.matches(' + uuid + ')', buyerGate(post,buyer),
      order + ' >= ' + oldCount, order + ' < (' + oldCount + '+' + val(op,'rowCount') + ')', order + ' % 1 === 0',
      absent(child(priorEvent + ".child('people')",person)), absent(child(priorEvent + ".child('profiles')",person)),
      absent(child(priorEvent + ".child('roster/byOrder')","'n'+" + order)),
      absent(child(priorCustomer + ".child('personBuyers')",person)),
      absent(child(child(priorCustomer + ".child('buyerMembers')",buyer),person)),
      child(orders,"'n'+" + order) + '.val() === ' + person,
      '(' + order + ' === ' + oldCount + ' || ' + child(orders,"'n'+(" + order + '-1)') + '.exists())',
      equals(row,'active','true'), equals(row,'seatId',"'none'"), equals(row,'rosterOrder',order),
      equals(row,'groupId','null'), equals(row,'allocationRevision','null'), equals(row,'revision',next), equals(profile,'paid','false'), equals(profile,'revision',next),
      equals(profile,'name',val(child(customer + ".child('buyers')",buyer),'name')),
      equals(profile,'displayName',val(row,'displayName')),
      child(customer + ".child('personBuyers')",person) + '.val() === ' + buyer,
      child(child(customer + ".child('buyerMembers')",buyer),person) + '.val() === true',
    ]);
  }

  /** 固定レコード構造と同一操作の書込みを制限する。 */
  function proofRecord(fields, validate) {
    return { '.validate': 'newData.hasChildren(' + JSON.stringify(fields) + ') && ' + validate,
      ...Object.fromEntries(fields.map(key => [key, { '.validate': true }])), $other: { '.validate': false } };
  }

  /** 親の書込み権限を付与し、子の検査も維持する。 */
  function record(fields, post, expected) {
    return { '.read': manager, '.write': all(['newData.exists()',expected,operationGate(post)]),
      ...proofRecord(fields,priorEvent + '.exists()') };
  }

  const post = 'newData.parent().parent().parent()';
  const leaf = 'newData.parent().parent().parent().parent()';
  const proofPost = 'newData.parent().parent().parent().parent().parent()';
  const rootPost = 'newData.parent().parent()';
  const rowCheck = all(['!data.exists()',rowGate(post,'$personId')]);
  const personRecord = record(['active','seatId','displayName','revision','rosterOrder'],post,rowCheck);
  const profile = record(['name','displayName','paid','revision'],post,rowCheck);
  const buyerRecord = record(['name','revision','membershipRevision','operationId'],post,buyerGate(post,'$buyerId'));
  const name = { '.validate': "newData.isString() && newData.val().length > 0 && newData.val().length <= 50 && newData.val().matches(/^[^ 　](.*[^ 　])?$/)" };
  const label = { '.validate': "newData.isString() && newData.val().matches(/^[ 　]*([^ 　][ 　]*){1,6}$/)" };
  personRecord.displayName = label;
  personRecord.groupId={'.validate':`newData.val().matches(${uuid})`};
  personRecord.allocationRevision={'.validate': 'newData.isNumber() && newData.val() >= 0 && newData.val() % 1 === 0'};
  profile.displayName = label;
  profile.name = name;
  buyerRecord.name = name;
  const op = record(['kind','source','rowCount','rows','buyers','expectedCommitRevision','expectedCustomerRevision','expectedControlRevision',
    'expectedRosterCount','resultRevision','customerRevision','actorUid','deviceUid','committedAt','inputDigest'],
    post,all(['!data.exists()','$operationId === ' + refs(post).id]));
  op.rows = { $personId: proofRecord(['buyerId','rosterOrder'],rowAtomic(proofPost,'$personId')) };
  op.buyers = { $buyerId: proofRecord(['personId','expectedRevision','expectedMembershipRevision'],
    buyerAtomic(proofPost,'$buyerId')) };

  return {
    customer: {
      schemaVersion: { '.read': manager, '.write': operationGate(rootPost), '.validate': 'newData.val() === 1' },
      head: record(['revision','operationId'],rootPost,'true'),
      buyers: { $buyerId: buyerRecord },
      personBuyers: { $personId: { '.read': manager,
        '.write': all(['!data.exists()','newData.exists()',operationGate(post),rowGate(post,'$personId')]),
        '.validate': priorEvent + '.exists()' } },
      buyerMembers: { $buyerId: { $personId: { '.read': manager,
        '.write': all(['!data.exists()','newData.exists()',operationGate(leaf),rowGate(leaf,'$personId'),
          '$buyerId === ' + val(child(refs(leaf).op + ".child('rows')",'$personId'),'buyerId')]),
        '.validate': priorEvent + '.exists()' } } },
      operations: { $operationId: op },
      $other: { '.validate': false },
    },
    event: { people: { $personId: personRecord }, profiles: { $personId: profile } },
    commitWrite: atomic(rootPost),
    countWrite: operationGate(post),
    markerWrite: operationGate(post),
    orderWrite: all(['!data.exists()','newData.exists()',operationGate(leaf),rowGate(leaf,'newData.val()'),
      "$order === 'n'+" + val(child(refs(leaf).op + ".child('rows')",'newData.val()'),'rosterOrder')]),
  };
}

// 個別登録の新規来場者と購入者・正逆参照・名簿順を、一回の確定に制限する。

/** RTDB内の特定フィールドへの参照式を作る。 */
const val = (node, key) => `${node}.child('${key}').val()`;
const uuid = '/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/';

/** 新しい名簿・購入者の一体保存規則を生成する。 */
export function customerRegistrationRules({ root, manager }) {
  const priorEvent = `${root}.child('event')`;
  const priorCustomer = `${root}.child('customer')`;
  const oldRevision = val(priorEvent, 'commit/revision');
  const oldCount = val(priorEvent, 'roster/count');
  const oldCustomerRevision = `(${priorCustomer}.child('head').exists() ? ${val(priorCustomer, 'head/revision')} : 0)`;
  const actor = val(`${root}.child('devices').child(auth.uid)`, 'humanUid');

  /** 更新後の共通ルートにある、同じ登録操作を参照する。 */
  function refs(post) {
    const event = `${post}.child('event')`, customer = `${post}.child('customer')`;
    const id = val(event, 'commit/operationId');
    const op = `${customer}.child('operations').child(${id})`;
    return { event, customer, id, op, person: val(op, 'personId'), buyer: val(op, 'buyerId') };
  }

  /** 片側の保存だけでは成立しないように、前後の版と全必須レコードを照合する。 */
  function atomic(post) {
    const { event, customer, id, op, person, buyer } = refs(post);
    const row = `${event}.child('people').child(${person})`;
    const profile = `${event}.child('profiles').child(${person})`;
    const purchaser = `${customer}.child('buyers').child(${buyer})`;
    const oldBuyer = `${priorCustomer}.child('buyers').child(${buyer})`;
    const expectedBuyer = val(op, 'expectedBuyerRevision');
    const expectedMembership = val(op, 'expectedMembershipRevision');
    const next = `(${oldRevision}+1)`;
    const customerRevision = `(${oldCustomerRevision}+1)`;
    const same = (node, k, expected) => `${val(node,k)} === ${expected}`;

    return `(${manager} && ${priorEvent}.exists() && ${op}.exists()
      && ${val(root,'control/state')} === 'preparing'
      && ${id}.matches(${uuid}) && ${person}.matches(${uuid}) && ${buyer}.matches(${uuid})
      && !${priorCustomer}.child('operations').child(${id}).exists()
      && !${priorEvent}.child('people').child(${person}).exists()
      && !${priorEvent}.child('profiles').child(${person}).exists()
      && ((${expectedBuyer} === 0 && ${expectedMembership} === 0 && !${oldBuyer}.exists())
        || (${oldBuyer}.exists() && ${expectedBuyer} === ${val(oldBuyer,'revision')}
          && ${expectedMembership} === ${val(oldBuyer,'membershipRevision')}
          && ${val(oldBuyer,'name')} === ${val(purchaser,'name')}))
      && !${priorCustomer}.child('personBuyers').child(${person}).exists()
      && !${priorCustomer}.child('buyerMembers').child(${buyer}).child(${person}).exists()
      && !${priorEvent}.child('roster/byOrder').child('n'+${oldCount}).exists()
      && ${same(op,'kind',"'register'")} && ${same(op,'source',"'individual'")}
      && ${same(op,'expectedCommitRevision',oldRevision)} && ${same(op,'expectedCustomerRevision',oldCustomerRevision)}
      && ${same(op,'expectedControlRevision',val(root,'control/controlRevision'))} && ${same(op,'expectedRosterCount',oldCount)}
      && ${same(op,'resultRevision',next)} && ${same(op,'customerRevision',customerRevision)}
      && ${same(op,'actorUid',actor)} && ${same(op,'deviceUid','auth.uid')} && ${same(op,'committedAt','now')}
      && ${val(op,'inputDigest')}.matches(/^[0-9a-f]{64}$/)
      && ${same(event,'commit/revision',next)} && ${same(event,'reception/0000000000',next)}
      && ${same(event,'roster/count',oldCount+'+1')}
      && ${event}.child('roster/byOrder').child('n'+${oldCount}).val() === ${person}
      && ${same(customer,'schemaVersion','1')} && ${same(customer,'head/revision',customerRevision)} && ${same(customer,'head/operationId',id)}
      && ${same(row,'active','true')} && ${same(row,'seatId',"'none'")} && ${same(row,'rosterOrder',oldCount)}
      && ${same(row,'groupId','null')} && ${same(row,'revision',next)}
      && ${same(profile,'paid','false')} && ${same(profile,'revision',next)}
      && ${same(profile,'name',val(purchaser,'name'))}
      && ${same(profile,'displayName',val(row,'displayName'))}
      && ${same(purchaser,'revision',customerRevision)} && ${same(purchaser,'membershipRevision',`(${expectedMembership}+1)`)}
      && ${same(purchaser,'operationId',id)}
      && ${customer}.child('personBuyers').child(${person}).val() === ${buyer}
      && ${customer}.child('buyerMembers').child(${buyer}).child(${person}).val() === true)`;
  }

  /** 固定のレコード構造と、同じ操作以外の書込みを拒否する。 */
  function record(fields, post, expected) {
    return { '.read': manager, '.write': `newData.exists() && (${expected}) && ${atomic(post)}`,
      '.validate': `${priorEvent}.exists() && newData.hasChildren(${JSON.stringify(fields)})`,
      ...Object.fromEntries(fields.map(key => [key, { '.validate': true }])), $other: { '.validate': false } };
  }

  const post = 'newData.parent().parent().parent()';
  const leaf = 'newData.parent().parent().parent().parent()';
  const rootPost = 'newData.parent().parent()';
  const { person, buyer, id } = refs(post);
  const personRecord = record(['active','seatId','displayName','revision','rosterOrder'], post, `!data.exists() && $personId === ${person}`);
  const profile = record(['name','displayName','paid','revision'], post, `!data.exists() && $personId === ${person}`);
  const buyerRecord = record(['name','revision','membershipRevision','operationId'], post, `$buyerId === ${buyer}`);
  const name = { '.validate': "newData.isString() && newData.val().length > 0 && newData.val().length <= 50 && newData.val().matches(/^[^ 　](.*[^ 　])?$/)" };
  const label = { '.validate': "newData.isString() && newData.val().matches(/^[ 　]*([^ 　][ 　]*){1,6}$/)" };
  personRecord.displayName = label;
  profile.displayName = label;
  profile.name = name;
  buyerRecord.name = name;

  return {
    customer: {
      schemaVersion: { '.read': manager, '.write': atomic(rootPost), '.validate': 'newData.val() === 1' },
      head: record(['revision','operationId'], rootPost, 'true'),
      buyers: { $buyerId: buyerRecord },
      personBuyers: { $personId: { '.read': manager, '.write': `!data.exists() && newData.exists() && $personId === ${person} && ${atomic(post)}`, '.validate': `${priorEvent}.exists()` } },
      buyerMembers: { $buyerId: { $personId: { '.read': manager, '.write': `!data.exists() && newData.exists() && $buyerId === ${refs(leaf).buyer} && $personId === ${refs(leaf).person} && ${atomic(leaf)}`, '.validate': `${priorEvent}.exists()` } } },
      operations: { $operationId: record(['kind','source','personId','buyerId','expectedCommitRevision','expectedCustomerRevision','expectedControlRevision','expectedRosterCount','expectedBuyerRevision','expectedMembershipRevision','resultRevision','customerRevision','actorUid','deviceUid','committedAt','inputDigest'], post, `!data.exists() && $operationId === ${id}`) },
      $other: { '.validate': false },
    },
    event: {
      people: { $personId: personRecord }, profiles: { $personId: profile },
    },
    commitWrite: atomic(rootPost),
    countWrite: atomic(post),
    markerWrite: atomic(post),
    orderWrite: `!data.exists() && newData.exists() && $order === 'n'+${oldCount} && ${atomic(leaf)}`,
  };
}

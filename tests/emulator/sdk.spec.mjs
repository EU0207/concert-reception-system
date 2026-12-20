// ローカルAuth・RTDBへ通常SDKを接続し、端末認可と業務基盤の結合を確認する。

import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createPerformanceCalendar } from '../../src/domain/authorization/performance-calendar.ts';

const project = 'demo-concert-reception-product';
const performanceId = '00000000-0000-4000-8000-000000000002';

/** 初回確定と照会を、途中までサーバーに保存されたケースでも通常SDKで確認する。 */
async function verifyInitialSeatPublication(page, interrupted) {
  const f = await signedIn(page, undefined, '/tests/emulator/device-management-fixture.html');
  const scope = { environmentId: f.environmentId, performanceId };
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner');
  const rootUrl = `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}`;
  const query = `ns=${project}-default-rtdb`;
  const response = await fetch(`${rootUrl}/control/calendar.json?${query}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify(createPerformanceCalendar(scope, '2099-10-10', 'UTC', 1)),
  });
  expect(response.status).toBe(200);

  const result = await page.evaluate(async ({ scope, identity, interrupted }) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const { linkFictionalGoogle, getFictionalDeviceDatabase, get, ref, set } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createLayout, createSection, numberInitial } = await import('/src/domain/seats/layout.ts');
    const { planSharedDraft } = await import('/src/domain/seats/shared-draft.ts');
    const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
    const { createSeatDeliveryStore } = await import('/src/storage/seat-operation-delivery.ts');
    const { createSeatOperationController, seatOperationDigest, withSeatOperationOwnership } = await import('/src/storage/seat-operation-controller.ts');
    const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
    await linkFictionalGoogle(window.testPrincipals, identity);
    const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
    await port.issueSession(Date.now() + 3600000);
    await port.initializePerformanceControl();
    await port.initializePerformanceBusiness(1);
    const actor = (await port.fetchCurrent()).snapshot;
    const binding = { ...scope, humanUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, storageEpoch: actor.device.storageEpoch };
    await ensureDeviceKey(binding, true);
    const operations = createSeatDraftStore(binding, () => {}), delivery = createSeatDeliveryStore(binding, () => {});
    const db = getFictionalDeviceDatabase(window.testPrincipals);
    const root = `environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const transport = port.sharedSeats.initialPublication.transport;
    const basis = await port.sharedSeats.initialPublication.basis(), operationId = crypto.randomUUID();
    const source = createSection(createLayout(scope), { name: '架空のホール', rows: 1, columns: 18, axis: 'horizontal',
      seatOrder: 'forward', lines: [{ name: 'A' }] }).after;
    const section = source.sections[0].section;
    const layout = numberInitial(source, section.sectionId, Object.fromEntries(section.cells.map((cell) => [cell.cellId, 'seat']))).after;
    const plan = planSharedDraft({ layout }, basis, operationId, {});
    const versions = { layoutRevision: 0, assignmentRevision: 0, ticketRevision: 0, attendeeRevision: 0,
      controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision };
    await operations.prepareSeatOperation({ draftId: crypto.randomUUID(), baseVersions: versions, layout }, 0,
      { operationId, kind: 'commit', expectedVersions: { ...versions, roleRevision: 1, deviceRevision: 1 },
        command: { ...scope, eventRevision: basis.eventRevision, sharedPlan: plan } });
    const before = (await get(ref(db, `${root}/head`))).val();
    // 作業案があっても、確定前は後続が参照できる席を返さない。
    const draftOnly = await port.sharedSeats.readConfirmedLayout();
    const expectedSeats = layout.sections.flatMap(model => model.seats.map(({ seatId, sectionId }) => ({ seatId, sectionId })));
    const incomplete = await Promise.allSettled([set(ref(db, `${root}/head`), { ...scope, schemaVersion: 2,
      revision: 1, viewRevision: 1, generation: operationId, operationId, publicationCheckId: operationId })]);
    const controller = createSeatOperationController({ scope: binding, operations, delivery,
      transport: { ...transport,
        /** 確定書込みの後に呼出し側が応答を受け取れなかった状態を再現する。 */
        async send(op) { await transport.send(op); throw Error('FICTIONAL_RESPONSE_LOST'); } },
      assertAuthorized() {}, withOwnership: withSeatOperationOwnership });
    let waiting, wrongInput, headAfterCheck;
    if (interrupted) {
      // 準備要求の最初だけが受理され、確定要求に到達する前に通信が途切れた状態を作る。
      const fixed = await operations.readPendingSeatOperation(operationId);
      await set(ref(db, `${root}/sharedDrafts/${operationId}/meta`), {
        ...scope, schemaVersion: 1, operationId, generation: operationId, humanUid: binding.humanUid, deviceUid: binding.deviceUid,
        baseLayoutGeneration: '', baseLayoutRevision: 0, sourceControlRevision: versions.controlRevision,
        calendarRevision: versions.calendarRevision, sourceEventRevision: basis.eventRevision,
        expectedSharedRevision: basis.expectedSharedRevision, sectionCount: 1, reasonCount: 0, imageCount: 0,
        hasEditReasons: false, hasImageBindings: false, inputDigest: await seatOperationDigest(fixed),
        draftDigest: fixed.draftDigest, roleRevision: 1, deviceRevision: 1,
      });
      wrongInput = await transport.lookup(fixed, '0'.repeat(64)).catch((error) => error.message);
      waiting = (await controller.run(operationId, 'check')).status;
      headAfterCheck = (await get(ref(db, `${root}/head`))).val();
    }
    const lost = await controller.run(operationId, interrupted ? 'retry' : 'send').catch((error) => error.message);
    const checked = await controller.run(operationId, 'check');
    window.confirmedSeatPort = port.sharedSeats;
    window.customerPort = port.customers;
    window.assignmentTicketPort = port.assignmentTickets;
    return { before, draftOnly, expectedSeats, incomplete: incomplete[0].status, lost, checked, operationId, waiting, wrongInput, headAfterCheck };
  }, { scope, identity: { sub: randomUUID(), email: f.person.email }, interrupted });
  expect(result).toMatchObject({ before: null, draftOnly: null, incomplete: 'rejected', lost: 'FICTIONAL_RESPONSE_LOST',
    checked: { status: 'confirmed', receipt: { kind: 'commit', resultRevision: 1, operationId: result.operationId } } });
  if (interrupted) expect(result).toMatchObject({ waiting: 'unknown', wrongInput: 'INITIAL_LAYOUT_STAGING_MISMATCH', headAfterCheck: null });
  const actual = await (await fetch(`${rootUrl}.json?${query}`, { headers: { authorization: 'Bearer owner' } })).json();
  expect(actual.head).toMatchObject({ revision: 1, viewRevision: 1, generation: result.operationId });
  expect(actual.publicationChecks[result.operationId]).toMatchObject({ phase: 'published', sourceEventRevision: 1 });
  expect(actual.operations[result.operationId]).toMatchObject({ kind: 'publishInitialLayout', resultRevision: 1 });
  expect(actual.sharedHead).toBeUndefined();
  expect(actual.event).toEqual({ commit: { revision: 1, operationId: 'initialize' }, roster: { count: 0 }, reception: { '0000000000': 1 } });

  return { rootUrl, query, actual, scope, expectedSeats: result.expectedSeats, settings: f.settings, deviceUid: f.deviceUid };
}

test('CUSTOMER230-S01 個別登録を一体確定し、同じIDを再送しても重複しない', async ({ page }) => {
  const { rootUrl, query, scope } = await verifyInitialSeatPublication(page, false);
  const result = await page.evaluate(async ({ scope }) => {
    const { getFictionalDeviceDatabase, ref, set, update, serverTimestamp } = await import('/tests/emulator/sdk-fixture.mjs');
    const database = getFictionalDeviceDatabase(window.testPrincipals);
    const root = `environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const port = window.customerPort;
    /** 一人分の入力と固定IDを作る。 */
    const input = () => ({ name: '架空太郎', operationId: crypto.randomUUID(),
      personId: crypto.randomUUID(), buyerId: crypto.randomUUID() });
    const basis = await port.basis();
    const first = input();
    const receipt = await port.register(first, basis);
    const retry = await port.register(first, basis);
    const staleInput = input();
    const stale = await port.register(staleInput, basis).then(() => 'allowed', () => 'denied');
    const unconfirmed = await port.check(staleInput.operationId);
    const confirmed = await port.check(first.operationId);
    const partial = await set(ref(database, `${root}/event/roster/count`), 10).then(() => 'allowed', () => 'denied');
    const second = input();
    const next = await port.register(second, await port.basis());
    const existingBuyer = await port.readBuyer(first.buyerId);
    const currentBasis = await port.basis();
    const third = { ...input(), buyerId: first.buyerId, existingBuyer };
    const wrongName = await port.register({ ...third, name: '別の氏名', operationId: crypto.randomUUID() }, currentBasis)
      .then(() => 'allowed', () => 'denied');
    await port.register(third, currentBasis);
    const staleMembership = await port.register({ ...input(), buyerId: first.buyerId, existingBuyer }, await port.basis())
      .then(() => 'allowed', () => 'denied');
    const batchBasis = await port.basis();
    const confirmedBuyer = await port.readBuyer(first.buyerId);
    const fourth = { ...input(), buyerId: first.buyerId, existingBuyer: confirmedBuyer };
    const fifth = { ...input(), buyerId: first.buyerId, existingBuyer: confirmedBuyer };
    const sixth = input();
    const batchId = crypto.randomUUID();
    const batch = await port.registerBatch(batchId, [fourth, fifth, sixth], batchBasis);
    const batchRetry = await port.retry(batchId);

    // 有効な末尾だけを直接送って先頭行を欠落させる試行を拒否する。
    const fresh = await port.basis(), omitted = input(), resultRevision = fresh.commitRevision + 1;
    const customerRevision = fresh.customerRevision + 1, order = fresh.rosterCount + 1;
    const bypassReceipt = { ...batch, rowCount: 2, rows: { [omitted.personId]: { buyerId: omitted.buyerId, rosterOrder: order } },
      buyers: { [omitted.buyerId]: { personId: omitted.personId, expectedRevision: 0, expectedMembershipRevision: 0 } },
      expectedCommitRevision: fresh.commitRevision, expectedCustomerRevision: fresh.customerRevision,
      expectedControlRevision: fresh.controlRevision, expectedRosterCount: fresh.rosterCount,
      resultRevision, customerRevision, committedAt: serverTimestamp() };
    const missingFirst = await update(ref(database, root), {
      'event/commit': { revision: resultRevision, operationId: omitted.operationId },
      'event/roster/count': order + 1,
      'event/reception/0000000000': resultRevision,
      [`event/roster/byOrder/n${order}`]: omitted.personId,
      [`event/people/${omitted.personId}`]: { active: true, seatId: 'none', displayName: omitted.name, rosterOrder: order, revision: resultRevision },
      [`event/profiles/${omitted.personId}`]: { name: omitted.name, displayName: omitted.name, paid: false, revision: resultRevision },
      'customer/schemaVersion': 1,
      'customer/head': { revision: customerRevision, operationId: omitted.operationId },
      [`customer/buyers/${omitted.buyerId}`]: { name: omitted.name, revision: customerRevision, membershipRevision: 1, operationId: omitted.operationId },
      [`customer/personBuyers/${omitted.personId}`]: omitted.buyerId,
      [`customer/buyerMembers/${omitted.buyerId}/${omitted.personId}`]: true,
      [`customer/operations/${omitted.operationId}`]: bypassReceipt,
    }).then(() => 'allowed', () => 'denied');
    return { first, second, third, fourth, fifth, sixth, receipt, retry, stale, partial, next,
      wrongName, staleMembership, batch, batchRetry, missingFirst, unconfirmed, confirmed };
  }, { scope });
  expect(result.retry).toEqual(result.receipt);
  expect(result.stale).toBe('denied');
  expect(result.unconfirmed).toEqual({ status: 'notFound' });
  expect(result.confirmed).toEqual({ status: 'confirmed', resultRevision: result.receipt.resultRevision,
    customerRevision: result.receipt.customerRevision });
  expect(result.partial).toBe('denied');
  expect(result.wrongName).toBe('denied');
  expect(result.staleMembership).toBe('denied');
  expect(result.batchRetry).toEqual(result.batch);
  expect(result.missingFirst).toBe('denied');
  const actual = await (await fetch(`${rootUrl}.json?${query}`, { headers: { authorization: 'Bearer owner' } })).json();
  const people = [result.first, result.second, result.third, result.fourth, result.fifth, result.sixth];
  expect(actual.event.roster).toEqual({ count: people.length, byOrder: Object.fromEntries(people.map((row,index) => ['n'+index,row.personId])) });
  expect(actual.customer.personBuyers).toEqual(Object.fromEntries(people.map(row => [row.personId,row.buyerId])));
  expect(actual.customer.buyerMembers[result.first.buyerId]).toEqual({ [result.first.personId]: true, [result.third.personId]: true,
    [result.fourth.personId]: true, [result.fifth.personId]: true });
  expect(actual.customer.buyers[result.first.buyerId]).toMatchObject({ membershipRevision: 3, name: '架空太郎' });
  expect(Object.keys(actual.customer.operations)).toHaveLength(4);
  expect(actual.event.people[result.first.personId]).toMatchObject({ active: true, seatId: 'none', rosterOrder: 0 });
  expect(actual.event.profiles[result.first.personId]).toMatchObject({ name: '架空太郎', paid: false });
});

test('CUSTOMER230-S02 500行単位の一括登録で1,000人の既存名簿順を保持する', async ({ page }) => {
  // 大量名簿を保持したまま他の試験を続けると、エミュレータのヒープへ影響する。
  test.skip(process.env.CUSTOMER_LOAD_TEST !== '1', '専用のエミュレータ実行で負荷を確認する');
  test.setTimeout(120_000);
  const businessReads = [];
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.endsWith('}') || !payload.includes('"a":"g"')) return;
      const request = JSON.parse(payload).d;
      const match = /\/(event|customer)\/(.+)$/.exec(request?.b?.p ?? '');
      if (request?.a === 'g' && match) businessReads.push(match[1] + '/' + match[2]);
    });
  });
  const { rootUrl, query } = await verifyInitialSeatPublication(page, false);
  businessReads.length = 0;
  const batches = await page.evaluate(async () => {
    const port = window.customerPort;
    const result = [];
    for (const count of [500,100,400]) {
      const basis = await port.basis();
      const rows = Array.from({ length: count }, () => ({
        name: '架空太郎', personId: crypto.randomUUID(), buyerId: crypto.randomUUID(),
      }));
      const receipt = await port.registerBatch(crypto.randomUUID(), rows, basis);
      result.push({ count, firstOrder: receipt.rows[rows[0].personId].rosterOrder,
        lastOrder: receipt.rows[rows.at(-1).personId].rosterOrder });
    }
    return result;
  });
  expect(batches).toEqual([
    { count: 500, firstOrder: 0, lastOrder: 499 },
    { count: 100, firstOrder: 500, lastOrder: 599 },
    { count: 400, firstOrder: 600, lastOrder: 999 },
  ]);
  const actual = await (await fetch(`${rootUrl}.json?${query}`, { headers: { authorization: 'Bearer owner' } })).json();
  expect(actual.event.roster.count).toBe(1000);
  expect(Object.keys(actual.event.people)).toHaveLength(1000);
  expect(Object.keys(actual.customer.personBuyers)).toHaveLength(1000);
  expect(Object.keys(actual.customer.operations)).toHaveLength(3);
  expect(businessReads.sort()).toEqual(Array.from({ length: 3 }, () =>
    ['event/commit/revision','event/roster/count','customer/head/revision']).flat().sort());
});

test('TICKET112-S01 確定座席から作った発券案を暗号化し、再読込み後も同じ操作IDと資格を復元する', async ({ page }) => {
  const { scope, settings, actual, deviceUid } = await verifyInitialSeatPublication(page, false);
  const operationId = randomUUID(), attendeeId = randomUUID();
  const ownerUid = actual.operations[actual.head.operationId].humanUid;
  const storageEpoch = actual.devices[deviceUid].storageEpoch;
  const binding = { ...scope, humanUid: ownerUid, deviceUid, storageEpoch };
  const first = await page.evaluate(async ({ binding, operationId, attendeeId }) => {
    const { prepareTicketCredential } = await import('/src/domain/seats/ticket-credential.ts');
    const { planTicketIssue } = await import('/src/domain/seats/ticket-issue.ts');
    const { createTicketIssueJournal } = await import('/src/storage/ticket-issue-journal.ts');
    const confirmed = await window.confirmedSeatPort.readConfirmedLayout();
    const seat = confirmed.sections[0].seats[0];
    const scope = { environmentId: binding.environmentId, performanceId: binding.performanceId };
    // 来場者と割当だけを架空入力にし、確定座席は通常SDKで取得したデータを使う。
    const candidate = prepareTicketCredential(scope, { ...scope, attendeeId, active: true },
      { ...scope, attendeeId, seatId: seat.seatId, fixed: false, revision: 1 }, confirmed);
    const plan = planTicketIssue(operationId, candidate, { commitRevision: 1, controlRevision: 1, state: 'preparing',
      ticket: null, credential: null, code: null }, { kind: 'initial' });
    const journal = createTicketIssueJournal(binding, () => {});
    await journal.save(plan);
    return plan;
  }, { binding, operationId, attendeeId });

  await page.reload();
  await page.waitForFunction(() => window.deviceFixtureReady === true);
  const restored = await page.evaluate(async ({ binding, operationId, settings }) => {
    const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const { createTicketIssueJournal } = await import('/src/storage/ticket-issue-journal.ts');
    const { createAuthorizationOperationJournal } = await import('/src/storage/authorization-operations.ts');
    const principals = createFirebasePrincipals(settings, 9291);
    const port = await createAuthorizationPort(principals, binding, { emulatorDatabasePort: 9100 });
    await port.fetchCurrent();
    const journal = createTicketIssueJournal(binding, () => {});
    const plan = await journal.read(operationId);
    const changed = { ...plan, expectedCommitRevision: 2 };
    const rejected = await journal.save(changed).catch(error => error.message);
    return { plan, rejected, leakedToAuthorization: (await createAuthorizationOperationJournal(binding).list(() => {})).includes(operationId) };
  }, { binding, operationId, settings });
  expect(restored).toEqual({ plan: first, rejected: 'OPERATION_ID_REUSED', leakedToAuthorization: false });
});

test('TICKET112-S03 確定名簿を席へ割当し、初回QR資格を一体確定する', async ({ page }) => {
  const { rootUrl, query, scope, expectedSeats, settings } = await verifyInitialSeatPublication(page, false);
  const result = await page.evaluate(async ({scope,seatId,secondSeatId}) => {
    const { getFictionalDeviceDatabase, ref, set, get, update, serverTimestamp } = await import('/tests/emulator/sdk-fixture.mjs');
    const db = getFictionalDeviceDatabase(window.testPrincipals);
    const root = `environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const customer = window.customerPort, port = window.assignmentTicketPort;
    const first = { name:'架空太郎', personId:crypto.randomUUID(), buyerId:crypto.randomUUID() };
    const second = { name:'架空花子', personId:crypto.randomUUID(), buyerId:crypto.randomUUID() };
    const registration = await customer.registerBatch(crypto.randomUUID(),[first,second],await customer.basis());
    const layout = await port.readConfirmedLayout();
    const unassigned = await port.issueInitial(crypto.randomUUID(),first.personId,seatId,layout).then(()=>'allowed',()=>'denied');
    const assignmentId = crypto.randomUUID();
    const assignment = await port.assignInitial(assignmentId,first.personId,seatId,layout);
    const assignmentAgain = await port.assignInitial(assignmentId,first.personId,seatId,layout);
    const assignedCheck = await port.check(assignmentId,'assignInitial');
    const unissuedProjection = (await get(ref(db,root+'/event/reception/i-'+first.personId))).val();
    const duplicateSeat = await port.assignInitial(crypto.randomUUID(),second.personId,seatId,layout).then(()=>'allowed',()=>'denied');
    const issueId = crypto.randomUUID();
    const issue = await port.issueInitial(issueId,first.personId,seatId,layout);
    const issueAgain = await port.issueInitial(issueId,first.personId,seatId,layout);
    const check = await port.check(issueId,'issueInitial');
    const duplicateIssue = await port.issueInitial(crypto.randomUUID(),first.personId,seatId,layout).then(()=>'allowed',()=>'denied');
    const direct = await set(ref(db,`${root}/event/credentials/${issue.credentialId}/active`),false).then(()=>'allowed',()=>'denied');
    // クライアントの入力検査を迂回しても未登録席・既存割当を確定できない。
    async function directAssign(candidateSeat, expectedRevision = issue.resultRevision, mixed = false) {
      const id = crypto.randomUUID(), revision = expectedRevision+1;
      const row = (await get(ref(db,root+'/event/people/'+second.personId))).val();
      const receipt = { ...assignment, personId:second.personId, seatId:candidateSeat, expectedRevision,resultRevision:revision,
        committedAt:serverTimestamp() };
      const extra = {};
      if (mixed) {
        const personId = crypto.randomUUID(), buyerId = crypto.randomUUID(), rosterOrder = registration.rowCount;
        const customerRevision = registration.customerRevision+1, name = '架空三郎';
        Object.assign(extra,{
          'event/roster/count':rosterOrder+1, ['event/roster/byOrder/n'+rosterOrder]:personId,
          ['event/people/'+personId]:{active:true,seatId:'none',displayName:name,rosterOrder,revision},
          ['event/profiles/'+personId]:{name,displayName:name,paid:false,revision},
          'customer/schemaVersion':1,'customer/head':{revision:customerRevision,operationId:id},
          ['customer/buyers/'+buyerId]:{name,revision:customerRevision,membershipRevision:1,operationId:id},
          ['customer/personBuyers/'+personId]:buyerId, ['customer/buyerMembers/'+buyerId+'/'+personId]:true,
          ['customer/operations/'+id]:{...registration,rowCount:1,rows:{[personId]:{buyerId,rosterOrder}},
            buyers:{[buyerId]:{personId,expectedRevision:0,expectedMembershipRevision:0}},
            expectedCommitRevision:expectedRevision,expectedCustomerRevision:registration.customerRevision,
            expectedRosterCount:rosterOrder,resultRevision:revision,customerRevision,committedAt:serverTimestamp()},
        });
      }
      return update(ref(db,root),{
        ...extra,'event/commit':{revision,operationId:id}, 'event/reception/0000000000':revision,
        ['event/operations/'+id]:receipt, ['event/people/'+second.personId]:{...row,seatId:candidateSeat,revision},
        ['event/seats/'+candidateSeat]:{personId:second.personId,revision},
        ['event/view/'+candidateSeat]:{personId:second.personId,displayName:row.displayName,revision},
        ['event/reception/i-'+second.personId]:{personId:second.personId,active:true,seatId:candidateSeat,
          displayName:row.displayName,eligible:false,credentialRef:'',currentCycle:0,credentialVersion:0,revision},
      }).then(()=>'allowed',()=>'denied');
    }
    const invalidSeat = await directAssign(crypto.randomUUID());
    const occupiedSeat = await directAssign(seatId);
    const staleAssignment = await directAssign(secondSeatId,assignment.resultRevision);
    const mixedOperation = await directAssign(secondSeatId,issue.resultRevision,true);

    const secondAssignment = await port.assignInitial(crypto.randomUUID(),second.personId,secondSeatId,layout);
    const { prepareTicketCredential } = await import('/src/domain/seats/ticket-credential.ts');
    const { planTicketIssue } = await import('/src/domain/seats/ticket-issue.ts');
    const candidate = prepareTicketCredential(scope,{...scope,attendeeId:second.personId,active:true},
      {...scope,attendeeId:second.personId,seatId:secondSeatId,fixed:false,revision:secondAssignment.resultRevision},layout);
    const id = crypto.randomUUID();
    const plan = planTicketIssue(id,candidate,{commitRevision:secondAssignment.resultRevision,controlRevision:issue.sourceControlRevision,
      state:'preparing',ticket:null,credential:null,code:null},{kind:'initial'});
    const revision = plan.ticket.revision;
    const partialIssue = await update(ref(db,root),{
      'event/commit':{revision,operationId:id}, 'event/reception/0000000000':revision,
      ['event/operations/'+id]:{...issue,personId:second.personId,seatId:secondSeatId,expectedRevision:secondAssignment.resultRevision,
        resultRevision:revision,assignmentRevision:secondAssignment.resultRevision,credentialId:candidate.credentialId,
        confirmationCode:candidate.confirmationCode,committedAt:serverTimestamp()},
      ['event/tickets/'+second.personId]:plan.ticket,
      ['event/credentials/'+candidate.credentialId]:plan.credential,
      ['event/reception/i-'+second.personId]:{personId:second.personId,active:true,seatId:secondSeatId,displayName:second.name,
        eligible:true,credentialRef:candidate.credentialId,currentCycle:1,credentialVersion:1,revision},
    }).then(()=>'allowed',()=>'denied');
    return { first,second,assignment,assignmentAgain,assignedCheck,issue,issueAgain,check,unassigned,duplicateSeat,duplicateIssue,direct,
      invalidSeat,occupiedSeat,partialIssue,unissuedProjection,secondAssignment,staleAssignment,mixedOperation,assignmentId,issueId };
  }, {scope,seatId:expectedSeats[0].seatId,secondSeatId:expectedSeats[1].seatId});
  expect(result.unassigned).toBe('denied');
  expect(result.duplicateSeat).toBe('denied');
  expect(result.duplicateIssue).toBe('denied');
  expect(result.direct).toBe('denied');
  expect(result.invalidSeat).toBe('denied');
  expect(result.occupiedSeat).toBe('denied');
  expect(result.staleAssignment).toBe('denied');
  expect(result.mixedOperation).toBe('denied');
  expect(result.partialIssue).toBe('denied');
  expect(result.unissuedProjection).toMatchObject({eligible:false,credentialRef:'',currentCycle:0});
  expect(result.assignmentAgain).toEqual(result.assignment);
  expect(result.issueAgain).toEqual(result.issue);
  expect(result.assignedCheck.status).toBe('confirmed');
  expect(result.check.status).toBe('confirmed');
  const actual = await (await fetch(`${rootUrl}.json?${query}`, {headers:{authorization:'Bearer owner'}})).json();
  const seatId = expectedSeats[0].seatId, personId = result.first.personId;
  expect(actual.event.people[personId]).toMatchObject({seatId,revision:result.assignment.resultRevision});
  expect(actual.event.seats[seatId]).toMatchObject({personId,revision:result.assignment.resultRevision});
  expect(actual.event.tickets[personId]).toMatchObject({activeCredentialId:result.issue.credentialId,confirmationCode:result.issue.confirmationCode});
  expect(actual.event.credentials[result.issue.credentialId]).toMatchObject({attendeeId:personId,active:true});
  expect(actual.event.codes[result.issue.confirmationCode]).toMatchObject({credentialId:result.issue.credentialId,active:true});
  expect(actual.event.reception['i-'+personId]).toMatchObject({personId,seatId,eligible:true,credentialRef:result.issue.credentialId});
  expect(actual.event.people[result.second.personId].seatId).toBe(expectedSeats[1].seatId);
  expect(actual.event.tickets[result.second.personId]).toBeUndefined();
  expect(Object.keys(actual.event.operations)).toHaveLength(3);
  expect(actual.event.roster.count).toBe(2);
  expect(Object.keys(actual.customer.operations)).toHaveLength(1);

  // 実際に確定した発券を再読込み後の別接続から照会し、固定資格をそのまま返す。
  await page.reload();
  await page.waitForFunction(() => window.deviceFixtureReady === true);
  const recovered = await page.evaluate(async ({scope,settings,assignmentId,issueId,personId,seatId}) => {
    const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const principals = createFirebasePrincipals(settings,9291);
    const port = await createAuthorizationPort(principals,scope,{emulatorDatabasePort:9100});
    return { assignment:await port.assignmentTickets.check(assignmentId,'assignInitial'),
      ticket:await port.assignmentTickets.check(issueId,'issueInitial'),
      retry:await port.assignmentTickets.issueInitial(issueId,personId,seatId,null) };
  }, {scope,settings,assignmentId:result.assignmentId,issueId:result.issueId,personId,seatId});
  expect(recovered.assignment.status).toBe('confirmed');
  expect(recovered.ticket.status).toBe('confirmed');
  expect(recovered.retry).toEqual(result.issue);
  const afterReload = await (await fetch(`${rootUrl}.json?${query}`, {headers:{authorization:'Bearer owner'}})).json();
  expect(afterReload.event).toEqual(actual.event);
});

test('TICKET112-S04 同じ席と来場者への同時確定を一件だけ受理する', async ({ page }) => {
  const { rootUrl,query,expectedSeats } = await verifyInitialSeatPublication(page,false);
  const result = await page.evaluate(async (seatId) => {
    const customer = window.customerPort, port = window.assignmentTicketPort;
    const inputs = ['架空太郎','架空花子'].map(name=>({name,personId:crypto.randomUUID(),buyerId:crypto.randomUUID()}));
    await customer.registerBatch(crypto.randomUUID(),inputs,await customer.basis());
    const layout = await port.readConfirmedLayout();
    const assigned = await Promise.allSettled(inputs.map(row=>port.assignInitial(crypto.randomUUID(),row.personId,seatId,layout)));
    const winner = assigned.find(item=>item.status==='fulfilled');
    if (!winner) throw Error('NO_ASSIGNMENT_WINNER');
    const personId = winner.value.personId;
    const issues = await Promise.allSettled([crypto.randomUUID(),crypto.randomUUID()].map(id=>port.issueInitial(id,personId,seatId,layout)));
    const ticket = issues.find(item=>item.status==='fulfilled');
    if (!ticket) throw Error('NO_ISSUE_WINNER');
    return { personId,otherId:inputs.find(row=>row.personId!==personId).personId,credentialId:ticket.value.credentialId,
      assignments:assigned.map(item=>item.status).sort(),issues:issues.map(item=>item.status).sort() };
  },expectedSeats[0].seatId);
  expect(result.assignments).toEqual(['fulfilled','rejected']);
  expect(result.issues).toEqual(['fulfilled','rejected']);
  const actual = await (await fetch(`${rootUrl}.json?${query}`,{headers:{authorization:'Bearer owner'}})).json();
  expect(actual.event.seats[expectedSeats[0].seatId].personId).toBe(result.personId);
  expect(actual.event.people[result.otherId].seatId).toBe('none');
  expect(actual.event.tickets[result.personId].activeCredentialId).toBe(result.credentialId);
  expect(Object.keys(actual.event.operations)).toHaveLength(2);
  expect(Object.keys(actual.event.credentials)).toHaveLength(1);
  expect(Object.keys(actual.event.codes)).toHaveLength(1);
});

test('TICKET112-S05 一括割当・一括発券を各一回の更新で確定し、欠落行を拒否する', async ({page})=>{
  const requests=[];
  page.on('websocket',socket=>{
    if(new URL(socket.url()).port!=='9100') return;
    socket.on('framesent',({payload})=>{
      if(typeof payload!=='string'||!payload.startsWith('{')||!payload.endsWith('}')) return;
      try {
        const request=JSON.parse(payload).d;
        if(request?.a==='g'&&typeof request.b?.p==='string') requests.push(request.b.p);
      } catch { /* 大きなフレームは計測対象の短い取得要求ではない。 */ }
    });
  });
  const {rootUrl,query,scope,expectedSeats}=await verifyInitialSeatPublication(page,false);
  const result=await page.evaluate(async ({scope,seatIds})=>{
    const {getFictionalDeviceDatabase,ref,update,serverTimestamp}=await import('/tests/emulator/sdk-fixture.mjs');
    const db=getFictionalDeviceDatabase(window.testPrincipals),root=`environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const customer=window.customerPort,port=window.assignmentTicketPort;
    const input=seatIds.map((_,n)=>({name:'架空'+(n+1),personId:crypto.randomUUID(),buyerId:crypto.randomUUID()}));
    const registration=await customer.registerBatch(crypto.randomUUID(),input,await customer.basis());
    const basis=await port.readManagement();
    const selected=input.map((row,n)=>({personId:row.personId,seatId:seatIds[n]}));
    const first=basis.rows.find(row=>row.personId===selected[0].personId);
    const id=crypto.randomUUID(),revision=basis.commitRevision+1,seatId=selected[0].seatId,personId=first.personId;
    const targets=Object.fromEntries(selected.slice(0,2).map(row=>[row.personId,{seatId:row.seatId}]));
    const partial=await update(ref(db,root),{
      'event/commit':{revision,operationId:id},'event/reception/0000000000':revision,
      ['event/operations/'+id]:{kind:'assignBatch',targets,expectedRevision:basis.commitRevision,resultRevision:revision,
        sourceControlRevision:basis.controlRevision,sourceLayoutGeneration:basis.layout.generation,sourceLayoutRevision:basis.layout.layoutRevision,
        actorUid:registration.actorUid,deviceUid:registration.deviceUid,inputDigest:'0'.repeat(64),committedAt:serverTimestamp()},
      ['event/people/'+personId]:{active:true,seatId,displayName:first.displayName,rosterOrder:first.rosterOrder,revision},
      ['event/seats/'+seatId]:{personId,revision},
      ['event/view/'+seatId]:{personId,displayName:first.displayName,revision},
      ['event/reception/i-'+personId]:{personId,seatId,active:true,displayName:first.displayName,credentialRef:'',currentCycle:0,credentialVersion:0,
        eligible:false,revision},
    }).then(()=>'allowed',()=> 'denied');
    const assignId=crypto.randomUUID(),issueId=crypto.randomUUID();
    const assignment=await port.commitBatch(assignId,'assignBatch',selected,basis).catch(error=>{throw Error('BATCH_ASSIGN: '+error.message)});
    const assigned=await port.readManagement();
    const issue=await port.commitBatch(issueId,'issueBatch',selected,assigned).catch(error=>{throw Error('BATCH_ISSUE: '+error.message)});
    const current=await port.readManagement();
    const checked=await port.checkBatch(issueId,'issueBatch');
    const retry=await port.commitBatch(issueId,'issueBatch',selected,assigned);
    return {partial,assignment,issue,checked,retry,current,selected};
  },{scope,seatIds:expectedSeats.slice(0,12).map(row=>row.seatId)});
  expect(result.partial).toBe('denied');
  expect(result.issue.resultRevision).toBe(result.assignment.resultRevision+1);
  expect(result.checked.status).toBe('confirmed');
  expect(result.retry.targets).toEqual(result.issue.targets);
  expect(result.current.rows.every(row=>row.issued&&row.seatId!=='none')).toBe(true);
  const actual=await(await fetch(`${rootUrl}.json?${query}`,{headers:{authorization:'Bearer owner'}})).json();
  expect(Object.keys(actual.event.operations)).toHaveLength(2);
  expect(Object.keys(actual.event.tickets)).toHaveLength(12);
  expect(Object.keys(actual.event.codes)).toHaveLength(12);
  expect(Object.keys(actual.event.credentials)).toHaveLength(12);
  expect(requests.filter(path=>/\/event\/(people|profiles|seats|tickets)\/[^/]+$/.test(path))).toEqual([]);
  expect(requests.filter(path=>/\/(event\/(people|profiles|reception)|customer\/(buyers|personBuyers))$/.test(path))).toHaveLength(5);
});

test('ASSIGN106-S01 席交換の片側更新と発券済みの解除を拒否し、資格を保持する',async({page})=>{
  const {rootUrl,query,scope,expectedSeats}=await verifyInitialSeatPublication(page,false);
  const result=await page.evaluate(async ({scope,seatIds})=>{
    const {getFictionalDeviceDatabase,ref,update,serverTimestamp}=await import('/tests/emulator/sdk-fixture.mjs');
    const db=getFictionalDeviceDatabase(window.testPrincipals),root=`environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const customer=window.customerPort,port=window.assignmentTicketPort;
    const input=seatIds.slice(0,2).map((_,n)=>({name:'架空'+(n+1),personId:crypto.randomUUID(),buyerId:crypto.randomUUID()}));
    const registration=await customer.registerBatch(crypto.randomUUID(),input,await customer.basis());
    const initial=input.map((row,n)=>({personId:row.personId,seatId:seatIds[n]}));
    await port.commitBatch(crypto.randomUUID(),'assignBatch',initial,await port.readManagement());
    const issue=await port.commitBatch(crypto.randomUUID(),'issueBatch',initial,await port.readManagement());
    const basis=await port.readManagement(),first=basis.rows.find(row=>row.personId===input[0].personId),second=basis.rows.find(row=>row.personId===input[1].personId);
    const targets=[{personId:first.personId,seatId:second.seatId},{personId:second.personId,seatId:first.seatId}];
    const proof=Object.fromEntries([first,second].map((row,n)=>[row.personId,{oldSeatId:row.seatId,seatId:targets[n].seatId,displayName:row.displayName}]));
    const id=crypto.randomUUID(),revision=basis.commitRevision+1;
    const partial=await update(ref(db,root),{
      'event/commit':{revision,operationId:id},'event/reception/0000000000':revision,
      ['event/operations/'+id]:{kind:'swapSeats',targets:proof,reason:'',expectedRevision:basis.commitRevision,resultRevision:revision,
        sourceControlRevision:basis.controlRevision,sourceLayoutGeneration:basis.layout.generation,sourceLayoutRevision:basis.layout.layoutRevision,
        actorUid:registration.actorUid,deviceUid:registration.deviceUid,inputDigest:'0'.repeat(64),committedAt:serverTimestamp()},
      ['event/people/'+first.personId]:{active:true,seatId:second.seatId,displayName:first.displayName,rosterOrder:first.rosterOrder,revision},
      ['event/seats/'+second.seatId]:{personId:first.personId,revision},
      ['event/view/'+second.seatId]:{personId:first.personId,displayName:first.displayName,revision},
      ['event/reception/i-'+first.personId]:{personId:first.personId,active:true,seatId:second.seatId,displayName:first.displayName,
        credentialRef:first.credentialRef,currentCycle:first.currentCycle,credentialVersion:first.credentialVersion,eligible:true,revision},
    }).then(()=>'allowed',()=> 'denied');
    const clear=await port.commitBatch(crypto.randomUUID(),'clearSeat',[{personId:first.personId,seatId:'none'}],basis).then(()=>'allowed',()=> 'denied');
    const swapId=crypto.randomUUID(),swap=await port.commitBatch(swapId,'swapSeats',targets,basis);
    const checked=await port.checkBatch(swapId,'swapSeats');
    const retry=await port.commitBatch(swapId,'swapSeats',targets,basis);
    const stale=await port.commitBatch(crypto.randomUUID(),'swapSeats',targets,basis).then(()=>'allowed',()=> 'denied');
    return {partial,clear,swap,checked,retry,stale,issue,rows:(await port.readManagement()).rows,first,second};
  },{scope,seatIds:expectedSeats.slice(0,3).map(row=>row.seatId)});
  expect(result.partial).toBe('denied');
  expect(result.clear).toBe('denied');
  expect(result.stale).toBe('denied');
  expect(result.checked.status).toBe('confirmed');
  expect(result.retry.targets).toEqual(result.swap.targets);
  const actual=await(await fetch(`${rootUrl}.json?${query}`,{headers:{authorization:'Bearer owner'}})).json();
  for(const [person,other] of [[result.first,result.second],[result.second,result.first]]){
    expect(actual.event.people[person.personId].seatId).toBe(other.seatId);
    expect(actual.event.seats[other.seatId].personId).toBe(person.personId);
    expect(actual.event.reception['i-'+person.personId].credentialRef).toBe(person.credentialRef);
    expect(actual.event.tickets[person.personId].activeCredentialId).toBe(result.issue.targets[person.personId].credentialId);
    expect(actual.event.tickets[person.personId].confirmationCode).toBe(result.issue.targets[person.personId].confirmationCode);
  }
  // 初回開始した状態を試験フィクスチャに設定し、停止後も交換理由を必須にする。
  for(const state of ['operating','stopped']){
    const updated=await fetch(`${rootUrl}/control.json?${query}`,{
      method:'PATCH',headers:{authorization:'Bearer owner','content-type':'application/json'},
      body:JSON.stringify({state,firstReceptionStartedAt:Date.now(),controlRevision:actual.control.controlRevision+(state==='operating'?1:2)}),
    });
    expect(updated.ok).toBe(true);
    const checked=await page.evaluate(async ()=>{
      const port=window.assignmentTicketPort,basis=await port.readManagement();
      const [a,b]=basis.rows;
      const targets=[{personId:a.personId,seatId:b.seatId},{personId:b.personId,seatId:a.seatId}];
      const without=await port.commitBatch(crypto.randomUUID(),'swapSeats',targets,basis).then(()=>'allowed',()=> 'denied');
      const withReason=await port.commitBatch(crypto.randomUUID(),'swapSeats',targets,basis,'当日の席調整');
      return {without,kind:withReason.kind};
    });
    expect(checked.without).toBe('denied');
    expect(checked.kind).toBe('swapSeats');
  }
});

test('GROUP106-S01 グループの欠落・発券済み変更を拒否し、固定解除は名簿を書き換えない',async({page})=>{
  const {rootUrl,query,scope}=await verifyInitialSeatPublication(page,false);
  const registration=await page.evaluate(async ()=>{
    const customer=window.customerPort;
    const people=['架空一','架空二','架空三'].map(name=>({name,personId:crypto.randomUUID(),buyerId:crypto.randomUUID()}));
    const receipt=await customer.registerBatch(crypto.randomUUID(),people,await customer.basis());
    return {people,receipt};
  });
  const groupId=randomUUID(),members=registration.people.map(row=>row.personId);
  const fixture={['event/groupInfo/'+groupId]:{count:members.length,importGroupLabel:'架空グループ',members:Object.fromEntries(members.map((id,index)=>['m'+index,id]))},
    ['event/groupStates/'+groupId]:{fixed:false,manualReason:'',revision:registration.receipt.resultRevision,lastOperationId:''}};
  for(const id of members)fixture['event/people/'+id+'/groupId']=groupId;
  expect((await fetch(`${rootUrl}.json?${query}`,{method:'PATCH',headers:{authorization:'Bearer owner','content-type':'application/json'},body:JSON.stringify(fixture)})).ok).toBe(true);
  const result=await page.evaluate(async({scope,groupId})=>{
    const {getFictionalDeviceDatabase,ref,update,serverTimestamp}=await import('/tests/emulator/sdk-fixture.mjs');
    const db=getFictionalDeviceDatabase(window.testPrincipals),root=`environments/${scope.environmentId}/performances/${scope.performanceId}`;
    const port=window.assignmentTicketPort,basis=await port.readManagement();
    const plan=await port.prepareGroup(crypto.randomUUID(),'allocateGroup',groupId,basis);
    const revision=plan.expectedRevision+1,row=plan.rows[0],targets={[row.personId]:{
      seatId:row.seatId,oldSeatId:row.oldSeatId,displayName:row.displayName,memberIndex:row.memberIndex,
      oldAllocationRevision:row.oldAllocationRevision,allocationRevision:row.allocationRevision}};
    const partial=await update(ref(db,root),{
      'event/commit':{revision,operationId:plan.operationId},'event/reception/0000000000':revision,
      ['event/groupStates/'+groupId]:{fixed:false,manualReason:'',revision,lastOperationId:plan.operationId,lastAction:'allocateGroup'},
      ['event/operations/'+plan.operationId]:{kind:'groupChange',group:plan.group,targets,expectedRevision:basis.commitRevision,resultRevision:revision,
        sourceControlRevision:basis.controlRevision,sourceLayoutGeneration:basis.layout.generation,sourceLayoutRevision:basis.layout.layoutRevision,
        actorUid:plan.actorUid,deviceUid:plan.deviceUid,inputDigest:'0'.repeat(64),committedAt:serverTimestamp()},
      ['event/people/'+row.personId]:{active:true,groupId,seatId:row.seatId,displayName:row.displayName,rosterOrder:row.rosterOrder,revision,allocationRevision:row.allocationRevision},
      ['event/seats/'+row.seatId]:{personId:row.personId,revision},
      ['event/view/'+row.seatId]:{personId:row.personId,displayName:row.displayName,revision},
      ['event/reception/i-'+row.personId]:{personId:row.personId,active:true,seatId:row.seatId,displayName:row.displayName,credentialRef:'',currentCycle:0,credentialVersion:0,eligible:false,revision},
    }).then(()=>'allowed',()=> 'denied');
    const settled=await port.commitGroup(plan),retry=await port.commitGroup(plan);
    const assigned=await port.readManagement(),seats=assigned.rows.map(row=>row.seatId);
    await port.commitGroup(await port.prepareGroup(crypto.randomUUID(),'splitGroup',groupId,assigned,seats,'架空理由'));
    const fixed=await port.readManagement();
    const unlock=await port.prepareGroup(crypto.randomUUID(),'unlockGroup',groupId,fixed);
    await port.commitGroup(unlock);
    const unlocked=await port.readManagement();
    const revisionsUnchanged=fixed.rows.every(row=>unlocked.rows.find(other=>other.personId===row.personId).revision===row.revision);
    await port.commitGroup(await port.prepareGroup(crypto.randomUUID(),'reallocateGroup',groupId,unlocked));
    const reallocated=await port.readManagement();
    await port.commitGroup(await port.prepareGroup(crypto.randomUUID(),'undoReallocation',groupId,reallocated));
    const restored=await port.readManagement(),first=restored.rows[0];
    await port.commitBatch(crypto.randomUUID(),'issueBatch',[{personId:first.personId,seatId:first.seatId}],restored);
    const protectedBasis=await port.readManagement();
    const protectedGroup=await port.prepareGroup(crypto.randomUUID(),'unlockGroup',groupId,protectedBasis).then(()=>'allowed',()=> 'denied');
    const stale=await port.commitGroup({...unlock,operationId:crypto.randomUUID()}).then(()=>'allowed',()=> 'denied');
    return {partial,settled:settled.targets,retry:retry.targets,revisionsUnchanged,protectedGroup,stale,restoredFixed:restored.groups[0].fixed};
  },{scope,groupId});
  expect(result.retry).toEqual(result.settled);
  expect(result).toMatchObject({partial:'denied',revisionsUnchanged:true,protectedGroup:'denied',stale:'denied',restoredFixed:true});
});

test('PUBLISH104-S01 端末に保存した初回座席を確定し、応答不明から同じ結果を確認する', async ({ page }) => {
  await verifyInitialSeatPublication(page, false);
});

test('PUBLISH104-S02 初回座席の準備中断では、同じIDの明示再開でだけ確定できる', async ({ page }) => {
  await verifyInitialSeatPublication(page, true);
});

test('PUBLISH104-S03 確定済み座席を暗号化保存し、再読込みと同じ構成では本文を再取得しない', async ({ page }) => {
  const layoutReads = [];
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.endsWith('}') || !payload.includes('"a":"g"')) return;
      const request = JSON.parse(payload).d;
      const match = /\/(generations|sharedDrafts)\/[^/]+\/(.+)$/.exec(request?.b?.p ?? '');
      if (request?.a === 'g' && match) layoutReads.push(match[1] + '/' + match[2]);
    });
  });
  const { rootUrl, query, actual, scope, expectedSeats, settings, deviceUid } = await verifyInitialSeatPublication(page, false);
  layoutReads.length = 0;
  const first = await page.evaluate(() => window.confirmedSeatPort.readConfirmedLayout());
  expect(first).toMatchObject({ generation: actual.head.generation, layoutRevision: 1, viewRevision: 1 });
  const publishedSeats = first.sections.flatMap(model => model.seats.map(({ seatId, sectionId }) => ({ seatId, sectionId })));
  expect(new Set(expectedSeats.map(({ seatId }) => seatId)).size).toBe(18);
  expect(publishedSeats).toHaveLength(18);
  expect(publishedSeats).toEqual(expect.arrayContaining(expectedSeats));
  for (const model of first.sections) {
    expect(model.section).toMatchObject(scope);
    expect(model.section.cells.map(cell => cell.seatId).sort()).toEqual(model.seats.map(seat => seat.seatId).sort());
  }
  expect(layoutReads.sort()).toEqual(['generations/meta', 'generations/parts', 'generations/sections', 'sharedDrafts/sections']);

  layoutReads.length = 0;
  const cached = await page.evaluate(async () => {
    const snapshot = await window.confirmedSeatPort.readConfirmedLayout();
    snapshot.sections[0].seats.length = 0;
    return window.confirmedSeatPort.readConfirmedLayout();
  });
  expect(cached).toEqual(first);
  expect(layoutReads).toEqual([]);

  const headers = { authorization: 'Bearer owner', 'content-type': 'application/json' };
  // 既存世代の表示だけが変わった状態を作り、構成本文の読み直しがないことを確認する。
  const nextView = await fetch(`${rootUrl}/head/viewRevision.json?${query}`, { method: 'PUT', headers, body: '2' });
  expect(nextView.status).toBe(200);
  const latest = await page.evaluate(() => window.confirmedSeatPort.readConfirmedLayout());
  expect(latest).toEqual({ ...first, viewRevision: 2 });
  expect(layoutReads).toEqual([]);

  const encrypted = await page.evaluate(async ({ scope, deviceUid }) => {
    const { openDeviceDatabase } = await import('/src/storage/device-database.ts');
    const db = await openDeviceDatabase();
    const key = JSON.stringify(['confirmed-seat-layout', scope.environmentId, scope.performanceId, deviceUid]);
    try {
      const record = await new Promise((resolve, reject) => {
        const request = db.transaction('seatDrafts', 'readonly').objectStore('seatDrafts').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      return { algorithm: record.algorithm, version: record.dataRevision, ciphertextBytes: record.ciphertext.byteLength,
        plaintextSections: Object.hasOwn(record, 'sections') };
    } finally {
      db.close();
    }
  }, { scope, deviceUid });
  expect(encrypted).toMatchObject({ algorithm: 'AES-GCM', version: 1, plaintextSections: false });
  expect(encrypted.ciphertextBytes).toBeGreaterThan(0);

  await page.reload();
  await page.waitForFunction(() => window.deviceFixtureReady === true);
  const reopened = await page.evaluate(async ({ scope, settings }) => {
    const { createFirebasePrincipals } = await import('/src/adapters/firebase/principals.ts');
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const principals = createFirebasePrincipals(settings, 9291);
    const port = await createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
    window.confirmedSeatPort = port.sharedSeats;

    return port.sharedSeats.readConfirmedLayout();
  }, { scope, settings });
  expect(reopened).toEqual(latest);
  expect(layoutReads).toEqual([]);

  // 公演の構成版を次へ進め、古い暗号文では版の一致を満たせないことを確認する。
  const nextLayout = await fetch(`${rootUrl}/head/revision.json?${query}`, { method: 'PUT', headers, body: '2' });
  expect(nextLayout.status).toBe(200);
  const refreshed = await page.evaluate(() => window.confirmedSeatPort.readConfirmedLayout());
  expect(refreshed).toEqual({ ...latest, layoutRevision: 2 });
  expect(layoutReads.sort()).toEqual(['generations/meta', 'generations/parts', 'generations/sections', 'sharedDrafts/sections']);

  layoutReads.length = 0;
  const ownerUid = actual.operations[actual.head.operationId].humanUid;
  const revoked = await fetch(`${rootUrl}/roles/${ownerUid}/active.json?${query}`, { method: 'PUT', headers, body: 'false' });
  expect(revoked.status).toBe(200);
  await expect(page.evaluate(() => window.confirmedSeatPort.readConfirmedLayout())).rejects.toThrow();
  expect(layoutReads).toEqual([]);
});

test('SHARE104-S01 未採番と5画像を通常SDKで共有し、応答喪失・明示再開と独立端末での復元を確認する', async ({ page, browser }) => {
  test.setTimeout(90000);
  const partReads = [];
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).port !== '9100') return;
    socket.on('framesent', ({ payload }) => {
      // 長い書込みはSDKがフレーム分割する。ここでは短い取得要求だけを集計する。
      if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.endsWith('}') || !payload.includes('"a":"g"')) return;
      const request = JSON.parse(payload).d;
      const path = request?.b?.p;
      if (request?.a === 'g' && typeof path === 'string' && /\/generations\/[^/]+\/parts(?:\/p\d+)?$/.test(path)) partReads.push(path);
    });
  });
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner');
  const rootUrl = `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}`;
  const query = `ns=${project}-default-rtdb`;
  const response = await fetch(`${rootUrl}/control/calendar.json?${query}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify(createPerformanceCalendar({ environmentId: f.environmentId, performanceId }, '2099-10-10', 'UTC', 1)),
  });
  expect(response.status).toBe(200);
  const result = await page.evaluate(async ({ scope, identity }) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createLayout, createSection } = await import('/src/domain/seats/layout.ts');
    const { planSharedDraft, sharedCanonical } = await import('/src/domain/seats/shared-draft.ts');
    const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
    const { createSeatDeliveryStore } = await import('/src/storage/seat-operation-delivery.ts');
    const { createSeatOperationController, withSeatOperationOwnership } = await import('/src/storage/seat-operation-controller.ts');
    const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
    const { createVenueImageStore } = await import('/src/storage/venue-images.ts');
    const { prepareVenueImage } = await import('/src/domain/seats/venue-image.ts');
    await linkFictionalGoogle(window.testPrincipals, identity);
    const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
    await port.issueSession(Date.now() + 3600000);
    await port.initializePerformanceControl();
    const actor = (await port.fetchCurrent()).snapshot;
    const binding = { ...scope, humanUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, storageEpoch: actor.device.storageEpoch };
    await ensureDeviceKey(binding, true);
    const operations = createSeatDraftStore(binding, () => {}), delivery = createSeatDeliveryStore(binding, () => {});
    const imageStore = createVenueImageStore(binding, () => {}), imageHeads = {};
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 2;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    for (let index = 0; index < 5; index++) {
      const slot = String(index), payload = await prepareVenueImage(scope, bytes, 'image/png', 0, crypto.randomUUID());
      await port.images.publish(slot, 'a', payload, imageStore);
      imageHeads[slot] = (await port.images.readCurrent(slot)).head;
    }
    const layout = createSection(createLayout(scope), { name: '架空の未採番区画', rows: 2, columns: 17,
      axis: 'horizontal', seatOrder: 'forward', lines: [{ name: 'A' }, { name: 'B' }] }).after;
    const basis = await port.sharedSeats.basis(), operationId = crypto.randomUUID();
    const plan = planSharedDraft({ layout, editReasons: {}, imageBindings: {} }, basis, operationId, imageHeads);
    const versions = { layoutRevision: 0, assignmentRevision: 0, ticketRevision: 0, attendeeRevision: 0,
      controlRevision: basis.sourceControlRevision, calendarRevision: basis.calendarRevision };
    const input = { draftId: crypto.randomUUID(), baseVersions: versions, layout, editReasons: {}, imageBindings: {} };
    await operations.prepareSeatOperation(input, 0, { operationId, kind: 'share', expectedVersions: { ...versions, roleRevision: 1, deviceRevision: 1 },
      command: { ...scope, sharedPlan: plan } });
    const controller = createSeatOperationController({ scope: binding, operations, delivery, transport: port.sharedSeats.transport,
      assertAuthorized() {}, withOwnership: withSeatOperationOwnership });
    const outcome = await controller.run(operationId, 'send');
    const shared = await port.sharedSeats.readCurrent();
    window.sharedTrial = { port, binding, operations, delivery, controller, operationId, input, imageStore, imageHeads, bytes };

    return { outcome, unchanged: sharedCanonical(shared.source) === sharedCanonical({ layout, editReasons: {}, imageBindings: {} }),
      initialNumbered: shared.source.layout.sections[0].initialNumbered, sharedRevision: shared.head.revision, images: shared.images.length };
  }, { scope: { environmentId: f.environmentId, performanceId }, identity: { sub: randomUUID(), email: f.person.email } });
  expect(result).toMatchObject({ outcome: { status: 'confirmed' }, unchanged: true, initialNumbered: false, sharedRevision: 1, images: 5 });
  // 34セルの3片を送信した後、同版の結果確認と明示読込みで本文を1回ずつ取得する。
  expect(partReads).toHaveLength(2);
  expect(partReads.every((path) => path.endsWith('/parts'))).toBe(true);
  const resumed = await page.evaluate(async () => {
    const { port, binding, operations, delivery, controller, operationId, input, imageStore, bytes, imageHeads } = window.sharedTrial;
    const { numberInitial, editUnassignedSeat } = await import('/src/domain/seats/layout.ts');
    const { planSharedDraft, sharedCanonical } = await import('/src/domain/seats/shared-draft.ts');
    const { seatOperationDigest } = await import('/src/storage/seat-operation-controller.ts');
    const { prepareVenueImage } = await import('/src/domain/seats/venue-image.ts');
    const { createSharedDraftImporter } = await import('/src/storage/shared-draft-import.ts');
    const { getFictionalDeviceDatabase, ref, get, set } = await import('/tests/emulator/sdk-fixture.mjs');
    const db = getFictionalDeviceDatabase(window.testPrincipals), root = `environments/${binding.environmentId}/performances/${binding.performanceId}`;
    const replacement = await prepareVenueImage(binding, bytes, 'image/png', 1, crypto.randomUUID());
    await port.images.publish('0', 'b', replacement, imageStore);
    const collected = await Promise.allSettled([port.images.collect('0', 'a')]);
    const retained = await port.sharedSeats.readCurrent();
    const latestImage = await port.images.readCurrent('0');
    await imageStore.saveImage('0', latestImage.head, latestImage.payload, 0);
    const importer = createSharedDraftImporter(binding, () => {});
    const unconfirmed = await Promise.allSettled([importer.replace(retained, 1, false)]);
    const put = IDBObjectStore.prototype.put;
    let writes = 0;
    // 3枚目の保存で失敗させ、下書きと先行する画像も同じトランザクションで戻す。
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'venueImages' && ++writes === 3) throw new DOMException('fixture quota', 'QuotaExceededError');
      return put.apply(this, args);
    };
    let importFailure;
    try { importFailure = await Promise.allSettled([importer.replace(retained, 1, true)]); }
    finally { IDBObjectStore.prototype.put = put; }
    const priorDraft = await operations.loadLocalDraft(), priorImage = await imageStore.readImage('0');
    const importedOld = await importer.replace(retained, 1, true);
    const restoredOld = await imageStore.readImage('0');
    let layout = input.layout;
    const section = layout.sections[0].section;
    layout = numberInitial(layout, section.sectionId, Object.fromEntries(section.cells.map((cell) => [cell.cellId, 'seat']))).after;
    const seatId = layout.sections[0].seats[0].seatId;
    layout = editUnassignedSeat(layout, section.sectionId, seatId, { number: '臨時-席', reason: '架空の旧理由' }).after;
    const current = await port.sharedSeats.basis(), nextId = crypto.randomUUID();
    imageHeads['0'] = (await port.images.readCurrent('0')).head;
    const source = { layout, editReasons: { [seatId]: '架空の旧理由' }, imageBindings: { [section.sectionId]: '0' } };
    const plan = planSharedDraft(source, current, nextId, imageHeads);
    const versions = { ...input.baseVersions, controlRevision: current.sourceControlRevision };
    const nextInput = { ...input, ...source, baseVersions: versions };
    await operations.prepareSeatOperation(nextInput, 2, { operationId: nextId, kind: 'share', expectedVersions: { ...versions, roleRevision: 1, deviceRevision: 1 },
      command: { environmentId: binding.environmentId, performanceId: binding.performanceId, sharedPlan: plan } });
    const send = port.sharedSeats.transport.send;
    // 実際の共有確定後に応答を失った状況を、呼出し元へ渡る例外として注入する。
    port.sharedSeats.transport.send = async (op) => { await send(op); throw Error('FICTIONAL_RESPONSE_LOST'); };
    const failed = await Promise.allSettled([controller.run(nextId, 'send')]);
    port.sharedSeats.transport.send = send;
    const checked = await controller.run(nextId, 'check');
    const partialId = crypto.randomUUID(), partialPlan = planSharedDraft(source, await port.sharedSeats.basis(), partialId, imageHeads);
    await operations.prepareSeatOperation(nextInput, 3, { operationId: partialId, kind: 'share', expectedVersions: { ...versions, roleRevision: 1, deviceRevision: 1 },
      command: { environmentId: binding.environmentId, performanceId: binding.performanceId, sharedPlan: partialPlan } });
    const partial = await operations.readPendingSeatOperation(partialId);
    const oldMeta = (await get(ref(db, `${root}/sharedDrafts/${nextId}/meta`))).val();
    // 通常権限で本文準備の最初だけを保存し、中断後の明示再開を検査する。
    await set(ref(db, `${root}/sharedDrafts/${partialId}/meta`), { ...oldMeta, operationId: partialId, generation: partialId,
      expectedSharedRevision: 2, inputDigest: await seatOperationDigest(partial), draftDigest: partial.draftDigest });
    const waiting = await controller.run(partialId, 'check');
    const restarted = await controller.run(partialId, 'retry');
    const first = await operations.readPendingSeatOperation(operationId);
    const past = await port.sharedSeats.transport.lookup(first, await seatOperationDigest(first));
    await port.sharedSeats.transport.verifyApplied(first, past.receipt);
    const final = await port.sharedSeats.readCurrent();
    const beforeCompeting = (await operations.loadLocalDraft()).localRevision;
    const competing = await Promise.allSettled([importer.replace(final, beforeCompeting, true), importer.replace(final, beforeCompeting, true)]);
    const pendingImage = await prepareVenueImage(binding, bytes, 'image/png', 1, crypto.randomUUID());
    await imageStore.prepare('1', 'b', pendingImage);
    const pendingImport = await Promise.allSettled([importer.replace(final, beforeCompeting + 1, true)]);
    const afterPending = await operations.loadLocalDraft();
    window.sharedExpected = source;

    return { collect: collected[0].status, oldBank: retained.images.find((image) => image.slot === '0').head.bank,
      oldBasis: retained.baseVersions.controlRevision,
      unconfirmed: unconfirmed[0].status, importFailure: importFailure[0].status, priorDraftRevision: priorDraft.localRevision,
      priorImageRevision: priorImage.head.revision, importedRevision: importedOld.localRevision, restoredOldImageRevision: restoredOld.head.revision,
      competing: competing.map((value) => value.status).sort(), pendingImport: pendingImport[0].status,
      beforeCompeting, afterPending: afterPending.localRevision,
      failure: failed[0].status, checked: checked.status, waiting: waiting.status, restarted: restarted.status,
      past: past.receipt.resultRevision, revision: final.head.revision, same: sharedCanonical(final.source) === sharedCanonical(source) };
  });
  expect(resumed).toMatchObject({ collect: 'rejected', oldBank: 'a', oldBasis: 6, failure: 'rejected', checked: 'confirmed',
    waiting: 'unknown', restarted: 'confirmed', past: 1, revision: 3, same: true, unconfirmed: 'rejected', importFailure: 'rejected',
    priorDraftRevision: 1, priorImageRevision: 2, importedRevision: 2, restoredOldImageRevision: 1 });
  expect(resumed).toMatchObject({ competing: ['fulfilled', 'rejected'], pendingImport: 'rejected' });
  expect(resumed.afterPending).toBe(resumed.beforeCompeting + 1);
  const secondContext = await browser.newContext();
  try {
    const secondPage = await secondContext.newPage(), second = await signedIn(secondPage, f.environmentId);
    const scope = { environmentId: f.environmentId, performanceId }, now = Date.now();
    const added = await fetch(`${rootUrl}.json?${query}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify({
        [`roles/${second.person.uid}`]: { ...scope, humanUid: second.person.uid, role: 'deputy', active: true, revision: 1,
          startsAt: now - 10000, endsAt: now + 86400000 },
        [`devices/${second.deviceUid}`]: { ...scope, schemaVersion: 2, deviceUid: second.deviceUid, humanUid: second.person.uid,
          active: true, approved: true, retired: false, storageEpoch: randomUUID(), preparedRole: 'deputy', preparedRoleRevision: 1 },
      }) });
    expect(added.status).toBe(200);
    const imported = await secondPage.evaluate(async ({ scope, identity }) => {
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      const { createSeatDraftStore } = await import('/src/storage/seat-drafts.ts');
      const { createVenueImageStore } = await import('/src/storage/venue-images.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const { sharedCanonical } = await import('/src/domain/seats/shared-draft.ts');
      const { createSharedDraftImporter } = await import('/src/storage/shared-draft-import.ts');
      await linkFictionalGoogle(window.testPrincipals, identity);
      const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
      await port.issueSession(Date.now() + 3600000);
      const shared = await port.sharedSeats.readCurrent(), actor = (await port.fetchCurrent()).snapshot;
      const binding = { ...scope, humanUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, storageEpoch: actor.device.storageEpoch };
      await ensureDeviceKey(binding, true);
      const store = createSeatDraftStore(binding, () => {}), images = createVenueImageStore(binding, () => {});
      const importer = createSharedDraftImporter(binding, () => {});
      await importer.replace(shared, 0, true);
      const restored = await store.loadLocalDraft(), cached = [];
      for (let index = 0; index < 5; index++) cached.push(await images.readImage(String(index)));
      port.dispose();

      return { revision: shared.head.revision, numbered: restored.layout.sections[0].initialNumbered,
        images: cached.filter((image) => image?.blob).length, manual: restored.layout.sections[0].seats[0].manualNumber,
        same: sharedCanonical(restored.layout) === sharedCanonical(shared.source.layout), bindings: Object.values(restored.imageBindings) };
    }, { scope, identity: { sub: randomUUID(), email: second.person.email } });
    expect(imported).toMatchObject({ revision: 3, numbered: true, images: 5, manual: '臨時-席', same: true, bindings: ['0'] });
  } finally { await secondContext.close(); }
  const control = await fetch(`${rootUrl}/control/controlRevision.json?${query}`, { headers: { authorization: 'Bearer owner' } });
  expect(await control.json()).toBe(7);
  const head = await fetch(`${rootUrl}/head.json?${query}`, { headers: { authorization: 'Bearer owner' } });
  expect(await head.json()).toBe(null);
});

async function createPerson() {
  const email = `fictional-${randomUUID()}@example.invalid`,
    password = randomUUID() + 'Aa7!';
  const endpoint = 'http://127.0.0.1:9291/identitytoolkit.googleapis.com/v1/';
  const signup = await fetch(endpoint + 'accounts:signUp?key=demo-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  expect(signup.status).toBe(200);
  const account = await signup.json();
  const verified = await fetch(endpoint + `projects/${project}/accounts:update`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer owner',
    },
    body: JSON.stringify({ localId: account.localId, emailVerified: true }),
  });
  expect(verified.status).toBe(200);
  return { uid: account.localId, email, password };
}

/** 通常の業務書込みと分け、試験用の初期認可を投入する。 */
async function seed(environmentId, humanUid, deviceUid, role = 'receptionist', targetPerformanceId = performanceId) {
  const scope = { environmentId, performanceId: targetPerformanceId },
    now = Date.now();
  const data = {
    roles: {
      [humanUid]: {
        ...scope,
        humanUid,
        role,
        active: true,
        revision: 1,
        startsAt: now - 10000,
        endsAt: now + 86400000,
      },
    },
    devices: {
      [deviceUid]: {
        ...scope,
        schemaVersion: 2,
        deviceUid,
        humanUid,
        active: true,
        approved: true,
        retired: false,
        storageEpoch: randomUUID(),
        preparedRole: role,
        preparedRoleRevision: 1,
      },
    },
    control: {
      ...scope,
      state: role === 'owner' ? 'preparing' : 'operating',
      staffDeadline: now + 86400000,
      calendar: createPerformanceCalendar(scope, '2026-11-22', 'Asia/Tokyo', 1),
      ...(role === 'owner' ? { ownerUid: humanUid } : {}),
    },
  };
  const response = await fetch(
    `http://127.0.0.1:9100/environments/${environmentId}/performances/${targetPerformanceId}.json?ns=${project}-default-rtdb`,
    {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer owner',
      },
      body: JSON.stringify(data),
    },
  );
  expect(response.status).toBe(200);
}

function config(environmentId) {
  return {
    schemaVersion: 1,
    appVersion: '0.1.0',
    environmentId,
    environmentType: 'evaluation-firebase',
    environmentName: 'ローカル認可試験',
    firebase: {
      apiKey: 'demo-key',
      projectId: project,
      appId: 'demo-web',
      authDomain: 'localhost',
      databaseURL: `https://${project}-default-rtdb.firebaseio.com/`,
    },
  };
}

/** 独立したブラウザーの本人・端末資格を作り、指定された公演環境へ接続する。 */
async function signedIn(page, targetEnvironmentId = randomUUID(), entry = '/') {
  const person = await createPerson(),
    environmentId = targetEnvironmentId,
    settings = config(environmentId);
  await page.goto('http://127.0.0.1:4181' + entry);
  if (entry !== '/') await page.waitForFunction(() => window.deviceFixtureReady === true);
  const deviceUid = await page.evaluate(
    async ({ settings, person }) => {
      const module = await import('/src/adapters/firebase/principals.ts');
      const principals = module.createFirebasePrincipals(settings, 9291);
      await module.signInHumanPassword(principals, person.email, person.password);
      const deviceUid = await module.ensureDeviceIdentity(principals);
      window.testPrincipals = principals;
      return deviceUid;
    },
    { settings, person },
  );
  return { person, environmentId, settings, deviceUid };
}

test('PERF111-S01 管理者が製品SDKで公演を初期化し、最新データ版で準備確認を保存する', async ({ page }) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner');
  await page.evaluate(
    async ({ environmentId, performanceId, identity }) => {
      const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
      const principals = window.testPrincipals;
      await linkFictionalGoogle(principals, identity);

      const port = await createAuthorizationPort(principals, { environmentId, performanceId }, {
        emulatorDatabasePort: 9100,
      });
      try {
        await port.issueSession(Date.now() + 3600000);
        await port.initializePerformanceControl();
        await port.initializePerformanceBusiness(1);
      } finally {
        port.dispose();
      }
    },
    { environmentId: f.environmentId, performanceId, identity: { sub: randomUUID(), email: f.person.email } },
  );

  const root = `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}`;
  const query = `ns=${project}-default-rtdb`;
  const response = await fetch(
    `${root}/control.json?${query}`,
    { headers: { authorization: 'Bearer owner' } },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ownerUid: f.person.uid,
    state: 'preparing',
    controlRevision: 1,
    businessSchemaVersion: 3,
    layoutSchemaVersion: 2,
    initializedAt: expect.any(Number),
    businessInitializedFromRevision: 1,
  });
  const emptyBusiness = await fetch(`${root}/event.json?${query}`, {
    headers: { authorization: 'Bearer owner' },
  });
  expect(await emptyBusiness.json()).toEqual({
    commit: { revision: 1, operationId: 'initialize' },
    roster: { count: 0 },
    reception: { '0000000000': 1 },
  });

  // 初回公開の製品経路は後続のため、版だけを試験で投入する。
  const seeded = await fetch(`${root}.json?${query}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify({ 'event/commit/revision': 4, 'head/revision': 1, 'head/viewRevision': 2 }),
  });
  expect(seeded.status).toBe(200);
  await page.evaluate(async (scope) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
    try {
      window.savedPreparationBasis = await port.readReceptionPreparationBasis();
      await port.confirmReceptionPreparation(window.savedPreparationBasis);
    } finally {
      port.dispose();
    }
  }, { environmentId: f.environmentId, performanceId });
  const preparation = await fetch(`${root}/receptionPreparation.json?${query}`, {
    headers: { authorization: 'Bearer owner' },
  });
  expect(preparation.status).toBe(200);
  expect(await preparation.json()).toMatchObject({
    environmentId: f.environmentId,
    performanceId,
    controlRevision: 1,
    dataVersion: { commitRevision: 4, layoutRevision: 1, viewRevision: 2, calendarRevision: 1 },
    humanUid: f.person.uid,
    deviceUid: f.deviceUid,
    confirmedAt: expect.any(Number),
  });

  const corrected = await fetch(`${root}/control/calendar.json?${query}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify(createPerformanceCalendar({ environmentId: f.environmentId, performanceId }, '2026-11-23', 'Asia/Tokyo', 2)),
  });
  expect(corrected.status).toBe(200);
  const checkedAgain = await page.evaluate(async (scope) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
    try {
      const stale = await Promise.allSettled([port.confirmReceptionPreparation(window.savedPreparationBasis)]);
      const current = await port.readReceptionPreparationBasis();
      await port.confirmReceptionPreparation(current);

      return { oldResult: stale[0].status, current };
    } finally {
      port.dispose();
    }
  }, { environmentId: f.environmentId, performanceId });
  expect(checkedAgain).toMatchObject({ oldResult: 'rejected', current: { dataVersion: { calendarRevision: 2 } } });

  // 開始済みの状態だけを投入し、停止と結果照会は通常の端末資格で実行する。
  const firstReceptionStartedAt = Date.now() - 1000;
  const operating = await fetch(`${root}/control.json?${query}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify({ state: 'operating', controlRevision: 2, firstReceptionStartedAt }),
  });
  expect(operating.status).toBe(200);
  const operationId = randomUUID();
  const result = await page.evaluate(async ({ scope, operationId }) => {
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const port = await createAuthorizationPort(window.testPrincipals, scope, { emulatorDatabasePort: 9100 });
    try {
      await port.stopReception(2, operationId);
      return await port.readReceptionStopResult(operationId);
    } finally {
      port.dispose();
    }
  }, { scope: { environmentId: f.environmentId, performanceId }, operationId });
  expect(result).toMatchObject({ operationId, state: 'stopped', controlRevision: 3, firstReceptionStartedAt });
});

test('PERF111-S02 製品SDKで会場を別公演へコピーし、元の変更を反映しない', async ({ page }) => {
  const f = await signedIn(page);
  const targetPerformanceId = randomUUID();
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner');
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner', targetPerformanceId);

  const copied = await page.evaluate(async ({ environmentId, performanceId, targetPerformanceId, identity }) => {
    const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const principals = window.testPrincipals;
    await linkFictionalGoogle(principals, identity);
    const source = await createAuthorizationPort(principals, { environmentId, performanceId }, {
      emulatorDatabasePort: 9100,
    });
    const target = await createAuthorizationPort(principals, {
      environmentId,
      performanceId: targetPerformanceId,
    }, { emulatorDatabasePort: 9100 });

    try {
      await source.issueSession(Date.now() + 3600000);
      await target.issueSession(Date.now() + 3600000);
      await source.savePerformanceVenue(0, '架空ホール', '架空市1丁目');
      const original = await target.readPerformanceVenue(performanceId);
      await target.copyPerformanceVenue(original);
      await source.savePerformanceVenue(1, '架空ホール改称', '架空市2丁目');
      return await target.readPerformanceVenue(targetPerformanceId);
    } finally {
      source.dispose();
      target.dispose();
    }
  }, {
    environmentId: f.environmentId,
    performanceId,
    targetPerformanceId,
    identity: { sub: randomUUID(), email: f.person.email },
  });

  expect(copied).toMatchObject({
    performanceId: targetPerformanceId,
    name: '架空ホール',
    address: '架空市1丁目',
    revision: 1,
    sourcePerformanceId: performanceId,
    sourceRevision: 1,
  });
});

test('IMG244-S01 実画像を製品SDKで準備・公開し、端末保存失敗から同じIDで復帰する', async ({ page }) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid, 'owner');
  const rootUrl = `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}`;
  const query = `ns=${project}-default-rtdb`;
  const configured = await fetch(`${rootUrl}/control/calendar.json?${query}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify(createPerformanceCalendar({ environmentId: f.environmentId, performanceId }, '2099-10-10', 'UTC', 1)),
  });
  expect(configured.status).toBe(200);
  const saved = await page.evaluate(async ({ scope, identity }) => {
    const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    const { createAuthorizationPort } = await import('/src/adapters/firebase/authorization-port.ts');
    const { prepareVenueImage } = await import('/src/domain/seats/venue-image.ts');
    const { createVenueImageStore } = await import('/src/storage/venue-images.ts');
    const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
    const principals = window.testPrincipals;
    await linkFictionalGoogle(principals, identity);
    const port = await createAuthorizationPort(principals, scope, { emulatorDatabasePort: 9100 });
    try {
      await port.issueSession(Date.now() + 3600000);
      await port.initializePerformanceControl();
      const { snapshot } = await port.fetchCurrent();
      const binding = { ...scope, humanUid: snapshot.role.humanUid, deviceUid: snapshot.device.deviceUid, storageEpoch: snapshot.device.storageEpoch };
      await ensureDeviceKey(binding, true);
      const store = createVenueImageStore(binding, () => {});
      const canvas = document.createElement('canvas');
      canvas.width = 160; canvas.height = 80;
      const draw = canvas.getContext('2d');
      draw.fillStyle = '#326560'; draw.fillRect(0, 0, 160, 80);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const payload = await prepareVenueImage(scope, bytes, 'image/png', 0, crypto.randomUUID());
      const failure = await Promise.allSettled([port.images.publish('0', 'a', payload, {
        prepare: store.prepare,
        /** サーバー確定直後の端末保存不足を注入し、未解決本文を残す。 */
        async confirm() { throw Error('FICTIONAL_CONFIRM_QUOTA'); },
      })]);
      const pending = await store.readUpload('0');
      const result = await port.images.publish('0', 'a', payload, store);
      const current = await port.images.readCurrent('0');
      await store.saveImage('0', current.head, current.payload, 0);
      const local = await store.readImage('0');
      const next = await prepareVenueImage(scope, bytes, 'image/png', 1, crypto.randomUUID());
      const second = await port.images.publish('0', 'b', next, store);
      const replaced = await port.images.readCurrent('0');
      await store.saveImage('0', replaced.head, replaced.payload, 1);
      const keyResult = await store.readUpload('0');
      await port.images.collect('0', 'a');

      return { failure: failure[0].status, pending: pending.status, firstRevision: result.revision, firstControlRevision: result.controlRevision,
        cachedRevision: local.head.revision, blobSize: local.blob.size, secondRevision: second.revision,
        secondControlRevision: second.controlRevision, journalCompact: keyResult.status === 'confirmed' && !Object.hasOwn(keyResult, 'payload') };
    } finally {
      port.dispose();
    }
  }, { scope: { environmentId: f.environmentId, performanceId }, identity: { sub: randomUUID(), email: f.person.email } });
  expect(saved).toMatchObject({ failure: 'rejected', pending: 'prepared', firstRevision: 1, firstControlRevision: 2,
    cachedRevision: 1, secondRevision: 2, secondControlRevision: 3, journalCompact: true });
  expect(saved.blobSize).toBeGreaterThan(0);
  const response = await fetch(`${rootUrl}/images/0/operations.json?${query}`, { headers: { authorization: 'Bearer owner' } });
  expect(response.status).toBe(200);
  expect(Object.keys(await response.json())).toHaveLength(2);
});

test('AUTH110-S01 本人・端末のAuthを分離し、準備時だけ認証状態を永続化する', async ({ page }) => {
  const f = await signedIn(page);
  const first = await page.evaluate(async () => {
    const module = await import('/src/adapters/firebase/principals.ts');
    const principals = window.testPrincipals;
    const identity = await module.readHumanIdentity(principals);
    await module.setPreparedPersistence(principals, true);
    return {
      uid: identity.uid,
      provider: identity.provider,
      verified: identity.emailVerified,
      differentApps: principals.humanApp.name !== principals.deviceApp.name,
      anonymousDevice: principals.deviceAuth.currentUser.isAnonymous,
    };
  });
  expect(first).toEqual({
    uid: f.person.uid,
    provider: 'password',
    verified: true,
    differentApps: true,
    anonymousDevice: true,
  });
  expect(f.deviceUid).not.toBe(f.person.uid);
  await page.reload();
  const restored = await page.evaluate(async (settings) => {
    const module = await import('/src/adapters/firebase/principals.ts');
    const principals = module.createFirebasePrincipals(settings, 9291);
    const identity = await module.readHumanIdentity(principals);
    const deviceUid = await module.ensureDeviceIdentity(principals);
    await module.signOutHuman(principals);
    return {
      uid: identity.uid,
      deviceUid,
      signedOut: principals.humanAuth.currentUser === null,
      retainedDevice: principals.deviceAuth.currentUser.uid === deviceUid,
    };
  }, f.settings);
  expect(restored).toEqual({
    uid: f.person.uid,
    deviceUid: f.deviceUid,
    signedOut: true,
    retainedDevice: true,
  });
});

test('AUTH110-S02 製品SDKで本人証跡を発行し、現在認可を取得する', async ({ page }) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  const result = await page.evaluate(
    async ({ environmentId, performanceId }) => {
      const adapter = await import('/src/adapters/firebase/authorization-port.ts');
      const controllerModule = await import('/src/security/authorization-controller.ts');
      const port = await adapter.createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      const stored = await port.issueSession(Date.now() + 60000);
      const controller = new controllerModule.AuthorizationController(port, '0.1.0', () => {});
      await controller.reconnect();
      controller.access('qrReception')();
      window.testAuthorizationPort = port;
      window.testAuthorizationController = controller;
      return {
        state: controller.state,
        humanUid: stored.humanUid,
        deviceUid: stored.deviceUid,
        revision: stored.revision,
      };
    },
    { environmentId: f.environmentId, performanceId },
  );
  expect(result).toEqual({
    state: 'online',
    humanUid: f.person.uid,
    deviceUid: f.deviceUid,
    revision: 1,
  });
  await page.evaluate(async () => {
    await window.testAuthorizationPort.revokeSession();
    window.testAuthorizationController.dispose();
    window.testAuthorizationPort.dispose();
  });
});

test('AUTH110-S03 停止の通知で通常操作をロックし、外部のFirebaseへ要求しない', async ({ page }) => {
  const external = [];
  page.on('request', (request) => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(request.url()).hostname))
      external.push(new URL(request.url()).hostname);
  });
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  await page.evaluate(
    async ({ environmentId, performanceId }) => {
      const { createAuthorizationPort } = await import(
        '/src/adapters/firebase/authorization-port.ts'
      );
      const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
      const port = await createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      await port.issueSession(Date.now() + 60000);
      const controller = new AuthorizationController(port, '0.1.0', () => {});
      await controller.reconnect();
      window.testAuthorizationPort = port;
      window.testAuthorizationController = controller;
    },
    { environmentId: f.environmentId, performanceId },
  );
  const response = await fetch(
    `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}/devices/${f.deviceUid}/active.json?ns=${project}-default-rtdb`,
    {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer owner',
      },
      body: 'false',
    },
  );
  expect(response.status).toBe(200);
  await expect
    .poll(() => page.evaluate(() => window.testAuthorizationController.state))
    .toBe('locked');
  expect(
    await page.evaluate(() => {
      try {
        window.testAuthorizationController.access('qrReception');
        return false;
      } catch {
        return true;
      }
    }),
  ).toBe(true);
  expect(external).toEqual([]);
  await page.evaluate(() => {
    window.testAuthorizationController.dispose();
    window.testAuthorizationPort.dispose();
  });
});

test('DD96-S01 同じ本人UIDのGoogle連携後、固定入力を暗号化して役割を一体確定する', async ({
  page,
}) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  const uid = await page.evaluate(
    async (identity) => {
      const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      return linkFictionalGoogle(window.testPrincipals, identity);
    },
    { sub: randomUUID(), email: f.person.email },
  );
  expect(uid).toBe(f.person.uid);
  const now = Date.now(),
    targetUid = `fictional-target-${randomUUID()}`;
  const targetDeviceUid = `fictional-device-${randomUUID()}`;
  const updates = {
    [`roles/${f.person.uid}/role`]: 'owner',
    [`devices/${f.deviceUid}/preparedRole`]: 'owner',
    [`devices/${targetDeviceUid}`]: {
      environmentId: f.environmentId,
      performanceId,
      schemaVersion: 2,
      deviceUid: targetDeviceUid,
      humanUid: targetUid,
      active: true,
      approved: true,
      retired: false,
      storageEpoch: randomUUID(),
      preparedRole: 'receptionist',
      preparedRoleRevision: 1,
    },
    [`roles/${targetUid}`]: {
      environmentId: f.environmentId,
      performanceId,
      humanUid: targetUid,
      role: 'receptionist',
      active: true,
      revision: 1,
      startsAt: now - 1000,
      endsAt: now + 3600000,
    },
  };
  const response = await fetch(
    `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}.json?ns=${project}-default-rtdb`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify(updates),
    },
  );
  expect(response.status).toBe(200);
  const result = await page.evaluate(
    async ({ environmentId, performanceId, targetUid, targetDeviceUid, operationId }) => {
      const { createAuthorizationPort } = await import(
        '/src/adapters/firebase/authorization-port.ts'
      );
      const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const { createAuthorizationOperationJournal } = await import(
        '/src/storage/authorization-operations.ts'
      );
      const port = await createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      await port.issueSession(Date.now() + 60000);
      const controller = new AuthorizationController(port, '0.1.0', () => {});
      await controller.reconnect();
      const { snapshot } = await port.fetchCurrent();
      const keyScope = {
        environmentId,
        performanceId,
        deviceUid: snapshot.deviceAuthUid,
        humanUid: snapshot.role.humanUid,
        storageEpoch: snapshot.device.storageEpoch,
      };
      await ensureDeviceKey(keyScope, true);
      const journal = createAuthorizationOperationJournal(keyScope);
      const authorized = controller.access('manageRoles');
      await port.roles.saveRoleRequest(
        targetUid,
        {
          operationId,
          expectedRevision: 1,
          nextRole: 'temporary',
          startsAt: Date.now() - 1000,
          endsAt: Date.now() + 300000,
        },
        journal,
        authorized,
      );
      const saved = await journal.read(operationId, authorized);
      const first = await port.roles.commit(operationId, journal, authorized);
      const repeated = await port.roles.commit(operationId, journal, authorized);
      const target = await port.roles.target(targetUid);
      const { TEMPORARY_PERMISSIONS } = await import('/src/domain/authorization/types.ts');
      const cancellationId = crypto.randomUUID();
      await port.roles.savePermissionInput(
        targetUid,
        {
          operationId: cancellationId,
          expectedRevision: 2,
          revoke: true,
          validFrom: Date.now() - 500,
          validUntil: Date.now() + 60000,
          permissions: Object.fromEntries(TEMPORARY_PERMISSIONS.map((key) => [key, true])),
        },
        journal,
        authorized,
      );
      const cancelled = await port.roles.cancel(cancellationId, journal, authorized);
      const deviceOperationId = crypto.randomUUID();
      await port.devices.prepare(
        {
          operationId: deviceOperationId,
          targetDeviceUid,
          expectedRevision: 1,
          kind: 'stop',
          replacementDeviceUid: '',
        },
        journal,
        authorized,
      );
      const stopped = await port.devices.commit(deviceOperationId, journal, authorized);
      controller.dispose();
      port.dispose();
      return {
        savedKind: saved.kind,
        first: first.operationId,
        repeated: repeated.operationId,
        revision: target.revision,
        role: target.role,
        cancelled: cancelled.status,
        stopped: stopped.nextActive === false,
      };
    },
    {
      environmentId: f.environmentId,
      performanceId,
      targetUid,
      targetDeviceUid,
      operationId: randomUUID(),
    },
  );
  expect(result.savedKind).toBe('roleChange');
  expect(result.first).toBe(result.repeated);
  expect(result.revision).toBe(2);
  expect(result.role).toBe('temporary');
  expect(result.cancelled).toBe('cancelled');
  expect(result.stopped).toBe(true);
});

test('CONF069-S01 SDKの管理者引継ぎで旧画面をロックし、新管理者の追加準備前は管理を拒否する', async ({
  page,
  context,
}) => {
  const f = await signedIn(page),
    successor = await createPerson();
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  const successorPage = await context.newPage();
  await successorPage.goto('http://127.0.0.1:4181/');
  const successorDevice = await successorPage.evaluate(
    async ({ settings, person, googleSub }) => {
      const module = await import('/src/adapters/firebase/principals.ts');
      const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      const principals = module.createFirebasePrincipals(settings, 9291);
      await module.signInHumanPassword(principals, person.email, person.password);
      await linkFictionalGoogle(principals, { sub: googleSub, email: person.email });
      window.testPrincipals = principals;
      return module.ensureDeviceIdentity(principals);
    },
    { settings: f.settings, person: successor, googleSub: randomUUID() },
  );
  await page.evaluate(
    async (identity) => {
      const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
      await linkFictionalGoogle(window.testPrincipals, identity);
    },
    { sub: randomUUID(), email: f.person.email },
  );
  const now = Date.now(),
    operationId = randomUUID();
  const updates = {
    [`roles/${f.person.uid}/role`]: 'owner',
    [`devices/${f.deviceUid}/preparedRole`]: 'owner',
    'control/ownerUid': f.person.uid,
    [`roles/${successor.uid}`]: {
      environmentId: f.environmentId,
      performanceId,
      humanUid: successor.uid,
      role: 'deputy',
      active: true,
      revision: 1,
      startsAt: now - 1000,
      endsAt: now + 3600000,
    },
    [`devices/${successorDevice}`]: {
      environmentId: f.environmentId,
      performanceId,
      schemaVersion: 2,
      deviceUid: successorDevice,
      humanUid: successor.uid,
      active: true,
      approved: true,
      retired: false,
      storageEpoch: randomUUID(),
      preparedRole: 'deputy',
      preparedRoleRevision: 1,
    },
  };
  const seeded = await fetch(
    `http://127.0.0.1:9100/environments/${f.environmentId}/performances/${performanceId}.json?ns=${project}-default-rtdb`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify(updates),
    },
  );
  expect(seeded.status).toBe(200);
  const setup = async (page, owner) =>
    page.evaluate(
      async ({ environmentId, performanceId, owner }) => {
        const { createAuthorizationPort } = await import(
          '/src/adapters/firebase/authorization-port.ts'
        );
        const { AuthorizationController } = await import(
          '/src/security/authorization-controller.ts'
        );
        const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
        const { createAuthorizationOperationJournal } = await import(
          '/src/storage/authorization-operations.ts'
        );
        const port = await createAuthorizationPort(
          window.testPrincipals,
          { environmentId, performanceId },
          { emulatorDatabasePort: 9100 },
        );
        await port.issueSession(Date.now() + 60000);
        const controller = new AuthorizationController(port, '0.1.0', () => {});
        await controller.reconnect();
        const { snapshot } = await port.fetchCurrent();
        const keyScope = {
          environmentId,
          performanceId,
          deviceUid: snapshot.deviceAuthUid,
          humanUid: snapshot.role.humanUid,
          storageEpoch: snapshot.device.storageEpoch,
        };
        if (owner) {
          await ensureDeviceKey(keyScope, true);
          window.testJournal = createAuthorizationOperationJournal(keyScope);
        }
        window.testAuthorizationPort = port;
        window.testAuthorizationController = controller;
      },
      { environmentId: f.environmentId, performanceId, owner },
    );
  await setup(page, true);
  await setup(successorPage, false);
  await page.evaluate(
    async (input) => {
      const authorized = window.testAuthorizationController.access('handoverOwner');
      window.testHandoverAuthorization = authorized;
      await window.testAuthorizationPort.ownerHandover.prepare(
        input,
        window.testJournal,
        authorized,
      );
    },
    {
      operationId,
      targetUid: successor.uid,
      successorDeviceUid: successorDevice,
      previousOwnerDisposition: 'deputy',
    },
  );
  await successorPage.evaluate(
    async (id) => window.testAuthorizationPort.ownerHandover.accept(id),
    operationId,
  );
  const result = await page.evaluate(
    async (id) =>
      window.testAuthorizationPort.ownerHandover.commit(
        id,
        window.testJournal,
        window.testHandoverAuthorization,
      ),
    operationId,
  );
  expect(result.targetUid).toBe(successor.uid);
  expect(result.targetResultingRevision).toBe(2);
  await expect
    .poll(() => page.evaluate(() => window.testAuthorizationController.state))
    .toBe('locked');
  const waiting = await successorPage.evaluate(async () => {
    const controller = window.testAuthorizationController;
    await controller.reconnect();
    try {
      controller.access('manageRoles');
      return false;
    } catch {
      return true;
    }
  });
  expect(waiting).toBe(true);
  for (const currentPage of [page, successorPage])
    await currentPage.evaluate(() => {
      window.testAuthorizationController.dispose();
      window.testAuthorizationPort.dispose();
    });
  await successorPage.close();
});

test('AUTH110-S04 SDKのキャッシュがあっても、切断後にオンライン認可の再確認を成功にしない', async ({
  page,
}) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  const result = await page.evaluate(
    async ({ environmentId, performanceId }) => {
      const { createAuthorizationPort } = await import(
        '/src/adapters/firebase/authorization-port.ts'
      );
      const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
      const { disconnectFictionalDevice } = await import('/tests/emulator/sdk-fixture.mjs');
      const port = await createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      await port.issueSession(Date.now() + 60000);
      const controller = new AuthorizationController(port, '0.1.0', () => {});
      await controller.reconnect();
      controller.access('receptionRead')();
      disconnectFictionalDevice(window.testPrincipals);
      let denied = false;
      try {
        await controller.reconnect();
      } catch {
        denied = true;
      }
      const state = controller.state;
      controller.dispose();
      port.dispose();
      return { denied, state };
    },
    { environmentId: f.environmentId, performanceId },
  );
  expect(result).toEqual({ denied: true, state: 'locked' });
});

test('AUTH110-S05 セッション保存が使えなければ、未準備のまま長期保存へ逃げない', async ({
  page,
}) => {
  await page.goto('http://127.0.0.1:4181/');
  const code = await page.evaluate(async (settings) => {
    const module = await import('/src/adapters/firebase/principals.ts');
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (...args) {
      if (this === sessionStorage)
        throw new DOMException('fictional disabled storage', 'SecurityError');
      return setItem.apply(this, args);
    };
    try {
      module.createFirebasePrincipals(settings, 9291);
      return 'unexpected success';
    } catch (error) {
      return error.code;
    } finally {
      Storage.prototype.setItem = setItem;
    }
  }, config(randomUUID()));
  expect(code).toBe('SESSION_PERSISTENCE_UNAVAILABLE');
});

test('AUTH110-S06 製品SDKで通常登録を承認し、管理者の追加端末は一回リンクでだけ承認する', async ({
  page,
  context,
}) => {
  const issuer = await signedIn(page),
    googleIdentity = { sub: randomUUID(), email: issuer.person.email };
  await seed(issuer.environmentId, issuer.person.uid, issuer.deviceUid);
  await page.evaluate(async (identity) => {
    const { linkFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
    await linkFictionalGoogle(window.testPrincipals, identity);
  }, googleIdentity);
  const rootUrl = `http://127.0.0.1:9100/environments/${issuer.environmentId}/performances/${performanceId}.json?ns=${project}-default-rtdb`;
  const admin = async (updates) => {
    const response = await fetch(rootUrl, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
      body: JSON.stringify(updates),
    });
    expect(response.status).toBe(200);
  };
  await admin({
    [`roles/${issuer.person.uid}/role`]: 'owner',
    [`devices/${issuer.deviceUid}/preparedRole`]: 'owner',
    'control/ownerUid': issuer.person.uid,
  });
  await page.evaluate(
    async ({ environmentId, performanceId }) => {
      const { createAuthorizationPort } = await import(
        '/src/adapters/firebase/authorization-port.ts'
      );
      const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
      const { ensureDeviceKey } = await import('/src/storage/device-vault.ts');
      const { createAuthorizationOperationJournal } = await import(
        '/src/storage/authorization-operations.ts'
      );
      const port = await createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      await port.issueSession(Date.now() + 120000);
      const controller = new AuthorizationController(port, '0.1.0', () => {});
      await controller.reconnect();
      const { snapshot } = await port.fetchCurrent();
      const scope = {
        environmentId,
        performanceId,
        deviceUid: snapshot.deviceAuthUid,
        humanUid: snapshot.role.humanUid,
        storageEpoch: snapshot.device.storageEpoch,
      };
      await ensureDeviceKey(scope, true);
      window.testAuthorizationPort = port;
      window.testAuthorizationController = controller;
      window.testJournal = createAuthorizationOperationJournal(scope);
    },
    { environmentId: issuer.environmentId, performanceId },
  );

  const openRegistration = async (person, google) => {
    const participant = await context.newPage();
    await participant.goto('http://127.0.0.1:4181/');
    const registration = await participant.evaluate(
      async ({ person, settings, google, performanceId }) => {
        const principalsModule = await import('/src/adapters/firebase/principals.ts');
        const { createAuthorizationPort } = await import(
          '/src/adapters/firebase/authorization-port.ts'
        );
        const principals = principalsModule.createFirebasePrincipals(settings, 9291);
        await principalsModule.signInHumanPassword(principals, person.email, person.password);
        if (google) {
          const { reauthenticateFictionalGoogle } = await import('/tests/emulator/sdk-fixture.mjs');
          await reauthenticateFictionalGoogle(principals, google);
        }
        const port = await createAuthorizationPort(
          principals,
          { environmentId: settings.environmentId, performanceId },
          { emulatorDatabasePort: 9100 },
        );
        window.testPrincipals = principals;
        window.testAuthorizationPort = port;
        const requested = await port.registration.request();
        const proof = await port.registration.bindHuman();
        return {
          deviceUid: requested.deviceUid,
          storageEpoch: requested.storageEpoch,
          humanUid: proof.humanUid,
        };
      },
      { person, settings: issuer.settings, google, performanceId },
    );
    return { participant, registration };
  };
  const staff = await createPerson(),
    now = Date.now();
  await admin({
    [`roles/${staff.uid}`]: {
      environmentId: issuer.environmentId,
      performanceId,
      humanUid: staff.uid,
      role: 'receptionist',
      active: true,
      revision: 1,
      startsAt: now - 1000,
      endsAt: now + 3600000,
    },
  });
  const regular = await openRegistration(staff, null);
  await page.evaluate(
    async (input) => {
      const port = window.testAuthorizationPort,
        access = window.testAuthorizationController.access('manageDevices');
      await port.devices.prepare(input, window.testJournal, access);
      await port.devices.commit(input.operationId, window.testJournal, access);
    },
    {
      operationId: randomUUID(),
      targetDeviceUid: regular.registration.deviceUid,
      expectedRevision: 1,
      kind: 'approve',
      replacementDeviceUid: '',
    },
  );
  const regularState = await regular.participant.evaluate(async () => {
    const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
    const port = window.testAuthorizationPort;
    await port.issueSession(Date.now() + 60000);
    const controller = new AuthorizationController(port, '0.1.0', () => {});
    await controller.reconnect();
    let denied = false;
    try {
      controller.access('qrReception');
    } catch {
      denied = true;
    }
    controller.dispose();
    return denied;
  });
  expect(regularState).toBe(true);

  const owner = await openRegistration(issuer.person, googleIdentity),
    operationId = randomUUID();
  const issued = await page.evaluate(
    async ({ targetDeviceUid, operationId }) => {
      const port = window.testAuthorizationPort,
        access = window.testAuthorizationController.access('manageDevices');
      const link = await port.ownerDeviceLinks.issue(
        targetDeviceUid,
        operationId,
        window.testJournal,
        access,
      );
      const fixed = await window.testJournal.read(operationId, access);
      return {
        token: link.token,
        digest: link.digest,
        fixedContainsToken: JSON.stringify(fixed).includes(link.token),
      };
    },
    { targetDeviceUid: owner.registration.deviceUid, operationId },
  );
  expect(issued.fixedContainsToken).toBe(false);
  const reader = await owner.participant.evaluate(async (token) => {
    const { takeOwnerDeviceToken } = await import(
      '/src/domain/authorization/device-registration.ts'
    );
    history.replaceState(null, '', '#owner-device-link=' + token);
    const opened = takeOwnerDeviceToken(new URL(location.href), () =>
      history.replaceState(null, '', '/'),
    );
    const reader = await window.testAuthorizationPort.ownerDeviceLinks.readToken(opened);
    return { operationId: reader.operationId, cleanHash: location.hash === '' };
  }, issued.token);
  expect(reader).toEqual({ operationId, cleanHash: true });
  const result = await owner.participant.evaluate(async (operationId) => {
    const port = window.testAuthorizationPort;
    const first = await port.ownerDeviceLinks.approve(operationId);
    const repeated = await port.ownerDeviceLinks.approve(operationId);
    return {
      first: first.operationId,
      repeated: repeated.operationId,
      epoch: first.storageEpoch,
      readers: (await port.ownerDeviceLinks.listReadLinks()).length,
    };
  }, operationId);
  expect(result).toEqual({
    first: operationId,
    repeated: operationId,
    epoch: owner.registration.storageEpoch,
    readers: 1,
  });
  const stored = await (
    await fetch(rootUrl, { headers: { authorization: 'Bearer owner' } })
  ).json();
  expect(JSON.stringify(stored).includes(issued.token)).toBe(false);
  expect(stored.devices[owner.registration.deviceUid].preparedRoleRevision).toBe(0);
  expect(stored.devices[owner.registration.deviceUid].storageEpoch).toBe(
    owner.registration.storageEpoch,
  );
  for (const participant of [regular.participant, owner.participant]) {
    await participant.evaluate(() => window.testAuthorizationPort.dispose());
    await participant.close();
  }
  await page.evaluate(() => {
    window.testAuthorizationController.dispose();
    window.testAuthorizationPort.dispose();
  });
});

test('AUTH110-S07 通常トークンの期限後も準備済み許可だけを復元し、オフラインで更新要求しない', async ({
  page,
  context,
}) => {
  const f = await signedIn(page);
  await seed(f.environmentId, f.person.uid, f.deviceUid);
  await page.evaluate(
    async ({ environmentId, performanceId }) => {
      const { createAuthorizationPort } = await import(
        '/src/adapters/firebase/authorization-port.ts'
      );
      const { createOfflineAuthorizationPort } = await import(
        '/src/adapters/firebase/offline-authorization-port.ts'
      );
      const { AuthorizationController } = await import('/src/security/authorization-controller.ts');
      const live = await createAuthorizationPort(
        window.testPrincipals,
        { environmentId, performanceId },
        { emulatorDatabasePort: 9100 },
      );
      await live.issueSession(Date.now() + 60000);
      const confirmed = await live.fetchCurrent();
      live.dispose();
      window.testConfirmedSnapshot = confirmed.snapshot;
      window.testOfflineFactory = createOfflineAuthorizationPort;
      window.testOfflineControllerClass = AuthorizationController;
    },
    { environmentId: f.environmentId, performanceId },
  );
  let authRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).port === '9291') authRequests++;
  });
  await context.setOffline(true);
  const result = await page.evaluate(async () => {
    const snapshot = window.testConfirmedSnapshot;
    const actualNow = Date.now,
      future = actualNow() + 13 * 3600000;
    Date.now = () => future;
    try {
      const port = await window.testOfflineFactory(window.testPrincipals, snapshot);
      const controller = new window.testOfflineControllerClass(port, '0.1.0', () => {});
      controller.useOffline(snapshot, {
        environmentId: snapshot.environmentId,
        performanceId: snapshot.performanceId,
        deviceUid: snapshot.deviceAuthUid,
        humanUid: snapshot.role.humanUid,
        storageEpoch: snapshot.device.storageEpoch,
        roleRevision: snapshot.role.revision,
        issuedAt: snapshot.session.issuedAt,
        expiresAt: snapshot.staffDeadline,
        appVersion: '0.1.0',
        dataRevision: 1,
      });
      controller.access('qrReception')();
      const state = controller.state;
      let managementDenied = false;
      try {
        controller.access('manageRoles');
      } catch {
        managementDenied = true;
      }
      controller.dispose();
      port.dispose();
      return { state, managementDenied };
    } finally {
      Date.now = actualNow;
    }
  });
  expect(result).toEqual({ state: 'offline', managementDenied: true });
  expect(authRequests).toBe(0);
});

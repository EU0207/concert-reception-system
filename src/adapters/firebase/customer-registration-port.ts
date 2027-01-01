// 来場者と新規購入者の登録を、固定操作IDと名簿版で一体確定する。

import { get, ref, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import type { AuthorizationSnapshot } from '../../domain/authorization/types.ts';
import { authorizeOnline } from '../../domain/authorization/policy.ts';
import { formatSeatDisplayName } from '../../domain/seats/display-name.ts';
import { checkScope, isId, nonnegative, positive, requireValue, text } from '../../domain/seats/validation.ts';
import { createAuthorizationOperationJournal } from '../../storage/authorization-operations.ts';

interface FixedCustomerRow {
  personId: string;
  buyerId: string;
  name: string;
  displayName: string;
  expectedRevision: number;
  expectedMembershipRevision: number;
}

interface FixedCustomerRegistration {
  operationId: string;
  rows: FixedCustomerRow[];
  commitRevision: number;
  rosterCount: number;
  customerRevision: number;
  controlRevision: number;
}

/** 固定入力をダイジェストへ変換する。 */
async function inputDigest(payload: FixedCustomerRegistration): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  try {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)),
      byte => byte.toString(16).padStart(2, '0')).join('');
  } finally {
    encoded.fill(0);
  }
}

/** 個別登録の通常SDKを作る。 */
export function createCustomerRegistrationPort(context: {
  scope: Scope; root: string; deviceDatabase: Database;
  fetchCurrent(): Promise<{ snapshot: AuthorizationSnapshot; serverNow: number }>;
  authorizationGeneration(): number;
}) {
  /** 現在認可と公演を照合する。 */
  async function authorize() {
    const { snapshot, serverNow } = await context.fetchCurrent();
    checkScope(snapshot, context.scope);
    authorizeOnline(snapshot, 'manageCustomers', serverNow);
    return snapshot;
  }

  /** 確定版と対象の名簿件数を一括取得する。 */
  async function basis() {
    await authorize();
    const [commit, roster, customer, control] = await Promise.all(
      ['event/commit/revision','event/roster/count','customer/head/revision','control/controlRevision'].map(async path =>
        (await get(ref(context.deviceDatabase, context.root + '/' + path))).val()));
    requireValue(positive(commit) && nonnegative(roster) && positive(control) && (customer === null || positive(customer)), 'CUSTOMER_BASIS_REQUIRED');
    return { commitRevision: commit, rosterCount: roster, customerRevision: customer ?? 0, controlRevision: control };
  }

  /** 管理画面で選択した購入者の正本とメンバー版を取得する。 */
  async function readBuyer(buyerId: string) {
    await authorize();
    requireValue(isId(buyerId), 'INVALID_CUSTOMER_IDS');
    const buyer = (await get(ref(context.deviceDatabase, `${context.root}/customer/buyers/${buyerId}`))).val();
    requireValue(buyer && typeof buyer.name === 'string' && positive(buyer.revision) && positive(buyer.membershipRevision), 'CUSTOMER_BUYER_REQUIRED');
    return { buyerId, name: buyer.name as string, revision: buyer.revision, membershipRevision: buyer.membershipRevision };
  }

  /** 操作IDから暗号化保存済みの固定入力を取り出す。 */
  async function fixedRegistration(operationId: string) {
    const actor = await authorize();
    const generation = context.authorizationGeneration();
    /** 認可変更後の復号と結果照会を拒否する。 */
    const assertAuthorized = () => requireValue(context.authorizationGeneration() === generation, 'AUTHORIZATION_CHANGED');
    requireValue(isId(operationId), 'INVALID_CUSTOMER_IDS');
    const journal = createAuthorizationOperationJournal({ ...context.scope, humanUid: actor.role.humanUid,
      deviceUid: actor.deviceAuthUid, storageEpoch: actor.device.storageEpoch }, 'customer-registration');
    const payload = await journal.read(operationId, assertAuthorized) as FixedCustomerRegistration | null;
    requireValue(payload && payload.operationId === operationId && Array.isArray(payload.rows) && payload.rows.length > 0,
      'CUSTOMER_OPERATION_REQUIRED');
    return { actor, payload, assertAuthorized };
  }

  /** 不明な結果の照会のみ行う。操作未確認時も再送しない。 */
  async function check(operationId: string) {
    const { actor, payload, assertAuthorized } = await fixedRegistration(operationId);
    const digest = await inputDigest(payload);
    assertAuthorized();
    const receipt = (await get(ref(context.deviceDatabase, `${context.root}/customer/operations/${operationId}`))).val();
    assertAuthorized();
    if (!receipt) return { status: 'notFound' as const };
    requireValue(receipt.kind === 'register' && receipt.source === 'individual' &&
      receipt.actorUid === actor.role.humanUid && receipt.deviceUid === actor.deviceAuthUid &&
      receipt.inputDigest === digest && receipt.resultRevision === payload.commitRevision + 1 &&
      receipt.customerRevision === payload.customerRevision + 1 && receipt.rowCount === payload.rows.length &&
      Object.keys(receipt.rows ?? {}).length === payload.rows.length &&
      payload.rows.every((row,index) => receipt.rows[row.personId]?.buyerId === row.buyerId &&
        receipt.rows[row.personId]?.rosterOrder === payload.rosterCount + index), 'CUSTOMER_OPERATION_CONFLICT');
    return { status: 'confirmed' as const, resultRevision: receipt.resultRevision as number,
      customerRevision: receipt.customerRevision as number };
  }

  /** 保存済み入力から明示的に操作を再開する。 */
  async function retry(operationId: string) {
    const { payload, assertAuthorized } = await fixedRegistration(operationId);
    const inputs = payload.rows.map(row => ({
      name: row.name, displayName: row.displayName, personId: row.personId, buyerId: row.buyerId,
      ...(row.expectedRevision ? { existingBuyer: { revision: row.expectedRevision,
        membershipRevision: row.expectedMembershipRevision } } : {}),
    }));
    assertAuthorized();
    return commitRegistration(operationId, inputs, { commitRevision: payload.commitRevision, rosterCount: payload.rosterCount,
      customerRevision: payload.customerRevision, controlRevision: payload.controlRevision }, assertAuthorized);
  }

  /** 確認済みの全行を一度に固定し、同じ操作IDで一体確定する。 */
  async function commitRegistration(operationId: string, inputs: {
    name: string; displayName?: string; personId: string; buyerId: string;
    existingBuyer?: { revision: number; membershipRevision: number };
  }[], expected: Awaited<ReturnType<typeof basis>>, assertOriginalAuthorization?: () => void) {
    const actor = await authorize();
    assertOriginalAuthorization?.();
    const generation = context.authorizationGeneration();
    /** 認可変更後に保存や送信が進行することを防ぐ。 */
    const assertAuthorized = () => requireValue(context.authorizationGeneration() === generation, 'AUTHORIZATION_CHANGED');
    requireValue(isId(operationId) && inputs.length > 0, 'INVALID_CUSTOMER_IDS');
    requireValue(positive(expected.commitRevision + 1) && positive(expected.commitRevision) &&
      positive(expected.controlRevision) && nonnegative(expected.rosterCount) &&
      nonnegative(expected.customerRevision) && positive(expected.customerRevision + 1) &&
      nonnegative(expected.rosterCount + inputs.length), 'INVALID_CUSTOMER_BASIS');

    const revision = expected.commitRevision + 1, customerRevision = expected.customerRevision + 1;
    const rows: Record<string, { buyerId: string; rosterOrder: number }> = {};
    const buyers: Record<string, { personId: string; expectedRevision: number; expectedMembershipRevision: number }> = {};
    const buyerNames = new Map<string, string>();
    const path = `customer/operations/${operationId}`;
    const writes: Record<string, unknown> = {
      'event/commit': { revision, operationId },
      'event/roster/count': expected.rosterCount + inputs.length,
      'event/reception/0000000000': revision,
      'customer/schemaVersion': 1,
      'customer/head': { revision: customerRevision, operationId },
    };
    const counts=new Map<string,number>(),ordinals=new Map<string,number>();
    for(const input of inputs)counts.set(input.buyerId,(counts.get(input.buyerId)??0)+1);
    const normalized = inputs.map((input, index) => {
      const { personId, buyerId } = input;
      requireValue(isId(personId) && isId(buyerId) && !rows[personId], 'INVALID_CUSTOMER_IDS');
      const name = input.name.trim();
      text(name, 50, 'INVALID_CUSTOMER_NAME');
      const ordinal=(ordinals.get(buyerId)??0)+1;ordinals.set(buyerId,ordinal);
      const suffix=(counts.get(buyerId)??0)>1?String(ordinal):'';
      const compact=Array.from(name.replace(/[ 　]/gu,''));
      const defaultName=compact.slice(0,Math.max(1,6-suffix.length)).join('')+suffix;
      const displayName=formatSeatDisplayName(input.displayName?.trim()||defaultName).raw;
      const expectedRevision = input.existingBuyer?.revision ?? 0;
      const expectedMembershipRevision = input.existingBuyer?.membershipRevision ?? 0;
      requireValue(!input.existingBuyer || (positive(expectedRevision) && positive(expectedMembershipRevision) &&
        positive(expectedMembershipRevision + 1)), 'INVALID_BUYER_BASIS');
      const rosterOrder = expected.rosterCount + index;
      rows[personId] = { buyerId, rosterOrder };
      const registeredBuyer = buyers[buyerId];
      if (registeredBuyer) {
        requireValue(registeredBuyer.expectedRevision === expectedRevision &&
          registeredBuyer.expectedMembershipRevision === expectedMembershipRevision && buyerNames.get(buyerId) === name,
          'CUSTOMER_BUYER_CONFLICT');
      } else {
        buyers[buyerId] = { personId, expectedRevision, expectedMembershipRevision };
        buyerNames.set(buyerId, name);
        writes[`customer/buyers/${buyerId}`] = { name, revision: customerRevision,
          membershipRevision: expectedMembershipRevision + 1, operationId };
      }
      writes[`event/roster/byOrder/n${rosterOrder}`] = personId;
      writes[`event/people/${personId}`] = { active: true, seatId: 'none', displayName, rosterOrder, revision };
      writes[`event/profiles/${personId}`] = { name, displayName, paid: false, revision };
      writes[`customer/personBuyers/${personId}`] = buyerId;
      writes[`customer/buyerMembers/${buyerId}/${personId}`] = true;
      return { personId, buyerId, name, displayName, expectedRevision, expectedMembershipRevision };
    });
    const payload = { operationId, rows: normalized, commitRevision: expected.commitRevision,
      rosterCount: expected.rosterCount, customerRevision: expected.customerRevision, controlRevision: expected.controlRevision };
    const digest = await inputDigest(payload);
    const receipt = { kind: 'register', source: 'individual', rowCount: inputs.length, rows, buyers,
      expectedCommitRevision: expected.commitRevision, expectedCustomerRevision: expected.customerRevision,
      expectedControlRevision: expected.controlRevision, expectedRosterCount: expected.rosterCount, resultRevision: revision,
      customerRevision, actorUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, inputDigest: digest };
    writes[path] = { ...receipt, committedAt: serverTimestamp() };

    // SDK一回の書込み上限を越える案は分割して部分確定せず、通信前に拒否する。
    requireValue(new TextEncoder().encode(JSON.stringify(writes)).byteLength < 16_000_000, 'CUSTOMER_WRITE_BUDGET');
    const journal = createAuthorizationOperationJournal({ ...context.scope, humanUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid,
      storageEpoch: actor.device.storageEpoch }, 'customer-registration');
    const previous = await journal.read(operationId, assertAuthorized);
    await journal.save(operationId, payload, assertAuthorized);

    /** 不変の対象・版・入力ダイジェストを照合して二重確定を防止する。 */
    function receiptMatches(stored: typeof receipt | null) {
      if (!stored || !stored.rows || !stored.buyers) return false;
      const { rows: storedRows, buyers: storedBuyers, ...rest } = stored;
      const { rows: expectedRows, buyers: expectedBuyers, ...expectedRest } = receipt;
      return Object.entries(expectedRest).every(([key, value]) => rest[key as keyof typeof rest] === value) &&
        Object.keys(storedRows).length === Object.keys(expectedRows).length &&
        Object.keys(storedBuyers).length === Object.keys(expectedBuyers).length &&
        Object.entries(expectedRows).every(([key, row]) => storedRows[key]?.buyerId === row.buyerId &&
          storedRows[key]?.rosterOrder === row.rosterOrder) &&
        Object.entries(expectedBuyers).every(([key, buyer]) => storedBuyers[key]?.personId === buyer.personId &&
          storedBuyers[key]?.expectedRevision === buyer.expectedRevision &&
          storedBuyers[key]?.expectedMembershipRevision === buyer.expectedMembershipRevision);
    }

    assertAuthorized();
    if (previous) {
      const stored = (await get(ref(context.deviceDatabase, context.root + '/' + path))).val();
      assertAuthorized();
      if (receiptMatches(stored)) return receipt;
      requireValue(!stored, 'CUSTOMER_OPERATION_CONFLICT');
    }
    try {
      await update(ref(context.deviceDatabase, context.root), writes);
    } catch (error) {
      const stored = (await get(ref(context.deviceDatabase, context.root + '/' + path)).catch(() => { throw error; })).val();
      if (!receiptMatches(stored)) throw error;
    }
    assertAuthorized();
    return receipt;
  }

  /** 新規操作の入口も明示再開と同じ確定処理を使う。 */
  async function registerBatch(operationId: string, inputs: Parameters<typeof commitRegistration>[1],
    expected: Awaited<ReturnType<typeof basis>>) {
    return commitRegistration(operationId, inputs, expected);
  }

  /** 一人の登録にも同じ全件確定処理を使う。 */
  async function register(input: Parameters<typeof registerBatch>[1][number] & { operationId: string },
    expected: Awaited<ReturnType<typeof basis>>) {
    return registerBatch(input.operationId, [input], expected);
  }

  return { basis, readBuyer, register, registerBatch, check, retry };
}

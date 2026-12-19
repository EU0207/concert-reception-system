// 来場者と新規購入者の登録を、固定操作IDと名簿版で一体確定する。

import { get, ref, update, serverTimestamp } from 'firebase/database';
import type { Database } from 'firebase/database';
import type { Scope } from '../../domain/seats/types.ts';
import type { AuthorizationSnapshot } from '../../domain/authorization/types.ts';
import { authorizeOnline } from '../../domain/authorization/policy.ts';
import { formatSeatDisplayName } from '../../domain/seats/display-name.ts';
import { checkScope, isId, nonnegative, positive, requireValue, text } from '../../domain/seats/validation.ts';
import { createAuthorizationOperationJournal } from '../../storage/authorization-operations.ts';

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

  /** 新しい独立の購入者または明示選択済みの既存購入者に、一人分の名簿行を登録する。 */
  async function register(input: { name: string; displayName?: string; operationId: string; personId: string; buyerId: string;
    existingBuyer?: { revision: number; membershipRevision: number } },
    expected: Awaited<ReturnType<typeof basis>>) {
    const actor = await authorize();
    const generation = context.authorizationGeneration();
    /** 認可変更後に保存や送信が進行することを防ぐ。 */
    const assertAuthorized = () => requireValue(context.authorizationGeneration() === generation, 'AUTHORIZATION_CHANGED');
    requireValue(isId(input.operationId) && isId(input.personId) && isId(input.buyerId), 'INVALID_CUSTOMER_IDS');
    text(input.name.trim(), 50, 'INVALID_CUSTOMER_NAME');
    const name = input.name.trim();
    const displayName = formatSeatDisplayName(input.displayName?.trim() || name).raw;
    requireValue(positive(expected.commitRevision) && positive(expected.controlRevision) &&
      nonnegative(expected.rosterCount) && nonnegative(expected.customerRevision), 'INVALID_CUSTOMER_BASIS');
    const { operationId, personId, buyerId } = input;
    const expectedBuyerRevision = input.existingBuyer?.revision ?? 0;
    const expectedMembershipRevision = input.existingBuyer?.membershipRevision ?? 0;
    requireValue(!input.existingBuyer || (positive(expectedBuyerRevision) && positive(expectedMembershipRevision)), 'INVALID_BUYER_BASIS');
    const revision = expected.commitRevision + 1, customerRevision = expected.customerRevision + 1;
    const payload = { operationId, personId, buyerId, name, displayName,
      commitRevision: expected.commitRevision, rosterCount: expected.rosterCount,
      customerRevision: expected.customerRevision, controlRevision: expected.controlRevision,
      expectedBuyerRevision, expectedMembershipRevision };
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)), byte => byte.toString(16).padStart(2,'0')).join('');
    encoded.fill(0);
    const receipt = { kind: 'register', source: 'individual', personId, buyerId, expectedCommitRevision: expected.commitRevision,
      expectedCustomerRevision: expected.customerRevision, expectedControlRevision: expected.controlRevision, expectedRosterCount: expected.rosterCount,
      expectedBuyerRevision, expectedMembershipRevision, resultRevision: revision,
      customerRevision, actorUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid, inputDigest: digest };
    const journal = createAuthorizationOperationJournal({ ...context.scope, humanUid: actor.role.humanUid, deviceUid: actor.deviceAuthUid,
      storageEpoch: actor.device.storageEpoch }, 'customer-registration');
    const previous = await journal.read(operationId, assertAuthorized);
    await journal.save(operationId, payload, assertAuthorized);
    const path = `customer/operations/${operationId}`;
    const writes = {
      'event/commit': { revision, operationId },
      'event/roster/count': expected.rosterCount + 1,
      [`event/roster/byOrder/n${expected.rosterCount}`]: personId,
      'event/reception/0000000000': revision,
      [`event/people/${personId}`]: { active: true, seatId: 'none', displayName, rosterOrder: expected.rosterCount, revision },
      [`event/profiles/${personId}`]: { name, displayName, paid: false, revision },
      'customer/schemaVersion': 1,
      'customer/head': { revision: customerRevision, operationId },
      [`customer/buyers/${buyerId}`]: { name, revision: customerRevision, membershipRevision: expectedMembershipRevision + 1, operationId },
      [`customer/personBuyers/${personId}`]: buyerId,
      [`customer/buyerMembers/${buyerId}/${personId}`]: true,
      [path]: { ...receipt, committedAt: serverTimestamp() },
    };
    assertAuthorized();
    if (previous) {
      const stored = (await get(ref(context.deviceDatabase, context.root + '/' + path))).val();
      assertAuthorized();
      if (stored && Object.entries(receipt).every(([key,value]) => stored[key] === value)) return receipt;
      requireValue(!stored, 'CUSTOMER_OPERATION_CONFLICT');
    }
    try {
      await update(ref(context.deviceDatabase, context.root), writes);
    } catch (error) {
      const stored = (await get(ref(context.deviceDatabase, context.root + '/' + path)).catch(() => { throw error; })).val();
      if (!stored || !Object.entries(receipt).every(([key,value]) => stored[key] === value)) throw error;
    }
    assertAuthorized();
    return receipt;
  }

  return { basis, readBuyer, register };
}

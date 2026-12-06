import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Db } from '../../db/db.js';
import { testDb } from '../../db/testDb.js';
import type { MemberRow } from '@clear/command-types';
import { MIN_ACTIVATION_CENTS, activate, forgetRecordedActivations, noteActivation, type ActivationDeps } from './activation.js';
import { activationFigures } from './sections.js';

/*
 * Activation (Kai, 2026-12-05): a member's first bank connected, deposit landed, or transaction of $5 or
 * more. Recorded once per member, with how and when; never in the way of the money path that noticed it.
 */

const T0 = new Date('2026-12-05T18:00:00Z');
let db: Db;
beforeAll(async () => {
  ({ db } = await testDb());
});
beforeEach(async () => {
  await db.exec('DELETE FROM command.member_invites; DELETE FROM command.member_activations;');
  forgetRecordedActivations();
});

const WALLETS: Record<string, number> = { '0xaaa': 11, '0xbbb': 12 };
const deps = (o: Partial<ActivationDeps> = {}): ActivationDeps => ({
  db: async () => db,
  memberIdByWallet: async (w) => WALLETS[w] ?? null,
  emailOf: async (id) => `m${id}@example.com`,
  now: () => T0,
  ...o,
});
const rows = async () => (await db.query<any>('SELECT member_id, how, activated_at FROM command.member_activations ORDER BY member_id')).rows;

describe('activate', () => {
  test('records a member the first time only, keeping how and when', async () => {
    expect(await activate({ memberId: 11 }, 'bank', {}, deps())).toBe(true);
    expect(await activate({ memberId: 11 }, 'five', { amountCents: 900 }, deps({ now: () => new Date('2026-12-06T00:00:00Z') }))).toBe(true);
    forgetRecordedActivations();
    // even past this process's memory, the database keeps the first
    expect(await activate({ memberId: 11 }, 'deposit', { amountCents: 50_000 }, deps({ now: () => new Date('2026-12-07T00:00:00Z') }))).toBe(true);
    expect(await rows()).toEqual([{ member_id: 11, how: 'bank', activated_at: T0 }]);
  });

  test('$4.99 doesn’t activate; $5.00 does', async () => {
    expect(MIN_ACTIVATION_CENTS).toBe(500);
    expect(await activate({ wallet: '0xaaa' }, 'five', { amountCents: 499 }, deps())).toBe(false);
    expect(await rows()).toEqual([]);
    expect(await activate({ wallet: '0xAAA' }, 'five', { amountCents: 500 }, deps())).toBe(true);
    expect((await rows()).map((r: any) => [r.member_id, r.how])).toEqual([[11, 'five']]);
  });

  test('finds the member by a wallet of theirs, and does nothing for a wallet no member has', async () => {
    expect(await activate({ wallet: '0xbbb' }, 'deposit', { amountCents: 120_000 }, deps())).toBe(true);
    expect(await activate({ wallet: '0xccc' }, 'deposit', { amountCents: 120_000 }, deps())).toBe(false);
    expect((await rows()).map((r: any) => r.member_id)).toEqual([12]);
  });

  test('an activated invitee is marked on the invite they redeemed, which names their inviter', async () => {
    await db.query(`INSERT INTO command.member_invites (code, member_id, created_at) VALUES ('ABCDE-FGHJK', 7, $1)`, [T0]);
    const { rows: w } = await db.query<any>(`INSERT INTO command.waitlist (email, name, source, joined_at) VALUES ('m11@example.com', '', 'invite', $1) RETURNING id`, [T0]);
    await db.query(`UPDATE command.member_invites SET redeemed_at = $1, redeemed_email = 'm11@example.com', waitlist_id = $2`, [T0, w[0].id]);
    await activate({ memberId: 11 }, 'bank', {}, deps());
    expect((await db.query<any>('SELECT member_id, activated_at FROM command.member_invites')).rows).toEqual([{ member_id: 7, activated_at: T0 }]);
    await db.exec(`DELETE FROM command.member_invites; DELETE FROM command.waitlist WHERE email = 'm11@example.com'`);
  });

  test('with no command database it records nothing and doesn’t throw', async () => {
    expect(await activate({ memberId: 11 }, 'bank', {}, deps({ db: async () => null }))).toBe(false);
    expect(await rows()).toEqual([]);
  });

  test('noteActivation never throws, whatever fails underneath', async () => {
    const errors: unknown[] = [];
    const ce = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    try {
      expect(() => noteActivation({ wallet: '0xaaa' }, 'five', { amountCents: 600 }, deps({ memberIdByWallet: async () => { throw new Error('members down'); } }))).not.toThrow();
      expect(() => noteActivation({ memberId: 11 }, 'bank', {}, deps({ db: async () => { throw new Error('db down'); } }))).not.toThrow();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      console.error = ce;
    }
    expect(errors.length).toBe(2);
    expect(await rows()).toEqual([]);
  });
});

describe('where activation is noticed', () => {
  const src = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
  test('a bank connected (Plaid link exchanged)', () => {
    const s = src('../../routes/plaid.ts');
    expect(s.indexOf("noteActivation({ memberId: plaidScope.memberId, wallet: key }, 'bank')")).toBeGreaterThan(s.indexOf('plaidTokenStore.upsertItem(key, itemId, accessToken'));
  });
  test('a deposit landing: Lithic ACH (their paycheck) and a Bridge account-number deposit, $5 or more', () => {
    expect(src('../../routes/lithicWebhook.ts')).toContain("noteActivation({ wallet: member.wallet }, 'deposit', { amountCents: Math.round(amountCents) })");
    expect(src('../../routes/bridgeWebhook.ts')).toContain("noteActivation({ wallet }, 'deposit', { amountCents: Math.round(amount * 100) })");
  });
  test('a card purchase of $5 or more settling, one we decided', () => {
    const s = src('../lithic/cardTransactionEvents.ts');
    expect(s).toContain("if (status === 'SETTLED' && outcome.wallet && outcome.outcome !== 'unknown' && outcome.outcome !== 'no-ledger')");
    expect(s).toContain("noteActivation({ wallet: outcome.wallet }, 'five', { amountCents: targetCents })");
  });
});

describe('the Command Center’s activation figures', () => {
  const m = (status: MemberRow['status'], fund?: string) => ({ status, fund }) as MemberRow;
  test('how many activated, the share of members, and how', () => {
    expect(activationFigures([m('active', 'Bank'), m('active', 'Deposit'), m('active', '$5'), m('active', 'Bank'), m('opened'), m('opened'), m('opened'), m('opened')])).toEqual({
      'members.activated.total': 4,
      'members.activated.rate': 50,
      'members.activated.how': [['Bank', 2], ['Deposit', 1], ['$5', 1]],
    });
    expect(activationFigures([])).toEqual({ 'members.activated.total': 0, 'members.activated.rate': 0, 'members.activated.how': [['Bank', 0], ['Deposit', 0], ['$5', 0]] });
  });
});

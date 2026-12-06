import type { Queryable } from '../../db/db.js';
import { merchantDb } from '../../config/merchantDb.js';
import { memberStore } from '../memberStore.js';
import { recordActivation } from './waitlist.js';

/*
 * A member's activation (Kai, 2026-12-05): the first time they connect a bank account, a deposit
 * (their direct deposit) lands in their account, or a transaction of $5 or more settles. Recorded once
 * per member in command.member_activations, with how and when: the Command Center's Members reads it,
 * and each activated invitee counts toward their inviter's earned invites.
 *
 * Every caller is on a money path (a Plaid link, a deposit webhook, a card settlement), so this never
 * throws and never holds the caller up: `noteActivation` runs it in the background and logs a failure.
 */

/** How they activated, in the Command Center's words for it (sections.ts FUND): Bank, Deposit, $5. */
export type ActivationHow = 'bank' | 'deposit' | 'five';

/** The smallest money movement that activates a member: $5.00. */
export const MIN_ACTIVATION_CENTS = 500;

export interface ActivationDeps {
  db: () => Promise<Queryable | null>;
  memberIdByWallet: (wallet: string) => Promise<number | null>;
  emailOf: (memberId: number) => Promise<string | null>;
  now: () => Date;
}

export const activationDeps = (): ActivationDeps => ({
  db: merchantDb,
  memberIdByWallet: (wallet) => (memberStore.isConfigured() ? memberStore.memberIdByWallet(wallet) : Promise.resolve(null)),
  emailOf: async (id) => (memberStore.isConfigured() ? ((await memberStore.privateBasics([id])).get(id)?.email ?? null) : null),
  now: () => new Date(),
});

/** Members already recorded by this process, so a busy card stream doesn't ask the database each time. */
const recorded = new Set<number>();

/**
 * Records a member's activation if this is their first, by member id or by a wallet of theirs. A money
 * movement smaller than $5 doesn't activate. Returns whether a member was found and recorded (the
 * first time or not); false when there's nothing to do or nowhere to record it.
 */
export async function activate(
  who: { memberId?: number | null; wallet?: string | null },
  how: ActivationHow,
  o: { amountCents?: number } = {},
  deps: ActivationDeps = activationDeps(),
): Promise<boolean> {
  if (o.amountCents != null && !(o.amountCents >= MIN_ACTIVATION_CENTS)) return false;
  const memberId = who.memberId ?? (who.wallet ? await deps.memberIdByWallet(who.wallet.trim().toLowerCase()) : null);
  if (!memberId) return false;
  if (recorded.has(memberId)) return true;
  const db = await deps.db();
  if (!db) return false;
  const email = await deps.emailOf(memberId).catch(() => null);
  await recordActivation(db, { memberId, email, how }, deps.now());
  recorded.add(memberId);
  return true;
}

/** `activate` in the background: a money path never waits on it or fails because of it. */
export function noteActivation(
  who: { memberId?: number | null; wallet?: string | null },
  how: ActivationHow,
  o: { amountCents?: number } = {},
  deps?: ActivationDeps,
): void {
  void activate(who, how, o, deps).catch((e) => console.error(`[activation] ${how} not recorded:`, e instanceof Error ? e.message : e));
}

/** For tests: forget which members this process has recorded. */
export const forgetRecordedActivations = () => recorded.clear();

import type { Queryable } from '../../db/db.js';

/*
 * Who may become a member (Kai, 2026-12-05: option b, with an admin override).
 *
 * Until now an invite code was tracked, not gated (2026-10-24): anyone who found the app could sign up.
 * Where the API runs with ONBOARDING_GATE=on, finishing onboarding as a NEW member needs one of:
 *   - a place in a sent batch (the waitlist row for their email has a batch and its code),
 *   - a member's invite they redeemed with that email, or
 *   - their email let in by name in the Command Center (command.signup_allow).
 * The email is the one they signed in with, compared without case. Someone who already finished
 * onboarding is never stopped. The Command Center's `signup_gate` setting can open sign-up to everyone
 * without a deploy; the environment variable decides where the gate exists at all, so the testnet
 * demo (dev) stays open by leaving it unset.
 */

/** Whether this environment gates sign-up: ONBOARDING_GATE=on (or true, 1). Unset, everyone can sign up. */
export const gateOn = (env: Record<string, string | undefined> = process.env) => ['on', 'true', '1'].includes((env.ONBOARDING_GATE ?? '').trim().toLowerCase());

export type SignupWay = 'open' | 'batch' | 'invite' | 'let_in';

/** Whether this email may become a member, and how: null when it may not. */
export async function signupWay(db: Queryable, rawEmail: string): Promise<SignupWay | null> {
  const { rows: gate } = await db.query<{ value: unknown }>(`SELECT value FROM command.settings WHERE id = 'signup_gate'`);
  if (gate[0]?.value === 'Open') return 'open';
  const email = rawEmail.trim().toLowerCase();
  if (!email) return null;
  const { rows } = await db.query<{ way: SignupWay }>(
    `SELECT 'batch' AS way FROM command.waitlist WHERE email = $1 AND batch IS NOT NULL AND invite_code IS NOT NULL
     UNION ALL SELECT 'invite' FROM command.member_invites WHERE redeemed_email = $1
     UNION ALL SELECT 'let_in' FROM command.signup_allow WHERE email = $1
     LIMIT 1`,
    [email],
  );
  return rows[0]?.way ?? null;
}

/** Lets an email in without an invite (the Command Center's override). */
export async function letIn(db: Queryable, rawEmail: string, why: string, personId: string | null, at: Date): Promise<void> {
  await db.query(
    `INSERT INTO command.signup_allow (email, why, person_id, at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO UPDATE SET why = EXCLUDED.why, person_id = EXCLUDED.person_id, at = EXCLUDED.at`,
    [rawEmail.trim().toLowerCase(), why, personId, at],
  );
}

/** Takes an email off the let-in list. False when it wasn't on it. */
export async function stopLettingIn(db: Queryable, rawEmail: string): Promise<boolean> {
  const { rows } = await db.query('DELETE FROM command.signup_allow WHERE email = $1 RETURNING 1', [rawEmail.trim().toLowerCase()]);
  return rows.length > 0;
}

/**
 * Whether someone may finish onboarding here: always when the environment has no gate or they finished
 * before; otherwise when their email has a way in. The refusal is what the member app shows.
 */
export async function onboardingRefusal(
  o: { gate: boolean; completed: boolean; email: string | null; db: () => Promise<Queryable | null> },
): Promise<null | { status: 403 | 503; body: { error: string; message: string } }> {
  if (!o.gate || o.completed) return null;
  if (!o.email?.trim())
    return { status: 403, body: { error: 'waitlist_required', message: 'Clear is invite-only for now. Sign in with the email your invite went to, or join the waitlist at useclear.org.' } };
  const db = await o.db();
  if (!db) return { status: 503, body: { error: 'waitlist_unavailable', message: 'We can’t check your invite right now. Try again in a minute.' } };
  if (await signupWay(db, o.email)) return null;
  return { status: 403, body: { error: 'waitlist_required', message: 'Clear is invite-only for now. Sign in with the email your invite went to, or join the waitlist at useclear.org.' } };
}

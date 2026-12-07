import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Db } from '../../db/db.js';
import { testDb } from '../../db/testDb.js';
import { commandJoinRouter } from '../../routes/command.js';
import { ACTIONS } from './actions.js';
import { APPROVE } from './levels.js';
import { checkValue } from './settings.js';
import { gateOn, letIn, onboardingRefusal, signupWay, stopLettingIn } from './signupGate.js';
import {
  confirmJoin,
  confirmLink,
  confirmToken,
  createMemberInvite,
  join,
  markBecameMemberByEmail,
  memberInvites,
  positionOf,
  readLine,
  recordActivation,
  referralCounts,
  sendBatch,
  sendSiteMail,
} from './waitlist.js';

/*
 * The waitlist's three rules (Kai, 2026-12-05; migration 0089):
 *   referrals  count once the referred person confirms their email or becomes a member, 5 places each,
 *              at most 10, and not from the sharer's own join IP
 *   invites    5 when a member finishes onboarding, 5 more for every 3 invitees who activate, capped
 *   the gate   invite-only sign-up where ONBOARDING_GATE=on: a sent batch, a redeemed invite or let in
 */

const T0 = new Date('2026-12-05T17:00:00Z');
let now = T0;
const at = (mins: number) => new Date(T0.getTime() + mins * 60_000);
let db: Db;
let url = '';

beforeAll(async () => {
  ({ db } = await testDb());
  const app = express();
  app.use(express.json());
  app.use('/join', commandJoinRouter({ db: async () => db, now: () => now }));
  const server = app.listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/join`;
});

const post = async (body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const money = (email: string, extra: Record<string, unknown> = {}) => post({ as: 'member', email, source: 'money', ...extra });
const setting = (id: string, value: unknown) => db.query('UPDATE command.settings SET value = $2 WHERE id = $1', [id, JSON.stringify(value)]);
const idOf = async (e: string) => (await db.query<any>(`SELECT id FROM command.waitlist WHERE email = $1`, [e])).rows[0].id as number;
const name = (e: string) => e.split('@')[0];

describe('the defaults migration 0089 sets', () => {
  test('5 places a referral, at most 10; 5 invites at sign-up, 5 more for every 3; invite-only', async () => {
    const { rows } = await db.query<any>(
      `SELECT id, value FROM command.settings WHERE id IN ('line_boost', 'line_boost_cap', 'invites_count', 'invites_unlock', 'invites_bonus', 'invites_bonus_every', 'signup_gate') ORDER BY id`,
    );
    expect(Object.fromEntries(rows.map((r: any) => [r.id, r.value]))).toEqual({
      line_boost: 5,
      line_boost_cap: 10,
      invites_count: 5,
      invites_unlock: 'Signup',
      invites_bonus: 5,
      invites_bonus_every: 3,
      signup_gate: 'Invite only',
    });
    expect(checkValue('line_boost_cap', 0)).toBe(0);
    expect(checkValue('invites_bonus', 0)).toBe(0);
    expect(() => checkValue('invites_bonus_every', 0)).toThrow();
    expect(checkValue('signup_gate', 'Open')).toBe('Open');
    expect(() => checkValue('signup_gate', 'Closed')).toThrow();
  });
});

const reset = async () => {
  await db.exec(`DELETE FROM command.waitlist_mail; DELETE FROM command.invite_signals; DELETE FROM command.member_invites; DELETE FROM command.member_activations;
    UPDATE command.waitlist SET referred_by = NULL; DELETE FROM command.waitlist; DELETE FROM command.form_submissions; DELETE FROM command.batches;
    DELETE FROM command.signup_allow;`);
  for (const [id, v] of Object.entries({ line_boost: 5, line_boost_cap: 10, invites_count: 5, invites_unlock: 'Signup', invites_bonus: 5, invites_bonus_every: 3, signup_gate: 'Invite only' }))
    await setting(id, v);
  now = T0;
};

describe('referrals', () => {
  beforeEach(reset);

  /** `count` people join, a minute apart, ahead of the sharer; then `refs` join with the sharer's link. */
  const line = async (count: number, refs: number) => {
    for (let i = 0; i < count; i++) {
      now = at(i);
      await money(`early${i}@example.com`);
    }
    now = at(count);
    const link = (await money('sharer@example.com')).body.link as string;
    const code = link.split('/w/')[1];
    for (let i = 0; i < refs; i++) {
      now = at(count + 1 + i);
      await money(`ref${i}@example.com`, { ref: code });
    }
    // each request here comes from 127.0.0.1: give everyone their own network except where a test says
    await db.query(`UPDATE command.waitlist SET join_ip_hash = 'ip-' || email`);
    return idOf('sharer@example.com');
  };
  const confirm = (emails: string[]) => db.query(`UPDATE command.waitlist SET confirmed_at = $2 WHERE email = ANY($1)`, [emails, now]);

  test('a referral who hasn’t confirmed their email doesn’t count', async () => {
    const sharer = await line(20, 2);
    expect(await positionOf(db, sharer)).toBe(21);
    expect((await referralCounts(db)).get(sharer)).toBeUndefined();
  });

  test('a confirmed referral moves the sharer up 5 places each', async () => {
    const sharer = await line(20, 2);
    await confirm(['ref0@example.com']);
    expect(await positionOf(db, sharer)).toBe(16);
    await confirm(['ref1@example.com']);
    expect(await positionOf(db, sharer)).toBe(11);
  });

  test('a referral who became a member counts, confirmed or not', async () => {
    const sharer = await line(20, 1);
    const ref0 = await idOf('ref0@example.com');
    await db.transaction((tx) => sendBatch(tx, 1, 'picked', 'Kai', now, { ids: [1_000_000 + ref0] }));
    // invited, not yet a member, never confirmed: no longer counts
    expect(await positionOf(db, sharer)).toBe(21);
    await markBecameMemberByEmail(db, 'REF0@example.com', now);
    expect(await positionOf(db, sharer)).toBe(16);
  });

  test('at most 10 referrals count', async () => {
    const sharer = await line(60, 12);
    await confirm(Array.from({ length: 12 }, (_, i) => `ref${i}@example.com`));
    expect((await referralCounts(db, 10)).get(sharer)).toBe(10);
    // 61st, 10 referrals × 5 places: 11th
    expect(await positionOf(db, sharer)).toBe(11);
    await setting('line_boost_cap', 3);
    expect(await positionOf(db, sharer)).toBe(46);
  });

  test('a referral from the sharer’s own network (the same join IP) doesn’t count', async () => {
    const sharer = await line(20, 2);
    await confirm(['ref0@example.com', 'ref1@example.com']);
    await db.query(`UPDATE command.waitlist SET join_ip_hash = 'same' WHERE email IN ('sharer@example.com', 'ref0@example.com')`);
    expect((await referralCounts(db)).get(sharer)).toBe(1);
    expect(await positionOf(db, sharer)).toBe(16);
  });

  test('a join keeps a keyed hash of its IP, never the address', async () => {
    await money('ana@example.com');
    await post({ as: 'member', name: 'Bo', email: 'bo@example.com' });
    const { rows } = await db.query<any>(`SELECT email, join_ip_hash FROM command.waitlist ORDER BY id`);
    expect(rows.every((r: any) => typeof r.join_ip_hash === 'string' && r.join_ip_hash.length >= 40 && !r.join_ip_hash.includes('127.0.0.1'))).toBe(true);
    expect(rows[0].join_ip_hash).toBe(rows[1].join_ip_hash);
  });
});

describe('the confirm link', () => {
  beforeEach(reset);

  test('it confirms once, and always lands on the joined page', async () => {
    await money('ana@example.com');
    const id = await idOf('ana@example.com');
    const go = (t: string) => fetch(`${url}/confirm?t=${encodeURIComponent(t)}`, { redirect: 'manual' });
    const first = await go(confirmToken(id));
    expect(first.status).toBe(302);
    expect(first.headers.get('location')).toBe('https://useclear.org/joined?s=confirmed');
    const when = (await db.query<any>(`SELECT confirmed_at FROM command.waitlist WHERE id = $1`, [id])).rows[0].confirmed_at;
    expect(new Date(when).getTime()).toBe(T0.getTime());
    now = at(30);
    const again = await go(confirmToken(id));
    expect(again.headers.get('location')).toBe('https://useclear.org/joined?s=confirmed');
    expect(new Date((await db.query<any>(`SELECT confirmed_at FROM command.waitlist WHERE id = $1`, [id])).rows[0].confirmed_at).getTime()).toBe(T0.getTime());
    for (const bad of ['', 'nonsense', `${id}.${'A'.repeat(32)}`, confirmToken(id + 999)]) {
      const r = await go(bad);
      expect(r.status).toBe(302);
      expect(r.headers.get('location')).toBe('https://useclear.org/joined?s=confirm_invalid');
    }
    expect(await confirmJoin(db, `${id + 1}${confirmToken(id).slice(String(id).length)}`, now)).toBe(false);
  });

  test('the place-in-line emails carry it until the address is confirmed', async () => {
    await money('ana@example.com');
    const id = await idOf('ana@example.com');
    const sent: { to: string; text: string }[] = [];
    await sendSiteMail(db, async (m) => void sent.push(m), now);
    expect(sent[0].text).toContain(confirmLink(id));
    expect(confirmLink(id)).toMatch(/^https:\/\/api\.useclear\.org\/api\/command\/join\/confirm\?t=\d+\.[A-Za-z0-9_-]{32}$/);
    await confirmJoin(db, confirmToken(id), now);
    now = at(25 * 60);
    await money('ana@example.com');
    await sendSiteMail(db, async (m) => void sent.push(m), now);
    expect(sent[1].text).not.toContain('/confirm?t=');
  });
});

describe('the co-op’s form, unchanged', () => {
  beforeEach(reset);

  test('{ ok: true }, a name still required, and no email', async () => {
    expect(await post({ as: 'member', name: 'Ana Ruiz', email: 'ana@example.com', zip: '92373' })).toEqual({ status: 201, body: { ok: true } });
    expect((await post({ as: 'member', email: 'nameless@example.com' })).status).toBe(400);
    expect((await db.query('SELECT 1 FROM command.waitlist_mail')).rows).toHaveLength(0);
  });
});

describe('member invites', () => {
  beforeEach(reset);

  const invitee = async (code: string, email: string) => {
    expect((await join(db, { as: 'member', email, source: 'money', invite: code }, now)).status).toBe('invited');
  };

  test('5 at sign-up, and no more', async () => {
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, unlock: 'Signup', unlocked: true, left: 5, converted: 0, untilMore: 3, earn: { bonus: 5, every: 3 } });
    for (let i = 0; i < 5; i++) await createMemberInvite(db, 7, now);
    await expect(createMemberInvite(db, 7, now)).rejects.toMatchObject({ status: 409, code: 'NO_INVITES_LEFT' });
  });

  test('set to unlock at activation instead, none until the member activates', async () => {
    await setting('invites_unlock', 'Activation');
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, unlocked: false, left: 0 });
    await expect(createMemberInvite(db, 7, now)).rejects.toMatchObject({ status: 403, code: 'INVITES_LOCKED' });
    await recordActivation(db, { memberId: 7, how: 'deposit' }, now);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, unlocked: true, left: 5 });
  });

  test('5 more for every 3 invitees who activate; redeeming or becoming a member doesn’t count', async () => {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await createMemberInvite(db, 7, now)).code);
    for (let i = 0; i < 4; i++) await invitee(codes[i], `inv${i}@example.com`);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, left: 0, converted: 0 });
    // signing up isn't activating
    for (let i = 0; i < 4; i++) await markBecameMemberByEmail(db, `inv${i}@example.com`, now);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, left: 0, converted: 0 });
    await recordActivation(db, { memberId: 100, email: 'inv0@example.com', how: 'bank' }, now);
    await recordActivation(db, { memberId: 101, email: 'inv1@example.com', how: 'five' }, now);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, left: 0, converted: 2, untilMore: 1 });
    // each invite says whether it was used and whether that person activated (the app's Invites page)
    const states = (await memberInvites(db, 7)).invites.map((i) => [i.redeemedAt != null, i.activatedAt != null]);
    expect(states).toEqual([[true, true], [true, true], [true, false], [true, false], [false, false]]);
    await recordActivation(db, { memberId: 102, email: 'Inv2@Example.com', how: 'deposit' }, now);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 10, left: 5, converted: 3, untilMore: 3 });
    for (let i = 0; i < 5; i++) await createMemberInvite(db, 7, now);
    await expect(createMemberInvite(db, 7, now)).rejects.toMatchObject({ status: 409, code: 'NO_INVITES_LEFT' });
    // the settings move it: a bonus of 0 earns nothing
    await setting('invites_bonus', 0);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 5, left: 0, untilMore: null, earn: null });
  });
});

describe('the gate', () => {
  beforeEach(reset);

  const refusal = (email: string | null, o: { gate?: boolean; completed?: boolean } = {}) =>
    onboardingRefusal({ gate: o.gate ?? true, completed: o.completed ?? false, email, db: async () => db });

  test('only where ONBOARDING_GATE is on', () => {
    expect(gateOn({})).toBe(false);
    expect(gateOn({ ONBOARDING_GATE: '' })).toBe(false);
    expect(gateOn({ ONBOARDING_GATE: 'off' })).toBe(false);
    expect(gateOn({ ONBOARDING_GATE: 'on' })).toBe(true);
    expect(gateOn({ ONBOARDING_GATE: 'TRUE' })).toBe(true);
  });

  test('off, anyone finishes; on, a stranger is refused with waitlist_required', async () => {
    expect(await refusal('stranger@example.com', { gate: false })).toBeNull();
    expect(await refusal('stranger@example.com')).toMatchObject({ status: 403, body: { error: 'waitlist_required' } });
    expect(await refusal(null)).toMatchObject({ status: 403, body: { error: 'waitlist_required' } });
    // waiting isn't enough
    await money('waiting@example.com');
    expect(await refusal('waiting@example.com')).toMatchObject({ status: 403 });
  });

  test('someone who finished before is never stopped', async () => {
    expect(await refusal('stranger@example.com', { completed: true })).toBeNull();
  });

  test('a place in a sent batch lets them in, by their email in any case', async () => {
    await money('ana@example.com');
    await db.transaction((tx) => sendBatch(tx, 1, 'oldest', 'Kai', now));
    expect(await signupWay(db, 'ANA@example.com')).toBe('batch');
    expect(await refusal('Ana@Example.com')).toBeNull();
  });

  test('a redeemed member invite lets them in', async () => {
    await recordActivation(db, { memberId: 7 }, now);
    const { code } = await createMemberInvite(db, 7, now);
    expect(await refusal('new@example.com')).toMatchObject({ status: 403 });
    expect((await join(db, { as: 'member', email: 'new@example.com', source: 'money', invite: code }, now)).status).toBe('invited');
    expect(await signupWay(db, 'new@example.com')).toBe('invite');
    expect(await refusal('new@example.com')).toBeNull();
  });

  test('the Command Center can let one email in, and stop; or open sign-up to everyone', async () => {
    await letIn(db, 'Friend@Example.com', 'Board member’s guest', null, now);
    expect(await signupWay(db, 'friend@example.com')).toBe('let_in');
    expect(await refusal('friend@example.com')).toBeNull();
    expect(await stopLettingIn(db, 'friend@example.com')).toBe(true);
    expect(await stopLettingIn(db, 'friend@example.com')).toBe(false);
    expect(await refusal('friend@example.com')).toMatchObject({ status: 403 });
    await setting('signup_gate', 'Open');
    expect(await refusal('anyone@example.com')).toBeNull();
  });

  test('the let-in actions take Approve on Members and name no one in their summary', async () => {
    const a = ACTIONS.members!['let-in'];
    expect(a.level).toBe(APPROVE);
    expect(a.body.parse({ email: ' Friend@Example.com ', why: 'Guest' })).toEqual({ email: 'friend@example.com', why: 'Guest' });
    expect(() => a.body.parse({ email: 'friend@example.com', why: '' })).toThrow();
    expect(await a.summary({ email: 'friend@example.com', why: 'Guest' }, db)).not.toContain('friend');
    expect(ACTIONS.members!['let-in-off'].level).toBe(APPROVE);
  });

  test('with no database it says to try again, not no', async () => {
    expect(await onboardingRefusal({ gate: true, completed: false, email: 'a@example.com', db: async () => null })).toMatchObject({ status: 503, body: { error: 'waitlist_unavailable' } });
  });
});

// the line is read the same way everywhere
test('readLine is the order positions are taken from', async () => {
  await reset();
  await money('a@example.com');
  expect((await readLine(db)).map((w) => name(w.email))).toEqual(['a']);
});

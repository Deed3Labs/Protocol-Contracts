import express, { type Request } from 'express';
import type { Db } from '../db/db.js';
import { forwardAsyncErrors } from '../middleware/asyncRouter.js';
import { createMemberInvite, memberInvites } from '../services/command/waitlist.js';

/*
 * A member's invites ("skip the line", PROMPT-api-waitlist.md item 4): the member app lists a member's
 * single-use codes and makes new ones, up to the allowance Command sets: invites_count when they unlock
 * (invites_unlock: at sign-up, once onboarding is submitted, by default), plus invites_bonus more for
 * every invites_bonus_every of their invitees who activate (5, 5 and 3, migration 0089). Each is shared as useclear.org/i/<code>,
 * which opens the site's invite page with the code filled in.
 *
 * The member app's Invites page (/invites) reads GET /api/members/me/invites: the list (each with when it
 * was used and when that person activated) and what's left (allowance, left, converted, untilMore); POST
 * makes one. 403 INVITES_LOCKED until they unlock, 409 NO_INVITES_LEFT after.
 */
export function memberInvitesRouter(deps: { db: () => Promise<Db | null>; memberId: (req: Request) => Promise<number | null>; now?: () => Date }) {
  const router = forwardAsyncErrors(express.Router());
  const ctx = async (req: Request) => {
    const db = await deps.db();
    if (!db) throw Object.assign(new Error('Not available right now'), { status: 503 });
    const id = await deps.memberId(req);
    if (id == null) throw Object.assign(new Error('Bootstrap the member account before using this route'), { status: 404, code: 'MEMBER_NOT_FOUND' });
    return { db, id };
  };
  const fail = (res: express.Response, e: any) => res.status(e?.status ?? 500).json({ error: e?.code ?? 'ERROR', message: e?.status ? e.message : 'Something went wrong' });
  router.get('/', async (req, res) => {
    try {
      const { db, id } = await ctx(req);
      res.json(await memberInvites(db, id));
    } catch (e) {
      fail(res, e);
    }
  });
  router.post('/', async (req, res) => {
    try {
      const { db, id } = await ctx(req);
      res.status(201).json({ invite: await createMemberInvite(db, id, deps.now?.() ?? new Date()) });
    } catch (e) {
      fail(res, e);
    }
  });
  return router;
}

/**
 * A member's invites ("skip the line"): what the API returns (GET /api/members/me/invites,
 * apps/api routes/memberInvites.ts) and the words the Invites page puts on it.
 *
 * The rules are Command's settings, not the app's: how many a member gets, when they unlock, and how
 * many more they earn for every few invitees who activate. Nothing here hard-codes 5 or 3.
 */

export interface MemberInvite {
  code: string;
  /** useclear.org/i/<code>: opens the site's invite page with the code filled in. */
  link: string;
  createdAt: number;
  /** When someone used it to join. */
  redeemedAt: number | null;
  /** When that person activated: a bank connected, a deposit, or a $5 transaction. */
  activatedAt: number | null;
}

export interface MemberInvites {
  /** How many codes they can have in all. */
  allowance: number;
  unlock: 'Signup' | 'Activation';
  unlocked: boolean;
  /** How many more they can make. */
  left: number;
  /** How many of their invitees have activated. */
  converted: number;
  /** Activations still needed for the next reward; null when nothing more can be earned. */
  untilMore: number | null;
  earn: { bonus: number; every: number } | null;
  invites: MemberInvite[];
}

export type InviteState = 'unused' | 'joined' | 'active';

export function inviteState(i: MemberInvite): InviteState {
  if (i.redeemedAt == null) return 'unused';
  return i.activatedAt == null ? 'joined' : 'active';
}

export const INVITE_STATE_LABEL: Record<InviteState, string> = {
  unused: 'Not used yet',
  joined: 'Joined',
  active: 'Active',
};

const friends = (n: number) => (n === 1 ? '1 more friend' : `${n} more friends`);

/** The line under the count: what earns more, in the member's words. Null when nothing more can be earned. */
export function earnLine(m: Pick<MemberInvites, 'untilMore' | 'earn'>): string | null {
  if (!m.earn || m.untilMore == null) return null;
  return `${friends(m.untilMore)} becoming active earns you ${m.earn.bonus} more invites.`;
}

/** How far along the next reward is, 0–100. */
export function earnProgress(m: Pick<MemberInvites, 'untilMore' | 'earn'>): number {
  if (!m.earn || m.untilMore == null || m.earn.every <= 0) return 0;
  return Math.round(((m.earn.every - m.untilMore) / m.earn.every) * 100);
}

/** What the share sheet says around the link. */
export const INVITE_SHARE_TEXT = 'I’m on Clear. Here’s an invite to skip the waitlist:';

export type ShareResult = 'shared' | 'copied' | 'cancelled' | 'failed';

/**
 * Shares one invite link: the phone's share sheet where there is one, else the clipboard. A member
 * closing the sheet is not a failure.
 */
export async function shareInviteLink(link: string, nav: Pick<Navigator, 'share' | 'clipboard'> | undefined = typeof navigator === 'undefined' ? undefined : navigator): Promise<ShareResult> {
  if (nav?.share) {
    try {
      await nav.share({ title: 'Join me on Clear', text: INVITE_SHARE_TEXT, url: link });
      return 'shared';
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return 'cancelled';
      // fall through to the clipboard
    }
  }
  if (nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(link);
      return 'copied';
    } catch {
      return 'failed';
    }
  }
  return 'failed';
}

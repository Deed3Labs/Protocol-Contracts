import type { MemberInvites } from '@/lib/invites';

/** The preview harness's Invites: a new member, and one whose friends have started joining. */
const DAY = 86_400_000;
const at = (daysAgo: number) => Date.UTC(2026, 11, 6) - daysAgo * DAY;
const link = (code: string) => `https://useclear.org/i/${code}`;

export const INVITES_DAY_ONE: MemberInvites = {
  allowance: 5,
  unlock: 'Signup',
  unlocked: true,
  left: 5,
  converted: 0,
  untilMore: 3,
  earn: { bonus: 5, every: 3 },
  invites: [],
};

export const INVITES_IN_USE: MemberInvites = {
  allowance: 5,
  unlock: 'Signup',
  unlocked: true,
  left: 1,
  converted: 2,
  untilMore: 1,
  earn: { bonus: 5, every: 3 },
  invites: [
    { code: 'KQ7MH-R4TZP', link: link('KQ7MH-R4TZP'), createdAt: at(12), redeemedAt: at(11), activatedAt: at(8) },
    { code: 'WX3DN-9BCFA', link: link('WX3DN-9BCFA'), createdAt: at(12), redeemedAt: at(10), activatedAt: at(4) },
    { code: 'P8HJV-2MKXE', link: link('P8HJV-2MKXE'), createdAt: at(6), redeemedAt: at(3), activatedAt: null },
    { code: 'T5GYC-W6NRQ', link: link('T5GYC-W6NRQ'), createdAt: at(1), redeemedAt: null, activatedAt: null },
  ],
};

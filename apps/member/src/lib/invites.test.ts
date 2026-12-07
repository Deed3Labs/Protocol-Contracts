import { describe, expect, test } from 'bun:test';
import { earnLine, earnProgress, inviteState, shareInviteLink, type MemberInvite } from './invites';

const invite = (o: Partial<MemberInvite> = {}): MemberInvite => ({
  code: 'ABCDE-FGHJK',
  link: 'https://useclear.org/i/ABCDE-FGHJK',
  createdAt: 1,
  redeemedAt: null,
  activatedAt: null,
  ...o,
});

describe('an invite’s state', () => {
  test('not used, joined, then active', () => {
    expect(inviteState(invite())).toBe('unused');
    expect(inviteState(invite({ redeemedAt: 2 }))).toBe('joined');
    expect(inviteState(invite({ redeemedAt: 2, activatedAt: 3 }))).toBe('active');
  });
});

describe('what earns more', () => {
  test('in the member’s words, from Command’s settings', () => {
    expect(earnLine({ untilMore: 2, earn: { bonus: 5, every: 3 } })).toBe('2 more friends becoming active earns you 5 more invites.');
    expect(earnLine({ untilMore: 1, earn: { bonus: 5, every: 3 } })).toBe('1 more friend becoming active earns you 5 more invites.');
    expect(earnLine({ untilMore: null, earn: null })).toBeNull();
  });

  test('progress toward the next reward', () => {
    expect(earnProgress({ untilMore: 3, earn: { bonus: 5, every: 3 } })).toBe(0);
    expect(earnProgress({ untilMore: 1, earn: { bonus: 5, every: 3 } })).toBe(67);
    expect(earnProgress({ untilMore: null, earn: null })).toBe(0);
  });
});

describe('sharing a link', () => {
  const link = 'https://useclear.org/i/ABCDE-FGHJK';

  test('the share sheet where there is one', async () => {
    let shared: ShareData | undefined;
    expect(await shareInviteLink(link, { share: async (d?: ShareData) => void (shared = d) } as never)).toBe('shared');
    expect(shared?.url).toBe(link);
  });

  test('closing the sheet is not a failure, and doesn’t copy', async () => {
    let copied = false;
    const nav = {
      share: async () => Promise.reject(Object.assign(new Error('closed'), { name: 'AbortError' })),
      clipboard: { writeText: async () => void (copied = true) },
    };
    expect(await shareInviteLink(link, nav as never)).toBe('cancelled');
    expect(copied).toBe(false);
  });

  test('the clipboard without a share sheet', async () => {
    let copied = '';
    expect(await shareInviteLink(link, { clipboard: { writeText: async (t: string) => void (copied = t) } } as never)).toBe('copied');
    expect(copied).toBe(link);
  });

  test('neither', async () => {
    expect(await shareInviteLink(link, {} as never)).toBe('failed');
  });
});

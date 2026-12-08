import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Btn, CFoot, CHead, CMain, Cell, Chip, HeadFig, Line, Rows, SecHead, Track, type ChipTone } from '@/components/clear/brand/anatomy';
import { BackIcon } from '@/components/clear/brand/icons';
import { useIsDesktop } from '@/lib/useIsDesktop';
import { cn } from '@/lib/utils';
import { INVITE_STATE_LABEL, earnLine, earnProgress, inviteState, shareInviteLink, type InviteState, type MemberInvite, type MemberInvites, type ShareResult } from '@/lib/invites';

export type InvitesView = { status: 'loading' } | { status: 'locked'; message: string } | { status: 'error'; message: string } | { status: 'ready'; data: MemberInvites };

const TONE: Record<InviteState, ChipTone> = { unused: 'neutral', joined: 'underway', active: 'settled' };

const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });

/** The line under a code: when it was made, used, or became active. */
function when(i: MemberInvite): string {
  const s = inviteState(i);
  if (s === 'active') return `Active since ${day(i.activatedAt!)}`;
  if (s === 'joined') return `Joined ${day(i.redeemedAt!)} · not active yet`;
  return `Made ${day(i.createdAt)}`;
}

/** What happened after a share, in a sentence. Null says nothing. */
function sharedNotice(result: ShareResult, link: string): string | null {
  if (result === 'copied') return 'Link copied. Paste it to a friend.';
  if (result === 'failed') return `Copy this link to share it: ${link}`;
  if (result === 'cancelled') return 'Not sent. Your invite is saved below to share later.';
  return null;
}

/**
 * Invites: a member lets friends skip the waitlist.
 *
 * Each invite is a single-use link (useclear.org/i/<code>). How many a member gets, and how many more
 * they earn as the friends they invited become active, are Command's settings, so the page says
 * whatever the API says. Skipping the line doesn't skip anything else: every invitee still verifies
 * their identity, and the page says so.
 */
export default function InvitesPage({
  view,
  onCreate,
  onShare = shareInviteLink,
}: {
  view: InvitesView;
  /** Makes one code. Absent in the preview harness, where nothing is made. */
  onCreate?: () => Promise<{ invite?: MemberInvite; error?: string }>;
  onShare?: (link: string) => Promise<ShareResult>;
}) {
  const desktop = useIsDesktop();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const share = async (link: string) => {
    setError(null);
    setNotice(sharedNotice(await onShare(link), link));
  };

  const invite = async () => {
    if (!onCreate) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const made = await onCreate();
    setBusy(false);
    if (!made.invite) return setError(made.error ?? 'We couldn’t make an invite just now.');
    await share(made.invite.link);
  };

  const back = desktop && (
    <Link to="/settings" className="c-paneback mb-[6px]! w-fit">
      <BackIcon className="text-ink-50" />
      <span className="c-panetitle">Invite friends</span>
    </Link>
  );
  const intro = <p className="c-det mb-s3 max-w-[66ch]">Invite friends to skip the waitlist. Each invite is a link that works once. Your friends still verify their identity, like every member.</p>;

  if (view.status !== 'ready') {
    return (
      <>
        {back}
        {intro}
        <div className="c-slab c-one">
          <Cell>
            <CHead>
              <SecHead label="Your invites" />
            </CHead>
            <CMain>
              <p className="c-det" role={view.status === 'error' ? 'alert' : undefined}>
                {view.status === 'loading' ? 'Loading your invites…' : view.message}
              </p>
            </CMain>
          </Cell>
        </div>
      </>
    );
  }

  const m = view.data;
  const earn = earnLine(m);
  // newest first: the one just made is the one they'll look for
  const list = [...m.invites].sort((a, b) => b.createdAt - a.createdAt);
  const active = m.invites.filter((i) => inviteState(i) === 'active').length;

  const left = (
    <Cell>
      <CHead>
        <SecHead label="Invites left">
          <HeadFig value={String(m.left)} of={String(m.allowance)} />
        </SecHead>
      </CHead>
      <CMain>
        {earn ? (
          <>
            <p className="c-det mb-s2">{earn}</p>
            <Track pct={earnProgress(m)} color="var(--settled)" label={earn} />
          </>
        ) : (
          <p className="c-det">{m.left > 0 ? 'Send them to friends you’d like to bank with.' : 'You’ve used all your invites.'}</p>
        )}
      </CMain>
      <CFoot>
        <Btn primary lg className="w-full" disabled={busy || m.left <= 0 || !onCreate} onClick={() => void invite()}>
          {busy ? 'Making your invite…' : 'Invite a friend'}
        </Btn>
        {(notice || error) && (
          <p className={cn('c-det mt-s2 break-all', error && 'text-ink')} role={error ? 'alert' : 'status'}>
            {error ?? notice}
          </p>
        )}
      </CFoot>
    </Cell>
  );

  const yours = (
    <Cell>
      <CHead>
        <SecHead label="Your invites">
          <span className="c-det">{m.invites.length === 0 ? 'None yet' : `${active} active of ${m.invites.length}`}</span>
        </SecHead>
      </CHead>
      <CMain>
        {list.length === 0 ? (
          <p className="c-det">Invites you send show here, with whether each friend has joined.</p>
        ) : (
          <Rows>
            {list.map((i) => {
              const s = inviteState(i);
              return (
                <Line key={i.code} className="items-center!">
                  <div className="min-w-0">
                    <p className="c-mono text-sec">{i.code}</p>
                    <p className="c-det mt-[3px]">{when(i)}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-s2">
                    <Chip tone={TONE[s]} core={s === 'active'}>
                      {INVITE_STATE_LABEL[s]}
                    </Chip>
                    {s === 'unused' && (
                      <Btn className="h-[30px]! px-3! text-detail!" onClick={() => void share(i.link)}>
                        Share
                      </Btn>
                    )}
                  </div>
                </Line>
              );
            })}
          </Rows>
        )}
      </CMain>
      <CFoot>
        <p className="c-det">A friend is active once they connect a bank, get a deposit, or spend $5 or more.</p>
      </CFoot>
    </Cell>
  );

  return (
    <>
      {back}
      {intro}
      <div className={cn('c-slab', !desktop && 'c-one')}>
        {left}
        {yours}
      </div>
    </>
  );
}

import { useCallback, useEffect, useState } from 'react';
import InvitesPage, { type InvitesView } from './InvitesPage';
import { createMemberInvite, getMemberInvites } from '@/utils/apiClient';

/** Live Invites: the member's codes from the API, and making one. */
export default function InvitesRoute() {
  const [view, setView] = useState<InvitesView>({ status: 'loading' });

  const load = useCallback(async () => {
    const r = await getMemberInvites();
    if (r.data) setView({ status: 'ready', data: r.data });
    else if (r.locked) setView({ status: 'locked', message: r.locked });
    else setView({ status: 'error', message: r.error ?? 'We couldn’t load your invites just now.' });
  }, []);

  useEffect(() => void load(), [load]);

  return (
    <InvitesPage
      view={view}
      onCreate={async () => {
        const made = await createMemberInvite();
        // the list and what's left come from the server, so a new code is read back rather than added here
        if (made.invite) await load();
        return made;
      }}
    />
  );
}

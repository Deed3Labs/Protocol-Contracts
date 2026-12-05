import { afterEach, describe, expect, test } from 'bun:test';
import { submitMemberOnboarding } from '@/utils/apiClient';

/*
 * The waitlist gate (apps/api signupGate.ts) refuses a new member's onboarding with
 * { error: 'waitlist_required' | 'waitlist_unavailable', message }. The onboarding screens show the
 * thrown message, so the server's text has to reach them rather than a generic "couldn't complete".
 */

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function answer(status: number, body: unknown) {
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
}

describe('submitMemberOnboarding and the waitlist gate', () => {
  test('a waitlist_required refusal throws the server’s message', async () => {
    const message = 'Clear is invite-only for now. Sign in with the email your invite went to, or join the waitlist at useclear.org.';
    answer(403, { error: 'waitlist_required', message });
    await expect(submitMemberOnboarding()).rejects.toThrow(message);
  });

  test('waitlist_unavailable throws its message too', async () => {
    const message = 'We can’t check your invite right now. Try again in a minute.';
    answer(503, { error: 'waitlist_unavailable', message });
    await expect(submitMemberOnboarding()).rejects.toThrow(message);
  });

  test('any other failure still returns null, as the callers expect', async () => {
    answer(500, { error: 'Something broke' });
    expect(await submitMemberOnboarding()).toBeNull();
  });

  test('success returns the account', async () => {
    answer(200, { account: { id: 1 } });
    expect(await submitMemberOnboarding()).toEqual({ account: { id: 1 } } as never);
  });
});

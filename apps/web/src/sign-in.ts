import { type QueryClient, QueryCache, MutationCache } from '@tanstack/react-query';
import { personIdentity, Refused } from './api.ts';

/** Refused for want of the token, or of the cookie it was exchanged for. */
export const needsToken = (error: unknown): boolean => error instanceof Refused && error.status === 401;

const WRONG: Record<number, string> = {
  401: 'That is not the token.',
  429: 'Too many wrong tokens. Try again in a minute.',
};

/**
 * Exchanges the token for the cookie everything after this goes with, and asks
 * for something by it: a browser drops a cookie meant for https when fuda is
 * open over http, and says nothing of it. Null when it worked, otherwise what to
 * tell the person.
 */
export async function signIn(token: string): Promise<string | null> {
  const response = await fetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  }).catch(() => null);

  if (response === null) return 'fuda could not be reached.';
  if (!response.ok) return WRONG[response.status] ?? `fuda answered ${response.status}.`;

  return personIdentity().then(
    () => null,
    (error: unknown) =>
      needsToken(error)
        ? 'The token is right, but this browser did not keep what it got for it. Open fuda by its own address (FUDA_BASE_URL).'
        : String(error instanceof Error ? error.message : error),
  );
}

/**
 * Any of the questions the screen asks can be the first to hear that the
 * cookie is no longer good. Who the person is decides what is shown, so that is asked again.
 */
export function noticingTokenNeeded(client: () => QueryClient) {
  const notice = (error: unknown, key?: readonly unknown[]) => {
    if (needsToken(error) && key?.[0] !== 'person') {
      void client().invalidateQueries({ queryKey: ['person'] });
    }
  };

  return {
    queryCache: new QueryCache({ onError: (error, query) => notice(error, query.queryKey) }),
    mutationCache: new MutationCache({ onError: (error) => notice(error) }),
  };
}

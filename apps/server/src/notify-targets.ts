import type { NotificationMessage, NotificationTarget } from './notify.ts';

/** Delivers nothing: what runs until a webhook is configured. */
export function createNoneTarget(): NotificationTarget {
  return {
    deliver: () => Promise.resolve(),
  };
}

/**
 * POSTs each message to the configured URL. Only a 2xx counts as delivered,
 * and a redirect is not followed: the message would then go somewhere the
 * operator did not name, which is worse than going nowhere.
 */
export function createWebhookTarget(options: { url: string; timeoutMs: number }): NotificationTarget {
  return {
    deliver: async (message: NotificationMessage) => {
      const signal = AbortSignal.timeout(options.timeoutMs);
      let response: Response;

      try {
        response = await fetch(options.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // The wire shape is the structured fields; `text` is a rendering
          // for targets that deliver a line, not part of this payload.
          body: JSON.stringify({
            kind: message.kind,
            count: message.count,
            url: message.url,
            items: message.items,
          }),
          redirect: 'manual',
          signal,
        });
      } catch {
        // A fetch failure names the address it could not reach — path and
        // query secrets included — so it is replaced outright, never wrapped.
        throw new Error(signal.aborted ? 'the webhook timed out' : 'the webhook could not be reached');
      }

      // Read or cancelled either way: an unread body keeps its socket.
      await response.body?.cancel();

      if (!response.ok) {
        throw new Error(`the webhook answered ${response.status}`);
      }
    },
  };
}

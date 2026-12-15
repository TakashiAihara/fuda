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
      const response = await fetch(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`the webhook answered ${response.status}`);
      }
    },
  };
}

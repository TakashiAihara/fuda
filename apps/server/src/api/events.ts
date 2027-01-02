import { CLIENT_HEADER } from '@fuda/core';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Changes, Hand, Sent } from '../events.ts';

export function createEventRoutes(changes: Changes, waitingHands: () => Promise<Hand[]>) {
  const routes = new Hono();

  /**
   * One stream per open screen. Everything that changes is announced here, so
   * an item answered in another tab, or by an agent, does not leave this one
   * showing something that is no longer true.
   *
   * With `listen`, also what is told to that sender: how an answer reaches the
   * agent that asked while it runs. Those carry an id, so a connection that
   * broke goes on from the last one it got (`Last-Event-ID`).
   *
   * With `hands=true` only the tasks to start a session on, for a hand runner,
   * beginning with those asked for while it was away. A hand may come twice;
   * claiming it is what makes it one runner's, once.
   */
  routes.get('/events', (c) => {
    // Asked only for the headers, nobody reads the stream, and so nobody would
    // ever be found to have left it.
    if (c.req.method === 'HEAD') return c.body(null);

    const isRunner = c.req.query('hands') === 'true';
    const sender = c.req.query('listen')?.trim() ?? '';
    // Both count as somebody being there. A page elsewhere can open a stream it
    // cannot read, and over plain http the browser does not say that it is from
    // elsewhere. It cannot send a header of its own without asking first.
    if ((isRunner || sender !== '') && c.req.header(CLIENT_HEADER) === undefined) {
      return c.json({ error: `listening takes the header ${CLIENT_HEADER}`, reason: 'client' }, 403);
    }

    return streamSSE(c, async (stream) => {
      const queue: { event: string; data: string; id?: string }[] = [];
      let wake: (() => void) | null = null;

      const offer = (hand: Hand) => {
        queue.push({ event: 'hand', data: JSON.stringify(hand) });
        wake?.();
      };
      const stopListening = isRunner
        ? changes.run(offer)
        : changes.listen((change) => {
            queue.push({ event: 'change', data: JSON.stringify(change) });
            wake?.();
          });

      const say = ({ id, word }: Sent) => {
        queue.push({ event: 'word', data: JSON.stringify(word), id });
        wake?.();
      };
      const heard = sender === '' ? null : changes.hear(sender, say, c.req.header('last-event-id'));
      // Before anything newer can be told to it.
      heard?.missed.forEach(say);

      stream.onAbort(() => {
        stopListening();
        heard?.stop();
        wake?.();
      });

      // Says the stream is open before anything has happened, which is what
      // lets a client tell "connected and quiet" from "still connecting".
      // To a listening sender, also where it starts from.
      await stream.writeSSE({ event: 'open', data: '{}', ...(heard === null ? {} : { id: heard.at }) });

      try {
        if (isRunner) (await waitingHands()).forEach(offer);

        while (!stream.aborted) {
          const next = queue.shift();

          if (next === undefined) {
            await new Promise<void>((resolve) => {
              wake = resolve;
              // A comment every so often, so a proxy in the middle does not
              // decide the connection is idle and close it.
              setTimeout(resolve, 25_000);
            });
            wake = null;

            if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ data: '', event: 'ping' });
            continue;
          }

          await stream.writeSSE(next);
        }
      } finally {
        stopListening();
        heard?.stop();
      }
    });
  });

  return routes;
}

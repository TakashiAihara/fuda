import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Received = { method: string | undefined; headers: IncomingHttpHeaders; body: string };

export type FakeServer = { url: string; received: Received[]; close: () => Promise<void> };

/**
 * A real HTTP server on an ephemeral port bound to 127.0.0.1 only. It records
 * every request it gets, so a test can say what arrived and, as importantly,
 * that nothing did.
 */
export async function listen(
  answer: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<FakeServer> {
  const received: Received[] = [];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];

    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        method: request.method,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      answer(request, response);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The address of a port nothing listens on: it was free a moment ago. */
export async function refusedUrl(): Promise<string> {
  const server = await listen((_, response) => response.end());
  const url = server.url;

  await server.close();

  return url;
}

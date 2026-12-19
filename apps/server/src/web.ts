import type { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The screen, served from the same origin as the API: one port to publish, and
 * nothing in the browser to configure.
 *
 * Resolved from this file rather than the working directory, so the same image
 * answers however it was started — compose, a shell, or a test.
 */
export const webBundle = fileURLToPath(new URL('../../web/dist/', import.meta.url));

/** The document the root serves, or null when the screen was never built. */
export function webEntry(dir: string): string | null {
  const entry = join(dir, 'index.html');

  return existsSync(entry) ? entry : null;
}

/**
 * Registered after the API, which is what keeps the routes above it in charge of
 * `/api` and `/health`.
 *
 * A bundle that was never built leaves the server answering the API and nothing
 * else, rather than answering `/` with something that looks like a broken page.
 */
export function serveWeb(app: Hono, dir: string): boolean {
  if (webEntry(dir) === null) return false;

  app.get('/*', serveStatic({ root: dir }));

  return true;
}

/**
 * The same screen from a compiled binary, where it is a set of embedded files
 * keyed by the path the browser asks for rather than a directory. A path not
 * in the set falls through, as one missing from the directory does above.
 */
export function serveEmbeddedWeb(app: Hono, files: Record<string, string>): boolean {
  if (files['/index.html'] === undefined) return false;

  app.get('/*', (c, next) => {
    const file = files[c.req.path === '/' ? '/index.html' : c.req.path];

    return file === undefined ? next() : Promise.resolve(new Response(Bun.file(file)));
  });

  return true;
}

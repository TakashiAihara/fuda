import { kaneoImportSchema, outlineImportSchema } from '@fuda/core';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import { AlreadyImported, type ImportRepository, ImportMismatch } from '../repository/imports.ts';

export type ImportRoutesDependencies = {
  imports: ImportRepository;
  /** An import is the person's to run, so nothing sent under another name does. */
  personIdentity: string;
  changes: Changes;
};

const IMPORT_MAX_BYTES = 50 * 1024 * 1024;

const sender = z.string().trim().min(1).optional();
const requestSchema = kaneoImportSchema.extend({ sender });
const outlineRequestSchema = outlineImportSchema.extend({ sender });

export function createImportRoutes({ imports, personIdentity, changes }: ImportRoutesDependencies) {
  const routes = new Hono();

  routes.get('/import/kaneo', async (c) => {
    const workspace = c.req.query('workspace');
    if (workspace === undefined || workspace === '') return c.json({ error: 'which workspace?' }, 400);

    const found = await imports.find(workspace);
    return c.json({ importedAt: found?.importedAt ?? null });
  });

  routes.post(
    '/import/kaneo',
    bodyLimit({
      maxSize: IMPORT_MAX_BYTES,
      onError: (c) => c.json({ error: 'the workspace is larger than fuda takes at once (50 MB)' }, 413),
    }),
    async (c) => {
      const parsed = requestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        // A wrong field is wrong in every task; the first few say as much.
        return c.json(
          { error: 'the import is not readable', problems: parsed.error.issues.slice(0, 20) },
          400,
        );
      }

      const { sender: by, ...input } = parsed.data;
      if (by !== undefined && by !== personIdentity) {
        return c.json({ error: 'only the person imports', reason: 'person_only' }, 403);
      }

      const result = await imports.importKaneo(input).catch((error: unknown) => {
        if (error instanceof AlreadyImported || error instanceof ImportMismatch) return error;
        throw error;
      });
      if (result instanceof AlreadyImported) {
        return c.json({ error: result.message, reason: 'already_imported' }, 409);
      }
      if (result instanceof ImportMismatch) {
        const problems = result.differences.slice(0, 20).map((message) => ({ message }));
        return c.json({ error: result.message, reason: 'mismatch', problems }, 409);
      }

      changes.publish({ type: 'node.changed', nodeId: result.nodeId });
      return c.json(result, 201);
    },
  );

  // What was in the file, read where the file is: fuda unpacks nothing it was
  // sent, and takes no body that is not JSON.
  routes.post(
    '/import/xmind',
    bodyLimit({
      maxSize: IMPORT_MAX_BYTES,
      onError: (c) => c.json({ error: 'the map is larger than fuda takes at once (50 MB)' }, 413),
    }),
    async (c) => {
      const parsed = outlineRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: 'the map is not readable', problems: parsed.error.issues.slice(0, 20) }, 400);
      }

      const { sender: by, parentId, nodes } = parsed.data;
      if (by !== undefined && by !== personIdentity) {
        return c.json({ error: 'only the person imports', reason: 'person_only' }, 403);
      }

      const result = await imports.importOutline(parentId, nodes);
      if (result === null) {
        return c.json({ error: 'there is no node to put it under', reason: 'no_such_parent' }, 404);
      }

      changes.publish({ type: 'node.changed', nodeId: result.nodeId });
      return c.json(result, 201);
    },
  );

  return routes;
}

import { Hono } from 'hono';
import { createActivityRoutes } from './api/activity.ts';
import { createAnsweringRoutes } from './api/answering.ts';
import { createEventRoutes } from './api/events.ts';
import { createItemRoutes } from './api/items.ts';
import type { Changes } from './events.ts';
import type { ActivityRepository } from './repository/activity.ts';
import type { AnsweringRepository } from './repository/answering.ts';
import type { ItemRepository } from './repository/items.ts';

export type AppDependencies = {
  /** True when the database answers. Injected so the app can be tested without one. */
  probeDatabase: () => Promise<boolean>;
  repository: ItemRepository;
  answering: AnsweringRepository;
  activity: ActivityRepository;
  changes: Changes;
  /** Stamped as the sender on anything the browser sends. */
  personIdentity: string;
};

/**
 * `activity` is part of AppDependencies, but may be absent here: an app that
 * never serves /api/activity does not need the table, and the route mounts
 * only when it is given.
 */
export function createApp(deps: Omit<AppDependencies, 'activity'> & { activity?: ActivityRepository }) {
  const app = new Hono();

  /**
   * Reachability of the database is part of being healthy: the server is a
   * façade over it, and compose gates on this. Saying "ok" while the database
   * is unreachable would make the check worse than having none.
   */
  app.get('/health', async (c) => {
    const reachable = await deps.probeDatabase();

    return c.json(
      {
        status: reachable ? 'ok' : 'degraded',
        database: reachable ? 'ok' : 'unreachable',
      },
      reachable ? 200 : 503,
    );
  });

  /**
   * Who the person is, because the screen cannot guess it. It is
   * configuration, and the recipient filter the default view is built on would
   * quietly match nothing if the name were assumed. Kept off `/health`, which
   * compose reads to decide liveness and nothing else.
   */
  app.get('/api/me', (c) => c.json({ identity: deps.personIdentity }));

  app.route(
    '/api',
    createItemRoutes({
      repository: deps.repository,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createAnsweringRoutes({
      answering: deps.answering,
      items: deps.repository,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  if (deps.activity !== undefined) {
    app.route(
      '/api',
      createActivityRoutes({
        activity: deps.activity,
        personIdentity: deps.personIdentity,
        changes: deps.changes,
      }),
    );
  }
  app.route('/api', createEventRoutes(deps.changes));

  return app;
}

export type App = ReturnType<typeof createApp>;

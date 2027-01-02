import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Access } from './access.ts';
import { createActivityRoutes } from './api/activity.ts';
import { createAnsweringRoutes } from './api/answering.ts';
import { createEventRoutes } from './api/events.ts';
import { createImportRoutes } from './api/imports.ts';
import { createItemRoutes } from './api/items.ts';
import { createMcpRoute } from './api/mcp.ts';
import { createMessageRoutes } from './api/messages.ts';
import { createNodeRoutes } from './api/nodes.ts';
import { createPickupRoutes } from './api/pickup.ts';
import { createSuggestionRoutes } from './api/suggestions.ts';
import { recordSenders } from './api/senders.ts';
import type { Changes } from './events.ts';
import type { ActivityRepository } from './repository/activity.ts';
import type { AnsweringRepository } from './repository/answering.ts';
import type { ImportRepository } from './repository/imports.ts';
import type { ItemRepository } from './repository/items.ts';
import type { MessageRepository } from './repository/messages.ts';
import type { NodeRepository } from './repository/nodes.ts';
import type { PickupRepository } from './repository/pickup.ts';
import type { SenderRepository } from './repository/senders.ts';
import type { SuggestionRepository } from './repository/suggestions.ts';

export type AppDependencies = {
  /** Who may ask anything at all. Required, so that no app is opened up by leaving it out. */
  access: Access;
  /** True when the database answers. Injected so the app can be tested without one. */
  probeDatabase: () => Promise<boolean>;
  repository: ItemRepository;
  answering: AnsweringRepository;
  activity: ActivityRepository;
  pickup: PickupRepository;
  nodes: NodeRepository;
  suggestions: SuggestionRepository;
  imports: ImportRepository;
  messages: MessageRepository;
  senders: SenderRepository;
  /** How recently the sender may have been active before `ifStale` lets it take work. */
  pickupMinIntervalMs: number;
  changes: Changes;
  /** Stamped as the sender on anything the browser sends. */
  personIdentity: string;
  /** What agents elsewhere need to be served. Without it `/mcp` only says why it is not. */
  mcp?: { baseUrl: string; token: string } | null;
};

export function createApp(deps: AppDependencies) {
  const app = new Hono();

  // Before everything, what is added to the app later included.
  app.use(deps.access.guard);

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

  // Ahead of what remembers senders: nobody has said who they are here.
  // Nor read much from: this is the one body taken from whoever sends it.
  app.post('/api/session', bodyLimit({ maxSize: 4096 }), deps.access.signIn);

  app.use('/api/*', recordSenders(deps.senders, deps.personIdentity));

  app.route(
    '/api',
    createItemRoutes({
      repository: deps.repository,
      pickup: deps.pickup,
      messages: deps.messages,
      nodes: deps.nodes,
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
  app.route(
    '/api',
    createActivityRoutes({
      activity: deps.activity,
      nodes: deps.nodes,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createPickupRoutes({
      pickup: deps.pickup,
      messages: deps.messages,
      pickupMinIntervalMs: deps.pickupMinIntervalMs,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createNodeRoutes({ nodes: deps.nodes, personIdentity: deps.personIdentity, changes: deps.changes }),
  );
  app.route(
    '/api',
    createSuggestionRoutes({
      suggestions: deps.suggestions,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createImportRoutes({
      imports: deps.imports,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createMessageRoutes({
      messages: deps.messages,
      senders: deps.senders,
      personIdentity: deps.personIdentity,
      changes: deps.changes,
    }),
  );
  app.route(
    '/api',
    createEventRoutes(deps.changes, () => deps.nodes.waitingHands()),
  );

  app.all(
    '/mcp',
    createMcpRoute({
      settings: deps.mcp ?? null,
      personIdentity: deps.personIdentity,
      // Through the front door, checks included: what an agent elsewhere may do is
      // what any other agent may, decided in one place.
      ask: (url, request) => app.fetch(new Request(url, request)),
    }),
  );

  return app;
}

export type App = ReturnType<typeof createApp>;

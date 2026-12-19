import type { Hono } from 'hono';
import { createApp } from './app.ts';
import type { Config } from './config.ts';
import type { Database } from './db/client.ts';
import { createChanges } from './events.ts';
import { runMigrations } from './db/migrate.ts';
import { createNoneTarget, createWebhookTarget } from './notify-targets.ts';
import { startNotifyWorker } from './notify-worker.ts';
import { createActivityRepository } from './repository/activity.ts';
import { createAnsweringRepository } from './repository/answering.ts';
import { createItemRepository } from './repository/items.ts';
import { createNotificationRepository } from './repository/notifications.ts';
import { createPickupRepository } from './repository/pickup.ts';
import { startStaleWorker } from './stale-worker.ts';

/**
 * Everything after the configuration and the database are in hand, shared by
 * the two ways fuda starts: from the repository, reading the screen and the
 * migrations from the tree, and as a compiled binary, reading them from what
 * it embedded.
 */
export async function startServer(
  config: Config,
  database: Database,
  {
    migrate = () => runMigrations(database),
    serveScreen,
  }: { migrate?: () => Promise<void>; serveScreen: (app: Hono) => boolean },
): Promise<void> {
  await migrate();

  const changes = createChanges();
  const pickup = createPickupRepository(database, { staleAfterMs: config.pickupStaleAfterMs });

  const app = createApp({
    probeDatabase: database.probe,
    repository: createItemRepository(database),
    answering: createAnsweringRepository(database),
    activity: createActivityRepository(database),
    pickup,
    pickupMinIntervalMs: config.pickupMinIntervalMs,
    changes,
    personIdentity: config.personIdentity,
  });

  if (!serveScreen(app)) {
    console.log('no screen was built, so only the API is answered');
  }

  const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
  });

  // The sweep runs at least once a minute however long the stale threshold is,
  // so a returned request does not wait out the whole threshold to be noticed.
  const stopStaleWorker = startStaleWorker({ pickup, changes }, Math.min(config.pickupStaleAfterMs, 60_000));

  const notifications = createNotificationRepository(database, {
    personIdentity: config.personIdentity,
    reminderAfterMs: config.notifyReminderAfterMs,
    activityRetentionMs: config.activityRetentionMs,
  });

  const notifyTarget =
    config.notifyTarget === 'webhook' && config.notifyWebhookUrl !== null
      ? createWebhookTarget({ url: config.notifyWebhookUrl, timeoutMs: 10_000 })
      : createNoneTarget();

  const stopNotifyWorker = startNotifyWorker(
    { notifications, target: notifyTarget, baseUrl: config.baseUrl, content: config.notifyContent },
    config.notifyBatchWindowMs,
  );

  console.log(`fuda listening on ${server.url.origin}, reachable at ${config.baseUrl}`);

  const shutdown = async () => {
    // The workers are awaited so work already running — a stamp, a sweep —
    // finishes before the database it writes to is closed.
    await stopStaleWorker();
    await stopNotifyWorker();
    // Open connections are closed rather than waited for: a screen holds the
    // event stream open for as long as it is shown, and waiting for it kept
    // the process (and the embedded store) open until the browser went away.
    await server.stop(true);
    await database.close();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

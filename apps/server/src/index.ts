import { getConnInfo } from 'hono/bun';
import { createAccess } from './access.ts';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createDatabase } from './db/client.ts';
import { createChanges } from './events.ts';
import { runMigrations } from './db/migrate.ts';
import { createNoneTarget, createWebhookTarget } from './notify-targets.ts';
import { startNotifyWorker } from './notify-worker.ts';
import { createActivityRepository } from './repository/activity.ts';
import { createAnsweringRepository } from './repository/answering.ts';
import { createImportRepository } from './repository/imports.ts';
import { createItemRepository } from './repository/items.ts';
import { createMessageRepository } from './repository/messages.ts';
import { createNodeRepository } from './repository/nodes.ts';
import { createNotificationRepository } from './repository/notifications.ts';
import { createPickupRepository } from './repository/pickup.ts';
import { createSenderRepository } from './repository/senders.ts';
import { createSuggestionRepository } from './repository/suggestions.ts';
import { startStaleWorker } from './stale-worker.ts';
import { serveWeb, webBundle } from './web.ts';

const config = loadConfig(process.env);
const database = createDatabase(config.databaseUrl);

await runMigrations(database);

const changes = createChanges();
const pickup = createPickupRepository(database, { staleAfterMs: config.pickupStaleAfterMs });
const nodes = createNodeRepository(database, {
  personIdentity: config.personIdentity,
  taskStallAfterMs: config.taskStallAfterMs,
  handTimeoutMs: config.handTimeoutMs,
  timeZone: config.timeZone,
});

const repository = createItemRepository(database);

const app = createApp({
  access: createAccess({
    baseUrl: config.baseUrl,
    port: config.port,
    allowedHosts: config.allowedHosts,
    token: config.token,
    addressOf: (c) => getConnInfo(c).remote.address ?? '',
  }),
  probeDatabase: database.probe,
  repository,
  answering: createAnsweringRepository(database),
  activity: createActivityRepository(database),
  pickup,
  nodes,
  suggestions: createSuggestionRepository(database, { nodes, personIdentity: config.personIdentity }),
  imports: createImportRepository(database, {
    personIdentity: config.personIdentity,
    timeZone: config.timeZone,
  }),
  messages: createMessageRepository(database, { items: repository, personIdentity: config.personIdentity }),
  senders: createSenderRepository(database, {
    personIdentity: config.personIdentity,
    activityRetentionMs: config.activityRetentionMs,
  }),
  pickupMinIntervalMs: config.pickupMinIntervalMs,
  changes,
  personIdentity: config.personIdentity,
  mcp: config.token === null ? null : { baseUrl: config.baseUrl, token: config.token },
});

if (!serveWeb(app, webBundle)) {
  console.log(`no screen at ${webBundle}, so only the API is answered`);
}

const server = Bun.serve({
  port: config.port,
  fetch: app.fetch,
  // Seconds. An event stream says something every 25; the default of 10 would
  // cut each quiet one before that, and every listener would connect again.
  idleTimeout: 60,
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
if (config.token === null) {
  console.log('no FUDA_TOKEN, so whoever can reach this port can do what the person can');
}

const shutdown = async () => {
  // The workers are awaited so work already running — a stamp, a sweep —
  // finishes before the database it writes to is closed.
  await stopStaleWorker();
  await stopNotifyWorker();
  await server.stop();
  await database.close();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

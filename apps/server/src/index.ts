import { loadConfig } from './config.ts';
import { openDatabase } from './db/client.ts';
import { startServer } from './start.ts';
import { serveWeb, webBundle } from './web.ts';

const config = loadConfig(process.env);

await startServer(config, await openDatabase(config), { serveScreen: (app) => serveWeb(app, webBundle) });

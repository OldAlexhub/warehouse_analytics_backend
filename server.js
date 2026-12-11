import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createWarehouse } from './db/warehouse.js';
import { createCatalog } from './models/catalog.js';
import { createProfiler } from './models/profiler.js';
import { createRelationshipStore } from './models/relationships.js';
import { createSearch } from './models/search.js';
import { createReports } from './models/reports.js';
import { createFreshness } from './models/freshness.js';
import { createQueryCache } from './models/cache.js';
import { createAsk } from './models/ask.js';
import { createTollLookup } from './models/tolls.js';
import { createAuth } from './controller/auth.js';
import { createDataController } from './controller/data.js';
import { BUILTIN_REPORTS } from './reports/builtin.js';
import { createApp } from './app.js';

// Compass Analytics server: a read-only window onto the Fabric warehouse.
// No database of its own; server/data only holds caches (catalog, freshness)
// and the session signing key, all safe to delete.

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '.env'), quiet: true });
const env = process.env;
const dataDir = path.join(here, 'data');
const log = { info: (...a) => console.log(...a), warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) };

const warehouse = createWarehouse({ env });
const catalog = createCatalog({ warehouse, dataDir, log });
const cache = createQueryCache();
const freshness = createFreshness({ catalog, warehouse, dataDir, log, onChange: (id) => cache.invalidateTable(id) });
const profiler = createProfiler({ catalog, warehouse });
const relationships = createRelationshipStore({ catalog, warehouse });
const reports = createReports({ catalog, freshness, builtins: BUILTIN_REPORTS });
const search = createSearch({ catalog, reports, relationships });
const ask = createAsk({ catalog, warehouse, freshness, search, cache });
const tolls = createTollLookup({ catalog, warehouse, freshness, cache, ask });
const auth = createAuth({ env, dataDir });
const data = createDataController({ catalog, warehouse, profiler, relationships, search, reports, freshness, ask, cache, tolls });

await freshness.load();
await catalog.init();

const app = createApp({ env, publicDir: path.join(here, 'public'), log, auth, data, warehouse, catalog });
const port = Number(env.PORT) || 4000;
const server = app.listen(port, () => {
  log.info(`Compass Analytics is running at http://localhost:${port}`);
  if (!auth.configured()) log.warn('Sign-in is not configured: add USER_NAME and PASSWORD to server/.env');
});

// Background work after the server is up: freshness checks and Ask vocabularies.
freshness.start();
ask.warm().catch(() => {});

const shutdown = async () => {
  server.close();
  await warehouse.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

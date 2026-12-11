import fs from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { createWarehouse } from '../db/warehouse.js';
import { quoteName } from '../models/catalog.js';

const env = parseEnv(await fs.readFile(new URL('../.env', import.meta.url), 'utf8'));
const catalog = JSON.parse(await fs.readFile(new URL('../data/catalog.json', import.meta.url), 'utf8'));
const warehouse = createWarehouse({ env });
try {
  const tables = catalog.tables.filter((t) => /orion.*operatorslist/i.test(t.name) && !/test|orion2/.test(t.schema));
  for (const t of tables) {
    const name = [t.database, t.schema, t.name].map(quoteName).join('.');
    const key = t.columns.find((c) => c.name === 'id' || c.name === 'operator_id');
    const { rows } = await warehouse.query(`SELECT COUNT_BIG(*) AS records${key ? `, COUNT(DISTINCT ${quoteName(key.name)}) AS operators` : ''}, MAX([ingestion_date]) AS latestLoad FROM ${name}`, [], { timeoutMs: 60000 });
    console.log(JSON.stringify({ source: t.id, ...rows[0] }));
  }
  const { rows } = await warehouse.query(`SELECT v.name, m.definition FROM [DWH_WH].sys.views v JOIN [DWH_WH].sys.schemas s ON s.schema_id = v.schema_id LEFT JOIN [DWH_WH].sys.sql_modules m ON m.object_id = v.object_id WHERE s.name = @p0 AND v.name IN (@p1, @p2, @p3)`, ['api', 'vw_orion_operatorslist', 'vw_orion_fleetlist', 'vw_orion_providerslists']);
  console.log(JSON.stringify({ views: rows }));
  const api = tables.find((t) => t.schema === 'api');
  const live = tables.find((t) => t.database === 'DWH_LH');
  console.log(JSON.stringify({ missingInLive: api.columns.filter((c) => !live.columns.some((l) => l.name === c.name)).map((c) => c.name), incompatibleTypes: api.columns.filter((c) => live.columns.some((l) => l.name === c.name && l.dataType !== c.dataType)).map((c) => c.name) }));
} finally { await warehouse.close(); }

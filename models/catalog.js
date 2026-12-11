import fs from 'node:fs/promises';
import path from 'node:path';
import { classifyColumn, describeTable, friendlyColumnName, tagDomains, INGESTION_COLUMNS } from './naming.js';
import { currentSource, fixedWindowOf } from './source-selection.js';

// The catalog is the app's map of the warehouse: every database, table, view
// and column the service principal can read, classified for analysis.
// Refreshed from the warehouse on demand and cached on disk so the app starts
// instantly and still works for browsing while the warehouse is waking up.

const SKIP_DATABASES = new Set(['master', 'tempdb', 'model', 'msdb']);
const SKIP_SCHEMAS = new Set(['sys', 'INFORMATION_SCHEMA', 'queryinsights', 'guest']);
const MAX_AGE_MS = 12 * 60 * 60 * 1000;

export const quoteName = (name) => `[${String(name).replace(/]/g, ']]')}]`;

export function createCatalog({ warehouse, dataDir, log = console }) {
  const file = path.join(dataDir, 'catalog.json');
  let state = emptyState();
  let refreshing = null;

  function emptyState() {
    return { tables: [], byId: new Map(), databases: [], refreshedAt: null, error: null };
  }

  function index(raw) {
    const byId = new Map(raw.tables.map((table) => [table.id, table]));
    for (const table of raw.tables) {
      table.currentSourceId = null;
      table.recommendedForReporting = false;
      if (table.historicalWindow && !table.label.endsWith(' (historical slice)')) table.label += ' (historical slice)';
    }
    for (const table of raw.tables) {
      const current = currentSource({ get: (id) => byId.get(id) }, table);
      if (current && current.id !== table.id) { table.currentSourceId = current.id; current.recommendedForReporting = true; }
    }
    return { ...raw, byId };
  }

  async function loadFromDisk() {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      // The cache keeps what the warehouse said; labels, roles and flags are
      // worked out again so a change to those rules applies without a rescan.
      for (const table of raw.tables || []) {
        Object.assign(table, describeTable(table));
        table.columns = table.columns.map((c) => ({
          name: c.name, label: friendlyColumnName(c.name), dataType: c.dataType, nullable: c.nullable,
          maxLength: c.maxLength, ...classifyColumn(c.name, c.dataType, c.maxLength),
        }));
        finishTable(table);
      }
      state = index(raw);
      return true;
    } catch { return false; }
  }

  async function saveToDisk() {
    await fs.mkdir(dataDir, { recursive: true });
    const { byId, ...plain } = state;
    await fs.writeFile(file, JSON.stringify(plain));
  }

  async function discoverDatabase(database, isDefault) {
    const db = quoteName(database);
    const { rows } = await warehouse.query(`
      SELECT c.TABLE_SCHEMA AS s, c.TABLE_NAME AS t, tb.TABLE_TYPE AS k, c.COLUMN_NAME AS c,
             c.DATA_TYPE AS dt, c.ORDINAL_POSITION AS o, c.IS_NULLABLE AS nl, c.CHARACTER_MAXIMUM_LENGTH AS ml
      FROM ${db}.INFORMATION_SCHEMA.COLUMNS c
      JOIN ${db}.INFORMATION_SCHEMA.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
      ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`, [], { maxRows: 500000, timeoutMs: 120000 });

    let declaredKeys = [];
    try {
      const fk = await warehouse.query(`
        SELECT ps.name AS ps, pt.name AS pt, pc.name AS pc, rs.name AS rs, rt.name AS rt, rc.name AS rc
        FROM ${db}.sys.foreign_key_columns f
        JOIN ${db}.sys.tables pt ON pt.object_id = f.parent_object_id
        JOIN ${db}.sys.schemas ps ON ps.schema_id = pt.schema_id
        JOIN ${db}.sys.columns pc ON pc.object_id = f.parent_object_id AND pc.column_id = f.parent_column_id
        JOIN ${db}.sys.tables rt ON rt.object_id = f.referenced_object_id
        JOIN ${db}.sys.schemas rs ON rs.schema_id = rt.schema_id
        JOIN ${db}.sys.columns rc ON rc.object_id = f.referenced_object_id AND rc.column_id = f.referenced_column_id`, [], { timeoutMs: 60000 });
      declaredKeys = fk.rows.map((r) => ({
        from: `${database}.${r.ps}.${r.pt}`, fromColumn: r.pc, to: `${database}.${r.rs}.${r.rt}`, toColumn: r.rc,
      }));
    } catch { /* Not every endpoint exposes key metadata. */ }

    const tables = new Map();
    for (const row of rows) {
      if (SKIP_SCHEMAS.has(row.s)) continue;
      const id = `${database}.${row.s}.${row.t}`;
      if (!tables.has(id)) {
        const type = row.k === 'VIEW' ? 'VIEW' : 'TABLE';
        const description = describeTable({ schema: row.s, name: row.t, type });
        tables.set(id, {
          id, database, schema: row.s, name: row.t, type, isDefaultDatabase: isDefault,
          label: description.label, layer: description.layer, source: description.source,
          columns: [],
        });
      }
      const info = classifyColumn(row.c, row.dt, row.ml);
      tables.get(id).columns.push({
        name: row.c, label: friendlyColumnName(row.c), dataType: row.dt, nullable: row.nl === 'YES',
        maxLength: row.ml, ...info,
      });
    }
    // Keep only the interpreted scope; SQL definitions are not cached or sent
    // to browsers. Lack of metadata permission must not guess a live source.
    try {
      const views = await warehouse.query(`SELECT s.name AS s, v.name AS n, m.definition AS definition FROM ${db}.sys.views v JOIN ${db}.sys.schemas s ON s.schema_id = v.schema_id LEFT JOIN ${db}.sys.sql_modules m ON m.object_id = v.object_id`, [], { timeoutMs: 60000 });
      for (const view of views.rows) {
        const table = tables.get(`${database}.${view.s}.${view.n}`);
        const window = fixedWindowOf(view.definition, database);
        if (table && window) table.historicalWindow = window;
      }
    } catch { /* View definitions may be unavailable on some endpoints. */ }
    for (const table of tables.values()) finishTable(table);
    return { tables: [...tables.values()], declaredKeys };
  }

  function finishTable(table) {
    const names = table.columns.map((c) => c.name.toLowerCase());
    table.domains = tagDomains(`${table.schema} ${table.name} ${names.join(' ')}`);
    // Prefer domains named in the table itself over ones implied by a column.
    const own = tagDomains(`${table.schema} ${table.name}`);
    table.primaryDomain = own[0] || table.domains[0] || 'other';
    table.ingestionColumn = INGESTION_COLUMNS.find((name) => names.includes(name)) || null;
    // The timeline people mean: a transaction/trip/service date, not a birth
    // date or a load timestamp.
    const dateScore = (c) => {
      const n = c.name.toLowerCase();
      let s = c.family === 'date' ? 2 : 0;
      if (/transaction|trip|posted|service|reading|performance|^date$|start_time|^start_at$|pickup|incident|invoice|payment/.test(n)) s += 5;
      if (/period_?start|week_?start/.test(n)) s += 3;
      if (/birth|dob|formation|expir|term|disposal|updated|modified|end/.test(n)) s -= 4;
      return s;
    };
    const dates = table.columns.filter((c) => c.role === 'date' && !c.system).sort((a, b) => dateScore(b) - dateScore(a));
    table.primaryDate = (dates[0] || table.columns.find((c) => c.role === 'date'))?.name || null;
    table.measureCount = table.columns.filter((c) => c.role === 'measure').length;
    table.sqlName = `${quoteName(table.database)}.${quoteName(table.schema)}.${quoteName(table.name)}`;

    // Feeds that append a full copy on every load: count only the newest
    // version of each record, or totals are inflated.
    table.versionKeys = null;
    if (['ingestion_date', 'ingested_at', 'master_loaded_at'].includes(table.ingestionColumn)) {
      const has = (name) => table.columns.find((c) => c.name.toLowerCase() === name.toLowerCase())?.name;
      const key = has('id') || has('_id') || has('fleet_id') || has('transaction_number') || has('transponder_number')
        || (/provider|liftlease/i.test(table.name) && has('providerId'));
      if (key) table.versionKeys = [key];
    }

    // Raw per-file snapshots and test copies stay out of the way unless asked for.
    table.hidden = (!table.isDefaultDatabase && table.schema.toLowerCase() === 'dropbox')
      || /(^|_)(test|tmp|temp|backup|bak|old|stg_test)(_|$)/i.test(table.schema)
      || /\d$/.test(table.schema);
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const started = Date.now();
      const home = warehouse.databaseName();
      let databases = [home];
      try {
        const { rows } = await warehouse.query('SELECT name FROM sys.databases ORDER BY name', [], { timeoutMs: 60000 });
        databases = rows.map((r) => r.name).filter((name) => !SKIP_DATABASES.has(name));
        if (!databases.includes(home)) databases.unshift(home);
      } catch { /* fall back to the configured database */ }

      const tables = [];
      const declaredKeys = [];
      const readable = [];
      for (const database of databases) {
        try {
          const result = await discoverDatabase(database, database === home);
          tables.push(...result.tables);
          declaredKeys.push(...result.declaredKeys);
          readable.push({ name: database, tables: result.tables.length, isDefault: database === home });
        } catch (error) {
          readable.push({ name: database, tables: 0, error: error.message.slice(0, 200), isDefault: database === home });
        }
      }
      // Keep previously-learned row counts across refreshes.
      for (const table of tables) {
        const previous = state.byId.get(table.id);
        if (previous?.rowCount != null) { table.rowCount = previous.rowCount; table.rowCountAt = previous.rowCountAt; }
      }
      state = index({ tables, databases: readable, declaredKeys, refreshedAt: new Date().toISOString(), error: null, refreshMs: Date.now() - started });
      await saveToDisk();
      log.info?.(`[catalog] ${tables.length} tables/views across ${readable.length} databases in ${Date.now() - started} ms`);
      return summary();
    })();
    try { return await refreshing; } catch (error) {
      state.error = error.message;
      throw error;
    } finally { refreshing = null; }
  }

  async function init() {
    const cached = await loadFromDisk();
    const stale = !state.refreshedAt || Date.now() - Date.parse(state.refreshedAt) > MAX_AGE_MS;
    if (!cached || stale) {
      const job = refresh().catch((error) => log.warn?.(`[catalog] refresh failed: ${error.message}`));
      if (!cached) await job;
    }
  }

  function summary() {
    return {
      refreshedAt: state.refreshedAt,
      refreshing: Boolean(refreshing),
      error: state.error,
      databases: state.databases,
      tableCount: state.tables.length,
      columnCount: state.tables.reduce((sum, t) => sum + t.columns.length, 0),
    };
  }

  async function countRows(id) {
    const table = state.byId.get(id);
    if (!table) throw notFound(id);
    const { rows } = await warehouse.query(`SELECT COUNT_BIG(*) AS n FROM ${table.sqlName}`, [], { timeoutMs: 60000 });
    table.rowCount = Number(rows[0].n);
    table.rowCountAt = new Date().toISOString();
    saveToDisk().catch(() => {});
    return table.rowCount;
  }

  function get(id) { return state.byId.get(id) || null; }
  function require(id) {
    const table = state.byId.get(id);
    if (!table) throw notFound(id);
    return table;
  }

  return {
    init, refresh, summary, get, require, countRows,
    tables: () => state.tables,
    declaredKeys: () => state.declaredKeys || [],
    isRefreshing: () => Boolean(refreshing),
  };
}

function notFound(id) {
  const error = new Error(`Table "${id}" is not in the catalog.`);
  error.status = 404;
  return error;
}

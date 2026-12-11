import fs from 'node:fs/promises';
import path from 'node:path';
import { quoteName } from './catalog.js';

// How fresh is every table? For each one we record when data last arrived
// (from its load timestamp column), how many rows arrived per day over the
// last 60 days (its load rhythm), and which business dates the data covers.
// Runs in the background, most-used tables first, and repeats every hour.

const REFRESH_MS = 60 * 60 * 1000;
const CONCURRENCY = 5;
const HISTORY_DAYS = 60;

export function createFreshness({ catalog, warehouse, dataDir, log = console, onChange }) {
  const file = path.join(dataDir, 'freshness.json');
  let byId = new Map();
  let state = { running: false, checkedAt: null, done: 0, total: 0 };
  let timer = null;

  async function load() {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      byId = new Map(raw.tables.map((entry) => [entry.id, entry]));
      state.checkedAt = raw.checkedAt;
    } catch { /* first run */ }
  }

  async function save() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(file, JSON.stringify({ checkedAt: state.checkedAt, tables: [...byId.values()] }));
  }

  function loadExpr(table) {
    const column = table.columns.find((c) => c.name === table.ingestionColumn);
    if (!column) return null;
    const col = quoteName(column.name);
    if (column.family === 'date') return `CAST(${col} AS datetime2)`;
    // Text timestamps such as "2026-10-24T03:30:28.635780+00:00"
    return `COALESCE(CAST(TRY_CONVERT(datetimeoffset, ${col}) AS datetime2), TRY_CONVERT(datetime2, LEFT(${col}, 19)))`;
  }

  function businessDateExpr(table) {
    if (!table.primaryDate || table.primaryDate === table.ingestionColumn) return null;
    const column = table.columns.find((c) => c.name === table.primaryDate);
    if (!column) return null;
    return column.family === 'date' ? `CAST(${quoteName(column.name)} AS date)` : `TRY_CONVERT(date, ${quoteName(column.name)})`;
  }

  async function checkTable(table) {
    const loaded = loadExpr(table);
    const business = businessDateExpr(table);
    const parts = ['COUNT_BIG(*) AS n'];
    if (loaded) parts.push(`MAX(${loaded}) AS lastLoad`, `MIN(${loaded}) AS firstLoad`);
    if (business) parts.push(`MIN(${business}) AS dataFrom`, `MAX(${business}) AS dataTo`);
    const summary = (await warehouse.query(`SELECT ${parts.join(', ')} FROM ${table.sqlName}`, [], { timeoutMs: 90000 })).rows[0];
    let history = [];
    if (loaded) {
      const { rows } = await warehouse.query(`SELECT CONVERT(varchar(10), CAST(${loaded} AS date), 23) AS d, COUNT_BIG(*) AS n
        FROM ${table.sqlName} WHERE ${loaded} >= DATEADD(day, -${HISTORY_DAYS}, SYSUTCDATETIME())
        GROUP BY CONVERT(varchar(10), CAST(${loaded} AS date), 23)`, [], { timeoutMs: 90000 });
      history = rows.map((r) => ({ date: r.d, rows: Number(r.n) })).sort((a, b) => a.date.localeCompare(b.date));
    }
    const entry = {
      id: table.id,
      rows: Number(summary.n),
      loadColumn: table.ingestionColumn,
      lastLoad: iso(summary.lastLoad),
      firstLoad: iso(summary.firstLoad),
      dataColumn: business ? table.primaryDate : null,
      dataFrom: day(summary.dataFrom),
      dataTo: day(summary.dataTo),
      history,
      checkedAt: new Date().toISOString(),
    };
    Object.assign(entry, describe(entry));
    const previous = byId.get(table.id);
    byId.set(table.id, entry);
    table.rowCount = entry.rows;
    if (previous && previous.lastLoad !== entry.lastLoad) onChange?.(table.id);
    return entry;
  }

  async function run() {
    if (state.running) return;
    const tables = [...catalog.tables()].sort((a, b) => priority(a) - priority(b));
    state = { ...state, running: true, done: 0, total: tables.length };
    const queue = [...tables];
    const started = Date.now();
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const table = queue.shift();
        try { await checkTable(table); } catch (error) {
          byId.set(table.id, { id: table.id, error: error.message.slice(0, 200), status: 'unknown', checkedAt: new Date().toISOString() });
        }
        state.done += 1;
        if (state.done % 40 === 0) save().catch(() => {});
      }
    }));
    state = { ...state, running: false, checkedAt: new Date().toISOString() };
    await save();
    log.info?.(`[freshness] checked ${tables.length} tables in ${Math.round((Date.now() - started) / 1000)} s`);
  }

  function start() {
    run().catch((error) => log.warn?.(`[freshness] ${error.message}`));
    timer = setInterval(() => run().catch(() => {}), REFRESH_MS);
    timer.unref?.();
  }

  function get(id) {
    const entry = byId.get(id);
    if (!entry) return null;
    const scope = catalog.get(id)?.historicalWindow;
    return { ...entry, ...describe(entry), ...(scope && !entry.error ? { status: 'historical', cadence: 'Fixed date range' } : {}) };
  }

  function brief(id) {
    const e = get(id);
    if (!e) return null;
    return { lastLoad: e.lastLoad, status: e.status, cadence: e.cadence, dataFrom: e.dataFrom, dataTo: e.dataTo, rows: e.rows };
  }

  function all() { return [...byId.keys()].map(get); }

  return { load, start, run, get, brief, all, progress: () => ({ ...state }) };
}

function priority(table) {
  let p = 0;
  if (!table.isDefaultDatabase) p += 4;
  if (table.hidden) p += 6;
  if (table.schema === 'api') p -= 3;
  if (table.layer === 'Bronze') p += 1;
  return p;
}

const iso = (v) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

/** Status and cadence in words. */
export function describe(entry) {
  if (!entry || entry.error) return { status: 'unknown', cadence: 'Unknown', ageHours: null };
  const last = entry.lastLoad ? Date.parse(entry.lastLoad) : NaN;
  const ageHours = Number.isFinite(last) ? (Date.now() - last) / 3600000 : null;
  const loadDays = (entry.history || []).length;
  const recent = (entry.history || []).filter((h) => Date.now() - Date.parse(h.date) <= 30 * 86400000).length;
  let cadence;
  if (!entry.loadColumn) cadence = 'No load timestamp';
  else if (recent >= 20) cadence = 'Daily';
  else if (recent >= 8) cadence = 'Several times a week';
  else if (recent >= 3) cadence = 'Weekly';
  else if (recent >= 1) cadence = 'Occasionally';
  else if (loadDays) cadence = 'Not in the last 30 days';
  else cadence = 'Not in the last 60 days';
  // "Fresh" is relative to the table's own rhythm: a weekly feed is not stale after 2 days.
  const expectedHours = cadence === 'Daily' ? 36 : cadence === 'Several times a week' ? 96 : cadence === 'Weekly' ? 24 * 9 : 24 * 21;
  let status;
  if (ageHours === null) status = entry.loadColumn ? 'unknown' : 'untracked';
  else if (ageHours <= expectedHours) status = 'fresh';
  else if (ageHours <= expectedHours * 2.5) status = 'aging';
  else status = 'stale';
  return { status, cadence, ageHours };
}

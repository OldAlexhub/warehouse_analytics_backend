import { quoteName } from './catalog.js';

// Instant understanding of any table: size, completeness, ranges, top values,
// plus a starter dashboard built from what the profile found. This is what
// makes every table in the warehouse "report-ready" without anyone building
// a report first.

const CACHE_MS = 60 * 60 * 1000;
const COLUMNS_PER_SCAN = 60;
const MAX_TOP_COLUMNS = 10;

export function createProfiler({ catalog, warehouse }) {
  const cache = new Map();

  async function profile(id, { force = false } = {}) {
    const table = catalog.require(id);
    const hit = cache.get(id);
    if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await build(table);
    cache.set(id, { at: Date.now(), value });
    return value;
  }

  async function build(table) {
    const started = Date.now();
    const cols = table.columns;
    const stats = new Map(cols.map((c) => [c.name, { name: c.name }]));
    let rowCount = 0;

    for (let offset = 0; offset < cols.length; offset += COLUMNS_PER_SCAN) {
      const slice = cols.slice(offset, offset + COLUMNS_PER_SCAN);
      const run = async (approx) => {
        const parts = ['COUNT_BIG(*) AS __rows'];
        slice.forEach((c, i) => {
          const col = quoteName(c.name);
          const k = offset + i;
          parts.push(`COUNT_BIG(${col}) AS nn${k}`);
          const longText = c.family === 'text' && (c.maxLength === -1 || c.role === 'text');
          const distinctOf = c.family === 'text' && c.maxLength > 400 ? `LEFT(${col}, 400)` : col;
          if (!longText && c.family !== 'other' && c.family !== 'boolean') {
            parts.push(approx ? `APPROX_COUNT_DISTINCT(${distinctOf}) AS d${k}` : `COUNT_BIG(DISTINCT ${distinctOf}) AS d${k}`);
          } else if (c.family === 'boolean') {
            parts.push(`SUM(CAST(${col} AS int)) AS t${k}`);
          }
          if (c.family === 'number') {
            parts.push(`MIN(${col}) AS mn${k}`, `MAX(${col}) AS mx${k}`);
            if (c.role === 'measure') parts.push(`SUM(CAST(${col} AS float)) AS s${k}`, `AVG(CAST(${col} AS float)) AS a${k}`);
          } else if (c.role === 'date') {
            const d = c.family === 'date' ? col : `TRY_CONVERT(datetime2, ${col})`;
            parts.push(`MIN(${d}) AS mn${k}`, `MAX(${d}) AS mx${k}`);
            if (c.family === 'text') parts.push(`COUNT_BIG(${d}) AS ok${k}`);
          } else if (c.role === 'measure' && c.family === 'text') {
            const n = `TRY_CAST(REPLACE(REPLACE(LTRIM(RTRIM(${col})), '$', ''), ',', '') AS decimal(38,4))`;
            parts.push(`MIN(${n}) AS mn${k}`, `MAX(${n}) AS mx${k}`, `SUM(${n}) AS s${k}`, `COUNT_BIG(${n}) AS ok${k}`);
          } else if (c.family === 'text' && !longText) {
            parts.push(`MAX(LEN(${col})) AS ln${k}`);
          }
        });
        return warehouse.query(`SELECT ${parts.join(', ')} FROM ${table.sqlName}`, [], { timeoutMs: 180000 });
      };
      let result;
      try { result = await run(true); } catch { result = await run(false); }
      const row = result.rows[0];
      rowCount = Number(row.__rows);
      slice.forEach((c, i) => {
        const k = offset + i;
        const s = stats.get(c.name);
        s.nonNull = num(row[`nn${k}`]);
        s.nullPct = rowCount ? 1 - s.nonNull / rowCount : 0;
        if (row[`d${k}`] !== undefined) s.distinct = Math.min(num(row[`d${k}`]), s.nonNull);
        if (row[`t${k}`] !== undefined) s.trueCount = num(row[`t${k}`]);
        if (row[`mn${k}`] !== undefined) { s.min = plain(row[`mn${k}`]); s.max = plain(row[`mx${k}`]); }
        if (row[`s${k}`] !== undefined) s.sum = num(row[`s${k}`]);
        if (row[`a${k}`] !== undefined) s.avg = num(row[`a${k}`]);
        if (row[`ok${k}`] !== undefined) s.parsedPct = s.nonNull ? num(row[`ok${k}`]) / s.nonNull : 0;
        if (row[`ln${k}`] !== undefined) s.maxLength = num(row[`ln${k}`]);
      });
    }

    // Top values for the columns people group by.
    const candidates = cols
      .map((c) => ({ c, s: stats.get(c.name) }))
      .filter(({ c, s }) => !c.system && ['dimension', 'key', 'flag'].includes(c.role) && s.distinct > 0 && s.distinct <= 5000 && s.nonNull > 0)
      .sort((a, b) => rankDimension(a) - rankDimension(b))
      .slice(0, MAX_TOP_COLUMNS);
    if (candidates.length) {
      const unions = candidates.map(({ c }, i) => {
        const v = c.family === 'text' ? `LEFT(${quoteName(c.name)}, 400)` : `CAST(${quoteName(c.name)} AS nvarchar(400))`;
        return `SELECT * FROM (SELECT TOP (10) ${i} AS ci, ${v} AS v, COUNT_BIG(*) AS n
        FROM ${table.sqlName} GROUP BY ${v} ORDER BY COUNT_BIG(*) DESC) x${i}`;
      });
      try {
        const { rows } = await warehouse.query(unions.join('\nUNION ALL\n'), [], { timeoutMs: 180000 });
        for (const r of rows) {
          const s = stats.get(candidates[r.ci].c.name);
          (s.top ||= []).push({ value: r.v, count: num(r.n) });
        }
        for (const { c } of candidates) stats.get(c.name).top?.sort((a, b) => b.count - a.count);
      } catch { /* top values are a nice-to-have */ }
    }

    let currentRows = null;
    if (table.versionKeys) {
      try {
        const { rows } = await warehouse.query(`SELECT COUNT_BIG(DISTINCT ${quoteName(table.versionKeys[0])}) AS n FROM ${table.sqlName}`, [], { timeoutMs: 60000 });
        currentRows = Number(rows[0].n);
      } catch { /* optional */ }
    }

    table.rowCount = rowCount;
    table.rowCountAt = new Date().toISOString();
    const columns = cols.map((c) => ({ ...c, stats: stats.get(c.name) }));
    return {
      id: table.id, rowCount, currentRows, versionKeys: table.versionKeys, profiledAt: new Date().toISOString(), elapsedMs: Date.now() - started,
      columns, suggestions: suggestTiles(table, columns, rowCount),
    };
  }

  return { profile };
}

function rankDimension({ c, s }) {
  // Low-cardinality, well-filled categories first; ids last.
  const cardinality = s.distinct <= 1 ? 1000 : s.distinct <= 40 ? s.distinct : 200 + s.distinct / 10;
  const emptiness = (s.nullPct || 0) * 100;
  return cardinality + emptiness + (c.role === 'key' ? 300 : 0);
}

const num = (v) => (v === null || v === undefined ? null : Number(v));
const plain = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? Number(v) : v);

/** A starter dashboard for any table, chosen from what the profile found. */
export function suggestTiles(table, columns, rowCount) {
  const tiles = [];
  const t = (name) => `t0.${name}`;
  const usable = (c) => !c.system && c.stats && c.stats.nonNull > 0;
  const dates = columns.filter((c) => c.role === 'date' && usable(c) && (c.family === 'date' || (c.stats.parsedPct ?? 0) > 0.8))
    .sort((a, b) => Number(b.name === table.primaryDate) - Number(a.name === table.primaryDate) || b.stats.nonNull - a.stats.nonNull);
  const date = dates[0];
  const measures = columns.filter((c) => c.role === 'measure' && usable(c) && (c.stats.distinct ?? 2) > 1 && !/lat|lon|year|zip|order|count$/i.test(c.name))
    .sort((a, b) => score(b) - score(a));
  const dims = columns.filter((c) => !c.system && ['dimension', 'key', 'flag'].includes(c.role)
      && c.stats?.distinct >= 2 && c.stats.distinct <= 60 && (c.stats.nullPct ?? 0) < 0.9 && !/time$|lane|^axle|hash|email|mobile|phone|address|zip/i.test(c.name))
    .sort((a, b) => dimScore(b) - dimScore(a));
  const main = measures[0];
  // Versioned feeds: newest version of each record only.
  const base = table.versionKeys ? { table: table.id, latest: { keys: table.versionKeys, orderBy: table.ingestionColumn } } : { table: table.id };
  const aggFor = (m) => (/rating|score|rate|pct|percent|ratio|balance|avg|average/i.test(m.name) ? 'avg' : 'sum');
  const word = (m) => (aggFor(m) === 'avg' ? 'Average' : 'Total');

  tiles.push({ id: 'rows', title: table.versionKeys ? 'Records (current)' : 'Records', type: 'kpi', spec: { ...base, measures: [{ agg: 'count' }] }, size: 's' });
  measures.slice(0, 3).forEach((m, i) => tiles.push({
    id: `kpi${i}`, title: `${word(m)} ${m.label}`, type: 'kpi', size: 's',
    spec: { ...base, measures: [{ field: t(m.name), agg: aggFor(m), label: `${word(m)} ${m.label}` }] },
  }));
  if (date) {
    const span = spanDays(date.stats.min, date.stats.max);
    const bucket = span > 1100 ? 'quarter' : span > 120 ? 'month' : span > 30 ? 'week' : 'day';
    tiles.push({
      id: 'trend', title: main ? `${word(main)} ${main.label} by ${bucket}` : `Records by ${bucket} of ${date.label}`, type: main ? 'area' : 'column', size: 'l',
      spec: { ...base, groupBy: [{ field: t(date.name), bucket }], measures: [main ? { field: t(main.name), agg: aggFor(main) } : { agg: 'count' }], limit: 500 },
    });
  }
  dims.slice(0, 4).forEach((d, i) => tiles.push({
    id: `by${i}`, title: main ? `${main.label} by ${d.label}` : `Records by ${d.label}`, type: 'bar', size: 'm',
    spec: { ...base, groupBy: [{ field: t(d.name) }], measures: [main ? { field: t(main.name), agg: aggFor(main) } : { agg: 'count' }], sort: [{ field: 'm0', dir: 'desc' }], limit: 15 },
  }));
  if (date && dims[0] && dims[0].stats.distinct <= 8) {
    tiles.push({
      id: 'mix', title: `Records by ${dims[0].label} over time`, type: 'stacked', size: 'l',
      spec: { ...base, groupBy: [{ field: t(date.name), bucket: spanDays(date.stats.min, date.stats.max) > 120 ? 'month' : 'day' }, { field: t(dims[0].name) }], measures: [{ agg: 'count' }], limit: 2000 },
    });
  }
  const show = columns.filter((c) => !c.system && c.role !== 'text').slice(0, 12).map((c) => t(c.name));
  tiles.push({
    id: 'latest', title: date ? 'Most recent records' : 'Sample records', type: 'table', size: 'l',
    spec: { ...base, columns: show, sort: date ? [{ field: t(date.name), dir: 'desc' }] : [], limit: 50 },
  });
  return { tiles, date: date?.name || null, rowCount };
}

function score(c) {
  const money = /amount|debit|credit|cost|price|fee|fare|toll|bonus|fine|lease|revenue|expense|refund/i.test(c.name) ? 2 : 0;
  const hours = /hours|miles|trips|qty|distance|duration/i.test(c.name) ? 1 : 0;
  const weak = /balance|rate|rating/i.test(c.name) ? -1 : 0;
  return money + hours + weak + (c.stats.nonNull || 0) / 1e9;
}

function dimScore(c) {
  const n = c.name.toLowerCase();
  let s = 0;
  if (/division|provider|agency|status|type|make|model|vendor|plaza|driver|operator|state|category|reason|stage|partner|service|source|insurance|lend/.test(n)) s += 5;
  if (c.role === 'flag') s -= 2;
  if (c.role === 'key') s -= 3;
  if (c.stats.distinct >= 3 && c.stats.distinct <= 30) s += 2;
  return s - (c.stats.nullPct || 0) * 3;
}

function spanDays(min, max) {
  const a = Date.parse(min); const b = Date.parse(max);
  return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / 86400000 : 0;
}

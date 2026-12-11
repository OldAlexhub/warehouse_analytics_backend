import { normalizeKey, splitWords } from './naming.js';
import { quoteName } from './catalog.js';

// Finds how tables connect. Two sources, strongest first:
//   declared - foreign keys defined in the warehouse
//   inferred - matched by column names (providerId -> providers list.id)
//              and by business keys (plate, VIN, transponder)
// Nothing is stored: links are worked out from the catalog, and verification
// results live in memory until the server restarts.
// Inferred links can be verified against real data (match rate and whether
// the lookup side is unique, i.e. whether the join can duplicate rows).

const KEY_SUFFIXES = ['uuid', 'guid', 'id', 'key', 'code', 'number', 'no', 'num'];
const GENERIC = new Set(['id', 'key', 'code', 'number', 'no', 'num', 'uuid', 'guid', 'rowkey', 'rowid', 'name', 'type', 'status', 'requestid', 'batchid', 'runid', 'fileid', 'recordid', 'objectid', 'externalid', 'sourceid']);
const LAYER_RANK = { Gold: 0, View: 1, Silver: 2, null: 3, Staging: 4, Bronze: 5, Raw: 6 };
// Business identifiers that are spelled differently from table to table.
const FAMILIES = [
  { id: 'plate', test: (n) => /plate|licen[cs]e(plate)?$|tagplate/.test(n) && !/state$/.test(n), label: 'license plate' },
  { id: 'vin', test: (n) => /(^|[^a-z])?vin(number)?$/.test(n), label: 'VIN' },
  { id: 'transponder', test: (n) => /transponder(number|id)?$|tollpass$|tolltag$/.test(n) && !/plate/.test(n), label: 'toll tag' },
  { id: 'employee', test: (n) => /employee(id|number|no)$/.test(n), label: 'employee ID' },
];

function singular(word) {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('sses')) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Words that say what one row of the table is: "bronze_orion_operatorslist" -> ["operator"]. */
function entityWords(table) {
  const words = splitWords(table.name).map((w) => singular(w.toLowerCase()));
  const noise = new Set(['bronze', 'silver', 'gold', 'vw', 'v', 'brz', 'slv', 'dim', 'fact', 'fct', 'stg', 'list', 'lists', 'orion', 'api', 'tbl', 'table', 'master', 'data', 'current', 'latest', 'all']);
  const out = words.filter((w) => !noise.has(w) && !/^div\d*$/.test(w) && !/^\d+$/.test(w));
  // "operatorslist" arrives as one word; peel "list" off the end.
  return out.flatMap((w) => (w.endsWith('list') && w.length > 4 ? [singular(w.slice(0, -4))] : [w]));
}

function keyStem(columnName) {
  let n = normalizeKey(columnName);
  for (const suffix of KEY_SUFFIXES) {
    if (n.length > suffix.length && n.endsWith(suffix)) { n = n.slice(0, -suffix.length); break; }
  }
  return n;
}

export function inferRelationships(tables, declaredKeys = []) {
  const results = new Map();
  const add = (rel) => {
    const id = `${rel.from}|${rel.fromColumn}|${rel.to}|${rel.toColumn}`;
    const reverse = `${rel.to}|${rel.toColumn}|${rel.from}|${rel.fromColumn}`;
    if (results.has(id) || (rel.kind === 'shared' && results.has(reverse))) return;
    results.set(id, { id, ...rel });
  };

  for (const fk of declaredKeys) {
    add({ ...fk, kind: 'lookup', source: 'declared', confidence: 1, reason: 'Foreign key defined in the warehouse' });
  }

  const entities = tables.map((table) => ({ table, words: entityWords(table) }));
  const columnIndex = new Map(); // normalized column name -> [{table, column}]
  for (const table of tables) {
    for (const column of table.columns) {
      if (column.system || !['key', 'dimension'].includes(column.role)) continue;
      const n = normalizeKey(column.name);
      if (!columnIndex.has(n)) columnIndex.set(n, []);
      columnIndex.get(n).push({ table, column });
    }
  }

  for (const table of tables) {
    for (const column of table.columns) {
      if (column.role !== 'key' || column.system) continue;
      const n = normalizeKey(column.name);
      const stem = keyStem(column.name);

      // 1) lookup: operatorId -> an "operator" table that has id / operatorId
      if (stem && stem.length >= 3 && !GENERIC.has(n)) {
        const candidates = [];
        for (const { table: other, words } of entities) {
          if (other.id === table.id) continue;
          const hit = words.find((w) => w.length >= 3 && (stem === w || stem.endsWith(w) || (w.endsWith(stem) && stem.length >= 4)));
          if (!hit) continue;
          const target = other.columns.find((c) => normalizeKey(c.name) === n)
            || other.columns.find((c) => normalizeKey(c.name) === 'id')
            || other.columns.find((c) => normalizeKey(c.name) === `${hit}id`);
          if (!target) continue;
          const exact = stem === hit;
          candidates.push({
            from: table.id, fromColumn: column.name, to: other.id, toColumn: target.name,
            kind: 'lookup', source: 'inferred',
            confidence: (exact ? 0.85 : 0.7) + (normalizeKey(target.name) === 'id' ? 0.05 : 0) - (LAYER_RANK[other.layer] ?? 3) * 0.01,
            reason: `"${column.name}" points to ${other.label} (${target.name})`,
          });
        }
        candidates.sort((a, b) => b.confidence - a.confidence).slice(0, 4).forEach(add);
      }

      // 2) shared key: the same specific column appears in other tables
      if (!GENERIC.has(n) && stem.length >= 3) {
        const peers = (columnIndex.get(n) || []).filter((p) => p.table.id !== table.id);
        peers
          .sort((a, b) => (LAYER_RANK[a.table.layer] ?? 3) - (LAYER_RANK[b.table.layer] ?? 3))
          .slice(0, 6)
          .forEach((peer) => add({
            from: table.id, fromColumn: column.name, to: peer.table.id, toColumn: peer.column.name,
            kind: 'shared', source: 'inferred', confidence: 0.6,
            reason: `Both tables have "${column.name}"`,
          }));
      }
    }
  }

  // 3) business keys with different spellings (plate, VIN, toll tag)
  for (const family of FAMILIES) {
    const members = [];
    for (const table of tables) {
      for (const column of table.columns) {
        if (column.system || column.family !== 'text') continue;
        if (family.test(normalizeKey(column.name))) members.push({ table, column });
      }
    }
    const isEntity = (m) => /fleet|vehicle|unit|transponder/.test(entityWords(m.table).join(' '));
    const hubs = members.filter(isEntity);
    for (const member of members) {
      hubs
        .filter((hub) => hub.table.id !== member.table.id)
        .sort((a, b) => (LAYER_RANK[a.table.layer] ?? 3) - (LAYER_RANK[b.table.layer] ?? 3))
        .slice(0, 3)
        .forEach((hub) => add({
          from: member.table.id, fromColumn: member.column.name, to: hub.table.id, toColumn: hub.column.name,
          kind: 'lookup', source: 'inferred', confidence: 0.65,
          reason: `Matches on ${family.label}`,
        }));
    }
  }

  return [...results.values()];
}

export function createRelationshipStore({ catalog, warehouse }) {
  const verified = new Map(); // relationship id -> verification result (kept in memory)
  let cache = { key: null, list: [] };

  function all() {
    const key = catalog.summary().refreshedAt;
    if (cache.key !== key) cache = { key, list: inferRelationships(catalog.tables(), catalog.declaredKeys()) };
    return cache.list.map((rel) => ({ ...rel, verification: verified.get(rel.id) || null }));
  }

  /** Links touching one table, as seen from that table. */
  function forTable(id, { all: includeHidden = false } = {}) {
    const self = catalog.get(id);
    const rank = (rel) => {
      const t = catalog.get(rel.other);
      return (t?.isDefaultDatabase ? 0 : 1) + (LAYER_RANK[t?.layer ?? null] ?? 3) * 0.1;
    };
    return all()
      .filter((rel) => rel.from === id || rel.to === id)
      .map((rel) => (rel.from === id
        ? { ...rel, direction: "out", other: rel.to, column: rel.fromColumn, otherColumn: rel.toColumn }
        : { ...rel, direction: "in", other: rel.from, column: rel.toColumn, otherColumn: rel.fromColumn }))
      // Raw drops and test copies only show up when you are looking at one.
      .filter((rel) => includeHidden || self?.hidden || !catalog.get(rel.other)?.hidden)
      .sort((a, b) => (b.verification?.matchRate ?? b.confidence) - (a.verification?.matchRate ?? a.confidence) || rank(a) - rank(b));
  }

  async function verify(id) {
    const rel = all().find((r) => r.id === id);
    if (!rel) { const error = new Error("Unknown relationship."); error.status = 404; throw error; }
    const a = catalog.require(rel.from); const b = catalog.require(rel.to);
    const ak = keyText(`a0.${quoteName(rel.fromColumn)}`);
    const bk = keyText(`b0.${quoteName(rel.toColumn)}`);
    const { rows } = await warehouse.query(`
      WITH a AS (SELECT TOP (5000) ${ak} AS k FROM ${a.sqlName} a0 WHERE a0.${quoteName(rel.fromColumn)} IS NOT NULL),
           b AS (SELECT DISTINCT ${bk} AS k FROM ${b.sqlName} b0 WHERE b0.${quoteName(rel.toColumn)} IS NOT NULL)
      SELECT COUNT_BIG(*) AS sampled, COUNT_BIG(b.k) AS matched FROM a LEFT JOIN b ON a.k = b.k`, [], { timeoutMs: 90000 });
    const uniq = await warehouse.query(`SELECT COUNT_BIG(*) AS n, COUNT_BIG(DISTINCT ${bk}) AS d FROM ${b.sqlName} b0 WHERE b0.${quoteName(rel.toColumn)} IS NOT NULL`, [], { timeoutMs: 90000 });
    const sampled = Number(rows[0].sampled); const matched = Number(rows[0].matched);
    const n = Number(uniq.rows[0].n); const d = Number(uniq.rows[0].d);
    const result = {
      sampled, matched, matchRate: sampled ? matched / sampled : 0,
      targetRows: n, targetDistinct: d, targetUnique: n === d,
      checkedAt: new Date().toISOString(),
    };
    verified.set(id, result);
    return result;
  }

  return { all, forTable, verify };
}

const keyText = (expr) => `UPPER(LTRIM(RTRIM(CAST(${expr} AS varchar(200)))))`;

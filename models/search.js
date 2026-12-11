import { quoteName } from './catalog.js';
import { DOMAINS, SYNONYMS, normalizeKey, splitWords } from './naming.js';

// Two kinds of search:
//  1. findEverything - instant, in memory: reports, tables, columns, domains.
//  2. searchValues   - goes to the warehouse: finds a plate, a name, an ID...
//     inside the data itself and streams hits table by table.

const LAYER_PENALTY = { Gold: 0, View: 0.5, Silver: 1, Staging: 3, Bronze: 2.5, Raw: 3 };
const penalty = (layer) => LAYER_PENALTY[layer] ?? 1.5;
const VALUE_COLUMN = /name|plate|vin|email|phone|mobile|number|code|unit|tag|transponder|plaza|make|model|driver|operator|provider|vendor|employee|uuid|^id$|_id$|id$|description|address|city/i;

function tokenize(text) {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
}

function expand(tokens) {
  return tokens.map((token) => {
    const variants = new Set([token]);
    if (token.endsWith('s') && token.length > 3) variants.add(token.slice(0, -1));
    for (const syn of SYNONYMS[token] || []) variants.add(syn);
    return [...variants];
  });
}

function wordsOf(text) {
  return splitWords(text).map((w) => w.toLowerCase());
}

/** 0 = no match; higher is better. */
function matchScore(variants, words, joined) {
  let best = 0;
  for (const v of variants) {
    if (words.includes(v)) best = Math.max(best, 10);
    else if (words.some((w) => w.startsWith(v))) best = Math.max(best, 7);
    else if (v.length >= 3 && joined.includes(v)) best = Math.max(best, 4);
  }
  return best;
}

export function createSearch({ catalog, reports, relationships }) {
  let index = { key: null, tables: [] };

  function tableIndex() {
    const key = catalog.summary().refreshedAt;
    if (index.key === key) return index.tables;
    index = {
      key,
      tables: catalog.tables().map((t) => {
        const nameWords = [...wordsOf(t.label), ...wordsOf(t.name), t.schema.toLowerCase(), ...(t.source ? [t.source.toLowerCase()] : [])];
        const domainWords = t.domains.flatMap((d) => wordsOf(DOMAINS.find((x) => x.id === d)?.label || d));
        return {
          table: t,
          nameWords, nameJoined: normalizeKey(`${t.name} ${t.label}`),
          domainWords,
          columns: t.columns.map((c) => ({ column: c, words: [...wordsOf(c.name), ...wordsOf(c.label)], joined: normalizeKey(c.name) })),
        };
      }),
    };
    return index.tables;
  }

  function findEverything(query, { limit = 12, all: includeHidden = false } = {}) {
    const tokens = tokenize(query);
    if (!tokens.length) return { query, reports: [], tables: [], columns: [], domains: [] };
    const groups = expand(tokens);

    // Reports
    const reportHits = [];
    for (const report of reports.list()) {
      const words = [...wordsOf(report.title), ...wordsOf(report.category || ''), ...(report.tags || []).flatMap(wordsOf)];
      const descWords = wordsOf(report.description || '');
      const joined = normalizeKey(`${report.title} ${report.description} ${(report.tags || []).join(' ')}`);
      let total = 0; let all = true;
      for (const variants of groups) {
        const s = Math.max(matchScore(variants, words, joined), matchScore(variants, descWords, '') * 0.5);
        if (!s) all = false;
        total += s;
      }
      if (total > 0) reportHits.push({ type: 'report', id: report.id, title: report.title, description: report.description, category: report.category, available: report.available !== false, score: total + (all ? 15 : 0) + (report.builtIn ? 2 : 0) });
    }

    // Tables and columns
    const tableHits = [];
    const columnHits = [];
    for (const entry of tableIndex()) {
      if (entry.table.hidden && !includeHidden) continue;
      let total = 0; let all = true; const matchedColumns = [];
      for (const variants of groups) {
        const byName = matchScore(variants, entry.nameWords, entry.nameJoined);
        const byDomain = matchScore(variants, entry.domainWords, '') * 0.6;
        let byColumn = 0;
        for (const c of entry.columns) {
          const s = matchScore(variants, c.words, c.joined);
          if (s >= 7) {
            byColumn = Math.max(byColumn, s * 0.35);
            if (matchedColumns.length < 4 && !matchedColumns.includes(c.column.name)) matchedColumns.push(c.column.name);
            if (s === 10 && !c.column.system) columnHits.push({ table: entry.table, column: c.column, score: s - penalty(entry.table.layer) });
          }
        }
        const s = Math.max(byName, byDomain, byColumn);
        if (!s) all = false;
        total += s;
      }
      if (total > 0) {
        const t = entry.table;
        tableHits.push({
          type: 'table', id: t.id, label: t.label, name: t.name, schema: t.schema, database: t.database, layer: t.layer, dataLayer: t.dataLayer, source: t.source,
          domains: t.domains, columns: t.columns.length, rowCount: t.rowCount ?? null, matchedColumns,
          score: total + (all ? 12 : 0) - penalty(t.layer) + (t.isDefaultDatabase ? 1 : 0) + (t.recommendedForReporting ? 10 : 0) - (t.historicalWindow ? 20 : 0),
        });
      }
    }

    const domainHits = DOMAINS.filter((d) => groups.some((variants) => variants.some((v) => d.id.startsWith(v) || d.label.toLowerCase().startsWith(v) || d.keywords.includes(v))))
      .map((d) => ({ type: 'domain', id: d.id, label: d.label, tables: catalog.tables().filter((t) => t.domains.includes(d.id)).length }));

    const byScore = (a, b) => b.score - a.score;
    return {
      query,
      reports: reportHits.sort(byScore).slice(0, limit),
      tables: tableHits.sort(byScore).slice(0, limit * 2),
      columns: columnHits.sort(byScore).slice(0, limit).map(({ table, column }) => ({
        type: 'column', table: table.id, tableLabel: table.label, layer: table.layer, dataLayer: table.dataLayer, column: column.name, label: column.label, role: column.role, dataType: column.dataType,
      })),
      domains: domainHits,
    };
  }

  /**
   * Look for a value inside the data. Calls onHit for each table that has
   * matches. Stops early when signal aborts.
   */
  async function searchValues(query, { warehouse, onHit, onProgress, signal, maxTables = 150, concurrency = 5 }) {
    const q = String(query || '').trim();
    if (q.length < 2) return { searched: 0 };
    const numeric = /^-?\d+(\.\d+)?$/.test(q);
    const plans = [];
    for (const t of catalog.tables()) {
      if (t.hidden) continue;
      // (MAX) columns are skipped: a LIKE over them is slow and they hold notes, not names.
      const textCols = t.columns.filter((c) => !c.system && c.family === 'text' && c.maxLength > 0 && c.maxLength <= 8000 && VALUE_COLUMN.test(c.name));
      const numCols = numeric ? t.columns.filter((c) => !c.system && c.family === 'number' && c.role === 'key') : [];
      if (!textCols.length && !numCols.length) continue;
      const core = ['tolls', 'vehicles', 'providers', 'operators'].includes(t.primaryDomain);
      const priority = penalty(t.layer) - (t.isDefaultDatabase ? 1 : 0) - (t.domains.length ? 0.5 : 0) - (core ? 0.75 : 0) - (t.schema === 'api' ? 0.5 : 0);
      plans.push({ table: t, textCols: textCols.slice(0, 10), numCols: numCols.slice(0, 4), priority });
    }
    plans.sort((a, b) => a.priority - b.priority);
    const queue = plans.slice(0, maxTables);
    let done = 0;

    async function runOne({ table, textCols, numCols }) {
      const params = [];
      const p = (v) => { params.push(v); return `@p${params.length - 1}`; };
      const pattern = p(`%${q.replace(/[\\%_[]/g, (ch) => `\\${ch}`)}%`);
      const conds = textCols.map((c) => ({ c, sql: `${quoteName(c.name)} LIKE ${pattern} ESCAPE '\\'` }));
      if (numCols.length) {
        const value = p(Number(q));
        conds.push(...numCols.map((c) => ({ c, sql: `${quoteName(c.name)} = ${value}` })));
      }
      const display = pickDisplay(table, conds.map((x) => x.c));
      const which = `CASE ${conds.map((x, i) => `WHEN ${x.sql} THEN ${i}`).join(' ')} END`;
      const sql = `SELECT TOP (5) ${display.map((c) => `${castOut(c)} AS ${quoteName(c.name)}`).join(', ')}, ${which} AS __m, COUNT_BIG(*) OVER () AS __total
        FROM ${table.sqlName} WHERE ${conds.map((x) => `(${x.sql})`).join(' OR ')}`;
      const { rows } = await warehouse.query(sql, params, { timeoutMs: 25000, maxRows: 5 });
      if (!rows.length) return;
      const matched = [...new Set(rows.map((r) => conds[r.__m]?.c.name).filter(Boolean))];
      onHit({
        table: table.id, label: table.label, layer: table.layer, dataLayer: table.dataLayer, source: table.source, schema: table.schema, domains: table.domains,
        total: Number(rows[0].__total), matchedColumns: matched,
        columns: display.map((c) => ({ name: c.name, label: c.label })),
        rows: rows.map((r) => Object.fromEntries(display.map((c) => [c.name, plain(r[c.name])]))),
      });
    }

    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length && !signal?.aborted) {
        const plan = queue.shift();
        try { await runOne(plan); } catch { /* a slow or odd table must not stop the search */ }
        done += 1;
        onProgress?.({ done, total: Math.min(plans.length, maxTables) });
      }
    });
    await Promise.all(workers);
    return { searched: done, candidates: plans.length };
  }

  return { findEverything, searchValues, relationships };
}

function pickDisplay(table, matched) {
  const chosen = [];
  const add = (c) => { if (c && !chosen.includes(c) && chosen.length < 7) chosen.push(c); };
  matched.slice(0, 3).forEach(add);
  const preferred = /^(id|name|full_?name|first_?name|last_?name|plate|vin|unit_?id|provider_?id|operator_?id|division(_?id)?|status|make|model|amount|debit|transaction_date|date)$/i;
  table.columns.filter((c) => !c.system && preferred.test(c.name)).forEach(add);
  table.columns.filter((c) => !c.system && c.family !== 'other').slice(0, 7).forEach(add);
  return chosen;
}

function castOut(c) {
  const col = quoteName(c.name);
  if (c.family === 'other' || c.family === 'guid') return `CAST(${col} AS nvarchar(400))`;
  if (c.family === 'text' && (c.maxLength === -1 || c.maxLength > 400)) return `LEFT(${col}, 400)`;
  return col;
}

const plain = (v) => (v instanceof Date ? v.toISOString().replace('T00:00:00.000Z', '') : typeof v === 'bigint' ? Number(v) : v);

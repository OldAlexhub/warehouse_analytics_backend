import { compileQuery } from './query-engine.js';
import { sourceReports } from '../reports/generated.js';
import { currentSource } from './source-selection.js';
import { sourceInfo } from './data-layer.js';

// Ready-made reports, matched to whatever tables exist in the warehouse.
// A report names the tables it needs by schema.name (any database) and its
// tiles refer to them as "$alias". Nothing is stored: reports live in code.

export function createReports({ catalog, freshness, builtins = [] }) {
  let resolved = { key: undefined, list: [] };

  function findTable(candidates) {
    for (const candidate of candidates) {
      const parts = candidate.toLowerCase().split('.');
      const match = catalog.tables().filter((t) => {
        const id = t.id.toLowerCase().split('.');
        return parts.every((part, i) => id[id.length - parts.length + i] === part);
      }).sort((a, b) => Number(b.isDefaultDatabase) - Number(a.isDefaultDatabase))[0];
      if (match) return currentSource(catalog, match);
    }
    return null;
  }

  function resolve(def) {
    const map = {}; const missing = [];
    for (const [alias, candidates] of Object.entries(def.needs || {})) {
      const table = findTable(candidates);
      if (table) map[alias] = table.id; else missing.push(alias);
    }
    const sub = (value) => {
      if (typeof value === 'string' && value.startsWith('$')) return map[value.slice(1)] ?? value;
      if (Array.isArray(value)) return value.map(sub);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sub(v)]));
      return value;
    };
    const { needs, ...rest } = def;
    const report = { origin: 'curated', ...sub(rest), tables: [...new Set([...Object.values(map), ...(def.tables || [])])] };
    report.tiles = (report.tiles || []).map((tile) => {
      if (JSON.stringify(tile.spec).includes('"$')) return { ...tile, error: 'The data for this tile is not in the warehouse.' };
      try { compileQuery(tile.spec, catalog); return tile; } catch (error) { return { ...tile, error: error.message }; }
    }).filter((tile) => !(tile.optional && tile.error));
    report.available = report.tiles.some((t) => !t.error);
    report.readyTileCount = report.tiles.filter((t) => !t.error).length;
    report.partial = report.available && report.readyTileCount < report.tiles.length;
    if (missing.length) report.missing = missing;
    return report;
  }

  function all() {
    const key = catalog.summary().refreshedAt;
    if (resolved.key !== key) resolved = { key, list: [...builtins, ...sourceReports(catalog.tables())].map(resolve) };
    return resolved.list;
  }

  /** Freshness of a report = its stalest source table. */
  function sourcesOf(report) {
    const sources = report.tables.map((id) => {
      const table = catalog.get(id);
      return { ...sourceInfo(table, id), ...(freshness.brief(id) || {}) };
    });
    const rank = { stale: 3, aging: 2, unknown: 1, untracked: 1, historical: 1, fresh: 0 };
    const worst = sources.reduce((acc, s) => ((rank[s.status] ?? 1) > (rank[acc?.status] ?? -1) ? s : acc), null);
    const newest = sources.map((s) => s.lastLoad).filter(Boolean).sort().pop() || null;
    const oldest = sources.map((s) => s.lastLoad).filter(Boolean).sort()[0] || null;
    return { sources, status: worst?.status || 'unknown', lastUpdated: oldest, newestUpdate: newest };
  }

  function list() {
    return all().map(({ tiles, filters, ...rest }) => ({ ...rest, tileCount: tiles.length, freshness: sourcesOf(rest) }));
  }

  function get(id) {
    const report = all().find((r) => r.id === id);
    if (!report) { const error = new Error('Report not found.'); error.status = 404; throw error; }
    return { ...report, freshness: sourcesOf(report) };
  }

  return { list, get };
}

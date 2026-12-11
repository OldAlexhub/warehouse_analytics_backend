import { runQuery, compileQuery } from '../models/query-engine.js';
import { DOMAINS } from '../models/naming.js';
import { sourceInfo } from '../models/data-layer.js';

// HTTP handlers for everything the portal reads. All reads go through the
// query engine (allowlisted names, bound values) and the result cache.

export function createDataController({ catalog, warehouse, profiler, relationships, search, reports, freshness, ask, cache, tolls }) {
  const lite = (t) => ({
    ...sourceInfo(t), name: t.name, schema: t.schema, database: t.database, source: t.source,
    domains: t.domains, primaryDomain: t.primaryDomain, columns: t.columns.length, rowCount: t.rowCount ?? null,
    hidden: Boolean(t.hidden), versioned: Boolean(t.versionKeys), isDefaultDatabase: t.isDefaultDatabase, freshness: freshness.brief(t.id),
    historicalWindow: t.historicalWindow || null, currentSourceId: t.currentSourceId || null, recommendedForReporting: Boolean(t.recommendedForReporting),
  });

  async function cachedQuery(spec, fresh) {
    compileQuery(spec, catalog); // validate before touching the cache
    const tables = [spec.table, ...(spec.joins || []).map((j) => j.table)];
    return cache.through(JSON.stringify(spec), tables, () => runQuery(spec, { catalog, warehouse }), { fresh });
  }

  return {
    overview(req, res) {
      const tables = catalog.tables();
      const visible = tables.filter((t) => !t.hidden);
      const fresh = visible.map((t) => freshness.brief(t.id)).filter(Boolean);
      const counts = { fresh: 0, aging: 0, stale: 0, unknown: 0, untracked: 0, historical: 0 };
      for (const f of fresh) counts[f.status] = (counts[f.status] || 0) + 1;
      const lastLoad = fresh.map((f) => f.lastLoad).filter(Boolean).sort().pop() || null;
      const recent = visible
        .map((t) => ({ t, f: freshness.brief(t.id) }))
        .filter((x) => x.f?.lastLoad)
        .sort((a, b) => b.f.lastLoad.localeCompare(a.f.lastLoad))
        .slice(0, 6)
        .map((x) => ({ ...sourceInfo(x.t), lastLoad: x.f.lastLoad, status: x.f.status }));
      res.json({
        catalog: catalog.summary(),
        tables: { total: tables.length, visible: visible.length },
        freshness: { counts, lastLoad, recent, progress: freshness.progress() },
        domains: DOMAINS.map((d) => ({ id: d.id, label: d.label, tables: visible.filter((t) => t.domains.includes(d.id)).length })),
        reports: reports.list(),
        examples: ask.examples(),
      });
    },

    catalog(req, res) {
      const all = req.query.all === '1';
      res.json({ summary: catalog.summary(), tables: catalog.tables().filter((t) => all || !t.hidden).map(lite) });
    },

    table(req, res) {
      const t = catalog.require(req.params.id);
      const links = relationships.forTable(t.id).slice(0, 40).map((rel) => {
        const other = catalog.get(rel.other);
        return { ...rel, otherLabel: other?.label || rel.other, otherLayer: other?.layer || null, otherDataLayer: sourceInfo(other, rel.other).dataLayer };
      });
      res.json({ ...lite(t), columns: t.columns, primaryDate: t.primaryDate, ingestionColumn: t.ingestionColumn, versionKeys: t.versionKeys, sqlName: t.sqlName, relationships: links, freshness: freshness.get(t.id) });
    },

    async profile(req, res) {
      res.json(await profiler.profile(req.params.id, { force: req.query.refresh === '1' }));
    },

    async values(req, res) {
      const t = catalog.require(req.params.id);
      const column = t.columns.find((c) => c.name === req.query.column);
      if (!column) return res.status(400).json({ error: 'Unknown column.' });
      const spec = {
        table: t.id,
        ...(t.versionKeys ? { latest: { keys: t.versionKeys, orderBy: t.ingestionColumn } } : {}),
        groupBy: [{ field: `t0.${column.name}` }], measures: [{ agg: 'count' }],
        filters: req.query.q ? [{ field: `t0.${column.name}`, op: 'contains', value: String(req.query.q).slice(0, 100) }] : [],
        sort: [{ field: 'm0', dir: 'desc' }], limit: 300,
      };
      const result = await cachedQuery(spec, false);
      res.json({ values: result.rows.map((r) => ({ value: r.g0, count: r.m0 })) });
    },

    async query(req, res) {
      const { spec, fresh } = req.body || {};
      res.json(await cachedQuery(spec, Boolean(fresh)));
    },

    async csv(req, res) {
      const { spec, filename } = req.body || {};
      const result = await runQuery({ ...spec, limit: Math.min(Number(spec?.limit) || 50000, 50000) }, { catalog, warehouse });
      const escape = (value) => {
        if (value === null || value === undefined) return '';
        let s = typeof value === 'object' ? JSON.stringify(value) : String(value);
        if (/^[=+\-@\t\r]/.test(s) && typeof value !== 'number') s = `'${s}`; // spreadsheet formula injection
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [result.columns.map((c) => escape(c.label)).join(',')];
      for (const row of result.rows) lines.push(result.columns.map((c) => escape(row[c.key])).join(','));
      const name = String(filename || 'export').replace(/[^a-z0-9 _-]/gi, '').slice(0, 80) || 'export';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
      res.send(`﻿${lines.join('\r\n')}`);
    },

    search(req, res) {
      res.json(search.findEverything(String(req.query.q || '').slice(0, 200)));
    },

    async searchValues(req, res) {
      const q = String(req.query.q || '').trim().slice(0, 100);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const controller = new AbortController();
      req.on('close', () => controller.abort());
      const send = (event, data) => { if (!controller.signal.aborted) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
      try {
        const summary = await search.searchValues(q, {
          warehouse, signal: controller.signal,
          onHit: (hit) => send('hit', hit),
          onProgress: (p) => send('progress', p),
        });
        send('done', summary);
      } catch (error) {
        send('failed', { error: error.message });
      }
      res.end();
    },

    reports(req, res) { res.json({ reports: reports.list() }); },
    report(req, res) { res.json(reports.get(req.params.id)); },

    async verifyRelationship(req, res) {
      res.json(await relationships.verify(String(req.body?.id || '')));
    },

    freshness(req, res) {
      const rows = catalog.tables().filter((t) => req.query.all === '1' || !t.hidden).map((t) => {
        const f = freshness.get(t.id);
        return { ...lite(t), freshness: f ? { ...f, history: f.history } : null };
      });
      res.json({ progress: freshness.progress(), tables: rows });
    },

    async refresh(req, res) {
      const summary = await catalog.refresh();
      cache.clear();
      freshness.run().catch(() => {});
      res.json(summary);
    },

    /** One vehicle's tolls from every feed, by unit, plate, transponder or VIN (or a question naming one). */
    async tollLookup(req, res) {
      res.json(await tolls.lookup(String(req.query.q || '').slice(0, 200), { vehicleKey: String(req.query.vehicle || '').slice(0, 200) || undefined, fresh: req.query.fresh === '1' }));
    },

    async tollCoverage(req, res) {
      res.json({ coverage: await tolls.coverage({ fresh: req.query.fresh === '1' }) });
    },

    async ask(req, res) {
      const q = String(req.query.q || '').slice(0, 300);
      res.json(await ask.answer(q, { fresh: req.query.fresh === '1' }));
    },
  };
}

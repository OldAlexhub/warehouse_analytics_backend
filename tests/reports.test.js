import test from 'node:test';
import assert from 'node:assert/strict';
import { createReports } from '../models/reports.js';
import { compileQuery } from '../models/query-engine.js';

function fixture() {
  const columns = [
    { name: 'id', label: 'ID', role: 'key', family: 'number', dataType: 'int' },
    { name: 'date', label: 'Service date', role: 'date', family: 'date', dataType: 'date' },
    { name: 'division', label: 'Division', role: 'dimension', family: 'text', dataType: 'varchar' },
    { name: 'amount', label: 'Amount', role: 'measure', family: 'number', dataType: 'decimal' },
    { name: 'ingestion_date', label: 'Loaded', role: 'date', family: 'date', dataType: 'datetime2', system: true },
  ];
  const table = { id: 'db.api.activity', database: 'db', schema: 'api', name: 'activity', sqlName: '[db].[api].[activity]', label: 'Activity', layer: 'View', columns, domains: ['trips'], primaryDomain: 'trips', primaryDate: 'date', versionKeys: ['id'], ingestionColumn: 'ingestion_date', isDefaultDatabase: true };
  let tables = [table]; let refreshedAt = null;
  const catalog = { tables: () => tables, summary: () => ({ refreshedAt }), get: (id) => tables.find((t) => t.id === id), require: (id) => { const t = tables.find((t) => t.id === id); if (!t) throw new Error('Source missing'); return t; } };
  return { table, catalog, replace: (next) => { tables = next; refreshedAt = String(Date.now()); } };
}

test('creates validated source reports even before the first catalog timestamp', () => {
  const { catalog, table } = fixture();
  const reports = createReports({ catalog, freshness: { brief: () => null } });
  const [summary] = reports.list();
  assert.equal(summary.origin, 'generated');
  assert.equal(summary.available, true);
  assert.deepEqual(summary.tables, [table.id]);
  const report = reports.get(summary.id);
  assert.ok(report.note.includes('Automatically created'));
  for (const tile of report.tiles) {
    assert.equal(tile.error, undefined);
    assert.deepEqual(tile.spec.latest, { keys: ['id'], orderBy: 'ingestion_date' });
    assert.equal(tile.bind.date, 't0.date');
    assert.doesNotThrow(() => compileQuery(tile.spec, catalog));
    assert.ok(!(tile.spec.measures || []).some((m) => m.agg === 'sum' || m.field === 't0.id'));
  }
});

test('refresh discovers new sources and keeps hidden test copies out of the library', () => {
  const f = fixture();
  const reports = createReports({ catalog: f.catalog, freshness: { brief: () => null } });
  const id = reports.list()[0].id;
  f.replace([f.table, { ...f.table, id: 'db.api.new', name: 'new' }, { ...f.table, id: 'db.api.test', hidden: true }]);
  assert.equal(reports.list().length, 2);
  assert.equal(reports.list()[0].id, id);
});

test('identifies partial authored reports without claiming all charts are ready', () => {
  const { catalog, table } = fixture();
  const reports = createReports({ catalog, freshness: { brief: () => null }, builtins: [{ id: 'partial', title: 'Partial', needs: { activity: ['api.activity'] }, tiles: [
    { id: 'good', spec: { table: '$activity', measures: [{ agg: 'count' }] } },
    { id: 'missing', spec: { table: '$activity', measures: [{ agg: 'sum', field: 't0.nonexistent' }] } },
  ] }] });
  const report = reports.get('partial');
  assert.equal(report.partial, true);
  assert.equal(report.readyTileCount, 1);
  assert.deepEqual(report.tables, [table.id]);
});

test('all filters bind to every generated tile and preserve filter values', () => {
  const { catalog } = fixture();
  const reports = createReports({ catalog, freshness: { brief: () => null } });
  const report = reports.get(reports.list()[0].id);
  for (const tile of report.tiles) {
    const spec = { ...tile.spec, filters: report.filters.map((f) => ({ field: tile.bind[f.id], op: f.type === 'dateRange' ? 'dateRange' : 'in', value: f.type === 'dateRange' ? ['2026-01-01', '2026-12-31'] : ["A's division"] })) };
    assert.doesNotThrow(() => compileQuery(spec, catalog));
  }
});

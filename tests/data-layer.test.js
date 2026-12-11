import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describeDataLayer, sourceInfo } from '../models/data-layer.js';
import { describeTable } from '../models/naming.js';
import { createCatalog } from '../models/catalog.js';
import { runQuery } from '../models/query-engine.js';
import { createReports } from '../models/reports.js';

test('recognizes explicit schema, prefix, abbreviation and division naming with evidence', () => {
  for (const [schema, name, expected] of [
    ['orion', 'bronze_orion_operatorslist', 'Bronze'],
    ['Silver', 'operators', 'Silver'],
    ['silver', 'div5_silver_tolls_fastrack', 'Silver'],
    ['api', 'vw_brz_samsara_mileage_daily', 'Bronze'],
    ['dbo', 'gld_revenue', 'Gold'],
    ['dbo', 'silverOperators', 'Silver'],
  ]) {
    const info = describeTable({ schema, name, type: 'TABLE' });
    assert.equal(info.dataLayer.stage, expected);
    assert.equal(info.layer, expected);
    assert.equal(info.dataLayer.basis, 'name');
    assert.match(info.dataLayer.detail, /Inferred from/);
    assert.match(info.dataLayer.detail, /have not been verified/);
  }
});

test('views, raw/staging labels, warehouse location and incidental substrings do not imply a medallion stage', () => {
  for (const name of ['vw_orion_operatorslist', 'raw_transactions', 'staging_events', 'goldsmiths', 'silverware', 'constructor']) {
    const info = sourceInfo({ id: `GOLD_WAREHOUSE.api.${name}`, schema: 'api', name, type: 'VIEW', layer: 'View', recommendedForReporting: true });
    assert.equal(info.dataLayer.stage, null);
    assert.equal(info.dataLayer.basis, 'unconfirmed');
    assert.equal(info.type, 'VIEW');
  }
});

test('conflicting schema and table layer names remain unconfirmed', () => {
  const info = describeTable({ schema: 'silver', name: 'bronze_operators', type: 'TABLE' });
  assert.equal(info.layer, null);
  assert.equal(info.dataLayer.stage, null);
  assert.equal(info.dataLayer.basis, 'conflict');
  assert.match(info.dataLayer.detail, /schema "silver"/);
  assert.match(info.dataLayer.detail, /source name "bronze_operators"/);
});

test('cached catalogs recalculate layer metadata without a warehouse rescan', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'compass-layer-test-'));
  try {
    await writeFile(path.join(dataDir, 'catalog.json'), JSON.stringify({
      refreshedAt: new Date().toISOString(), databases: [], declaredKeys: [],
      tables: [{ id: 'db.silver.operators', database: 'db', schema: 'silver', name: 'operators', type: 'TABLE', columns: [], layer: null, dataLayer: { stage: 'Gold' } }],
    }));
    const catalog = createCatalog({ dataDir, warehouse: { query() { throw new Error('Unexpected warehouse query'); } } });
    await catalog.init();
    assert.equal(catalog.get('db.silver.operators').dataLayer.stage, 'Silver');
    assert.equal(catalog.get('db.silver.operators').dataLayer.basis, 'name');
  } finally {
    assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(tmpdir()));
    assert.ok(path.basename(dataDir).startsWith('compass-layer-test-'));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('query and report sources retain each actual source layer, including mixed layers and unknown views', async () => {
  const columns = [{ name: 'id', label: 'ID', role: 'key', family: 'number', dataType: 'int' }];
  const tables = [
    { id: 'db.orion.bronze_operators', schema: 'orion', name: 'bronze_operators', type: 'TABLE' },
    { id: 'db.silver.fleet', schema: 'silver', name: 'fleet', type: 'TABLE' },
    { id: 'db.api.vw_providers', schema: 'api', name: 'vw_providers', type: 'VIEW' },
  ].map((table) => ({ ...table, ...describeTable(table), sqlName: table.id.split('.').map((s) => `[${s}]`).join('.'), columns, domains: [], recommendedForReporting: true }));
  const catalog = { get: (id) => tables.find((t) => t.id === id), tables: () => tables, summary: () => ({ refreshedAt: 'now' }) };
  const spec = { table: tables[0].id, joins: tables.slice(1).map((t) => ({ table: t.id, on: [{ left: 't0.id', right: 'id' }] })), columns: ['t0.id', 't1.id', 't2.id'] };
  const result = await runQuery(spec, { catalog, warehouse: { query: async () => ({ rows: [], elapsedMs: 1 }) } });
  assert.deepEqual(result.sources.map((s) => s.id), tables.map((t) => t.id));
  assert.deepEqual(result.sources.map((s) => s.dataLayer.stage), ['Bronze', 'Silver', null]);
  const reports = createReports({ catalog, freshness: { brief: () => ({ status: 'fresh' }) }, builtins: [{ id: 'mixed', title: 'Mixed', tables: tables.map((t) => t.id), tiles: [{ id: 'records', spec }] }] });
  assert.deepEqual(reports.get('mixed').freshness.sources.map((s) => s.dataLayer.stage), ['Bronze', 'Silver', null]);
});

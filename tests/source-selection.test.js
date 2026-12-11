import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedWindowOf, currentSource } from '../models/source-selection.js';
import { createReports } from '../models/reports.js';
import { createFreshness } from '../models/freshness.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const definition = "CREATE VIEW api.vw_orion_operatorslist AS SELECT * FROM DWH_LH.orion.bronze_orion_operatorslist WHERE request_date BETWEEN '2026-10-05' AND '2026-10-18';";
function fixture() {
  const columns = [{ name: 'id', dataType: 'int', family: 'number', role: 'key' }, { name: 'ingestion_date', dataType: 'datetime2', family: 'date', role: 'date', system: true }];
  const source = { id: 'DWH_LH.orion.bronze_orion_operatorslist', sqlName: '[DWH_LH].[orion].[bronze_orion_operatorslist]', label: 'Orion Operator list', columns, domains: ['operators'], primaryDomain: 'operators', ingestionColumn: 'ingestion_date', versionKeys: ['id'] };
  const view = { ...source, id: 'DWH_WH.api.vw_orion_operatorslist', historicalWindow: fixedWindowOf(definition, 'DWH_WH'), isDefaultDatabase: true };
  const tables = [view, source];
  const catalog = { get: (id) => tables.find((t) => t.id === id), require: (id) => { const t = tables.find((t) => t.id === id); if (!t) throw new Error('Missing'); return t; }, tables: () => tables, summary: () => ({ refreshedAt: 'now' }) };
  return { source, view, catalog };
}

test('recognizes the verified fixed-date view and quoted SQL identifiers', () => {
  assert.deepEqual(fixedWindowOf(definition, 'DWH_WH'), { sourceId: 'DWH_LH.orion.bronze_orion_operatorslist', column: 'request_date', from: '2026-10-05', to: '2026-10-18' });
  assert.ok(fixedWindowOf(definition.replace('DWH_LH.orion.bronze_orion_operatorslist', '[DWH_LH].[orion].[bronze_orion_operatorslist]'), 'DWH_WH'));
});

test('never redirects views with other filters, projections or joins', () => {
  for (const sql of [definition.replace(';', ' AND division = 10;'), definition.replace('SELECT *', 'SELECT id'), definition.replace(' WHERE', ' JOIN other t ON t.id = id WHERE'), definition.replace('request_date', 'service_date')]) assert.equal(fixedWindowOf(sql, 'DWH_WH'), null);
});

test('current report sources require readable, compatible, non-test underlying data', () => {
  const { catalog, view, source } = fixture();
  assert.equal(currentSource(catalog, view), source);
  source.hidden = true;
  assert.equal(currentSource(catalog, view), view);
  source.hidden = false;
  source.columns = [];
  assert.equal(currentSource(catalog, view), view);
});

test('authored reports use the full feed; explicit historical source overviews retain their scope', () => {
  const { catalog, source, view } = fixture();
  const reports = createReports({ catalog, freshness: { brief: () => null }, builtins: [{ id: 'operators', needs: { ops: ['api.vw_orion_operatorslist'] }, tiles: [{ id: 'count', spec: { table: '$ops', measures: [{ agg: 'count' }] } }] }] });
  assert.equal(reports.get('operators').tiles[0].spec.table, source.id);
  const historical = reports.list().find((r) => r.origin === 'generated' && r.tables.includes(view.id));
  assert.ok(historical);
  assert.equal(reports.get(historical.id).tiles[0].spec.table, view.id);
});

test('historical views keep their actual timestamps without falsely declaring the live feed stale', async () => {
  const { catalog, source, view } = fixture();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'compass-freshness-'));
  try {
    const historicalDate = '2026-10-19T12:31:13.641Z';
    await fs.writeFile(path.join(dataDir, 'freshness.json'), JSON.stringify({ tables: [
      { id: view.id, loadColumn: 'ingestion_date', lastLoad: historicalDate, history: [] },
      { id: source.id, loadColumn: 'ingestion_date', lastLoad: new Date().toISOString(), history: [] },
    ] }));
    const freshness = createFreshness({ catalog, warehouse: {}, dataDir });
    await freshness.load();
    assert.equal(freshness.get(view.id).status, 'historical');
    assert.equal(freshness.get(view.id).lastLoad, historicalDate);
    assert.equal(freshness.get(source.id).status, 'fresh');
  } finally { await fs.unlink(path.join(dataDir, 'freshness.json')); await fs.rmdir(dataDir); }
});

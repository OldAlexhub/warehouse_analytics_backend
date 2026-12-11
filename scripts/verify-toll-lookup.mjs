// Live, read-only verification. Output contains counts, not vehicle or driver details.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createWarehouse } from '../db/warehouse.js';
import { createCatalog } from '../models/catalog.js';
import { createQueryCache } from '../models/cache.js';
import { createTollLookup } from '../models/tolls.js';
import { fleetVehicles, vinIdentifier } from '../models/toll-identity.js';

const env = parseEnv(await fs.readFile(new URL('../.env', import.meta.url), 'utf8'));
const warehouse = createWarehouse({ env });
let fleetRows = [];
const observedWarehouse = { ...warehouse, query: async (sql, params, options) => {
  const result = await warehouse.query(sql, params, options);
  if (sql.includes('DENSE_RANK() OVER (PARTITION BY id')) fleetRows = result.rows;
  return result;
} };
try {
  const catalog = createCatalog({ warehouse, dataDir: fileURLToPath(new URL('../data/', import.meta.url)), log: { info() {}, warn() {} } });
  await catalog.init();
  const tolls = createTollLookup({ catalog, warehouse: observedWarehouse, cache: createQueryCache() });
  const initial = await tolls.lookup('4587');
  const result = initial.needsSelection ? await tolls.lookup('4587', { vehicleKey: initial.candidates.find((c) => !c.archived)?.key || initial.candidates[0].key }) : initial;
  assert.ok(result.vehicles.length === 1, 'Example resolves to an explicitly selected identity');
  assert.deepEqual(result.issues, [], 'Identity sources were read successfully');
  const vehicle = result.vehicles[0];
  assert.deepEqual(vehicle.failed, [], 'Every configured toll feed was read successfully');
  for (const row of vehicle.transactions.filter((r) => r.match.status === 'linked')) {
    assert.equal(row.source, 'matched');
    assert.ok(!vinIdentifier(row.vin) || vinIdentifier(row.vin) === vinIdentifier(vehicle.vin));
    assert.ok(!row.reconciliationConflict);
  }
  const fleet = fleetVehicles(fleetRows);
  const groups = new Map();
  for (const v of fleet) { if (!v.unit) continue; const list = groups.get(v.unit) || []; list.push(v); groups.set(v.unit, list); }
  const ambiguous = [...groups].find(([unit, matches]) => /^\d{3,6}$/.test(unit) && matches.length > 1);
  assert.ok(ambiguous, 'Live reused-unit case available');
  const choice = await tolls.lookup(ambiguous[0]);
  assert.equal(choice.needsSelection, true);
  assert.equal(choice.vehicles.length, 0);
  assert.ok(choice.candidates.length > 1);
  const byVin = await tolls.lookup(vehicle.vin);
  assert.equal(byVin.vehicles[0].key, vehicle.key);
  const linked = (v) => v.transactions.filter((r) => r.match.status === 'linked').map((r) => `${r.network}|${r.number}|${r.date}|${r.time}|${r.amount}`).sort();
  assert.deepEqual(linked(byVin.vehicles[0]), linked(vehicle), 'Unit and VIN yield the same source-linked records');
  if (vehicle.transponders.length) {
    const byTag = await tolls.lookup(vehicle.transponders[0].number);
    const selected = byTag.needsSelection ? await tolls.lookup(vehicle.transponders[0].number, { vehicleKey: vehicle.key }) : byTag;
    assert.equal(selected.vehicles[0].key, vehicle.key);
    assert.deepEqual(linked(selected.vehicles[0]), linked(vehicle), 'Registry tag and VIN agree on source-linked records');
  }
  console.log(JSON.stringify({ ok: true, checks: ['all live identity and toll sources readable', 'no foreign VIN in linked results', 'no conflicting records in linked total', 'reused unit requires choice', 'unit/VIN/tag parity'],
    linked: vehicle.transactions.filter((r) => r.match.status === 'linked').length, review: vehicle.transactions.filter((r) => r.match.status === 'review').length,
    excluded: vehicle.excluded, duplicatesRemoved: vehicle.duplicatesRemoved, ambiguousCandidates: choice.candidates.length }));
} finally { await warehouse.close(); }

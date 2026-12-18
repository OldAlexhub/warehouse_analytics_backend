import test from 'node:test';
import assert from 'node:assert/strict';
import { fleetVehicles, attachRegistry, registryOwner, matchToll, reconcileTolls, samePlate } from '../models/toll-identity.js';
import { createTollLookup, vehicleTokens } from '../models/tolls.js';

const VIN_A = '1HGCM82633A004352';
const VIN_B = '1FTFW1ET1EFA12345';
const fleetRows = () => [
  { id: 'a', unitID: '4587', plate: 'AAA123-TX', vin: VIN_A, tollPass: '115753401010', ingestion_date: '2026-12-11', isArchived: false },
  { id: 'b', unitID: '9999', plate: 'BBB999-TX', vin: VIN_B, tollPass: '115753401099', ingestion_date: '2026-12-11', isArchived: false },
];
const row = (patch = {}) => ({ network: 'SunPass', date: '2026-12-01', time: '10:20:30', number: 'tx-1', tag: '115753401010', amount: 2.5,
  agency: 'Agency', plaza: 'Plaza', source: 'matched', vin: VIN_A, fleetId: 'A', unit: '4587', plate: 'AAA123-TX', matchStatus: 'MATCHED', loaded: '2026-12-02', ...patch });

test('empty identifiers never create a registry owner; contradictory unit and plate do not connect vehicles', () => {
  const fleet = fleetVehicles(fleetRows());
  assert.equal(registryOwner({ name: '', plate: '' }, fleet).owner, null);
  assert.equal(registryOwner({ name: '4587', plate: 'BBB999-TX' }, fleet).owner, null);
  assert.equal(registryOwner({ name: '4587', plate: 'AAA123-TX' }, fleet).owner.key, fleet[0].key);
});

test('registry snapshots keep coherent records and flag ties instead of mixing MAX fields', () => {
  const fleet = fleetVehicles(fleetRows());
  const registry = attachRegistry(fleet, [
    { number: '115753401010', name: '4587', plate: 'AAA123-TX', loaded: '2026-10-01' },
    { number: '115753401010', name: '9999', plate: 'BBB999-TX', loaded: '2026-11-01' },
    { number: '115753401099', name: '4587', plate: 'AAA123-TX', loaded: '2026-11-01' },
    { number: '115753401099', name: '9999', plate: 'BBB999-TX', loaded: '2026-11-01' },
  ]);
  assert.equal(registry[0].ownerKey, fleet[1].key);
  assert.equal(registry[0].plate, 'BBB999-TX');
  assert.equal(registry[1].ownerKey, null);
  assert.equal(registry[1].conflict, true);
  assert.equal(fleet[0].tollPassConflict, true);
});

test('duplicate fleet records for one VIN collapse, but reused units and invalid VIN placeholders stay separate', () => {
  const data = fleetRows();
  data[1].unitID = '4587';
  const vehicles = fleetVehicles([...data, { ...data[0], id: 'a2' }, { id: 'c', unitID: '1234', vin: 'UNKNOWN' }, { id: 'd', unitID: '1234', vin: 'UNKNOWN' }]);
  assert.equal(vehicles.length, 4);
  assert.deepEqual(vehicles[0].fleetIds, ['A', 'A2']);
});

test('another VIN or fleet identity cannot be overridden by a matching tag or plate', () => {
  const fleet = fleetVehicles(fleetRows());
  fleet[0].transponders.push({ number: '115753401010', network: 'SunPass' });
  assert.equal(matchToll(row({ vin: VIN_B, fleetId: 'B', unit: '9999' }), fleet[0], fleet).status, 'excluded');
  assert.equal(matchToll(row({ vin: null, fleetId: 'B', unit: '9999' }), fleet[0], fleet).status, 'excluded');
  assert.equal(matchToll(row({ vin: VIN_A, fleetId: 'B' }), fleet[0], fleet).status, 'review');
  assert.equal(matchToll(row(), fleet[0], fleet).status, 'linked');
});

test('historical unit changes can retain a positive VIN link; a reused unit alone cannot', () => {
  const data = fleetRows(); data[1].unitID = '4587';
  const fleet = fleetVehicles(data);
  assert.equal(matchToll(row({ unit: 'OLD4587' }), fleet[0], fleet).status, 'linked');
  assert.equal(matchToll(row({ vin: null, fleetId: null }), fleet[0], fleet).status, 'review');
});

test('tag-only daily matches require review and network identifiers remain separate', () => {
  const fleet = fleetVehicles(fleetRows());
  fleet[0].transponders.push({ number: '115753401010', network: 'SunPass' });
  const daily = row({ source: 'daily', vin: null, fleetId: null, unit: null, plate: null });
  assert.equal(matchToll(daily, fleet[0], fleet).status, 'review');
  assert.equal(matchToll({ ...daily, network: 'FasTrak' }, fleet[0], fleet).status, 'excluded');
  assert.equal(matchToll({ ...daily, tag: '11575340101' }, fleet[0], fleet).status, 'excluded');
});

test('plate state qualifiers and leading zeros survive matching', () => {
  assert.equal(samePlate('ABC123-TX', 'ABC123(FL)'), false);
  assert.equal(samePlate('ABC123 (TX)', 'ABC123-TX'), true);
  assert.equal(samePlate('', ''), false);
  assert.equal(samePlate('00123-TX', '123-TX'), false);
  assert.deepEqual(vehicleTokens('tolls for ABC123-TX since 2026-10-01'), ['ABC123-TX']);
  assert.deepEqual(vehicleTokens('ABC123(TX)'), ['ABC123-TX']);
  assert.deepEqual(vehicleTokens('TEXAS'), ['TEXAS']);
});

test('identical numbered observations merge; conflicting amounts remain visible for review', () => {
  const original = row();
  const sameDaily = row({ source: 'daily', vin: null, fleetId: null, unit: null, plate: null });
  const merged = reconcileTolls([original, { ...original }, sameDaily]);
  assert.equal(merged.rows.length, 1);
  assert.equal(merged.rows[0].source, 'matched');
  assert.equal(merged.duplicatesRemoved, 2);
  const conflict = reconcileTolls([original, { ...sameDaily, amount: 25 }]);
  assert.equal(conflict.rows.length, 2);
  assert.ok(conflict.rows.every((r) => r.reconciliationConflict));
  const fleet = fleetVehicles(fleetRows());
  assert.ok(conflict.rows.every((r) => matchToll(r, fleet[0], fleet).status !== 'linked'));
});

test('FasTrak tolls sharing a timestamp retain different plazas, amounts and refunds', () => {
  const base = row({ network: 'FasTrak', number: null });
  const result = reconcileTolls([base, { ...base, plaza: 'Another plaza' }, { ...base, amount: -2.5 }]);
  assert.equal(result.rows.length, 3);
  const identical = reconcileTolls([base, { ...base }]);
  assert.equal(identical.rows.length, 2);
  assert.ok(identical.rows.every((r) => r.reconciliationConflict));
});

test('numbered transactions with conflicting tags or vehicle owners never enter the linked total', () => {
  const fleet = fleetVehicles(fleetRows());
  for (const variant of [row({ tag: '115753401099' }), row({ vin: VIN_B, fleetId: 'B' })]) {
    const result = reconcileTolls([row(), variant]);
    assert.equal(result.rows.length, 2);
    assert.ok(result.rows.every((r) => r.reconciliationConflict));
    assert.ok(result.rows.every((r) => matchToll(r, fleet[0], fleet).status !== 'linked'));
  }
});

function lookupFixture({
  fleet = fleetRows(), registry = [], tolls = [], daily = [], failDaily = false, failCoverage = false,
  missing = [], registryColumns = [],
} = {}) {
  const ids = ['DWH_WH.api.vw_orion_fleetlist', 'DWH_WH.api.vw_sunpass_transponder', 'DWH_WH.api.vw_tolls_sunpass', 'DWH_WH.api.vw_sunpass_transactions', 'DWH_WH.api.vw_div5_tolls_fastrack', 'DWH_WH.api.vw_fastrak_transactions'];
  const catalog = { get(id) {
    if (!ids.includes(id) || missing.includes(id)) return null;
    const columns = id.endsWith('vw_sunpass_transponder') ? registryColumns : [];
    return { id, sqlName: id, columns, label: id, type: 'VIEW' };
  } };
  const requests = [];
  const warehouse = { query: async (sql, params) => {
    requests.push({ sql, params });
    if (sql.includes('DENSE_RANK()')) return { rows: fleet };
    if (sql.includes('transponder_number AS number')) return { rows: registry };
    if (sql.startsWith('SELECT DISTINCT')) { if (failCoverage) throw new Error('unavailable'); return { rows: [{ d: '2026-12-01' }] }; }
    if (sql.includes('vw_sunpass_transactions') && failDaily) throw new Error('unavailable');
    if (sql.includes('vw_sunpass_transactions')) return { rows: daily };
    if (sql.includes('vw_tolls_sunpass')) return { rows: tolls };
    return { rows: [] };
  } };
  const cache = { through: async (_key, _tables, fn) => fn() };
  return { lookup: createTollLookup({ catalog, warehouse, cache, freshness: { brief: () => null } }), requests };
}

test('missing statement views keep daily coverage and review matches available', async () => {
  const missing = ['DWH_WH.api.vw_tolls_sunpass', 'DWH_WH.api.vw_div5_tolls_fastrack'];
  const { lookup, requests } = lookupFixture({ missing,
    registry: [{ number: '115753401010', name: '4587', plate: 'AAA123-TX' }],
    daily: [{ d: '2026-12-01', tag: '115753401010', amount: 2.5 }],
  });
  const coverage = await lookup.coverage();
  for (const network of Object.values(coverage)) {
    const statement = network.feeds.find((feed) => feed.kind === 'matched');
    assert.equal(statement.status, 'unavailable');
    assert.ok(missing.includes(statement.sourceTable.id));
    assert.equal(statement.sourceTable.dataLayer.stage, null);
    assert.deepEqual(network.days, ['2026-12-01']);
  }
  const result = await lookup.lookup('4587');
  assert.deepEqual(result.coverage, coverage);
  assert.equal(result.vehicles[0].failed.length, 2);
  assert.deepEqual(result.vehicles[0].transactions.map((r) => r.match.status), ['review']);
  assert.equal(result.vehicles[0].transponders.length, 1);
  assert.doesNotMatch(requests.find((r) => r.sql.includes('transponder_number AS number')).sql, /period_start|period_end/);
  assert.ok(requests.every(({ sql }) => !missing.some((id) => sql.includes(id))));
});

test('registry periods are still read when the source includes them', async () => {
  const { lookup, requests } = lookupFixture({ registryColumns: [{ name: 'period_start' }, { name: 'period_end' }] });
  await lookup.lookup('4587');
  assert.match(requests.find((r) => r.sql.includes('transponder_number AS number')).sql, /period_start.*period_end/s);
});

test('a reused unit requires an explicit selection and never silently drops candidates', async () => {
  const fleet = fleetRows(); fleet[1].unitID = '4587';
  const { lookup } = lookupFixture({ fleet });
  const result = await lookup.lookup('4587');
  assert.equal(result.needsSelection, true);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.vehicles.length, 0);
  const selected = await lookup.lookup('4587', { vehicleKey: result.candidates[0].key });
  assert.equal(selected.vehicles.length, 1);
  assert.equal(selected.vehicles[0].vin, VIN_A);
  await assert.rejects(lookup.lookup('4587', { vehicleKey: 'vin:not-in-search' }), /no longer matches/);
});

test('the public lookup excludes other identities and reports unavailable feeds and coverage', async () => {
  const { lookup, requests } = lookupFixture({ tolls: [
    { d: '2026-12-01', t: '10:20:30', n: 'one', tag: '115753401010', amount: 2.5, unit: '4587', fleetId: 'a', vin: VIN_A, plate: 'AAA123-TX', matchStatus: 'MATCHED' },
    { d: '2026-12-01', t: '10:21:30', n: 'two', tag: '115753401010', amount: 20, unit: '9999', fleetId: 'b', vin: VIN_B, plate: 'BBB999-TX', matchStatus: 'MATCHED' },
  ], failDaily: true, failCoverage: true });
  const result = await lookup.lookup('4587');
  assert.equal(result.vehicles[0].transactions.length, 1);
  assert.equal(result.vehicles[0].transactions[0].match.status, 'linked');
  assert.equal(result.vehicles[0].excluded, 1);
  assert.equal(result.vehicles[0].failed.length, 1);
  assert.ok(Object.values(result.coverage).every((net) => net.feeds.every((feed) => feed.status === 'unavailable')));
  assert.ok(requests.filter((r) => r.sql.includes('TOP (5001)')).every((r) => /ORDER BY/.test(r.sql)));
});

test('a shortened toll pass never becomes a verified owner match', async () => {
  const fleet = fleetRows(); fleet[0].tollPass = '1157534010109';
  const { lookup } = lookupFixture({ fleet });
  const result = await lookup.lookup('115753401010');
  assert.equal(result.vehicles[0].identityKind, 'tag');
  assert.equal(result.vehicles[0].vin, null);
});

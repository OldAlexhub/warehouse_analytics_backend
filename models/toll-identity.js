// Identity checks are deliberately independent of SQL, so contradictory and
// historical records can be exercised without changing warehouse data.
export const identifier = (value) => {
  const text = String(value ?? '').trim().toUpperCase();
  return !text || /^(NULL|NONE|N\/A|UNKNOWN|-+)$/.test(text) ? '' : text.replace(/[\s-]/g, '');
};
const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
export const vinIdentifier = (value) => { const vin = identifier(value); return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && !/^(.)\1+$/.test(vin) ? vin : ''; };
export function plateParts(value) {
  const text = String(value ?? '').trim().toUpperCase();
  const match = /^(.*?)(?:[-\s]+|\()([A-Z]{2})\)?$/.exec(text);
  return match && STATES.has(match[2]) ? { number: identifier(match[1]), state: match[2] } : { number: identifier(text), state: null };
}
export function samePlate(a, b) {
  const x = plateParts(a); const y = plateParts(b);
  return Boolean(x.number && y.number && x.number === y.number && (!x.state || !y.state || x.state === y.state));
}
const same = (a, b) => Boolean(identifier(a) && identifier(a) === identifier(b));
const iso = (value) => value instanceof Date ? value.toISOString() : String(value || '');

export const blankVehicle = (fields = {}) => ({ key: '', identityKind: 'vehicle', unit: null, plate: null, tollPass: null, vin: null,
  division: null, provider: null, status: null, archived: false, make: null, model: null, year: null,
  inFleet: false, matchedBy: null, fleetIds: [], transponders: [], tags: [], notes: [], ...fields });

export function fleetVehicles(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = vinIdentifier(row.vin) ? `vin:${vinIdentifier(row.vin)}` : identifier(row.id) ? `fleet:${identifier(row.id)}` : `record:${identifier(row.unitID)}:${identifier(row.plate)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([key, records]) => {
    records.sort((a, b) => iso(b.ingestion_date).localeCompare(iso(a.ingestion_date)) || Number(Boolean(a.isArchived)) - Number(Boolean(b.isArchived)) || String(a.id).localeCompare(String(b.id)));
    const first = records[0];
    const vehicle = blankVehicle({ key, unit: first.unitID || null, plate: first.plate || null, tollPass: first.tollPass || null, vin: first.vin || null,
      division: first.divisionID || null, provider: first.provider || null, status: first.status || null, archived: first.isArchived === true || first.isArchived === 1,
      make: first.make || null, model: first.model || null, year: first.year || null, inFleet: true,
      fleetIds: [...new Set(records.map((r) => identifier(r.id)).filter(Boolean))], records,
    });
    if (new Set(records.map((r) => `${identifier(r.unitID)}|${identifier(r.plate)}`)).size > 1) vehicle.notes.push('Fleet records for this VIN contain different unit or plate details. The newest complete record is shown; older names are not used to expand plate or tag matches.');
    return vehicle;
  });
}

/** Unit and plate must agree when both are supplied. Empty values never match. */
export function registryOwner(tag, vehicles) {
  const byUnit = identifier(tag.name) ? vehicles.filter((v) => same(v.unit, tag.name)) : [];
  const byPlate = identifier(tag.plate) ? vehicles.filter((v) => samePlate(v.plate, tag.plate)) : [];
  const both = Boolean(identifier(tag.name) && identifier(tag.plate));
  const matches = both ? byUnit.filter((v) => byPlate.includes(v)) : [...new Set([...byUnit, ...byPlate])];
  return { owner: matches.length === 1 ? matches[0] : null, conflict: (both && (!byUnit.length || !byPlate.length || !matches.length)) || matches.length > 1 };
}

export function attachRegistry(vehicles, rows) {
  const groups = new Map();
  for (const tag of rows) {
    const key = identifier(tag.number); if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tag);
  }
  const registry = [];
  for (const records of groups.values()) {
    records.sort((a, b) => iso(b.loaded).localeCompare(iso(a.loaded)) || iso(b.masterLoaded).localeCompare(iso(a.masterLoaded)));
    const latest = records.filter((r) => iso(r.loaded) === iso(records[0].loaded) && iso(r.masterLoaded) === iso(records[0].masterLoaded));
    const assignments = new Set(latest.map((r) => `${identifier(r.name)}|${identifier(r.plate)}`));
    const tag = { ...latest[0], network: 'SunPass' };
    const resolution = registryOwner(tag, vehicles);
    tag.ownerKey = assignments.size === 1 && !resolution.conflict ? resolution.owner?.key || null : null;
    tag.conflict = assignments.size > 1 || resolution.conflict;
    registry.push(tag);
    if (tag.ownerKey) resolution.owner.transponders.push(tag);
  }
  for (const vehicle of vehicles) {
    const named = registry.find((tag) => same(tag.number, vehicle.tollPass));
    if (named && (named.conflict || named.ownerKey && named.ownerKey !== vehicle.key)) {
      vehicle.tollPassConflict = true;
      vehicle.notes.push('The fleet toll pass conflicts with the transponder registry. It is not used to connect additional tolls to this vehicle.');
    }
    if (vehicle.transponders.length) vehicle.notes.push('Transponder assignments are registry snapshots, not an ownership history. Tag-only and plate-only connections need review for the toll date.');
    if (!named && /^\d{7,24}$/.test(identifier(vehicle.tollPass))) {
      vehicle.tags.push({ number: identifier(vehicle.tollPass), network: null, basis: 'Unverified fleet toll pass' });
      vehicle.notes.push('The fleet toll pass is not corroborated by the SunPass registry. Only its complete identifier is searched; prefixes and shortened numbers are not treated as equivalent.');
    }
  }
  return registry;
}

/** Strong source identity takes precedence over a current plate or tag association. */
export function matchToll(row, vehicle, vehicles) {
  const vinMatch = Boolean(vinIdentifier(row.vin) && vinIdentifier(row.vin) === vinIdentifier(vehicle.vin));
  const fleetMatch = Boolean(identifier(row.fleetId) && vehicle.fleetIds.includes(identifier(row.fleetId)));
  const unitMatch = same(row.unit, vehicle.unit);
  const wantedPlate = vehicle.searchPlate || vehicle.plate;
  const plateMatch = [row.plate, row.associatedPlate].some((p) => samePlate(p, wantedPlate));
  const plateTagMatch = Boolean(plateParts(row.tag).state && samePlate(row.tag, wantedPlate));
  const tags = [...vehicle.transponders, ...vehicle.tags].filter((tag) => !tag.network || tag.network === row.network);
  const tagMatch = [row.tag, ...(row.tagAliases || [])].some((value) => tags.some((tag) => same(tag.number, value)));
  const review = (reason) => ({ status: 'review', reason });
  const excluded = (reason) => ({ status: 'excluded', reason });
  if (!vinMatch && !fleetMatch && !unitMatch && !plateMatch && !plateTagMatch && !tagMatch) return excluded('No complete identifier matches this selection.');
  if (vehicle.identityKind !== 'vehicle') return review(row.reconciliationConflict || 'The identifier matches, but vehicle ownership at the toll date is unconfirmed.');
  if (vinIdentifier(row.vin) && vinIdentifier(vehicle.vin) && !vinMatch) return fleetMatch
    ? review('The source fleet record and VIN contradict each other.') : excluded('The transaction names a different VIN.');
  const otherFleetOwner = identifier(row.fleetId) && vehicles.find((v) => v.key !== vehicle.key && v.fleetIds.includes(identifier(row.fleetId)));
  if (otherFleetOwner) return vinMatch ? review('The source VIN and fleet record identify different vehicles.') : excluded('The transaction names a different fleet record.');
  if (!vinMatch && !fleetMatch && identifier(row.unit) && identifier(vehicle.unit) && !unitMatch) return excluded('The transaction names a different unit.');
  if (!vinMatch && !fleetMatch && identifier(row.plate) && identifier(vehicle.plate) && !samePlate(row.plate, vehicle.plate)) return excluded('The transaction names a different plate.');
  if (row.reconciliationConflict) return review(row.reconciliationConflict);
  if (row.source !== 'matched') return review('Daily-file match through a plate or tag; the vehicle at the toll date is unconfirmed.');
  if (row.matchStatus && row.matchStatus !== 'MATCHED') return review(`The warehouse reports ${row.matchStatus}; this is not a confirmed vehicle link.`);
  if (vinMatch) return { status: 'linked', reason: 'The statement VIN matches this fleet vehicle.' };
  if (fleetMatch) return { status: 'linked', reason: 'The statement fleet record matches this vehicle.' };
  const unitOwners = vehicles.filter((v) => same(v.unit, vehicle.unit));
  if (unitMatch && plateMatch && unitOwners.length === 1 && !vehicle.identityIncomplete) return { status: 'linked', reason: 'The statement unit and plate agree with one fleet vehicle.' };
  return review(unitMatch && unitOwners.length > 1 ? 'This unit number is used by multiple vehicles; the source lacks a unique VIN or fleet record.' : 'Only a current unit, plate or tag association matches; ownership at the toll date needs review.');
}

const text = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
function fingerprint(row) {
  return JSON.stringify([row.network, row.date, row.time, identifier(row.tag), text(row.plaza), text(row.agency), text(row.lane), text(row.entryPlaza), text(row.entryTime), row.amount]);
}

/** Exact observations may be combined; conflicting values are retained for review. */
export function reconcileTolls(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.number ? JSON.stringify([row.network, row.date, text(row.number)]) : fingerprint(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const output = [];
  let duplicatesRemoved = 0;
  for (const group of groups.values()) {
    const financial = new Set(group.map(fingerprint));
    const owners = new Set(group.filter((r) => r.source === 'matched').map((r) => identifier(r.vin) || identifier(r.fleetId) || `${identifier(r.unit)}|${identifier(r.plate)}`).filter((x) => x && x !== '|'));
    const conflict = financial.size > 1 || owners.size > 1;
    const variants = new Map();
    for (const row of group) {
      const key = `${fingerprint(row)}|${row.source === 'matched' ? identifier(row.vin) || identifier(row.fleetId) || identifier(row.unit) : ''}`;
      if (!variants.has(key)) variants.set(key, []);
      variants.get(key).push(row);
    }
    if (conflict) {
      for (const records of variants.values()) {
        records.sort((a, b) => iso(b.loaded).localeCompare(iso(a.loaded)));
        output.push({ ...records[0], reconciliationConflict: 'Records sharing a transaction identity disagree on vehicle or transaction details. Neither version is included in the linked total.' });
        duplicatesRemoved += records.length - 1;
      }
      continue;
    }
    const matched = group.filter((r) => r.source === 'matched');
    const daily = group.filter((r) => r.source === 'daily');
    // Without a transaction number, two identical rows in one feed might be
    // separate charges. Keep them for review instead of guessing a duplicate.
    if (!group[0].number && (matched.length > 1 || daily.length > 1)) {
      output.push(...group.map((row) => ({ ...row, reconciliationConflict: 'Indistinguishable records have no transaction number. Check the source before treating them as separate charges or duplicates.' })));
      continue;
    }
    const preferred = matched.length ? matched : daily;
    preferred.sort((a, b) => iso(b.loaded).localeCompare(iso(a.loaded)));
    output.push({ ...preferred[0], observations: [...new Set(group.map((r) => r.sourceTable?.id).filter(Boolean))], duplicateCount: group.length - 1 });
    duplicatesRemoved += group.length - 1;
  }
  return { rows: output.sort((a, b) => `${b.date} ${b.time || ''}`.localeCompare(`${a.date} ${a.time || ''}`)), duplicatesRemoved };
}

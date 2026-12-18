// Vehicle toll lookup. Finds one vehicle by unit, plate, transponder or VIN,
// then reads its tolls from every toll feed: the views that tie tolls to
// vehicles, and also the raw daily files, which land days or weeks before that
// matching runs. It also returns which days each toll network has data for,
// so "no tolls" is never confused with "no data loaded for those days".

import { currentSource } from './source-selection.js';
import { sourceInfo } from './data-layer.js';
import { identifier, vinIdentifier, plateParts, samePlate, blankVehicle, fleetVehicles, attachRegistry, matchToll, reconcileTolls } from './toll-identity.js';
const FLEET = 'DWH_WH.api.vw_orion_fleetlist';
const TRANSPONDERS = 'DWH_WH.api.vw_sunpass_transponder';

// Amount text such as "($1.36)", "$8.50" or "-" as a number. Parentheses mean
// a charge on SunPass reports, so they are flipped to positive below.
const money = (col) => `TRY_CONVERT(decimal(12,2), NULLIF(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, '$', ''), ',', ''), '(', '-'), ')', ''), ' ', ''), '-'))`;
// A blank debit/credit cell is zero; an unreadable value is unknown, never zero.
const moneyOrBlank = (col) => `CASE WHEN ${col} IS NULL OR LTRIM(RTRIM(${col})) IN ('', '-') THEN 0 ELSE ${money(col)} END`;
const usDate = (col) => `TRY_CONVERT(date, ${col}, 101)`;
const clock = (expr) => `CONVERT(varchar(8), ${expr}, 108)`;

/**
 * Each feed: how to read one toll row, and how to find a vehicle's rows.
 * `kind` matched = already tied to units by the warehouse; daily = raw file.
 */
const FEEDS = [
  {
    id: 'sunpass-matched', network: 'SunPass', kind: 'matched', table: 'DWH_WH.api.vw_tolls_sunpass',
    label: 'SunPass statement (matched to vehicles)',
    select: `transaction_date AS d, ${clock('transaction_time')} AS t, CONCAT(transaction_number, '|', transaction_date) AS k,
      transaction_number AS n, transponder_license_plate AS tag, agency_name AS agency, description_plaza AS plaza, debit AS amount,
      unit_id AS unit, division_id AS division, provider, driver, created_at AS loaded,
      fleet_id AS fleetId, vin, plate, associated_plate AS associatedPlate, fleet_match_status AS matchStatus, row_key AS recordId, lane, NULL AS entryPlaza, NULL AS entryTime, NULL AS tagAlias`,
    day: 'transaction_date',
    where: { vins: ['vin'], fleetIds: ['fleet_id'], units: ['unit_id'], plates: ['plate', 'associated_plate'], tags: ['transponder_license_plate'] },
  },
  {
    id: 'sunpass-daily', network: 'SunPass', kind: 'daily', table: 'DWH_WH.api.vw_sunpass_transactions',
    label: 'SunPass daily file (not matched yet)',
    select: `${usDate('transaction_date')} AS d, ${clock(`TRY_CONVERT(time, transaction_time)`)} AS t,
      CONCAT(transaction_number, '|', ${usDate('transaction_date')}) AS k, transaction_number AS n, transponder_license_plate AS tag, agency_name AS agency,
      descrption_plaza AS plaza, -${money('amount')} AS amount, NULL AS unit, NULL AS division, NULL AS provider, NULL AS driver, ingested_at AS loaded,
      NULL AS fleetId, NULL AS vin, NULL AS plate, NULL AS associatedPlate, NULL AS matchStatus, NULL AS recordId, lane, NULL AS entryPlaza, NULL AS entryTime, NULL AS tagAlias`,
    day: usDate('transaction_date'),
    // Raw files name the transponder, or for plate-billed tolls "PLATE-ST".
    where: { vins: [], fleetIds: [], units: [], plates: [], tags: ['transponder_license_plate'], platePrefix: 'transponder_license_plate' },
  },
  {
    id: 'fastrak-matched', network: 'FasTrak', kind: 'matched', table: 'DWH_WH.api.vw_div5_tolls_fastrack',
    label: 'FasTrak statement (matched to vehicles)',
    select: `transaction_date AS d, ${clock('transaction_time')} AS t, CONCAT(toll_tag_plate, '|', transaction_date, '|', ${clock('transaction_time')}) AS k,
      NULL AS n, toll_tag_plate AS tag, 'FasTrak' AS agency, exit_plaza AS plaza, ISNULL(debit, 0) - ISNULL(credit, 0) AS amount,
      unit_id AS unit, division_id AS division, provider, NULL AS driver, created_at AS loaded,
      fleet_id AS fleetId, vin, plate, NULL AS associatedPlate, fleet_match_status AS matchStatus, row_key AS recordId, exit_lane AS lane, entry_plaza AS entryPlaza, entry_date_time AS entryTime, adj_toll_tag AS tagAlias`,
    day: 'transaction_date',
    where: { vins: ['vin'], fleetIds: ['fleet_id'], units: ['unit_id'], plates: ['plate'], tags: ['toll_tag_plate', 'adj_toll_tag'] },
  },
  {
    id: 'fastrak-daily', network: 'FasTrak', kind: 'daily', table: 'DWH_WH.api.vw_fastrak_transactions',
    label: 'FasTrak daily file (not matched yet)',
    select: `${usDate('transaction_date')} AS d, ${clock(`TRY_CONVERT(time, transaction_time)`)} AS t,
      CONCAT(toll_tag_plate, '|', ${usDate('transaction_date')}, '|', ${clock(`TRY_CONVERT(time, transaction_time)`)}) AS k,
      NULL AS n, toll_tag_plate AS tag, 'FasTrak' AS agency, exit_plaza AS plaza, (${moneyOrBlank('debit')}) - (${moneyOrBlank('credit')}) AS amount,
      NULL AS unit, NULL AS division, NULL AS provider, NULL AS driver, ingested_at AS loaded,
      NULL AS fleetId, NULL AS vin, NULL AS plate, NULL AS associatedPlate, NULL AS matchStatus, NULL AS recordId, exit_lane AS lane, entry_plaza AS entryPlaza, entry_date_time AS entryTime, NULL AS tagAlias`,
    day: usDate('transaction_date'),
    where: { vins: [], fleetIds: [], units: [], plates: [], tags: ['toll_tag_plate'], platePrefix: 'toll_tag_plate' },
  },
];

const TOLL_WORDS = /\b(tolls?|sunpass|fastrak|ez ?pass|e-?zpass|toll ?tag|transponder|plaza)\b/i;
const FILLER = new Set(('tolls toll for of the a an on in at since from after before until through between and to show me find get list all any '
  + 'unit units vehicle vehicles truck car van plate plates license tag transponder vin number no # sunpass fastrak check has have been registering '
  + 'registered is it its did does any see if there were was what which when how many much total spend charges charged history lookup look up '
  + 'last past this week weeks month months day days year years today yesterday').split(' '));
const MONTH_WORD = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?$/;

/** Words in a question that could name a vehicle: they have a digit and are not dates. */
export function vehicleTokens(text) {
  let s = String(text || '').toUpperCase();
  s = s.replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ');
  s = s.replace(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*\.?\s+\d{1,2}(ST|ND|RD|TH)?\b(,?\s+\d{4}\b)?/g, ' ');
  s = s.replace(/\b(LAST|PAST|NEXT|PREVIOUS)\s+\d+\s+[A-Z]+/g, ' ');
  s = s.replace(/\b(IN|SINCE|YEAR|OF|DURING)\s+(19|20)\d{2}\b/g, ' ');
  const out = [];
  const add = (v) => { if (v.length >= 3 && v.length <= 24 && (/\d/.test(v) || (/^[A-Z]{3,10}$/.test(v) && !FILLER.has(v.toLowerCase()) && s.trim() === v)) && !out.includes(v)) out.push(v); };
  for (const word of s.split(/[\s,;]+/)) {
    const m = /^#?([A-Z0-9][A-Z0-9-]*?)(?:\(([A-Z]{2})\))?[.?!:]*$/.exec(word);
    if (!m) continue;
    const value = m[1].replace(/-+$/, '');
    const state = /^([A-Z0-9]+)-([A-Z]{2})$/.exec(value);
    if (state) add(`${state[1]}-${state[2]}`);
    else if (m[2]) add(`${value}-${m[2]}`);
    else add(value.replace(/-/g, ''));
  }
  return out.slice(0, 6);
}

const ROW_LIMIT = 5000;
const IDENTITY_LIMIT = 20000;
const day = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : /^\d{4}-\d{2}-\d{2}/.test(String(value || '')) ? String(value).slice(0, 10) : null;
const stamp = (value) => value instanceof Date ? value.toISOString() : value || null;
const unique = (values) => [...new Set(values.filter(Boolean))];
const normalizedSql = (column) => `REPLACE(REPLACE(UPPER(LTRIM(RTRIM(CAST(${column} AS varchar(100))))), ' ', ''), '-', '')`;

export function createTollLookup({ catalog, warehouse, freshness, cache, ask }) {
  const sql = (id) => catalog.get(id)?.sqlName || null;
  function inList(column, values, params) {
    const clean = unique(values.map(identifier));
    if (!clean.length) return null;
    const names = clean.map((value) => { const key = `p${Object.keys(params).length}`; params[key] = value; return `@${key}`; });
    return `${normalizedSql(column)} IN (${names.join(', ')})`;
  }

  async function identitySnapshot(fresh) {
    const issues = [];
    const fleetSource = currentSource(catalog, catalog.get(FLEET));
    // Registry snapshots can omit either reporting-period column.
    const registryColumns = catalog.get(TRANSPONDERS)?.columns ?? [];
    const periodDate = (name) => registryColumns.some((column) => column.name === name) ? usDate(name) : 'NULL';
    async function read(id, query, label) {
      if (!sql(id)) { issues.push(`${label} is unavailable. Identity matching may be incomplete.`); return []; }
      try {
        const result = await cache.through(`tolls:identity-v3:${id}`, [id], async () => {
          const result = await warehouse.query(query, [], { timeoutMs: 90000, maxRows: IDENTITY_LIMIT + 1 });
          return { rows: result.rows.slice(0, IDENTITY_LIMIT), limited: result.rows.length > IDENTITY_LIMIT || result.truncated };
        }, { fresh });
        if (result.limited) issues.push(`${label} exceeded the identity limit. Narrow the search to a VIN; unit uniqueness cannot be confirmed.`);
        return result.rows;
      } catch { issues.push(`${label} could not be read. A missing match is not proof that the vehicle or tag is absent.`); return []; }
    }
    const [fleetRows, tags] = await Promise.all([
      read(fleetSource?.id, `SELECT TOP (${IDENTITY_LIMIT + 1}) id,unitID,plate,tollPass,vin,divisionID,provider,status,isArchived,make,model,year,ingestion_date
        FROM (SELECT *, DENSE_RANK() OVER (PARTITION BY id ORDER BY ingestion_date DESC) AS rn FROM ${fleetSource?.sqlName || '[missing]'}) f
        WHERE rn=1 ORDER BY unitID,vin,id`, 'Current fleet list'),
      read(TRANSPONDERS, `SELECT TOP (${IDENTITY_LIMIT + 1}) transponder_number AS number,associated_plate AS plate,friendly_name AS name,transponder_status AS status,
        ingested_at AS loaded,master_loaded_at AS masterLoaded,${periodDate('period_start')} AS periodFrom,${periodDate('period_end')} AS periodTo
        FROM ${sql(TRANSPONDERS) || '[missing]'} ORDER BY ingested_at DESC,master_loaded_at DESC,transponder_number`, 'SunPass transponder registry'),
    ]);
    const fleet = fleetVehicles(fleetRows);
    const registry = attachRegistry(fleet, tags);
    if (issues.length) for (const vehicle of fleet) vehicle.identityIncomplete = true;
    return { fleet, registry, issues };
  }

  function idsFor(vehicle, network) {
    return {
      units: vehicle.unit ? [vehicle.unit] : [], vins: vinIdentifier(vehicle.vin) ? [vehicle.vin] : [], fleetIds: vehicle.fleetIds,
      plates: vehicle.searchPlate || vehicle.plate ? [vehicle.searchPlate || vehicle.plate] : [],
      tags: [...vehicle.transponders, ...vehicle.tags].filter((tag) => !tag.network || tag.network === network).map((tag) => tag.number),
    };
  }

  async function readFeed(feed, ids) {
    const table = sql(feed.table);
    if (!table) return { rows: [], unavailable: true };
    const params = {};
    const conditions = [
      ...feed.where.vins.map((c) => inList(c, ids.vins, params)),
      ...feed.where.fleetIds.map((c) => inList(c, ids.fleetIds, params)),
      ...feed.where.units.map((c) => inList(c, ids.units, params)),
      ...feed.where.plates.map((c) => inList(c, ids.plates.map((p) => plateParts(p).number), params)),
      ...feed.where.tags.map((c) => inList(c, ids.tags, params)),
    ].filter(Boolean);
    for (const column of feed.where.tags) {
      for (const value of ids.plates) {
        const plate = plateParts(value); if (!/^[A-Z0-9]+$/.test(plate.number)) continue;
        const key = `p${Object.keys(params).length}`;
        params[key] = plate.state ? `${plate.number}-${plate.state}` : `${plate.number}-%`;
        conditions.push(`UPPER(LTRIM(RTRIM(${column}))) ${plate.state ? '=' : 'LIKE'} @${key}`);
      }
    }
    if (!conditions.length) return { rows: [] };
    const loaded = feed.kind === 'matched' ? 'created_at' : 'ingested_at';
    const { rows, truncated } = await warehouse.query(`SELECT TOP (${ROW_LIMIT + 1}) ${feed.select} FROM ${table}
      WHERE (${conditions.join(' OR ')}) ORDER BY ${feed.day} DESC,TRY_CONVERT(time,transaction_time) DESC,${loaded} DESC,${feed.kind === 'matched' ? 'row_key' : 'source_file'} DESC`, params, { timeoutMs: 90000, maxRows: ROW_LIMIT + 1 });
    let invalidRows = 0;
    const mapped = rows.slice(0, ROW_LIMIT).flatMap((r) => {
      const date = day(r.d); if (!date) { invalidRows += 1; return []; }
      return [{ date, time: r.t || null, number: r.n || null, network: feed.network, agency: r.agency || null, plaza: r.plaza || null,
        amount: r.amount == null || !Number.isFinite(Number(r.amount)) ? null : Number(r.amount), tag: r.tag || null, tagAliases: r.tagAlias ? [r.tagAlias] : [],
        unit: r.unit || null, fleetId: r.fleetId || null, vin: r.vin || null, plate: r.plate || null, associatedPlate: r.associatedPlate || null,
        matchStatus: r.matchStatus || null, recordId: r.recordId || null, lane: r.lane || null, entryPlaza: r.entryPlaza || null, entryTime: r.entryTime || null,
        division: r.division || null, provider: r.provider || null, driver: r.driver || null, source: feed.kind,
        sourceTable: sourceInfo(catalog.get(feed.table), feed.table), loaded: stamp(r.loaded) }];
    });
    return { rows: mapped, invalidRows, truncated: rows.length > ROW_LIMIT || truncated };
  }

  async function findCandidates(tokens, snapshot) {
    const { fleet, registry, issues } = snapshot;
    const typed = new Set(tokens.map(identifier));
    const candidates = new Map();
    const add = (vehicle, matchedBy) => { if (!candidates.has(vehicle.key)) candidates.set(vehicle.key, { ...vehicle, matchedBy, tags: [...vehicle.tags], notes: [...vehicle.notes] }); };
    for (const vehicle of fleet) {
      if (vinIdentifier(vehicle.vin) && typed.has(vinIdentifier(vehicle.vin))) add(vehicle, 'VIN');
      else if (typed.has(identifier(vehicle.unit))) add(vehicle, 'Unit number');
      else if (tokens.some((token) => samePlate(token, vehicle.plate))) add({ ...vehicle, searchPlate: tokens.find((token) => samePlate(token, vehicle.plate)) }, 'Plate');
      else if (!vehicle.tollPassConflict && typed.has(identifier(vehicle.tollPass))) add(vehicle, 'Complete fleet toll pass');
    }
    for (const tag of registry) {
      if (!typed.has(identifier(tag.number))) continue;
      const owner = fleet.find((v) => v.key === tag.ownerKey);
      if (owner) add(owner, 'SunPass registry');
      else add(blankVehicle({ key: `tag:SunPass:${identifier(tag.number)}`, identityKind: 'tag', tags: [{ number: tag.number, network: 'SunPass' }], notes: ['This transponder has no unambiguous current fleet owner. Its transactions are identifier matches and need review.'] }), 'Transponder identifier');
    }
    if (!candidates.size) {
      const ids = { units: tokens, plates: tokens, tags: tokens, vins: tokens, fleetIds: [] };
      const results = await Promise.all(FEEDS.filter((f) => f.kind === 'matched').map(async (feed) => {
        try { const result = await readFeed(feed, ids); if (result.unavailable || result.truncated) issues.push(`${feed.label}: identity search is ${result.unavailable ? 'unavailable' : 'limited'}.`); return result.rows; }
        catch { issues.push(`${feed.label}: identity search failed. Results may be incomplete.`); return []; }
      }));
      for (const row of results.flat()) {
        const owners = fleet.filter((v) => vinIdentifier(row.vin) && vinIdentifier(v.vin) === vinIdentifier(row.vin) || identifier(row.fleetId) && v.fleetIds.includes(identifier(row.fleetId)));
        for (const owner of owners) {
          add(owner, 'Statement identity');
          const candidate = candidates.get(owner.key);
          if (row.tag && typed.has(identifier(row.tag))) candidate.tags.push({ number: row.tag, network: row.network, basis: 'Observed in a statement; historical ownership is unconfirmed' });
        }
        if (!owners.length && (vinIdentifier(row.vin) || identifier(row.fleetId))) add(blankVehicle({
          key: `statement:${vinIdentifier(row.vin) || identifier(row.fleetId)}`, unit: row.unit, plate: row.plate, vin: row.vin,
          fleetIds: row.fleetId ? [identifier(row.fleetId)] : [], division: row.division, provider: row.provider,
          tags: row.tag ? [{ number: row.tag, network: row.network }] : [], notes: ['This identity comes from a toll statement and is absent from the current fleet list.'],
        }), 'Statement identity');
      }
    }
    if (!candidates.size) for (const token of tokens) {
      if (/^\d{7,24}$/.test(identifier(token))) add(blankVehicle({ key: `tag:any:${identifier(token)}`, identityKind: 'tag', tags: [{ number: identifier(token), network: null }] }), 'Identifier only');
      else if (/^[A-Z0-9]{3,10}$/.test(plateParts(token).number) && /[A-Z]/.test(token)) add(blankVehicle({ key: `plate:${identifier(token)}`, identityKind: 'plate', plate: token }), 'Identifier only');
    }
    return [...candidates.values()];
  }

  async function vehicleTolls(vehicle, fleet, fresh) {
    const failed = []; const results = [];
    async function read(feed) {
      try {
        const ids = idsFor(vehicle, feed.network);
        const result = await cache.through(`tolls:rows-v3:${feed.id}:${JSON.stringify(ids)}`, [feed.table], () => readFeed(feed, ids), { fresh });
        if (result.unavailable) failed.push(`${feed.label} (source unavailable)`);
        results.push(result);
        return result.rows;
      } catch { failed.push(`${feed.label} (read failed)`); return []; }
    }
    const statements = (await Promise.all(FEEDS.filter((f) => f.kind === 'matched').map(read))).flat();
    // A tag observed on a source-linked statement can find daily-file candidates,
    // but it never proves that this vehicle owned the tag on a different date.
    for (const row of reconcileTolls(statements).rows) {
      if (matchToll(row, vehicle, fleet).status !== 'linked') continue;
      for (const number of [row.tag, ...(row.tagAliases || [])]) if (/^\d{7,24}$/.test(identifier(number)) && !vehicle.tags.some((tag) => tag.network === row.network && identifier(tag.number) === identifier(number))) {
        vehicle.tags.push({ number, network: row.network, basis: 'Observed in a source-linked statement' });
      }
    }
    const daily = (await Promise.all(FEEDS.filter((f) => f.kind === 'daily').map(read))).flat();
    const reconciled = reconcileTolls([...statements, ...daily]);
    let excluded = 0;
    const transactions = reconciled.rows.flatMap((row) => {
      const match = matchToll(row, vehicle, fleet);
      if (match.status === 'excluded') { excluded += 1; return []; }
      return [{ ...row, match }];
    });
    return { transactions, excluded, duplicatesRemoved: reconciled.duplicatesRemoved, failed,
      truncated: results.some((r) => r.truncated), invalidRows: results.reduce((sum, r) => sum + (r.invalidRows || 0), 0) };
  }

  async function coverage({ fresh = false } = {}) {
    const { networks } = await cache.through('tolls:observed-dates-v3', FEEDS.map((f) => f.table), async () => {
      const networks = {};
      await Promise.all(FEEDS.map(async (feed) => {
        const net = networks[feed.network] ||= { network: feed.network, days: [], feeds: [] };
        let days = []; let status = 'ok';
        if (!sql(feed.table)) status = 'unavailable';
        else try {
          const result = await warehouse.query(`SELECT DISTINCT ${feed.day} AS d FROM ${sql(feed.table)} WHERE ${feed.day} IS NOT NULL`, [], { timeoutMs: 90000 });
          days = unique(result.rows.map((r) => day(r.d))).sort();
          if (result.truncated) status = 'limited';
        } catch { status = 'unavailable'; }
        net.days = unique([...net.days, ...days]).sort();
        net.feeds.push({ id: feed.id, label: feed.label, table: feed.table, sourceTable: sourceInfo(catalog.get(feed.table), feed.table), kind: feed.kind,
          from: days[0] || null, to: days.at(-1) || null, days: days.length, status, lastLoad: freshness?.brief?.(feed.table)?.lastLoad || null });
      }));
      for (const net of Object.values(networks)) net.feeds.sort((a, b) => a.id.localeCompare(b.id));
      return { networks };
    }, { fresh });
    return networks;
  }

  const publicVehicle = ({ records, ...vehicle }) => vehicle;
  async function lookup(text, { vehicleKey, fresh = false } = {}) {
    const query = String(text || '').trim().slice(0, 200);
    const tokens = vehicleTokens(query);
    const rest = query.toLowerCase().replace(/[^a-z0-9#\s-]/g, ' ').split(/\s+/).filter((w) => w && !FILLER.has(w) && !MONTH_WORD.test(w) && !/\d/.test(w));
    const base = { query, tokens, window: ask?.parseTime?.(query.toLowerCase()) || null, mentionsTolls: TOLL_WORDS.test(query), onlyIdentifier: rest.length === 0 || tokens.length === 1 && query.trim().toUpperCase() === tokens[0], issues: [] };
    if (!tokens.length) return { ...base, vehicles: [], candidates: [], coverage: {} };
    const snapshot = await identitySnapshot(fresh);
    const found = await findCandidates(tokens, snapshot);
    base.issues = snapshot.issues;
    const candidates = found.slice(0, 20).map(({ key, identityKind, unit, plate, vin, division, archived, tags, transponders, matchedBy }) => ({ key, identityKind, unit, plate, vin, division, archived, identifier: tags[0]?.number || transponders[0]?.number || null, matchedBy }));
    if (found.length > 20) base.issues.push('More than 20 identities match. Search a full VIN to narrow the selection.');
    const selected = vehicleKey ? found.find((v) => v.key === vehicleKey) : found.length === 1 ? found[0] : null;
    if (vehicleKey && !selected) { const error = new Error('That vehicle no longer matches this search. Choose a vehicle again.'); error.status = 400; throw error; }
    if (!selected) return { ...base, needsSelection: found.length > 1, candidates, vehicles: [], coverage: {} };
    const result = await vehicleTolls(selected, snapshot.fleet, fresh);
    const cover = await coverage({ fresh });
    const networks = unique([...result.transactions.map((r) => r.network), ...selected.transponders.map((t) => t.network), ...selected.tags.map((t) => t.network)]);
    return { ...base, candidates, selectedKey: selected.key, vehicles: [{ ...publicVehicle(selected), ...result, networks: networks.length ? networks : FEEDS.map((f) => f.network).filter((n, i, a) => a.indexOf(n) === i) }], coverage: cover };
  }
  return { lookup, coverage };
}

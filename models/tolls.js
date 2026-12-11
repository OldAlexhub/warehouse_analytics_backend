// Vehicle toll lookup. Finds one vehicle by unit, plate, transponder or VIN,
// then reads its tolls from every toll feed: the views that tie tolls to
// vehicles, and also the raw daily files, which land days or weeks before that
// matching runs. It also returns which days each toll network has data for,
// so "no tolls" is never confused with "no data loaded for those days".

import { currentSource } from './source-selection.js';
import { sourceInfo } from './data-layer.js';
const FLEET = 'DWH_WH.api.vw_orion_fleetlist';
const TRANSPONDERS = 'DWH_WH.api.vw_sunpass_transponder';

// Amount text such as "($1.36)", "$8.50" or "-" as a number. Parentheses mean
// a charge on SunPass reports, so they are flipped to positive below.
const money = (col) => `TRY_CONVERT(decimal(12,2), NULLIF(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${col}, '$', ''), ',', ''), '(', '-'), ')', ''), ' ', ''), '-'))`;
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
      unit_id AS unit, division_id AS division, provider, driver, created_at AS loaded`,
    day: 'transaction_date',
    where: { units: ['unit_id'], plates: ['plate', 'associated_plate'], tags: ['transponder_license_plate'] },
  },
  {
    id: 'sunpass-daily', network: 'SunPass', kind: 'daily', table: 'DWH_WH.api.vw_sunpass_transactions',
    label: 'SunPass daily file (not matched yet)',
    select: `${usDate('transaction_date')} AS d, ${clock(`TRY_CONVERT(time, transaction_time)`)} AS t,
      CONCAT(transaction_number, '|', ${usDate('transaction_date')}) AS k, transaction_number AS n, transponder_license_plate AS tag, agency_name AS agency,
      descrption_plaza AS plaza, -${money('amount')} AS amount, NULL AS unit, NULL AS division, NULL AS provider, NULL AS driver, ingested_at AS loaded`,
    day: usDate('transaction_date'),
    // Raw files name the transponder, or for plate-billed tolls "PLATE-ST".
    where: { units: [], plates: [], tags: ['transponder_license_plate'], platePrefix: 'transponder_license_plate' },
  },
  {
    id: 'fastrak-matched', network: 'FasTrak', kind: 'matched', table: 'DWH_WH.api.vw_div5_tolls_fastrack',
    label: 'FasTrak statement (matched to vehicles)',
    select: `transaction_date AS d, ${clock('transaction_time')} AS t, CONCAT(toll_tag_plate, '|', transaction_date, '|', ${clock('transaction_time')}) AS k,
      NULL AS n, toll_tag_plate AS tag, 'FasTrak' AS agency, exit_plaza AS plaza, ISNULL(debit, 0) - ISNULL(credit, 0) AS amount,
      unit_id AS unit, division_id AS division, provider, NULL AS driver, created_at AS loaded`,
    day: 'transaction_date',
    where: { units: ['unit_id'], plates: ['plate'], tags: ['toll_tag_plate', 'adj_toll_tag'] },
  },
  {
    id: 'fastrak-daily', network: 'FasTrak', kind: 'daily', table: 'DWH_WH.api.vw_fastrak_transactions',
    label: 'FasTrak daily file (not matched yet)',
    select: `${usDate('transaction_date')} AS d, ${clock(`TRY_CONVERT(time, transaction_time)`)} AS t,
      CONCAT(toll_tag_plate, '|', ${usDate('transaction_date')}, '|', ${clock(`TRY_CONVERT(time, transaction_time)`)}) AS k,
      NULL AS n, toll_tag_plate AS tag, 'FasTrak' AS agency, exit_plaza AS plaza, ISNULL(${money('debit')}, 0) - ISNULL(${money('credit')}, 0) AS amount,
      NULL AS unit, NULL AS division, NULL AS provider, NULL AS driver, ingested_at AS loaded`,
    day: usDate('transaction_date'),
    where: { units: [], plates: [], tags: ['toll_tag_plate'], platePrefix: 'toll_tag_plate' },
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
  const add = (v) => { if (v.length >= 3 && v.length <= 24 && /\d/.test(v) && !out.includes(v)) out.push(v); };
  for (const word of s.split(/[\s,;]+/)) {
    const m = /^#?([A-Z0-9][A-Z0-9-]*?)(?:\(([A-Z]{2})\))?[.?!:]*$/.exec(word);
    if (!m) continue;
    const value = m[1].replace(/-+$/, '');
    const state = /^([A-Z0-9]+)-([A-Z]{2})$/.exec(value);
    if (state) add(state[1]); // "XZB4638-TX" as written on raw files
    add(value.replace(/-/g, ''));
  }
  return out.slice(0, 6);
}

export function createTollLookup({ catalog, warehouse, freshness, cache, ask }) {
  const sql = (id) => catalog.get(id)?.sqlName || null;

  /** Builds "col IN (@a, @b)" with named parameters. */
  function inList(col, values, params, prefix) {
    if (!values.length) return null;
    const names = values.map((v, i) => { const n = `${prefix}${Object.keys(params).length}_${i}`; params[n] = v; return `@${n}`; });
    return `UPPER(LTRIM(RTRIM(${col}))) IN (${names.join(', ')})`;
  }

  const clean = (v) => (v == null ? '' : String(v).trim().toUpperCase().replace(/[\s-]/g, ''));

  async function fleetBy(tokens) {
    const fleet = sql(currentSource(catalog, catalog.get(FLEET))?.id || FLEET);
    if (!fleet || !tokens.length) return [];
    const params = {};
    const ors = [
      inList('unitID', tokens, params, 'u'),
      inList(`REPLACE(REPLACE(plate, ' ', ''), '-', '')`, tokens, params, 'p'),
      inList('tollPass', tokens, params, 't'),
      inList('LEFT(tollPass, 12)', tokens, params, 'l'),
      inList('vin', tokens, params, 'v'),
    ];
    const { rows } = await warehouse.query(`SELECT TOP 10 unitID, plate, tollPass, vin, divisionID, provider, status, isArchived, make, model, year
      FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY ingestion_date DESC) AS rn FROM ${fleet}) f
      WHERE rn = 1 AND (${ors.join(' OR ')})
      ORDER BY isArchived, unitID`, params, { timeoutMs: 60000 });
    const typed = new Set(tokens);
    return rows.map((f) => ({
      ...f,
      // What the search actually matched: a toll pass match is the weakest, since fleet toll passes can be stale.
      matchedBy: typed.has(clean(f.unitID)) ? 'unit' : typed.has(clean(f.plate)) ? 'plate' : typed.has(clean(f.vin)) ? 'vin' : 'tollPass',
    }));
  }

  async function transpondersBy(ids) {
    const tp = sql(TRANSPONDERS);
    if (!tp || !ids.length) return [];
    const params = {};
    const ors = [inList('transponder_number', ids, params, 'n'), inList(`REPLACE(associated_plate, ' ', '')`, ids, params, 'a'), inList('friendly_name', ids, params, 'f')];
    const { rows } = await warehouse.query(`SELECT transponder_number AS number, MAX(associated_plate) AS plate, MAX(friendly_name) AS name,
        MAX(transponder_status) AS status FROM ${tp} WHERE ${ors.join(' OR ')} GROUP BY transponder_number`, params, { timeoutMs: 60000 });
    return rows;
  }

  /** Units the matched toll views know for a tag or plate that the fleet and transponder lists do not (e.g. FasTrak tags). */
  async function unitsFromMatchedFeeds(tokens) {
    const out = [];
    await Promise.all(FEEDS.filter((f) => f.kind === 'matched' && sql(f.table)).map(async (feed) => {
      const params = {};
      const ors = [...feed.where.units, ...feed.where.plates, ...feed.where.tags].map((c, i) => inList(c, tokens, params, `m${i}`));
      const { rows } = await warehouse.query(`SELECT TOP 5 unit_id AS unit, MAX(plate) AS plate, MAX(division_id) AS division, MAX(provider) AS provider,
          MAX(${feed.where.tags[0]}) AS tag FROM ${sql(feed.table)} WHERE unit_id IS NOT NULL AND (${ors.join(' OR ')}) GROUP BY unit_id`, params, { timeoutMs: 60000 }).catch(() => ({ rows: [] }));
      for (const r of rows) out.push({ ...r, network: feed.network });
    }));
    return out;
  }

  const blank = (fields) => ({ unit: null, plate: null, tollPass: null, vin: null, division: null, provider: null, status: null, archived: false,
    make: null, model: null, year: null, inFleet: false, matchedBy: null, transponders: [], tags: [], notes: [], ...fields });

  async function findVehicles(tokens) {
    let fleetRows = await fleetBy(tokens);
    // Nothing in the fleet or transponder list? The matched toll views may still know the unit.
    let viaFeeds = [];
    const ids = new Set(tokens);
    for (const f of fleetRows) for (const v of [f.unitID, f.plate, f.tollPass, f.tollPass?.slice(0, 12)]) if (v) ids.add(clean(v));
    let tags = await transpondersBy([...ids]);
    if (!fleetRows.length && !tags.length) {
      viaFeeds = await unitsFromMatchedFeeds(tokens);
      const units = [...new Set(viaFeeds.map((r) => clean(r.unit)).filter(Boolean))];
      if (units.length) {
        fleetRows = (await fleetBy(units)).map((f) => ({ ...f, matchedBy: 'tag' }));
        tags = await transpondersBy([...new Set([...units, ...fleetRows.map((f) => clean(f.plate)).filter(Boolean)])]);
      }
    }

    const vehicles = [];
    for (const f of fleetRows) {
      if (vehicles.some((v) => clean(v.unit) === clean(f.unitID) && clean(v.plate) === clean(f.plate))) continue;
      vehicles.push(blank({
        unit: f.unitID || null, plate: f.plate || null, tollPass: f.tollPass || null, vin: f.vin || null, division: f.divisionID || null,
        provider: f.provider || null, status: f.status || null, archived: Boolean(f.isArchived), make: f.make || null, model: f.model || null,
        year: f.year || null, inFleet: true, matchedBy: f.matchedBy,
      }));
    }
    // A transponder belongs to the unit SunPass names (or its plate). The fleet's toll pass only counts
    // for a transponder SunPass names no owner for; one reached only through it is not a new vehicle.
    const typed = new Set(tokens);
    for (const t of tags) {
      const tag = { number: t.number, plate: t.plate || null, name: t.name || null, status: t.status || null, network: 'SunPass' };
      const strong = vehicles.find((v) => clean(v.unit) === clean(t.name) || (v.plate && clean(v.plate) === clean(t.plate)));
      const unowned = !t.name && !t.plate;
      const weak = unowned && vehicles.find((v) => v.tollPass && clean(v.tollPass).startsWith(clean(t.number)));
      const asked = [t.number, t.plate, t.name].some((x) => x && typed.has(clean(x)));
      if (strong || weak) (strong || weak).transponders.push(tag);
      else if (asked || !vehicles.length) vehicles.push(blank({ unit: t.name || null, plate: t.plate || null, matchedBy: 'transponder', transponders: [tag] }));
    }
    for (const r of viaFeeds) {
      const owner = vehicles.find((v) => clean(v.unit) === clean(r.unit));
      if (owner) {
        if (r.tag && r.network !== 'SunPass') owner.tags.push({ number: r.tag, network: r.network });
        owner.division ||= r.division; owner.provider ||= r.provider;
      } else vehicles.push(blank({ unit: r.unit, plate: r.plate || null, division: r.division || null, provider: r.provider || null, matchedBy: 'tag', tags: r.tag ? [{ number: r.tag, network: r.network }] : [] }));
    }

    // A fleet toll pass that SunPass assigns to another vehicle is stale: flag it, and do not read tolls with it.
    for (const v of vehicles) {
      if (!v.tollPass) continue;
      const pass = clean(v.tollPass);
      const elsewhere = vehicles.find((o) => o !== v && o.transponders.some((t) => pass.startsWith(clean(t.number))));
      const held = tags.find((t) => pass.startsWith(clean(t.number)) && clean(t.name) !== clean(v.unit) && clean(t.plate) !== clean(v.plate));
      if (elsewhere || held) {
        const t = held || elsewhere.transponders.find((x) => pass.startsWith(clean(x.number)));
        v.tollPassConflict = true;
        v.notes.push(`The fleet list gives this vehicle toll pass ${v.tollPass}, but SunPass has that transponder (${t.number}) on unit ${t.name || '?'}${t.plate ? ` (plate ${t.plate})` : ''}. That transponder's tolls are left out here.`);
      }
    }
    // Found only through such a stale toll pass: not the vehicle being asked about.
    const shown = vehicles.filter((v) => !(v.matchedBy === 'tollPass' && v.tollPassConflict));
    for (const v of vehicles.filter((x) => !shown.includes(x))) {
      const owner = shown.find((o) => o.transponders.some((t) => clean(v.tollPass).startsWith(clean(t.number))));
      owner?.notes.push(`The fleet list also gives unit ${v.unit}${v.plate ? ` (plate ${v.plate})` : ''} this vehicle's toll pass ${v.tollPass}; that looks like a fleet data error.`);
    }

    // Last resort: a plate or tag nobody knows. The raw files still list pay-by-plate tolls as
    // "PLATE-ST", and tags by number. Kept only if a toll turns up (see lookup).
    if (!shown.length) {
      for (const token of tokens) {
        if (/[A-Z]/.test(token) && token.length >= 5 && token.length <= 8) shown.push(blank({ plate: token, matchedBy: 'plate', placeholder: true }));
        else if (/^\d{8,}$/.test(token)) shown.push(blank({ matchedBy: 'tag', placeholder: true, tags: [{ number: token, network: null }] }));
      }
    }
    return shown.slice(0, 3);
  }

  function identifiers(v) {
    const units = [v.unit].filter(Boolean).map(clean);
    const plates = [...new Set([v.plate, ...v.transponders.map((t) => t.plate)].filter(Boolean).map(clean))];
    const pass = v.tollPass && !v.tollPassConflict ? [v.tollPass, v.tollPass.slice(0, 12)] : [];
    const tags = [...new Set([...pass, ...v.transponders.map((t) => t.number), ...v.tags.map((t) => t.number)].filter(Boolean).map(clean))];
    return { units, plates, tags };
  }

  async function readFeed(feed, ids) {
    const table = sql(feed.table);
    if (!table) return [];
    const params = {};
    const ors = [
      ...feed.where.units.map((c) => inList(c, ids.units, params, 'u')),
      ...feed.where.plates.map((c) => inList(`REPLACE(${c}, ' ', '')`, ids.plates, params, 'p')),
      ...feed.where.tags.map((c) => inList(c, ids.tags, params, 't')),
    ].filter(Boolean);
    if (feed.where.platePrefix) {
      // Plates are letters and digits only (cleaned above), so LIKE is safe.
      for (const plate of ids.plates.filter((p) => /^[A-Z0-9]+$/.test(p))) {
        const n = `pp${Object.keys(params).length}`;
        params[n] = `${plate}-%`;
        ors.push(`UPPER(${feed.where.platePrefix}) LIKE @${n}`);
      }
    }
    if (!ors.length) return [];
    const { rows } = await warehouse.query(`SELECT TOP 5000 ${feed.select} FROM ${table} WHERE ${ors.join(' OR ')}`, params, { timeoutMs: 90000 });
    return rows;
  }

  const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);

  /** Every feed for one vehicle, merged: a toll in both a statement and a daily file shows once. */
  async function vehicleTolls(v) {
    const ids = identifiers(v);
    const feeds = FEEDS.filter((f) => sql(f.table));
    const key = `tolls:vehicle:${JSON.stringify(ids)}`;
    return cache.through(key, feeds.map((f) => f.table), async () => {
      const results = await Promise.all(feeds.map(async (feed) => ({ feed, rows: await readFeed(feed, ids).catch(() => null) })));
      const byKey = new Map();
      for (const { feed, rows } of results.sort((a) => (a.feed.kind === 'matched' ? -1 : 1))) {
        for (const r of rows || []) {
          const date = day(r.d);
          if (!date) continue;
          const k = `${feed.network}|${r.k}`;
          const row = {
            date, time: r.t || null, number: r.n || null, network: feed.network, agency: r.agency || null, plaza: r.plaza || null,
            amount: r.amount == null ? null : Number(r.amount), tag: r.tag || null, unit: r.unit || null, division: r.division || null,
            provider: r.provider || null, driver: r.driver || null, source: feed.kind, sourceTable: sourceInfo(catalog.get(feed.table), feed.table), loaded: r.loaded instanceof Date ? r.loaded.toISOString() : r.loaded || null,
          };
          const seen = byKey.get(k);
          if (!seen) byKey.set(k, row);
          else if (seen.source === 'daily' && feed.kind === 'daily' && row.loaded > seen.loaded) byKey.set(k, row); // a re-sent file: newest copy
        }
      }
      const failed = results.filter((x) => x.rows === null).map((x) => x.feed.label);
      const transactions = [...byKey.values()].sort((a, b) => `${b.date} ${b.time || ''}`.localeCompare(`${a.date} ${a.time || ''}`));
      return { transactions, failed, truncated: results.some((x) => (x.rows?.length || 0) >= 5000) };
    });
  }

  /** The days each toll network has any data for, across all vehicles. */
  async function coverage() {
    const feeds = FEEDS.filter((f) => sql(f.table));
    // The cache adds its own flags to what it returns, so the networks travel inside `networks`.
    const { networks } = await cache.through('tolls:coverage', feeds.map((f) => f.table), async () => {
      const out = {};
      await Promise.all(feeds.map(async (feed) => {
        const { rows } = await warehouse.query(`SELECT DISTINCT ${feed.day} AS d FROM ${sql(feed.table)} WHERE ${feed.day} IS NOT NULL`, [], { timeoutMs: 90000 }).catch(() => ({ rows: [] }));
        const days = rows.map((r) => day(r.d)).filter(Boolean).sort();
        const net = (out[feed.network] ||= { network: feed.network, days: [], feeds: [] });
        net.days = [...new Set([...net.days, ...days])].sort();
        const f = freshness?.brief?.(feed.table);
        net.feeds.push({ id: feed.id, label: feed.label, table: feed.table, sourceTable: sourceInfo(catalog.get(feed.table), feed.table), kind: feed.kind, from: days[0] || null, to: days.at(-1) || null, days: days.length, lastLoad: f?.lastLoad || null });
      }));
      for (const net of Object.values(out)) net.feeds.sort((a, b) => FEEDS.findIndex((f) => f.id === a.id) - FEEDS.findIndex((f) => f.id === b.id));
      return { networks: out };
    });
    return networks;
  }

  async function lookup(text) {
    const q = String(text || '').trim().slice(0, 200);
    const tokens = vehicleTokens(q);
    const window = ask?.parseTime ? ask.parseTime(q.toLowerCase()) : null;
    const rest = q.toLowerCase().replace(/[^a-z0-9#\s-]/g, ' ').split(/\s+/).filter((w) => w && !FILLER.has(w) && !MONTH_WORD.test(w) && !/\d/.test(w));
    const base = { query: q, tokens, window, mentionsTolls: TOLL_WORDS.test(q), onlyIdentifier: rest.length === 0 };
    if (!tokens.length) return { ...base, vehicles: [], coverage: {} };
    const found = await findVehicles(tokens);
    if (!found.length) return { ...base, vehicles: [], coverage: {} };
    const read = await Promise.all(found.map(vehicleTolls));
    // A guessed plate or tag with no tolls anywhere is not a vehicle.
    const keep = found.map((v, i) => !v.placeholder || read[i].transactions.length > 0);
    const vehicles = found.filter((_, i) => keep[i]);
    const tolls = read.filter((_, i) => keep[i]);
    if (!vehicles.length) return { ...base, vehicles: [], coverage: {} };
    const cover = await coverage();
    return {
      ...base,
      vehicles: vehicles.map((v, i) => {
        const { transactions, failed, truncated } = tolls[i];
        const networks = [...new Set([
          ...transactions.map((t) => t.network),
          ...(v.transponders.length ? ['SunPass'] : []),
          ...v.tags.map((t) => t.network),
          ...(/^5\b|^5 -|CA$/.test(v.division || '') ? ['FasTrak'] : []),
        ])];
        // Not in the fleet list: the newest matched toll still says where the vehicle ran.
        const known = transactions.find((t) => t.source === 'matched' && (t.division || t.provider));
        return {
          ...v, division: v.division || known?.division || null, provider: v.provider || known?.provider || null,
          networks: networks.length ? networks : ['SunPass'], transactions, failed, truncated,
        };
      }),
      coverage: cover,
    };
  }

  return { lookup, coverage };
}

import { runQuery } from './query-engine.js';
import { splitWords } from './naming.js';
import { currentSource } from './source-selection.js';

// "Ask a question" without an AI service. A rule-based interpreter turns
// plain English into the same safe query spec the reports use:
//
//   "top 10 providers by toll spend last 30 days"
//   "how many active vehicles by status in 8 - OH"
//   "tolls for unit 4412"   "fines by provider"   "miles driven per day"
//
// It knows a business vocabulary for the main subjects (below), the columns
// of every table (generic fallback), and the actual values in the data
// (so "Melinio", "in service" or "Texas" become filters). Every answer comes
// with the pieces it understood, so the person can see and adjust them.

const L = (key) => ({ keys: [key], orderBy: 'ingestion_date' });

const SUBJECTS = [
  {
    id: 'tolls', label: 'SunPass tolls', tables: ['api.vw_tolls_sunpass', 'silver.silver_tolls_sunpass'],
    words: ['toll', 'tolls', 'sunpass', 'plaza', 'plazas', 'agency', 'agencies'],
    date: 'transaction_date', count: 'Toll transactions',
    measures: [{ words: ['spend', 'spent', 'cost', 'costs', 'amount', 'charges', 'charged', 'paid', 'money', 'dollars', 'debit', 'much', 'expensive'], field: 'debit', label: 'Toll spend', money: true, default: true }],
    dims: [
      { words: ['division', 'divisions', 'div', 'region', 'state'], field: 'division_id', label: 'Division', values: true },
      { words: ['provider', 'providers', 'partner', 'partners', 'vendor', 'company'], field: 'provider', label: 'Provider', values: true },
      { words: ['driver', 'drivers', 'operator', 'operators'], field: 'driver', label: 'Driver', values: true },
      { words: ['vehicle', 'vehicles', 'unit', 'units', 'van', 'vans', 'truck', 'trucks', 'car', 'cars'], field: 'unit_id', label: 'Vehicle' },
      { words: ['plate', 'plates'], field: 'plate', label: 'Plate' },
      { words: ['agency', 'agencies', 'authority', 'tollway'], field: 'agency_name', label: 'Toll agency', values: true },
      { words: ['plaza', 'plazas', 'location', 'locations'], field: 'description_plaza', label: 'Plaza', values: true },
      { words: ['match', 'matched', 'unmatched'], field: 'fleet_match_status', label: 'Fleet match', values: true },
      { words: ['shift'], field: 'is_within_start_end_time', label: 'Within shift' },
    ],
    ids: [
      { words: ['plate', 'tag', 'license'], fields: ['plate', 'transponder_license_plate'] },
      { words: ['unit', 'vehicle', 'van', 'truck'], fields: ['unit_id'] },
      { words: ['vin'], fields: ['vin'] },
      { words: ['transponder', 'tollpass'], fields: ['tollpass'] },
    ],
    list: ['transaction_date', 'transaction_time', 'division_id', 'provider', 'unit_id', 'plate', 'driver', 'agency_name', 'description_plaza', 'debit'],
  },
  {
    id: 'fleet', label: 'Vehicles (Orion fleet)', tables: ['api.vw_orion_fleetlist'], latest: L('id'), active: 'isArchived',
    words: ['vehicle', 'vehicles', 'fleet', 'van', 'vans', 'truck', 'trucks', 'unit', 'units', 'car', 'cars', 'bus', 'buses'],
    count: 'Vehicles',
    measures: [
      { words: ['lease', 'leases', 'leased', 'leasing'], field: 'leaseAmount', label: 'Lease amount', money: true },
      { words: ['purchase', 'bought', 'price', 'cost', 'costs'], field: 'purchaseCost', label: 'Purchase cost', money: true },
    ],
    dims: [
      { words: ['status', 'statuses', 'state'], field: 'status', label: 'Status', values: true },
      { words: ['division', 'divisions', 'div', 'region'], field: 'divisionID', label: 'Division', values: true },
      { words: ['provider', 'providers', 'partner', 'partners'], field: 'provider', label: 'Provider', values: true },
      { words: ['make', 'makes', 'brand', 'manufacturer'], field: 'make', label: 'Make', values: true },
      { words: ['model', 'models'], field: 'model', label: 'Model', values: true },
      { words: ['year', 'years', 'age'], field: 'year', label: 'Model year' },
      { words: ['lender', 'lenders', 'lendor', 'bank', 'financed'], field: 'lendor', label: 'Lender', values: true },
      { words: ['insurance', 'insurer', 'insurers', 'insured'], field: 'insurance', label: 'Insurer', values: true },
      { words: ['type', 'types'], field: 'vehicleType', label: 'Vehicle type', values: true },
      { words: ['operator', 'driver', 'drivers', 'operators'], field: 'operatorA', label: 'Operator' },
    ],
    ids: [
      { words: ['plate', 'tag', 'license'], fields: ['plate'] },
      { words: ['unit', 'vehicle', 'van', 'truck'], fields: ['unitID'] },
      { words: ['vin'], fields: ['vin'] },
    ],
    list: ['unitID', 'plate', 'vin', 'year', 'make', 'model', 'status', 'divisionID', 'provider', 'operatorA', 'leaseAmount'],
  },
  {
    id: 'operators', label: 'Operators (Orion)', tables: ['api.vw_orion_operatorslist'], latest: L('id'), active: 'isArchived',
    words: ['operator', 'operators', 'driver', 'drivers', 'employee', 'employees', 'staff', 'hired', 'hires', 'onboarding', 'roster'],
    date: 'startDate', dateWords: ['hired', 'started', 'start', 'joined'], count: 'Operators',
    measures: [{ words: ['lease', 'leases'], field: 'leaseAmount', label: 'Lease amount', money: true }, { words: ['rate', 'rates', 'pay'], field: 'rate', label: 'Rate', agg: 'avg' }],
    joins: { provider: { tables: ['api.vw_orion_providerslists'], on: { left: 'providerId', right: 'providerId' }, latest: L('providerId') } },
    dims: [
      { words: ['status', 'statuses'], field: 'status', label: 'Status', values: true },
      { words: ['division', 'divisions', 'div', 'region'], field: 'divisionID', label: 'Division', values: true },
      { words: ['provider', 'providers', 'partner', 'partners', 'company'], field: 'providerName', join: 'provider', label: 'Provider', values: true },
      { words: ['city', 'cities'], field: 'city', label: 'City', values: true },
      { words: ['state', 'states'], field: 'state', label: 'State', values: true },
      { words: ['gender'], field: 'gender', label: 'Gender', values: true },
    ],
    ids: [{ words: ['number', 'operator'], fields: ['operatorNumber'] }],
    list: ['firstName', 'lastName', 'operatorNumber', 'status', 'divisionID', 'startDate', 'termDate', 'city', 'state', 'operatorEmail'],
  },
  {
    id: 'providers', label: 'Providers (Orion)', tables: ['api.vw_orion_providerslists'], latest: L('providerId'), active: 'isArchived',
    words: ['provider', 'providers', 'partner', 'partners', 'vendor', 'vendors', 'contractor', 'contractors', 'company', 'companies', 'business', 'businesses'],
    count: 'Providers',
    measures: [{ words: ['lease', 'rate', 'rates'], field: 'leaseRate', label: 'Lease rate', agg: 'avg', money: true }],
    dims: [
      { words: ['status', 'statuses'], field: 'status', label: 'Status', values: true },
      { words: ['stage', 'stages'], field: 'stage', label: 'Stage', values: true },
      { words: ['division', 'divisions', 'region'], field: 'divisionName', label: 'Division', values: true },
      { words: ['state', 'states'], field: 'state', label: 'State', values: true },
      { words: ['city', 'cities'], field: 'city', label: 'City', values: true },
    ],
    ids: [],
    list: ['providerName', 'businessName', 'divisionName', 'status', 'stage', 'managerName', 'managerEmail', 'managerMobile', 'leaseRate'],
  },
  {
    id: 'performance', label: 'Provider performance', tables: ['api.vw_orion_providerperformance'], latest: L('id'), active: 'isArchived',
    words: ['fine', 'fines', 'fined', 'bonus', 'bonuses', 'violation', 'violations', 'performance', 'rating', 'ratings', 'stars', 'star', 'safety', 'commendation', 'commendations', 'award', 'awards', 'penalty', 'penalties', 'complaint', 'complaints'],
    date: 'date', count: 'Performance events',
    measures: [
      { words: ['fine', 'fines', 'fined', 'penalty', 'penalties'], field: 'fineAmount', label: 'Fines', money: true, default: true },
      { words: ['bonus', 'bonuses', 'award', 'awards'], field: 'bonusAmount', label: 'Bonuses', money: true },
      { words: ['rating', 'ratings', 'stars', 'star'], field: 'starRating', label: 'Star rating', agg: 'avg' },
    ],
    joins: { provider: { tables: ['api.vw_orion_providerslists'], on: { left: 'providerId', right: 'providerId' }, latest: L('providerId') } },
    dims: [
      { words: ['type', 'types', 'kind', 'category'], field: 'performanceType', label: 'Event type', values: true },
      { words: ['provider', 'providers', 'partner', 'partners'], field: 'providerName', join: 'provider', label: 'Provider', values: true },
      { words: ['reviewer'], field: 'reviewerType', label: 'Reviewer', values: true },
    ],
    ids: [],
    list: ['date', 'performanceType', 'fineType', 'fineAmount', 'bonusType', 'bonusAmount', 'starRating', 'commentText'],
  },
  {
    id: 'mileage', label: 'Vehicle mileage (Samsara)', tables: ['api.vw_brz_samsara_mileage_daily'],
    words: ['mile', 'miles', 'mileage', 'odometer', 'driven'],
    date: 'reading_date', count: 'Mileage readings',
    measures: [{ words: ['mile', 'miles', 'mileage', 'driven', 'distance'], field: 'miles_driven', label: 'Miles driven', default: true }],
    dims: [{ words: ['vehicle', 'vehicles', 'unit', 'units', 'van', 'truck'], field: 'vehicle_name', label: 'Vehicle', values: true }],
    ids: [{ words: ['vin'], fields: ['vin'] }, { words: ['vehicle', 'unit'], fields: ['vehicle_name'] }],
    list: ['reading_date', 'vehicle_name', 'vin', 'miles_driven'],
  },
  {
    id: 'trips', label: 'Trips (Samsara)', tables: ['samsara.silver_tolls_trip_history'],
    words: ['trip', 'trips', 'drive', 'drives', 'driving', 'journey', 'journeys'],
    date: 'start_time', count: 'Trips',
    measures: [
      { words: ['miles', 'distance', 'mileage'], field: 'trip_distance_mi', label: 'Miles' },
      { words: ['minutes', 'duration', 'time', 'long'], field: 'duration_minutes', label: 'Minutes' },
    ],
    dims: [
      { words: ['driver', 'drivers', 'operator', 'operators'], field: 'driver', label: 'Driver', values: true },
      { words: ['vehicle', 'vehicles', 'asset', 'assets', 'unit', 'van'], field: 'asset', label: 'Vehicle', values: true },
    ],
    ids: [],
    list: ['start_time', 'end_time', 'driver', 'asset', 'start_location', 'end_location', 'trip_distance_mi', 'duration_minutes'],
  },
  {
    id: 'fastrak', label: 'FasTrak tolls', tables: ['api.vw_div5_tolls_fastrack'],
    words: ['fastrak', 'fastrack', 'bridge', 'bridges', 'california'],
    date: 'transaction_date', count: 'FasTrak transactions',
    measures: [{ words: ['spend', 'spent', 'cost', 'amount', 'charges', 'paid', 'debit', 'much'], field: 'debit', label: 'Toll spend', money: true, default: true }],
    dims: [
      { words: ['plaza', 'plazas', 'bridge', 'bridges'], field: 'exit_plaza', label: 'Exit plaza', values: true },
      { words: ['vehicle', 'vehicles', 'unit', 'units'], field: 'unit_id', label: 'Vehicle' },
      { words: ['provider', 'providers'], field: 'provider', label: 'Provider', values: true },
    ],
    ids: [{ words: ['unit', 'vehicle'], fields: ['unit_id'] }, { words: ['plate', 'tag'], fields: ['plate'] }],
    list: ['transaction_date', 'transaction_time', 'unit_id', 'plate', 'exit_plaza', 'debit', 'balance'],
  },
  {
    id: 'liftlease', label: 'Lift leases', tables: ['api.vw_orion_liftlease'], latest: L('providerId'),
    words: ['liftlease', 'liftleases', 'lift'],
    date: 'leaseStartDate', count: 'Lift leases',
    measures: [{ words: ['lease', 'amount', 'cost', 'spend'], field: 'leaseAmount', label: 'Lease amount', money: true, default: true }, { words: ['vehicles', 'units'], field: 'liftleaseVehicleCount', label: 'Vehicles leased' }],
    dims: [{ words: ['division', 'divisions'], field: 'divisionID', label: 'Division', values: true }, { words: ['provider', 'providers'], field: 'providerName', label: 'Provider', values: true }],
    ids: [],
    list: ['providerName', 'divisionID', 'liftleaseVehicleCount', 'leaseAmount', 'leaseStartDate', 'leaseEndDate'],
  },
];

export const EXAMPLE_QUESTIONS = [
  'Total toll spend by division',
  'Top 10 providers by toll spend',
  'How many active vehicles by status',
  'Toll spend per day',
  'Fines by provider',
  'How many operators by division',
  'Miles driven per day',
  'Tolls for unit 4208',
  'Active providers in Texas',
  'Average star rating by event type',
  'Top 20 drivers by trips',
  'All vehicles by lender in 6 - FL',
];

const STOP = new Set(('a an the of in on for to and or with without by per what which who whom how is are was were be been do does did me my our us show list give find get display tell see view i want need please '
  + 'all any each every from at as that this those these there their it its have has had can could would should will much many number count total sum '
  + 'average avg mean top bottom most least highest lowest best worst biggest largest smallest last past next since before after between this than over across '
  + 'day days week weeks month months year years today yesterday daily weekly monthly yearly quarterly quarter trend time breakdown split current active inactive archived '
  + 'data report value values record records entries rows').split(' '));

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const TIME_WORDS = [...MONTHS, ...MONTHS.map((m) => m.slice(0, 3)), 'today', 'yesterday', 'last', 'this', 'past', 'previous', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'since', 'before', 'after', 'between', 'from', 'until', 'through', 'during', 'ytd', 'date', 'q1', 'q2', 'q3', 'q4'];
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100 };
const STATES = { texas: 'tx', florida: 'fl', pennsylvania: 'pa', illinois: 'il', ohio: 'oh', california: 'ca', michigan: 'mi', oregon: 'or', georgia: 'ga', austin: 'atx', chicago: 'il', dallas: 'tx', philadelphia: 'pa', columbus: 'oh', detroit: 'mi', portland: 'or', atlanta: 'ga', orlando: 'fl', miami: 'fl' };

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const pretty = (s) => new Date(`${s}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function createAsk({ catalog, warehouse, freshness, search, cache }) {
  const dictionaries = new Map(); // subjectId -> { at, dims: Map(field -> [{value, norm, n}]) }

  function findTable(candidates) {
    for (const candidate of candidates) {
      const parts = candidate.toLowerCase().split('.');
      const match = catalog.tables().find((t) => {
        const id = t.id.toLowerCase().split('.');
        return parts.every((part, i) => id[id.length - parts.length + i] === part) && t.isDefaultDatabase;
      }) || catalog.tables().find((t) => {
        const id = t.id.toLowerCase().split('.');
        return parts.every((part, i) => id[id.length - parts.length + i] === part);
      });
      if (match) return currentSource(catalog, match);
    }
    return null;
  }

  function subjects() {
    return SUBJECTS.map((s) => ({ ...s, table: findTable(s.tables) })).filter((s) => s.table);
  }

  /** A subject built on the fly from any table's columns. */
  function genericSubject(table) {
    const cols = table.columns.filter((c) => !c.system);
    const wordsOf = (c) => splitWords(c.name).map((w) => w.toLowerCase()).filter((w) => w.length > 2 && !['id', 'the'].includes(w));
    return {
      id: `table:${table.id}`, label: table.label, table, generic: true,
      latest: table.versionKeys ? { keys: table.versionKeys, orderBy: table.ingestionColumn } : null,
      active: cols.find((c) => /^is_?archived$/i.test(c.name))?.name || null,
      words: splitWords(table.name).map((w) => w.toLowerCase()),
      date: table.primaryDate, count: 'Records',
      measures: cols.filter((c) => c.role === 'measure').map((c, i) => ({ words: wordsOf(c), field: c.name, label: c.label, money: /amount|debit|credit|cost|price|fee|fare|toll|bonus|fine|lease|revenue|expense|refund/i.test(c.name), default: i === 0 && /amount|debit|cost|miles|hours|fine/i.test(c.name) })),
      dims: cols.filter((c) => ['dimension', 'key', 'flag'].includes(c.role)).map((c) => ({ words: wordsOf(c), field: c.name, label: c.label, values: c.role === 'dimension' })),
      ids: [],
      list: cols.filter((c) => c.role !== 'text').slice(0, 10).map((c) => c.name),
    };
  }

  function baseSpec(subject) {
    const spec = { table: subject.table.id };
    if (subject.latest) spec.latest = subject.latest;
    return spec;
  }

  function joinFor(subject, name) {
    const def = subject.joins?.[name];
    const table = def && findTable(def.tables);
    return table ? { table: table.id, type: 'left', on: [{ left: `t0.${def.on.left}`, right: def.on.right }], latest: def.latest } : null;
  }

  async function dictionary(subject) {
    const hit = dictionaries.get(subject.id);
    const catalogAt = catalog.summary().refreshedAt;
    if (hit && hit.source === subject.table.id && hit.catalogAt === catalogAt && Date.now() - hit.at < 60 * 60 * 1000) return hit.dims;
    const dims = new Map();
    await Promise.all(subject.dims.filter((d) => d.values).map(async (dim) => {
      try {
        const spec = baseSpec(subject);
        let field = `t0.${dim.field}`;
        if (dim.join) {
          const join = joinFor(subject, dim.join);
          if (!join) return;
          spec.table = join.table; spec.latest = join.latest; field = `t0.${dim.field}`;
        }
        const result = await runQuery({ ...spec, groupBy: [{ field }], measures: [{ agg: 'count' }], sort: [{ field: 'm0', dir: 'desc' }], limit: 600 }, { catalog, warehouse });
        dims.set(dim.field, result.rows.filter((r) => r.g0 !== null && String(r.g0).trim()).map((r) => ({ value: r.g0, norm: norm(r.g0), n: r.m0 })));
      } catch { /* a dimension without values still works for grouping */ }
    }));
    dictionaries.set(subject.id, { at: Date.now(), source: subject.table.id, catalogAt, dims });
    return dims;
  }

  async function warm() {
    for (const subject of subjects()) await dictionary(subject).catch(() => {});
  }

  // ───────────────────────────── interpretation ─────────────────────────────

  function pickSubject(words, text) {
    const scored = subjects().map((s) => {
      let score = 0;
      for (const w of s.words) if (words.includes(w) || (w.includes(' ') && text.includes(w))) score += 3;
      for (const m of s.measures) for (const w of m.words) if (words.includes(w)) score += 1;
      for (const d of s.dims) for (const w of d.words) if (words.includes(w)) score += 0.3;
      return { s, score };
    }).sort((a, b) => b.score - a.score);
    // "tolls by vehicle": the subject is tolls, not vehicles. The first subject word wins ties.
    if (scored.length > 1 && scored[0].score > 0 && scored[0].score - scored[1].score < 3) {
      const firstIndex = (s) => Math.min(...s.words.map((w) => { const i = words.indexOf(w); return i < 0 ? 999 : i; }));
      const top = scored.filter((x) => x.score >= scored[0].score - 2.5);
      const hasCount = /\b(how many|number of|count)\b/.test(text);
      // "how many vehicles had tolls": count vehicles inside the toll data.
      const related = /\b(?:how many|number of)\s+([a-z]+)\s+(?:had|have|has|with|got|incurred|received|paid|made|took|drove|ran|did|were in|in the)\b/.exec(text);
      if (related) {
        const noun = related[1];
        const owner = top.find((x) => !x.s.words.includes(noun) && x.s.dims.some((d) => d.words.includes(noun))
          && x.s.words.some((w) => words.indexOf(w) > words.indexOf(noun)));
        if (owner) return { subject: owner.s, alternatives: scored.filter((x) => x.score > 0 && x.s !== owner.s).slice(0, 3).map((x) => x.s) };
      }
      top.sort((a, b) => {
        if (hasCount) return firstIndex(a.s) - firstIndex(b.s);
        // money words point at the subject that owns the money measure
        const money = (s) => s.measures.some((m) => m.money && m.words.some((w) => words.includes(w)));
        return Number(money(b.s)) - Number(money(a.s)) || b.score - a.score || firstIndex(a.s) - firstIndex(b.s);
      });
      return { subject: top[0].s, alternatives: scored.filter((x) => x.score > 0 && x.s !== top[0].s).slice(0, 3).map((x) => x.s) };
    }
    if (scored[0]?.score > 0) return { subject: scored[0].s, alternatives: scored.slice(1).filter((x) => x.score > 0).slice(0, 3).map((x) => x.s) };
    // Not one of the business subjects: try any table the search finds.
    const hit = search.findEverything(text).tables[0];
    const table = hit && catalog.get(hit.id);
    return table ? { subject: genericSubject(table), alternatives: [] } : { subject: null, alternatives: [] };
  }

  function parseTime(input, now = new Date()) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    // "Nov 16", "november 16th, 2026" -> 11/16/2026, so the rules below read
    // them like typed dates. Without a year: the latest such date not in the future.
    const text = String(input).replace(new RegExp(`\\b(${MONTHS.join('|')}|${MONTHS.map((x) => x.slice(0, 3)).join('|')}|sept)\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`, 'g'), (whole, name, day, year) => {
      const month = name === 'sept' ? 8 : MONTHS.findIndex((x) => x.startsWith(name));
      if (Number(day) < 1 || Number(day) > 31) return whole;
      let y = year ? Number(year) : today.getFullYear();
      if (!year && new Date(y, month, Number(day)) > today) y -= 1;
      return `${month + 1}/${Number(day)}/${y}`;
    });
    let m;
    const range = (from, to, label) => ({ from: from && iso(from), to: to && iso(to), label });
    if (/\btoday\b/.test(text)) return range(today, today, 'today');
    if (/\byesterday\b/.test(text)) return range(addDays(today, -1), addDays(today, -1), 'yesterday');
    if ((m = /\b(?:last|past|previous|in the last|in the past)\s+(\d+|[a-z]+)\s+(day|days|week|weeks|month|months|year|years)\b/.exec(text))) {
      const n = Number(m[1]) || NUMBER_WORDS[m[1]] || 1;
      const unit = m[2].replace(/s$/, '');
      const days = unit === 'day' ? n : unit === 'week' ? n * 7 : unit === 'month' ? n * 30 : n * 365;
      return range(addDays(today, -days + 1), today, `last ${n} ${unit}${n > 1 ? 's' : ''}`);
    }
    if (/\bthis week\b/.test(text)) { const s = addDays(today, -((today.getDay() + 6) % 7)); return range(s, today, 'this week'); }
    if (/\blast week\b/.test(text)) { const s = addDays(today, -((today.getDay() + 6) % 7) - 7); return range(s, addDays(s, 6), 'last week'); }
    if (/\bthis month\b/.test(text)) return range(new Date(today.getFullYear(), today.getMonth(), 1), today, 'this month');
    if (/\blast month\b/.test(text)) return range(new Date(today.getFullYear(), today.getMonth() - 1, 1), new Date(today.getFullYear(), today.getMonth(), 0), 'last month');
    if (/\bthis year\b|\bytd\b|year to date/.test(text)) return range(new Date(today.getFullYear(), 0, 1), today, 'this year');
    if (/\blast year\b/.test(text)) return range(new Date(today.getFullYear() - 1, 0, 1), new Date(today.getFullYear() - 1, 11, 31), 'last year');
    const dateRe = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4})/;
    const toDate = (s) => {
      if (/^\d{4}-/.test(s)) { const [y, mo, d] = s.split('-').map(Number); return new Date(y, mo - 1, d); }
      const [mo, d, y] = s.split('/').map(Number); return new Date(y < 100 ? 2000 + y : y, mo - 1, d);
    };
    if ((m = new RegExp(`(?:between|from)\\s+${dateRe.source}\\s+(?:and|to|-)\\s+${dateRe.source}`).exec(text))) return range(toDate(m[1]), toDate(m[2]), `${pretty(iso(toDate(m[1])))} – ${pretty(iso(toDate(m[2])))}`);
    if ((m = new RegExp(`(?:since|after|from)\\s+${dateRe.source}`).exec(text))) return range(toDate(m[1]), null, `since ${pretty(iso(toDate(m[1])))}`);
    if ((m = new RegExp(`(?:before|until|through)\\s+${dateRe.source}`).exec(text))) return range(null, toDate(m[1]), `until ${pretty(iso(toDate(m[1])))}`);
    if ((m = new RegExp(`(?:on|for)\\s+${dateRe.source}`).exec(text))) return range(toDate(m[1]), toDate(m[1]), `on ${pretty(iso(toDate(m[1])))}`);
    if ((m = new RegExp(`\\b${dateRe.source}`).exec(text))) return range(toDate(m[1]), toDate(m[1]), `on ${pretty(iso(toDate(m[1])))}`);
    const monthRe = new RegExp(`\\b(${MONTHS.join('|')}|${MONTHS.map((x) => x.slice(0, 3)).join('|')})\\b(?:\\s+(\\d{4}))?`);
    if ((m = monthRe.exec(text)) && !/\bmay\b/.test(m[0]) || (m && /\bin may\b|\bmay \d{4}\b/.test(text))) {
      const month = MONTHS.findIndex((x) => x.startsWith(m[1]));
      let year = m[2] ? Number(m[2]) : today.getFullYear();
      if (!m[2] && month > today.getMonth()) year -= 1;
      const name = MONTHS[month][0].toUpperCase() + MONTHS[month].slice(1);
      return range(new Date(year, month, 1), new Date(year, month + 1, 0), `${name} ${year}`);
    }
    if ((m = /\b(?:in|during|for)\s+(20\d{2})\b/.exec(text))) { const y = Number(m[1]); return range(new Date(y, 0, 1), new Date(y, 11, 31), `${y}`); }
    if ((m = /\bq([1-4])\s*(20\d{2})?\b/.exec(text))) {
      const q = Number(m[1]) - 1; const y = m[2] ? Number(m[2]) : today.getFullYear();
      return range(new Date(y, q * 3, 1), new Date(y, q * 3 + 3, 0), `Q${q + 1} ${y}`);
    }
    return null;
  }

  function parseBucket(text, words) {
    if (/\b(per|by|each|every)\s+hour\b|\bhourly\b|hour of (the )?day/.test(text)) return 'hour';
    if (/day of (the )?week|\bweekday/.test(text)) return 'dayOfWeek';
    if (/\b(per|by|each|every)\s+day\b|\bdaily\b|\bday by day\b/.test(text)) return 'day';
    if (/\b(per|by|each|every)\s+week\b|\bweekly\b/.test(text)) return 'week';
    if (/\b(per|by|each|every)\s+month\b|\bmonthly\b|month by month|\bmonth over month\b/.test(text)) return 'month';
    if (/\b(per|by|each|every)\s+quarter\b|\bquarterly\b/.test(text)) return 'quarter';
    if (/\b(per|by|each|every)\s+year\b|\byearly\b|\bannual/.test(text)) return 'year';
    if (/\bover time\b|\btrend|\btimeline\b|\bhistory\b/.test(text) || words.includes('trend')) return 'auto';
    return null;
  }

  async function interpret(question) {
    const raw = String(question || '').trim();
    const text = ` ${raw.toLowerCase().replace(/[?!.,;]+/g, ' ').replace(/\s+/g, ' ')} `;
    const words = norm(raw).split(' ').filter(Boolean);
    const used = new Set();
    const use = (...ws) => ws.forEach((w) => used.add(w));
    const pieces = [];

    const { subject, alternatives } = pickSubject(words, text);
    if (!subject) {
      return { question: raw, understood: false, message: 'I could not tell which data this is about. Try naming it: tolls, vehicles, operators, providers, fines, miles or trips.', examples: EXAMPLE_QUESTIONS };
    }
    use(...subject.words.filter((w) => words.includes(w)));
    const spec = baseSpec(subject);
    const joins = [];
    const fieldOf = (dim) => {
      if (!dim.join) return `t0.${dim.field}`;
      let index = joins.findIndex((j) => j.name === dim.join);
      if (index < 0) {
        const join = joinFor(subject, dim.join);
        if (!join) return null;
        joins.push({ name: dim.join, ...join });
        index = joins.length - 1;
      }
      return `t${index + 1}.${dim.field}`;
    };
    const filters = [];

    // Active / archived
    if (subject.active) {
      if (/\b(archived|inactive|former|terminated records|deleted)\b/.test(text)) { filters.push({ field: `t0.${subject.active}`, op: 'isTrue' }); pieces.push({ kind: 'filter', text: 'Archived only' }); use('archived', 'inactive', 'former'); }
      else if (!/\b(all|including archived|incl archived|ever)\b/.test(text)) { filters.push({ field: `t0.${subject.active}`, op: 'isFalse' }); pieces.push({ kind: 'filter', text: 'Active only', hint: 'Say "all" to include archived records' }); use('active', 'current'); }
      else use('all');
    }

    // Time
    const time = parseTime(text);
    if (time && subject.date) {
      filters.push({ field: `t0.${subject.date}`, op: 'dateRange', value: [time.from, time.to] });
      const dateLabel = subject.table.columns.find((c) => c.name === subject.date)?.label || 'Date';
      pieces.push({ kind: 'time', text: `${dateLabel}: ${time.label}` });
    }
    if (time) use(...TIME_WORDS);

    // Measure
    const hasCount = /\b(how many|number of|count|# of|qty)\b/.test(text);
    const isAvg = /\b(average|avg|mean|typical)\b/.test(text);
    const isMax = /\b(maximum|max|highest|largest|biggest|most expensive)\b/.test(text) && !/\b(top|which|who|what)\b/.test(text);
    const isMin = /\b(minimum|min|lowest|smallest|cheapest)\b/.test(text) && !/\b(top|bottom|which|who|what)\b/.test(text);
    const isSum = /\b(total|sum|how much|spend|spent|cost|costs|amount|paid)\b/.test(text);
    let measure = subject.measures.find((m) => m.words.some((w) => words.includes(w)));
    let agg;
    let entityDim = null;
    if (hasCount) {
      // "how many vehicles had tolls" -> distinct vehicles in the toll data
      const countMatch = /\b(?:how many|number of|count of|count)\s+(?:different\s+|unique\s+|distinct\s+)?([a-z]+)/.exec(text);
      const noun = countMatch?.[1];
      entityDim = noun && !subject.words.includes(noun) ? subject.dims.find((d) => d.words.includes(noun)) : null;
      measure = null; agg = entityDim ? 'countDistinct' : 'count';
      use('how', 'many', 'number', 'count');
      if (entityDim) use(noun);
    } else if (measure || isSum || isAvg || isMax || isMin) {
      measure = measure || subject.measures.find((m) => m.default) || (isSum ? subject.measures.find((m) => m.money) : null) || subject.measures[0];
      agg = isAvg ? 'avg' : isMax ? 'max' : isMin ? 'min' : measure?.agg || 'sum';
      if (measure) use(...measure.words.filter((w) => words.includes(w)));
    }
    let measureSpec; let measureLabel;
    if (measure) {
      measureLabel = `${{ sum: 'Total', avg: 'Average', max: 'Highest', min: 'Lowest' }[agg] || ''} ${measure.label.toLowerCase()}`.trim();
      measureSpec = { field: `t0.${measure.field}`, agg, label: measureLabel[0].toUpperCase() + measureLabel.slice(1) };
    } else if (agg === 'countDistinct' && entityDim) {
      const field = fieldOf(entityDim);
      measureLabel = `Number of ${entityDim.label.toLowerCase()}s`;
      measureSpec = { field, agg: 'countDistinct', label: `${entityDim.label}s` };
    } else {
      measureLabel = `Number of ${subject.count.toLowerCase()}`;
      measureSpec = { agg: 'count', label: subject.count };
    }

    // Grouping: "by X", "per X", "for each X", "which X", "top N X"
    const groupBy = [];
    const bucket = parseBucket(text, words);
    const dimAfter = (re) => {
      const out = [];
      for (const match of text.matchAll(re)) {
        const after = match[1].split(' ').slice(0, 3);
        for (let len = Math.min(2, after.length); len >= 1; len -= 1) {
          const phrase = after.slice(0, len);
          const dim = subject.dims.find((d) => phrase.some((w) => d.words.includes(w)));
          if (dim && !out.includes(dim)) { out.push(dim); use(...phrase); break; }
        }
      }
      return out;
    };
    const groupDims = [
      ...dimAfter(/\b(?:by|per|for each|each|every|across|between)\s+([a-z0-9 ]+)/g),
      ...dimAfter(/\b(?:which|what|who|top\s+\d*\s*|bottom\s+\d*\s*|best\s+\d*\s*|worst\s+\d*\s*)\s*([a-z ]+)/g),
    ];
    // "...and status" after a by-clause: "by division and status"
    for (const match of text.matchAll(/\b(?:by|per)\s+[a-z]+\s+(?:and|&)\s+([a-z]+)/g)) {
      const dim = subject.dims.find((d) => d.words.includes(match[1]));
      if (dim && !groupDims.includes(dim)) { groupDims.push(dim); use(match[1]); }
    }
    // A dimension that is also the count noun ("how many vehicles") is not a grouping.
    const dims = groupDims.filter((d) => d !== entityDim).slice(0, 2);
    let resolvedBucket = bucket;
    if (bucket && subject.date) {
      if (bucket === 'auto') {
        const fresh = freshness?.get(subject.table.id);
        const from = time?.from || fresh?.dataFrom; const to = time?.to || fresh?.dataTo;
        const span = from && to ? (Date.parse(to) - Date.parse(from)) / 86400000 : 365;
        resolvedBucket = span <= 62 ? 'day' : span <= 400 ? 'week' : 'month';
      }
      groupBy.push({ field: `t0.${subject.date}`, bucket: resolvedBucket });
      use('per', 'daily', 'weekly', 'monthly', 'trend', 'time');
    }
    for (const dim of dims) {
      const field = fieldOf(dim);
      if (field) groupBy.push({ field, label: dim.label });
    }
    if (groupBy.length) {
      pieces.push({ kind: 'group', text: `by ${groupBy.map((g) => (g.bucket ? { hour: 'hour of day', dayOfWeek: 'weekday' }[g.bucket] || g.bucket : g.label.toLowerCase())).join(' and ')}` });
    }

    // Top / bottom N
    const topMatch = /\b(top|best|highest|most|bottom|worst|lowest|least|fewest)\s*(\d+|[a-z]+)?\b/.exec(text);
    let limit = null; let sortDir = null;
    if (topMatch && groupBy.some((g) => !g.bucket)) {
      sortDir = /bottom|worst|lowest|least|fewest/.test(topMatch[1]) ? 'asc' : 'desc';
      limit = Number(topMatch[2]) || NUMBER_WORDS[topMatch[2]] || 10;
      pieces.push({ kind: 'sort', text: `${sortDir === 'desc' ? 'Top' : 'Bottom'} ${limit}` });
      use('top', 'bottom', topMatch[2] || '');
    } else if (groupBy.length && !groupBy[0].bucket) {
      sortDir = 'desc';
    }

    // Identifier filters: "unit 4412", "plate ABC123", "vin 1FM..."
    for (const id of subject.ids || []) {
      for (const word of id.words) {
        const m = new RegExp(`\\b${word}\\s*(?:#|number|no\\.?|id)?\\s*([a-z0-9-]*\\d[a-z0-9-]*)\\b`, 'i').exec(raw);
        if (m) {
          const value = m[1].toUpperCase();
          filters.push({ field: `t0.${id.fields[0]}`, op: value.length >= 5 ? 'contains' : 'eq', value });
          const label = subject.table.columns.find((c) => c.name === id.fields[0])?.label || word;
          pieces.push({ kind: 'filter', text: `${label} ${value.length >= 5 ? 'contains' : 'is'} ${value}` });
          use(word, m[1].toLowerCase());
          break;
        }
      }
    }

    // Value filters from the data itself: "Melinio", "in service", "3 - TX", "Texas"
    const dict = await dictionary(subject);
    const valueFilters = [];
    const tokens = norm(raw).split(' ').filter(Boolean);
    const quoted = [...raw.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => norm(m[1] || m[2]));
    const consumed = new Set();
    const groupedFields = new Set(dims.map((d) => d.field));
    for (const [field, values] of dict) {
      const dim = subject.dims.find((d) => d.field === field);
      const matches = new Map();
      const sources = new Map(); // value -> the question words that matched it
      const credit = (value, points, ws) => {
        matches.set(value, (matches.get(value) || 0) + points);
        if (!sources.has(value)) sources.set(value, new Set());
        ws.forEach((w) => sources.get(value).add(w));
      };
      const tryPhrase = (phrase, strong) => {
        if (!phrase || phrase.length < 2) return;
        for (const v of values) {
          const vw = v.norm.split(' ');
          const pw = phrase.split(' ');
          const exact = v.norm === phrase;
          const starts = !exact && v.norm.startsWith(`${phrase} `) && phrase.length >= 4;
          const within = !exact && !starts && phrase.length >= 5 && pw.length >= 1 && ` ${v.norm} `.includes(` ${phrase} `) && vw.length <= 6;
          if (exact || starts || within || strong) {
            if (strong && !exact && !` ${v.norm} `.includes(` ${phrase} `)) continue;
            credit(v.value, exact ? 3 : starts ? 2 : 1, pw);
          }
        }
      };
      for (const q of quoted) tryPhrase(q, true);
      for (let len = 4; len >= 1; len -= 1) {
        for (let i = 0; i + len <= tokens.length; i += 1) {
          const slice = tokens.slice(i, i + len);
          if (slice.every((w) => STOP.has(w) || used.has(w) || /^\d+$/.test(w) && len === 1)) continue;
          if (len === 1 && (STOP.has(slice[0]) || slice[0].length < 3 || used.has(slice[0]) || subject.dims.some((d) => d.words.includes(slice[0])))) continue;
          tryPhrase(slice.join(' '), false);
        }
      }
      // Places: "texas" -> values containing "tx"; "division 3" -> values starting "3 -"
      for (const t of tokens) {
        if (STATES[t]) for (const v of values) if (v.norm.split(' ').includes(STATES[t])) credit(v.value, 2, [t]);
      }
      if (/division|div/.test(field.toLowerCase())) {
        const m = /\b(?:division|div)\s*#?\s*(\d+)\b/.exec(text);
        if (m) for (const v of values) if (v.norm.split(' ')[0] === m[1] || v.norm.split(' ')[1] === m[1]) { credit(v.value, 3, ['division', 'div', m[1]]); }
      }
      if (matches.size) {
        // Keep the best-scoring values only.
        const best = Math.max(...matches.values());
        const chosen = [...matches.entries()].filter(([, s]) => s === best).map(([v]) => v).slice(0, 25);
        const key = chosen.join('|');
        if (!consumed.has(key)) {
          consumed.add(key);
          const claimed = new Set(chosen.flatMap((v) => [...sources.get(v)]));
          // Filtering the column you group by ("melinio tolls by driver") is rarely
          // meant, unless the value was named exactly.
          const score = best - (groupedFields.has(field) && best < 3 ? 1.5 : 0);
          valueFilters.push({ dim, values: chosen, score, claimed, order: subject.dims.indexOf(dim) });
        }
      }
    }
    // One set of words filters one column: the strongest match claims them, max 3 filters.
    valueFilters.sort((a, b) => b.score - a.score || a.order - b.order);
    const claimedWords = new Set();
    let applied = 0;
    for (const vf of valueFilters) {
      if (applied >= 3) break;
      if ([...vf.claimed].some((w) => claimedWords.has(w))) continue;
      const field = fieldOf(vf.dim);
      if (!field) continue;
      vf.claimed.forEach((w) => { claimedWords.add(w); used.add(w); });
      applied += 1;
      filters.push({ field, op: 'in', value: vf.values });
      pieces.push({ kind: 'filter', text: `${vf.dim.label}: ${vf.values.length > 3 ? `${vf.values.slice(0, 3).join(', ')} +${vf.values.length - 3}` : vf.values.join(', ')}` });
      for (const v of vf.values) norm(v).split(' ').forEach((w) => used.add(w));
    }

    // List vs. summary
    const wantsList = !hasCount && !measure && !groupBy.length && (/^\s*(list|show|find|display|give|get|which|who|where)\b/.test(text.trim()) || filters.some((f) => f.op === 'in' || f.op === 'eq' || f.op === 'contains'));
    if (joins.length) spec.joins = joins.map(({ name, ...j }) => j);
    spec.filters = filters;
    let chart;
    if (wantsList) {
      spec.columns = subject.list.filter((c) => subject.table.columns.some((x) => x.name === c)).map((c) => `t0.${c}`);
      if (subject.date) spec.sort = [{ field: `t0.${subject.date}`, dir: 'desc' }];
      spec.limit = 500;
      chart = 'table';
      pieces.unshift({ kind: 'measure', text: `List of ${subject.count.toLowerCase()}` });
    } else {
      spec.measures = [measureSpec];
      if (groupBy.length) spec.groupBy = groupBy;
      if (sortDir && groupBy.length && !groupBy[0].bucket) spec.sort = [{ field: 'm0', dir: sortDir }];
      if (limit) spec.limit = limit; else if (groupBy.length) spec.limit = groupBy.some((g) => g.bucket) ? 2000 : 50;
      const dateGroup = groupBy.find((g) => g.bucket);
      chart = !groupBy.length ? 'kpi'
        : groupBy.length === 2 && dateGroup ? 'stacked'
          : groupBy.length === 2 ? 'table'
            : dateGroup ? (['hour', 'dayOfWeek'].includes(dateGroup.bucket) ? 'column' : 'area')
              : 'bar';
      pieces.unshift({ kind: 'measure', text: measureLabel[0].toUpperCase() + measureLabel.slice(1) });
    }
    pieces.push({ kind: 'source', text: subject.label, table: subject.table.id });

    const ignored = words.filter((w) => !used.has(w) && !STOP.has(w) && !/^\d+$/.test(w) && !subject.words.includes(w) && w.length > 2);
    const title = pieces.filter((p) => p.kind !== 'source').map((p) => p.text).join(' · ');
    return {
      question: raw, understood: true, subject: { id: subject.id, label: subject.label, table: subject.table.id, generic: Boolean(subject.generic) },
      spec, chart, title, pieces, ignored,
      alternatives: alternatives.map((s) => ({ id: s.id, label: s.label })),
    };
  }

  async function answer(question, { fresh = false } = {}) {
    const plan = await interpret(question);
    if (!plan.understood) return plan;
    const key = `ask:${JSON.stringify(plan.spec)}`;
    const tables = [plan.spec.table, ...(plan.spec.joins || []).map((j) => j.table)];
    const result = await cache.through(key, tables, () => runQuery(plan.spec, { catalog, warehouse }), { fresh });
    const f = freshness?.brief(plan.subject.table);
    let note = null;
    if (!result.rows.length || (plan.chart === 'kpi' && (result.rows[0]?.m0 === null || result.rows[0]?.m0 === 0))) {
      const parts = ['No matching data.'];
      if (f?.dataFrom) parts.push(`This data covers ${pretty(f.dataFrom)} – ${pretty(f.dataTo)}.`);
      if (plan.pieces.some((p) => p.text === 'Active only')) parts.push('Only active records were counted: add "all" to include archived ones.');
      note = parts.join(' ');
    }
    return { ...plan, result, freshness: f, note };
  }

  return { interpret, answer, warm, parseTime, examples: () => EXAMPLE_QUESTIONS };
}

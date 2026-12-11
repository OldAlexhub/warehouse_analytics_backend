import { describeDataLayer } from './data-layer.js';

// Turns raw warehouse names into business-friendly labels, tags each table
// with a business domain, and classifies every column by the job it can do
// in a report (date, measure, dimension, key, flag).

export const DOMAINS = [
  { id: 'tolls', label: 'Tolls', keywords: ['toll', 'sunpass', 'fastrak', 'fastrack', 'ezpass', 'plaza', 'transponder'] },
  { id: 'vehicles', label: 'Vehicles', keywords: ['fleet', 'vehicle', 'vin', 'plate', 'unit', 'odometer', 'maintenance', 'inspection', 'liftlease'] },
  { id: 'providers', label: 'Providers', keywords: ['provider', 'vendor', 'contractor', 'company', 'carrier'] },
  { id: 'operators', label: 'Operators', keywords: ['operator', 'driver', 'employee', 'staff', 'eligibilit'] },
  { id: 'trips', label: 'Trips & Runs', keywords: ['trip', 'ride', 'booking', 'run', 'route', 'schedule', 'manifest', 'otp', 'dispatch'] },
  { id: 'performance', label: 'Performance', keywords: ['performance', 'kpi', 'bonus', 'fine', 'incident', 'compliance', 'productivity', 'complaint'] },
  { id: 'finance', label: 'Finance', keywords: ['invoice', 'payment', 'lease', 'expense', 'revenue', 'cost', 'payroll', 'statement', 'deduction', 'fuel', 'price'] },
  { id: 'uber', label: 'Uber', keywords: ['uber'] },
];

// Synonyms widen search: typing "driver" must also find "operator" tables.
export const SYNONYMS = {
  driver: ['operator'], drivers: ['operator'], operator: ['driver'],
  vehicle: ['fleet', 'unit'], vehicles: ['fleet'], car: ['vehicle', 'fleet'], van: ['vehicle', 'fleet'], bus: ['vehicle', 'fleet'], fleet: ['vehicle'],
  vendor: ['provider'], contractor: ['provider'], company: ['provider'], provider: ['vendor'],
  toll: ['sunpass', 'fastrak', 'fastrack', 'plaza'], tolls: ['toll', 'sunpass', 'fastrak'],
  money: ['amount', 'debit', 'credit', 'cost'], cost: ['amount', 'debit', 'expense'], spend: ['amount', 'debit'],
  tag: ['transponder'], plate: ['license', 'tag'], license: ['plate'],
  division: ['div'], div: ['division'], region: ['division'],
  lease: ['liftlease'], penalty: ['fine'], fines: ['fine'],
};

const LAYERS = ['bronze', 'silver', 'gold', 'staging', 'stg', 'raw', 'brz', 'slv', 'gld', 'dim', 'fact', 'fct', 'vw', 'v'];
const LAYER_LABEL = { bronze: 'Bronze', brz: 'Bronze', silver: 'Silver', slv: 'Silver', gold: 'Gold', gld: 'Gold', staging: 'Staging', stg: 'Staging', raw: 'Raw' };
const ACRONYMS = new Set(['id', 'vin', 'otp', 'kpi', 'ada', 'uuid', 'api', 'dwh', 'lh', 'utc', 'ytd', 'mtd', 'url', 'gps', 'eta', 'pto', 'il', 'tx', 'ca', 'fl', 'mi', 'oh', 'or', 'ga', 'pa', 'atx', 'ktx']);

export const SYSTEM_COLUMNS = new Set([
  'ingestion_date', 'ingested_at', 'master_loaded_at', 'created_at', 'updated_at', 'modified_at', 'loaded_at',
  'load_date', 'etl_date', 'etl_loaded_at', 'row_key', '_rescued_data', 'request_date', 'source_file', 'file_name',
  'batch_id', 'run_id', 'pipeline_run_id', 'hash', 'row_hash', 'record_hash', '_row_hash', '__v',
  'lakehouse_file_path', 'source_staging_table', 'endpoint_name', 'source_system', 'divisionimage', 'logo', 'hexcolorcode',
]);
const isSystemColumn = (name) => SYSTEM_COLUMNS.has(String(name).toLowerCase()) || /^unnamed_?\d+$/i.test(name);
export const INGESTION_COLUMNS = ['ingestion_date', 'ingested_at', 'master_loaded_at', 'loaded_at', 'load_date', 'request_date', 'created_at'];

export function splitWords(raw) {
  return String(raw)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export function titleCase(words) {
  return words.map((word) => {
    const lower = word.toLowerCase();
    if (ACRONYMS.has(lower)) return lower.toUpperCase();
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }).join(' ');
}

export function friendlyColumnName(name) {
  const words = splitWords(name);
  // "descrption" is a real source typo; keep labels readable.
  return titleCase(words.map((w) => (w.toLowerCase() === 'descrption' ? 'description' : w)));
}

/** Friendly table label plus its layer (bronze/silver/gold/view) and source system. */
export function describeTable({ schema, name, type }) {
  let words = splitWords(name).map((w) => w.toLowerCase());
  let layer = null;
  while (words.length > 1 && LAYERS.includes(words[0])) {
    const word = words.shift();
    if (LAYER_LABEL[word] && !layer) layer = LAYER_LABEL[word];
  }
  let source = null;
  const knownSources = ['orion', 'uber', 'sunpass', 'fastrak', 'vision', 'samsara', 'trapeze', 'quickbooks', 'adp'];
  if (words.length > 1 && knownSources.includes(words[0]) && words[0] !== 'sunpass' && words[0] !== 'fastrak') source = words.shift();
  if (!source && knownSources.includes(String(schema).toLowerCase())) source = String(schema).toLowerCase();
  const label = titleCase(words.map((w) => (w === 'lists' ? 'list' : w === 'fastrack' ? 'fastrak' : w)))
    .replace(/\bDiv (\d+)/g, 'Division $1');
  const dataLayer = describeDataLayer({ schema, name });
  return {
    label: source === 'orion' ? `Orion ${label.replace(/Operatorslist/i, 'Operator list').replace(/Fleetlist/i, 'Fleet list').replace(/Providerslists/i, 'Provider list').replace(/Providerperformance/i, 'Provider performance').replace(/Liftlease/i, 'Lift leases')}` : label || name,
    layer: dataLayer.stage || (dataLayer.basis === 'conflict' ? null : layer) || (type === 'VIEW' ? 'View' : null),
    dataLayer,
    source: source ? titleCase([source]) : null,
  };
}

export function tagDomains(text) {
  const haystack = String(text).toLowerCase();
  return DOMAINS.filter((domain) => domain.keywords.some((keyword) => haystack.includes(keyword))).map((domain) => domain.id);
}

const NUMERIC = /^(tinyint|smallint|int|bigint|decimal|numeric|float|real|money|smallmoney)$/;
const TEMPORAL = /^(date|datetime|datetime2|smalldatetime|datetimeoffset)$/;
const TEXT = /^(char|varchar|nchar|nvarchar|text|ntext)$/;

export function typeFamily(dataType) {
  const t = String(dataType).toLowerCase();
  if (t === 'bit') return 'boolean';
  if (NUMERIC.test(t)) return 'number';
  if (TEMPORAL.test(t)) return 'date';
  if (t === 'time') return 'time';
  if (TEXT.test(t)) return 'text';
  if (t === 'uniqueidentifier') return 'guid';
  return 'other';
}

/**
 * Role of a column in analysis:
 *  date      - a timeline axis (real date type, or text that holds dates)
 *  measure   - something you add up or average
 *  key       - an identifier used to look things up and join tables
 *  dimension - a category you group by
 *  flag      - yes/no
 *  text      - long free text
 */
export function classifyColumn(name, dataType, maxLength) {
  const n = String(name).toLowerCase();
  const family = typeFamily(dataType);
  const words = splitWords(name).map((w) => w.toLowerCase());
  const last = words[words.length - 1] || '';
  const system = isSystemColumn(name);
  const keyLike = ['id', 'uuid', 'guid', 'key', 'vin', 'number', 'no', 'code', 'plate', 'tag', 'pass'].includes(last)
    || /(^|_)(id|uuid)$/.test(n) || /[a-z]Id$/.test(name) || n === 'tollpass';
  const dateLike = ['date', 'at', 'timestamp', 'dt', 'datetime'].includes(last) || /date/.test(n)
    || /period_?(start|end)$/.test(n) || /^(start|end)_?(at|on)$/.test(n);
  const measureLike = ['amount', 'debit', 'credit', 'cost', 'price', 'rate', 'hours', 'miles', 'count', 'total', 'fee', 'fare',
    'balance', 'pct', 'percent', 'qty', 'quantity', 'trips', 'distance', 'duration', 'minutes', 'revenue', 'expense', 'bonus', 'fine', 'toll', 'tolls', 'gallons', 'value', 'score', 'odometer']
    .some((w) => words.includes(w)) || /amount|debit|credit|hours|refund/.test(n);
  const yearLike = ['year', 'month', 'quarter', 'week'].includes(last);

  let role;
  if (family === 'boolean' || /^(is|has|can|was)_?[a-z]/i.test(name) && family !== 'date' && !/\d/.test(name)) role = 'flag';
  else if (family === 'date') role = 'date';
  else if (family === 'number') role = keyLike && !measureLike ? 'key' : yearLike || /order$|^display|sort|rank|^zip/.test(n) ? 'dimension' : /lat|lng|lon|latitude|longitude/.test(n) ? 'dimension' : 'measure';
  else if (family === 'text' && dateLike && !keyLike) role = 'date';
  else if (family === 'text' && keyLike) role = 'key';
  else if (family === 'text' && measureLike && !/type|status|description|name|comment/.test(n)) role = 'measure';
  else if (family === 'text' && (maxLength === -1 || maxLength > 1000) && /comment|note|description|details|text|body|json|payload/.test(n)) role = 'text';
  else if (family === 'guid') role = 'key';
  else if (family === 'time') role = 'dimension';
  else role = 'dimension';

  return {
    role,
    family,
    system,
    // Text that must be converted before it can be summed or bucketed by date.
    needsCast: family === 'text' && (role === 'measure' || role === 'date'),
  };
}

export function normalizeKey(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

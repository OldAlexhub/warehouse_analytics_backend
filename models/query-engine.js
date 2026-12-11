import { quoteName } from './catalog.js';
import { splitWords } from './naming.js';
import { sourceInfo } from './data-layer.js';

// Compiles a JSON query spec into one parameterized, read-only T-SQL
// statement. Every table and column is looked up in the catalog (an
// allowlist); every value is bound as a parameter. Nothing user-typed is ever
// spliced into SQL text.
//
// Spec:
// {
//   table: 'db.schema.table',                          // alias t0
//   latest: { keys: ['id'], orderBy: 'ingestion_date' }, // optional: newest version of each record
//   joins: [{ table, type: 'left'|'inner', on: [{ left: 't0.col', right: 'col' }], latest? }], // aliases t1, t2...
//   columns: ['t0.col'],                               // raw rows (when no groupBy/measures)
//   groupBy: [{ field: 't0.col', bucket?: 'day'|'week'|'month'|'quarter'|'year' }],
//   measures: [{ field?: 't0.col', agg: 'count'|'sum'|'avg'|'min'|'max'|'countDistinct', label? }],
//   filters: [{ field: 't0.col', op: 'eq', value }],
//   sort: [{ field: 'g0'|'m0'|'t0.col', dir: 'asc'|'desc' }],
//   limit: 1000,
// }

const AGGS = new Set(['count', 'sum', 'avg', 'min', 'max', 'countDistinct']);
const BUCKETS = new Set(['day', 'week', 'month', 'quarter', 'year', 'dayOfWeek', 'hour']);
const OPS = new Set(['eq', 'neq', 'in', 'notIn', 'contains', 'notContains', 'startsWith', 'endsWith', 'gt', 'gte', 'lt', 'lte',
  'between', 'isNull', 'notNull', 'isTrue', 'isFalse', 'lastNDays', 'dateRange', 'isEmpty', 'notEmpty']);
const MAX_LIMIT = 50000;
const MAX_JOINS = 6;
const CURRENCY = /amount|debit|credit|cost|price|fee|fare|toll|bonus|fine|lease|revenue|expense|refund|payment|balance|rate|charge|deduction/i;
const PERCENT = /pct|percent|ratio/i;

export class QueryError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

export function compileQuery(spec, catalog) {
  if (!spec || typeof spec !== 'object') throw new QueryError('A query needs a table.');
  const params = [];
  const bind = (value) => { params.push(value); return `@p${params.length - 1}`; };

  // ---- tables -------------------------------------------------------------
  const tables = [];
  const base = catalog.get(spec.table);
  if (!base) throw new QueryError(`Unknown table "${spec.table}".`);
  tables.push({ alias: 't0', table: base, latest: spec.latest });
  const joins = Array.isArray(spec.joins) ? spec.joins : [];
  if (joins.length > MAX_JOINS) throw new QueryError(`At most ${MAX_JOINS} joined tables are supported.`);
  joins.forEach((join, index) => {
    const table = catalog.get(join.table);
    if (!table) throw new QueryError(`Unknown joined table "${join.table}".`);
    tables.push({ alias: `t${index + 1}`, table, latest: join.latest, join });
  });

  function resolve(ref) {
    const match = /^(t\d+)\.(.+)$/.exec(String(ref || ''));
    if (!match) throw new QueryError(`Field "${ref}" must look like t0.column_name.`);
    const entry = tables.find((t) => t.alias === match[1]);
    if (!entry) throw new QueryError(`Field "${ref}" refers to a table that is not in this query.`);
    const column = entry.table.columns.find((c) => c.name === match[2]);
    if (!column) throw new QueryError(`Column "${match[2]}" does not exist in ${entry.table.label}.`);
    return { alias: entry.alias, table: entry.table, column, sql: `${entry.alias}.${quoteName(column.name)}` };
  }

  function source(entry) {
    const { table, latest } = entry;
    if (!latest) return `${table.sqlName} ${entry.alias}`;
    const keys = (latest.keys || []).map((key) => {
      const column = table.columns.find((c) => c.name === key);
      if (!column) throw new QueryError(`Column "${key}" does not exist in ${table.label}.`);
      return quoteName(column.name);
    });
    const orderName = latest.orderBy || table.ingestionColumn;
    const order = table.columns.find((c) => c.name === orderName);
    if (!order) throw new QueryError(`${table.label} has no load-date column to pick the latest version.`);
    const partition = keys.length ? `PARTITION BY ${keys.join(', ')} ` : '';
    if (!keys.length) {
      // Latest load only: every row from the most recent load.
      return `(SELECT * FROM ${table.sqlName} WHERE ${quoteName(order.name)} = (SELECT MAX(${quoteName(order.name)}) FROM ${table.sqlName})) ${entry.alias}`;
    }
    return `(SELECT * FROM (SELECT *, ROW_NUMBER() OVER (${partition}ORDER BY ${quoteName(order.name)} DESC) AS __rn FROM ${table.sqlName}) v WHERE v.__rn = 1) ${entry.alias}`;
  }

  let from = source(tables[0]);
  for (const entry of tables.slice(1)) {
    const type = entry.join.type === 'inner' ? 'INNER JOIN' : 'LEFT JOIN';
    const on = (entry.join.on || []).map((pair) => {
      const left = resolve(pair.left);
      if (Number(left.alias.slice(1)) >= Number(entry.alias.slice(1))) throw new QueryError('A join can only refer to tables added before it.');
      const right = resolve(`${entry.alias}.${pair.right}`);
      if (left.column.family === right.column.family && left.column.family !== 'text') return `${left.sql} = ${right.sql}`;
      return `${joinExpr(left)} = ${joinExpr(right)}`;
    });
    if (!on.length) throw new QueryError(`Join to ${entry.table.label} needs at least one matching column.`);
    from += `\n  ${type} ${source(entry)} ON ${on.join(' AND ')}`;
  }

  // ---- select list -------------------------------------------------------
  const groupBy = Array.isArray(spec.groupBy) ? spec.groupBy : [];
  const measures = Array.isArray(spec.measures) ? spec.measures : [];
  const aggregate = groupBy.length > 0 || measures.length > 0;
  const select = [];
  const outColumns = [];
  const groupExprs = [];

  if (aggregate) {
    groupBy.forEach((g, index) => {
      const f = resolve(g.field);
      if (g.bucket && !BUCKETS.has(g.bucket)) throw new QueryError(`Unknown date grouping "${g.bucket}".`);
      const expr = g.bucket ? bucketExpr(f, g.bucket) : f.sql;
      const key = `g${index}`;
      select.push(`${expr} AS ${key}`);
      groupExprs.push(expr);
      outColumns.push({
        key, role: 'dimension', field: g.field, bucket: g.bucket || null,
        label: g.label || (g.bucket ? `${bucketLabel(g.bucket)} of ${f.column.label}` : f.column.label),
        kind: g.bucket && g.bucket !== 'dayOfWeek' && g.bucket !== 'hour' ? 'date' : !g.bucket && f.column.dataType === 'time' ? 'time' : kindOf(f.column),
      });
    });
    measures.forEach((m, index) => {
      if (!AGGS.has(m.agg)) throw new QueryError(`Unknown calculation "${m.agg}".`);
      const key = `m${index}`;
      let expr; let label; let format = 'number'; let source = null;
      if (!m.field) {
        if (m.agg !== 'count') throw new QueryError(`"${m.agg}" needs a column.`);
        expr = 'COUNT_BIG(*)';
        label = m.label || 'Rows';
      } else {
        const f = resolve(m.field);
        source = f.column;
        if (m.agg === 'count') expr = `COUNT_BIG(${f.sql})`;
        else if (m.agg === 'countDistinct') expr = `COUNT_BIG(DISTINCT ${f.sql})`;
        else if (m.agg === 'min' || m.agg === 'max') expr = `${m.agg.toUpperCase()}(${f.column.role === 'date' ? dateValue(f) : numericValue(f)})`;
        else expr = `${m.agg === 'sum' ? 'SUM' : 'AVG'}(${numericValue(f, m.agg === 'avg')})`;
        label = m.label || `${aggLabel(m.agg)} ${f.column.label}`;
        if (['sum', 'avg', 'min', 'max'].includes(m.agg) && f.column.role !== 'date') {
          format = CURRENCY.test(f.column.name) ? 'currency' : PERCENT.test(f.column.name) ? 'percent' : 'number';
        }
        if ((m.agg === 'min' || m.agg === 'max') && f.column.role === 'date') format = 'date';
      }
      select.push(`${expr} AS ${key}`);
      outColumns.push({ key, role: 'measure', field: m.field || null, agg: m.agg, label, kind: format === 'date' ? 'date' : 'number', format, column: source?.name || null });
    });
  } else {
    const fields = Array.isArray(spec.columns) && spec.columns.length
      ? spec.columns
      : base.columns.map((c) => `t0.${c.name}`);
    fields.forEach((ref, index) => {
      const f = resolve(ref);
      const key = `c${index}`;
      select.push(`${valueForOutput(f)} AS ${key}`);
      outColumns.push({
        key, role: f.column.role === 'measure' ? 'measure' : 'dimension', field: ref, label: f.column.label, kind: f.column.dataType === 'time' ? 'time' : kindOf(f.column),
        format: f.column.role === 'measure' && CURRENCY.test(f.column.name) ? 'currency' : undefined, column: f.column.name,
      });
    });
  }

  // ---- filters -------------------------------------------------------------
  const where = [];
  for (const filter of Array.isArray(spec.filters) ? spec.filters : []) {
    if (!filter || filter.disabled) continue;
    if (!OPS.has(filter.op)) throw new QueryError(`Unknown filter "${filter.op}".`);
    const f = resolve(filter.field);
    const clause = filterClause(f, filter, bind);
    if (clause) where.push(clause);
  }

  // ---- order & limit -------------------------------------------------------
  const limit = Math.max(1, Math.min(Number(spec.limit) || (aggregate ? 1000 : 200), MAX_LIMIT));
  const order = [];
  for (const s of Array.isArray(spec.sort) ? spec.sort : []) {
    const dir = s.dir === 'desc' ? 'DESC' : 'ASC';
    if (/^[gmc]\d+$/.test(s.field) && outColumns.some((c) => c.key === s.field)) order.push(`${s.field} ${dir}`);
    else if (!aggregate) order.push(`${resolve(s.field).sql} ${dir}`);
  }
  if (!order.length && aggregate) {
    const dateDim = outColumns.find((c) => c.role === 'dimension' && c.kind === 'date');
    if (dateDim) order.push(`${dateDim.key} ASC`);
    else if (outColumns.some((c) => c.role === 'measure')) order.push(`${outColumns.find((c) => c.role === 'measure').key} DESC`);
  }

  const lines = [`SELECT TOP (${limit + 1}) ${select.join(',\n       ')}`, `FROM ${from}`];
  if (where.length) lines.push(`WHERE ${where.join('\n  AND ')}`);
  if (aggregate && groupExprs.length) lines.push(`GROUP BY ${groupExprs.join(', ')}`);
  if (order.length) lines.push(`ORDER BY ${order.join(', ')}`);
  return { sql: lines.join('\n'), params, columns: outColumns, limit, aggregate };
}

/** Run a spec and shape the result for charts and tables. */
export async function runQuery(spec, { catalog, warehouse }) {
  const compiled = compileQuery(spec, catalog);
  const result = await warehouse.query(compiled.sql, compiled.params, { maxRows: compiled.limit + 1, timeoutMs: 120000 });
  const truncated = result.rows.length > compiled.limit;
  const rows = (truncated ? result.rows.slice(0, compiled.limit) : result.rows).map((row) => {
    const out = {};
    for (const column of compiled.columns) out[column.key] = normalizeValue(row[column.key], column);
    return out;
  });
  const sources = [...new Set([spec.table, ...(spec.joins || []).map((join) => join.table)])].map((id) => sourceInfo(catalog.get(id), id));
  return { columns: compiled.columns, rows, sources, truncated, elapsedMs: result.elapsedMs, sql: compiled.sql, params: compiled.params };
}

// ---- expression helpers ------------------------------------------------------

function joinExpr(f) {
  // Compare keys as trimmed text so int 42 matches varchar '42'. Text keys
  // in the warehouse often carry stray spaces.
  if (f.column.family === 'text') return `LTRIM(RTRIM(${f.sql}))`;
  if (f.column.family === 'number' || f.column.family === 'guid') return `CAST(${f.sql} AS varchar(100))`;
  return f.sql;
}

function dateValue(f) {
  return f.column.family === 'date' ? f.sql : `TRY_CONVERT(datetime2, ${f.sql})`;
}

function numericValue(f, forAverage = false) {
  if (f.column.family === 'number') return forAverage ? `CAST(${f.sql} AS float)` : f.sql;
  if (f.column.family === 'boolean') return `CAST(${f.sql} AS int)`;
  return `TRY_CAST(REPLACE(REPLACE(REPLACE(LTRIM(RTRIM(${f.sql})), '$', ''), ',', ''), ' ', '') AS decimal(38,4))`;
}

function valueForOutput(f) {
  if (f.column.family === 'other') return `CAST(${f.sql} AS nvarchar(4000))`;
  if (f.column.family === 'guid') return `CAST(${f.sql} AS varchar(36))`;
  return f.sql;
}

function bucketExpr(f, bucket) {
  const d = dateValue(f);
  switch (bucket) {
    case 'day': return `CONVERT(varchar(10), CAST(${d} AS date), 23)`;
    case 'week': return `CONVERT(varchar(10), DATEADD(day, -(DATEDIFF(day, '19000101', CAST(${d} AS date)) % 7), CAST(${d} AS date)), 23)`;
    case 'month': return `CONVERT(varchar(10), DATEFROMPARTS(YEAR(${d}), MONTH(${d}), 1), 23)`;
    case 'quarter': return `CONVERT(varchar(10), DATEFROMPARTS(YEAR(${d}), (DATEPART(quarter, ${d}) - 1) * 3 + 1, 1), 23)`;
    case 'year': return `CONVERT(varchar(10), DATEFROMPARTS(YEAR(${d}), 1, 1), 23)`;
    case 'dayOfWeek': return `CONCAT(DATEDIFF(day, '19000101', CAST(${d} AS date)) % 7 + 1, ' ', LEFT(DATENAME(weekday, ${d}), 3))`;
    case 'hour': return `DATEPART(hour, ${d})`;
    default: throw new QueryError(`Unknown date grouping "${bucket}".`);
  }
}

function filterClause(f, filter, bind) {
  const { op } = filter;
  const col = f.column;
  const isDate = col.role === 'date';
  const isNumber = col.family === 'number' || (col.role === 'measure' && col.needsCast);
  const left = isDate ? `CAST(${dateValue(f)} AS date)` : isNumber ? numericValue(f) : f.sql;
  const cast = (value) => {
    if (value === null || value === undefined || value === '') throw new QueryError(`The filter on ${col.label} needs a value.`);
    if (isDate) return `CAST(${bind(String(value).slice(0, 10))} AS date)`;
    if (isNumber) {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new QueryError(`${col.label} needs a number.`);
      return bind(n);
    }
    if (col.family === 'boolean') return bind(value === true || value === 'true' || value === 1 || value === '1' ? 1 : 0);
    return bind(String(value));
  };
  const like = (pattern) => `${textOf(f)} LIKE ${bind(pattern)} ESCAPE '\\'`;
  const esc = (value) => String(value).replace(/[\\%_[]/g, (ch) => `\\${ch}`);
  const list = () => {
    const values = (Array.isArray(filter.value) ? filter.value : [filter.value]).filter((v) => v !== undefined);
    if (!values.length) return null;
    if (values.length > 1000) throw new QueryError('A list filter can hold at most 1,000 values.');
    return values;
  };

  switch (op) {
    case 'eq': return filter.value === null ? `${f.sql} IS NULL` : `${left} = ${cast(filter.value)}`;
    case 'neq': return filter.value === null ? `${f.sql} IS NOT NULL` : `(${left} <> ${cast(filter.value)} OR ${f.sql} IS NULL)`;
    case 'in': {
      const values = list(); if (!values) return null;
      const nonNull = values.filter((v) => v !== null);
      const parts = [];
      if (nonNull.length) parts.push(`${left} IN (${nonNull.map(cast).join(', ')})`);
      if (nonNull.length < values.length) parts.push(`${f.sql} IS NULL`);
      return `(${parts.join(' OR ')})`;
    }
    case 'notIn': {
      const values = list(); if (!values) return null;
      const nonNull = values.filter((v) => v !== null);
      const parts = [];
      if (nonNull.length) parts.push(`(${left} NOT IN (${nonNull.map(cast).join(', ')}) OR ${f.sql} IS NULL)`);
      if (nonNull.length < values.length) parts.push(`${f.sql} IS NOT NULL`);
      return parts.join(' AND ');
    }
    case 'contains': return like(`%${esc(filter.value ?? '')}%`);
    case 'notContains': return `(NOT ${like(`%${esc(filter.value ?? '')}%`)} OR ${f.sql} IS NULL)`;
    case 'startsWith': return like(`${esc(filter.value ?? '')}%`);
    case 'endsWith': return like(`%${esc(filter.value ?? '')}`);
    case 'gt': return `${left} > ${cast(filter.value)}`;
    case 'gte': return `${left} >= ${cast(filter.value)}`;
    case 'lt': return `${left} < ${cast(filter.value)}`;
    case 'lte': return `${left} <= ${cast(filter.value)}`;
    case 'between':
    case 'dateRange': {
      const [from, to] = Array.isArray(filter.value) ? filter.value : [filter.value?.from, filter.value?.to];
      const parts = [];
      if (from !== undefined && from !== null && from !== '') parts.push(`${left} >= ${cast(from)}`);
      if (to !== undefined && to !== null && to !== '') parts.push(`${left} <= ${cast(to)}`);
      return parts.length ? parts.join(' AND ') : null;
    }
    case 'lastNDays': {
      const days = Math.max(1, Math.min(Number(filter.value) || 30, 36500));
      return `${left} >= DATEADD(day, -${bind(days)}, CAST(SYSUTCDATETIME() AS date))`;
    }
    case 'isNull': return `${f.sql} IS NULL`;
    case 'notNull': return `${f.sql} IS NOT NULL`;
    case 'isEmpty': return `(${f.sql} IS NULL OR LTRIM(RTRIM(${textOf(f)})) = '')`;
    case 'notEmpty': return `(${f.sql} IS NOT NULL AND LTRIM(RTRIM(${textOf(f)})) <> '')`;
    case 'isTrue': return `${f.sql} = 1`;
    case 'isFalse': return `(${f.sql} = 0 OR ${f.sql} IS NULL)`;
    default: throw new QueryError(`Unknown filter "${op}".`);
  }
}

function textOf(f) {
  return f.column.family === 'text' ? f.sql : `CAST(${f.sql} AS nvarchar(4000))`;
}

function kindOf(column) {
  if (column.role === 'date' && column.family === 'date') return 'date';
  if (column.family === 'number') return 'number';
  if (column.family === 'boolean') return 'boolean';
  if (column.role === 'date') return 'date';
  return 'text';
}

function normalizeValue(value, column) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    // SQL time values arrive as a date on 1 Jan 1970: send the clock time.
    if (column.kind === 'time') return value.toISOString().slice(11, 19);
    return column.bucket || column.kind === 'date' ? value.toISOString().replace('T00:00:00.000Z', '') : value.toISOString();
  }
  if (typeof value === 'bigint') return Number(value);
  if (Buffer.isBuffer?.(value)) return `0x${value.toString('hex').slice(0, 64)}`;
  if (column.role === 'measure' && typeof value === 'string' && column.format !== 'date' && column.agg) {
    const n = Number(value); return Number.isFinite(n) ? n : value;
  }
  return value;
}

export function aggLabel(agg) {
  return { count: 'Count of', countDistinct: 'Distinct', sum: 'Total', avg: 'Average', min: 'Lowest', max: 'Highest' }[agg] || agg;
}

export function bucketLabel(bucket) {
  return { day: 'Day', week: 'Week', month: 'Month', quarter: 'Quarter', year: 'Year', dayOfWeek: 'Weekday', hour: 'Hour' }[bucket] || bucket;
}

export const describeField = (name) => splitWords(name).join(' ');

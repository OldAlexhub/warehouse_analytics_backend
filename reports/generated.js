import { DOMAINS } from '../models/naming.js';

// Source overviews deliberately use counts and labeled averages. A schema
// cannot tell us whether an arbitrary numeric field is safe to add together.
export function sourceReports(tables) {
  return tables.filter((t) => !t.hidden && t.columns.some((c) => !c.system)).map((table) => {
    const fields = table.columns.filter((c) => !c.system);
    const date = fields.find((c) => c.name === table.primaryDate && c.role === 'date');
    const dimensions = fields.filter((c) => ['dimension', 'flag'].includes(c.role) && c.family !== 'number')
      .sort((a, b) => Number(/status|division|type|category|agency|state/i.test(b.name)) - Number(/status|division|type|category|agency|state/i.test(a.name))).slice(0, 2);
    const measures = fields.filter((c) => c.role === 'measure' && c.family === 'number' && !/id$|year|period|latitude|longitude/i.test(c.name)).slice(0, 2);
    const base = { table: table.id, ...(table.versionKeys && table.ingestionColumn ? { latest: { keys: table.versionKeys, orderBy: table.ingestionColumn } } : {}) };
    const filters = [
      ...(date ? [{ id: 'date', type: 'dateRange', label: date.label, table: table.id, column: date.name }] : []),
      ...dimensions.map((c, i) => ({ id: `category${i}`, type: 'select', label: c.label, table: table.id, column: c.name })),
    ];
    const bind = Object.fromEntries(filters.map((f) => [f.id, `t0.${f.column}`]));
    const count = { agg: 'count', label: 'Records' };
    const tiles = [
      { id: 'count', title: table.versionKeys ? 'Current records' : 'Records', type: 'kpi', size: 's', spec: { ...base, measures: [count] } },
      ...measures.map((c, i) => ({ id: `average${i}`, title: `Average ${c.label.toLowerCase()}`, type: 'kpi', size: 's', spec: { ...base, measures: [{ agg: 'avg', field: `t0.${c.name}`, label: `Average ${c.label}` }] } })),
      ...(date ? [{ id: 'trend', title: `Records by ${date.label.toLowerCase()} (monthly)`, type: 'area', size: 'l', spec: { ...base, groupBy: [{ field: `t0.${date.name}`, bucket: 'month' }], measures: [count], sort: [{ field: 'g0', dir: 'asc' }], limit: 5000 } }] : []),
      ...dimensions.map((c, i) => ({ id: `breakdown${i}`, title: `Top 15 ${c.label.toLowerCase()} by record count`, type: 'bar', size: 'm', spec: { ...base, groupBy: [{ field: `t0.${c.name}` }], measures: [count], sort: [{ field: 'm0', dir: 'desc' }], limit: 15 } })),
      { id: 'records', title: 'Record preview', type: 'table', size: 'l', spec: { ...base, columns: fields.slice(0, 12).map((c) => `t0.${c.name}`), ...(date ? { sort: [{ field: `t0.${date.name}`, dir: 'desc' }] } : {}), limit: 100 } },
    ].map((tile) => ({ ...tile, bind }));
    return {
      id: `source-${Buffer.from(table.id).toString('base64url')}`, title: `${table.label} overview`,
      category: DOMAINS.find((d) => d.id === table.primaryDomain)?.label || 'Other', icon: 'database',
      origin: 'generated', sourceLayer: table.layer,
      description: `Explore ${table.label.toLowerCase()}: record counts${date ? ', monthly activity' : ''}${dimensions.length ? ' and category breakdowns' : ''}.`,
      note: `${table.historicalWindow ? `Historical slice: the source view restricts ${table.historicalWindow.column} to ${table.historicalWindow.from} through ${table.historicalWindow.to}. This does not indicate that the underlying feed stopped updating. ` : ''}Automatically created from the connected source. Counts describe records; averages are not business KPIs. ${base.latest ? 'Only the newest version of each record is included.' : 'All source records are included; repeated snapshots may affect counts.'}`,
      tags: ['source overview', table.source || '', table.schema, ...table.domains], needs: {}, tables: [table.id], filters, tiles,
    };
  });
}

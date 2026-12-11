// Recognize only a simple SELECT * historical slice. Never remove arbitrary
// business predicates, joins, projections, or security filters from a view.
export function fixedWindowOf(definition, database) {
  if (typeof definition !== 'string') return null;
  const clean = definition.replace(/\[([\w]+)\]/g, '$1').trim();
  const match = clean.match(/^CREATE\s+(?:OR\s+ALTER\s+)?VIEW\s+[\w.]+\s+AS\s+SELECT\s+\*\s+FROM\s+([\w]+(?:\.[\w]+){1,2})\s+WHERE\s+(request_date|ingestion_date|ingested_at|loaded_at)\s+BETWEEN\s+'(\d{4}-\d{2}-\d{2})'\s+AND\s+'(\d{4}-\d{2}-\d{2})'\s*;?$/i);
  if (!match) return null;
  return { sourceId: match[1].split('.').length === 2 ? `${database}.${match[1]}` : match[1], column: match[2], from: match[3], to: match[4] };
}

export function currentSource(catalog, table) {
  if (!table?.historicalWindow) return table;
  const target = catalog.get(table.historicalWindow.sourceId);
  if (!target || target.hidden || target.historicalWindow) return table;
  // Only source-identical views can substitute their unrestricted source.
  const compatible = table.columns.every((c) => target.columns.some((other) => other.name === c.name && other.dataType === c.dataType));
  return compatible ? target : table;
}

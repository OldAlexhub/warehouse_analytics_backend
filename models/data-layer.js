const STAGES = { bronze: 'Bronze', brz: 'Bronze', silver: 'Silver', slv: 'Silver', gold: 'Gold', gld: 'Gold' };

/** Naming is evidence of intent, not proof that a pipeline or quality check ran. */
export function describeDataLayer(table) {
  const { schema, name } = table ?? {};
  const evidence = [];
  const stages = new Set();
  for (const [kind, value] of [['schema', schema], ['source name', name]]) {
    const words = String(value || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
    const matches = [...new Set(words.map((word) => Object.hasOwn(STAGES, word) ? STAGES[word] : null).filter(Boolean))];
    if (matches.length) {
      matches.forEach((stage) => stages.add(stage));
      evidence.push(`${kind} "${value}"`);
    }
  }
  if (stages.size > 1) return { stage: null, basis: 'conflict', detail: `Conflicting layer names in ${evidence.join(' and ')}. The layer needs confirmation.` };
  if (stages.size === 1) return { stage: [...stages][0], basis: 'name', detail: `Inferred from ${evidence.join(' and ')}. Pipeline completion and data quality have not been verified.` };
  return { stage: null, basis: 'unconfirmed', detail: 'No explicit Bronze, Silver or Gold naming was found. A SQL view, warehouse location or recent update does not establish a layer.' };
}

export function sourceInfo(table, id = table?.id) {
  return { id, label: table?.label || id, type: table?.type || null, layer: table?.layer || null, dataLayer: table?.dataLayer || describeDataLayer(table) };
}

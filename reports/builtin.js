// Ready-made reports. Each names the tables it needs by schema.name (any
// database, in order of preference) and refers to them as "$alias" in tile
// specs. A tile whose columns no longer exist is dropped (optional) or shown
// with a friendly message, so a warehouse change never breaks a whole report.
//
// Orion feeds keep every daily load; `latest` keeps the newest version of each
// record so counts are not inflated.

const latest = (key, orderBy = 'ingestion_date') => ({ keys: [key], orderBy });
const FLEET = { table: '$fleet', latest: latest('id') };
const OPS = { table: '$operators', latest: latest('id') };
const PROVIDERS = { table: '$providers', latest: latest('providerId') };
const PERF = { table: '$perf', latest: latest('id') };
const ACTIVE = { field: 't0.isArchived', op: 'isFalse' };
const providerJoin = { table: '$providers', type: 'left', on: [{ left: 't0.providerId', right: 'providerId' }], latest: latest('providerId') };

const sum = (field, label) => ({ field, agg: 'sum', ...(label ? { label } : {}) });
const count = (label) => ({ agg: 'count', ...(label ? { label } : {}) });
const distinct = (field, label) => ({ field, agg: 'countDistinct', label });
const desc = [{ field: 'm0', dir: 'desc' }];

export const BUILTIN_REPORTS = [
  // ───────────────────────────── Executive ─────────────────────────────
  {
    id: 'executive-summary',
    title: 'Executive Summary',
    category: 'Overview',
    icon: 'sparkle',
    featured: true,
    description: 'The headline numbers across tolls, fleet, providers and operators on one page.',
    tags: ['overview', 'kpi', 'summary', 'dashboard'],
    needs: { sunpass: ['api.vw_tolls_sunpass'], fleet: ['api.vw_orion_fleetlist'], providers: ['api.vw_orion_providerslists'], operators: ['api.vw_orion_operatorslist'], mileage: ['api.vw_brz_samsara_mileage_daily'], trips: ['samsara.silver_tolls_trip_history'] },
    tiles: [
      { id: 'toll', title: 'Toll spend', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [sum('t0.debit', 'Toll spend')] } },
      { id: 'veh', title: 'Active vehicles', type: 'kpi', size: 's', spec: { ...FLEET, measures: [count('Active vehicles')], filters: [ACTIVE] } },
      { id: 'prov', title: 'Active providers', type: 'kpi', size: 's', spec: { ...PROVIDERS, measures: [count('Active providers')], filters: [ACTIVE] } },
      { id: 'ops', title: 'Active operators', type: 'kpi', size: 's', spec: { ...OPS, measures: [count('Active operators')], filters: [ACTIVE] } },
      { id: 'tolltrend', title: 'Daily toll spend', type: 'area', size: 'l', spec: { table: '$sunpass', groupBy: [{ field: 't0.transaction_date', bucket: 'day' }], measures: [sum('t0.debit', 'Toll spend')] } },
      { id: 'tolldiv', title: 'Toll spend by division', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.division_id' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc } },
      { id: 'vehstatus', title: 'Active vehicles by status', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.status' }], measures: [count('Vehicles')], filters: [ACTIVE], sort: desc } },
      { id: 'miles', title: 'Miles driven per day', type: 'area', size: 'm', optional: true, spec: { table: '$mileage', groupBy: [{ field: 't0.reading_date', bucket: 'day' }], measures: [sum('t0.miles_driven', 'Miles')] } },
      { id: 'trips', title: 'Trips per day', type: 'column', size: 'm', optional: true, spec: { table: '$trips', groupBy: [{ field: 't0.start_time', bucket: 'day' }], measures: [count('Trips')] } },
    ],
  },

  // ─────────────────────────────── Tolls ───────────────────────────────
  {
    id: 'tolls-overview',
    title: 'Toll Spend Overview',
    category: 'Tolls',
    icon: 'toll',
    featured: true,
    description: 'SunPass toll spend across every division: totals, trend, divisions, providers, agencies and plazas.',
    tags: ['tolls', 'sunpass', 'spend', 'cost', 'division', 'provider', 'plaza', 'agency'],
    needs: { sunpass: ['api.vw_tolls_sunpass', 'silver.silver_tolls_sunpass'] },
    filters: [
      { id: 'date', type: 'dateRange', label: 'Transaction date', table: '$sunpass', column: 'transaction_date' },
      { id: 'division', type: 'select', label: 'Division', table: '$sunpass', column: 'division_id' },
      { id: 'provider', type: 'select', label: 'Provider', table: '$sunpass', column: 'provider' },
    ],
    tiles: [
      { id: 'spend', title: 'Toll spend', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [sum('t0.debit', 'Toll spend')] }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'tx', title: 'Transactions', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [count('Transactions')] }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'veh', title: 'Vehicles with tolls', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [distinct('t0.unit_id', 'Vehicles')] }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'avg', title: 'Average toll', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [{ field: 't0.debit', agg: 'avg', label: 'Average toll' }] }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'trend', title: 'Toll spend per day', type: 'area', size: 'l', spec: { table: '$sunpass', groupBy: [{ field: 't0.transaction_date', bucket: 'day' }], measures: [sum('t0.debit', 'Toll spend')] }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'div', title: 'Toll spend by division', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.division_id' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'prov', title: 'Top 15 providers by toll spend', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.provider' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc, limit: 15 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'agency', title: 'Toll spend by toll agency', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.agency_name' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc, limit: 15 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'plaza', title: 'Top 15 toll plazas', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.description_plaza' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc, limit: 15 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'list', title: 'Latest toll transactions', type: 'table', size: 'l', spec: { table: '$sunpass', columns: ['t0.transaction_date', 't0.transaction_time', 't0.division_id', 't0.provider', 't0.unit_id', 't0.plate', 't0.driver', 't0.agency_name', 't0.description_plaza', 't0.debit'], sort: [{ field: 't0.transaction_date', dir: 'desc' }, { field: 't0.transaction_time', dir: 'desc' }], limit: 200 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
    ],
  },
  {
    id: 'tolls-by-vehicle-driver',
    title: 'Tolls by Vehicle & Driver',
    category: 'Tolls',
    icon: 'truck',
    description: 'Which vehicles and drivers run up toll charges, with a per-vehicle summary you can export.',
    tags: ['tolls', 'vehicle', 'unit', 'driver', 'plate', 'chargeback'],
    needs: { sunpass: ['api.vw_tolls_sunpass', 'silver.silver_tolls_sunpass'] },
    filters: [
      { id: 'date', type: 'dateRange', label: 'Transaction date', table: '$sunpass', column: 'transaction_date' },
      { id: 'division', type: 'select', label: 'Division', table: '$sunpass', column: 'division_id' },
      { id: 'provider', type: 'select', label: 'Provider', table: '$sunpass', column: 'provider' },
    ],
    tiles: [
      { id: 'veh', title: 'Top 20 vehicles by toll spend', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.unit_id', label: 'Unit' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc, limit: 20 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'drv', title: 'Top 20 drivers by toll spend', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.driver' }], measures: [sum('t0.debit', 'Toll spend')], filters: [{ field: 't0.driver', op: 'notEmpty' }], sort: desc, limit: 20 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'daily', title: 'Daily toll spend by division', type: 'stacked', size: 'l', spec: { table: '$sunpass', groupBy: [{ field: 't0.transaction_date', bucket: 'day' }, { field: 't0.division_id' }], measures: [sum('t0.debit', 'Toll spend')], limit: 3000 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'vehsum', title: 'Toll summary per vehicle', type: 'table', size: 'l', spec: { table: '$sunpass', groupBy: [{ field: 't0.unit_id', label: 'Unit' }, { field: 't0.plate', label: 'Plate' }, { field: 't0.provider', label: 'Provider' }, { field: 't0.division_id', label: 'Division' }], measures: [sum('t0.debit', 'Toll spend'), count('Transactions'), { field: 't0.transaction_date', agg: 'max', label: 'Last toll' }], sort: desc, limit: 1000 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
      { id: 'drvsum', title: 'Toll summary per driver', type: 'table', size: 'l', spec: { table: '$sunpass', groupBy: [{ field: 't0.driver', label: 'Driver' }, { field: 't0.provider', label: 'Provider' }], measures: [sum('t0.debit', 'Toll spend'), count('Transactions'), distinct('t0.unit_id', 'Vehicles used')], filters: [{ field: 't0.driver', op: 'notEmpty' }], sort: desc, limit: 1000 }, bind: { date: 't0.transaction_date', division: 't0.division_id', provider: 't0.provider' } },
    ],
  },
  {
    id: 'tolls-exceptions',
    title: 'Toll Matching & Exceptions',
    category: 'Tolls',
    icon: 'alert',
    description: 'Tolls that need a look: not matched to a fleet vehicle, outside the driver’s shift, on Big Star vehicles, or with no provider.',
    tags: ['tolls', 'audit', 'exceptions', 'unmatched', 'shift', 'review'],
    needs: { sunpass: ['api.vw_tolls_sunpass', 'silver.silver_tolls_sunpass'] },
    filters: [
      { id: 'date', type: 'dateRange', label: 'Transaction date', table: '$sunpass', column: 'transaction_date' },
      { id: 'division', type: 'select', label: 'Division', table: '$sunpass', column: 'division_id' },
    ],
    tiles: [
      { id: 'nomatch', title: 'Not matched to a fleet vehicle', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [count('Transactions')], filters: [{ field: 't0.fleet_match_status', op: 'eq', value: 'NO_FLEET_MATCH' }] }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'outside', title: 'Outside the driver’s shift', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [sum('t0.debit', 'Toll spend')], filters: [{ field: 't0.is_within_start_end_time', op: 'eq', value: 'No' }] }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'bigstar', title: 'On Big Star vehicles', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [sum('t0.debit', 'Toll spend')], filters: [{ field: 't0.is_bigstar', op: 'eq', value: 'Yes' }] }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'noprov', title: 'No provider assigned', type: 'kpi', size: 's', spec: { table: '$sunpass', measures: [sum('t0.debit', 'Toll spend')], filters: [{ field: 't0.provider', op: 'isEmpty' }] }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'shift', title: 'Within vs outside shift, by division', type: 'stacked', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.division_id' }, { field: 't0.is_within_start_end_time', label: 'Within shift' }], measures: [count('Transactions')] }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'source', title: 'How the provider was assigned', type: 'bar', size: 'm', spec: { table: '$sunpass', groupBy: [{ field: 't0.provider_source', label: 'Assigned from' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'unmatched', title: 'Unmatched transactions', type: 'table', size: 'l', spec: { table: '$sunpass', columns: ['t0.transaction_date', 't0.transaction_time', 't0.division_id', 't0.transponder_license_plate', 't0.agency_name', 't0.description_plaza', 't0.debit', 't0.fleet_match_status'], filters: [{ field: 't0.fleet_match_status', op: 'neq', value: 'MATCHED' }], sort: [{ field: 't0.transaction_date', dir: 'desc' }], limit: 500 }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
      { id: 'outlist', title: 'Tolls outside the driver’s shift', type: 'table', size: 'l', spec: { table: '$sunpass', columns: ['t0.transaction_date', 't0.transaction_time', 't0.division_id', 't0.provider', 't0.unit_id', 't0.driver', 't0.start_time', 't0.end_time', 't0.description_plaza', 't0.debit'], filters: [{ field: 't0.is_within_start_end_time', op: 'eq', value: 'No' }, { field: 't0.driver', op: 'notEmpty' }], sort: [{ field: 't0.transaction_date', dir: 'desc' }], limit: 500 }, bind: { date: 't0.transaction_date', division: 't0.division_id' } },
    ],
  },
  {
    id: 'tolls-fastrak',
    title: 'FasTrak Tolls (California)',
    category: 'Tolls',
    icon: 'toll',
    description: 'FasTrak bridge and express-lane tolls for Division 5, by vehicle and plaza.',
    tags: ['tolls', 'fastrak', 'california', 'division 5', 'bridge'],
    needs: { fastrak: ['api.vw_div5_tolls_fastrack', 'silver.div5_silver_tolls_fastrack'] },
    filters: [{ id: 'date', type: 'dateRange', label: 'Transaction date', table: '$fastrak', column: 'transaction_date' }],
    tiles: [
      { id: 'spend', title: 'Toll spend', type: 'kpi', size: 's', spec: { table: '$fastrak', measures: [sum('t0.debit', 'Toll spend')] }, bind: { date: 't0.transaction_date' } },
      { id: 'tx', title: 'Transactions', type: 'kpi', size: 's', spec: { table: '$fastrak', measures: [count('Transactions')] }, bind: { date: 't0.transaction_date' } },
      { id: 'veh', title: 'Vehicles', type: 'kpi', size: 's', spec: { table: '$fastrak', measures: [distinct('t0.unit_id', 'Vehicles')] }, bind: { date: 't0.transaction_date' } },
      { id: 'bal', title: 'Latest account balance', type: 'kpi', size: 's', spec: { table: '$fastrak', measures: [{ field: 't0.balance', agg: 'min', label: 'Lowest balance' }] }, bind: { date: 't0.transaction_date' } },
      { id: 'plaza', title: 'Toll spend by exit plaza', type: 'bar', size: 'm', spec: { table: '$fastrak', groupBy: [{ field: 't0.exit_plaza' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc }, bind: { date: 't0.transaction_date' } },
      { id: 'unit', title: 'Toll spend by vehicle', type: 'bar', size: 'm', spec: { table: '$fastrak', groupBy: [{ field: 't0.unit_id', label: 'Unit' }], measures: [sum('t0.debit', 'Toll spend')], sort: desc }, bind: { date: 't0.transaction_date' } },
      { id: 'list', title: 'FasTrak transactions', type: 'table', size: 'l', spec: { table: '$fastrak', columns: ['t0.transaction_date', 't0.transaction_time', 't0.unit_id', 't0.plate', 't0.provider', 't0.entry_plaza', 't0.exit_plaza', 't0.debit', 't0.balance'], sort: [{ field: 't0.transaction_date', dir: 'desc' }], limit: 500 }, bind: { date: 't0.transaction_date' } },
    ],
  },
  {
    id: 'tolls-uber-refunds',
    title: 'Uber Toll Refunds',
    category: 'Tolls',
    icon: 'toll',
    description: 'Toll refunds paid to Uber drivers in Chicago, Dallas and Philadelphia, by driver.',
    tags: ['tolls', 'uber', 'refund', 'driver', 'chicago', 'dallas', 'philadelphia'],
    needs: { uber2: ['api.vw_brz_div2_tolls'], uber3: ['api.vw_brz_div3_tolls'], uber12: ['api.vw_brz_div12_tolls'] },
    tiles: [
      { id: 'k2', title: 'Chicago (Division 2)', type: 'kpi', size: 's', optional: true, spec: { table: '$uber2', measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')] } },
      { id: 'k3', title: 'Dallas (Division 3)', type: 'kpi', size: 's', optional: true, spec: { table: '$uber3', measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')] } },
      { id: 'k12', title: 'Philadelphia (Division 12)', type: 'kpi', size: 's', optional: true, spec: { table: '$uber12', measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')] } },
      { id: 't2', title: 'Chicago drivers', type: 'table', size: 'l', optional: true, spec: { table: '$uber2', groupBy: [{ field: 't0.driver_first_name', label: 'First name' }, { field: 't0.driver_last_name', label: 'Last name' }, { field: 't0.period_start', label: 'Period start' }], measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')], filters: [{ field: 't0.refunds_expenses_refunds_toll', op: 'gt', value: 0 }], sort: desc, limit: 500 } },
      { id: 't3', title: 'Dallas drivers', type: 'table', size: 'l', optional: true, spec: { table: '$uber3', groupBy: [{ field: 't0.driver_first_name', label: 'First name' }, { field: 't0.driver_last_name', label: 'Last name' }, { field: 't0.period_start', label: 'Period start' }], measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')], filters: [{ field: 't0.refunds_expenses_refunds_toll', op: 'gt', value: 0 }], sort: desc, limit: 500 } },
      { id: 't12', title: 'Philadelphia drivers', type: 'table', size: 'l', optional: true, spec: { table: '$uber12', groupBy: [{ field: 't0.driver_first_name', label: 'First name' }, { field: 't0.driver_last_name', label: 'Last name' }, { field: 't0.period_start', label: 'Period start' }], measures: [sum('t0.refunds_expenses_refunds_toll', 'Toll refunds')], filters: [{ field: 't0.refunds_expenses_refunds_toll', op: 'gt', value: 0 }], sort: desc, limit: 500 } },
    ],
  },

  // ────────────────────────────── Vehicles ─────────────────────────────
  {
    id: 'fleet-overview',
    title: 'Fleet Overview',
    category: 'Vehicles',
    icon: 'truck',
    featured: true,
    description: 'Every active vehicle in Orion: status, division, provider, age, lender, insurance and lease value.',
    tags: ['vehicles', 'fleet', 'units', 'status', 'lease', 'lender', 'insurance', 'orion'],
    needs: { fleet: ['api.vw_orion_fleetlist'] },
    filters: [
      { id: 'division', type: 'select', label: 'Division', table: '$fleet', column: 'divisionID' },
      { id: 'status', type: 'select', label: 'Status', table: '$fleet', column: 'status' },
    ],
    tiles: [
      { id: 'active', title: 'Active vehicles', type: 'kpi', size: 's', spec: { ...FLEET, measures: [count('Vehicles')], filters: [ACTIVE] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'inservice', title: 'In service', type: 'kpi', size: 's', spec: { ...FLEET, measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.status', op: 'eq', value: 'IN-SERVICE' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'notin', title: 'Not in service', type: 'kpi', size: 's', spec: { ...FLEET, measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.status', op: 'neq', value: 'IN-SERVICE' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'lease', title: 'Lease value (active)', type: 'kpi', size: 's', spec: { ...FLEET, measures: [sum('t0.leaseAmount', 'Lease amount')], filters: [ACTIVE] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'status', title: 'Vehicles by status', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.status' }], measures: [count('Vehicles')], filters: [ACTIVE], sort: desc }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'division', title: 'Vehicles by division', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.divisionID', label: 'Division' }], measures: [count('Vehicles')], filters: [ACTIVE], sort: desc }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'provider', title: 'Top 20 providers by vehicles', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.provider' }], measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.provider', op: 'notEmpty' }], sort: desc, limit: 20 }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'year', title: 'Vehicles by model year', type: 'column', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.year', label: 'Model year' }], measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.year', op: 'notEmpty' }], sort: [{ field: 'g0', dir: 'asc' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'lender', title: 'Vehicles by lender', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.lendor', label: 'Lender' }], measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.lendor', op: 'notEmpty' }], sort: desc, limit: 15 }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'insurance', title: 'Vehicles by insurer', type: 'bar', size: 'm', spec: { ...FLEET, groupBy: [{ field: 't0.insurance', label: 'Insurer' }], measures: [count('Vehicles')], filters: [ACTIVE, { field: 't0.insurance', op: 'notEmpty' }], sort: desc, limit: 15 }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'list', title: 'Vehicle list', type: 'table', size: 'l', spec: { ...FLEET, columns: ['t0.unitID', 't0.plate', 't0.vin', 't0.year', 't0.make', 't0.model', 't0.status', 't0.divisionID', 't0.provider', 't0.operatorA', 't0.lendor', 't0.leaseAmount', 't0.tollPass'], filters: [ACTIVE], sort: [{ field: 't0.unitID', dir: 'asc' }], limit: 2000 }, bind: { division: 't0.divisionID', status: 't0.status' } },
    ],
  },
  {
    id: 'vehicle-mileage',
    title: 'Vehicle Mileage',
    category: 'Vehicles',
    icon: 'gauge',
    description: 'Daily miles driven per vehicle from Samsara telematics: totals, trend and the busiest vehicles.',
    tags: ['vehicles', 'mileage', 'miles', 'samsara', 'odometer', 'utilization'],
    needs: { mileage: ['api.vw_brz_samsara_mileage_daily'] },
    filters: [{ id: 'date', type: 'dateRange', label: 'Reading date', table: '$mileage', column: 'reading_date' }],
    tiles: [
      { id: 'miles', title: 'Miles driven', type: 'kpi', size: 's', spec: { table: '$mileage', measures: [sum('t0.miles_driven', 'Miles')] }, bind: { date: 't0.reading_date' } },
      { id: 'veh', title: 'Vehicles reporting', type: 'kpi', size: 's', spec: { table: '$mileage', measures: [distinct('t0.vehicle_id', 'Vehicles')] }, bind: { date: 't0.reading_date' } },
      { id: 'avg', title: 'Average miles per vehicle-day', type: 'kpi', size: 's', spec: { table: '$mileage', measures: [{ field: 't0.miles_driven', agg: 'avg', label: 'Miles per day' }], filters: [{ field: 't0.miles_driven', op: 'gt', value: 0 }] }, bind: { date: 't0.reading_date' } },
      { id: 'days', title: 'Vehicle-days with driving', type: 'kpi', size: 's', spec: { table: '$mileage', measures: [count('Vehicle-days')], filters: [{ field: 't0.miles_driven', op: 'gt', value: 0 }] }, bind: { date: 't0.reading_date' } },
      { id: 'trend', title: 'Miles driven per day', type: 'area', size: 'l', spec: { table: '$mileage', groupBy: [{ field: 't0.reading_date', bucket: 'day' }], measures: [sum('t0.miles_driven', 'Miles')] }, bind: { date: 't0.reading_date' } },
      { id: 'top', title: 'Top 20 vehicles by miles', type: 'bar', size: 'm', spec: { table: '$mileage', groupBy: [{ field: 't0.vehicle_name', label: 'Vehicle' }], measures: [sum('t0.miles_driven', 'Miles')], sort: desc, limit: 20 }, bind: { date: 't0.reading_date' } },
      { id: 'low', title: 'Least-driven vehicles', type: 'bar', size: 'm', spec: { table: '$mileage', groupBy: [{ field: 't0.vehicle_name', label: 'Vehicle' }], measures: [sum('t0.miles_driven', 'Miles')], sort: [{ field: 'm0', dir: 'asc' }], limit: 20 }, bind: { date: 't0.reading_date' } },
      { id: 'list', title: 'Miles per vehicle', type: 'table', size: 'l', spec: { table: '$mileage', groupBy: [{ field: 't0.vehicle_name', label: 'Vehicle' }, { field: 't0.vin', label: 'VIN' }], measures: [sum('t0.miles_driven', 'Miles'), count('Days reported'), { field: 't0.reading_date', agg: 'max', label: 'Last reading' }], sort: desc, limit: 2000 }, bind: { date: 't0.reading_date' } },
    ],
  },
  {
    id: 'trips-utilization',
    title: 'Trips & Driving Activity',
    category: 'Vehicles',
    icon: 'route',
    description: 'Samsara trip history: trips, miles and drive time per day, per vehicle and per driver.',
    tags: ['trips', 'driving', 'samsara', 'drivers', 'vehicles', 'utilization', 'miles', 'operators'],
    needs: { trips: ['samsara.silver_tolls_trip_history'] },
    filters: [{ id: 'date', type: 'dateRange', label: 'Trip date', table: '$trips', column: 'start_time' }],
    tiles: [
      { id: 'trips', title: 'Trips', type: 'kpi', size: 's', spec: { table: '$trips', measures: [count('Trips')] }, bind: { date: 't0.start_time' } },
      { id: 'miles', title: 'Miles driven', type: 'kpi', size: 's', spec: { table: '$trips', measures: [sum('t0.trip_distance_mi', 'Miles')] }, bind: { date: 't0.start_time' } },
      { id: 'mins', title: 'Drive time (minutes)', type: 'kpi', size: 's', spec: { table: '$trips', measures: [sum('t0.duration_minutes', 'Minutes')] }, bind: { date: 't0.start_time' } },
      { id: 'drivers', title: 'Drivers', type: 'kpi', size: 's', spec: { table: '$trips', measures: [distinct('t0.driver', 'Drivers')] }, bind: { date: 't0.start_time' } },
      { id: 'trend', title: 'Trips per day', type: 'column', size: 'l', spec: { table: '$trips', groupBy: [{ field: 't0.start_time', bucket: 'day' }], measures: [count('Trips')] }, bind: { date: 't0.start_time' } },
      { id: 'hour', title: 'Trips by hour of day', type: 'column', size: 'm', spec: { table: '$trips', groupBy: [{ field: 't0.start_time', bucket: 'hour', label: 'Hour' }], measures: [count('Trips')], sort: [{ field: 'g0', dir: 'asc' }] }, bind: { date: 't0.start_time' } },
      { id: 'drv', title: 'Top 20 drivers by miles', type: 'bar', size: 'm', spec: { table: '$trips', groupBy: [{ field: 't0.driver' }], measures: [sum('t0.trip_distance_mi', 'Miles')], filters: [{ field: 't0.driver', op: 'notEmpty' }], sort: desc, limit: 20 }, bind: { date: 't0.start_time' } },
      { id: 'asset', title: 'Top 20 vehicles by trips', type: 'bar', size: 'm', spec: { table: '$trips', groupBy: [{ field: 't0.asset', label: 'Vehicle' }], measures: [count('Trips')], sort: desc, limit: 20 }, bind: { date: 't0.start_time' } },
      { id: 'drvsum', title: 'Driver activity', type: 'table', size: 'l', spec: { table: '$trips', groupBy: [{ field: 't0.driver', label: 'Driver' }], measures: [count('Trips'), sum('t0.trip_distance_mi', 'Miles'), sum('t0.duration_minutes', 'Minutes'), distinct('t0.asset', 'Vehicles')], filters: [{ field: 't0.driver', op: 'notEmpty' }], sort: desc, limit: 2000 }, bind: { date: 't0.start_time' } },
    ],
  },

  // ───────────────────────────── Providers ─────────────────────────────
  {
    id: 'provider-directory',
    title: 'Provider Directory & Status',
    category: 'Providers',
    icon: 'building',
    featured: true,
    description: 'All providers in Orion with their status, stage, division, manager contacts and lease rate.',
    tags: ['providers', 'partners', 'vendors', 'status', 'stage', 'contacts', 'directory', 'orion'],
    needs: { providers: ['api.vw_orion_providerslists'] },
    filters: [
      { id: 'division', type: 'select', label: 'Division', table: '$providers', column: 'divisionName' },
      { id: 'status', type: 'select', label: 'Status', table: '$providers', column: 'status' },
    ],
    tiles: [
      { id: 'active', title: 'Active providers', type: 'kpi', size: 's', spec: { ...PROVIDERS, measures: [count('Providers')], filters: [ACTIVE] }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'inservice', title: 'In service', type: 'kpi', size: 's', spec: { ...PROVIDERS, measures: [count('Providers')], filters: [{ field: 't0.status', op: 'eq', value: 'IN-SERVICE' }] }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'licensing', title: 'In licensing', type: 'kpi', size: 's', spec: { ...PROVIDERS, measures: [count('Providers')], filters: [{ field: 't0.status', op: 'eq', value: 'LICENSING' }] }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'rate', title: 'Average lease rate', type: 'kpi', size: 's', spec: { ...PROVIDERS, measures: [{ field: 't0.leaseRate', agg: 'avg', label: 'Lease rate' }], filters: [ACTIVE, { field: 't0.leaseRate', op: 'gt', value: 0 }] }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'status', title: 'Providers by status', type: 'bar', size: 'm', spec: { ...PROVIDERS, groupBy: [{ field: 't0.status' }], measures: [count('Providers')], sort: desc }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'division', title: 'Active providers by division', type: 'bar', size: 'm', spec: { ...PROVIDERS, groupBy: [{ field: 't0.divisionName', label: 'Division' }], measures: [count('Providers')], filters: [ACTIVE], sort: desc }, bind: { division: 't0.divisionName', status: 't0.status' } },
      { id: 'list', title: 'Provider directory', type: 'table', size: 'l', spec: { ...PROVIDERS, columns: ['t0.providerName', 't0.businessName', 't0.divisionName', 't0.status', 't0.stage', 't0.managerName', 't0.managerEmail', 't0.managerMobile', 't0.leaseRate', 't0.city', 't0.state'], sort: [{ field: 't0.providerName', dir: 'asc' }], limit: 2000 }, bind: { division: 't0.divisionName', status: 't0.status' } },
    ],
  },
  {
    id: 'provider-performance',
    title: 'Provider Performance: Fines & Bonuses',
    category: 'Providers',
    icon: 'star',
    featured: true,
    description: 'Safety, quality and contract events per provider, with fines, bonuses and star ratings.',
    tags: ['providers', 'performance', 'fines', 'bonuses', 'violations', 'safety', 'quality', 'rating'],
    needs: { perf: ['api.vw_orion_providerperformance'], providers: ['api.vw_orion_providerslists'] },
    filters: [
      { id: 'date', type: 'dateRange', label: 'Event date', table: '$perf', column: 'date' },
      { id: 'type', type: 'select', label: 'Event type', table: '$perf', column: 'performanceType' },
    ],
    tiles: [
      { id: 'fines', title: 'Fines', type: 'kpi', size: 's', spec: { ...PERF, measures: [sum('t0.fineAmount', 'Fines')], filters: [ACTIVE] }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'bonus', title: 'Bonuses', type: 'kpi', size: 's', spec: { ...PERF, measures: [sum('t0.bonusAmount', 'Bonuses')], filters: [ACTIVE] }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'events', title: 'Events', type: 'kpi', size: 's', spec: { ...PERF, measures: [count('Events')], filters: [ACTIVE] }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'stars', title: 'Average star rating', type: 'kpi', size: 's', spec: { ...PERF, measures: [{ field: 't0.starRating', agg: 'avg', label: 'Stars' }], filters: [ACTIVE] }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'type', title: 'Events by type', type: 'bar', size: 'm', spec: { ...PERF, groupBy: [{ field: 't0.performanceType', label: 'Event type' }], measures: [count('Events')], filters: [ACTIVE], sort: desc }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'week', title: 'Events per week', type: 'stacked', size: 'm', spec: { ...PERF, groupBy: [{ field: 't0.date', bucket: 'week' }, { field: 't0.performanceType', label: 'Event type' }], measures: [count('Events')], filters: [ACTIVE] }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'finesby', title: 'Fines by provider', type: 'bar', size: 'm', spec: { ...PERF, joins: [providerJoin], groupBy: [{ field: 't1.providerName', label: 'Provider' }], measures: [sum('t0.fineAmount', 'Fines')], filters: [ACTIVE, { field: 't0.fineAmount', op: 'gt', value: 0 }], sort: desc, limit: 15 }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'bonusby', title: 'Bonuses by provider', type: 'bar', size: 'm', spec: { ...PERF, joins: [providerJoin], groupBy: [{ field: 't1.providerName', label: 'Provider' }], measures: [sum('t0.bonusAmount', 'Bonuses')], filters: [ACTIVE, { field: 't0.bonusAmount', op: 'gt', value: 0 }], sort: desc, limit: 15 }, bind: { date: 't0.date', type: 't0.performanceType' } },
      { id: 'list', title: 'Event log', type: 'table', size: 'l', spec: { ...PERF, joins: [providerJoin], columns: ['t0.date', 't1.providerName', 't0.performanceType', 't0.fineType', 't0.fineAmount', 't0.bonusType', 't0.bonusAmount', 't0.starRating', 't0.reviewerType', 't0.commentText'], filters: [ACTIVE], sort: [{ field: 't0.date', dir: 'desc' }], limit: 1000 }, bind: { date: 't0.date', type: 't0.performanceType' } },
    ],
  },
  {
    id: 'lift-leases',
    title: 'Lift Leases',
    category: 'Providers',
    icon: 'key',
    description: 'Wheelchair-lift vehicle leases by provider: vehicles leased, lease amounts and start dates.',
    tags: ['providers', 'lease', 'lift', 'liftlease', 'vehicles', 'finance'],
    needs: { lease: ['api.vw_orion_liftlease'] },
    tiles: [
      { id: 'n', title: 'Providers with a lift lease', type: 'kpi', size: 's', spec: { table: '$lease', latest: latest('providerId'), measures: [count('Providers')] } },
      { id: 'veh', title: 'Vehicles leased', type: 'kpi', size: 's', spec: { table: '$lease', latest: latest('providerId'), measures: [sum('t0.liftleaseVehicleCount', 'Vehicles')] } },
      { id: 'amt', title: 'Total lease amount', type: 'kpi', size: 's', spec: { table: '$lease', latest: latest('providerId'), measures: [sum('t0.leaseAmount', 'Lease amount')] } },
      { id: 'div', title: 'Lease amount by division', type: 'bar', size: 'm', spec: { table: '$lease', latest: latest('providerId'), groupBy: [{ field: 't0.divisionID', label: 'Division' }], measures: [sum('t0.leaseAmount', 'Lease amount')], sort: desc } },
      { id: 'start', title: 'Leases started per month', type: 'column', size: 'm', spec: { table: '$lease', latest: latest('providerId'), groupBy: [{ field: 't0.leaseStartDate', bucket: 'month' }], measures: [count('Leases')] } },
      { id: 'list', title: 'Lift leases', type: 'table', size: 'l', spec: { table: '$lease', latest: latest('providerId'), columns: ['t0.providerName', 't0.divisionID', 't0.liftleaseVehicleCount', 't0.leaseAmount', 't0.leaseStartDate', 't0.leaseEndDate'], sort: [{ field: 't0.leaseAmount', dir: 'desc' }], limit: 1000 } },
    ],
  },

  // ───────────────────────────── Operators ─────────────────────────────
  {
    id: 'operator-roster',
    title: 'Operator Roster',
    category: 'Operators',
    icon: 'users',
    featured: true,
    description: 'Every operator (driver) in Orion: status, division, provider, start and termination dates.',
    tags: ['operators', 'drivers', 'roster', 'status', 'onboarding', 'provider', 'orion', 'staff'],
    needs: { operators: ['api.vw_orion_operatorslist'], providers: ['api.vw_orion_providerslists'] },
    filters: [
      { id: 'division', type: 'select', label: 'Division', table: '$operators', column: 'divisionID' },
      { id: 'status', type: 'select', label: 'Status', table: '$operators', column: 'status' },
    ],
    tiles: [
      { id: 'active', title: 'Active operators', type: 'kpi', size: 's', spec: { ...OPS, measures: [count('Operators')], filters: [ACTIVE] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'inservice', title: 'In service', type: 'kpi', size: 's', spec: { ...OPS, measures: [count('Operators')], filters: [ACTIVE, { field: 't0.status', op: 'eq', value: 'IN-SERVICE' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'pipeline', title: 'In the onboarding pipeline', type: 'kpi', size: 's', spec: { ...OPS, measures: [count('Operators')], filters: [ACTIVE, { field: 't0.status', op: 'in', value: ['NEW', 'REGISTRATION', 'ONBOARDING', 'DOT SCREENING'] }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'archived', title: 'Archived (inactive)', type: 'kpi', size: 's', spec: { ...OPS, measures: [count('Operators')], filters: [{ field: 't0.isArchived', op: 'isTrue' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'status', title: 'Active operators by status', type: 'bar', size: 'm', spec: { ...OPS, groupBy: [{ field: 't0.status' }], measures: [count('Operators')], filters: [ACTIVE], sort: desc }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'division', title: 'Active operators by division', type: 'bar', size: 'm', spec: { ...OPS, groupBy: [{ field: 't0.divisionID', label: 'Division' }], measures: [count('Operators')], filters: [ACTIVE], sort: desc }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'provider', title: 'Top 20 providers by active operators', type: 'bar', size: 'm', spec: { ...OPS, joins: [providerJoin], groupBy: [{ field: 't1.providerName', label: 'Provider' }], measures: [count('Operators')], filters: [ACTIVE, { field: 't0.providerId', op: 'notEmpty' }], sort: desc, limit: 20 }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'starts', title: 'Operators started per month', type: 'column', size: 'm', spec: { ...OPS, groupBy: [{ field: 't0.startDate', bucket: 'month' }], measures: [count('Operators')], filters: [{ field: 't0.startDate', op: 'gte', value: '2024-01-01' }, { field: 't0.startDate', op: 'lte', value: '2030-12-31' }] }, bind: { division: 't0.divisionID', status: 't0.status' } },
      { id: 'list', title: 'Operator roster', type: 'table', size: 'l', spec: { ...OPS, joins: [providerJoin], columns: ['t0.firstName', 't0.lastName', 't0.operatorNumber', 't0.status', 't0.divisionID', 't1.providerName', 't0.startDate', 't0.termDate', 't0.city', 't0.state', 't0.operatorEmail'], filters: [ACTIVE], sort: [{ field: 't0.lastName', dir: 'asc' }], limit: 3000 }, bind: { division: 't0.divisionID', status: 't0.status' } },
    ],
  },
  {
    id: 'compass-directory',
    title: 'Compass Operators & Vehicles',
    category: 'Operators',
    icon: 'compass',
    description: 'Operators and vehicles as set up in Compass, by division and provider.',
    tags: ['compass', 'operators', 'vehicles', 'drivers', 'division', 'provider'],
    needs: { cops: ['api.vw_compass_operators'], cveh: ['api.vw_compass_vehicles'] },
    tiles: [
      { id: 'ops', title: 'Operators in Compass', type: 'kpi', size: 's', spec: { table: '$cops', measures: [count('Operators')] } },
      { id: 'veh', title: 'Vehicles in Compass', type: 'kpi', size: 's', spec: { table: '$cveh', measures: [count('Vehicles')] } },
      { id: 'opsdiv', title: 'Operators by division', type: 'bar', size: 'm', spec: { table: '$cops', groupBy: [{ field: 't0.division_name', label: 'Division' }], measures: [count('Operators')], sort: desc } },
      { id: 'vehdiv', title: 'Vehicles by division', type: 'bar', size: 'm', spec: { table: '$cveh', groupBy: [{ field: 't0.division_name', label: 'Division' }], measures: [count('Vehicles')], sort: desc } },
      { id: 'opsprov', title: 'Top 20 providers by operators', type: 'bar', size: 'm', spec: { table: '$cops', groupBy: [{ field: 't0.provider_name', label: 'Provider' }], measures: [count('Operators')], filters: [{ field: 't0.provider_name', op: 'notEmpty' }], sort: desc, limit: 20 } },
      { id: 'vehmake', title: 'Vehicles by make', type: 'bar', size: 'm', spec: { table: '$cveh', groupBy: [{ field: 't0.make' }], measures: [count('Vehicles')], filters: [{ field: 't0.make', op: 'notEmpty' }], sort: desc, limit: 15 } },
      { id: 'opslist', title: 'Compass operators', type: 'table', size: 'l', spec: { table: '$cops', columns: ['t0.name', 't0.employeeId', 't0.division_name', 't0.provider_name', 't0.active', 't0.mobile'], sort: [{ field: 't0.name', dir: 'asc' }], limit: 3000 } },
    ],
  },
];

// Read-only metadata and aggregate checks. Never prints credentials or individual toll rows.
import fs from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { createWarehouse } from '../db/warehouse.js';

const env = parseEnv(await fs.readFile(new URL('../.env', import.meta.url), 'utf8'));
const warehouse = createWarehouse({ env });
const jobs = [
  ['viewDefinitions', `SELECT v.name, m.definition FROM [DWH_WH].sys.views v JOIN [DWH_WH].sys.schemas s ON s.schema_id=v.schema_id LEFT JOIN [DWH_WH].sys.sql_modules m ON m.object_id=v.object_id WHERE s.name='api' AND v.name IN ('vw_sunpass_transponder','vw_tolls_sunpass','vw_sunpass_transactions','vw_div5_tolls_fastrack','vw_fastrak_transactions')`],
  ['registryVersions', `WITH g AS (SELECT transponder_number, COUNT_BIG(*) n, COUNT(DISTINCT NULLIF(LTRIM(RTRIM(friendly_name)),'')) owners, COUNT(DISTINCT NULLIF(LTRIM(RTRIM(associated_plate)),'')) plates FROM DWH_WH.api.vw_sunpass_transponder GROUP BY transponder_number) SELECT COUNT_BIG(*) tags, SUM(n) records, SUM(CASE WHEN owners>1 OR plates>1 THEN 1 ELSE 0 END) changingAssignments FROM g`],
  ['registryTiming', `SELECT MIN(ingested_at) oldestLoad, MAX(ingested_at) newestLoad, MIN(TRY_CONVERT(date, period_start, 101)) periodFrom, MAX(TRY_CONVERT(date, period_end, 101)) periodTo, COUNT_BIG(*) records FROM DWH_WH.api.vw_sunpass_transponder`],
  ['registryLatestTies', `WITH ranked AS (SELECT *, DENSE_RANK() OVER(PARTITION BY transponder_number ORDER BY ingested_at DESC, master_loaded_at DESC) r FROM DWH_WH.api.vw_sunpass_transponder), g AS (SELECT transponder_number, COUNT(DISTINCT NULLIF(LTRIM(RTRIM(friendly_name)),'')) owners, COUNT(DISTINCT NULLIF(LTRIM(RTRIM(associated_plate)),'')) plates FROM ranked WHERE r=1 GROUP BY transponder_number) SELECT COUNT_BIG(*) tags, SUM(CASE WHEN owners>1 OR plates>1 THEN 1 ELSE 0 END) conflictingLatestAssignments FROM g`],
  ['fleetDuplicateIdentifiers', `WITH ranked AS (SELECT *, ROW_NUMBER() OVER(PARTITION BY id ORDER BY ingestion_date DESC) r FROM DWH_LH.orion.bronze_orion_fleetlist), g AS (SELECT unitID, COUNT(DISTINCT NULLIF(vin,'')) vins, COUNT(DISTINCT id) records FROM ranked WHERE r=1 AND NULLIF(unitID,'') IS NOT NULL GROUP BY unitID) SELECT COUNT_BIG(*) units, SUM(CASE WHEN vins>1 THEN 1 ELSE 0 END) unitsWithMultipleVins, SUM(CASE WHEN records>1 THEN 1 ELSE 0 END) unitsWithMultipleFleetRecords FROM g`],
  ['sunpassStatementDuplicates', `WITH g AS (SELECT transaction_number,transaction_date,COUNT_BIG(*) n,COUNT(DISTINCT NULLIF(unit_id,'')) units,COUNT(DISTINCT debit) amounts,COUNT(DISTINCT transponder_license_plate) tags FROM DWH_WH.api.vw_tolls_sunpass GROUP BY transaction_number,transaction_date) SELECT COUNT_BIG(*) oldKeys,SUM(n) records,SUM(CASE WHEN n>1 THEN 1 ELSE 0 END) repeatedKeys,SUM(CASE WHEN units>1 OR amounts>1 OR tags>1 THEN 1 ELSE 0 END) conflictingKeys FROM g`],
  ['fastrakStatementCollisions', `WITH g AS (SELECT toll_tag_plate,transaction_date,transaction_time,COUNT_BIG(*) n,COUNT(DISTINCT unit_id) units,COUNT(DISTINCT exit_plaza) plazas,COUNT(DISTINCT (ISNULL(debit,0)-ISNULL(credit,0))) amounts FROM DWH_WH.api.vw_div5_tolls_fastrack GROUP BY toll_tag_plate,transaction_date,transaction_time) SELECT COUNT_BIG(*) oldKeys,SUM(n) records,SUM(CASE WHEN plazas>1 OR amounts>1 OR units>1 THEN 1 ELSE 0 END) conflictingKeys FROM g`],
  ['identifierLengths', `SELECT 'SunPass registry' source,LEN(LTRIM(RTRIM(transponder_number))) length,COUNT_BIG(*) records FROM DWH_WH.api.vw_sunpass_transponder GROUP BY LEN(LTRIM(RTRIM(transponder_number))) UNION ALL SELECT 'Fleet toll pass',LEN(LTRIM(RTRIM(tollPass))),COUNT_BIG(*) FROM DWH_LH.orion.bronze_orion_fleetlist GROUP BY LEN(LTRIM(RTRIM(tollPass)))`],
];
try {
  for (let i=0; i<jobs.length; i+=2) {
    await Promise.all(jobs.slice(i,i+2).map(async ([check,sql]) => {
      try { const {rows}=await warehouse.query(sql,[],{timeoutMs:120000,maxRows:100}); console.log(JSON.stringify({check,rows})); }
      catch(error) { console.log(JSON.stringify({check,error:error.message})); }
    }));
  }
} finally { await warehouse.close(); }

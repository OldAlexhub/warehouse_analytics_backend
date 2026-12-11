import sql from 'mssql';

// Read-only gateway to the Fabric SQL endpoint. Credentials, tokens and the
// connection pool never leave this module. Every query runs with
// readOnlyIntent, a timeout and a row cap.

const REQUIRED = ['tenant_ID', 'Application_client_ID', 'Value_ID', 'SQL_endpoint', 'database'];
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

export function createWarehouse({ env = process.env, fetchImpl = fetch } = {}) {
  let token = null;            // { value, expiresAt }
  let poolPromise = null;      // Promise<ConnectionPool>
  let poolTokenExpiresAt = 0;

  const configured = () => REQUIRED.every((key) => Boolean(env[key]));

  async function fetchToken() {
    const response = await fetchImpl(`https://login.microsoftonline.com/${env.tenant_ID}/oauth2/v2.0/token`, {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      body: new URLSearchParams({
        client_id: env.Application_client_ID,
        client_secret: env.Value_ID,
        grant_type: 'client_credentials',
        scope: 'https://database.windows.net/.default',
      }),
    });
    if (!response.ok) throw new Error(`Sign-in to the warehouse failed (HTTP ${response.status}).`);
    const body = await response.json();
    return { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in || 3600) * 1000 };
  }

  async function getPool() {
    if (!configured()) throw new Error('The warehouse connection is not configured. Check server/.env.');
    if (poolPromise && Date.now() < poolTokenExpiresAt - TOKEN_MARGIN_MS) return poolPromise;
    // Token is missing or about to expire: build a fresh pool with a new token.
    const previous = poolPromise;
    poolPromise = (async () => {
      if (!token || Date.now() > token.expiresAt - TOKEN_MARGIN_MS) token = await fetchToken();
      poolTokenExpiresAt = token.expiresAt;
      const pool = new sql.ConnectionPool({
        server: env.SQL_endpoint,
        database: env.database,
        authentication: { type: 'azure-active-directory-access-token', options: { token: token.value } },
        options: { encrypt: true, trustServerCertificate: false, readOnlyIntent: true, appName: 'BigStar-Analytics' },
        connectionTimeout: 30000,
        requestTimeout: 120000,
        pool: { max: 8, min: 0, idleTimeoutMillis: 60000 },
      });
      pool.on('error', () => { poolPromise = null; });
      return pool.connect();
    })();
    poolPromise.catch(() => { poolPromise = null; });
    if (previous) previous.then((p) => setTimeout(() => p.close().catch(() => {}), 60000)).catch(() => {});
    return poolPromise;
  }

  function bindValue(request, name, value) {
    if (value === null || value === undefined) return request.input(name, sql.NVarChar(sql.MAX), null);
    if (typeof value === 'number') {
      return Number.isInteger(value) && Math.abs(value) < 2 ** 31
        ? request.input(name, sql.Int, value)
        : request.input(name, sql.Float, value);
    }
    if (typeof value === 'boolean') return request.input(name, sql.Bit, value);
    if (value instanceof Date) return request.input(name, sql.DateTime2, value);
    return request.input(name, sql.NVarChar(4000), String(value));
  }

  /**
   * Run one read-only statement.
   * @param {string} text SQL text with @p0, @p1... placeholders
   * @param {Array|Object} params positional array (bound as @p0..) or named object
   * @param {{maxRows?: number, timeoutMs?: number}} opts
   */
  async function query(text, params = [], { maxRows = 50000, timeoutMs = 120000 } = {}) {
    const pool = await getPool();
    const request = pool.request();
    request.timeout = timeoutMs;
    if (Array.isArray(params)) params.forEach((value, index) => bindValue(request, `p${index}`, value));
    else for (const [name, value] of Object.entries(params)) bindValue(request, name, value);
    const started = Date.now();
    const result = await request.query(text);
    const rows = result.recordset || [];
    const columns = rows.columns
      ? Object.values(rows.columns).sort((a, b) => a.index - b.index).map((column) => ({ name: column.name, type: sqlTypeName(column.type) }))
      : Object.keys(rows[0] || {}).map((name) => ({ name, type: 'unknown' }));
    const truncated = rows.length > maxRows;
    return { columns, rows: truncated ? rows.slice(0, maxRows) : rows, truncated, elapsedMs: Date.now() - started };
  }

  async function status() {
    if (!configured()) return { connected: false, configured: false, message: 'Warehouse credentials are missing from server/.env.' };
    try {
      const { rows } = await query('SELECT DB_NAME() AS db, SYSUTCDATETIME() AS now', [], { timeoutMs: 30000 });
      return { connected: true, configured: true, database: rows[0]?.db, serverTime: rows[0]?.now };
    } catch (error) {
      return { connected: false, configured: true, message: error.message };
    }
  }

  async function close() {
    const pool = await poolPromise?.catch(() => null);
    poolPromise = null;
    await pool?.close().catch(() => {});
  }

  return Object.freeze({ query, status, close, configured, databaseName: () => env.database });
}

function sqlTypeName(type) {
  const name = (type && (type.declaration || type.name || String(type))) || 'unknown';
  return String(name).toLowerCase();
}

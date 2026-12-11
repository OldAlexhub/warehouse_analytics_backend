import fs from 'node:fs/promises';
import { parseEnv } from 'node:util';

const env = parseEnv(await fs.readFile(new URL('../.env', import.meta.url), 'utf8'));
const base = `http://localhost:${Number(env.PORT) || 4000}`;
const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: env.USER_NAME, password: env.PASSWORD }) });
if (!login.ok) throw new Error(`Local sign-in failed (${login.status})`);
const cookie = login.headers.get('set-cookie').split(';')[0];
const response = await fetch(`${base}/api/catalog/refresh`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
if (!response.ok) throw new Error(`Catalog scan failed (${response.status})`);
const summary = await response.json();
const { reports } = await (await fetch(`${base}/api/reports`, { headers: { Cookie: cookie } })).json();
console.log(JSON.stringify({ refreshedAt: summary.refreshedAt, sources: summary.tableCount, databases: summary.databases.map((d) => ({ name: d.name, tables: d.tables, accessible: !d.error })), reports: reports.length, sourceOverviews: reports.filter((r) => r.origin === 'generated').length, available: reports.filter((r) => r.available).length }, null, 2));

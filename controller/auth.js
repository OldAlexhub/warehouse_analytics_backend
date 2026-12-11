import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createOrigins } from './origins.js';

// Portal sign-in: one account, USER_NAME / PASSWORD from server/.env.
// Sessions are signed, HttpOnly, SameSite=Strict cookies; nothing is stored
// server-side except the signing key (server/data/.session-key, created once).
// When the app is hosted on another site listed in ALLOWED_ORIGINS, the cookie
// is SameSite=None; Secure; Partitioned instead, so the browser sends it there.

const COOKIE = 'compass_session';
const SESSION_HOURS = 12;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

export function createAuth({ env = process.env, dataDir }) {
  const key = loadKey(env, dataDir);
  const origins = createOrigins(env);
  const failures = new Map(); // ip -> { count, until }

  const digest = (value) => crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest();
  const configured = () => Boolean(env.USER_NAME && env.PASSWORD);

  function sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = crypto.createHmac('sha256', key).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  function verify(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, mac] = token.split('.');
    const expected = crypto.createHmac('sha256', key).update(body).digest('base64url');
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return payload.exp > Date.now() ? payload : null;
    } catch { return null; }
  }

  function readCookie(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === COOKIE) return decodeURIComponent(rest.join('='));
    }
    return null;
  }

  function cookie(req, value, maxAgeSeconds) {
    const base = `${COOKIE}=${value}; Path=/; HttpOnly; Max-Age=${maxAgeSeconds}`;
    // A separately hosted app: browsers only send cross-site cookies marked
    // None + Secure (Partitioned keeps them working where third-party cookies
    // are blocked). Secure is honored on http://localhost too.
    if (origins.isAllowedCrossOrigin(req)) return `${base}; SameSite=None; Secure; Partitioned`;
    const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').startsWith('https');
    return `${base}; SameSite=Strict${secure ? '; Secure' : ''}`;
  }

  function login(req, res) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const record = failures.get(ip);
    if (record?.until && record.until > Date.now()) {
      const minutes = Math.ceil((record.until - Date.now()) / 60000);
      return res.status(429).json({ error: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }
    if (!configured()) return res.status(503).json({ error: 'Sign-in is not set up yet. Add USER_NAME and PASSWORD to server/.env.' });
    const { username, password } = req.body || {};
    // Compare fixed-length digests so timing reveals nothing about either value.
    const userOk = crypto.timingSafeEqual(digest(String(username || '').trim().toLowerCase()), digest(String(env.USER_NAME).trim().toLowerCase()));
    const passOk = crypto.timingSafeEqual(digest(password), digest(env.PASSWORD));
    if (!userOk || !passOk) {
      const count = (record?.count || 0) + 1;
      failures.set(ip, { count, until: count >= MAX_FAILURES ? Date.now() + LOCK_MS : 0 });
      return res.status(401).json({ error: 'That username and password do not match.' });
    }
    failures.delete(ip);
    const user = String(env.USER_NAME).trim();
    const token = sign({ u: user, exp: Date.now() + SESSION_HOURS * 3600 * 1000 });
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_HOURS * 3600));
    return res.json({ user: { name: user } });
  }

  function logout(req, res) {
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    res.json({ ok: true });
  }

  function me(req, res) {
    const session = verify(readCookie(req));
    // A question, not an error: the sign-in page asks it on every visit.
    return res.json({ user: session ? { name: session.u } : null });
  }

  /** Every /api route except sign-in and health needs a valid session. */
  function requireSession(req, res, next) {
    const session = verify(readCookie(req));
    if (!session) return res.status(401).json({ error: 'Please sign in.' });
    req.user = { name: session.u };
    return next();
  }

  return { login, logout, me, requireSession, configured };
}

function loadKey(env, dataDir) {
  if (env.SESSION_SECRET) return Buffer.from(env.SESSION_SECRET);
  const file = path.join(dataDir, '.session-key');
  try { return fs.readFileSync(file); } catch {
    const key = crypto.randomBytes(48);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  }
}

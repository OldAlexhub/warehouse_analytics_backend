// Which websites may call this server. The app is normally served by this
// server itself (same origin). A client hosted elsewhere must be listed in
// ALLOWED_ORIGINS in server/.env, e.g.
//   ALLOWED_ORIGINS=https://compass.example.com,http://localhost:5173

const clean = (value) => String(value || '').trim().replace(/\/+$/, '').toLowerCase();

export function createOrigins(env = process.env) {
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(clean).filter(Boolean);

  const originOf = (req) => clean(req.headers.origin) || null;

  /** No Origin header, or one naming this server's own host. Compares hosts,
   *  not schemes: behind an HTTPS proxy the server itself sees plain http. */
  function isSameOrigin(req) {
    const origin = originOf(req);
    if (!origin) return true;
    let host;
    try { host = new URL(origin).host; } catch { return false; }
    const own = [req.headers.host, req.headers['x-forwarded-host']].flatMap((h) => String(h || '').split(',')).map(clean).filter(Boolean);
    return own.includes(host);
  }

  /** A listed website calling from somewhere other than this server. */
  const isAllowedCrossOrigin = (req) => {
    const origin = originOf(req);
    return Boolean(origin) && allowed.includes(origin) && !isSameOrigin(req);
  };

  return { allowed, originOf, isSameOrigin, isAllowedCrossOrigin };
}

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApiRouter } from './routes/api.js';
import { QueryError } from './models/query-engine.js';
import { createOrigins } from './controller/origins.js';

export function createApp({ env = process.env, publicDir, log = console, ...deps }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const origins = createOrigins(env);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });

  // Cross-origin callers (a separately hosted client) must be listed in
  // ALLOWED_ORIGINS. Changes from any other origin are refused.
  app.use('/api', (req, res, next) => {
    if (origins.isAllowedCrossOrigin(req)) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    } else if (!origins.isSameOrigin(req) && req.method !== 'GET') {
      return res.status(403).json({ error: 'Requests from this site are not allowed.' });
    }
    if (req.method === 'POST' && !req.is('application/json') && !req.path.endsWith('/logout')) {
      return res.status(415).json({ error: 'Send JSON.' });
    }
    return next();
  });

  app.use(express.json({ limit: '512kb' }));

  // Compress larger JSON answers: query results and the catalog shrink ~10x.
  app.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      const text = JSON.stringify(body);
      if (text.length < 2048 || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return json(body);
      zlib.gzip(text, { level: 6 }, (error, buffer) => {
        if (error) return json(body);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.end(buffer);
      });
      return res;
    };
    next();
  });

  app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  app.use('/api', createApiRouter(deps));

  // The built client. Hashed assets are cached for a year; a pre-compressed
  // .gz copy (made at build time) is served when the browser accepts it.
  if (publicDir && fs.existsSync(publicDir)) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
      const file = path.join(publicDir, decodeURIComponent(req.path));
      if (!file.startsWith(publicDir) || !fs.existsSync(`${file}.gz`)) return next();
      const type = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html', '.json': 'application/json' }[path.extname(file)];
      if (!type) return next();
      res.setHeader('Content-Type', `${type}; charset=utf-8`);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      if (req.path.startsWith('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(`${file}.gz`);
    });
    app.use(express.static(publicDir, {
      index: false,
      setHeaders: (res, file) => { if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); },
    }));
    // Single-page app: every other path is a client route.
    app.get(/^\/(?!api\/).*/, (req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (error instanceof QueryError || error.status === 400) return res.status(400).json({ error: error.message });
    if (error.status && error.status < 500) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'That request was not valid JSON.' });
    log.error?.(`[api] ${req.method} ${req.originalUrl}: ${error.stack || error.message}`);
    const timeout = /timeout|timed out/i.test(error.message);
    const sqlProblem = error.name === 'RequestError' || error.number;
    res.status(timeout ? 504 : 502).json({
      error: timeout ? 'The warehouse took too long to answer. Try a narrower date range or fewer columns.'
        : sqlProblem ? `The warehouse could not run this: ${error.message}` : 'Something went wrong talking to the warehouse. Please try again.',
    });
  });

  return app;
}

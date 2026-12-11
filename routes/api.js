import { Router } from 'express';

// Express 5 forwards rejected promises from async handlers to the error
// handler, so handlers can simply throw.
export function createApiRouter({ auth, data, warehouse, catalog }) {
  const router = Router();

  router.get('/health', async (req, res) => {
    const status = await warehouse.status();
    res.json({ ok: status.connected, warehouse: status.connected ? 'connected' : 'unavailable', tables: catalog.summary().tableCount });
  });

  router.post('/auth/login', auth.login);
  router.post('/auth/logout', auth.logout);
  router.get('/auth/me', auth.me);

  router.use(auth.requireSession);

  router.get('/overview', data.overview);
  router.get('/catalog', data.catalog);
  router.post('/catalog/refresh', data.refresh);
  router.get('/tables/:id', data.table);
  router.get('/tables/:id/profile', data.profile);
  router.get('/tables/:id/values', data.values);
  router.post('/query', data.query);
  router.post('/query/csv', data.csv);
  router.get('/search', data.search);
  router.get('/search/values', data.searchValues);
  router.get('/ask', data.ask);
  router.get('/tolls/lookup', data.tollLookup);
  router.get('/tolls/coverage', data.tollCoverage);
  router.get('/reports', data.reports);
  router.get('/reports/:id', data.report);
  router.post('/relationships/verify', data.verifyRelationship);
  router.get('/freshness', data.freshness);

  router.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  return router;
}

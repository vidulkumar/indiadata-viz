import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildCkanTarget,
  buildDatagovTarget,
  fetchCached,
  sanitizeLiveConfig,
  upstreamErrorBody,
} from './src/lib/proxyCore';
// @ts-ignore
import {
  getLocalDb,
  getLocalDbPath,
  getBoundariesFromLocalDb,
  getSpatialLayersFromLocalDb,
} from './scripts/local-db.mjs';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function localSqliteApiPlugin(): Plugin {
  const devEnv = loadEnv('development', process.cwd(), '');
  const attachMiddleware = (middlewares: any) => {
    middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
      const rawUrl = req.url || '/';
      if (!rawUrl.startsWith('/api/')) {
        return next();
      }

      const url = new URL(rawUrl, 'http://localhost');
      const db = getLocalDb();

      try {
        if (url.pathname === '/api/local/status' && req.method === 'GET') {
          const bCount = db.prepare('SELECT COUNT(*) as cnt FROM boundary_features').get() as any;
          const cCount = db
            .prepare("SELECT COUNT(*) as cnt FROM community_layers WHERE category != 'archived'")
            .get() as any;
          const iCount = db.prepare('SELECT COUNT(*) as cnt FROM insights').get() as any;
          return sendJson(res, 200, {
            ok: true,
            mode: 'local-sqlite',
            dbPath: getLocalDbPath(),
            boundaries: bCount?.cnt || 0,
            communityLayers: cCount?.cnt || 0,
            insights: iCount?.cnt || 0,
          });
        }

        if (
          (url.pathname === '/api/local/boundaries' ||
            url.pathname === '/api/boundaries') &&
          req.method === 'GET'
        ) {
          const level = url.searchParams.get('level') || 'district';
          const allowedLevels = ['district', 'constituency', 'assembly', 'ward'];
          if (!allowedLevels.includes(level)) {
            return sendJson(res, 400, {
              error: 'Invalid boundary level. Allowed: district, constituency, assembly, ward.',
            });
          }
          const features = getBoundariesFromLocalDb(db, level);
          return sendJson(res, 200, {
            type: 'FeatureCollection',
            features,
            source: 'local-sqlite',
          });
        }

        if (
          (url.pathname === '/api/local/spatial-layers' ||
            url.pathname === '/api/spatial-layers') &&
          req.method === 'GET'
        ) {
          const payload = getSpatialLayersFromLocalDb(db);
          return sendJson(res, 200, {
            ...payload,
            source: 'local-sqlite',
          });
        }

        if (
          (url.pathname === '/api/local/community-layers' ||
            url.pathname === '/api/community-layers') &&
          req.method === 'GET'
        ) {
          const rows = db
            .prepare("SELECT * FROM community_layers WHERE category != 'archived' ORDER BY created_at DESC")
            .all() as any[];

          const records = rows.map((r) => ({
            id: r.id,
            slug: r.slug,
            name: r.name,
            description: r.description,
            methodology: r.methodology,
            layer_type: r.layer_type,
            boundary_level: r.boundary_level,
            target_state: r.target_state,
            category: r.category,
            metric_label: r.metric_label,
            unit: r.unit,
            publisher: r.publisher,
            source_url: r.source_url,
            license: r.license,
            color: r.color,
            feature_count: r.feature_count,
            available_dates: JSON.parse(r.available_dates_json || '[]'),
            choropleth_by_date: JSON.parse(r.choropleth_by_date_json || '{}'),
            points_by_date: JSON.parse(r.points_by_date_json || '{}'),
            source_mode: r.source_mode || 'snapshot',
            live_config: r.live_config_json ? JSON.parse(r.live_config_json) : null,
            created_at: r.created_at,
          }));
          return sendJson(res, 200, { records, source: 'local-sqlite' });
        }

        if (
          (url.pathname === '/api/local/community-layers' ||
            url.pathname === '/api/community-layers') &&
          req.method === 'POST'
        ) {
          const raw = await readBody(req);
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(raw || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Invalid JSON request body.' });
          }
          const rawSourceUrl = String(body.source_url ?? '');
          const rawUrl = rawSourceUrl.trim();
          if (/[\r\n]/.test(rawSourceUrl) || !/^https?:\/\/[^\s<>"]+$/i.test(rawUrl)) {
            return sendJson(res, 400, {
              error: 'A valid official https:// source URL is required.',
            });
          }
          const name = String(body.name || '').trim();
          if (!name) {
            return sendJson(res, 400, {
              error: 'A dataset name is required.',
            });
          }
          const slug = String(body.slug || `comm-${Date.now()}`).slice(0, 120);
          const isLive = body.source_mode === 'live';
          const liveConfig = isLive ? sanitizeLiveConfig(body.live_config) : null;
          if (isLive && !liveConfig) {
            return sendJson(res, 400, {
              error: 'A live layer needs a valid live_config (portal, resourceId, filters).',
            });
          }
          const stmt = db.prepare(`
            INSERT OR REPLACE INTO community_layers (
              slug, name, description, methodology, layer_type, boundary_level,
              target_state, category, metric_label, unit, publisher, source_url,
              license, color, feature_count, available_dates_json,
              choropleth_by_date_json, points_by_date_json, source_mode, live_config_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          stmt.run(
            slug,
            name,
            String(body.description || ''),
            String(body.methodology || ''),
            String(body.layer_type || 'choropleth'),
            String(body.boundary_level || 'district'),
            String(body.target_state || 'All NCR'),
            String(body.category || 'Civic Dataset'),
            String(body.metric_label || 'Value'),
            String(body.unit || ''),
            String(body.publisher || 'Civic Contributor'),
            rawUrl,
            String(body.license || 'GODL-India / CC-BY-4.0'),
            String(body.color || '#14b8a6'),
            Number(body.feature_count || 0),
            JSON.stringify(!isLive && Array.isArray(body.available_dates) ? body.available_dates : []),
            JSON.stringify(isLive ? {} : body.choropleth_by_date || {}),
            JSON.stringify(isLive ? {} : body.points_by_date || {}),
            isLive ? 'live' : 'snapshot',
            liveConfig ? JSON.stringify(liveConfig) : null
          );
          return sendJson(res, 200, { ok: true, slug, source: 'local-sqlite' });
        }

        if (url.pathname === '/api/local/insights' && req.method === 'GET') {
          const rows = db
            .prepare('SELECT * FROM insights ORDER BY created_at DESC LIMIT 50')
            .all();
          return sendJson(res, 200, { records: rows, source: 'local-sqlite' });
        }

        if (url.pathname === '/api/local/insights' && req.method === 'POST') {
          const raw = await readBody(req);
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(raw || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Invalid JSON request body.' });
          }
          const stmt = db.prepare(`
            INSERT INTO insights (
              region_code, region_name, title, summary, category,
              metric_name, metric_value, metric_unit, source_label, source_url, author
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          stmt.run(
            String(body.region_code || ''),
            String(body.region_name || ''),
            String(body.title || ''),
            String(body.summary || ''),
            String(body.category || 'Environment'),
            String(body.metric_name || ''),
            Number(body.metric_value || 0),
            String(body.metric_unit || ''),
            String(body.source_label || ''),
            String(body.source_url || ''),
            String(body.author || '')
          );
          return sendJson(res, 200, { ok: true, source: 'local-sqlite' });
        }

        if (
          (url.pathname === '/api/datagov' || url.pathname === '/api/ckan') &&
          req.method === 'GET'
        ) {
          const isDatagov = url.pathname === '/api/datagov';
          const apiKey = isDatagov
            ? url.searchParams.get('api_key') || devEnv.DATAGOV_API_KEY || process.env.DATAGOV_API_KEY || ''
            : '';
          if (isDatagov && !apiKey) {
            return sendJson(res, 503, {
              error:
                'DATAGOV_API_KEY is not set. Create a free key at https://data.gov.in (My Account) and add DATAGOV_API_KEY=... to .env.local',
            });
          }
          const target = isDatagov
            ? buildDatagovTarget(url.searchParams, apiKey)
            : buildCkanTarget(url.searchParams);
          if (!target.ok) return sendJson(res, 400, { error: target.error });
          const result = await fetchCached(target.cacheKey, async () => {
            const upstream = await fetch(target.url, { headers: { Accept: 'application/json' } });
            return { status: upstream.status, body: await upstream.text() };
          });
          res.statusCode = result.status;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('X-Proxy-Cache', result.cached ? 'HIT' : 'MISS');
          return res.end(upstreamErrorBody(result.status, result.body));
        }
      } catch (err) {
        return sendJson(res, 500, { error: String(err) });
      }

      next();
    });
  };

  return {
    name: 'local-sqlite-api',
    configureServer(server) {
      attachMiddleware(server.middlewares);
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), localSqliteApiPlugin()],
  server: {
    port: 3000,
    hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
  },
});

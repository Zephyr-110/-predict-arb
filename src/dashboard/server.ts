import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { readDashboardSnapshot, type DashboardPayload } from './reader.ts';

export interface DashboardServerOptions {
  host?: string;
  port?: number;
  dbPath: string;
  jsonlDir: string;
  staticDir?: string;
  /** In-memory cache TTL in ms to shield SQLite from concurrent multi-tab polling (default 2000ms). */
  cacheTtlMs?: number;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

/**
 * Independent, strictly read-only HTTP server serving:
 * - GET /api/dashboard  (read-only SQLite snapshot)
 * - GET /api/health     (lightweight readiness check for Caddy / systemd)
 * - Static built Vite assets from `dashboard/dist` with SPA fallback
 */
export function createDashboardServer(options: DashboardServerOptions): Server {
  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;
  const cacheTtlMs = options.cacheTtlMs ?? 2000;

  let cachedPayload: DashboardPayload | null = null;
  let cachedAtMs = 0;

  const getSnapshot = (forceRefresh = false): DashboardPayload => {
    const now = Date.now();
    if (!forceRefresh && cachedPayload && now - cachedAtMs < cacheTtlMs) {
      return cachedPayload;
    }
    cachedPayload = readDashboardSnapshot({
      dbPath: options.dbPath,
      jsonlDir: options.jsonlDir,
      nowMs: now,
    });
    cachedAtMs = now;
    return cachedPayload;
  };

  const serveStatic = (reqUrl: string, res: ServerResponse): boolean => {
    if (!staticRoot || !existsSync(staticRoot)) return false;
    const pathname = reqUrl.split('?')[0] || '/';
    const safeRel = normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
    let candidate = join(staticRoot, safeRel);

    // Ensure path stays strictly inside staticRoot
    if (!candidate.startsWith(staticRoot)) {
      res.writeHead(403);
      res.end('Forbidden');
      return true;
    }

    if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
      // SPA fallback to index.html for non-file routes
      const fallback = join(staticRoot, 'index.html');
      if (!existsSync(fallback)) return false;
      candidate = fallback;
    }

    const ext = extname(candidate).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const isHashedAsset = candidate.includes(`${join('assets', '')}`);
    const data = readFileSync(candidate);

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
    return true;
  };

  return createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method Not Allowed (read-only dashboard)' });
      return;
    }

    const url = req.url ?? '/';
    const pathname = url.split('?')[0] ?? '/';

    if (pathname === '/api/health') {
      const snap = getSnapshot(false);
      sendJson(res, 200, {
        ok: true,
        readOnly: true,
        dbReadable: snap.dbReadable,
        paperAlive: snap.health.paperAlive,
        serverTimeMs: snap.serverTimeMs,
      });
      return;
    }

    if (pathname === '/api/dashboard') {
      const force = url.includes('force=1');
      const snap = getSnapshot(force);
      sendJson(res, 200, snap);
      return;
    }

    if (serveStatic(url, res)) {
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Dashboard frontend not built yet. Run `npm run dashboard:build` first.');
  });
}

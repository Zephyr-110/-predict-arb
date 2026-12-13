import { resolve } from 'node:path';
import { loadDotEnv } from '../config/envLoader.ts';
import { loadRuntimeConfig } from '../config/specV21.ts';
import { createDashboardServer } from '../dashboard/server.ts';

loadDotEnv();

function getArg(prefix: string): string | undefined {
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

function main(): void {
  const cfg = loadRuntimeConfig();
  const dbPath = getArg('--db=') ?? cfg.dbPath;
  const jsonlDir = getArg('--jsonl=') ?? cfg.jsonlDir;
  const host = getArg('--host=') ?? process.env.DASHBOARD_HOST ?? '127.0.0.1';
  const port = Number(getArg('--port=') ?? process.env.DASHBOARD_PORT ?? '8788');
  const staticDir = getArg('--static=') ?? resolve(process.cwd(), 'dashboard/dist');

  const server = createDashboardServer({
    host,
    port,
    dbPath,
    jsonlDir,
    staticDir,
  });

  server.listen(port, host, () => {
    console.log(`[DASHBOARD] Read-only server listening on http://${host}:${port}`);
    console.log(`[DASHBOARD] Reading SQLite (RO): ${dbPath}`);
    console.log(`[DASHBOARD] Log dir size check : ${jsonlDir}`);
    console.log(`[DASHBOARD] Static UI dir      : ${staticDir}`);
  });

  const shutdown = (): void => {
    console.log('\n[DASHBOARD] Shutting down cleanly...');
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();

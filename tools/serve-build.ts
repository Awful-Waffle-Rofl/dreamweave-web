/**
 * serve-build - serve one built dist folder (a perf-lab/builds/<sha> cache entry) on a fixed port until stopped, with tools/lib/static-server.ts
 * (no-store, unknown paths fall back to index.html).
 *
 *   node --import tsx tools/serve-build.ts <dir> <port>
 *
 * Stops on SIGTERM or SIGINT. Run it with `node --import tsx` (not `npx tsx`) when the caller kills it by PID: the PID is then the server's own.
 * Exit 64 on bad arguments.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { startStaticServer } from './lib/static-server.ts';

const [dirArg, portArg] = process.argv.slice(2);
const port = Number(portArg);
if (!dirArg || !Number.isInteger(port) || port < 1 || port > 65535 || !existsSync(resolve(dirArg, 'index.html'))) {
  console.error('usage: serve-build <dir with index.html> <port>');
  process.exit(64);
}
const server = await startStaticServer(port, resolve(dirArg));
console.log(`serving ${resolve(dirArg)} on ${server.url} pid ${process.pid}`);
const stop = (): void => { void server.close().then(() => process.exit(0)); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
setInterval(() => undefined, 1 << 30);

/**
 * One static file server for perf-ab on a fixed port whose root is swapped between sessions (plan option A): every build is served from the same
 * origin, so OPFS (the imported game files) and the shader cache are shared by the base and candidate sessions. Everything is `no-store` so a swapped
 * root is never answered from the browser's HTTP cache. Unknown paths fall back to index.html (the single-page app); `..` never leaves the root.
 */
import { createServer, type Server } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.map': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
};

/** The file a request path maps to inside `root`, or null when it escapes the root. */
export function resolveRequest(root: string, urlPath: string): string | null {
  let p: string;
  try { p = decodeURIComponent(urlPath.split('?')[0].split('#')[0]); } catch { return null; }
  if (p.includes('\0')) return null;
  const full = normalize(join(root, p));
  return full === root || full.startsWith(root + sep) ? full : null;
}

export interface StaticServer { port: number; url: string; setRoot(dir: string): void; root(): string; close(): Promise<void> }

export async function startStaticServer(port: number, initialRoot: string, host = '127.0.0.1'): Promise<StaticServer> {
  let root = initialRoot;
  const server: Server = createServer((req, res) => {
    void (async () => {
      let file = resolveRequest(root, req.url ?? '/');
      if (!file) { res.writeHead(400).end('bad path'); return; }
      try {
        let st = await stat(file).catch(() => null);
        if (st?.isDirectory()) { file = join(file, 'index.html'); st = await stat(file).catch(() => null); }
        if (!st) { file = join(root, 'index.html'); }
        const body = await readFile(file);
        res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': body.length });
        res.end(body);
      } catch { res.writeHead(404).end('not found'); }
    })();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
  const addr = server.address();
  const bound = typeof addr === 'object' && addr ? addr.port : port;
  return {
    port: bound, url: `http://${host}:${bound}/`,
    setRoot(dir) { root = dir; }, root: () => root,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

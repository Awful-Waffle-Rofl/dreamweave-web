// vitest setup file added by tools/gate-cache/vitest.cache.config.ts (only when ACJS_GATE_TRACE_DIR is set).
// Installs the run-time read tracer (tools/lib/gate-cache-trace.mjs) for this test file and writes its trace when the file ends.
// Tracing never changes a test's verdict; a trace that cannot be written just means the file is not cached.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect } from 'vitest';
import { startTrace } from '../lib/gate-cache-trace.mjs';
import { findDatDir, sha1 } from '../lib/gate-cache.mjs';

const OUT = process.env.ACJS_GATE_TRACE_DIR;
if (OUT) {
  const root = process.cwd();
  const tracer = startTrace({ root, datDir: findDatDir(process.env) });
  afterAll(() => {
    try {
      const abs = expect.getState().testPath;
      if (!abs) return;
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const trace = tracer.finish(rel);
      tracer.stop();
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(path.join(OUT, `${sha1(rel)}.json`), JSON.stringify(trace));
    } catch { /* no trace file = the client does not cache this file */ }
  });
}

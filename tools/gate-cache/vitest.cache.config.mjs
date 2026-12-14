// The repo's vitest config plus (1) the run-time read tracer and (2) the files the client already holds a cached pass for.
// Used only by tools/sim-vitest.sh --cache-trace; plain `vitest run` keeps using vitest.config.ts untouched.
// A .mjs on purpose: tsc -b (composite) would reject a TypeScript file that imports the root vitest.config.ts (TS6307).
import { readFileSync } from 'node:fs';
import { mergeConfig } from 'vitest/config';
import base from '../../vitest.config.ts';

const skipFile = process.env.ACJS_GATE_SKIP_FILE;
const skip = skipFile ? readFileSync(skipFile, 'utf8').split('\n').filter(Boolean) : [];

export default mergeConfig(base, {
  test: {
    setupFiles: process.env.ACJS_GATE_TRACE_DIR ? ['tools/gate-cache/trace-setup.mjs'] : [],
    exclude: skip,
  },
});

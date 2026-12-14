// vitest reporter (tools/sim-vitest.sh --cache-trace passes it with --reporter): writes the number of unhandled errors and rejections of
// the run to $ACJS_GATE_UNHANDLED_FILE, because the JSON reporter leaves them out. tools/gate-cache/job-finish.mjs reads it.
import fs from 'node:fs';
import path from 'node:path';

export default class UnhandledReporter {
  onTestRunEnd(_modules, unhandledErrors) {
    const file = process.env.ACJS_GATE_UNHANDLED_FILE;
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ count: Array.isArray(unhandledErrors) ? unhandledErrors.length : 0 }));
  }
}

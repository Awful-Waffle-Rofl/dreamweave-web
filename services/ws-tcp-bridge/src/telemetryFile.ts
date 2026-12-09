/**
 * TELEMETRY.web-first-minute-file: the NDJSON sink for accepted first_minute events.
 * One line per event, appended to `<base>.<UTC yyyy-mm-dd>` (open-append-close per line, so a rotation
 * or an ingest that renames the file never holds a stale handle). The caller passes the null-filtered
 * sanitized fields without `ip`; this adds `t`. A failed append warns at most once a minute and never
 * reaches the HTTP response.
 */
import * as fs from 'fs';
import { type Logger, rateLimitedLog } from './log.js';

export class TelemetryFileSink {
  private readonly warn: Logger;
  constructor(private readonly base: string, log: Logger, now: () => number = Date.now) {
    this.warn = rateLimitedLog(log, 60_000, now);
  }

  write(fields: Record<string, unknown>, atMs: number): void {
    if (typeof fields.eid !== 'string' || fields.eid === '') return;
    const iso = new Date(atMs).toISOString();
    const line = JSON.stringify({ ...fields, t: iso }) + '\n';
    try {
      fs.appendFile(`${this.base}.${iso.slice(0, 10)}`, line, 'utf8', (err) => {
        if (err) this.warn('warn', 'telemetry_file_error', { code: (err as NodeJS.ErrnoException).code ?? 'unknown' });
      });
    } catch (e) {
      this.warn('warn', 'telemetry_file_error', { code: (e as NodeJS.ErrnoException).code ?? 'unknown' });
    }
  }
}

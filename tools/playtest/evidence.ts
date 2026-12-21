/**
 * The evidence a strict playtest attempt saves next to its failure dump, so a stalled trip can be diagnosed from the run directory alone:
 *  - `PageLog`: listens to the page's console and keeps (a) the agent's own log lines (`[AC:Agent] ...`, the walk's legs and the travel controller's `[dwAgentTravel]` lines)
 *    and (b) the travel trace events the page prints as `[AC:Agent] [dwAgentTravel] trace {json}` (packages/renderer/src/dreamweave/autoplay/agentTravel.ts), each in a bounded ring;
 *  - the bounds of what one attempt may write (console.txt, travel-trace.jsonl, records.json) and the functions that apply them;
 *  - `writeAttemptFiles`: writes those files into the attempt's directory (`<run dir>/<guide>/a<attempt>-r<round>/`), pass or fail.
 * Size: one attempt writes at most CONSOLE_MAX_BYTES + TRACE_MAX_BYTES + RECORDS_MAX_BYTES (about 1.06 MB), so a run of 4 guides x 2 attempts adds at most about 8.5 MB.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from './runner-core.ts';
import type { StepRecord } from './report.ts';

/** console.txt: the newest agent log lines of the attempt that fit this many bytes. */
export const CONSOLE_MAX_BYTES = 200_000;
/** travel-trace.jsonl: the newest trace lines of the attempt that fit this many bytes. */
export const TRACE_MAX_BYTES = 600_000;
/** records.json: the attempt's step records; past this many bytes the later steps are left out (the file says how many). */
export const RECORDS_MAX_BYTES = 256_000;
/** One console line is cut to this many characters. */
export const LINE_MAX_CHARS = 600;
/** A trace JSON line longer than this is kept as a `raw` line cut to LINE_MAX_CHARS (the page cuts its own `detail` at 200, so a real event never reaches it). */
export const TRACE_LINE_MAX_CHARS = 2000;
/** records.json: `failure.reason` is cut to this many characters, so the file's cap holds however large a runner error message was. */
export const FAILURE_REASON_MAX_CHARS = 4000;
/** What PageLog keeps in memory over a whole run (oldest dropped first). */
export const RING_LINES = 6000;
export const RING_EVENTS = 20_000;

/** The slice of a Playwright page PageLog listens on. */
export interface ConsolePage { on(event: 'console', fn: (m: { text(): string }) => void): unknown }

/** The agent log line shapes: the page prints them as `[AC:Agent] <text>`; the controllers' own prefixes also count when they arrive on another route. */
const AGENT_LINE = /^\[AC:Agent\]|\[dwAgent(?:Travel|Autoplay)\]/;
const TRACE_LINE = /^\[AC:Agent\] \[dwAgentTravel\] trace (\{[\s\S]*\})\s*$/;

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/**
 * The newest of `lines` that fit `maxBytes` (a newline counted per line), oldest first, and how many older ones were left out. `lines` itself is not changed.
 */
export function newestWithin(lines: readonly string[], maxBytes: number): { kept: string[]; dropped: number } {
  let used = 0;
  let from = lines.length;
  while (from > 0) {
    const n = bytes(lines[from - 1]!) + 1;
    if (used + n > maxBytes) break;
    used += n;
    from--;
  }
  return { kept: lines.slice(from), dropped: from };
}

/** What `PageLog` hands out: a position in the stream, and the lines since one. */
export interface PageEvidence {
  /** Where the stream is now; pass it to `console` / `trace` later to get what came after. */
  mark(): number;
  /** The agent log lines since `mark` (each `<iso time> <text>`), oldest first, the newest CONSOLE_MAX_BYTES of them; `dropped` counts older ones left out. */
  console(mark: number): { lines: string[]; dropped: number };
  /** The travel trace events since `mark` as JSON lines (each carries `at`, the wall time it reached the runner), oldest first, the newest TRACE_MAX_BYTES of them. */
  trace(mark: number): { lines: string[]; dropped: number };
}

interface Entry { seq: number; text: string }

export class PageLog implements PageEvidence {
  private seq = 0;
  private readonly lines: Entry[] = [];
  private readonly events: Entry[] = [];
  private readonly clock: () => string;
  /** Every console message as it arrives, with its ISO time, before any filtering (tools/playtest/walk-trace.ts streams the walker lines from it). Unset = nothing. */
  tap: ((text: string, atIso: string) => void) | null = null;

  constructor(page: ConsolePage, o: { now?: () => Date } = {}) {
    const now = o.now ?? ((): Date => new Date());
    this.clock = () => now().toISOString();
    page.on('console', (m) => { try { this.add(m.text()); } catch { /* the log must never break the page's event loop */ } });
  }

  /** Feed one console message (the constructor does this for every page message; exported so a test can drive it without a page). */
  add(text: string): void {
    const at = this.clock();
    if (this.tap) { try { this.tap(text, at); } catch { /* a streaming fault must not cost the kept evidence */ } }
    const t = TRACE_LINE.exec(text);
    if (t) {
      let line: string;
      const raw = (): string => JSON.stringify({ k: 'raw', at, text: text.slice(0, LINE_MAX_CHARS) });
      try { line = t[1]!.length > TRACE_LINE_MAX_CHARS ? raw() : JSON.stringify({ ...(JSON.parse(t[1]!) as Record<string, unknown>), at }); } catch { line = raw(); }
      this.push(this.events, line, RING_EVENTS);
    } else if (AGENT_LINE.test(text)) {
      this.push(this.lines, `${at} ${redactSecrets(text.length > LINE_MAX_CHARS ? `${text.slice(0, LINE_MAX_CHARS)}...` : text)}`, RING_LINES);
    }
  }

  mark(): number { return this.seq; }

  console(mark: number): { lines: string[]; dropped: number } { return this.since(this.lines, mark, CONSOLE_MAX_BYTES); }

  trace(mark: number): { lines: string[]; dropped: number } { return this.since(this.events, mark, TRACE_MAX_BYTES); }

  private push(ring: Entry[], text: string, cap: number): void {
    ring.push({ seq: ++this.seq, text });
    if (ring.length > cap) ring.splice(0, ring.length - cap);
  }

  private since(ring: readonly Entry[], mark: number, maxBytes: number): { lines: string[]; dropped: number } {
    const all = ring.filter((e) => e.seq > mark).map((e) => e.text);
    const { kept, dropped } = newestWithin(all, maxBytes);
    return { lines: kept, dropped };
  }
}

/** console.txt: a header line when older lines were left out, then the lines. Empty text when the page said nothing. */
export function consoleText(c: { lines: string[]; dropped: number }): string {
  if (c.lines.length === 0 && c.dropped === 0) return '';
  return `${c.dropped > 0 ? `# ${c.dropped} earlier line(s) left out: only the newest ${CONSOLE_MAX_BYTES} bytes are kept\n` : ''}${c.lines.join('\n')}\n`;
}

/** travel-trace.jsonl: a `truncated` line when older events were left out, then the events. Empty text when the attempt had no trip. */
export function traceText(t: { lines: string[]; dropped: number }): string {
  if (t.lines.length === 0 && t.dropped === 0) return '';
  return `${t.dropped > 0 ? `${JSON.stringify({ k: 'truncated', dropped: t.dropped, keptBytes: TRACE_MAX_BYTES })}\n` : ''}${t.lines.join('\n')}\n`;
}

/**
 * records.json: what the attempt did, as `{ guide, attempt, round, result, classification, failure, steps }`. When the text would pass RECORDS_MAX_BYTES the steps
 * are cut to the first ones that fit and `stepsLeftOut` says how many went.
 */
export function recordsText(head: { guide: string; attempt: number; round: number; result: string; classification: string | null; failure: unknown }, steps: readonly StepRecord[], maxBytes = RECORDS_MAX_BYTES): string {
  const f = head.failure as { reason?: unknown } | null;
  const clamped = f !== null && typeof f === 'object' && typeof f.reason === 'string' && f.reason.length > FAILURE_REASON_MAX_CHARS ? { ...f, reason: `${f.reason.slice(0, FAILURE_REASON_MAX_CHARS)}... (cut)` } : head.failure;
  const render = (n: number): string => JSON.stringify({ ...head, failure: clamped, steps: steps.slice(0, n), ...(n < steps.length ? { stepsLeftOut: steps.length - n } : {}) }, null, 1) + '\n';
  let text = render(steps.length);
  if (bytes(text) <= maxBytes) return text;
  let lo = 0;
  let hi = steps.length;
  while (lo < hi) { // the most steps that fit
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(render(mid)) <= maxBytes) lo = mid; else hi = mid - 1;
  }
  text = render(lo);
  return text;
}

/**
 * Write `files` (name -> text) into `dir` (created). A name with a path separator is refused. Each text passes through `redactSecrets` and then `mask` (a parallel
 * run's session passwords). A file whose text is empty is not written. Returns `dir`.
 */
export function writeAttemptFiles(dir: string, files: Readonly<Record<string, string>>, mask: ((t: string) => string) | null = null): string {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    if (/[\\/]/.test(name)) throw new Error(`attempt file name "${name}" must not contain a path separator`);
    if (text === '') continue;
    const clean = redactSecrets(text);
    writeFileSync(join(dir, name), mask === null ? clean : mask(clean));
  }
  return dir;
}

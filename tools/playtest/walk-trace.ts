/**
 * The walker's decisions in the run log AS THEY HAPPEN, so a run that is cancelled still leaves evidence (`sim cancel` sends SIGTERM; before this, console.txt was only
 * written when an attempt ended, so tool.log said nothing but "step item (real) ...").
 *  - `WalkTrace`: takes the page's console lines (PageLog's tap), keeps the walker and travel ones (`walk:`, `geo route`, `[dwAgentTravel]`, door, stall and refusal lines of
 *    AgentApi.ts), and writes them with a `[walk]` prefix and the page time. Identical consecutive lines collapse into one `(xN)` note, and a per-second cap keeps a chatty loop
 *    from flooding the log.
 *  - `StepHeartbeat`: while a step is pending longer than HEARTBEAT_AFTER_MS, a line every HEARTBEAT_EVERY_MS with the body position (when the port can read it), the last
 *    walker line and the elapsed time.
 *  - `AttemptFlush`: remembers the attempt in flight, so a signal can write its console.txt (marked PARTIAL) before the process exits.
 */
import { consoleText, type PageEvidence } from './evidence.ts';

/** The step heartbeat starts when a step has been pending this long ... */
export const HEARTBEAT_AFTER_MS = 15_000;
/** ... and repeats at this interval until the step ends. */
export const HEARTBEAT_EVERY_MS = 10_000;
/** At most this many walker lines are written in one second; the rest are counted and noted. */
export const WALK_LINES_PER_SECOND = 10;
/** One streamed walker line is cut to this many characters. */
export const WALK_LINE_MAX_CHARS = 300;
/** How long a heartbeat waits for the body position before it prints without one. */
export const BODY_READ_MS = 3000;

const AGENT_LINE = /^\[AC:Agent\]|\[dwAgent(?:Travel|Autoplay)\]/;
const TRACE_EVENT = /\[dwAgentTravel\] trace \{/;
/** What makes an agent line a walker line: the walk's own `walk:` and `walk leg` lines, the route and travel controller lines, doors, stalls, stuck bodies and refusals. */
const WALKER = /\bwalk\b|geo route|\[dwAgentTravel\]|\bdoor|\bstall|\bstuck|\brefus|\bUse of\b/i;

/** The text of a streamed line when `text` is a walker line, else null. The `[AC:Agent] ` prefix is dropped (the `[walk]` prefix replaces it). */
export function walkerLine(text: string): string | null {
  if (!AGENT_LINE.test(text) || TRACE_EVENT.test(text) || !WALKER.test(text)) return null;
  const body = text.replace(/^\[AC:Agent\] /, '').replace(/\s+/g, ' ').trim();
  return body.length > WALK_LINE_MAX_CHARS ? `${body.slice(0, WALK_LINE_MAX_CHARS)}...` : body;
}

export interface WalkTraceOptions {
  /** Where a finished line goes (the run's stdout, masked and redacted by the caller). */
  write: (line: string) => void;
  /** Wall clock in ms, for the per-second cap. */
  now?: () => number;
  perSecond?: number;
}

export class WalkTrace {
  private readonly write: (line: string) => void;
  private readonly now: () => number;
  private readonly cap: number;
  private last: string | null = null;
  private repeats = 0;
  private second = -1;
  private inSecond = 0;
  private dropped = 0;
  private lastShown: string | null = null;

  constructor(o: WalkTraceOptions) {
    this.write = o.write;
    this.now = o.now ?? Date.now;
    this.cap = o.perSecond ?? WALK_LINES_PER_SECOND;
  }

  /** The newest walker line seen (shown or not), for the heartbeat; null before any. */
  lastLine(): string | null { return this.lastShown; }

  /** Feed one console message with the time it arrived (an ISO string). Lines that are not walker lines are dropped. */
  feed(text: string, atIso: string): void {
    const body = walkerLine(text);
    if (body === null) return;
    this.lastShown = body;
    if (body === this.last) { this.repeats++; return; }
    this.settleRepeats();
    this.last = body;
    const sec = Math.floor(this.now() / 1000);
    if (sec !== this.second) { this.noteDropped(); this.second = sec; this.inSecond = 0; }
    if (this.inSecond >= this.cap) { this.dropped++; return; }
    this.inSecond++;
    this.write(`[walk] ${atIso.slice(11, 23)} ${body}`);
  }

  /** Write the pending collapse and rate-cap notes (the run's end, a heartbeat, a signal). */
  flush(): void { this.settleRepeats(); this.noteDropped(); }

  private settleRepeats(): void {
    if (this.repeats > 0) { this.write(`[walk] (the line above repeated x${this.repeats})`); this.repeats = 0; }
  }

  private noteDropped(): void {
    if (this.dropped > 0) { this.write(`[walk] (${this.dropped} line(s) not shown: more than ${this.cap} a second)`); this.dropped = 0; }
  }
}

export interface HeartbeatOptions {
  write: (line: string) => void;
  /** Where the body stands now (AgentPort.bodyAt); absent or null = the line says no position. */
  bodyAt?: () => Promise<{ cell: number; x: number; y: number; z: number } | null>;
  lastLine?: () => string | null;
  now?: () => number;
}

/** What the executor calls around each step. */
export interface StepWatch { begin(label: string): void; end(): void }

export class StepHeartbeat implements StepWatch {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private gen = 0;
  private t0 = 0;
  private label = '';
  private readonly now: () => number;

  constructor(private readonly o: HeartbeatOptions) { this.now = o.now ?? Date.now; }

  begin(label: string): void {
    this.end();
    this.label = label;
    this.t0 = this.now();
    const gen = this.gen;
    const tick = (delay: number): void => {
      this.timer = setTimeout(() => { void this.beat(gen).finally(() => { if (gen === this.gen) tick(HEARTBEAT_EVERY_MS); }); }, delay);
    };
    tick(HEARTBEAT_AFTER_MS);
  }

  end(): void {
    this.gen++;
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
  }

  private async beat(gen: number): Promise<void> {
    let at = 'position unknown';
    if (this.o.bodyAt) {
      try {
        const b = await Promise.race([this.o.bodyAt(), new Promise<null>((r) => setTimeout(() => r(null), BODY_READ_MS))]);
        if (b) at = `at cell 0x${(b.cell >>> 0).toString(16)} (${b.x.toFixed(1)}, ${b.y.toFixed(1)}, ${b.z.toFixed(1)})`;
      } catch { /* a heartbeat never fails the step */ }
    }
    if (gen !== this.gen) return; // the step ended while the body was being read
    const last = this.o.lastLine?.() ?? null;
    this.o.write(`[walk] heartbeat: step ${this.label} pending ${Math.round((this.now() - this.t0) / 1000)} s, ${at}; last walker line: ${last ?? '(none)'}`);
  }
}

/** The files a signal writes for the attempt in flight. */
export interface AttemptFlushOptions {
  evidence: PageEvidence;
  /** Write the partial console.txt and travel-trace.jsonl too (default true; a run with no walk trace writes only its records). */
  console?: boolean;
  /** Write the files under the attempt key (synchronous: a signal handler must not await). */
  write: (key: string, files: Record<string, string>) => void;
}

export class AttemptFlush {
  private cur: { key: string; mark: number; records?: (why: string) => string } | null = null;
  constructor(private readonly o: AttemptFlushOptions) {}

  start(key: string, mark: number, records?: (why: string) => string): void { this.cur = { key, mark, ...(records ? { records } : {}) }; }
  /** The attempt is saving its own files (or is over): nothing partial is owed. */
  end(): void { this.cur = null; }

  /** Write what the attempt in flight has collected so far: records.json (its steps, actions and notes), and a PARTIAL console.txt and travel-trace.jsonl. Returns the key written, or null when no attempt is in flight. */
  flushPartial(why: string): string | null {
    const c = this.cur;
    if (c === null) return null;
    this.cur = null;
    const files: Record<string, string> = {};
    if (c.records) files['records.json'] = c.records(why);
    if (this.o.console !== false) {
      const text = consoleText(this.o.evidence.console(c.mark));
      const trace = this.o.evidence.trace(c.mark);
      files['console.txt'] = `# PARTIAL: ${why}; the attempt had not ended, so this is only what was collected so far\n${text}`;
      if (trace.lines.length > 0) files['travel-trace.jsonl'] = `${trace.lines.join('\n')}\n`;
    }
    this.o.write(c.key, files);
    return c.key;
  }
}

/**
 * ShardControl: the bot's side of ACE's `/test` command family (WaffleACE #2657), for automated live playtests on a LOCAL or SIM shard.
 *
 * Wire (ACE `Source/ACE.Server/AutoTest/AutoTestReply.cs`): one chat line per reply, ChatMessageType 0x1C,
 *   `@@T1 <seq|-> <verb> <PASS|FAIL|OK|PEND|ERR> [reason] k=v k=v ...`
 * ASCII, at most 250 characters, values percent-encoded for space , : = % and every byte outside 0x21..0x7E. A reply too long for one line is
 * several lines that each carry `p=<i>/<n>`; a list's items are `name:count` joined by ','. A closed gate answers `@@T1 <seq> gate ERR disabled`.
 *
 * Which command prefix reaches ACE: BOTH `@test ...` and `/test ...`. The web client's OnChatCommand rewrites a leading '/' to '@'
 * (packages/renderer/src/chat/commands/CommandSystem.ts onChatCommand), `test` is neither a retail command nor a channel alias, so doCommand
 * sends the whole line to the server as Event_Talk (`eventTalk`), and ACE's GameActionTalk treats a message starting with '@' as a command.
 * The default here is `@test` (one hop fewer). The agent API's own `say` refuses a leading '@' (AgentApi.ts), so the first sender goes through
 * the page's `acDebug.sendChat`, which is installed in a Vite dev page and in a build with `?debug` + VITE_ACJS_URL_OVERRIDES=1
 * (packages/renderer/src/utils/debugTools.ts), the same builds that carry the agent TEST build.
 *
 * Everything here is injectable (the sender, the chat source, the clock), so the parser and the waiting logic are tested with fakes
 * (tests/verify-playtest-shard-control.ts); only `acDebugSender`, `FileChatTail` and `PageConsoleChatSource` touch a real page or file.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** The reply prefix ACE stamps on every /test line (`AutoTestReply.Prefix`). */
export const REPLY_PREFIX = '@@T1';
/** The chat command that reaches ACE (see the header: `/test` works too). */
export const DEFAULT_COMMAND = '@test';

export type ReplyStatus = 'PASS' | 'FAIL' | 'OK' | 'PEND' | 'ERR';
const STATUSES: readonly string[] = ['PASS', 'FAIL', 'OK', 'PEND', 'ERR'];

/** One parsed reply line (a page of a longer reply is one of these, with `page` set). */
export interface ReplyLine {
  /** The echoed `#seq`, or null for `-` (a reply to a command that carried none). */
  seq: string | null;
  verb: string;
  status: ReplyStatus;
  reason: string | null;
  /** Decoded `k=v` pairs, in order, `p` excluded. A repeated key keeps its last value. */
  kv: Record<string, string>;
  /** `p=i/n` when the reply is paged. */
  page: { i: number; n: number } | null;
  /** The line as parsed (from the prefix on). */
  raw: string;
}

/** The result a caller gets: a whole reply, pages reassembled. */
export interface ShardResult {
  seq: string;
  verb: string;
  status: ReplyStatus;
  reason: string | null;
  kv: Record<string, string>;
  /** Every line that made up the reply (one unless paged). */
  lines: string[];
}

/** Decode `%XX` escapes as UTF-8 bytes (AutoTestReply.Encode writes non-ASCII as its UTF-8 bytes). A malformed escape stays literal. */
export function percentDecode(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x25 && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; continue; }
    if (c < 0x80) bytes.push(c);
    else for (const b of Buffer.from(s[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The inverse, for tests and for building a command argument safely: encodes exactly what AutoTestReply.Encode does. */
export function percentEncode(s: string): string {
  let out = '';
  for (const b of Buffer.from(s, 'utf8')) {
    out += b < 0x21 || b > 0x7e || b === 0x2c || b === 0x3a || b === 0x3d || b === 0x25 ? `%${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b);
  }
  return out;
}

/** The daemon's chat log writes `<iso time> <chat text>`; the text is what the game showed. */
const LOG_TIME = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;

/**
 * Parse one chat line. The prefix must START the chat text (after the daemon log's timestamp, which is stripped): a line another player
 * typed arrives as `Bob says, "..."` or `You say, "..."`, so a prefix inside speech is never a reply. Null for a line that is not a
 * /test reply (other chat, a half line, an unknown status).
 */
export function parseReplyLine(line: string, prefix: string = REPLY_PREFIX): ReplyLine | null {
  const text = line.replace(LOG_TIME, '');
  const at = text.startsWith(prefix) && (text.length === prefix.length || text[prefix.length] === ' ') ? 0 : -1;
  if (at < 0) return null;
  const raw = text.slice(at).replace(/\s+$/, '');
  const toks = raw.split(' ').filter((t) => t.length > 0);
  // [prefix, seq, verb, status, ...rest]
  if (toks.length < 4 || !STATUSES.includes(toks[3])) return null;
  const kv: Record<string, string> = {};
  let reason: string | null = null;
  let page: { i: number; n: number } | null = null;
  for (const t of toks.slice(4)) {
    const eq = t.indexOf('=');
    if (eq < 0) { if (reason === null) reason = percentDecode(t); continue; }
    const k = t.slice(0, eq);
    const v = t.slice(eq + 1);
    const m = k === 'p' ? /^(\d{1,3})\/(\d{1,3})$/.exec(v) : null;
    if (m) { page = { i: Number(m[1]), n: Number(m[2]) }; continue; }
    kv[k] = percentDecode(v);
  }
  return { seq: toks[1] === '-' ? null : percentDecode(toks[1]), verb: percentDecode(toks[2]), status: toks[3] as ReplyStatus, reason, kv, page, raw };
}

/**
 * Join the pages of one reply. A key on every page with one value (the fixed pairs ACE repeats) stays one value; a key whose value differs
 * between pages (the list) is joined with ','. Returns null until all `n` pages are present.
 */
export function assemblePages(pages: readonly ReplyLine[]): ShardResult | null {
  if (pages.length === 0) return null;
  const first = pages[0];
  if (!first.page) return { seq: first.seq ?? '-', verb: first.verb, status: first.status, reason: first.reason, kv: { ...first.kv }, lines: [first.raw] };
  const n = first.page.n;
  const byIndex = new Map<number, ReplyLine>();
  for (const p of pages) if (p.page && p.page.n === n) byIndex.set(p.page.i, p);
  for (let i = 1; i <= n; i++) if (!byIndex.has(i)) return null;
  const ordered = Array.from({ length: n }, (_, k) => byIndex.get(k + 1)!);
  const keys = new Set<string>();
  for (const p of ordered) for (const k of Object.keys(p.kv)) keys.add(k);
  const kv: Record<string, string> = {};
  for (const k of keys) {
    const vals = ordered.map((p) => p.kv[k]).filter((v): v is string => v !== undefined);
    kv[k] = vals.every((v) => v === vals[0]) && vals.length === ordered.length ? vals[0] : vals.join(',');
  }
  return { seq: first.seq ?? '-', verb: first.verb, status: first.status, reason: first.reason, kv, lines: ordered.map((p) => p.raw) };
}

/** Where chat lines come from. `poll` returns the lines that arrived since the last call, oldest first. */
export interface ChatSource {
  poll(): string[] | Promise<string[]>;
  /** Every line seen so far (for a failure dump). */
  recent(count: number): string[];
}

/** An in-memory source (tests, and the base of the console source). */
export class BufferChatSource implements ChatSource {
  private all: string[] = [];
  private cursor = 0;
  push(line: string): void { this.all.push(line); }
  poll(): string[] { const out = this.all.slice(this.cursor); this.cursor = this.all.length; return out; }
  recent(count: number): string[] { return this.all.slice(-count); }
}

/**
 * The daemon's chat log (tools/ac-agent/daemon.ts writes `<profile>.chat.log`, one `<iso time> <chat text>` line per chat line the page printed as
 * `[AC:Chat]`). Reads only what is appended after construction, so a run never sees an earlier run's replies. Needs a diagnostics-on page with
 * the agent API exposed (`agentChatConsoleLine`, dreamweave/automationEntry.ts), which the test build is.
 */
export class FileChatTail implements ChatSource {
  private offset: number;
  private partial = '';
  private all: string[] = [];
  constructor(private readonly path: string) { this.offset = sizeOf(path); }
  poll(): string[] {
    const size = sizeOf(this.path);
    if (size < this.offset) { this.offset = 0; this.partial = ''; } // truncated or replaced
    if (size === this.offset) return [];
    const fd = openSync(this.path, 'r');
    try {
      const buf = Buffer.alloc(size - this.offset);
      const got = readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += got;
      const text = this.partial + buf.subarray(0, got).toString('utf8');
      const parts = text.split('\n');
      this.partial = parts.pop() ?? '';
      const lines = parts.map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
      this.all.push(...lines);
      return lines;
    } finally { closeSync(fd); }
  }
  recent(count: number): string[] { return this.all.slice(-count); }
}
function sizeOf(path: string): number { try { return statSync(path).size; } catch { return 0; } }

/** The slice of a Playwright Page the page-side pieces use (so tests can fake it). */
export interface EvalPage {
  evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  on(event: 'console', fn: (m: { text(): string }) => void): unknown;
}

/** A source that listens to the page's console itself: `[AC:Chat] <text>` lines. An alternative to the daemon's log when it is not at hand. */
export class PageConsoleChatSource extends BufferChatSource {
  constructor(page: Pick<EvalPage, 'on'>) {
    super();
    page.on('console', (m) => { const t = m.text(); if (t.startsWith('[AC:Chat] ')) this.push(t.slice(10)); });
  }
}

/** Sends one line of chat as the player. */
export type ChatSender = (text: string) => Promise<void>;

/**
 * The first sender: the page's `window.acDebug.sendChat(text)` (main.ts: `gameUI.callbacks.onChatSend`, the path the chat box uses). Throws a
 * clear error when `acDebug` is not there (a production-shaped page without `?debug`).
 */
export function acDebugSender(page: Pick<EvalPage, 'evaluate'>): ChatSender {
  return async (text) => {
    const ok = await page.evaluate((t: string) => {
      const d = (window as unknown as { acDebug?: { sendChat?: (s: string) => void } }).acDebug;
      if (!d || typeof d.sendChat !== 'function') return false;
      d.sendChat(t);
      return true;
    }, text);
    if (!ok) throw new SenderUnavailable('window.acDebug.sendChat is not on this page: open it with ?debug on a VITE_ACJS_URL_OVERRIDES=1 build, or on the Vite dev server');
  };
}

/** The chat line cannot be sent from this page (no `window.acDebug.sendChat`): a setup problem, not a quest failure. */
export class SenderUnavailable extends Error {
  constructor(message: string) { super(message); this.name = 'SenderUnavailable'; }
}

export class ShardTimeout extends Error {
  constructor(readonly command: string, readonly waitedMs: number, readonly seen: string[]) {
    super(`no matching "${REPLY_PREFIX}" reply to "${command}" within ${waitedMs} ms (${seen.length} other line(s) seen)`);
  }
}

export interface ShardControlOptions {
  send: ChatSender;
  chat: ChatSource;
  /** `@test` (default) or `/test`. */
  command?: string;
  /** The reply prefix to match (default `@@T1`). */
  replyPrefix?: string;
  /** Per call, ms (default 8000). */
  timeoutMs?: number;
  pollMs?: number;
  /** Prefix of the generated seq tokens (at most 8 of letters, digits, `_`, `-`). Default `g` + 4 random base36 characters per instance, so a seq cannot be guessed. */
  seqPrefix?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface CallOptions {
  timeoutMs?: number;
  /** A PEND reply (placements still loading) is retried this many times, `pendDelayMs` apart. Default 0. */
  pendRetries?: number;
  pendDelayMs?: number;
  /** Checked before each send and each retry; true throws, so a timed-out step stops talking to the server. */
  cancelled?: () => boolean;
}

/** `g` + 4 random base36 characters (crypto), fresh per ShardControl. */
export function randomSeqPrefix(bytes: (n: number) => Buffer = randomBytes): string {
  let out = 'g';
  for (const b of bytes(4)) out += (b % 36).toString(36);
  return out;
}

/** What an admin command answered: `ok` when the expected confirmation line came, with that line; otherwise why not (a failure line the server printed, or the silence). */
export interface AdminResult { ok: boolean; text: string }

export class ShardControl {
  private n = 0;
  private readonly command: string;
  private readonly prefix: string;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly seqPrefix: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ShardControlOptions) {
    this.command = opts.command ?? DEFAULT_COMMAND;
    this.prefix = opts.replyPrefix ?? REPLY_PREFIX;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.pollMs = opts.pollMs ?? 100;
    this.seqPrefix = opts.seqPrefix ?? randomSeqPrefix();
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    if (!/^[A-Za-z0-9_-]{0,8}$/.test(this.seqPrefix)) throw new Error('seqPrefix must be at most 8 of letters, digits, _ and -');
  }

  /** The next unique seq token (ACE accepts 1-16 of [A-Za-z0-9_-]). */
  nextSeq(): string { return `${this.seqPrefix}${++this.n}`; }

  /** `call('assert', 'step', guide, step, 'done')` sends `@test #g1 assert step <guide> <step> done` and returns the matching reply. */
  async call(verb: string, args: readonly (string | number)[] = [], o: CallOptions = {}): Promise<ShardResult> {
    const retries = o.pendRetries ?? 0;
    for (let attempt = 0; ; attempt++) {
      if (o.cancelled?.()) throw new Error('cancelled');
      const res = await this.callOnce(verb, args, o.timeoutMs ?? this.timeoutMs);
      if (res.status !== 'PEND' || attempt >= retries) return res;
      await this.sleep(o.pendDelayMs ?? 1500);
    }
  }

  private async callOnce(verb: string, args: readonly (string | number)[], timeoutMs: number): Promise<ShardResult> {
    for (const a of [verb, ...args]) if (!/^[\x21-\x7e]+$/.test(String(a))) throw new Error(`argument "${a}" must be printable ASCII with no spaces`);
    const seq = this.nextSeq();
    const line = `${this.command} #${seq} ${[verb, ...args].join(' ')}`;
    const seen: string[] = [];
    // Whatever is already in the chat was said before this command existed: it can never be its reply.
    for (const old of await this.opts.chat.poll()) seen.push(old);
    await this.opts.send(line);
    const start = this.now();
    const mine: ReplyLine[] = [];
    for (;;) {
      for (const text of await this.opts.chat.poll()) {
        const r = parseReplyLine(text, this.prefix);
        // Only a reply to THIS command: its seq, and its verb (ACE answers `assert step` with `assert-step`; a closed gate or a parse error says `gate` / `-`).
        if (r && r.seq === seq && replyVerbMatches(verb, r)) mine.push(r);
        else seen.push(text);
      }
      const done = assemblePages(mine);
      if (done) return done;
      if (this.now() - start >= timeoutMs) throw new ShardTimeout(line, this.now() - start, seen.slice(-10));
      await this.sleep(this.pollMs);
    }
  }

  /**
   * Send one ordinary ACE admin command (`@setproperty PropertyBool.X false`, any Developer command that is not a `/test` verb) and wait for the server's own chat line
   * about it: `ok` with the first line matching `expect`, or not ok with the first line matching `fail` (the server refused), or not ok when neither came within
   * `timeoutMs`. Such a command has no `@@T1` reply and no seq, so the answer is read from the chat the command's own output goes to; lines already in the chat before
   * the send are never an answer.
   */
  async admin(line: string, o: { expect: RegExp; fail?: RegExp; timeoutMs?: number; cancelled?: () => boolean }): Promise<AdminResult> {
    if (!/^@[\x20-\x7e]+$/.test(line)) throw new Error('an admin command must start with @ and be printable ASCII on one line');
    if (o.cancelled?.()) throw new Error('cancelled');
    const timeoutMs = o.timeoutMs ?? this.timeoutMs;
    await this.opts.chat.poll();
    await this.opts.send(line);
    const start = this.now();
    for (;;) {
      for (const raw of await this.opts.chat.poll()) {
        const text = raw.replace(LOG_TIME, '');
        if (o.expect.test(text)) return { ok: true, text };
        if (o.fail?.test(text)) return { ok: false, text: `the server answered: ${text}` };
      }
      if (o.cancelled?.()) throw new Error('cancelled');
      if (this.now() - start >= timeoutMs) return { ok: false, text: `no confirmation of "${line}" within ${timeoutMs} ms` };
      await this.sleep(this.pollMs);
    }
  }

  /**
   * Repeat `call` until its status is `want` (default PASS) or `timeoutMs` passes (an assert that is still FAIL while the server finishes an
   * emote). Returns the last reply; the caller decides what a non-`want` last reply means.
   */
  async until(verb: string, args: readonly (string | number)[], o: { want?: ReplyStatus; timeoutMs?: number; everyMs?: number; cancelled?: () => boolean; stopOn?: readonly ReplyStatus[] } = {}): Promise<ShardResult> {
    const want = o.want ?? 'PASS';
    const start = this.now();
    for (;;) {
      const res = await this.call(verb, args, { cancelled: o.cancelled });
      // `stopOn`: a status that will not change by waiting (ERR unknownstep): return it at once instead of polling it for the whole timeout.
      if (res.status === want || o.stopOn?.includes(res.status) || this.now() - start >= (o.timeoutMs ?? 20_000)) return res;
      await this.sleep(o.everyMs ?? 1500);
    }
  }

  /**
   * Poll the chat source once and keep what came (it joins `recentChat`). The source only reads when something polls it, and a long agent action (a travel) makes no
   * shard call meanwhile, so a failure dump calls this first to have the lines that arrived during it.
   */
  async drainChat(): Promise<void> { await this.opts.chat.poll(); }

  /** The last chat lines the source saw, for a failure dump. */
  recentChat(count = 30): string[] { return this.opts.chat.recent(count); }
}

/** Whether a reply's verb answers the verb that was sent: the first word of ACE's `verb-subverb` equals it, or it is a gate / parse-error ERR. */
export function replyVerbMatches(sent: string, r: Pick<ReplyLine, 'verb' | 'status'>): boolean {
  if (r.verb.split('-')[0] === sent) return true;
  return r.status === 'ERR' && (r.verb === 'gate' || r.verb === '-');
}

/** A one-line description of a reply, for logs and failure messages. */
export function describeResult(r: ShardResult): string {
  const kv = Object.entries(r.kv).map(([k, v]) => `${k}=${v}`).join(' ');
  return `${r.verb} ${r.status}${r.reason ? ` ${r.reason}` : ''}${kv ? ` ${kv}` : ''}`;
}

/**
 * run-guides --sessions N: the pure parts. One browser, one tab per session, each tab its own test account; the selected guides are split across the
 * sessions with the existing `--shard` rule (session k plays shard k/N), and the per-session results are merged into ONE report.
 *
 * Nothing here touches a browser, a shard or the disk: account parsing from the environment, the split, the round split of a chain, the merge of the
 * per-session records, the viewport rule and the daemon profile names. tools/playtest/run-guides.ts wires them to the live session plumbing.
 *
 * `--sessions 1` (the default) never goes through the merge: its plans, report.json and summary.md are exactly what they were before this module existed.
 */
import { defaultAccount } from '../lib/account-lock.ts';
import { shardSlice } from './run-data.ts';
import { buildReport, recordKey, type GuideRecord, type Report, type ReportHeader } from './report.ts';

export class ParallelError extends Error {}

/** At most this many tabs: memory is linear in sessions (about 2.5 GB each at the default viewport, measured 2026-12-12) and the live port is the other cap. */
export const MAX_SESSIONS = 8;

/** The tab size when --sessions > 1 and no --viewport is given (saves about 180 MB per session against the 1568x775 default, measured 2026-12-12). */
export const PARALLEL_VIEWPORT = { width: 640, height: 400 } as const;

export interface Viewport { width: number; height: number }

/** `WxH` (or `W x H`, any case of x) in pixels, 200-4096 each; null when malformed. */
export function parseViewport(s: string): Viewport | null {
  const m = /^(\d{3,4})\s*[xX]\s*(\d{3,4})$/.exec(s.trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  return width >= 200 && height >= 200 && width <= 4096 && height <= 4096 ? { width, height } : null;
}

/** The viewport a run uses: the explicit one, else 640x400 for a parallel run, else undefined (game-session.ts's own DEFAULT_VIEWPORT, unchanged). */
export function effectiveViewport(explicit: Viewport | null, sessions: number): Viewport | undefined {
  return explicit ?? (sessions > 1 ? { ...PARALLEL_VIEWPORT } : undefined);
}

/** One session's login. The password is never printed; `password` defaults to the account name, as game-session.ts's gameUrl does. */
export interface SessionLogin {
  /** 1-based. */
  session: number;
  account: string;
  password: string;
  /** The character the daemon drives; null = read it from the tab after it enters the world (the account's only character). */
  character: string | null;
}

/**
 * The logins of sessions 1..n from the environment, the way a single run reads them: session 1 is AC_ACCOUNT (else the tool default account),
 * AC_PASSWORD (else the account name) and `character1` (--character / AC_CHARACTER); session k > 1 is AC_ACCOUNT_k, AC_PASSWORD_k (else the account name)
 * and AC_CHARACTER_k (else the account's only character, found after entry). Every account is lower-cased for the duplicate check only.
 * Throws ParallelError naming every problem (a missing or repeated account, an AC_URL that names one account).
 */
export function parseSessionLogins(env: NodeJS.ProcessEnv, n: number, character1: string | null, platform: NodeJS.Platform = process.platform): SessionLogin[] {
  const problems: string[] = [];
  const pick = (k: string): string | undefined => { const v = env[k]; return v === undefined || v.trim() === '' ? undefined : v.trim(); };
  if (n > 1 && env.AC_URL) problems.push('AC_URL names one account and so cannot serve several sessions: unset it (AC_BASE and AC_BRIDGE still apply)');
  const out: SessionLogin[] = [];
  for (let k = 1; k <= n; k++) {
    const account = k === 1 ? (pick('AC_ACCOUNT') ?? defaultAccount({ env: {}, platform })) : pick(`AC_ACCOUNT_${k}`);
    if (account === undefined) { problems.push(`AC_ACCOUNT_${k} is not set: session ${k} of ${n} needs its own test account`); continue; }
    const password = (k === 1 ? pick('AC_PASSWORD') : pick(`AC_PASSWORD_${k}`)) ?? account;
    const character = k === 1 ? character1 : pick(`AC_CHARACTER_${k}`) ?? null;
    out.push({ session: k, account, password, character });
  }
  const seen = new Map<string, number>();
  for (const l of out) {
    const key = l.account.toLowerCase();
    const first = seen.get(key);
    if (first !== undefined) problems.push(`sessions ${first} and ${l.session} both log in as ${l.account}: a second login takes the first one over`);
    else seen.set(key, l.session);
  }
  if (problems.length > 0) throw new ParallelError(`--sessions ${n}: ${problems.join('; ')}`);
  return out;
}

/** Every secret of the logins (passwords of 4+ characters, plain and URL-encoded), for masking text that might carry one. A password equal to its account name (the default) is no secret and is left alone: masking it would also hide the account name. */
export function loginSecrets(logins: readonly SessionLogin[]): string[] {
  const out = new Set<string>();
  for (const l of logins) if (l.password.length >= 4 && l.password !== l.account) { out.add(l.password); out.add(encodeURIComponent(l.password)); }
  return [...out];
}

/** Masks every login password in `text`. */
export function maskLogins(text: string, logins: readonly SessionLogin[]): string {
  let t = text;
  for (const s of loginSecrets(logins)) t = t.split(s).join('***');
  return t;
}

/** The ac-agent daemon profile of session `k` of `n`: the plain profile when there is one session, else `<profile>-s<k>`. */
export function sessionProfile(profile: string, k: number, n: number): string {
  return n === 1 ? profile : `${profile}-s${k}`;
}

/** Session k's share of the guide ids: shard k/n (every n-th from the k-th). */
export function sessionIds(ids: readonly string[], k: number, n: number): string[] {
  return shardSlice(ids, { i: k, n });
}

/**
 * How many sessions to open: `want`, but never more than there are guides (non-chain) or rounds (chain): a session with nothing to run would
 * cost 2.5 GB for nothing.
 */
export function effectiveSessions(want: number, work: number): number {
  return Math.max(1, Math.min(want, work));
}

/** The number of chain rounds session `k` of `n` runs out of `total`: rounds k, k+n, k+2n, ... */
export function roundsForSession(total: number, k: number, n: number): number {
  return total < k ? 0 : Math.floor((total - k) / n) + 1;
}

/** The report round (1-based) of session `k`'s `local`-th round: local 1 is round k, local 2 is round k+n. */
export function globalRound(k: number, n: number, local: number): number {
  return (local - 1) * n + k;
}

/** Splits a record key (`id` or `id#N`) into the id and its round (1 for a plain id). */
export function splitKey(key: string): { id: string; round: number } {
  const m = /^(.*)#(\d+)$/.exec(key);
  return m ? { id: m[1], round: Number(m[2]) } : { id: key, round: 1 };
}

/** The keys a session has to run before it has run anything: `rounds` rounds of `ids` (round-major, as runBatch and runChain order them), minus the keys a resume already recorded. */
export function initialPending(ids: readonly string[], rounds: number, done: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let r = 1; r <= rounds; r++) for (const id of ids) { const k = recordKey(id, r); if (!done.has(k)) out.push(k); }
  return out;
}

/** One session's state at some moment: its records so far, the keys it still has to run, and how it ended (if it did). */
export interface SessionPart {
  session: number;
  guides: readonly GuideRecord[];
  pending: readonly string[];
  aborted: Report['aborted'];
}

export interface MergeOptions {
  /** The guide ids in selection order (a chain: link order): records and pending keys are ordered round first, then by this. */
  order: readonly string[];
  /** A chain split by rounds: each session numbered its rounds from 1, so they are renumbered to the report's rounds. */
  chain?: { total: number; sessions: number };
}

export interface Merged { guides: GuideRecord[]; pending: string[]; aborted: Report['aborted'] }

/**
 * The one report of several sessions. Every record gets its `session`; in a chain run the per-session round numbers become the report's rounds (and
 * `repeat` is always set, because the merged run repeats). Records and pending keys are ordered round, then selection order, then session. The merged
 * `aborted` is the first aborted session's, with every aborting session named in the reason; its guide key is renumbered like the records.
 */
export function mergeParts(parts: readonly SessionPart[], o: MergeOptions): Merged {
  const index = new Map(o.order.map((id, i) => [id, i]));
  const rank = (id: string): number => index.get(id) ?? o.order.length;
  const renumber = (session: number, round: number): number => (o.chain ? globalRound(session, o.chain.sessions, round) : round);
  const keyed: Array<{ round: number; rank: number; session: number; rec: GuideRecord }> = [];
  const pend: Array<{ round: number; rank: number; session: number; key: string }> = [];
  for (const p of parts) {
    for (const g of p.guides) {
      const round = renumber(p.session, g.repeat ?? 1);
      const rec: GuideRecord = { ...g, session: p.session };
      if (o.chain) rec.repeat = round;
      keyed.push({ round, rank: rank(g.id), session: p.session, rec });
    }
    for (const k of p.pending) {
      const { id, round: local } = splitKey(k);
      const round = renumber(p.session, local);
      pend.push({ round, rank: rank(id), session: p.session, key: o.chain ? `${id}#${round}` : k });
    }
  }
  const byOrder = <T extends { round: number; rank: number; session: number }>(a: T, b: T): number => a.round - b.round || a.rank - b.rank || a.session - b.session;
  keyed.sort(byOrder);
  pend.sort(byOrder);
  const aborting = parts.filter((p) => p.aborted !== null).sort((a, b) => a.session - b.session);
  let aborted: Report['aborted'] = null;
  if (aborting.length > 0) {
    const first = aborting[0];
    let guide = first.aborted!.guide;
    if (guide !== null && o.chain) { const s = splitKey(guide); guide = recordKey(s.id, renumber(first.session, s.round)); }
    aborted = { guide, reason: aborting.map((p) => `session ${p.session}: ${p.aborted!.reason}`).join('; ') };
  }
  return { guides: keyed.map((k) => k.rec), pending: pend.map((p) => p.key), aborted };
}

/** The `--resume` report's records that belong to session `k`'s slice of `ids` (a plain run resumes everything; a split run resumes each slice in its own session). */
export function resumeSlice(resume: Report, ids: readonly string[], k: number, n: number): Report {
  const mine = new Set(sessionIds(ids, k, n));
  return { ...resume, guides: resume.guides.filter((g) => mine.has(g.id)) };
}

/** The first guidesSha any session reported, or null. */
export function firstSha(shas: ReadonlyArray<string | null>): string | null {
  return shas.find((s) => s !== null) ?? null;
}

/** One line per session for the console and the report: who plays what. */
export function sessionLines(logins: readonly SessionLogin[], counts: ReadonlyArray<number>, characters: ReadonlyArray<string | null>): string[] {
  return logins.map((l, i) => `[run] session ${l.session}: ${characters[i] ?? l.character ?? '(only character of the account)'} - ${counts[i]} guide${counts[i] === 1 ? '' : 's'}`);
}

/**
 * The one report of a parallel run, kept current as the sessions report progress: each session's latest state is held here, merged on every update, and
 * handed to `write` (the CLI's writeReport). `header` is read at each build, so the characters learned after the sessions opened show up in later writes.
 */
export class ParallelReport {
  private readonly parts = new Map<number, SessionPart>();

  constructor(private readonly o: MergeOptions & { header: ReportHeader; write: (r: Report) => void }) {}

  /** A session's state before it reports anything: its records so far (a resume) and the keys it has to run. */
  init(session: number, pending: readonly string[], guides: readonly GuideRecord[] = []): void {
    this.parts.set(session, { session, guides, pending, aborted: null });
  }

  /** The session's latest state (what runBatch / runChain pass to onProgress); rewrites the report. */
  update(session: number, guides: readonly GuideRecord[], pending: readonly string[], aborted: Report['aborted']): void {
    this.parts.set(session, { session, guides: [...guides], pending: [...pending], aborted });
    this.o.write(this.build());
  }

  /** The session ended abnormally (an exception, not an AbortBatch): keep what it recorded, and say why it stopped. */
  fail(session: number, reason: string): void {
    const p = this.parts.get(session) ?? { session, guides: [], pending: [], aborted: null };
    this.parts.set(session, { ...p, aborted: p.aborted ?? { guide: null, reason } });
    this.o.write(this.build());
  }

  merged(): Merged { return mergeParts([...this.parts.values()], this.o); }

  build(): Report {
    const m = this.merged();
    return buildReport(this.o.header, m.guides, m.aborted, m.pending);
  }
}

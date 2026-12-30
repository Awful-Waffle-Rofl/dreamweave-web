/**
 * The playtest run report: `report.json` (schema 1) and `summary.md`, written under `verification/playtest/<utc>-<label>/` (gitignored). Pure
 * builders and a renderer, plus the three small disk writers (`writeReport`, `writeFailureFiles`, `loadReport`).
 *
 *   { schema: 1, runId, label, startedAt, server: { guidesSha, playbookSha }, clientSha, character,
 *     guides: [ { id, repeat?, tier, mode, attempt, result, flaky, classification, ms,
 *                 steps: [ { id, mode, pre, post, actions, stampDiff, ms, travel?, pickups?, dialogs? } ], fallbackSteps?,
 *                 failure: { step, reason, dumpDir } | null, firstFailure?: { step, reason, dumpDir } } ],
 *     totals: { guides, pass, wired, fail, skipped, flaky, ms, byClassification, travel?, pickups?, actErrorButDone?, dialogs? },
 *     aborted: { guide, reason } | null, pending: [ids not run] }
 *
 * `result`: data-gap (the world data lacks what the guide step needs: neither pass nor fail, see `Classification`) | pass (plan mode `full` and every assertion held) | wired (held, but the plan used a shortcut: the shard wrote an outcome the guide's
 * own mechanism was not exercised for) | fail | skipped (not run to a verdict: the server refused to track it, the plan has nothing to run, or a chain
 * stopped before it). `classification` says why it did not pass (null for pass and wired): setup | guide-data | content | runner | env | strict (a strict run only: the
 * failure reason starts with `skip:<verb>`, `fallback:<why>` or `notpresent`, see strict.ts) | data-gap (the world data lacks something the guide step needs, e.g. `door-unopenable`:
 * a finding on the guide step's instructions, not a walker or step defect; summary.md lists it under "Missing data: guide steps to fix", apart from "Failures").
 * An aborted batch lists the guide it was on in `aborted.guide`; that guide is NOT in `guides`, so `--resume` runs it again.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GuideMode, SetupItem, StepMode } from './planner.ts';
import type { LootPhases } from './fight.ts';
import { redactSecrets } from './runner-core.ts';
import type { GuideTier } from './playbook.ts';

export type GuideResult = 'pass' | 'wired' | 'fail' | 'skipped' | 'data-gap';
export type Classification = 'setup' | 'guide-data' | 'content' | 'runner' | 'env' | 'strict' | 'data-gap';
export const CLASSIFICATIONS: readonly Classification[] = ['setup', 'guide-data', 'content', 'runner', 'env', 'strict', 'data-gap'];

export interface StampDiffEntry {
  name: string;
  /** The count before the action, null when the stamp did not exist. */
  from: number | null;
  /** The count after, null when it was erased. */
  to: number | null;
}

/** `latched`: not checked, because an unplanned earlier effect had already latched a later step (see executor.ts). */
export type AssertOutcome = 'pass' | 'fail' | 'none' | 'latched';
export type PostOutcome = AssertOutcome | 'deferred-pass' | 'deferred-fail' | 'deferred-pending';

/** One `travel` action of a step (planner `--travel`): the server `navto` plus the agent following the route. */
export interface TravelTrace {
  /** `arrived`: the agent walked the route. `failed`: the navto was refused or the walk failed, and the action's fallback (the Phase 1 goto) ran. */
  outcome: 'arrived' | 'failed';
  /** Why it failed: the navto's ERR reason (`noroute`, `otherrealm`, ...), `noreply`, or the follower's typed reason (`stuck`, `timeout`, ...); null when it arrived. */
  reason: string | null;
  fallbackUsed: boolean;
  elapsedMs: number;
}

/** One `pickUp` action of a step (planner `--pickups`). */
export interface PickupTrace {
  /** `real`: the agent picked the item up (and the stamp it was to write, if any, appeared). `fallback`: something failed and the Phase 1 action ran. `held`: ifMissing and the item was already carried, so nothing ran. */
  outcome: 'real' | 'fallback' | 'held';
  /** The failure that made it a fallback (`notpresent`, `regen:nogenerator`, `pickup`, `nostamp:<name>`, ...); null for `real` and `held`. */
  reason: string | null;
  fallbackUsed: boolean;
  /** The item was respawned with `regen item` on the way. */
  regen: boolean;
  elapsedMs: number;
}

/** One corpse looted in a `fightLoot` (executor runFight): the reply, where the cycle's time went, and how Auto Fight was held and carried on. */
export interface LootRecord {
  /** The corpse's guid, hex. */
  corpse: string;
  /** Kills counted when it was looted. */
  kill: number;
  ok: boolean;
  /** ac_loot's reply text (at most 300 chars). */
  reply: string;
  /** Held with the run kept (`hold`) or stopped and started again (`restart`), and how long the pause, the loot calls (with their retry wait) and the resume took (ms, runner clock). */
  mode: 'hold' | 'restart';
  pauseMs: number;
  lootMs: number;
  /** The loot call's phases as the page measured them (AgentApi.loot); absent from a page without them. */
  phases?: LootPhases;
  /** Whether the item was in the pack after this corpse. */
  held: boolean;
  /** The resume (or start) after an empty corpse took this long; absent when the item was held (no resume). */
  resumeMs?: number;
}

export interface StepRecord {
  /** Every corpse a fight step looted, in order (absent for a step that looted none). */
  loots?: LootRecord[];
  id: string;
  mode: StepMode;
  pre: AssertOutcome;
  post: PostOutcome;
  /** One line per action: what it was and what came of it. */
  actions: string[];
  /** The stamps the step's agent actions changed (snapshot stamps before and after each one). */
  stampDiff: StampDiffEntry[];
  ms: number;
  /** Set when `pre` is `latched`: the later step that already read done. */
  latchedBy?: string;
  /**
   * An agent act reported a failure, but the shard's post assertion for the step was false before the act and true after it, so the step is counted done
   * (a door that teleports the player while `use` is still walking into it). The step's result is not downgraded: no shortcut stood in.
   */
  actErrorButDone?: boolean;
  /** One entry per `travel` action the step ran (absent without `--travel`). */
  travel?: TravelTrace[];
  /** One entry per `pickUp` action the step ran (absent without `--pickups`). */
  pickups?: PickupTrace[];
  /** The dialogs the page's policy answered or closed during the step, in order: the text (or the closed window's name), the button (`close` for a window) and why (ok-only, rule, default-no, close). Absent when none. */
  dialogs?: DialogTrace[];
}

export interface DialogTrace { text: string; button: string; why: string }

export interface FailureInfo {
  step: string;
  reason: string;
  dumpDir: string | null;
}

/** A creature drop the test GRANTED through the shard (executor runFight): the kill and the loot were played, the dice were not. Only a probabilistic drop is ever granted. */
export interface GrantedDrop {
  /** The plan step the fight belongs to. */
  step: string;
  item: { wcid: number; name: string };
  creature: { wcid: number; name: string };
  /** The creature's drop chance for the item, 0 < chance < 1. */
  chance: number;
  /** Kills this fight had made when the item was given (the corpse of the last one was looted without it). */
  kills: number;
}

export interface GuideRecord {
  id: string;
  /** 1-based round, present only when the run repeats the selection (`--repeat N` with N > 1). */
  repeat?: number;
  tier: GuideTier;
  mode: GuideMode;
  /** The attempt this record is the result of (2 after one retry). */
  attempt: number;
  result: GuideResult;
  /** Passed (or went wired) on a retry. */
  flaky: boolean;
  classification: Classification | null;
  ms: number;
  steps: StepRecord[];
  failure: FailureInfo | null;
  /** For a flaky guide: the failure of the attempt before the one that held. */
  firstFailure?: FailureInfo;
  /** The later step that latched before its turn (an effect the planner does not model); the guide is then `wired`, never `pass`. */
  latchedBy?: string;
  /** The steps where a travel or pickup fallback (the Phase 1 shortcut) ran, or a stuck walk was re-teleported with one; the guide is then `wired`, never `pass`. */
  fallbackSteps?: string[];
  /** Items the plan's setup gave (from `Plan.setupItems`, strict plans); present only when there were some, so a pass with setup-given items is visible. */
  setupItems?: SetupItem[];
  /** Probabilistic creature drops the test granted after a looted corpse without the item (owner ruling 2026-12-22); present only when there were some, so a pass with a grant is not read as a natural drop. */
  granted?: GrantedDrop[];
  /** A parked guide (`Plan.parked`): never attempted (attempt 0), so it does not count against a round. */
  parked?: true;
  /** 1-based session (tab) that played the guide: set only by a `--sessions N` run with N > 1 (tools/playtest/parallel.ts). */
  session?: number;
}

export interface Totals {
  guides: number;
  pass: number;
  wired: number;
  fail: number;
  skipped: number;
  /** Guides that ended `data-gap`: a finding on the guide step, counted apart from `fail`. */
  'data-gap': number;
  flaky: number;
  ms: number;
  byClassification: Record<Classification, number>;
  /**
   * Travel actions run, by outcome (`failed`: the goto fallback ran, or a baked spawn walk did not arrive). Present only when some step ran one. `bakedFailed` (only when above 0)
   * is how many of the failed ones were baked spawn walks (reason `bakedwalk`), which run no goto fallback.
   */
  travel?: { arrived: number; failed: number; bakedFailed?: number };
  /** Pickup actions run: `real` picked up, `fallback` the Phase 1 action ran, `held` skipped as already carried. Present only when some step ran one. */
  pickups?: { real: number; fallback: number; held: number };
  /** Steps whose agent act reported a failure the shard overrode (`StepRecord.actErrorButDone`). Present only when some step had one. */
  actErrorButDone?: number;
  /** Dialogs the page's policy answered or closed (`StepRecord.dialogs`). Present only when some step had one. */
  dialogs?: number;
}

/** One tab of a parallel run: the 1-based session and the character it played (`null` when the run never learned it). */
export interface SessionInfo { session: number; character: string | null; /** The character's level when the run began (null: the sheet could not be read). */ level?: number | null }

export interface Report {
  schema: 1;
  runId: string;
  label: string;
  startedAt: string;
  server: { guidesSha: string | null; playbookSha: string };
  clientSha: string;
  character: string;
  /** The character's level when the run began (its sheet's first line); absent when it could not be read or the run has several sessions (see `sessions`). */
  /** See ReportHeader.protection. */
  protection?: 'protected' | 'attackable';
  /** See ReportHeader.godMode. */
  godMode?: true;
  characterLevel?: number;
  /** Present (true) only in a `--strict` run: no shortcut after setup, so `pass` means the guide was played for real. */
  strict?: true;
  /** Present only in a `--sessions N` run with N > 1: who played in which session. */
  sessions?: SessionInfo[];
  guides: GuideRecord[];
  totals: Totals;
  aborted: { guide: string | null; reason: string } | null;
  /** Guides selected but not run (an abort or --stop-on-fail left them). */
  pending: string[];
}

/** The key a record is resumed by: the guide id, plus the round when the run repeats. */
export const recordKey = (id: string, repeat?: number): string => (repeat !== undefined && repeat > 1 ? `${id}#${repeat}` : id);

export function computeTotals(guides: readonly GuideRecord[]): Totals {
  const t: Totals = { guides: guides.length, pass: 0, wired: 0, fail: 0, skipped: 0, 'data-gap': 0, flaky: 0, ms: 0, byClassification: { setup: 0, 'guide-data': 0, content: 0, runner: 0, env: 0, strict: 0, 'data-gap': 0 } };
  for (const g of guides) {
    t[g.result]++;
    if (g.flaky) t.flaky++;
    t.ms += g.ms;
    if (g.classification !== null) t.byClassification[g.classification]++;
    for (const st of g.steps) {
      for (const x of st.travel ?? []) {
        t.travel ??= { arrived: 0, failed: 0 };
        t.travel[x.outcome]++;
        if (x.outcome === 'failed' && x.reason === 'bakedwalk') t.travel.bakedFailed = (t.travel.bakedFailed ?? 0) + 1;
      }
      for (const x of st.pickups ?? []) { t.pickups ??= { real: 0, fallback: 0, held: 0 }; t.pickups[x.outcome]++; }
      if (st.actErrorButDone) t.actErrorButDone = (t.actErrorButDone ?? 0) + 1;
      if (st.dialogs !== undefined && st.dialogs.length > 0) t.dialogs = (t.dialogs ?? 0) + st.dialogs.length;
    }
  }
  return t;
}

export interface RoundStats {
  /** Rounds with at least one record or pending guide. */
  rounds: number;
  /** Rounds in which every guide held (pass or wired) and none is still pending. */
  held: number;
  /** Held rounds in a row from round 1. */
  streak: number;
}

/** The round a pending key (`id` or `id#N`) belongs to; a plain id is round 1. */
const roundOfKey = (k: string): number => { const m = /#(\d+)$/.exec(k); return m ? Number(m[1]) : 1; };

/**
 * Per-round results of a repeated run, or null when the run did not repeat (no record carries `repeat`). A record with no `repeat` in a repeated run
 * is round 1; a round with a failed, skipped or still pending guide did not hold.
 */
export function roundStats(r: Pick<Report, 'guides' | 'pending'>): RoundStats | null {
  if (!r.guides.some((g) => g.repeat !== undefined)) return null;
  const state = new Map<number, boolean>();
  for (const g of r.guides) {
    if (g.parked) continue;
    const n = g.repeat ?? 1;
    state.set(n, (state.get(n) ?? true) && (g.result === 'pass' || g.result === 'wired'));
  }
  for (const k of r.pending) state.set(roundOfKey(k), false);
  const order = [...state.keys()].sort((a, b) => a - b);
  let streak = 0;
  for (const n of order) { if (state.get(n) !== true) break; streak++; }
  return { rounds: order.length, held: order.filter((n) => state.get(n) === true).length, streak };
}

export interface ReportHeader {
  runId: string;
  label: string;
  startedAt: string;
  guidesSha: string | null;
  playbookSha: string;
  clientSha: string;
  character: string;
  /** The character's level when the run began (see Report.characterLevel). */
  characterLevel?: number;
  /** `--strict` run (see Report.strict). */
  strict?: boolean;
  /** A strict run: whether monsters could target the character (`protected`: they could not, run-setup.ts `protectionFlag`). */
  protection?: 'protected' | 'attackable';
  /** A strict run: every session's character was made a god (`@god`, run-setup.ts `applyGodMode`) before its sheet was read, so the levels here are god levels. */
  godMode?: boolean;
  /** A parallel run's sessions; absent for one session, so a single-session report is unchanged. */
  sessions?: SessionInfo[];
}

export function buildReport(h: ReportHeader, guides: readonly GuideRecord[], aborted: Report['aborted'], pending: readonly string[]): Report {
  return {
    schema: 1, runId: h.runId, label: h.label, startedAt: h.startedAt, server: { guidesSha: h.guidesSha, playbookSha: h.playbookSha }, clientSha: h.clientSha,
    character: h.character, ...(h.characterLevel !== undefined ? { characterLevel: h.characterLevel } : {}), ...(h.strict ? { strict: true as const } : {}), ...(h.protection !== undefined ? { protection: h.protection } : {}), ...(h.godMode ? { godMode: true as const } : {}), ...(h.sessions ? { sessions: h.sessions } : {}), guides: [...guides], totals: computeTotals(guides), aborted, pending: [...pending],
  };
}

/** `<utc>-<label>`: a run id and the run directory's name. The label keeps only [A-Za-z0-9_-]. */
export function runDirName(utc: string, label: string): string {
  const l = label.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
  return l === '' ? utc : `${utc}-${l}`;
}

const sec = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** `\uXXXX` (or `\u{X}` above the BMP) for every character outside printable ASCII: a server `name=` is decoded UTF-8 and must not make summary.md non-ASCII. */
export function asciiEscape(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    out += c >= 0x20 && c <= 0x7e ? ch : c <= 0xffff ? `\\u${c.toString(16).padStart(4, '0')}` : `\\u{${c.toString(16)}}`;
  }
  return out;
}

/** The line at the top of summary.md and the console when guides were selected and none held. */
export const NOTHING_HELD_WARNING = (t: Totals): string =>
  `WARNING: no guide held: ${t.fail} failed, ${t.skipped} skipped${t['data-gap'] > 0 ? `, ${t['data-gap']} data-gap` : ''}, 0 passed or wired. NOTHING WAS VERIFIED by this run (exit code 4 when only skips).`;

/** The STRICT header's list of items setup gave, per guide; nothing when no guide's plan gave any. */
function setupItemLines(guides: readonly GuideRecord[]): string[] {
  const rows = guides.filter((g) => g.setupItems !== undefined && g.setupItems.length > 0);
  if (rows.length === 0) return [];
  return ['- items given in setup, not earned in play: ' + rows.map((g) => `${recordKey(g.id, g.repeat)}: ${g.setupItems!.map((i) => `${i.name ?? i.wcid} (${i.wcid}, for ${i.step})`).join(', ')}`).join('; '), ''];
}

/** The STRICT banner. When a guide had a grant it says so: the claim "no give was allowed after setup" is then false for those guides, and a pass there did not earn the item by the drop roll. */
function strictBanner(guides: readonly GuideRecord[]): string {
  const n = guides.reduce((k, g) => k + (g.granted?.length ?? 0), 0);
  const base = '**STRICT RUN**: after setup no teleport, give, spawn, kill credit, stamp write or respawn was allowed and no fallback ran';
  if (n === 0) return `${base}; a pass here means the guide was played for real.`;
  return `${base}, EXCEPT ${n} probabilistic creature drop${n === 1 ? '' : 's'} the test gave after a looted corpse without the item (listed below): the kill and the loot were played, the drop roll was not.`;
}

/** The header's list of drops the test granted, per guide; nothing when no guide had one. */
function grantedLines(guides: readonly GuideRecord[]): string[] {
  const rows = guides.filter((g) => g.granted !== undefined && g.granted.length > 0);
  if (rows.length === 0) return [];
  return ['- creature drops granted by the test after a looted corpse without them (a pass here did not earn the item by the drop roll): ' + rows.map((g) => `${recordKey(g.id, g.repeat)}: ${g.granted!.map((d) => `${d.item.name} (${d.item.wcid}) at ${d.step} from ${d.creature.name} (${d.creature.wcid}), chance ${pct(d.chance)}%, after ${d.kills} kill(s)`).join(', ')}`).join('; '), ''];
}

/** A drop chance as a percentage without float noise: 0.2 -> 20, 0.075 -> 7.5. */
export const pct = (chance: number): string => String(Math.round(chance * 10000) / 100);

/** The header's list of parked guides (skipped without a run), grouped by reason; nothing when there is none. */
function parkedLines(guides: readonly GuideRecord[]): string[] {
  const by = new Map<string, Set<string>>();
  for (const g of guides) if (g.parked && g.failure) by.set(g.failure.reason, (by.get(g.failure.reason) ?? new Set<string>()).add(g.id));
  return [...by].map(([reason, ids]) => `- skipped, not run, ${reason}: ${[...ids].join(', ')}`);
}

/** summary.md as lines. ASCII only (non-ASCII text is escaped as \\uXXXX). */
export function renderSummary(r: Report): string[] {
  return renderSummaryRaw(r).map((l) => asciiEscape(redactSecrets(l)));
}

function renderSummaryRaw(r: Report): string[] {
  const t = r.totals;
  const out: string[] = [
    `# Playtest run ${r.runId}`,
    '',
    ...(t.guides > 0 && t.pass + t.wired === 0 ? [`**${NOTHING_HELD_WARNING(t)}**`, ''] : []),
    ...(r.strict ? [strictBanner(r.guides), ''] : []),
    ...(r.strict ? setupItemLines(r.guides) : []),
    ...(r.strict ? grantedLines(r.guides) : []),
    `- character: ${r.character}${r.characterLevel !== undefined ? ` (level ${r.characterLevel})` : ''}`,
    ...(r.godMode ? ['- god mode: every run character was a god (`@god`): level 999, every attribute and skill far past the cap'] : []),
    ...(r.protection === 'protected' ? ['- character protection: protected, monsters did not target it (PropertyBool.Attackable false)'] : []),
    ...(r.protection === 'attackable' ? ['- character protection: none, monsters could target it (--attackable)'] : []),
    ...(r.sessions ? [`- sessions: ${r.sessions.length} (${r.sessions.map((s) => `${s.session}: ${s.character ?? '?'}${s.level != null ? ` L${s.level}` : ''}`).join(', ')})`] : []),
    `- client: ${r.clientSha}`,
    `- server guides sha: ${r.server.guidesSha ?? 'not reported'} (playbook ${r.server.playbookSha})`,
    `- guides: ${t.guides}  pass ${t.pass}  wired ${t.wired}  fail ${t.fail}  skipped ${t.skipped}${t['data-gap'] > 0 ? `  data-gap ${t['data-gap']}` : ''}  flaky ${t.flaky}  (${sec(t.ms)})`,
  ];
  out.push(...parkedLines(r.guides));
  const rs = roundStats(r);
  if (rs) out.push(`- rounds: ${rs.rounds}  held ${rs.held}  streak ${rs.streak}`);
  const cls = CLASSIFICATIONS.filter((c) => t.byClassification[c] > 0).map((c) => `${c} ${t.byClassification[c]}`);
  if (cls.length > 0) out.push(`- not passed, by classification: ${cls.join(', ')}`);
  if (t.travel) {
    // A failed baked spawn walk runs no goto fallback: all-baked failures say plain "failed", a mix names how many were baked.
    const baked = t.travel.bakedFailed ?? 0;
    const why = baked === 0 ? ' (the goto fallback ran)' : baked === t.travel.failed ? '' : ` (${baked} baked spawn walks; the goto fallback ran for the rest)`;
    out.push(`- travel: ${t.travel.arrived} arrived, ${t.travel.failed} failed${why}`);
  }
  if (t.pickups) out.push(`- pickups: ${t.pickups.real} real, ${t.pickups.fallback} fallback (the Phase 1 action ran), ${t.pickups.held} already held`);
  if (t.actErrorButDone) out.push(`- act errors the shard overrode: ${t.actErrorButDone} step(s) (the agent reported a failure, the step's post assertion went from false to true)`);
  if (t.dialogs) out.push(`- dialogs answered by the page's policy: ${t.dialogs} (the text and button of each are on its step record in report.json)`);
  if (r.aborted) out.push(`- ABORTED${r.aborted.guide ? ` on ${r.aborted.guide}` : ''}: ${r.aborted.reason}`);
  if (r.pending.length > 0) out.push(`- not run (${r.pending.length}): ${r.pending.join(', ')}`);
  const bySession = r.guides.some((g) => g.session !== undefined);
  out.push('', `| guide |${bySession ? ' session |' : ''} tier | mode | result | class | try | time | detail |`, `|---|${bySession ? '---|' : ''}---|---|---|---|---|---|---|`);
  for (const g of r.guides) {
    const f = g.failure ?? g.firstFailure;
    const detail = f ? `${f.step}: ${f.reason}${g.flaky ? ' (first try)' : ''}` : '';
    out.push(`| ${cell(recordKey(g.id, g.repeat))} |${bySession ? ` ${g.session ?? '-'} |` : ''} ${g.tier} | ${g.mode} | ${g.result}${g.flaky ? ' (flaky)' : ''}${g.latchedBy ? ` (latched by ${g.latchedBy})` : ''}${g.setupItems && g.setupItems.length > 0 ? ` (setup gave ${g.setupItems.length} item${g.setupItems.length === 1 ? '' : 's'})` : ''}${g.granted && g.granted.length > 0 ? ` (test granted ${g.granted.length} drop${g.granted.length === 1 ? '' : 's'})` : ''} | ${g.classification ?? '-'} | ${g.attempt} | ${sec(g.ms)} | ${cell(detail.slice(0, 200))} |`);
  }
  const gaps = r.guides.filter((g) => g.failure !== null && g.result === 'data-gap');
  if (gaps.length > 0) {
    out.push('', '## Missing data: guide steps to fix', '', 'Not walker or step defects: the lever-door data lacks what the guide step needs, so the step\'s instructions (or the data) are what to fix.', '');
    for (const g of gaps) out.push(`- ${recordKey(g.id, g.repeat)} at ${g.failure!.step}: ${g.failure!.reason}`);
  }
  const failed = r.guides.filter((g) => g.failure !== null && g.result !== 'data-gap');
  if (failed.length > 0) {
    out.push('', '## Failures', '');
    for (const g of failed) {
      const f = g.failure!;
      out.push(`- ${recordKey(g.id, g.repeat)} [${g.result}${g.classification ? `, ${g.classification}` : ''}] at ${f.step}: ${f.reason}`);
      if (f.dumpDir) out.push(`  - details: ${f.dumpDir}`);
    }
  }
  const wired = r.guides.filter((g) => g.result === 'wired');
  if (wired.length > 0) out.push('', '## Wired (held, but a shortcut stood in for a step)', '', ...wired.map((g) => `- ${recordKey(g.id, g.repeat)} (plan mode ${g.mode}${g.fallbackSteps && g.fallbackSteps.length > 0 ? `; fallback ran at ${g.fallbackSteps.join(', ')}` : ''})`));
  return out;
}

/** The file operations writeReport uses (injectable so a test can fail one halfway). */
export interface ReportFs {
  mkdirSync(dir: string, o: { recursive: true }): unknown;
  writeFileSync(path: string, text: string): unknown;
  renameSync(from: string, to: string): unknown;
}
const REAL_FS: ReportFs = { mkdirSync, writeFileSync, renameSync };

/**
 * The report with `mask` applied to its free-text fields only: every step's action lines, a failure's step and reason (and a flaky guide's first one) and the
 * abort reason. Ids, names, counts and enums are never touched, so a short or common password (`true`, `test`) cannot corrupt a field a reader parses (`--resume`).
 */
export function maskReportText(r: Report, mask: (text: string) => string): Report {
  const fail = (f: FailureInfo): FailureInfo => ({ ...f, step: mask(f.step), reason: mask(f.reason) });
  return {
    ...r,
    guides: r.guides.map((g) => ({
      ...g,
      steps: g.steps.map((st) => ({ ...st, actions: st.actions.map(mask) })),
      failure: g.failure ? fail(g.failure) : null,
      ...(g.firstFailure ? { firstFailure: fail(g.firstFailure) } : {}),
    })),
    aborted: r.aborted ? { ...r.aborted, reason: mask(r.aborted.reason) } : null,
  };
}

/**
 * Write report.json and summary.md into `dir` (created). Each file is written to a temp name and renamed, so a reader (or `--resume`) never sees half
 * of one and a failed write leaves the previous file intact. Both texts pass through redactSecrets (belt and braces: the executor already does), and `mask`
 * (a parallel run's session passwords) is applied to the free-text fields only (maskReportText), never to the serialized text.
 */
export function writeReport(dir: string, r: Report, fs: ReportFs = REAL_FS, mask: ((text: string) => string) | null = null): void {
  fs.mkdirSync(dir, { recursive: true });
  const put = (name: string, text: string): void => { const tmp = join(dir, `.${name}.tmp`); fs.writeFileSync(tmp, text); fs.renameSync(tmp, join(dir, name)); };
  const m = mask === null ? r : maskReportText(r, mask);
  put('report.json', redactSecrets(JSON.stringify(m, null, 2)) + '\n');
  put('summary.md', renderSummary(m).join('\n') + '\n');
}

export class ReportError extends Error {}

/** Parse report.json text for `--resume`. Throws ReportError when it is not a schema 1 report. */
export function parseReport(text: string): Report {
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { throw new ReportError(`not valid JSON: ${(e as Error).message}`); }
  const o = v as Partial<Report> | null;
  if (typeof o !== 'object' || o === null || o.schema !== 1 || !Array.isArray(o.guides) || typeof o.runId !== 'string') throw new ReportError('not a playtest report (schema 1 with runId and guides)');
  for (const g of o.guides) if (typeof g !== 'object' || g === null || typeof g.id !== 'string' || typeof g.result !== 'string') throw new ReportError('a guide record lacks id or result');
  return o as Report;
}

export function loadReport(path: string): Report {
  return parseReport(readFileSync(path, 'utf8'));
}

/** The extra files a failure directory gets next to the screenshot and chat tail (those come from runner-core's dumpFailure). Each is optional. */
export interface FailureFiles {
  /** `snapshot stamps` lines (name:count), or the reason it could not be taken. */
  stamps: string;
  /** `snapshot inv` lines (wcid:count), or the reason. */
  inv: string;
  /** The plan that was running. */
  plan: unknown;
}

export function writeFailureFiles(dir: string, f: FailureFiles): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot-stamps.txt'), f.stamps.endsWith('\n') ? f.stamps : `${f.stamps}\n`);
  writeFileSync(join(dir, 'snapshot-inv.txt'), f.inv.endsWith('\n') ? f.inv : `${f.inv}\n`);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(f.plan, null, 2) + '\n');
}

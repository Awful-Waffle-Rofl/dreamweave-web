/**
 * Strict playtest mode: the ONE verb table and the gate that enforces it (design: strict-playtest-design.md, step 3).
 *
 * A strict run does an explicit setup phase and then no shortcuts at all: from the end of setup, any teleport, give, spawn, kill credit, stamp write, respawn or
 * reset is a failure with a reason, never "wired". This file holds the table (`STRICT_VERBS`) that says which `/test` verb is which, and `StrictGate`, which
 * sits in front of `ShardControl.call` and refuses what the phase does not allow. The planner, the executor and the gate import the table from here; none keeps a
 * local verb list.
 *
 * Verb classes:
 *   observe  any time: reads the world and changes nothing (`ping`, `assert *`, `snapshot *`, `locate item`).
 *   route    any time: asks the server for a real route the agent then walks (`navto *`).
 *   prep     allowed in both phases: restores the world and advances no quest (`reload lb`: setup reloads, and a kill step reloads the landblock when its target is dead at its spawn).
 *   setup    allowed in the setup phase only (`reset *`, `track`, `stamp set`, `stamp erase`, `give`, and ONE `goto`); refused once the phase is `play`. ONE exception: `give`
 *            while a drop grant is open (`StrictGate.grantDrop(wcid, fn)`, owner ruling 2026-12-22: a probabilistic creature drop is given after a looted corpse without it; the kill and the loot are
 *            what the test checks, not the dice). The window admits exactly ONE `give <wcid>` of the wcid it was opened for (no count, no other wcid, no second give); nothing else is opened
 *            that way, and each grant is recorded in `StrictGate.granted` (the gate's own audit trail).
 *   skip     a shortcut: refused in both phases (`spawn`, `kill`, `regen item`).
 * "Skip verbs refused after setup" in the design is every class but observe and route: `isSkipVerb`.
 * A verb the table does not know is refused like a skip verb (deny by default): a new `/test` verb must be classified here before a strict run can send it.
 *
 * Reason tokens (the strict failure's message starts with one, then `: <detail>`): `skip:<verb>` (the gate refused a verb; `<verb>` is its first word),
 * `fallback:<why>` (the executor would have run a Phase 1 fallback), `notpresent` (a pickup's item never appeared on the ground), and the tokens later steps
 * add (`died`, `notdropped`, `nodropper`, `modal-left-open:<kind>`).
 * A lever door the walk could not get through (lever-doors.ts) fails `strict` with `stuck:<reason>: <door text>: <detail>`, reason one of `noopener` (the port cannot read a door), `onlytraps`, `opener-beyond-door`,
 * `opener-unreachable`, `timed-door`, `lever-cycle`, `noswing`. A door the world data has no opener for is NOT a strict failure: it is class `data-gap`, reason `door-unopenable` (executor.ts runLever). Working a lever is normal play: it neither marks the step wired nor counts as a fallback.
 */
import type { ShardControl } from './shard-control.ts';

export type VerbClass = 'observe' | 'route' | 'prep' | 'setup' | 'skip';

export interface VerbRule {
  /** The first word of the `/test` line. */
  verb: string;
  /** The allowed second words; absent means any (including none). */
  sub?: readonly string[];
  cls: VerbClass;
  /** At most this many uses per run in the setup phase (the one initial `goto`). */
  maxUses?: number;
}

/** The table. Order is irrelevant: a rule matches on `verb` and, when it has `sub`, on the second word. */
export const STRICT_VERBS: readonly VerbRule[] = [
  { verb: 'ping', cls: 'observe' },
  { verb: 'assert', cls: 'observe' },
  { verb: 'snapshot', cls: 'observe' },
  { verb: 'locate', sub: ['item'], cls: 'observe' },
  { verb: 'navto', cls: 'route' },
  { verb: 'reset', sub: ['quests', 'inv'], cls: 'setup' },
  { verb: 'reload', sub: ['lb'], cls: 'prep' },
  { verb: 'track', cls: 'setup' },
  { verb: 'give', cls: 'setup' },
  { verb: 'stamp', sub: ['set', 'erase'], cls: 'setup' },
  { verb: 'goto', cls: 'setup', maxUses: 1 },
  { verb: 'spawn', cls: 'skip' },
  { verb: 'kill', cls: 'skip' },
  { verb: 'regen', sub: ['item'], cls: 'skip' },
];

export interface VerbClassification {
  /** The first word of the line. */
  verb: string;
  /** The matching rule, or null for a verb the table does not know. */
  rule: VerbRule | null;
}

/** Classify a `/test` line (`give 123 2`, `stamp erase Foo`): the rule it matches, or null. */
export function classifyVerb(line: string): VerbClassification {
  const toks = line.trim().split(/\s+/);
  const verb = toks[0] ?? '';
  const rule = STRICT_VERBS.find((r) => r.verb === verb && (r.sub === undefined || (toks[1] !== undefined && r.sub.includes(toks[1])))) ?? null;
  return { verb, rule };
}

/** True for every verb that is refused once setup is over: everything but observe, route and prep (an unknown verb counts as a skip verb). */
export function isSkipVerb(line: string): boolean {
  const { rule } = classifyVerb(line);
  return rule === null || (rule.cls !== 'observe' && rule.cls !== 'route' && rule.cls !== 'prep');
}

export type StrictPhase = 'setup' | 'play';

/** The gate refused a verb. `reason` is the reason token (`skip:<verb>`); the message names the whole line and the phase. */
export class StrictViolation extends Error {
  readonly reason: string;
  constructor(readonly line: string, readonly phase: StrictPhase, why: string) {
    const verb = line.trim().split(/\s+/)[0] ?? '';
    super(`${why}: "${line}" in the ${phase} phase`);
    this.name = 'StrictViolation';
    this.reason = `skip:${verb}`;
  }
}

type GatedControl = Pick<ShardControl, 'call' | 'until' | 'recentChat'>;

/**
 * The gate. Starts in the `setup` phase; the executor calls `beginPlay()` when setup is over. `check` throws StrictViolation for a refused line;
 * `wrap(control)` returns a control whose `call` and `until` check first (the refused line is never sent).
 */
export class StrictGate {
  private phaseNow: StrictPhase = 'setup';
  private readonly uses = new Map<string, number>();
  /** Every line the gate refused, in order. */
  readonly refused: string[] = [];
  /** Every `give` line a drop grant let through in the play phase, in order. */
  readonly granted: string[] = [];
  /** The wcid the open drop grant admits one `give` of, or null when no grant is open; `grantUsed` once that give went through. */
  private grantWcid: string | null = null;
  private grantUsed = false;

  get phase(): StrictPhase { return this.phaseNow; }

  beginPlay(): void { this.phaseNow = 'play'; }

  /** Throws StrictViolation when `[verb, ...args]` may not be sent now; records a setup use otherwise. */
  check(verb: string, args: readonly (string | number)[] = []): void {
    const line = [verb, ...args].join(' ');
    const { rule } = classifyVerb(line);
    const refuse = (why: string): never => { this.refused.push(line); throw new StrictViolation(line, this.phaseNow, why); };
    if (rule === null) return refuse('unclassified verb (add it to STRICT_VERBS before a strict run may send it)');
    if (rule.cls === 'observe' || rule.cls === 'route' || rule.cls === 'prep') return;
    if (rule.cls === 'skip') return refuse('skip verb');
    if (this.phaseNow === 'play') {
      // The one opening: ONE `give <wcid>` of the granted wcid inside `grantDrop`. Every other setup verb, a `give` of another wcid or with a count, a second give, and a `give` outside the window, is refused as ever.
      if (this.grantWcid !== null && !this.grantUsed && rule.verb === 'give' && args.length === 1 && String(args[0]) === this.grantWcid) { this.grantUsed = true; this.granted.push(line); return; }
      return refuse('setup verb after setup');
    }
    if (rule.maxUses !== undefined) {
      const n = (this.uses.get(rule.verb) ?? 0) + 1;
      if (n > rule.maxUses) return refuse(`only ${rule.maxUses} ${rule.verb} allowed in setup`);
      this.uses.set(rule.verb, n);
    }
  }

  /** Run `fn` with exactly one `give <wcid>` allowed in the play phase (a probabilistic creature drop being granted). The window closes however `fn` ends. */
  async grantDrop<T>(wcid: number, fn: () => Promise<T>): Promise<T> {
    this.grantWcid = String(wcid);
    this.grantUsed = false;
    try { return await fn(); } finally { this.grantWcid = null; this.grantUsed = false; }
  }

  wrap(control: GatedControl): GatedControl {
    return {
      call: async (verb, args, o) => { this.check(verb, args ?? []); return control.call(verb, args, o); },
      until: async (verb, args, o) => { this.check(verb, args); return control.until(verb, args, o); },
      recentChat: (n) => control.recentChat(n),
    };
  }
}

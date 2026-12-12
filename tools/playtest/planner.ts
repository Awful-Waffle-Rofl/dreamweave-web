/**
 * Quest-playtest planner: a guide plus the playbook's writer table in, a deterministic plan out. PURE: no I/O, no clock, no randomness, so a plan is
 * a function of (playbook, guide id, options) and its goldens never flake.
 *
 * A plan is what a later executor runs against a LOCAL or SIM shard: shard `/test` verbs (ACE `AutoTestCommands`), agent operations for the
 * browser bot (modelled here as data; the executor maps them), and waits. Per-step assertion order is an invariant, enforced by `planStep`:
 *   pre `assert step <guide> <step> notdone`  ->  the step's actions  ->  post `assert step <guide> <step> done` (the executor polls it).
 * An item is never given before its own step begins: every `give` lives in the actions of the step that needs it.
 *
 * Step modes (the enums are defined once, here):
 *   real      the step is completed by a path a player can take (talk, hand in, use, walk in); the agent does it.
 *   kill      completed by killing (`kill <wcid> [n]`, a server-side kill credit), not by an agent fight.
 *   shortcut  the shard writes the outcome (`stamp set`, `give` an item the quest would have yielded): the step's own mechanism is NOT exercised.
 *   skip      nothing is done: an optional step without `--optional`, or a `manual` step (only a later step being done passes it).
 *   gap       the planner cannot plan it (e.g. an `enter` step with no pin, npc, coordinate or landblock set).
 * Guide modes: `full` = every required step real or kill (the only mode that may later report "pass"); `wired` = no gap but at least one shortcut;
 * `partial-gap` = a gap step, with some real or kill step; `none` = no real or kill step at all.
 *
 * Decisions the task text left open (each is pinned by a test):
 *  - allOf: step mode = the worst leaf; `manual` leaves are ignored (they can never be done by an action); anyOf: the single best leaf by
 *    real > kill > shortcut > gap > skip, ties broken in favour of a leaf that is not `enter` (the organic path, e.g. "use the gem" over "teleport
 *    into the hub"), then by order.
 *  - `stamp` with `min` of 2 or more counts, so it is a `stamp set` shortcut; `min` 1 is the same as presence and plans like a plain stamp.
 *  - A writer whose trigger is Give or Refuse is only usable when the exporter names the item (`itemWcid`): there is nothing to give otherwise.
 *  - "creature or object" writers (placed in the world: the agent walks to and uses them) are the weenie types in WORLD_OBJECT_TYPES; any other
 *    known type is a carried item (give it, then useItem). A writer whose type the playbook does not know is treated as placed in the world.
 *  - A wrapped step's actions are the flattened actions of its sub-steps (the inner guide's steps up to `through`), so the wrapper's own assertion
 *    can truly become true; the sub-steps are listed in `sub`, each with note 'unasserted' and no assertions. When the inner guide or `through`
 *    is missing from the playbook the wrapper is planned from its own `done` instead, with a note.
 *  - A skipped optional step and a manual step carry no pre assertion; a manual step's post assertion is `deferred` until the next step that is not
 *    skipped completes (or the guide completes, `until: null`).
 *
 * `Plan.final` and `Plan.notes` and `PlannedStep.sub` are additions to the minimal model: the closing `assert guide <id> complete`, planner remarks,
 * and the expanded sub-steps of a wrapper.
 */
import type { Condition, Guide, GuideStep, GuideTier, Pin, Playbook, Writer, WcidOrList } from './playbook.ts';

// ----------------------------------------------------------------------------------------------------------------------------------- model

export type StepMode = 'real' | 'kill' | 'shortcut' | 'skip' | 'gap';
export type GuideMode = 'full' | 'wired' | 'partial-gap' | 'none';
export type AgentOp = 'walkUse' | 'give' | 'useItem' | 'attack';

export interface Target {
  wcid: number;
  name?: string;
}

export type Action =
  /** A `/test` verb, without the `@test` prefix or `#seq`. `ifMissing`: the executor skips it when `assert item <wcid> [n]` already passes. */
  | { kind: 'shard'; verb: string; ifMissing?: boolean }
  /** A browser-bot operation. walkUse: walk to and use `target`. give: give `item` to `target`. useItem: use `target` from the pack. attack: attack `target`. */
  | { kind: 'agent'; op: AgentOp; target: Target; item?: Target }
  | { kind: 'wait'; ms: number };

export type Assertion =
  | { kind: 'none' }
  | { kind: 'step'; guideId: string; stepId: string; state: 'done' | 'notdone' }
  /** The step becomes done only when a later step does: assert it once step `until` has completed (null: once the guide has). */
  | { kind: 'deferred'; guideId: string; stepId: string; until: string | null }
  | { kind: 'guide'; guideId: string; state: 'complete' };

export interface PlannedStep {
  id: string;
  idx: number;
  mode: StepMode;
  optional: boolean;
  actions: Action[];
  pre: Assertion;
  post: Assertion;
  note?: string;
  /** A wrapped step's expanded inner steps (informational: their actions are already in this step's `actions`). */
  sub?: PlannedStep[];
}

export interface Plan {
  guideId: string;
  tier: GuideTier;
  setup: Action[];
  steps: PlannedStep[];
  mode: GuideMode;
  /** `assert guide <id> complete`, to run after the last step. */
  final: Assertion;
  notes: string[];
}

export interface PlanOptions {
  /** Plan optional steps as ordinary steps (the CLI's `--optional`); otherwise they are mode `skip`. */
  includeOptional?: boolean;
}

// -------------------------------------------------------------------------------------------------------------------------------- constants

/** Emote triggers the agent can cause by itself. */
const DIRECT_TRIGGERS: ReadonlySet<string> = new Set(['Use', 'Give', 'Refuse', 'Portal']);

/**
 * WeenieType numbers (ACE `Source/ACE.Entity/Enum/WeenieType.cs`, counted from `Undef = 0`) of things placed in the world that the agent walks to and
 * uses. Everything else a writer can be (Generic 1, Gem 38, Key 22, Food 18, ...) is treated as a carried item.
 */
export const WORLD_OBJECT_TYPES: ReadonlySet<number> = new Set([
  7, //  Portal
  10, // Creature
  11, // Admin
  12, // Vendor
  13, // HotSpot
  15, // Cow
  16, // AI
  17, // Machine
  19, // Door
  20, // Chest
  24, // PressurePlate
  25, // LifeStone
  26, // Switch
  59, // HousePortal
]);

/** How long a `hasItem` shortcut waits for the real path to deliver the item before the shard gives it. */
export const HAS_ITEM_WAIT_MS = 5000;

const MODE_RANK: Record<StepMode, number> = { real: 4, kill: 3, shortcut: 2, gap: 1, skip: 0 };

// ------------------------------------------------------------------------------------------------------------------------------- utilities

const shard = (verb: string, ifMissing?: boolean): Action => (ifMissing ? { kind: 'shard', verb, ifMissing: true } : { kind: 'shard', verb });
const first = (v: WcidOrList): number => (Array.isArray(v) ? v[0] : v);
const withCount = (verb: string, n: number | undefined): string => (n !== undefined && n > 1 ? `${verb} ${n}` : verb);

function target(pb: Playbook, wcid: number): Target {
  const name = pb.weenies[String(wcid)]?.name;
  return typeof name === 'string' && name !== '' ? { wcid, name } : { wcid };
}

/** README "Locations": a step has a place when it has a pin, an npc, or exactly one coordinate pair in its text. */
const COORD_RE = /(\d+(?:\.\d+)?)\s*\u00b0?\s*([NS])\s*,?\s*(\d+(?:\.\d+)?)\s*\u00b0?\s*([EW])/g;
export function stepHasPlace(step: GuideStep): boolean {
  if (step.pin !== undefined || step.npc !== undefined) return true;
  return (step.text.match(COORD_RE) ?? []).length === 1;
}

function pinWcid(pin: Pin | undefined): number | null {
  return pin !== undefined && 'wcid' in pin ? pin.wcid : null;
}

function writerBase(w: Writer): string {
  return w.trigger.split(':')[0];
}

function isPlacedType(pb: Playbook, wcid: number): boolean {
  const info = pb.weenies[String(wcid)];
  return info === undefined || WORLD_OBJECT_TYPES.has(info.type);
}

/**
 * A writer the agent can trigger: a direct trigger, and for Give/Refuse an item to hand over. Every other trigger the exporter emits (Death is
 * handled separately; PickUp and Wield have no agent operation yet; 38, Activation, Drop, HeartBeat, Scream, Vendor, WoundedTaunt, orphan, and any
 * value not seen yet) is simply not usable, so the stamp falls back to `stamp set`.
 */
function usable(w: Writer): boolean {
  const base = writerBase(w);
  if (!DIRECT_TRIGGERS.has(base)) return false;
  return base === 'Give' || base === 'Refuse' ? w.itemWcid !== null : true;
}

// ---------------------------------------------------------------------------------------------------------------------------- stamp writers

export type WriterRoute =
  /** The writer is placed in the world: goto it and walk/use it (Give/Refuse: hand it `writer.itemWcid` first). */
  | { via: 'placed'; writer: Writer }
  /** The writer is a carried item: give it to the pack, then use it. */
  | { via: 'item'; writer: Writer }
  /** The writer fires on death: kill it. */
  | { via: 'death'; writer: Writer };

/**
 * Pick the writer for stamp `name`, in this order: the step's own npc; else the first usable writer placed in the world (a creature or object);
 * else the first carried-item Use writer; else the first Death writer. Null when none applies (the caller then shortcuts with `stamp set`).
 */
export function chooseStampWriter(pb: Playbook, name: string, stepNpc: number | undefined): WriterRoute | null {
  const list = pb.writers[name.toLowerCase()] ?? [];
  if (stepNpc !== undefined) {
    const own = list.find((w) => w.wcid === stepNpc && usable(w));
    if (own) return { via: 'placed', writer: own };
  }
  const placed = list.find((w) => usable(w) && isPlacedType(pb, w.wcid));
  if (placed) return { via: 'placed', writer: placed };
  const item = list.find((w) => writerBase(w) === 'Use' && !isPlacedType(pb, w.wcid));
  if (item) return { via: 'item', writer: item };
  const death = list.find((w) => writerBase(w) === 'Death');
  if (death) return { via: 'death', writer: death };
  return null;
}

// -------------------------------------------------------------------------------------------------------------------------------- leaf plans

interface Ctx {
  pb: Playbook;
  /** The guide the assertions and `goto step` refer to (the wrapper's guide inside a wrapped step). */
  guide: Guide;
  /** The guide whose landblockSets resolve an `enter` key. */
  setsGuide: Guide;
  step: GuideStep;
  /** The step id `goto step` names (the wrapper step inside a wrapped step). */
  gotoStepId: string;
  /** True when `goto step` has somewhere to go (own pin/npc/coordinate, or the wrapper's pin for a sub-step). */
  hasPlace: boolean;
}

interface Leaf {
  mode: StepMode;
  actions: Action[];
  notes: string[];
  /** False for an `enter` leaf: it teleports instead of exercising the quest's own mechanism (anyOf tie-break). */
  organic: boolean;
}

const leaf = (mode: StepMode, actions: Action[], notes: string[] = [], organic = true): Leaf => ({ mode, actions, notes, organic });

function stampSet(name: string, n?: number): Action {
  return shard(withCount(`stamp set ${name}`, n));
}

function planStamp(ctx: Ctx, name: string, min: number | undefined): Leaf {
  if (min !== undefined && min > 1) return leaf('shortcut', [stampSet(name, min)]);
  const route = chooseStampWriter(ctx.pb, name, ctx.step.npc);
  if (route === null) {
    const writers = ctx.pb.writers[name.toLowerCase()] ?? [];
    const notes = writers.length === 0 ? [] : [`stamp ${name}: no writer the agent can trigger (${[...new Set(writers.map(writerBase))].join('/')})`];
    return leaf('shortcut', [stampSet(name)], notes);
  }
  const w = route.writer;
  switch (route.via) {
    case 'death':
      return leaf('kill', [shard(`kill ${w.wcid}`)]);
    case 'item':
      return leaf('real', [shard(`give ${w.wcid}`), { kind: 'agent', op: 'useItem', target: target(ctx.pb, w.wcid) }]);
    case 'placed': {
      const base = writerBase(w);
      const actions: Action[] = [];
      if ((base === 'Give' || base === 'Refuse') && w.itemWcid !== null) actions.push(shard(`give ${w.itemWcid}`));
      actions.push(shard(`goto npc ${w.wcid}`));
      if ((base === 'Give' || base === 'Refuse') && w.itemWcid !== null) actions.push({ kind: 'agent', op: 'give', target: target(ctx.pb, w.wcid), item: target(ctx.pb, w.itemWcid) });
      else actions.push({ kind: 'agent', op: 'walkUse', target: target(ctx.pb, w.wcid) });
      return leaf('real', actions);
    }
  }
}

function planEnter(ctx: Ctx, key: string): Leaf {
  if (ctx.hasPlace) {
    const actions: Action[] = [shard(`goto step ${ctx.guide.id} ${ctx.gotoStepId}`)];
    const pw = pinWcid(ctx.step.pin);
    if (pw !== null) actions.push({ kind: 'agent', op: 'walkUse', target: target(ctx.pb, pw) });
    return leaf('real', actions, [], false);
  }
  if (key in ctx.setsGuide.landblockSets) return leaf('real', [shard(`goto set ${ctx.setsGuide.id} ${key}`)], [], false);
  return leaf('gap', [], [`enter ${key}: no pin, npc or coordinate, and the guide has no landblock set ${key}`], false);
}

function planCondition(ctx: Ctx, c: Condition): Leaf {
  if ('stamp' in c) return planStamp(ctx, c.stamp, c.min);
  if ('stampCount' in c) return leaf('shortcut', [stampSet(c.stampCount, c.need)]);
  if ('hasItem' in c) {
    return leaf('shortcut', [{ kind: 'wait', ms: HAS_ITEM_WAIT_MS }, shard(withCount(`give ${c.hasItem}`, c.count), true)]);
  }
  if ('kill' in c) return leaf('kill', [shard(withCount(`kill ${first(c.kill)}`, c.need))]);
  if ('talk' in c) {
    const npc = first(c.talk);
    return leaf('real', [shard(`goto npc ${npc}`), { kind: 'agent', op: 'walkUse', target: target(ctx.pb, npc) }]);
  }
  if ('handIn' in c) {
    const item = first(c.handIn);
    const npc = first(c.npc);
    return leaf('real', [shard(`give ${item}`), shard(`goto npc ${npc}`), { kind: 'agent', op: 'give', target: target(ctx.pb, npc), item: target(ctx.pb, item) }]);
  }
  if ('enter' in c) return planEnter(ctx, c.enter);
  if ('manual' in c) return leaf('skip', []);
  if ('allSteps' in c) return leaf('gap', [], ['allSteps is not a step condition']);
  if ('allOf' in c) {
    const leaves = c.allOf.map((x) => planCondition(ctx, x));
    const live = leaves.filter((l) => l.mode !== 'skip');
    const actions = leaves.flatMap((l) => l.actions);
    const notes = leaves.flatMap((l) => l.notes);
    if (live.length === 0) return leaf('skip', actions, notes);
    const worst = live.reduce((a, b) => (MODE_RANK[b.mode] < MODE_RANK[a.mode] ? b : a));
    return leaf(worst.mode, actions, notes, live.every((l) => l.organic));
  }
  // anyOf: the single best leaf; the first of equals, except that a non-enter leaf beats an enter leaf of the same mode.
  const leaves = c.anyOf.map((x) => planCondition(ctx, x));
  let best = leaves[0];
  for (const l of leaves.slice(1)) {
    if (MODE_RANK[l.mode] > MODE_RANK[best.mode] || (MODE_RANK[l.mode] === MODE_RANK[best.mode] && l.organic && !best.organic)) best = l;
  }
  return best;
}

function isManualOnly(c: Condition): boolean {
  if ('manual' in c) return true;
  if ('allOf' in c) return c.allOf.every(isManualOnly);
  if ('anyOf' in c) return c.anyOf.every(isManualOnly);
  return false;
}

// ----------------------------------------------------------------------------------------------------------------------------------- steps

const NO_ASSERT: Assertion = { kind: 'none' };
const stepAssert = (guideId: string, stepId: string, state: 'done' | 'notdone'): Assertion => ({ kind: 'step', guideId, stepId, state });

function worstOf(modes: StepMode[]): StepMode {
  const live = modes.filter((m) => m !== 'skip');
  if (live.length === 0) return 'skip';
  return live.reduce((a, b) => (MODE_RANK[b] < MODE_RANK[a] ? b : a));
}

interface PlannedWithMeta {
  step: PlannedStep;
  manual: boolean;
}

function planStep(pb: Playbook, guide: Guide, idx: number, opts: PlanOptions): PlannedWithMeta {
  const gs = guide.steps[idx];
  const optional = gs.optional === true;
  const base = { id: gs.id, idx, optional };
  if (optional && !opts.includeOptional) {
    return { step: { ...base, mode: 'skip', actions: [], pre: NO_ASSERT, post: NO_ASSERT, note: 'optional (skipped)' }, manual: false };
  }
  if (isManualOnly(gs.done)) {
    // The post assertion is filled in by planGuide once the next live step is known.
    return { step: { ...base, mode: 'skip', actions: [], pre: NO_ASSERT, post: NO_ASSERT, note: 'manual' }, manual: true };
  }
  const ctx: Ctx = { pb, guide, setsGuide: guide, step: gs, gotoStepId: gs.id, hasPlace: stepHasPlace(gs) };
  const notes: string[] = [];
  let sub: PlannedStep[] | undefined;
  let mode: StepMode | null = null;
  let actions: Action[] = [];

  const wrap = gs.guide !== undefined ? expandWrapped(pb, guide, gs, opts) : null;
  if (wrap !== null && 'sub' in wrap) {
    const live = wrap.sub.filter((s) => s.mode !== 'skip');
    if (live.length > 0) {
      sub = wrap.sub;
      mode = worstOf(live.map((s) => s.mode));
      actions = live.flatMap((s) => s.actions);
      notes.push(`wraps ${gs.guide!.id} through ${gs.guide!.through}`);
    } else notes.push(`wrapped guide ${gs.guide!.id} has no live step through ${gs.guide!.through}`);
  } else if (wrap !== null) notes.push(wrap.missing);
  if (mode === null) {
    const l = planCondition(ctx, gs.done);
    mode = l.mode;
    actions = l.actions;
    notes.push(...l.notes);
  }
  const step: PlannedStep = { ...base, mode, actions, pre: stepAssert(guide.id, gs.id, 'notdone'), post: stepAssert(guide.id, gs.id, 'done') };
  if (sub !== undefined) step.sub = sub;
  if (notes.length > 0) step.note = notes.join('; ');
  return { step, manual: false };
}

/** The inner guide's steps up to `through`, planned as unasserted sub-steps; or why that is not possible. */
function expandWrapped(pb: Playbook, outer: Guide, wrapper: GuideStep, opts: PlanOptions): { sub: PlannedStep[] } | { missing: string } {
  const link = wrapper.guide!;
  const inner = pb.guides[link.id];
  if (inner === undefined) return { missing: `wrapped guide ${link.id} is not in the playbook` };
  const through = inner.steps.findIndex((s) => s.id === link.through);
  if (through < 0) return { missing: `wrapped guide ${link.id} has no step ${link.through}` };
  const sub: PlannedStep[] = [];
  for (let i = 0; i <= through; i++) {
    const is = inner.steps[i];
    const optional = is.optional === true;
    const id = `${wrapper.id}/${is.id}`;
    const common = { id, idx: i, optional, pre: NO_ASSERT, post: NO_ASSERT };
    if ((optional && !opts.includeOptional) || isManualOnly(is.done)) {
      sub.push({ ...common, mode: 'skip', actions: [], note: 'unasserted' });
      continue;
    }
    // Rows for a wrapped guide live under the wrapper, so `goto step` can only name the wrapper step (README D2); lint gives it a pin.
    const ctx: Ctx = { pb, guide: outer, setsGuide: inner, step: is, gotoStepId: wrapper.id, hasPlace: stepHasPlace(is) || stepHasPlace(wrapper) };
    const l = planCondition(ctx, is.done);
    sub.push({ ...common, mode: l.mode, actions: l.actions, note: ['unasserted', ...l.notes].join('; ') });
  }
  return { sub };
}

// ------------------------------------------------------------------------------------------------------------------------------------ setup

/** Actions that satisfy `requires` (the run-start gate): stamp leaves set, hasItem leaves given. Leaves the shard cannot write are skipped with a note. */
function planRequires(conds: Condition[], notes: string[]): Action[] {
  const out: Action[] = [];
  const walk = (c: Condition): void => {
    if ('stamp' in c) out.push(stampSet(c.stamp, c.min));
    else if ('stampCount' in c) out.push(stampSet(c.stampCount, c.need));
    else if ('hasItem' in c) out.push(shard(withCount(`give ${c.hasItem}`, c.count)));
    else if ('allOf' in c) c.allOf.forEach(walk);
    else if ('anyOf' in c) walk(c.anyOf[0]);
    else notes.push(`requires: cannot set up ${Object.keys(c)[0]}`);
  };
  conds.forEach(walk);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------- guides

export function classifyGuide(steps: ReadonlyArray<Pick<PlannedStep, 'mode'>>): GuideMode {
  const live = steps.filter((s) => s.mode !== 'skip');
  if (!live.some((s) => s.mode === 'real' || s.mode === 'kill')) return 'none';
  if (live.some((s) => s.mode === 'gap')) return 'partial-gap';
  if (live.some((s) => s.mode === 'shortcut')) return 'wired';
  return 'full';
}

export function planGuide(pb: Playbook, guideId: string, opts: PlanOptions = {}): Plan {
  const guide = pb.guides[guideId];
  if (guide === undefined) throw new Error(`guide ${guideId} is not in the playbook`);
  const notes: string[] = [];

  const setup: Action[] = [shard(`reset quests ${guide.id}`), shard('reset inv'), ...planRequires(guide.requires, notes)];
  if (guide.untrackOnLeave) setup.push(shard(`goto step ${guide.id} ${guide.steps[0].id}`));
  setup.push(shard(`track ${guide.id}`));

  const planned = guide.steps.map((_, i) => planStep(pb, guide, i, opts));
  // A manual step is done only once a later step is: defer its post assertion to the next step that is not skipped.
  planned.forEach((p, i) => {
    if (!p.manual) return;
    const next = planned.slice(i + 1).find((q) => q.step.mode !== 'skip');
    p.step.post = { kind: 'deferred', guideId: guide.id, stepId: p.step.id, until: next ? next.step.id : null };
  });
  const steps = planned.map((p) => p.step);
  return { guideId: guide.id, tier: guide.tier, setup, steps, mode: classifyGuide(steps), final: { kind: 'guide', guideId: guide.id, state: 'complete' }, notes };
}

// ------------------------------------------------------------------------------------------------------------------------------- selection

export interface Selection {
  ids?: string[];
  all?: boolean;
  tier?: GuideTier;
}

/** The guide ids a selection names, sorted for `all` and `tier`, in the given order for `ids`. Throws on an unknown id. */
export function selectGuides(pb: Playbook, sel: Selection): string[] {
  if (sel.ids !== undefined) {
    const unknown = sel.ids.filter((id) => pb.guides[id] === undefined);
    if (unknown.length > 0) throw new Error(`not in the playbook: ${unknown.join(', ')}`);
    return [...sel.ids];
  }
  const ids = Object.keys(pb.guides).sort();
  if (sel.tier !== undefined) return ids.filter((id) => pb.guides[id].tier === sel.tier);
  if (sel.all) return ids;
  throw new Error('select guides with ids, all or tier');
}

export function planGuides(pb: Playbook, ids: string[], opts: PlanOptions = {}): Plan[] {
  return ids.map((id) => planGuide(pb, id, opts));
}

// --------------------------------------------------------------------------------------------------------------------------------- coverage

export interface CoverageRow {
  guideId: string;
  tier: GuideTier;
  mode: GuideMode;
  steps: number;
  counts: Record<StepMode, number>;
}

export function coverageRow(plan: Plan): CoverageRow {
  const counts: Record<StepMode, number> = { real: 0, kill: 0, shortcut: 0, skip: 0, gap: 0 };
  for (const s of plan.steps) counts[s.mode]++;
  return { guideId: plan.guideId, tier: plan.tier, mode: plan.mode, steps: plan.steps.length, counts };
}

// ------------------------------------------------------------------------------------------------------------------------------- rendering

export function describeAction(a: Action): string {
  switch (a.kind) {
    case 'shard':
      return `shard ${a.verb}${a.ifMissing ? ' (if missing)' : ''}`;
    case 'wait':
      return `wait ${a.ms}ms`;
    case 'agent': {
      const t = `${a.target.wcid}${a.target.name ? ` "${a.target.name}"` : ''}`;
      if (a.item) return `agent ${a.op} ${a.item.wcid}${a.item.name ? ` "${a.item.name}"` : ''} -> ${t}`;
      return `agent ${a.op} ${t}`;
    }
  }
}

/** The `/test` verb that checks an assertion, or null when it is not a direct check (none, deferred). */
export function assertionVerb(a: Assertion): string | null {
  switch (a.kind) {
    case 'step':
      return `assert step ${a.guideId} ${a.stepId} ${a.state}`;
    case 'guide':
      return `assert guide ${a.guideId} complete`;
    default:
      return null;
  }
}

export function describeAssertion(a: Assertion): string {
  if (a.kind === 'none') return '-';
  if (a.kind === 'deferred') return `deferred: ${a.stepId} is done once ${a.until === null ? 'the guide completes' : `step ${a.until} is done`}`;
  return assertionVerb(a)!;
}

/** A plan as indented text lines (the golden format). */
export function planLines(plan: Plan): string[] {
  const out: string[] = [`${plan.guideId} tier=${plan.tier} mode=${plan.mode}`];
  out.push('  setup:');
  for (const a of plan.setup) out.push(`    ${describeAction(a)}`);
  const stepLines = (s: PlannedStep, pad: string): void => {
    out.push(`${pad}[${s.idx}] ${s.id} ${s.mode}${s.optional ? ' optional' : ''}${s.note ? `  (${s.note})` : ''}`);
    out.push(`${pad}    pre  ${describeAssertion(s.pre)}`);
    for (const a of s.actions) out.push(`${pad}    ${describeAction(a)}`);
    out.push(`${pad}    post ${describeAssertion(s.post)}`);
    for (const x of s.sub ?? []) stepLines(x, `${pad}    `);
  };
  for (const s of plan.steps) stepLines(s, '  ');
  out.push(`  final ${describeAssertion(plan.final)}`);
  for (const n of plan.notes) out.push(`  note: ${n}`);
  return out;
}

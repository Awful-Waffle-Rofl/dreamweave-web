/**
 * perf-step-prep - what a step-list run knows about the scenario a session is prepared for, and the pure rules that decide how to get from one step to the next.
 *
 * A tool run on an existing session (tools/perf-steps.ts) either finds the scenario already prepared, or prepares it itself (its own goto) and reports what it
 * established (`PreparedScenario`). The runner keeps that between steps. Nothing here touches a page: every rule is a function of scenario files, so a test can
 * drive it with plain objects.
 */
import type { PerfScenario, PinReport } from './perf-scenario.ts';
import type { RendererRecord } from './perf-renderer.ts';

/** What a tool's own scenario prep established; handed back to the next step on the same scenario so it does not repeat the login read and the goto. */
/** What a tool records in its own result JSON when it ran as a step: so a reused (warm) session is told apart from a standalone run. Absent in a standalone run. */
export interface StepSessionMarker {
  runner: 'perf-steps';
  /** 1-based position in the step list. */
  stepIndex: number;
  /** How the scenario was reached: fresh (the step's own prep), reuse, repin, move or reprep. */
  prepKind: string;
  /** True when this step logged in; false = the page was already open and warm from an earlier step. */
  pageOpenedThisStep: boolean;
  /** True when the runner re-applied the pins instead of the tool's own teleport + settle (the tool got `prepared`). */
  scenarioPreparedByRunner: boolean;
}

export interface PreparedScenario { rendererAtLogin: RendererRecord; report: PinReport }

/** The runner's record of the session's scenario state between steps. */
export interface SessionState {
  /** The effective scenario the page was last prepared (or re-pinned) for. */
  scenario: PerfScenario;
  /** The tool-reported prep (renderer read at login, the goto's pin report). */
  prepared: PreparedScenario;
  /** Whether the scenario's crowd (population.spawn) was spawned by the prep. */
  spawned: boolean;
  /** The crowd's position hash read right after the prep (null = no crowd): a reused scenario must still show the same crowd. */
  crowdHash: string | null;
}

const stable = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Everything about a scenario that decides WHERE the character stands and what stands around it: the scenario without its pins (and without its name and free text). */
export function sceneKey(s: PerfScenario): string {
  const { pins: _p, name: _n, notes: _t, source: _s, ...rest } = s;
  return stable(rest);
}

/** The pins (preset aside: it is a scenario field): what a re-pin changes without moving the character. */
export function pinsKey(s: PerfScenario): string { return stable(s.pins); }

/** A combat scenario's pack fights during a step, so the scene a step leaves is not the scene it found: it can never be reused. */
export function isCombat(s: PerfScenario): boolean { return s.population.combat === true; }

export function hasSpawn(s: PerfScenario): boolean { return (s.population.spawn?.length ?? 0) > 0; }

/** Whether the scenario changes the CHARACTER (not the page): a realm, prep commands, or a god-mode combat fight. A restore (or a reset between scenarios) must undo it. */
export function leavesAccountState(s: PerfScenario): boolean { return s.realm !== undefined || (s.prep ?? []).length > 0 || isCombat(s); }

/**
 * Whether going from scenario `prev` to `next` needs the account put back first (realm 0, `@attackable on`, `@ungod`), as a restore between two separate jobs would:
 * `prev` left state that `next` does not set again. Conservative: any prep difference counts, because a prep command is not known to be idempotent or undoable by its successor.
 */
export function needsAccountReset(prev: PerfScenario, next: PerfScenario): boolean {
  if (!leavesAccountState(prev)) return false;
  if (prev.realm !== undefined && next.realm === undefined) return true;
  if (isCombat(prev) && !isCombat(next)) return true;
  const a = [...(prev.prep ?? [])].sort().join('\n'), b = [...(next.prep ?? [])].sort().join('\n');
  return a !== '' && a !== b;
}

export type Transition =
  /** First step, or the session was reopened: the tool prepares the scenario itself. */
  | { kind: 'fresh'; reason: string }
  /** Same scene and same pins, not combat: nothing moves; the pins are re-applied (camera, clock, preset, gfx overrides cleared) and asserted. */
  | { kind: 'reuse'; reason: string }
  /** Same scene, other pins (a step's time-of-day override): the pins are applied for the new scenario, no teleport. */
  | { kind: 'repin'; reason: string }
  /** Another scene: leave the old one (crowd removed, account reset when it left state), then the tool's own goto moves. */
  | { kind: 'move'; reason: string; resetAccount: boolean; removeCrowd: boolean }
  /** Same scene but it cannot be reused as it stands (combat, a spawn the tool does not want): leave it and prepare it again. */
  | { kind: 'reprep'; reason: string; resetAccount: boolean; removeCrowd: boolean };

/**
 * How to get from the session's state to `next`'s prep. `needsSpawn`: whether the step's own prep spawns the scenario's crowd (perf-ablate and the pixel twin do, probe-indoor-shots does not).
 * Pure.
 */
export function planTransition(state: SessionState | null, next: PerfScenario, needsSpawn: boolean): Transition {
  if (!state) return { kind: 'fresh', reason: 'no scenario is prepared on this session yet' };
  const prev = state.scenario;
  const sameScene = sceneKey(prev) === sceneKey(next);
  if (!sameScene) {
    return { kind: 'move', reason: `scenario ${prev.name} -> ${next.name}`, resetAccount: needsAccountReset(prev, next), removeCrowd: state.spawned };
  }
  if (isCombat(next)) return { kind: 'reprep', reason: 'a combat scenario is not reusable: its fight moved the pack', resetAccount: false, removeCrowd: state.spawned };
  const wantsCrowd = needsSpawn && hasSpawn(next);
  if (wantsCrowd && !state.spawned) return { kind: 'reprep', reason: 'the scenario has a crowd and this step spawns it, the previous step did not', resetAccount: false, removeCrowd: false };
  if (!wantsCrowd && state.spawned) return { kind: 'reprep', reason: 'the previous step left the crowd standing and this step runs without it', resetAccount: false, removeCrowd: true };
  if (pinsKey(prev) !== pinsKey(next)) return { kind: 'repin', reason: 'same scene, the pins differ (a time-of-day override)' };
  return { kind: 'reuse', reason: `same scenario ${next.name}` };
}

/** Handles that change by themselves while a page runs (streaming state, not a toggle someone set): never read as a leaked switch. */
export const SELF_CHANGING_HANDLES: readonly string[] = ['terrainPool.frustumCulled', 'serverObjectManager.remoteTransitionWorld'];

/** The differences between the handle snapshot taken right after login and one taken now, self-changing handles left out. Empty = no switch leaked. */
export function handleLeaks(baseline: Record<string, string>, now: Record<string, string>): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(baseline), ...Object.keys(now)]);
  for (const k of [...keys].sort()) {
    if (SELF_CHANGING_HANDLES.includes(k)) continue;
    if (baseline[k] !== now[k]) out.push(`${k}: ${baseline[k] ?? '(absent)'} -> ${now[k] ?? '(absent)'}`);
  }
  return out;
}

/**
 * The page statement that puts one override-style `acDebug` switch back to its baseline reading, or null when the handle is not one we know how to put back (a patched
 * function's own-ness: only a reload undoes it). `baseline` is the fingerprint's text for the handle: `null`, `true`, `false` or `<override>/<dry>`. The caller verifies
 * by reading the handles again, so a wrong guess here costs a session reopen, never a wrong measurement.
 */
export const OVERRIDE_SETTERS: Readonly<Record<string, { setter: string; dry: boolean }>> = {
  'acDebug.doorwayFlood': { setter: 'setDoorwayFlood', dry: false },
  'acDebug.doorClose': { setter: 'setDoorClose', dry: true },
  'acDebug.doorwayQuery': { setter: 'setDoorwayQuery', dry: true },
  'acDebug.backdropClip': { setter: 'setBackdropClip', dry: true },
  'acDebug.doorwayPlanes': { setter: 'setDoorwayPlanes', dry: true },
  'acDebug.creatureWalk': { setter: 'setCreatureWalk', dry: false },
  'acDebug.offscreenObjects': { setter: 'setOffscreenObjects', dry: false },
  'acDebug.unreachedObjects': { setter: 'setUnreachedObjects', dry: false },
  'acDebug.unreachedEmitters': { setter: 'setUnreachedEmitters', dry: false },
  'acDebug.lodFast': { setter: 'setLodFast', dry: false },
  'acDebug.animLod': { setter: 'setAnimLod', dry: false },
  'acDebug.cutoutBatch': { setter: 'setCutoutBatch', dry: false },
  'acDebug.overlayArray': { setter: 'setOverlayArray', dry: false },
  'acDebug.opaqueSort': { setter: 'setOpaqueProgramSort', dry: false },
};

const literal = (t: string): string => (t === 'null' || t === 'undefined' || t === 'none' ? 'null' : t === 'true' ? 'true' : t === 'false' ? 'false' : 'null');

/** Page expression for one leaked handle (see OVERRIDE_SETTERS), or null when it has no known setter. */
export function handleResetJs(key: string, baselineText: string | undefined): string | null {
  const o = OVERRIDE_SETTERS[key];
  if (!o || baselineText === undefined) return null;
  const [ov, dry] = baselineText.split('/');
  const args = o.dry ? `${literal(ov!)}, ${literal(dry ?? 'false')}` : literal(ov!);
  return `(() => { const d = window.acDebug; if (!d || typeof d.${o.setter} !== 'function') return false; d.${o.setter}(${args}); return true; })()`;
}

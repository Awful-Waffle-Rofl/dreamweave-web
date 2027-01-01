/**
 * The live-session plumbing shared by the playtest tools: serve this worktree as the agent TEST build with Vite (or use AC_BASE), open the browser
 * through openSession, boot the page into the world, attach the ac-agent daemon and build the ShardControl. Extracted unchanged from
 * tools/playtest/phase0-gate.ts; the caller still owns runLive, argument parsing and the run deadline.
 *
 * Failures print their message to stderr (as the gate always did) and come back as `{ ok: false, exit }`. Whatever was started stays registered in
 * `SessionResources`, so the caller's `finally` can `close()` it even when the run deadline fired in the middle of an open.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { AgentClient, findDaemon, startDaemon } from '../ac-agent/client.ts';
import type { WalkStopReason } from '../../packages/renderer/src/agent/types.ts';
import { HEMMED_FIGHT_MS, killOf, walkClearingBlockers, type Blocker, type BlockerFight, type BlockerKill } from '../../packages/renderer/src/dreamweave/autoplay/blockerFight.ts';
import { globalOf, pointTarget, type LeverPoint } from './lever-doors.ts';
import { callerFor, isStillInProgress, parseTravelText, TOOL_BY_NAME, TOOL_CALLER } from '../ac-agent/tools.ts';
import { waitSettled } from './spawn-walk.ts';
import { attachCrashAlarms, claimOnGoto, gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, openSession, REPO } from '../lib/game-session.ts';
import { envProfileDir, type TempProfile } from '../lib/temp-profile.ts';
import { DEVTOOLS_PORT_ARG, devToolsUrl, waitForDevToolsPort } from './devtools-port.ts';
import { ATTACH_CONNECT_TIMEOUT_MS, collectAttachDiagnostics, redactSecrets, EXIT, type AgentPort, type BuildIdentity, type ShopView, type WalkHooks } from './runner-core.ts';
import { PortBusyError } from './bundle.ts';
import type { FightScene, LootPhases } from './fight.ts';
import { bootPage, datLinkProblem, IDENTITY_JS, shardTargetProblem, waitForHttp, neverInWorld } from './phase0-gate-lib.ts';
import { PageLog } from './evidence.ts';
import { acDebugSender, FileChatTail, PageConsoleChatSource, ShardControl, type ChatSource } from './shard-control.ts';

/** A port nothing listens on: bind it ourselves (a /dev/tcp probe of a closed port can hang for minutes under WSL mirrored networking). */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
export async function freePort(from: number): Promise<number> { for (let p = from; p < from + 50; p++) if (await portFree(p)) return p; throw new Error(`no free port from ${from}`); }

/**
 * The port a single session's Vite dev server takes. `strict` (a launched browser in the shared default profile: no AC_BROWSER_PROFILE_DIR, no --attach): only `from`
 * itself, because another port is another origin and the profile would import the 1.3-1.8 GB of game files again for it (the same rule as serveBundle's strict mode,
 * PortBusyError). Not strict: the first free port from `from`, as before.
 */
export async function vitePortFor(from: number, strict: boolean, free: (port: number) => Promise<boolean> = portFree): Promise<number> {
  if (await free(from)) return from;
  if (strict) throw new PortBusyError(`port ${from} is already in use, so Vite cannot serve this worktree from the origin this browser profile has the game files for. Another port is another origin and would import the 1.3-1.8 GB of game files again into the shared profile: free port ${from}, or pass --port, or set AC_BROWSER_PROFILE_DIR to a folder of your own for this run (then a busy port moves to the next free one).`);
  for (let p = from + 1; p < from + 50; p++) if (await free(p)) return p;
  throw new Error(`no free port from ${from}`);
}

/** A busy Vite port is an error (not the next free port) when this run launches the browser in the shared default profile: no --attach, no AC_BROWSER_PROFILE_DIR. The same rule as parallel-open.ts. */
export const strictVitePort = (attach: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean => !attach && envProfileDir(env) === undefined;

export const readIdentityOf = (page: Page): Promise<BuildIdentity> => page.evaluate(IDENTITY_JS) as Promise<BuildIdentity>;

/** The gate's view of a failed daemon attach: see collectAttachDiagnostics. The CDP connection gets a 5 s connect timeout. */
function daemonAttachDiagnostics(cdp: string, own: Page, notes: string[]): Promise<string> {
  return collectAttachDiagnostics(own, notes, async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.connectOverCDP(cdp, { timeout: ATTACH_CONNECT_TIMEOUT_MS });
    return { pages: browser.contexts().flatMap((c) => c.pages()), close: () => browser.close() };
  });
}

/**
 * A tool's output as an AgentPort answer. `ok` is false for an error AND for `targetGone` (a target that died or went before the action): the tool
 * calls that "not an error" so its CLI exits 0, but a step that needed the action done has not had it. `goneIsOk` is for attack alone: a dead target is
 * what an attack step wants (the step's own post assertion still decides whether the kill counted); cast and use keep it a failure. Only cast and attack set it
 * (AgentApi.ts), so for walk, use and give this reads exactly like `!isError`.
 */
export const agentAnswer = (o: { text: string; isError?: boolean; targetGone?: boolean }, goneIsOk = false): { ok: boolean; text: string } => ({ ok: !o.isError && (goneIsOk || !o.targetGone), text: o.text });

/** A tool's `data.<key>` as a WalkStopReason (the walk's structured stop, carried beside the text), or undefined when absent or not that shape. */
export function stopReasonOf(data: Record<string, unknown> | undefined, key: 'reason' | 'blocker' = 'reason'): WalkStopReason | undefined {
  const r = data?.[key] as Partial<WalkStopReason> | undefined;
  if (!r || (r.kind !== 'lever-only' && r.kind !== 'locked-door') || !Array.isArray(r.doors)) return undefined;
  const doors = r.doors.filter((d): d is { guid: number; name: string } => !!d && typeof d.guid === 'number').map((d) => ({ guid: d.guid, name: typeof d.name === 'string' ? d.name : '' }));
  return { kind: r.kind, doors, ...(typeof r.missing === 'string' ? { missing: r.missing } : {}) };
}

/** ac_travel's output as the AgentPort answer: ok when it arrived, the follower's typed `reason`, the trip's time, and the `blocker` (the door a failed trip ended stuck at, TravelOutcome.blocker). */
export const travelAnswer = (o: { text: string; isError?: boolean; data?: Record<string, unknown> }, t: { arrived: boolean; reason: string | null; elapsedMs: number | null } | null): { ok: boolean; text: string; reason: string | null; elapsedMs?: number; blocker?: WalkStopReason } => {
  const blocker = stopReasonOf(o.data, 'blocker');
  return { ok: !o.isError && t !== null && t.arrived, text: o.text, reason: t?.reason ?? null, ...(t?.elapsedMs != null ? { elapsedMs: t.elapsedMs } : {}), ...(blocker ? { blocker } : {}) };
};

/** The monsters a walk's answer names as holding the body (AgentApi.walkTo `hemmedBy`), or undefined when none. */
export function hemmedByOf(v: unknown): Blocker[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const held = v.filter((h): h is Blocker => !!h && typeof (h as Blocker).guid === 'number' && typeof (h as Blocker).dist === 'number')
    .map((h) => ({ guid: h.guid, name: typeof h.name === 'string' ? h.name : '', dist: h.dist }));
  return held.length > 0 ? held : undefined;
}

/** ac_walk_to's output as the AgentPort answer: `agentAnswer`, plus the walk's structured stop (`reason`) when it ended stuck at a door, and who held the body (`hemmedBy`). */
export const walkAnswer = (o: { text: string; isError?: boolean; targetGone?: boolean; data?: Record<string, unknown> }): { ok: boolean; text: string; reason?: WalkStopReason; noLine?: boolean; hemmedBy?: Blocker[] } => {
  const reason = stopReasonOf(o.data);
  const hemmedBy = hemmedByOf(o.data?.hemmedBy);
  return { ...agentAnswer(o), ...(reason ? { reason } : {}), ...(o.data?.noLine === true ? { noLine: true } : {}), ...(hemmedBy ? { hemmedBy } : {}) };
};

/** What the fight call is given over the fight's own limit before the daemon or its client gives up on it (ms). */
export const FIGHT_CALL_SPARE_MS = 30_000;

/** The doors of an observe answer (`filter: 'door'`) as the state of door `guid`: true open, false shut, null not listed (out of view) or no `open` flag. */
export const doorOpenIn = (o: { nearby?: Array<{ guid: number; open?: boolean }> } | null | undefined, guid: number): boolean | null => {
  const d = o?.nearby?.find((x) => x.guid === guid);
  return typeof d?.open === 'boolean' ? d.open : null;
};

/** Whether an observe answer lists object `guid`; null when there is no list. The page's observe leaves out what the client has let go. */
export const listedIn = (o: { nearby?: Array<{ guid: number }> } | null | undefined, guid: number): boolean | null => (o?.nearby ? o.nearby.some((x) => x.guid === guid) : null);

/** ac_autoplay's output as the AgentPort answer: `ok` follows the tool (a refused start, an unreachable page), the rest is the page's own `data`. */
export const autoplayAnswer = (o: { text: string; isError?: boolean; data?: Record<string, unknown> }): { ok: boolean; stopReason?: string; targetDied?: number; blows?: number; held?: boolean; unsupported?: boolean; message?: string } => {
  const d = o.data ?? {};
  return {
    ok: !o.isError && d.ok !== false,
    ...(typeof d.stopReason === 'string' ? { stopReason: d.stopReason } : {}),
    ...(typeof d.targetDied === 'number' ? { targetDied: d.targetDied } : {}),
    ...(typeof d.blows === 'number' ? { blows: d.blows } : {}),
    ...(typeof d.held === 'boolean' ? { held: d.held } : {}),
    ...(d.unsupported === true ? { unsupported: true } : {}),
    message: o.text,
  };
};

/** ac_loot's output as the AgentPort answer: `taken` is the guids the page reported moving into the pack (absent when the call never got that far). */
export const lootAnswer = (o: { text: string; isError?: boolean; data?: Record<string, unknown> }): { ok: boolean; taken?: number[]; phases?: LootPhases; message?: string; listed?: number; unnamed?: number; notTried?: string[]; locked?: boolean } => {
  const taken = Array.isArray(o.data?.taken) ? (o.data!.taken as unknown[]).filter((g): g is number => typeof g === 'number') : undefined;
  const p = o.data?.phases as Partial<LootPhases> | undefined;
  const phases = p && typeof p === 'object' && typeof p.totalMs === 'number' ? (p as LootPhases) : undefined;
  const notTried = Array.isArray(o.data?.notTried) ? (o.data!.notTried as unknown[]).filter((n): n is string => typeof n === 'string') : undefined;
  return { ok: !o.isError, ...(taken ? { taken } : {}), ...(phases ? { phases } : {}), ...(typeof o.data?.listed === 'number' ? { listed: o.data.listed } : {}), ...(typeof o.data?.unnamed === 'number' ? { unnamed: o.data.unnamed } : {}), ...(notTried ? { notTried } : {}), ...(o.data?.locked === true ? { locked: true } : {}), message: o.text };
};

/**
 * The ac-agent tool wrappers as an AgentPort, for the daemon of `profile`.
 * No walk here avoids monsters (no detour round them outdoors, no stop short of a sleeping group indoors): `ac_walk_to` and the page's `walkTo` both do by default, so every walk
 * says false. Nor does one stop for an attacker: `walkTo` and `walkToPoint` say stop_on_aggro false, which the page takes as walk on when one comes and when you are hit, and
 * `use` says flee, the same for the walk inside it. The page's stop at critical health and its fall limit hold either way.
 * A `walkTo` or `walkToPoint` that creatures hold (its answer names them) has them cleared and the same walk run again: the loop and the fight are the
 * route follower's (dreamweave/autoplay/blockerFight.ts), the fight run on the page (`dwClearBlocker`). A page without that call answers the walk as it was.
 */
export function makeAgentPort(profile: string): AgentPort {
  const tool = (name: string, a: Record<string, unknown>, goneIsOk = false) => TOOL_BY_NAME.get(name)!.run({ ...a, profile }).then((o) => agentAnswer(o, goneIsOk));
  let hooks: WalkHooks | null = null;
  const clearAndWalk = <T extends { ok: boolean; hemmedBy?: Blocker[] }>(first: T, walkAgain: () => Promise<T>, toward: string, onFight?: (maxMs: number) => void): Promise<T> => {
    const left = (): number => hooks?.leftMs() ?? Number.POSITIVE_INFINITY;
    return walkClearingBlockers(first, {
      walkAgain, toward,
      alive: () => left() > 0,
      note: (line, f) => { hooks?.note(line); const k = killOf(f); if (k) hooks?.killed?.(k); },
      fight: async (hemmedBy) => {
        const maxMs = Math.min(HEMMED_FIGHT_MS, left());
        onFight?.(maxMs);
        const caller = callerFor(profile);
        try {
          const r = await caller.call<(BlockerFight & { ok?: boolean; message?: string }) | null>('dwClearBlocker', [hemmedBy, { maxMs }], maxMs + FIGHT_CALL_SPARE_MS);
          // A reply deadline shorter than the fight (AC_AGENT_REPLY_S): the fight goes on in the page and ends by itself; no walk is run over it.
          if (r && isStillInProgress(r as { ok: boolean; message: string })) { hooks?.note(`clearing a blocker on the way to ${toward}: the daemon answered before the fight ended`); return null; }
          return r?.foe ? r : null;
        } catch (e) {
          // An older page has no such call: the walk answers as it did.
          if (/unknown (agent )?method/i.test(e instanceof Error ? e.message : String(e))) return null;
          throw e;
        }
      },
    });
  };
  return {
    walkHooks: (h) => { hooks = h; },
    walkTo: async (target, opts) => {
      const walk = () => TOOL_BY_NAME.get('ac_walk_to')!.run({ target, within: opts?.within ?? 3, timeout_s: opts?.timeoutS ?? 60, avoid_monsters: false, stop_on_aggro: false, ...(opts?.line === true ? { line: true } : {}), profile }).then(walkAnswer);
      const first = await walk();
      return opts?.clear === false ? first : clearAndWalk(first, walk, target, opts?.onFight);
    },
    use: (target) => tool('ac_use', { target, flee: true }),
    appraise: (target) => tool('ac_appraise', { target }),
    give: (item, target) => tool('ac_give', { item, target }),
    useOn: (item, target) => tool('ac_use_on', { item, target }),
    peace: () => tool('ac_combat_mode', { mode: 'peace' }),
    attack: (target) => tool('ac_attack', { target }, true),
    travel: async (timeoutMs, arriveIn, goal) => {
      const o = await TOOL_BY_NAME.get('ac_travel')!.run({
        profile, timeout_s: Math.max(1, Math.ceil(timeoutMs / 1000)),
        // The runner travels only after its own `navto` (executor.ts): the target is the one it set.
        test_target: true,
        ...(arriveIn && arriveIn.length > 0 ? { arrive_in: arriveIn.map((n) => `0x${n.toString(16)}`).join(',') } : {}),
        ...(goal ? { goal: `0x${(goal.cell >>> 0).toString(16)},${goal.x},${goal.y},${goal.z}` } : {}),
      });
      const t = parseTravelText(o.text);
      // The trip's own blocker fights go into the run record as the runner's walks' do.
      if (Array.isArray(o.data?.cleared)) for (const line of o.data.cleared) if (typeof line === 'string') hooks?.note(line);
      if (Array.isArray(o.data?.killed)) for (const k of o.data.killed as BlockerKill[]) if (typeof k?.name === 'string' && typeof k.guid === 'number') hooks?.killed?.(k);
      return travelAnswer(o, t);
    },
    // Strict lever doors: the page's own walkTo with a playbook position (map coordinates and a height, as ac_walk_to takes them but exact to ~2 cm), and the door states of observe.
    walkToPoint: async (point, within, timeoutMs = 60_000, opts) => {
      const d = findDaemon(profile);
      if (!d) return { ok: false, text: 'no agent daemon for this profile' };
      const { target, z } = pointTarget(point);
      const client = new AgentClient(d);
      const walk = async (): Promise<{ ok: boolean; text: string; reason?: WalkStopReason; hemmedBy?: Blocker[] }> => {
        const r = await client.call<{ ok: boolean; message: string; reason?: unknown; hemmedBy?: unknown }>('walkTo', [target, { within, z, timeoutMs, knownGoal: { cell: point.cell, ...globalOf(point), z }, avoidMonsters: false, stopOnAggro: false }], 320_000);
        // The daemon answers an acting call after 240 s with ok and "still in progress ... keeps going": the walk has NOT arrived and is still running. Not arrived, and stopped.
        if (isStillInProgress(r)) {
          await client.call('stopMoving').catch(() => undefined);
          return { ok: false, text: `the walk was still running when the daemon answered and was stopped: ${String(r.message ?? '').slice(0, 160)}` };
        }
        const reason = stopReasonOf({ reason: r.reason });
        const hemmedBy = hemmedByOf(r.hemmedBy);
        return { ok: r.ok === true, text: String(r.message ?? ''), ...(reason ? { reason } : {}), ...(hemmedBy ? { hemmedBy } : {}) };
      };
      return clearAndWalk(await walk(), walk, target, opts?.onFight);
    },
    stopMoving: async () => {
      const d = findDaemon(profile);
      if (d) await new AgentClient(d).call('stopMoving').catch(() => undefined);
    },
    waitSettled: (timeoutMs) => {
      const d = findDaemon(profile);
      if (!d) return Promise.resolve({ ready: false, why: 'no agent daemon for this profile' });
      const c = new AgentClient(d);
      return waitSettled({
        screen: async () => (await c.call<{ screen?: string }>('status').catch(() => null))?.screen ?? null,
        where: async () => bodyGlobalOf(await c.call<WhereAnswer>('where').catch(() => null)),
        // A page without the call (an older build) cannot say: the zone then counts as known.
        zone: async () => { try { const z = await c.call<unknown>('dwZoneState'); return typeof z === 'string' ? z : null; } catch { return null; } },
        sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        now: () => Date.now(),
      }, timeoutMs);
    },
    // Baked spawn walks (spawn-walk.ts): where the body stands (the page's `where` is global metres; the walker's frame is landblock-local), and the route lengths to a set of points.
    bodyAt: async () => {
      const d = findDaemon(profile);
      if (!d) return null;
      return bodyPointOf(await new AgentClient(d).call<WhereAnswer>('where'));
    },
    creaturesNear: async () => {
      const d = findDaemon(profile);
      if (!d) return [];
      const o = await new AgentClient(d).call<ObservationSlice>('observe', [{ radius: SCENE_RADIUS_M, max: SCENE_MAX_OBJECTS }]);
      return (o.nearby ?? []).filter((x) => x.kind === 'monster' || x.kind === 'npc').map((x) => ({ name: x.name, kind: x.kind, ...(x.dying === true ? { dying: true } : {}) }));
    },
    // The tool table's own caller (the hosted connector's relay when one is set, else the daemon), as containersNear: no daemon is undefined, so the trace says so.
    objectsNear: async (opts) => {
      if (!TOOL_CALLER.getStore() && !findDaemon(profile)) return undefined;
      const caller = callerFor(profile);
      const objs = objectsOf(await caller.call<ObservationSlice>('observe', [{ radius: SCENE_RADIUS_M, max: SCENE_MAX_OBJECTS }]));
      const ids = objs.filter((o) => o.clearable === true).map((o) => o.guid);
      if (!opts?.engage || ids.length === 0) return objs;
      // Auto Fight's own engage rule, asked of the page for the creatures that could be in the way: a page without the call (an older build) or with no run going says nothing.
      let verdicts: unknown = null;
      try { verdicts = await caller.call<unknown>('engageVerdicts', [ids]); } catch { verdicts = null; }
      return withEngage(objs, verdicts);
    },
    // Auto Fight's engage rule for these guids (AgentApi.engageVerdicts). A page without the call (an older build) or with no run going answers null: no verdict.
    engageVerdicts: async (guids) => {
      if (!TOOL_CALLER.getStore() && !findDaemon(profile)) return null;
      return engageVerdictsOf(await callerFor(profile).call<unknown>('engageVerdicts', [guids]));
    },
    // The page's own reading of the melee approach (a structured value). A page without the call, or a daemon that cannot answer, says nothing: the held clock alone decides.
    approachState: async () => {
      if (!TOOL_CALLER.getStore() && !findDaemon(profile)) return null;
      try { return approachStateOf(await callerFor(profile).call<unknown>('approachState', [])); } catch { return null; }
    },
    routeLengths: async (points) => {
      const d = findDaemon(profile);
      if (!d) return points.map(() => null);
      const r = await new AgentClient(d).call<unknown>('routeLengths', [points.map((p) => ({ cell: p.cell, x: p.x, y: p.y, z: p.z }))]);
      return Array.isArray(r) ? points.map((_, i) => (typeof r[i] === 'number' && Number.isFinite(r[i]) ? (r[i] as number) : null)) : points.map(() => null);
    },
    doorOpen: async (guid) => {
      const d = findDaemon(profile);
      if (!d) return null;
      return doorOpenIn(await new AgentClient(d).call<{ nearby?: Array<{ guid: number; open?: boolean }> }>('observe', [{ radius: DOOR_RADIUS_M, max: DOOR_MAX_OBJECTS, filter: 'door' }]), guid);
    },
    inView: async (guid) => {
      const d = findDaemon(profile);
      if (!d) return null;
      return listedIn(await new AgentClient(d).call<{ nearby?: Array<{ guid: number }> }>('observe', [{ radius: DOOR_RADIUS_M, max: DOOR_MAX_OBJECTS }]), guid);
    },
    // The doors the playbook's data has an opener for, told to the page (AgentApi.setDataOpenerDoors); null clears it. No daemon: nothing to tell (null).
    // An error (an older page without the call, a daemon that timed out) is thrown to the executor, which logs it: a strict run must not fall back to the normal-play walker unseen.
    dataOpenerDoors: async (guids) => {
      const d = findDaemon(profile);
      if (!d) return null;
      const n = await new AgentClient(d).call<unknown>('dataOpenerDoors', [guids]);
      return typeof n === 'number' ? n : null;
    },
    // The strict run's bigger standing-search slice (AgentApi.setPlaytestSearchSlice). No daemon: nothing to tell. An error is thrown to the executor, which logs it.
    playtestSearchSlice: async (on) => {
      const d = findDaemon(profile);
      if (!d) return null;
      const r = await new AgentClient(d).call<unknown>('playtestSearchSlice', [on]);
      return typeof r === 'boolean' ? r : null;
    },
    forgetWalkerMemory: async () => {
      const d = findDaemon(profile);
      if (!d) return null;
      const r = await new AgentClient(d).call<unknown>('forgetWalkerMemory', []);
      return typeof r === 'boolean' ? r : null;
    },
    pickUp: (item) => tool('ac_pick_up', { item }),
    waitChat: (seconds) => tool('ac_wait', { types: 'chat', timeout_s: seconds }),
    autoplay: async (opts) => {
      // An empty list must not reach the tool: it reads '' as "no list" and the run would fight everything the engage rule allows.
      if (opts.questTarget !== undefined && opts.questTarget.length === 0) return { ok: false, message: 'questTarget is empty: leave it out to fight anything the engage rule allows' };
      const o = await TOOL_BY_NAME.get('ac_autoplay')!.run({
        profile, attack: opts.attack, nav: opts.nav, ...(opts.questTarget ? { quest_target: opts.questTarget.join(',') } : {}),
      });
      return autoplayAnswer(o);
    },
    // Hold or carry on the run that is going, with no stop and no new start (the page's `hold`); a page without it answers a refusal and the executor stops and starts instead.
    hold: async (mode) => autoplayAnswer(await TOOL_BY_NAME.get('ac_autoplay')!.run({ profile, hold: mode })),
    loot: async (container, match, opts) => {
      // One options object (a bare number is the older `max`): each field becomes its ac_loot argument.
      const o = typeof opts === 'number' ? { max: opts } : opts;
      const r = await TOOL_BY_NAME.get('ac_loot')!.run({ profile, target: `#${(container >>> 0).toString(16)}`, match, ...(o?.max !== undefined ? { max: o.max } : {}), ...(o?.expectItem ? { expect_item: true } : {}), ...(o?.unlock ? { unlock: true } : {}) });
      return lootAnswer(r);
    },
    deathMark: async () => {
      const d = findDaemon(profile);
      if (!d) return null;
      const all = await new AgentClient(d).call<Array<{ seq: number }>>('events', [0]);
      return all.length > 0 ? all[all.length - 1].seq : 0;
    },
    diedSince: async (mark) => {
      const d = findDaemon(profile);
      if (!d) return false;
      return (await new AgentClient(d).call<Array<{ type: string }>>('events', [mark])).some((e) => e.type === 'death');
    },
    scene: async () => {
      const d = findDaemon(profile);
      if (!d) return null;
      return sceneOf(await new AgentClient(d).call<ObservationSlice>('observe', [{ radius: SCENE_RADIUS_M, max: SCENE_MAX_OBJECTS, filter: 'corpse' }]));
    },
    // The chests round the body with their distance, nearest first (observe lists by distance): the container a `takeFrom` opens. Corpses are `corpse`, never `container`.
    containersNear: async () => {
      // The tool table's own caller (the hosted connector's relay when one is set, else the daemon), as the tools use: no daemon is an empty list, as for the scene.
      if (!TOOL_CALLER.getStore() && !findDaemon(profile)) return [];
      return containersOf(await callerFor(profile).call<ObservationSlice>('observe', [{ radius: SCENE_RADIUS_M, max: SCENE_MAX_OBJECTS, filter: 'container' }]));
    },
    openShop: async (target) => {
      const o = await tool('ac_vendor', { target });
      if (!o.ok) return o;
      const c = callerFor(profile);
      const shop = await c.call<ShopView | null>('vendorData', []);
      if (!shop) return { ok: false, text: `the shop window of ${target} is not open: ${o.text}` };
      const purse = (await c.call<{ me?: { pyreals?: number } } | null>('observe', [{ radius: 1, max: 1 }]))?.me?.pyreals;
      return { ...o, shop, ...(typeof purse === 'number' ? { purse } : {}) };
    },
    buy: (item, amount, vendor) => tool('ac_buy', { item, amount, vendor }),
    equip: (item, slot) => tool('ac_equip', { item, ...(slot !== undefined ? { slot } : {}) }),
    characterSheet: async () => (await TOOL_BY_NAME.get('ac_character')!.run({ profile })).text,
  };
}

/** The page's `where` (AgentApi surface): global map metres (landblock-local plus 192 m per landblock column and row), the floor height, and the cell id. Null when not in the world. */
export type WhereAnswer = { x: number; y: number; z: number; cell: number } | null;

/** `where` as the walker's frame: landblock-local metres with the cell (the frame of `walkToPoint`). Null for no answer or a cell that is not a number. */
export function bodyPointOf(w: WhereAnswer | undefined): LeverPoint | null {
  if (!w || ![w.x, w.y, w.z, w.cell].every((n) => typeof n === 'number' && Number.isFinite(n)) || w.cell === 0) return null;
  const cell = w.cell >>> 0;
  return { cell, x: w.x - ((cell >>> 24) & 0xff) * 192, y: w.y - ((cell >>> 16) & 0xff) * 192, z: w.z };
}

/** `where` with its fields checked, or null: the global position and cell as the settle wait compares them. */
export function bodyGlobalOf(w: WhereAnswer | undefined): { x: number; y: number; z: number; cell: number } | null {
  return w && [w.x, w.y, w.z, w.cell].every((n) => typeof n === 'number' && Number.isFinite(n)) ? { x: w.x, y: w.y, z: w.z, cell: w.cell >>> 0 } : null;
}

/** The slice of an observe answer the fight loop reads (AgentObservation: `me`, `target`, `nearby`). */
export interface ObservationSlice {
  me?: { dead?: boolean } | null;
  target?: { name?: string; dist?: number; health?: number } | null;
  nearby?: Array<{ guid: number; name: string; kind: string; wcid?: number; dist?: number; bearing?: number; dz?: number; dying?: boolean; clearable?: boolean }>;
}
const SCENE_RADIUS_M = 40;
/** The door read for a lever door: how far round the character it is looked for (a door across a big hall) and how many doors the answer holds. */
const DOOR_RADIUS_M = 200;
const DOOR_MAX_OBJECTS = 300;
/** The list is filtered to corpses (the observe filter matches the object's kind) before the cut, so a crowd of monsters cannot push a corpse past `max`. */
const SCENE_MAX_OBJECTS = 200;

/** The objects of an observe answer that have a distance, in the page's order (nearest first), with their guid and (when the client knows it) wcid: `AgentPort.objectsNear`. */
export function objectsOf(o: ObservationSlice | null | undefined): Array<{ guid: number; name: string; kind: string; wcid?: number; dist: number; bearing?: number; dz?: number; dying?: boolean; clearable?: boolean }> {
  return (o?.nearby ?? []).filter((x) => typeof x.dist === 'number' && Number.isFinite(x.dist)).map((x) => ({
    guid: x.guid, name: x.name, kind: x.kind, dist: x.dist as number,
    ...(typeof x.wcid === 'number' && x.wcid > 0 ? { wcid: x.wcid } : {}), ...(typeof x.bearing === 'number' && Number.isFinite(x.bearing) ? { bearing: x.bearing } : {}),
    ...(typeof x.dz === 'number' && Number.isFinite(x.dz) ? { dz: x.dz } : {}), ...(x.dying === true ? { dying: true } : {}), ...(x.clearable === true ? { clearable: true } : {}),
  }));
}

/** The page's `approachState` answer as the fight reads it; anything that is not a full record of finite numbers (null, an older page's error text) is no state. */
export function approachStateOf(raw: unknown): { guid: number; dist: number; inReach: boolean; stuckMs: number; stalls: number } | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!num(r.guid) || !num(r.dist) || typeof r.inReach !== 'boolean' || !num(r.stuckMs) || !num(r.stalls)) return null;
  return { guid: r.guid, dist: r.dist, inReach: r.inReach, stuckMs: r.stuckMs, stalls: r.stalls };
}

/** The page's `engageVerdicts` answer as a record of guid to null (engages) or the reason; anything else (null for no run going, an older page's error text) is no verdict. */
export function engageVerdictsOf(raw: unknown): Record<string, string | null> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (v === null || typeof v === 'string') out[k] = v;
  return out;
}

/**
 * `objects` with the page's engage verdicts (`engageVerdicts`: guid to null when Auto Fight's engage rule would engage it, else the reason): `engages` and, when refused,
 * `notEngaging`. An object the answer has no entry for, and every object when the answer is not a record, stays without a verdict (unknown, not refused).
 */
export function withEngage<T extends { guid: number }>(objects: readonly T[], verdicts: unknown): Array<T & { engages?: boolean; notEngaging?: string }> {
  const rec = verdicts !== null && typeof verdicts === 'object' && !Array.isArray(verdicts) ? (verdicts as Record<string, unknown>) : null;
  return objects.map((o) => {
    const v = rec === null ? undefined : rec[String(o.guid >>> 0)];
    if (v === null) return { ...o, engages: true };
    if (typeof v === 'string') return { ...o, engages: false, notEngaging: v };
    return { ...o };
  });
}

/** The `container` objects of an observe answer (chests; a corpse is its own kind), in the page's order (nearest first). */
export function containersOf(o: ObservationSlice | null | undefined): Array<{ guid: number; name: string; dist: number }> {
  // `dist`: metres from the body (observe's horizontal distance); a container the page gave no distance for is left out, because the take cannot tell which of two same-named chests it is.
  return (o?.nearby ?? []).filter((x) => x.kind === 'container' && typeof x.dist === 'number' && Number.isFinite(x.dist)).map((x) => ({ guid: x.guid, name: x.name, dist: x.dist as number }));
}

/** An observe answer as a FightScene; null when the page is not in the world (no `me`: a loading screen, a login). */
export function sceneOf(o: ObservationSlice | null | undefined): FightScene | null {
  if (!o || !o.me) return null;
  return {
    dead: o.me.dead === true,
    targetName: typeof o.target?.name === 'string' ? o.target.name : null,
    ...(typeof o.target?.dist === 'number' ? { targetDist: o.target.dist } : {}),
    ...(typeof o.target?.health === 'number' ? { targetHealth: o.target.health } : {}),
    corpses: (o.nearby ?? []).filter((x) => x.kind === 'corpse').map((x) => ({ guid: x.guid, name: x.name })),
  };
}

/** What the open has started so far (Vite children, the browser), so a cleanup can reach it even when the open itself never returned. */
export class SessionResources {
  readonly children: ChildProcess[] = [];
  browser: Browser | null = null;
  /** A temporary browser profile this run made (deleted after the browser closes); null with a persistent profile or an attached browser. */
  profile: TempProfile | null = null;
  /** Closes this session's own tab (a tab of a shared browser, or an attached browser's page). */
  tab: (() => Promise<unknown>) | null = null;
  /** A static server this run started (parallel runs serve a built bundle). */
  server: { close(): Promise<unknown> } | null = null;
  /** Shut down the daemon of `profile` (if any), close the tab and the browser, delete a temporary profile and kill the Vite children. Never throws. */
  async close(profile: string): Promise<void> {
    const d = findDaemon(profile);
    if (d) await new AgentClient(d).shutdown().catch(() => undefined);
    await this.closeShared();
  }

  /** Everything but a daemon: the tab, the browser, the temporary profile, the static server and the Vite children. A parallel run closes its shared browser this way after every session's own close. */
  async closeShared(): Promise<void> {
    await this.tab?.().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    await this.profile?.dispose().catch(() => undefined);
    await this.server?.close().catch(() => undefined);
    for (const c of this.children) if (c.pid) { try { process.kill(c.pid); } catch { /* already gone */ } }
  }
}

/**
 * The query params every playtest page opens with, on top of the login (`gameUrl` adds `tips=0` after them).
 * The `norender` no-draw option is not in this list: `playtestUrlParams` adds it per run (on by default with more than one session, `--render` turns it off)
 * and the run hands the result in through `PlaytestSessionOptions.urlParams`.
 */
export const PLAYTEST_URL_PARAMS: ReadonlyArray<readonly [string, string]> = [['agent', '1'], ['debug', '1'], ['diag', '1']];

/**
 * The URL params of a run's pages. `render`: true = the page draws (`norender=0`, which also beats AC_NORENDER), false = the no-draw mode (`norender=1`,
 * agent TEST build only: no draw loop, about 13 fewer cores for three tabs), null = the default: no-draw when the run has more than one session, and for one
 * session nothing is added (AC_NORENDER still applies there, as in every tool, because gameUrl reads it). Pure.
 */
export function playtestUrlParams(sessions: number, render: boolean | null): Array<[string, string]> {
  const base = PLAYTEST_URL_PARAMS.map(([k, v]): [string, string] => [k, v]);
  if (render === true) return [...base, ['norender', '0']];
  if (render === false || (render === null && sessions > 1)) return [...base, ['norender', '1'], ['portalworker', '0']]; // drawing nothing: no tunnel worker either
  return base;
}

export interface Viewport { width: number; height: number }

export interface PlaytestSessionOptions {
  /** How long to wait for the world (bootPage's default when unset). */
  worldMs?: number;
  /** The tab, before anything is loaded in it: for the caller's own listeners and screenshot. */
  onPage?: (page: Page) => void;
  /** First port to try for Vite (a free one at or above it is used). Unused when `base` is given. */
  port: number;
  /** A CDP URL of a browser to attach to, or undefined to launch one. */
  attach: string | undefined;
  /** The ac-agent daemon profile. */
  profile: string;
  /** The character the daemon attaches as; null = whichever character the tab enters (the account's only one), read from the page. */
  character: string | null;
  chatSource: 'daemon' | 'page';
  /** `@test` or `/test`. */
  command: string;
  /** Stop after the browser is open (no login, no boot, no daemon): the page handles only. */
  pageOnly?: boolean;
  /** Where the caller keeps its resources, so its cleanup can reach them. Defaults to a fresh one (returned as `resources`). */
  resources?: SessionResources;
  /** The run deadline's signal: once expired, no new phase starts and the open returns `{ ok: false, exit: SETUP }`. */
  signal?: { expired: boolean; /** Why it expired, for the log (default: the run deadline). */ reason?: string };
  log?: (line: string) => void;
  /** The browser window size (a launched browser at launch, an attached one per tab). Unset = game-session.ts's DEFAULT_VIEWPORT, as before. */
  viewport?: Viewport;
  /** A parallel run: the page is already served here (one static server for every tab), so no Vite starts and AC_BASE is not read or set. */
  base?: string;
  /** A parallel run: the one shared browser; this session takes its next tab. Unset = this session launches (or attaches to) its own browser. */
  host?: BrowserHost;
  /** A parallel run: this session's own login. Unset = AC_ACCOUNT / AC_PASSWORD from the environment. */
  login?: { account: string; password: string };
  /** Prefix for this session's log lines (`[s2]`). */
  tag?: string;
  /** URL params of the game page; default PLAYTEST_URL_PARAMS. */
  urlParams?: Array<[string, string]>;
}

/** What every open gives a runner: the page handles and the agent port. */
export interface PlaytestSessionBase {
  page: Page;
  readIdentity: () => Promise<BuildIdentity>;
  /** Page errors and agent console lines (credentials redacted), for failure reports. */
  pageNotes: string[];
  /** The page's agent log lines and travel trace, kept for the attempt evidence (tools/playtest/evidence.ts). */
  pageLog: PageLog;
  /** The ac-agent port for the daemon of `profile`. */
  agent: AgentPort;
  resources: SessionResources;
  /** `close()` is `resources.close(profile)`. */
  close: () => Promise<void>;
  /** The character the daemon drives (the one asked for, else the one the tab entered); '' for a page-only open with none asked for. */
  character: string;
}

/** A full open (page booted into the world, daemon attached): the shard control exists. */
export interface PlaytestSession extends PlaytestSessionBase {
  control: ShardControl;
  /** The daemon's chat log path. */
  chatLog: string;
}

/** A `pageOnly` open: no login, no daemon, so no shard control. */
export interface PageOnlySession extends PlaytestSessionBase {
  control: null;
  chatLog: '';
}

export type OpenResult<S = PlaytestSession | PageOnlySession> = { ok: true; session: S } | { ok: false; exit: number; /** The page opened but the character never got into the world. */ noWorld?: boolean };

/**
 * A browser for one or several sessions. `cdp` is the endpoint the daemons attach to. Each `openTab` is one more tab of it: a launched browser opens a page in its
 * one context (the first call hands out the page the browser started with), so every tab shares one origin's file system; an attached browser is connected
 * once per tab, as the single-session open always did. `close` ends the tab only; the browser itself is closed by the `SessionResources` it was opened with.
 */
export interface BrowserHost {
  cdp: string;
  openTab(viewport?: Viewport): Promise<{ page: Page; close: () => Promise<unknown> }>;
}

/** The slice of a Playwright page a launched browser's extra tab needs to be wired like openSession's. */
const wireExtraPage = (page: Page, browser: Browser): void => {
  claimOnGoto(page, browser, false);
  page.setDefaultTimeout(120_000);
  page.on('dialog', (d) => void d.dismiss());
  attachCrashAlarms(page);
};

/** The persistent browser profile of a launched playtest browser when AC_BROWSER_PROFILE_DIR is unset (the game files are imported into it once, about 1.3-1.8 GB, and every later run reuses them). */
export const DEFAULT_PLAYTEST_PROFILE_NAME = join('.cache', 'dw-playtest-profile');

/** The profile folder of a launched playtest browser: AC_BROWSER_PROFILE_DIR, else the one fixed default. Never a temporary folder per run (that re-imported the game files every run). Pure. */
export function playtestProfileDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return envProfileDir(env) ?? join(home, DEFAULT_PLAYTEST_PROFILE_NAME);
}

/**
 * Open the browser of a run. Attached: nothing starts (each tab connects over CDP). Launched: one browser through openSession, in the persistent profile
 * (AC_BROWSER_PROFILE_DIR, else ~/.cache/dw-playtest-profile; one browser per profile folder, so a second run at once is refused naming it), started with `--remote-debugging-port=0` so the BROWSER picks its DevTools port and reports it in
 * `<profile>/DevToolsActivePort` (devtools-port.ts); the old probe-then-release of a fixed port let two runs started together attach to each other's browser.
 */
export async function openBrowserHost(o: { attach?: string; viewport?: Viewport; resources: SessionResources }): Promise<BrowserHost> {
  if (o.attach) {
    const attach = o.attach;
    return { cdp: attach, openTab: async (viewport) => { const s = await openSession({ attach, timeoutMs: 120_000, ...(viewport ?? o.viewport ? { viewport: (viewport ?? o.viewport)! } : {}) }); return { page: s.page, close: () => s.browser.close() }; } };
  }
  const dir = playtestProfileDir();
  const since = Date.now() - 1000;
  const s = await openSession({ userDataDir: dir, extraArgs: [DEVTOOLS_PORT_ARG], timeoutMs: 120_000, ...(o.viewport ? { viewport: o.viewport } : {}) });
  o.resources.browser = s.browser;
  const cdp = devToolsUrl(await waitForDevToolsPort(dir, since));
  let first = true;
  return {
    cdp,
    openTab: async () => {
      if (first) { first = false; return { page: s.page, close: () => s.page.close() }; }
      const page = await s.page.context().newPage();
      wireExtraPage(page, s.browser);
      return { page, close: () => page.close() };
    },
  };
}

const SELF_NAME_JS = '(() => { const a = window.__acAgent; const me = a && a.self && a.self(); return me ? me.name : null; })()';

/** The name of the character the tab is in the world as, polled for `ms` (the agent API's self() is null for a moment after entry); null when it never answers. */
export async function readSelfName(page: Page, ms = 30_000): Promise<string | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await page.evaluate(SELF_NAME_JS).catch(() => null);
    if (typeof v === 'string' && v !== '') return v;
    if (Date.now() >= end) return null;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * The phases of the Phase 0 gate's main(), in order and with the same messages and exit codes:
 * 1. the page (AC_BASE, or Vite on this worktree, or `base`) 2. the browser 3. goto -> identity -> game-file import -> in world 4. the ac-agent daemon, ShardControl.
 * `buildHint` is wrongBuildHint(process.env, !!process.env.AC_BASE) read by the caller BEFORE this runs (this sets AC_BASE when it serves Vite).
 */
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string; pageOnly: true }): Promise<OpenResult<PageOnlySession>>;
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string; pageOnly?: false }): Promise<OpenResult<PlaytestSession>>;
export function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string }): Promise<OpenResult>;
export async function openPlaytestSession(o: PlaytestSessionOptions & { buildHint?: string }): Promise<OpenResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const say = (l: string): void => log(o.tag ? `${o.tag} ${l}` : l);
  const resources = o.resources ?? new SessionResources();
  const buildHint = o.buildHint ?? '';
  // At every phase boundary: once the run deadline has fired, start nothing new (the cleanup waits for the caller to settle, then shuts down what exists).
  const expiredAt = (phase: string): boolean => { if (o.signal?.expired) console.error(`${o.tag ? `${o.tag} ` : ''}[gate] ${o.signal.reason ?? 'run deadline reached'} before ${phase}`); return !!o.signal?.expired; };
  const fail = (exit: number): { ok: false; exit: number } => ({ ok: false, exit });

  // 1. The page: an already served TEST build (a parallel run's `base`, AC_BASE, a sim grant), or this worktree on a free port.
  if (o.base !== undefined) {
    // served by the caller, once for every session
  } else if (!process.env.AC_BASE) {
    const dat = ((): boolean => { try { return lstatSync(join(REPO, 'dat')).isSymbolicLink(); } catch { return false; } })();
    const datProblem = datLinkProblem(dat);
    if (datProblem) { console.error(datProblem); return fail(EXIT.SETUP); }
    if (expiredAt('serving Vite')) return fail(EXIT.SETUP);
    let port: number;
    try { port = await vitePortFor(o.port, strictVitePort(o.attach)); } catch (e) {
      if (!(e instanceof PortBusyError)) throw e;
      console.error(e.message);
      return fail(EXIT.SETUP);
    }
    const vite = spawn('node', ['node_modules/.bin/vite', '--port', String(port), '--strictPort'], {
      cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'],
      // ACJS_VITE_NO_RELOAD: no mid-run page reload. Its /@vite/client stand-in imports /@vite/env, so the dev `define`s (__DW_AGENT__) still reach the page.
      env: { ...process.env, ACJS_VITE_NO_RELOAD: '1', ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', NODE_OPTIONS: '--max-old-space-size=2048' },
    });
    resources.children.push(vite);
    const base = `http://localhost:${port}/`;
    const up = await waitForHttp({ probe: () => fetch(base, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false), ms: 120_000, died: () => vite.exitCode !== null || vite.signalCode !== null });
    if (up !== 'up') { console.error(up === 'died' ? `vite exited (code ${vite.exitCode}) before answering on ${base}: is node_modules installed in this worktree?` : `vite did not answer on ${base} in 120 s`); return fail(EXIT.SETUP); }
    process.env.AC_BASE = base;
    log(`[gate] serving this worktree as the agent TEST build on ${base}`);
  } else log(`[gate] using the page at AC_BASE=${process.env.AC_BASE} (it must be the agent TEST build; the identity check decides)`);

  // 2. The browser, through openSession like every live tool: persistent profile (AC_BROWSER_PROFILE_DIR) with its lock when we launch it, or the
  //    attached browser's own. A DevTools port lets the ac-agent daemon attach to the same tab (openBrowserHost: the browser picks it).
  if (expiredAt('launching the browser')) return fail(EXIT.SETUP);
  const host = o.host ?? await openBrowserHost({ attach: o.attach, viewport: o.viewport, resources });
  const tab = await host.openTab(o.viewport);
  resources.tab = tab.close;
  const cdp = host.cdp;
  const page = tab.page;
  o.onPage?.(page);
  // Page errors and agent lines, kept for a failed daemon attach (see daemonAttachDiagnostics).
  const pageNotes: string[] = [];
  const note = (t: string): void => { pageNotes.push(redactSecrets(t.slice(0, 400))); if (pageNotes.length > 60) pageNotes.shift(); };
  page.on('console', (m) => { const t = m.text(); if (m.type() === 'error' || /\[AC:Agent\]|agent/i.test(t)) note(`console.${m.type()}: ${t}`); });
  page.on('pageerror', (e) => note(`pageerror: ${e.message}`));
  const pageLog = new PageLog(page);
  const readIdentity = (): Promise<BuildIdentity> => readIdentityOf(page);
  const agent = makeAgentPort(o.profile);
  const close = (): Promise<void> => resources.close(o.profile);

  if (o.pageOnly) return { ok: true, session: { page, readIdentity, pageNotes, pageLog, control: null, agent, chatLog: '' as const, resources, close, character: o.character ?? '' } };

  // 3. goto -> identity -> import the game files -> in world (bootPage fixes that order; a fresh profile sits on the first-run screen without the import).
  const env = o.login || o.base !== undefined ? { ...process.env, ...(o.base !== undefined ? { AC_BASE: o.base } : {}), ...(o.login ? { AC_ACCOUNT: o.login.account, AC_PASSWORD: o.login.password } : {}) } : undefined;
  const url = gameUrl({ params: o.urlParams ?? PLAYTEST_URL_PARAMS.map(([k, v]): [string, string] => [k, v]), ...(env ? { env } : {}) });
  const urlRefused = shardTargetProblem([{ label: 'login URL', value: url }]);
  if (urlRefused) { console.error(urlRefused); return fail(EXIT.SETUP); }
  say(`[gate] opening ${url.replace(/(password=)[^&]*/, '$1***')}`);
  if (expiredAt('opening the page')) return fail(EXIT.SETUP);
  const boot = await bootPage({
    goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); },
    readIdentity,
    importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!o.attach }),
    inWorld: () => isTrue(page, IN_WORLD_JS),
    log: (l) => say(l),
  }, o.worldMs);
  if (boot) { console.error(boot.exit === EXIT.WRONG_BUILD ? boot.message + buildHint : boot.message); return { ...fail(boot.exit), noWorld: neverInWorld(boot.message) }; }

  // The character the daemon drives: the one asked for, else the one this tab is in the world as.
  const character = o.character ?? await readSelfName(page);
  if (character === null) { console.error(`${o.tag ? `${o.tag} ` : ''}could not read which character the tab entered (window.__acAgent.self() never answered): name it with --character / AC_CHARACTER[_n]`); return fail(EXIT.SETUP); }

  if (expiredAt('starting the daemon')) return fail(EXIT.SETUP);
  // 4. The ac-agent daemon attaches to this tab (an attached daemon never logs in).
  const { info } = await startDaemon({ profile: o.profile, attach: cdp, attachCharacter: character, timeoutMs: 120_000 }).catch(async (e: unknown) => {
    // The daemon's log stays on the machine that ran the job; say here what its tab search would have seen.
    console.error(await daemonAttachDiagnostics(cdp, page, pageNotes).catch((d: unknown) => redactSecrets(`(attach diagnostics failed: ${d instanceof Error ? d.message : String(d)})`)));
    throw e;
  });
  if (expiredAt('running the gate')) return fail(EXIT.SETUP);
  const chatLog = info.logFile.replace(/\.log$/, '.chat.log');
  const chat: ChatSource = o.chatSource === 'page' ? new PageConsoleChatSource(page) : new FileChatTail(chatLog);
  const control = new ShardControl({ send: acDebugSender(page as unknown as Parameters<typeof acDebugSender>[0]), chat, command: o.command });
  return { ok: true, session: { page, readIdentity, pageNotes, pageLog, control, agent, chatLog, resources, close, character } };
}

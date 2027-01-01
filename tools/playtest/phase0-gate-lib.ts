/**
 * Phase 0 gate for automated live playtests: the pure parts (the guide choice, the build identity check, the step runner, the exit codes).
 * tools/playtest/phase0-gate.ts wires them to a real page, daemon and server; tests/verify-playtest-shard-control.ts drives them with fakes.
 *
 * THE GUIDE: Content/quest-guides/UnbiddenDoorHoltburg.json (ACE origin/master, tier A, giver Edda Coleward, wcid 1000080).
 *   step 0 `talk`   done = stamp HoltburgUnbiddenDoorOffered   npc 1000080   (using Edda Coleward stamps it)
 *   step 3 `return` done = handIn 1000084 to npc 1000080 OR stamp HoltburgUnbiddenDoorReturned   (give her The Doorwright's Hand)
 * Why this one: no tier A guide has the `{"talk": npc}` detector AND a `handIn` detector (scanned all 162 tier A guides, 2026-12-11: the 2 guides
 * with a `talk` detector have no handIn, the 36 with a handIn have no `talk` detector). This one is the closest: its step 0 is the NPC-dialogue
 * step (id `talk`) and its step 3 is a real handIn to the SAME NPC, so one `goto npc` serves both and the item is one wcid. Steps 1 and 2 (the
 * dungeon and the boss) are skipped on purpose: `give 1000084` stands in for them, which is what the `/test give` verb is for. The NPC is placed on
 * the base-world surface of Holtburg by a landblock instance (Content/placements/holtburg_unbidden_door_surface.sql, realm 0, 0xA9B30017), so
 * `goto npc 1000080` resolves. The guide's `realm: 1` only scopes its `enter` step. Level min 5 is advisory: the guide has an empty `requires`.
 * [obs: git show origin/master:Content/quest-guides/UnbiddenDoorHoltburg.json, Content/sql/weenies/1000080 Edda Coleward.sql, 1000084 The Doorwright's Hand.sql]
 * NOT verified live: that Edda's Give emote for 1000084 pays out without the boss stamp (the emote reads unconditional); the live run is the check.
 */
import { describeResult, ShardTimeout } from './shard-control.ts';
import {
  DEFAULT_TIMEOUTS, EXIT, expect, makeReachNpc, makeStepRunner, StepFailure,
  type BuildIdentity, type GateResult, type GateTimeouts, type RunnerPorts, type StepResult,
} from './runner-core.ts';
export {
  ATTACH_CONNECT_TIMEOUT_MS, ATTACH_DIAGNOSTICS_LIMIT_MS, ATTACH_PROBE_JS, collectAttachDiagnostics, DEFAULT_TIMEOUTS, EXIT, isGameTabUrl, redactSecrets, StepFailure,
  type AgentPort, type BuildIdentity, type DiagPage, type GateResult, type GateTimeouts, type GatePorts, type StepCtx, type StepResult,
} from './runner-core.ts';
import { readSchedulerGrant, type GrantDeps } from '../lib/scheduler-grant.ts';

export interface GateGuide {
  guideId: string;
  npcWcid: number;
  /** What `ac_walk_to` / `ac_use` / `ac_give` call the NPC (the nearby-object name search). */
  npcName: string;
  talkStep: string;
  handInStep: string;
  itemWcid: number;
  itemName: string;
}

export const PHASE0_GUIDE: GateGuide = {
  guideId: 'UnbiddenDoorHoltburg',
  npcWcid: 1000080,
  npcName: 'Edda Coleward',
  talkStep: 'talk',
  handInStep: 'return',
  itemWcid: 1000084,
  itemName: "The Doorwright's Hand",
};

/** Run in the page. */
export const IDENTITY_JS = `(() => {
  const meta = (n) => { const m = document.querySelector('meta[name="' + n + '"]'); return m ? m.getAttribute('content') : null; };
  return { edition: meta('acjs-edition'), agent: meta('acjs-agent'), apiExposed: !!window.__acAgent, apiDataset: document.documentElement.dataset.dwAgentApi || null, canSend: !!(window.acDebug && typeof window.acDebug.sendChat === 'function') };
})()`;

/** Null when this is the agent-enabled DreamWeave TEST build; else why it is not. */
export function identityProblem(id: BuildIdentity): string | null {
  const bad: string[] = [];
  if (id.edition !== 'dreamweave') bad.push(`acjs-edition is ${JSON.stringify(id.edition)}, want "dreamweave"`);
  if (id.agent !== 'on') bad.push(`acjs-agent is ${JSON.stringify(id.agent)}, want "on" (build with ACJS_AGENT_TEST_BUILD=1)`);
  if (!id.apiExposed) bad.push('window.__acAgent is not exposed (open the page with ?agent)');
  if (id.apiDataset !== 'exposed') bad.push(`dataset.dwAgentApi is ${JSON.stringify(id.apiDataset)}, want "exposed"`);
  return bad.length ? bad.join('; ') : null;
}

/**
 * Appended to a "wrong build" message when the page was NOT served by the gate: under a sim grant the manager starts its own page server (a player
 * build), and sets AC_BASE to it. `baseFromEnv` is whether AC_BASE was already set when the gate started (the gate sets it itself when it serves Vite).
 * Empty otherwise.
 */
export function wrongBuildHint(env: NodeJS.ProcessEnv, baseFromEnv: boolean): string {
  if (!baseFromEnv || !env.SIM_GRANT) return '';
  return ' (this page is the sim manager\'s own page server, a player build: pass --no-page to sim so the gate serves the agent TEST build)';
}

/** `hint` only when the wrong-build `reason` is a meta-stamp problem (acjs-edition / acjs-agent): a missing __acAgent or dwAgentApi, or an unreadable page, is not what --no-page fixes. */
export function hintForReason(reason: string, hint: string): string {
  return /acjs-edition|acjs-agent/.test(reason) ? hint : '';
}

/** Null when the page can send chat as the bot; else the setup problem (exit 2, before the first send). */
export function senderProblem(id: BuildIdentity): string | null {
  return id.canSend ? null : 'window.acDebug.sendChat is not on the page: open it with ?debug on a VITE_ACJS_URL_OVERRIDES=1 build, or serve it with the Vite dev server';
}

// ---- F3: the shard this gate logs in to must be local ----

/** Hosts the gate refuses whatever else is true (the public client and the DreamWeave sites). */
export const DENIED_HOSTS: readonly string[] = ['playwebac.com', 'acdreamweave.com'];

export function isDeniedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return DENIED_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}

/** localhost, loopback, or an RFC1918 address. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The hosts a URL-ish value names: its own, and the `bridge=` parameter's. Null when it does not parse. */
export function hostsOf(value: string): string[] | null {
  try {
    const u = new URL(value);
    const out = [u.hostname];
    // Every bridge= value counts (the client reads the first today; a later client change must not open a gap), and each must parse.
    for (const bridge of u.searchParams.getAll('bridge')) { const b = hostsOf(bridge); if (!b) return null; out.push(...b); }
    return out;
  } catch { return null; }
}

/**
 * Null when every page, base and bridge this run would touch is local (localhost, loopback, RFC1918) or, outside the deny list, covered by a valid
 * sim grant (SIM_GRANT + its file, the machine the queue gave this job). Else the reason, for exit 2 BEFORE any navigation: a page's autologin
 * starts at goto, so the identity check is too late to protect a live shard.
 */
export function shardTargetProblem(values: ReadonlyArray<{ label: string; value: string | undefined }>, env: NodeJS.ProcessEnv = process.env, grantDeps: GrantDeps = {}): string | null {
  const granted = readSchedulerGrant(env, grantDeps).grant !== null;
  // Under a valid grant a non-local host is allowed only when it is the job's own bridge host (the AC_BRIDGE the scheduler injected). The deny list still wins.
  const ownBridge = granted && env.AC_BRIDGE ? (hostsOf(env.AC_BRIDGE) ?? []).map((h) => h.toLowerCase().replace(/\.$/, '')) : [];
  const bad: string[] = [];
  for (const { label, value } of values) {
    if (value === undefined || value.trim() === '') continue;
    const hosts = hostsOf(value);
    if (!hosts) { bad.push(`${label}=${JSON.stringify(value)} does not parse as a URL, so its host cannot be checked`); continue; }
    for (const h of hosts) {
      if (h.trim() === '') bad.push(`${label} has an empty host (a value like localhost:9090 parses as an opaque URL; write ws://localhost:9090)`);
      else if (isDeniedHost(h)) bad.push(`${label} names ${h}, a public DreamWeave / playwebac host`);
      else if (!isLocalHost(h) && !ownBridge.includes(h.toLowerCase().replace(/\.$/, ''))) bad.push(`${label} names ${h}: not localhost, loopback or a private (RFC1918) address${granted ? ', and not the sim job\'s own bridge host (AC_BRIDGE)' : ', and no valid sim grant covers it'}`);
    }
  }
  return bad.length ? `refusing to log in: automated playtests run on local and sim shards only. ${bad.join('; ')}` : null;
}

/** Null when the worktree has no `dat` symlink; else why serving Vite from it is refused (CLAUDE.md: a `dat` link to ~/ace-dats can loop and kill Vite's watcher). */
export function datLinkProblem(isSymlink: boolean): string | null {
  return isSymlink ? 'the worktree root has a `dat` symlink: remove it before serving Vite from here (a link to a dat folder that holds a self-loop kills the Vite watcher with ELOOP and the page never opens), or serve elsewhere and pass AC_BASE' : null;
}

// ---- F6: waiting for Vite, and an overall deadline ----

/** Poll `probe` until it is true, `ms` passes, or `died()` says the server process is gone (no point waiting out the clock on a crashed Vite). */
export async function waitForHttp(o: { probe: () => Promise<boolean>; ms: number; died: () => boolean; sleep?: (ms: number) => Promise<void>; now?: () => number; everyMs?: number }): Promise<'up' | 'timeout' | 'died'> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + o.ms;
  while (now() < end) {
    if (o.died()) return 'died';
    if (await o.probe()) return 'up';
    await sleep(o.everyMs ?? 1000);
  }
  return o.died() ? 'died' : 'timeout';
}

/**
 * Run `fn`; if it has not finished in `ms`, resolve `onDeadline` instead. `fn` is told through `signal.expired` and is expected to stop at its next
 * phase boundary. After the deadline this waits up to `settleMs` for `fn` to settle BEFORE resolving, so the caller's cleanup sees what `fn` was in the
 * middle of creating (a detached daemon that startDaemon had not finished starting) instead of racing it.
 */
export async function withDeadline<T>(ms: number, fn: (signal: { expired: boolean }) => Promise<T>, onDeadline: () => T, settleMs = 0): Promise<T> {
  const signal = { expired: false };
  let t: ReturnType<typeof setTimeout> | undefined;
  const running = fn(signal);
  const dead = new Promise<T>((resolve) => {
    t = setTimeout(() => {
      signal.expired = true;
      let s: ReturnType<typeof setTimeout> | undefined;
      const settled = running.then(() => undefined, () => undefined);
      void Promise.race([settled, new Promise<void>((r) => { s = setTimeout(r, settleMs); })]).then(() => { if (s) clearTimeout(s); resolve(onDeadline()); });
    }, ms);
  });
  // A run that returns only after the deadline fired still reports the deadline (and only after the settle wait above), never its own half-done result.
  try { return await Promise.race([running.then(async (v) => (signal.expired ? await dead : v)), dead]); } finally { if (t) clearTimeout(t); }
}

// ---- F1: page boot order ----

/** What `importDreamWeaveFilesIfRequested` returns. */
export type ImportStatus = 'disabled' | 'not-needed' | 'imported';

export interface BootPorts {
  goto(): Promise<void>;
  /** The meta stamps, read right after goto (the API is not up yet). */
  readIdentity(): Promise<BuildIdentity>;
  /** importDreamWeaveFilesIfRequested: feeds AC_DW_FILES_DIR to the first-run screen (a fresh profile sits there forever otherwise). Throws on failure. */
  importFiles(): Promise<ImportStatus>;
  inWorld(): Promise<boolean>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  log(line: string): void;
}

/**
 * goto -> identity (meta stamps: wrong build is exit 3) -> import the game files -> wait for the world. Null when the character is in the world,
 * else the exit and why. The import must sit between goto and the in-world wait.
 */
export async function bootPage(p: BootPorts, worldMs = 300_000): Promise<{ exit: number; message: string } | null> {
  const now = p.now ?? Date.now;
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  await p.goto();
  const early = await p.readIdentity();
  if (early.edition !== 'dreamweave' || early.agent !== 'on') {
    return { exit: EXIT.WRONG_BUILD, message: `wrong build: ${identityProblem({ ...early, apiExposed: true, apiDataset: 'exposed' })}` };
  }
  let imported: ImportStatus;
  try { imported = await p.importFiles(); p.log(`[gate] game-file import: ${imported}`); } catch (e) {
    return { exit: EXIT.SETUP, message: `importing the game files failed: ${(e as Error).message}. Set AC_DW_FILES_DIR to a folder holding the client dats (a Windows path for an attached Windows browser), and AC_BROWSER_PROFILE_DIR to one persistent profile folder.` };
  }
  const end = now() + worldMs;
  while (now() < end) {
    if (await p.inWorld()) return null;
    await sleep(2000);
  }
  if (await p.inWorld()) return null;
  const hint = imported === 'disabled' ? '. AC_DW_FILES_DIR is unset: a profile without the game files sits on the first-run "Get the game files" screen forever (set AC_DW_FILES_DIR to the client dats, and AC_BROWSER_PROFILE_DIR so the import happens once)' : '';
  return { exit: EXIT.SETUP, message: `${NO_WORLD} within ${Math.round(worldMs / 1000)} s${hint}` };
}

const NO_WORLD = 'the character did not enter the world';
/** Whether a bootPage failure is the wait for the world running out, not a wrong build or a failed import. */
export const neverInWorld = (message: string): boolean => message.startsWith(NO_WORLD);

/**
 * The gate. Order: identity -> ping -> reset quests -> goto npc -> walk + use -> assert talk step done -> give item -> assert item ->
 * walk + give -> assert handIn step done. The first failed step stops the run and dumps the chat tail and a screenshot.
 */
export async function runGate(p: RunnerPorts, guide: GateGuide = PHASE0_GUIDE, to: GateTimeouts = DEFAULT_TIMEOUTS): Promise<GateResult> {
  const steps: StepResult[] = [];
  const finish = async (exit: number, message: string, dump: { step: string } | null): Promise<GateResult> => {
    const dumpDir = dump ? await p.dumpFailure(dump.step, message, p.control.recentChat(40)).catch(() => null) : null;
    return { exit, message, steps, dumpDir };
  };

  const step = makeStepRunner(p, steps, to);
  /** Walk to the NPC and use or give (runner-core's makeReachNpc). */
  const reachNpc = makeReachNpc(p, guide.npcName);

  try {
    const idProblem = await (async () => { try { return identityProblem(await p.readIdentity()); } catch (e) { return `could not read the page: ${(e as Error).message}`; } })();
    if (idProblem) return await finish(EXIT.WRONG_BUILD, `wrong build: ${idProblem}${hintForReason(idProblem, p.buildHint ?? '')}`, { step: 'identity' });
    steps.push({ name: 'identity', ok: true, detail: 'dreamweave, acjs-agent=on, __acAgent exposed', ms: 0 });
    // Before the first send: a page with no acDebug.sendChat is a setup problem (exit 2), not a quest failure.
    const noSend = await p.readIdentity().then(senderProblem, (e: Error) => `could not read the page: ${e.message}`);
    if (noSend) return await finish(EXIT.SETUP, `cannot send /test lines: ${noSend}`, { step: 'sender' });

    await step('ping', async () => {
      const r = await p.control.call('ping').catch((e: unknown) => {
        if (e instanceof ShardTimeout) throw new StepFailure('ping', `no reply to ping: the server has no /test command (it needs WaffleACE #2657), the character is not Developer access, or the chat line never reached it. ${e.message}`, EXIT.SETUP);
        throw e;
      });
      if (r.status === 'ERR' && r.reason === 'disabled') {
        throw new StepFailure('ping', 'the /test gate is CLOSED: both the shard bool autotest_commands_enabled (modifybool autotest_commands_enabled true) and Config.js Server.AutoTestCommandsAllowed=true are needed, and the character must have Developer access', EXIT.SETUP);
      }
      expect('ping', r, 'OK');
      return describeResult(r);
    });

    await step('reset quests', async () => describeResult(expect('reset quests', await p.control.call('reset', ['quests', guide.guideId]), 'OK')));

    await step('goto npc (talk)', async () => describeResult(expect('goto npc', await p.control.call('goto', ['npc', guide.npcWcid], { pendRetries: 5, pendDelayMs: 1500 }), 'OK')));
    await step('talk to the NPC', (ctx) => reachNpc(ctx, 'use', () => p.agent.use(guide.npcName)));
    await p.agent.waitChat(5).catch(() => undefined);
    await step('assert talk step done', async (ctx) => {
      const r = await p.control.until('assert', ['step', guide.guideId, guide.talkStep, 'done'], { timeoutMs: to.eventuallyMs, cancelled: () => ctx.cancelled });
      return describeResult(expect(`assert step ${guide.talkStep} done`, r, 'PASS'));
    });

    await step('give the item', async () => describeResult(expect('give', await p.control.call('give', [guide.itemWcid]), 'OK')));
    await step('assert item held', async (ctx) => describeResult(expect('assert item', await p.control.until('assert', ['item', guide.itemWcid, '>=1'], { timeoutMs: to.eventuallyMs, cancelled: () => ctx.cancelled }), 'PASS')));
    await step('goto npc (hand in)', async () => describeResult(expect('goto npc', await p.control.call('goto', ['npc', guide.npcWcid], { pendRetries: 5, pendDelayMs: 1500 }), 'OK')));
    await step('hand in to the NPC', (ctx) => reachNpc(ctx, 'give', () => p.agent.give(guide.itemName, guide.npcName)));
    await p.agent.waitChat(5).catch(() => undefined);
    await step('assert hand-in step done', async (ctx) => {
      const r = await p.control.until('assert', ['step', guide.guideId, guide.handInStep, 'done'], { timeoutMs: to.eventuallyMs, cancelled: () => ctx.cancelled });
      return describeResult(expect(`assert step ${guide.handInStep} done`, r, 'PASS'));
    });
  } catch (e) {
    const f = e instanceof StepFailure ? e : new StepFailure('gate', (e as Error).message ?? String(e));
    return finish(f.exit, f.message, { step: f.name });
  }
  return { exit: EXIT.PASS, message: `PASS: ${guide.guideId} talk step "${guide.talkStep}" and hand-in step "${guide.handInStep}" both done`, steps, dumpDir: null };
}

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
import type { ReplyStatus, ShardControl, ShardResult } from './shard-control.ts';
import { describeResult, ShardTimeout } from './shard-control.ts';

export const EXIT = { PASS: 0, STEP_FAILED: 1, SETUP: 2, WRONG_BUILD: 3, PREFLIGHT_SKIP: 10 } as const;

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

/** What the page says it is (meta stamps from tools/lib/agent-build.ts and edition-html.mjs, and the runtime switch). */
export interface BuildIdentity {
  edition: string | null;
  agent: string | null;
  apiExposed: boolean;
  /** `document.documentElement.dataset.dwAgentApi`. */
  apiDataset: string | null;
}

/** Run in the page. */
export const IDENTITY_JS = `(() => {
  const meta = (n) => { const m = document.querySelector('meta[name="' + n + '"]'); return m ? m.getAttribute('content') : null; };
  return { edition: meta('acjs-edition'), agent: meta('acjs-agent'), apiExposed: !!window.__acAgent, apiDataset: document.documentElement.dataset.dwAgentApi || null };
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

/** The agent side: walking, using and giving through tools/ac-agent. Each returns the tool's text and whether it succeeded. */
export interface AgentPort {
  walkTo(target: string): Promise<{ ok: boolean; text: string }>;
  use(target: string): Promise<{ ok: boolean; text: string }>;
  give(item: string, target: string): Promise<{ ok: boolean; text: string }>;
  /** Sleep until chat arrives (or the timeout); informational, never a pass condition. */
  waitChat(seconds: number): Promise<{ ok: boolean; text: string }>;
}

export interface GatePorts {
  control: Pick<ShardControl, 'call' | 'until' | 'recentChat'>;
  agent: AgentPort;
  readIdentity(): Promise<BuildIdentity>;
  /** Save a screenshot and the chat tail under the run directory; returns the directory (or null when it could not). */
  dumpFailure(step: string, detail: string, chat: string[]): Promise<string | null>;
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
}

export interface StepResult { name: string; ok: boolean; detail: string; ms: number }
export interface GateResult { exit: number; message: string; steps: StepResult[]; dumpDir: string | null }

export class StepFailure extends Error {
  constructor(readonly name: string, message: string, readonly exit: number = EXIT.STEP_FAILED) { super(message); }
}

/** Reject `p` after `ms` with a StepFailure naming the step. */
async function within<T>(name: string, ms: number, p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new StepFailure(name, `step "${name}" timed out after ${ms} ms`)), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (t) clearTimeout(t); }
}

function expect(name: string, r: ShardResult, ...want: ReplyStatus[]): ShardResult {
  if (!want.includes(r.status)) throw new StepFailure(name, `${name}: wanted ${want.join('/')}, got ${describeResult(r)}`);
  return r;
}

export interface GateTimeouts { stepMs: number; eventuallyMs: number }
export const DEFAULT_TIMEOUTS: GateTimeouts = { stepMs: 90_000, eventuallyMs: 20_000 };

/**
 * The gate. Order: identity -> ping -> reset quests -> goto npc -> walk + use -> assert talk step done -> give item -> assert item ->
 * walk + give -> assert handIn step done. The first failed step stops the run and dumps the chat tail and a screenshot.
 */
export async function runGate(p: GatePorts, guide: GateGuide = PHASE0_GUIDE, to: GateTimeouts = DEFAULT_TIMEOUTS): Promise<GateResult> {
  const steps: StepResult[] = [];
  const sleep = p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const finish = async (exit: number, message: string, dump: { step: string } | null): Promise<GateResult> => {
    const dumpDir = dump ? await p.dumpFailure(dump.step, message, p.control.recentChat(40)).catch(() => null) : null;
    return { exit, message, steps, dumpDir };
  };

  const step = async (name: string, fn: () => Promise<string>): Promise<void> => {
    const t0 = Date.now();
    p.log(`[gate] ${name} ...`);
    try {
      const detail = await within(name, to.stepMs, fn());
      steps.push({ name, ok: true, detail, ms: Date.now() - t0 });
      p.log(`[gate] ${name} ok: ${detail}`);
    } catch (e) {
      const msg = e instanceof StepFailure ? e.message : e instanceof ShardTimeout ? `${name}: ${e.message}` : `${name}: ${(e as Error).message ?? String(e)}`;
      steps.push({ name, ok: false, detail: msg, ms: Date.now() - t0 });
      p.log(`[gate] ${name} FAILED: ${msg}`);
      throw e instanceof StepFailure ? e : new StepFailure(name, msg, e instanceof ShardTimeout && name === 'ping' ? EXIT.SETUP : EXIT.STEP_FAILED);
    }
  };

  /** Walk to the NPC and use or give, retrying while the teleport settles and the object list fills. */
  const reachNpc = async (what: string, act: () => Promise<{ ok: boolean; text: string }>): Promise<string> => {
    let last = '';
    for (let i = 0; i < 6; i++) {
      const w = await p.agent.walkTo(guide.npcName);
      if (w.ok) {
        const a = await act();
        if (a.ok) return a.text.slice(0, 160);
        last = `${what}: ${a.text}`;
      } else last = `walk_to: ${w.text}`;
      await sleep(2000);
    }
    throw new StepFailure(what, `${what} did not succeed after 6 tries; last: ${last.slice(0, 300)}`);
  };

  try {
    const idProblem = await (async () => { try { return identityProblem(await p.readIdentity()); } catch (e) { return `could not read the page: ${(e as Error).message}`; } })();
    if (idProblem) return await finish(EXIT.WRONG_BUILD, `wrong build: ${idProblem}`, { step: 'identity' });
    steps.push({ name: 'identity', ok: true, detail: 'dreamweave, acjs-agent=on, __acAgent exposed', ms: 0 });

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
    await step('talk to the NPC', () => reachNpc('use', () => p.agent.use(guide.npcName)));
    await p.agent.waitChat(5).catch(() => undefined);
    await step('assert talk step done', async () => {
      const r = await p.control.until('assert', ['step', guide.guideId, guide.talkStep, 'done'], { timeoutMs: to.eventuallyMs });
      return describeResult(expect(`assert step ${guide.talkStep} done`, r, 'PASS'));
    });

    await step('give the item', async () => describeResult(expect('give', await p.control.call('give', [guide.itemWcid]), 'OK')));
    await step('assert item held', async () => describeResult(expect('assert item', await p.control.until('assert', ['item', guide.itemWcid, '>=1'], { timeoutMs: to.eventuallyMs }), 'PASS')));
    await step('goto npc (hand in)', async () => describeResult(expect('goto npc', await p.control.call('goto', ['npc', guide.npcWcid], { pendRetries: 5, pendDelayMs: 1500 }), 'OK')));
    await step('hand in to the NPC', () => reachNpc('give', () => p.agent.give(guide.itemName, guide.npcName)));
    await p.agent.waitChat(5).catch(() => undefined);
    await step('assert hand-in step done', async () => {
      const r = await p.control.until('assert', ['step', guide.guideId, guide.handInStep, 'done'], { timeoutMs: to.eventuallyMs });
      return describeResult(expect(`assert step ${guide.handInStep} done`, r, 'PASS'));
    });
  } catch (e) {
    const f = e instanceof StepFailure ? e : new StepFailure('gate', (e as Error).message ?? String(e));
    return finish(f.exit, f.message, { step: f.name });
  }
  return { exit: EXIT.PASS, message: `PASS: ${guide.guideId} talk step "${guide.talkStep}" and hand-in step "${guide.handInStep}" both done`, steps, dumpDir: null };
}

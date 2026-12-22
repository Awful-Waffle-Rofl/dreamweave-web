/**
 * The live check of the RynthLink wiring (docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md). This script
 * plays Rynth through the agent TEST build's `window.__acRynth`; tests/_harness/fakeRynth.ts encodes and decodes the
 * frames. The player's side is driven through `window.acDebug` / `window.__ac`.
 *
 * It needs a dev server started with ACJS_AGENT_TEST_BUILD=1 and an admin account (it spawns and deletes objects), and
 * runs only through the sim queue, behind tools/acgl2-live-twin.sh, which serves the worktree.
 *
 * Writes verification/rynthlink/report.json (counts and ids, never chat text or account names).
 * Exit 0: nothing failed. 1: a step failed. 2: rig fault.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { FakeRynth, type Received } from '../tests/_harness/fakeRynth.ts';
import { AT_CHAR_SELECT_JS, PRESS_CHARSEL_ENTER_JS, REPO, enterWorld, gameUrl, inWorld, isTrue, redactSecrets, sessionArgs, waitForCharSelect, waitForWorld } from './lib/game-session.ts';
import { sessionEventKind } from './lib/perf-measure-lib.ts';
import { ensureRequiredState, formatStateResult, parseRequirements } from './lib/required-state.ts';
import {
  angleDiff, compassOfPose, containsAscii, exitCode, groundDistance, loginOrder, oneResult, payload, readServerMessage, round, verdictOf,
  type PoseSample, type ResultSeen, type ServerMessage, type StepResult,
} from './lib/rynthlink-live-lib.ts';

/** An open field, then a second spot for the teleport step. */
const FIELD = '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0';
const SECOND = '@teleloc 0xA9B40019 [84.3 7 94] 1 0 0 0';
/** Two practice dummies: they stand still, never fight back and do not die. */
const DUMMY_A = 1007305;
const DUMMY_B = 1000300;
const BOOK = 364;
/** A thing the player can use but not pick up. */
const CHEST = 143;
const SWORD = 352;
const WAND = 2472;
const SPELL_STRENGTH_SELF = 2;
const WALK = 0x45000005;
const RUN = 0x44000007;
const TURN_RIGHT = 0x6500000d;
const A = { melee: 0x0008, talk: 0x0015, use: 0x0036, useWith: 0x0035, castSelf: 0x0048, castOn: 0x004a, mode: 0x0053, identify: 0x00c8, cancel: 0x01b7, health: 0x01bf, unknown: 0x7777 };
const LINE = {
  stopped: 'Auto Fight and Patrol stopped: Rynth is connected.',
  blocked: 'Auto Fight and Patrol are off while Rynth is connected.',
};

const steps: StepResult[] = [];
const hex = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;
const log = (line: string): void => console.log(`[rl-check] ${line}`);
const clean = (e: unknown): string => redactSecrets(String((e as Error)?.message ?? e)).split('\n')[0].slice(0, 300);
function record(id: string, name: string, verdict: StepResult['verdict'], evidence: Record<string, unknown>): void {
  steps.push({ id, name, verdict, evidence });
  log(`${verdict} ${id} ${name} ${JSON.stringify(evidence)}`);
}

// -- the Rynth side --------------------------------------------------------------------------------------------------

interface Rec { r: Received; t: number }
class Link {
  readonly fake = new FakeRynth();
  readonly frames: Rec[] = [];
  readonly messages: ServerMessage[] = [];
  serverBytes = 0;
  webPrefixFrames = 0;
  closed = false;
  autoAck = true;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(readonly page: Page, readonly epoch: number) {
    this.fake.transport.onFrame = (type, body) => {
      const b64 = Buffer.from(body).toString('base64');
      this.chain = this.chain.then(() => page.evaluate(([e, t, b]) => (window as any).__rlLinks[e as number].frame(t, b), [epoch, type, b64] as const));
    };
  }
  take(type: number, b64: string, t: number): void {
    const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
    if (containsAscii(bytes, '[WEB] ')) this.webPrefixFrames++;
    this.fake.transport.send(type, bytes);
    const r = this.fake.received.at(-1)!;
    this.frames.push({ r, t });
    if (type === 0x02) { this.messages.push(readServerMessage(r.body)); this.serverBytes += r.body.length; }
    if (type === 0x01 && this.autoAck) this.fake.ack();
  }
  async flush(): Promise<void> { await this.chain; }
  async send(fn: (f: FakeRynth) => void): Promise<void> { fn(this.fake); await this.flush(); }
  state(): Promise<string> { return this.page.evaluate((e) => (window as any).__rlLinks[e].state(), this.epoch); }
  async close(): Promise<void> { await this.page.evaluate((e) => (window as any).__rlLinks[e].close(), this.epoch); this.closed = true; }
  count(type: number, from = 0): number { return this.frames.slice(from).filter((f) => f.r.type === type).length; }
  typeCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const f of this.frames) out[hex(f.r.type)] = (out[hex(f.r.type)] ?? 0) + 1;
    return out;
  }
  results(): ResultSeen[] { return this.frames.filter((f) => f.r.type === 0x0c).map((f) => ({ id: f.r.id!, status: f.r.status!, code: f.r.code! })); }
  ownActions(from = 0): number[] { return this.frames.slice(from).filter((f) => f.r.type === 0x06).map((f) => f.r.id!); }
  poses(from = 0): PoseSample[] {
    return this.frames.slice(from).filter((f) => f.r.type === 0x03).map((f) => {
      const [x, y, z, qw, , , qz] = f.r.floats!;
      return { t: f.t, cell: f.r.id! >>> 0, x, y, z, qw, qz, onGround: f.r.onGround === 1 };
    });
  }
  lastPose(): PoseSample {
    const p = this.poses().at(-1);
    if (!p) throw new Error('no POSE has arrived on this link');
    return p;
  }
  healthUpdates(guid: number, from = 0): number { return this.messages.slice(from).filter((m) => m.healthOf === guid).length; }
}

const links: Link[] = [];
let bound = false;
async function connect(page: Page, autoAck: boolean): Promise<Link> {
  if (!bound) {
    await page.exposeFunction('__rlFrame', (e: number, type: number, b64: string, t: number) => { links[e]?.take(type, b64, t); });
    await page.exposeFunction('__rlClose', (e: number) => { if (links[e]) links[e].closed = true; });
    bound = true;
  }
  const link = new Link(page, links.length);
  link.autoAck = autoAck;
  links.push(link);
  // A source string: tsx adds a `__name` helper to functions it compiles, which the page does not have.
  await page.evaluate(`(() => { const e = ${link.epoch}; window.__rlLinks ??= [];
    window.__rlLinks[e] = window.__acRynth({ token: 'REDACTED',
      onFrame: (t, b) => { void window.__rlFrame(e, t, b, performance.now()); },
      onClose: () => { void window.__rlClose(e); } }); })()`);
  return link;
}

// -- the player's side -----------------------------------------------------------------------------------------------

const ev = <T>(page: Page, js: string): Promise<T> => page.evaluate(js) as Promise<T>;
const sleep = (page: Page, ms: number): Promise<void> => page.waitForTimeout(ms);
async function until(page: Page, ok: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await ok()) return true; await sleep(page, 150); }
  return ok();
}
const chat = (page: Page, line: string): Promise<void> => ev(page, `window.acDebug.sendChat(${JSON.stringify(line)})`);
/** How often `text` is on the page, whatever the chat window's line wrapping did to its spaces. */
const lineCount = (page: Page, text: string): Promise<number> =>
  ev(page, `document.body.textContent.replace(/\\s/g, '').split(${JSON.stringify(text.replace(/\s/g, ''))}).length - 1`);
const objects = (page: Page): Promise<Array<{ guid: number; type: number }>> =>
  ev(page, 'window.acDebug.getObjects().map((o) => ({ guid: o.guid >>> 0, type: o.type }))');
const carried = (page: Page): Promise<Array<{ guid: number; name: string }>> =>
  ev(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, name: String(i.name) }))');
const worn = (page: Page): Promise<string[]> => ev(page, 'window.__ac.playerState.equipment.getAll().map((i) => String(i.name))');
const view = (page: Page): Promise<{ yaw: number; turning: boolean; forward: boolean; autoRun: boolean }> =>
  ev(page, '(() => { const c = window.__ac.cameraController; return { yaw: c.playerYaw, turning: c.isTurningRight, forward: c.isMovingForward, autoRun: c.autoRun }; })()');
const autoPressed = (page: Page): Promise<string | null> => ev(page, "(() => { const e = document.querySelector('.dwap-auto'); return e ? e.getAttribute('aria-pressed') : null; })()");
const zone = (page: Page): Promise<string | null> => ev(page, 'window.__ac.autoPlayZone ? String(window.__ac.autoPlayZone()) : null');
const autoRunHook = (page: Page, on: boolean): Promise<unknown> => ev(page, `window.__ac.autoPlayRun ? window.__ac.autoPlayRun(${on}, false) : 'no hook'`);

const spawned = new Set<number>();
const made = new Set<number>();
const lying = new Set<number>();

async function goTo(page: Page, spot: string): Promise<boolean> {
  await chat(page, spot);
  await sleep(page, 6000);
  return until(page, async () => (await zone(page)) === 'outside', 15_000);
}
/** `@create` and the one new creature. */
async function create(page: Page, wcid: number): Promise<number> {
  const before = new Set((await objects(page)).map((o) => o.guid));
  await chat(page, `@create ${wcid}`);
  let found = 0;
  await until(page, async () => {
    const fresh = (await objects(page)).filter((o) => !before.has(o.guid) && (o.type & 0x10) !== 0);
    if (fresh.length) found = fresh[0].guid;
    return found !== 0;
  }, 8000);
  if (!found) throw new Error(`creating weenie ${wcid} produced no creature`);
  spawned.add(found);
  return found;
}
/** `@create` for a thing that is no creature. Not in `spawned`: it has no health to ask, so it is deleted as items are. */
async function createInWorld(page: Page, wcid: number): Promise<number> {
  const before = new Set((await objects(page)).map((o) => o.guid));
  await chat(page, `@create ${wcid}`);
  let found = 0;
  await until(page, async () => !!(found = (await objects(page)).find((o) => !before.has(o.guid))?.guid ?? 0), 8000);
  if (!found) throw new Error(`creating weenie ${wcid} produced no object`);
  lying.add(found);
  return found;
}
/** `@ci` and the one new carried item. */
async function createItem(page: Page, wcid: number): Promise<{ guid: number; name: string }> {
  const before = new Set((await carried(page)).map((i) => i.guid));
  await chat(page, `@ci ${wcid}`);
  let found: { guid: number; name: string } | undefined;
  await until(page, async () => !!(found = (await carried(page)).find((i) => !before.has(i.guid))), 8000);
  if (!found) throw new Error(`creating carried weenie ${wcid} produced no item`);
  made.add(found.guid);
  return found;
}

/**
 * Deletes what this run made. `@delete` takes the health-query target first, then the appraised object: an item goes
 * only with no health target (select one of ours, then Escape), so nothing else can be deleted in its place.
 */
async function cleanUp(page: Page): Promise<{ deleted: number; left: number[] }> {
  if (!(await inWorld(page))) {
    await ev(page, PRESS_CHARSEL_ENTER_JS).catch(() => false);
    await waitForWorld(page, { timeoutMs: 60_000, reloadEveryMs: 0 });
  }
  await autoRunHook(page, false).catch(() => {});
  await goTo(page, FIELD);
  const left: number[] = [];
  let deleted = 0;
  const present = async (guid: number): Promise<boolean> => (await objects(page)).some((o) => o.guid === guid);
  await ev(page, 'window.acDebug.unwield && window.acDebug.unwield("MeleeWeapon")').catch(() => {});
  await sleep(page, 1000);
  // An object put down in the world may have been picked up since.
  const exists = async (guid: number): Promise<boolean> => (await carried(page)).some((i) => i.guid === guid) || (lying.has(guid) && present(guid));
  for (const guid of [...made, ...lying]) {
    if (!(await exists(guid))) continue;
    const ours = [...spawned];
    let cleared = false;
    for (const s of ours) {
      if (!(await present(s))) continue;
      await ev(page, `window.acDebug.select(${s})`);
      await sleep(page, 500);
      await page.keyboard.press('Escape');
      await sleep(page, 700);
      cleared = (await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) === 0;
      break;
    }
    if (!cleared) { left.push(guid); continue; }
    await ev(page, `window.__ac.gameUI.onExamineObject(${guid})`);
    await sleep(page, 900);
    await chat(page, '@delete');
    if (await until(page, async () => !(await exists(guid)), 5000)) deleted++;
    else left.push(guid);
    await page.keyboard.press('Escape');
  }
  for (const guid of spawned) {
    if (!(await present(guid))) { left.push(guid); continue; }
    await page.keyboard.press('Escape');
    await sleep(page, 400);
    await ev(page, `window.acDebug.select(${guid})`);
    await sleep(page, 700);
    await chat(page, '@delete');
    if (await until(page, async () => !(await present(guid)), 5000)) deleted++;
    else left.push(guid);
  }
  return { deleted, left };
}

/** One step's body; a thrown fault fails that step and the run goes on. */
async function step(id: string, name: string, body: () => Promise<void>): Promise<void> {
  try { await body(); } catch (e) { record(id, name, 'FAIL', { error: clean(e) }); }
}

/** Back to character select: a new link is taken only with the character list still to be had. */
async function logOut(page: Page): Promise<void> {
  await ev(page, 'window.__ac.gameUI.callbacks.onLogout()');
  if (!(await waitForCharSelect(page, { timeoutMs: 60_000, reloadEveryMs: 0, pollMs: 500 }))) throw new Error('character select did not come back');
  await sleep(page, 3000);
}
/** LoginComplete lines seen: the sign that the world has been entered (again). */
let logins = 0;
async function enterAgain(page: Page): Promise<void> {
  const before = logins;
  if (!(await until(page, () => ev<boolean>(page, PRESS_CHARSEL_ENTER_JS), 20_000))) throw new Error('no Enter button at character select');
  if (!(await until(page, () => logins > before, 45_000))) throw new Error('the world did not come back');
  await until(page, async () => (await zone(page)) === 'outside', 10_000);
}
/** A link at character select. The screen shows before the server's list arrives, and until then a link is refused as late. */
async function connectAtSelect(page: Page, autoAck: boolean): Promise<Link> {
  for (let i = 0; i < 15; i++) {
    const link = await connect(page, autoAck);
    if ((await link.state()) !== 'idle') return link;
    await sleep(page, 2000);
  }
  throw new Error('every link at character select was refused');
}
/** Whether a held turn key is let go by closing the link, with nothing else turning the character. */
async function closeWithKeyHeld(page: Page, link: Link): Promise<{ held: boolean; turning: boolean[]; yawDrift: number }> {
  await link.send((f) => f.key(TURN_RIGHT, true, false));
  await sleep(page, 500);
  const held = (await view(page)).turning;
  await link.close();
  await sleep(page, 500);
  const v0 = await view(page);
  await sleep(page, 1500);
  const v1 = await view(page);
  return { held, turning: [v0.turning, v1.turning], yawDrift: round(v1.yaw - v0.yaw, 3) };
}

async function main(): Promise<number> {
  const url = gameUrl({ autoenter: false, params: [['fastboot', '0'], ['diag', '1']] });
  let link1: Link | undefined;
  let stateBeforeWorld = '';
  let pressed = false;
  const attackLines: number[] = [];
  let session;
  try {
    session = await enterWorld({
      ...sessionArgs(), url, needsStaff: true, reloadEveryMs: 0, timeoutMs: 240_000, pollMs: 500,
      consoleFilter: /rynthlink|Rynth action|the world threw|sink threw/i,
      onPoll: async (page) => {
        if (pressed || !(await isTrue(page, `${AT_CHAR_SELECT_JS} && typeof window.__acRynth === 'function'`))) return;
        if (!link1) {
          link1 = await connect(page, true);
          await until(page, async () => (await link1!.state()) === 'linked', 10_000);
          stateBeforeWorld = await link1.state();
          await sleep(page, 500);
        }
        pressed = !!(await ev(page, PRESS_CHARSEL_ENTER_JS));
      },
    });
  } catch (e) {
    console.error(`[rl-check] rig fault: ${redactSecrets(String((e as Error)?.message ?? e)).slice(0, 600)}`);
    return 2;
  }
  const { browser, page } = session;
  page.on('console', (m) => {
    const text = m.text();
    if (/\[CommenceAttack\]|\[AC\] Sent Targeted(Melee|Missile)Attack/.test(text)) attackLines.push(Date.now());
    if (sessionEventKind(text) === 'login-complete') logins++;
  });
  let rigFault = false;
  let cleanup: { deleted: number; left: number[] } | null = null;
  try {
    if (!link1) throw new Error('the run reached the world without opening a link at character select');
    const link = link1;
    const atWorld = { messages: link.messages.length, bytes: link.serverBytes };
    await sleep(page, 5000);
    const burst = { atWorld, after5s: { messages: link.messages.length, bytes: link.serverBytes } };

    const state = await ensureRequiredState(page, parseRequirements(['god']).ok);
    log(formatStateResult('after', state.after));
    if (!state.after.ok) throw new Error('the character is not in god mode');

    log(`zone outside: ${await goTo(page, FIELD)}`);
    const sword = await createItem(page, SWORD);
    await ev(page, `window.acDebug.wieldByName(${JSON.stringify(sword.name)})`);
    await sleep(page, 2500);
    log(`sword wielded: ${(await worn(page)).includes(sword.name)}`);
    const book = await createItem(page, BOOK);

    await step('1', 'link and login burst', async () => {
      const order = loginOrder(link.messages);
      // Positive control: a line with the prefix does reach this client while linked.
      const before = await lineCount(page, '[WEB] ');
      await chat(page, '@weblogin');
      const shown = await until(page, async () => (await lineCount(page, '[WEB] ')) > before, 6000);
      await sleep(page, 500);
      record('1', 'link and login burst', verdictOf(stateBeforeWorld === 'linked' && order.ok && order.sequenceBreaks === 0 && link.webPrefixFrames === 0 && shown), {
        stateBeforeWorld, firstFrames: link.frames.slice(0, 4).map((f) => hex(f.r.type)), order, burst,
        webPrefixFrames: link.webPrefixFrames, webLineReachedClient: shown,
      });
    });

    await step('2', 'chat command and PRINT', async () => {
      const mark = link.frames.length;
      await page.keyboard.press('Enter');
      await sleep(page, 300);
      const focused = await ev<string>(page, 'document.activeElement ? document.activeElement.id : ""');
      await page.keyboard.type('/ra help', { delay: 20 });
      await page.keyboard.press('Enter');
      await sleep(page, 1500);
      const commands = link.frames.slice(mark).filter((f) => f.r.type === 0x05).map((f) => f.r.text);
      const talkAfterCommand = link.ownActions(mark).filter((t) => t === A.talk).length;
      const mark2 = link.frames.length;
      await chat(page, 'link probe');
      await sleep(page, 1200);
      const talkControl = link.ownActions(mark2).filter((t) => t === A.talk).length;
      const text = `lp <b>plain</b> ${Date.now() % 100000}`;
      await link.send((f) => f.print(5, text));
      const printed = await until(page, async () => (await lineCount(page, text)) > 0, 3000);
      const asMarkup = await ev<boolean>(page, `[...document.querySelectorAll('b')].some((b) => b.textContent === 'plain')`);
      record('2', 'chat command and PRINT', verdictOf(commands.length === 1 && commands[0] === '/ra help' && talkAfterCommand === 0 && talkControl === 1 && printed && !asMarkup), {
        focused, commandFrames: commands.length, commandMatches: commands[0] === '/ra help', talkSentForCommand: talkAfterCommand,
        talkSentForPlainLine: talkControl, printShownVerbatim: printed, printBecameMarkup: asMarkup,
      });
    });

    const moving: number[] = [];
    const rateOver = async (ms: number): Promise<number> => {
      const mark = link.frames.length;
      const from = Date.now();
      await sleep(page, ms);
      return round(link.count(0x03, mark) / ((Date.now() - from) / 1000), 1);
    };

    await step('4', 'movement', async () => {
      await link.send((f) => f.face(0));
      await sleep(page, 1200);
      const p0 = link.lastPose();
      await link.send((f) => f.key(WALK, true, false));
      await sleep(page, 200);
      moving.push(await rateOver(700));
      await link.send((f) => f.key(WALK, false, false));
      await sleep(page, 700);
      const p1 = link.lastPose();
      await sleep(page, 1300);
      const walked = groundDistance(p0, p1);
      const drift = groundDistance(p1, link.lastPose());
      const faces: Array<{ asked: number; got: number; off: number }> = [];
      for (const asked of [90, 225, 0]) {
        const mark = link.frames.length;
        await link.send((f) => f.face(asked));
        await until(page, () => link.count(0x03, mark) > 0, 1500);
        await sleep(page, 400);
        const got = compassOfPose(link.lastPose());
        faces.push({ asked, got: round(got, 1), off: round(angleDiff(got, asked), 2) });
      }
      const a0 = link.lastPose();
      await link.send((f) => f.autorun(true));
      await sleep(page, 500);
      const autoOn = (await view(page)).autoRun;
      await link.send((f) => f.autorun(false));
      await sleep(page, 700);
      const a1 = link.lastPose();
      await sleep(page, 700);
      const autoMoved = groundDistance(a0, a1);
      const autoDrift = groundDistance(a1, link.lastPose());
      const autoOff = !(await view(page)).autoRun;
      const s0 = link.lastPose();
      await link.send((f) => { f.key(WALK, true, false); f.key(TURN_RIGHT, true, false); });
      await sleep(page, 400);
      await link.send((f) => f.stop());
      await sleep(page, 700);
      const s1 = link.lastPose();
      await sleep(page, 700);
      const s2 = link.lastPose();
      const afterStop = await view(page);
      const stopDrift = groundDistance(s1, s2);
      const stopTurn = angleDiff(compassOfPose(s1), compassOfPose(s2));
      record('4', 'movement', verdictOf(walked > 1 && drift < 0.1 && faces.every((f) => f.off <= 2) && autoOn && autoOff && autoMoved > 1 && autoDrift < 0.1
        && stopDrift < 0.1 && stopTurn < 1 && !afterStop.forward && !afterStop.turning), {
        walkedM: round(walked), driftAfterKeyUpM: round(drift, 3), faces, autoRun: { on: autoOn, off: autoOff, movedM: round(autoMoved), driftM: round(autoDrift, 3) },
        stop: { movedBeforeM: round(groundDistance(s0, s1)), driftM: round(stopDrift, 3), turnedAfterDeg: round(stopTurn, 1), stillForward: afterStop.forward, stillTurning: afterStop.turning },
      });
    });

    await step('3', 'pose rate and server time', async () => {
      await sleep(page, 1000);
      const still = await rateOver(5000);
      await link.send((f) => f.key(TURN_RIGHT, true, false));
      await sleep(page, 200);
      moving.push(await rateOver(1500));
      await link.send((f) => f.key(TURN_RIGHT, false, false));
      const times = link.frames.filter((f) => f.r.type === 0x04).map((f) => f.r.time!);
      const rising = times.every((t, i) => i === 0 || t > times[i - 1]);
      record('3', 'pose rate and server time', verdictOf(moving.length > 0 && moving.every((r) => r >= 5) && still >= 0.6 && still <= 2 && times.length > 0 && rising), {
        posePerSecondMoving: moving, posePerSecondStill: still, serverTimeFrames: times.length, serverTimeRising: rising,
      });
    });

    await step('5', 'jump standing and running', async () => {
      const jump = async (vy: number): Promise<{ air: boolean; landed: boolean; riseM: number; airborneM: number }> => {
        const start = link.lastPose();
        const mark = link.frames.length;
        await link.send((f) => f.jump(0.5, 0, vy, 0));
        const air = await until(page, () => link.poses(mark).some((p) => !p.onGround), 4000);
        const landed = await until(page, () => air && link.lastPose().onGround, 6000);
        const flight = link.poses(mark).filter((p) => !p.onGround);
        return {
          air, landed, riseM: round(flight.length ? Math.max(...flight.map((p) => p.z)) - start.z : 0),
          airborneM: round(flight.length ? groundDistance(flight[0], flight[flight.length - 1]) : 0),
        };
      };
      const standing = await jump(0);
      await sleep(page, 800);
      await link.send((f) => f.key(RUN, true, true));
      await sleep(page, 250);
      const running = await jump(6);
      await link.send((f) => f.key(RUN, false, true));
      await sleep(page, 800);
      const after = await view(page);
      record('5', 'jump standing and running', verdictOf(standing.air && standing.landed && standing.riseM > 0.3 && running.air && running.landed && running.airborneM > 1 && !after.forward), {
        standing, running, stillForwardAfterKeyUp: after.forward,
      });
    });

    let a = 0;
    let b = 0;
    await step('6', 'actions with ids', async () => {
      await goTo(page, FIELD);
      await link.send((f) => f.face(0));
      await sleep(page, 500);
      a = await create(page, DUMMY_A);
      await link.send((f) => f.face(90));
      await sleep(page, 800);
      b = await create(page, DUMMY_B);
      await sleep(page, 1000);
      let id = 100;
      const rows: Array<{ action: string; id: number; results: number; status: number | null; code: number | null; ok: boolean }> = [];
      const mark = link.frames.length;
      const act = async (label: string, type: number, body: Uint8Array, want: number, waitMs = 1500): Promise<void> => {
        const mine = ++id;
        await link.send((f) => f.sendAction(type, body, mine));
        await sleep(page, waitMs);
        const r = oneResult(link.results(), mine, want);
        rows.push({ action: label, id: mine, results: r.count, status: r.status, code: r.code, ok: r.ok });
      };
      await act('identify', A.identify, payload(['u32', a]), 0);
      await act('use', A.use, payload(['u32', book.guid]), 0);
      await page.keyboard.press('Escape');
      await act('combat melee', A.mode, payload(['u32', 2]), 0, 2500);
      await act('combat peace', A.mode, payload(['u32', 1]), 0, 2500);
      const swings = attackLines.length;
      await act('melee attack from peace', A.melee, payload(['u32', a], ['u32', 2], ['f32', 0.5]), 0, 5000);
      const swung = attackLines.length - swings;
      await act('cancel attack', A.cancel, new Uint8Array(0), 0);
      await act('combat peace after attack', A.mode, payload(['u32', 1]), 0, 3000);
      // A self buff, when the character knows one. A caster is needed for magic mode.
      const findBuff = (): Promise<{ id: number; name: string } | null> => ev(page, `(() => { const k = window.__ac.magicController.knownSpells;
        const s = k.find((x) => /^(Strength|Endurance|Coordination|Quickness|Focus|Willpower|Armor|Invulnerability|Impregnability) Self I$/.test(x.name))
          ?? k.find((x) => /^(Strength|Endurance|Coordination|Quickness|Focus|Willpower|Armor|Invulnerability|Impregnability) Self [IVX]+$/.test(x.name));
        return s ? { id: s.id >>> 0, name: s.name } : null; })()`);
      let spell = await findBuff();
      const known = await ev<number>(page, 'window.__ac.magicController.knownSpells.length');
      // A pool character may know none: the run teaches it one and takes it away again.
      let taught = false;
      if (!spell) {
        await chat(page, `@addspell ${SPELL_STRENGTH_SELF}`);
        taught = await until(page, async () => !!(spell = await findBuff()), 5000);
      }
      let buff: Record<string, unknown> = { skipped: 'the character knows no self buff', knownSpells: known };
      if (spell) {
        const wand = await createItem(page, WAND);
        await ev(page, `window.acDebug.unwield('MeleeWeapon')`);
        await sleep(page, 1500);
        await ev(page, `window.acDebug.wieldByName(${JSON.stringify(wand.name)})`);
        await sleep(page, 2000);
        await act('combat magic', A.mode, payload(['u32', 8]), 0, 3000);
        const mana = await ev<number>(page, 'window.__ac.playerState.mana.current');
        const from = link.messages.length;
        await act('self buff', A.castSelf, payload(['u32', spell.id]), 0, 6000);
        buff = {
          spell: spell.name, spellId: spell.id, knownSpells: known, taughtForThisRun: taught,
          manaSpent: mana - (await ev<number>(page, 'window.__ac.playerState.mana.current')),
          enchantmentEvents: link.messages.slice(from).filter((m) => m.event === 0x02c2 || m.event === 0x02c4).length,
        };
        await act('combat peace after cast', A.mode, payload(['u32', 1]), 0, 3000);
        await ev(page, `window.acDebug.wieldByName(${JSON.stringify(sword.name)})`);
        await sleep(page, 2500);
      }
      if (taught) await chat(page, `@removespell ${SPELL_STRENGTH_SELF}`);
      await act('unknown type', A.unknown, new Uint8Array(4), 2);
      await sleep(page, 1000);
      const during = link.ownActions(mark).map(hex);
      const forbidden = link.ownActions(mark).filter((t) => [A.use, A.useWith, A.castSelf, A.castOn].includes(t));
      // The player's own use needs an object in the world: a chest here (a dummy cannot be used).
      await link.send((f) => f.face(180));
      await sleep(page, 800);
      const chest = await createInWorld(page, CHEST);
      await sleep(page, 800);
      const playerMark = link.frames.length;
      const playerUsed = await ev<boolean>(page, `window.acDebug.useObject(${chest})`);
      await sleep(page, 3000);
      await page.keyboard.press('Escape');
      const players = link.ownActions(playerMark).map(hex);
      // Every id answered exactly once, at the end of the step too.
      const once = rows.every((r) => link.results().filter((x) => x.id === r.id).length === 1);
      record('6', 'actions with ids', verdictOf(rows.every((r) => r.ok) && once && swung > 0 && forbidden.length === 0 && players.includes(hex(A.use))), {
        actions: rows, eachIdAnsweredOnce: once, attackLines: swung, selfBuff: buff, ownActionsDuringRynthActions: during,
        rynthUseOrCastReportedAsPlayers: forbidden.length, playerUsed, ownActionsAfterPlayerUse: players,
      });
    });

    await step('10', 'query health keeps the target bar', async () => {
      if (!a || !b) { record('10', 'query health keeps the target bar', 'SKIPPED', { reason: 'no two creatures' }); return; }
      // The other one first, so the second select is a new selection and asks the server for A's health.
      await ev(page, `window.acDebug.select(${b})`);
      await sleep(page, 700);
      await ev(page, `window.acDebug.select(${a})`);
      await sleep(page, 1000);
      const m0 = link.messages.length;
      await sleep(page, 12_000);
      const before = { selected: link.healthUpdates(a, m0), queried: link.healthUpdates(b, m0) };
      const own = link.frames.length;
      const results: number[] = [];
      for (let i = 0; i < 3; i++) {
        const id = 200 + i;
        await link.send((f) => f.sendAction(A.health, payload(['u32', b]), id));
        await sleep(page, 1600);
        results.push(oneResult(link.results(), id, 0).count);
      }
      const m1 = link.messages.length;
      await sleep(page, 12_000);
      const after = { selected: link.healthUpdates(a, m1), queried: link.healthUpdates(b, m1) };
      const selected = await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0');
      // The player's own swing at the selected creature: does its health still reach the client?
      const m2 = link.messages.length;
      await ev(page, `window.acDebug.attack(${a})`);
      await sleep(page, 7000);
      const afterHit = { selected: link.healthUpdates(a, m2), queried: link.healthUpdates(b, m2) };
      await ev(page, 'window.acDebug.cancelAttack()');
      await ev(page, "window.acDebug.combatMode('peace')");
      record('10', 'query health keeps the target bar', verdictOf(before.selected > 0 && selected === a && after.selected > 0), {
        selectedCreature: a, queriedCreature: b, stillSelected: selected === a, resultsPerQuery: results,
        healthUpdatesIn12sBefore: before, healthUpdatesIn12sAfter: after, healthUpdatesAfterPlayerHitsSelected: afterHit,
        playerActionsFromTheQueriesOn: link.ownActions(own).map(hex),
      });
      await sleep(page, 2000);
    });

    await step('9', 'teleport with a key held', async () => {
      await link.send((f) => f.key(TURN_RIGHT, true, false));
      await sleep(page, 500);
      const heldBefore = (await view(page)).turning;
      await goTo(page, SECOND);
      const v0 = await view(page);
      await sleep(page, 1500);
      const v1 = await view(page);
      const p0 = link.lastPose();
      await link.send((f) => f.key(WALK, true, false));
      await sleep(page, 500);
      await link.send((f) => f.key(WALK, false, false));
      await sleep(page, 700);
      const p1 = link.lastPose();
      const arrived = (p1.cell >>> 16) === 0xa9b4;
      const movedM = groundDistance(p0, p1);
      record('9', 'teleport with a key held', verdictOf(heldBefore && arrived && !v1.turning && !v1.forward && Math.abs(v1.yaw - v0.yaw) < 0.02 && movedM > 0.3), {
        keyHeldBefore: heldBefore, arrivedInSecondLandblock: arrived, turningOnArrival: v1.turning, yawChangeOnArrival: round(v1.yaw - v0.yaw, 3), nextKeyMovedM: round(movedM),
      });
    });

    await step('8', 'closing the link releases', async () => {
      await goTo(page, FIELD);
      const c = await create(page, DUMMY_A);
      await sleep(page, 1000);
      // Already in melee, so the attack charges the bar at once.
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 2]), 300));
      await sleep(page, 2500);
      await link.send((f) => f.sendAction(A.melee, payload(['u32', c], ['u32', 2], ['f32', 1]), 301));
      await link.send((f) => f.key(TURN_RIGHT, true, false));
      await sleep(page, 300);
      const held = (await view(page)).turning;
      const linesAtClose = attackLines.length;
      await link.close();
      // The swing still going turns the character to its target, so the key is judged by the turn state alone (8b reads the heading).
      const samples: Array<{ yaw: number; turning: boolean }> = [];
      for (let i = 0; i < 6; i++) {
        await sleep(page, 700);
        samples.push(await view(page));
      }
      record('8', 'closing the link releases a held key', verdictOf(held && samples.every((s) => !s.turning)), {
        keyHeldBeforeClose: held, turningAtAnySampleAfterClose: samples.some((s) => s.turning), headingsAfterClose: samples.map((s) => round(s.yaw, 2)),
        attackAccepted: oneResult(link.results(), 301, 0).ok, knownGapAttackLinesAfterClose: attackLines.length - linesAtClose,
      });
      await ev(page, 'window.acDebug.cancelAttack()');
      await ev(page, "window.acDebug.combatMode('peace')");
    });

    await step('7', 'auto fight and rynth never both', async () => {
      if (!link.closed) await link.close();
      await logOut(page);
      // Held at the handshake: the link becomes linked only when the ACK is sent, with Auto Fight running by then.
      const second = await connectAtSelect(page, false);
      const opened = Date.now();
      await enterAgain(page);
      const stoppedBefore = await lineCount(page, LINE.stopped);
      const blockedBefore = await lineCount(page, LINE.blocked);
      const start = await autoRunHook(page, true);
      const running = await until(page, async () => (await autoPressed(page)) === 'true', 3000);
      const handshakeSeconds = round((Date.now() - opened) / 1000, 1);
      await second.send((f) => f.ack());
      await sleep(page, 1500);
      let used = second;
      let linkedState = await second.state();
      if (linkedState === 'linked') {
        const stoppedLines = (await lineCount(page, LINE.stopped)) - stoppedBefore;
        const pressedOnceLinked = await autoPressed(page);
        record('7a', 'a link stops a running Auto Fight', verdictOf(running && stoppedLines === 1 && pressedOnceLinked === 'false'), {
          startResult: start, runningBeforeLinked: running, handshakeSeconds, stoppedLines, pressedOnceLinked,
        });
      } else {
        record('7a', 'a link stops a running Auto Fight', 'SKIPPED', { reason: 'the held handshake was closed before the ACK', handshakeSeconds, linkedState });
        await autoRunHook(page, false);
        await logOut(page);
        used = await connectAtSelect(page, true);
        await until(page, async () => (await used.state()) === 'linked', 10_000);
        await enterAgain(page);
        linkedState = await used.state();
        if (linkedState !== 'linked') throw new Error(`the third link is ${linkedState}`);
      }
      const blockedAtStart = used === second ? blockedBefore : await lineCount(page, LINE.blocked);
      const refusedResult = await autoRunHook(page, true);
      await sleep(page, 800);
      const refusalLines = (await lineCount(page, LINE.blocked)) - blockedAtStart;
      const pressedAfterRefusal = await autoPressed(page);
      // No attack is charging on this link, so nothing but a key left down could turn the character after the close.
      const release = await closeWithKeyHeld(page, used);
      record('8b', 'closing the link releases a held key with no attack', verdictOf(release.held && release.turning.every((t) => !t) && Math.abs(release.yawDrift) < 0.02), release);
      const blockedAtClose = await lineCount(page, LINE.blocked);
      await autoRunHook(page, true);
      const startsAfterClose = await until(page, async () => (await autoPressed(page)) === 'true', 4000);
      const refusalsAfterClose = (await lineCount(page, LINE.blocked)) - blockedAtClose;
      await autoRunHook(page, false);
      record('7b', 'Auto Fight refuses while linked and starts after', verdictOf(refusalLines === 1 && pressedAfterRefusal === 'false' && startsAfterClose && refusalsAfterClose === 0), {
        hookResultWhileLinked: refusedResult, refusalLines, pressedAfterRefusal, startsAfterClose, refusalsAfterClose,
        secondLogin: { messages: used.messages.length, bytes: used.serverBytes, webPrefixFrames: used.webPrefixFrames, order: loginOrder(used.messages) },
      });
    });

    record('T', 'Thread entry', 'SKIPPED', { reason: 'needs a Thread entry (a personal dungeon); not a single command this run makes' });
  } catch (e) {
    rigFault = true;
    console.error(`[rl-check] rig fault: ${redactSecrets(String((e as Error)?.stack ?? e)).slice(0, 900)}`);
  } finally {
    try { cleanup = await cleanUp(page); log(`cleanup ${JSON.stringify(cleanup)}`); } catch (e) { log(`cleanup failed: ${clean(e)}`); }
    const out = resolve(REPO, 'verification/rynthlink');
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, 'report.json'), JSON.stringify({
      tool: 'live RynthLink check', at: new Date().toISOString(), exit: exitCode(steps, rigFault), rigFault, steps, cleanup,
      links: links.map((l) => ({ framesByType: l.typeCounts(), serverMessages: l.messages.length, serverBytes: l.serverBytes, webPrefixFrames: l.webPrefixFrames })),
    }, null, 2));
    await browser.close().catch(() => {});
  }
  return exitCode(steps, rigFault);
}

process.exit(await main());

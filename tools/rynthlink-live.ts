/**
 * The live check of the RynthLink wiring (docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md). This script
 * plays Rynth through the agent TEST build's `window.__acRynth`; tests/_harness/fakeRynth.ts encodes and decodes the
 * frames. The player's side is driven through `window.acDebug` / `window.__ac`.
 *
 * It needs a dev server started with ACJS_AGENT_TEST_BUILD=1 and an admin account (it spawns and deletes objects), and
 * runs only through the sim queue, behind tools/acgl2-live-twin.sh, which serves the worktree.
 *
 * Step 12 runs the real WebSocket connection against a stand-in bridge on 127.0.0.1:9191, when the build has one.
 * `--only core` or `--only ws` runs half. `--control` breaks the input of steps 10 and 11 (an unknown action in place of
 * the health query, no SELECT), so those two must FAIL: the proof that they can.
 *
 * It refuses anything but a local server before a browser starts, and puts the character in god mode, where it stays.
 *
 * Writes verification/rynthlink/report.json (counts and ids, never chat text or account names) and, for step 12,
 * screenshots of the Settings row beside it. Neither is committed.
 * Exit 0: nothing failed. 1: a step failed. 2: rig fault.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { WebSocketServer, type WebSocket } from 'ws';
import { FakeRynth, type Received } from '../tests/_harness/fakeRynth.ts';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.ts';
import { AT_CHAR_SELECT_JS, PRESS_CHARSEL_ENTER_JS, REPO, enterWorld, gameUrl, inWorld, isTrue, redactSecrets, sessionArgs, waitForCharSelect, waitForWorld } from './lib/game-session.ts';
import { assertLocalTarget, sessionEventKind } from './lib/perf-measure-lib.ts';
import { assertLocalCrowdPage, assertLocalCrowdTarget } from './lib/crowd-spawn.ts';
import { ensureRequiredState, formatStateResult, parseRequirements } from './lib/required-state.ts';
import {
  answered, autoPressed, autoRunHook, carried, chat, chatCount, ev, lineCount, objects, rowStatus, settingsRow, sleep, until, worn, zone,
  allowLocalNetwork, permissionStates,
} from './lib/rynthlink-page.ts';
import { markerPath, recoverMarker, startCheck, switchRoutes } from './lib/rynthlink-restore-lib.ts';
import { pageOps, readServer, serverHere, WORLD_SCRIPT } from './lib/rynthlink-switch-page.ts';
import { treeState } from './lib/rynthlink-run-lib.ts';
import { execFileSync } from 'node:child_process';
import {
  angleDiff, armedKeptVerdict, castVerdict, cleanupVerdict, compassOfPose, containsAscii, exitCode, groundDistance, loginOrder, oddChunks, oneResult,
  payload, pickCreated, queryHealthVerdict, readServerMessage, readWholeFrame, ROW_TEXT, round, rowTextVerdict, stillAfterStop, streamFrame, takeSignals,
  verdictOf, withoutSecrets,
  type PoseSample, type ResultSeen, type ServerMessage, type StepResult,
  iconDisconnectVerdict, iconLogOutVerdict, iconNotFoundVerdict, iconOffVerdict, lookOnlyVerdict,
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
const HEALING_KIT = 628;
const SPELL_STRENGTH_SELF = 2;
/** WeenieError.YouDontHaveAllTheComponents. */
const NO_COMPONENTS = 0x0400;
/** What each created weenie is called (create takes nothing else) and its type, which `@delete` is told to insist on. */
const WEENIES: Record<number, { name: string; type: string }> = {
  [DUMMY_A]: { name: 'Ironhide Target Drudge (600 AL)', type: 'Creature' },
  [DUMMY_B]: { name: 'Ironhide Target Drudge', type: 'Creature' },
  [BOOK]: { name: 'Book', type: 'Book' },
  [CHEST]: { name: 'Chest', type: 'Chest' },
  [SWORD]: { name: 'Short Sword', type: 'MeleeWeapon' },
  [WAND]: { name: 'Wand', type: 'Caster' },
  [HEALING_KIT]: { name: 'Handy Healing Kit', type: 'Healer' },
};
const WALK = 0x45000005;
const RUN = 0x44000007;
const TURN_RIGHT = 0x6500000d;
const A = { melee: 0x0008, talk: 0x0015, use: 0x0036, useWith: 0x0035, castSelf: 0x0048, castOn: 0x004a, mode: 0x0053, identify: 0x00c8, cancel: 0x01b7, health: 0x01bf, unknown: 0x7777 };
/** The connector's setting and port (dreamweave/rynthlink/connector.ts, webSocketTransport.ts). */
const SETTING = 'dw.rynthLink';
const BRIDGE_PORT = 9191;
const OUT = resolve(REPO, 'verification/rynthlink');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : 'all';
const control = process.argv.includes('--control');
const LINE = {
  connected: RYNTH_COPY.connected,
  lost: RYNTH_COPY.closed,
  // The tool grants the browser's permission, so this is the line said where it is allowed.
  notConnected: RYNTH_COPY.notConnectedAllowed,
  stopped: RYNTH_COPY.autoPlayStopped,
  blocked: RYNTH_COPY.autoPlayBlocked,
};

const steps: StepResult[] = [];
const hex = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;
const log = (line: string): void => console.log(`[rl-check] ${line}`);
const scrub = (text: string): string => withoutSecrets(redactSecrets(text));
const clean = (e: unknown): string => scrub(String((e as Error)?.message ?? e)).split('\n')[0].slice(0, 300);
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

const view = (page: Page): Promise<{ yaw: number; turning: boolean; forward: boolean; autoRun: boolean }> =>
  ev(page, '(() => { const c = window.__ac.cameraController; return { yaw: c.playerYaw, turning: c.isTurningRight, forward: c.isMovingForward, autoRun: c.autoRun }; })()');
/** What this run made, each with the type `@delete` must find. */
const spawned = new Set<number>();
const made = new Map<number, string>();
const lying = new Map<number, string>();
/** Candidates a create could not tell apart: nothing of them is touched, and cleanup reports them. */
const ambiguous: string[] = [];
let taughtSpell = false;
/** Set when the run switched the character's need for spell components off. */
let compsSwitchedOff = false;
let autoTargetWas: boolean | null = null;
const COMPS_OFF = 'You can now cast spells without components.';
const COMPS_ON = 'You can no longer cast spells without components.';

/** Set by a signal: nothing more is made, and only cleanup goes on. */
let aborting = false;

async function goTo(page: Page, spot: string): Promise<boolean> {
  await chat(page, spot);
  await sleep(page, 6000);
  return until(page, async () => (await zone(page)) === 'outside', 15_000);
}
/** Sends a create command and takes the one new object with the weenie's name. */
async function createOne(page: Page, command: 'create' | 'ci', wcid: number, list: () => Promise<Array<{ guid: number; name: string }>>): Promise<number> {
  if (aborting) throw new Error('interrupted');
  const { name } = WEENIES[wcid];
  const before = new Set((await list()).map((o) => o.guid));
  const fresh = async () => (await list()).filter((o) => !before.has(o.guid));
  await chat(page, `@${command} ${wcid}`);
  await until(page, async () => pickCreated(await fresh(), name).candidates > 0, 8000);
  await sleep(page, 1500);
  const picked = pickCreated(await fresh(), name);
  if (picked.candidates > 1) ambiguous.push(`${picked.candidates} new objects for weenie ${wcid}`);
  if (picked.guid === null) throw new Error(`weenie ${wcid}: ${picked.candidates} new objects called ${name}, one wanted`);
  return picked.guid;
}
async function create(page: Page, wcid: number): Promise<number> {
  const guid = await createOne(page, 'create', wcid, async () => (await objects(page)).filter((o) => (o.type & 0x10) !== 0));
  spawned.add(guid);
  return guid;
}
/** `@create` for a thing that is no creature. It has no health to ask, so it is deleted as items are. */
async function createInWorld(page: Page, wcid: number): Promise<number> {
  const guid = await createOne(page, 'create', wcid, () => objects(page));
  lying.set(guid, WEENIES[wcid].type);
  return guid;
}
async function createItem(page: Page, wcid: number): Promise<{ guid: number; name: string }> {
  const guid = await createOne(page, 'ci', wcid, () => carried(page));
  made.set(guid, WEENIES[wcid].type);
  return { guid, name: WEENIES[wcid].name };
}

/** The first self buff among the spells the character knows. */
const findBuff = (page: Page): Promise<{ id: number; name: string } | null> => ev(page, `(() => { const k = window.__ac.magicController.knownSpells;
  const s = k.find((x) => /^(Strength|Endurance|Coordination|Quickness|Focus|Willpower|Armor|Invulnerability|Impregnability) Self I$/.test(x.name))
    ?? k.find((x) => /^(Strength|Endurance|Coordination|Quickness|Focus|Willpower|Armor|Invulnerability|Impregnability) Self [IVX]+$/.test(x.name));
  return s ? { id: s.id >>> 0, name: s.name } : null; })()`);

/**
 * Deletes what this run made. `@delete` takes the health-query target first, then the appraised object, so each delete
 * also names the type it expects: ACE refuses any other target. The creatures go first, so the items are always
 * deleted with no creature of the run present. An item's health target is cleared by selecting the player and then the
 * item: the client drops its old health query (guid 0) when the selection moves to a thing that has no health.
 */
async function cleanUp(page: Page, deadline = Infinity, progress: () => void = () => {}): Promise<{ deleted: number; left: string[] }> {
  let late = 0;
  /** A signal leaves only the sender's grace: past `deadline` what is not reached is reported as left. */
  const outOfTime = (): boolean => Date.now() > deadline && ++late > 0;
  if (!(await inWorld(page))) {
    await ev(page, PRESS_CHARSEL_ENTER_JS).catch(() => false);
    await waitForWorld(page, { timeoutMs: Math.max(1000, Math.min(60_000, deadline - Date.now())), reloadEveryMs: 0 });
  }
  await autoRunHook(page, false).catch(() => {});
  await ev(page, "window.acDebug.cancelAttack(); window.acDebug.combatMode('peace')");
  await goTo(page, FIELD);
  const left = [...ambiguous];
  let deleted = 0;
  const present = async (guid: number): Promise<boolean> => (await objects(page)).some((o) => o.guid === guid);
  const worn = (guid: number): Promise<boolean> => ev(page, `window.__ac.playerState.equipment.getAll().some((i) => (i.id >>> 0) === ${guid})`);
  // Everything the run wielded comes off, whatever its slot.
  await ev(page, `(() => { const made = new Set(${JSON.stringify([...made.keys()])}); const seen = new Set();
    for (let bit = 0; bit < 31; bit++) { const item = window.__ac.playerState.equipment.getSlot(1 << bit);
      if (item && made.has(item.id >>> 0) && !seen.has(item.id)) { seen.add(item.id); window.acDebug.unwield(1 << bit); } } })()`);
  await sleep(page, 2000);
  for (const guid of spawned) {
    if (outOfTime()) continue;
    if (!(await present(guid))) { left.push(`creature ${guid} is gone from sight (a corpse may remain)`); continue; }
    await page.keyboard.press('Escape');
    await sleep(page, 400);
    await ev(page, `window.acDebug.select(${guid})`);
    await sleep(page, 700);
    if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== guid) { left.push(`creature ${guid} could not be selected`); continue; }
    await chat(page, '@delete Creature');
    if (await until(page, async () => !(await present(guid)), 5000)) deleted++;
    else left.push(`creature ${guid}`);
  }
  // An object put down in the world may have been picked up since, and a made item may be worn.
  const exists = async (guid: number): Promise<boolean> =>
    (await carried(page)).some((i) => i.guid === guid) || (await worn(guid)) || (lying.has(guid) && present(guid));
  const self = await ev<number>(page, `(window.acDebug.getObjects().find((o) => (o.guid >>> 28) === 5 && o.name === window.__ac.playerState.name)?.guid ?? 0) >>> 0`);
  progress();
  for (const [guid, type] of [...made, ...lying]) {
    if (outOfTime()) continue;
    if (!(await exists(guid))) continue;
    let gone = false;
    let targetLeft = 0;
    for (let attempt = 0; attempt < 2 && !gone; attempt++) {
      // Selecting the player and letting go drops whatever health target the server still holds.
      if (self) await ev(page, `window.acDebug.select(${self})`);
      await sleep(page, 700);
      await page.keyboard.press('Escape');
      await sleep(page, 700);
      targetLeft = await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0');
      await ev(page, `window.__ac.gameUI.onExamineObject(${guid})`);
      await sleep(page, 900);
      await chat(page, `@delete ${type}`);
      gone = await until(page, async () => !(await exists(guid)), 5000);
      await page.keyboard.press('Escape');
      await sleep(page, 500);
    }
    if (gone) deleted++;
    else left.push(`${type} ${guid} (player found: ${!!self}, target before the delete: ${targetLeft})`);
  }
  // The server only says so: its removal does not reach the client's spell list before the next login.
  if (taughtSpell && !(await answered(page, `@removespell ${SPELL_STRENGTH_SELF}`, 'removed from spellbook.'))) left.push(`spell ${SPELL_STRENGTH_SELF} may still be known`);
  if (compsSwitchedOff && !(await answered(page, '@requirecomps on', COMPS_ON))) left.push('spell components still not required');
  if (autoTargetWas !== null) await ev(page, `window.__ac.gameUI.optionsSettings.autoTarget = ${autoTargetWas}`);
  if (late) left.push(`${late} thing(s) not reached before the deadline`);
  return { deleted, left };
}

/** One step's body; a thrown fault fails that step and the run goes on. */
async function step(id: string, name: string, body: () => Promise<void>): Promise<void> {
  if (aborting || (only === 'health' && id !== '10')) return;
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

// -- step 12: the real connection ------------------------------------------------------------------------------------

/** rynth-host's side of the WebSocket: the framed stream, what it sends cut at odd places. */
class Bridge {
  private server: WebSocketServer | null = null;
  private readonly sockets = new Set<WebSocket>();
  fake = new FakeRynth();
  connections = 0;
  hellos = 0;
  /** Everything a page has sent, whole frames or not: a look sends none. */
  messages = 0;
  badMessages = 0;
  chunksSent = 0;
  origin = '';

  async start(): Promise<void> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: BRIDGE_PORT });
    await new Promise<void>((done, fail) => { server.once('listening', done); server.once('error', fail); });
    server.on('connection', (socket, request) => {
      this.connections++;
      this.origin = String(request.headers.origin ?? '');
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      const fake = new FakeRynth();
      this.fake = fake;
      fake.transport.onFrame = (type, body) => {
        for (const piece of oddChunks(streamFrame(type, body))) { socket.send(piece); this.chunksSent++; }
      };
      socket.on('message', (data, binary) => {
        this.messages++;
        const frame = binary ? readWholeFrame(new Uint8Array(data as Buffer)) : null;
        if (!frame) { this.badMessages++; return; }
        fake.transport.send(frame.type, frame.body);
        if (frame.type === 0x01) { this.hellos++; fake.ack(); }
      });
    });
    this.server = server;
  }
  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
    await new Promise<void>((done) => server.close(() => done()));
  }
  get open(): number { return this.sockets.size; }
  hello(): { token?: unknown } | null { return (this.fake.received.find((r) => r.type === 0x01)?.json as { token?: unknown }) ?? null; }
  /** Linked: the held server messages have followed the ACK. */
  linked(): boolean { return this.fake.received.some((r) => r.type === 0x02); }
}

async function shootRow(page: Page, name: string): Promise<{ file: string; status: string }> {
  mkdirSync(OUT, { recursive: true });
  const row = await settingsRow(page);
  await row.screenshot({ path: resolve(OUT, `${name}.png`) });
  return { file: `verification/rynthlink/${name}.png`, status: await rowStatus(page) };
}

/**
 * The client's selection from inside the page. `bar #g` is a change of what the target bar shows, with the callers that
 * set it; `target #g` is a change of the selected object seen by a poll, which also catches one that bypasses the bar;
 * `query health #g` is a QueryHealth in what the client sends (object 0 ends one). `#g` is an object id.
 */
const TRACE_START = `(() => { const out = window.__rlTrace = [];
  const note = (what) => out.push({ t: performance.now(), what });
  const hud = window.__ac.gameUI.hudState;
  if (!hud.__rlTrapped) { hud.__rlTrapped = true; let held = hud.target;
    Object.defineProperty(hud, 'target', { configurable: true, enumerable: true, get: () => held, set: (next) => {
      const was = (held && held.id) >>> 0, now = (next && next.id) >>> 0; held = next;
      if (was !== now && window.__rlNote) window.__rlNote('bar #' + now + ' from #' + was + ' by ' + new Error().stack.split('\\n').slice(2, 6)
        .map((l) => l.trim().replace(/^at /, '').replace(/\\(?https?:\\/\\/[^/]+\\//, '(')).join(' < ')); } }); }
  window.__rlNote = note;
  if (!window.__rlSend) { window.__rlSend = WebSocket.prototype.send; WebSocket.prototype.send = function (data) {
    const b = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (b && window.__rlNote) for (let i = 0; i + 16 <= b.length; i++) if (b[i] === 0xb1 && b[i + 1] === 0xf7 && !b[i + 2] && !b[i + 3] && b[i + 8] === 0xbf && b[i + 9] === 1 && !b[i + 10] && !b[i + 11])
      window.__rlNote('query health #' + new DataView(b.buffer, b.byteOffset + i + 12, 4).getUint32(0, true));
    return window.__rlSend.call(this, data); }; }
  let last = null;
  window.__rlTick = setInterval(() => { const g = (window.acDebug.getTarget() ?? 0) >>> 0; if (g !== last) { last = g; note('target #' + g); } }, 50);
  window.__rlLog = console.log; console.log = (...args) => { const line = String(args[0]);
    if (/\\[AC\\] Sent |select|UseDone|AttackDone/i.test(line)) note('client: ' + line.slice(0, 110));
    return window.__rlLog.apply(console, args); }; })()`;
const TRACE_STOP = `(() => { clearInterval(window.__rlTick); if (window.__rlLog) console.log = window.__rlLog; window.__rlLog = null; window.__rlNote = null;
  if (window.__rlSend) { WebSocket.prototype.send = window.__rlSend; window.__rlSend = null; }
  const hud = window.__ac.gameUI.hudState;
  if (hud.__rlTrapped) { const held = hud.target; delete hud.target; hud.target = held; hud.__rlTrapped = false; }
  return window.__rlTrace ?? []; })()`;

/** Deletes one of this run's dummies; one that cannot be is left for cleanup to report. */
async function removeDummy(page: Page, guid: number): Promise<void> {
  const present = async (): Promise<boolean> => (await objects(page)).some((o) => o.guid === guid);
  if (!(await present())) return;
  await page.keyboard.press('Escape');
  await sleep(page, 400);
  await ev(page, `window.acDebug.select(${guid})`);
  await sleep(page, 700);
  if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== guid) return;
  await chat(page, '@delete Creature');
  if (await until(page, async () => !(await present()), 5000)) spawned.delete(guid);
}

const COUNT_ATTEMPTS = `(() => { const Real = window.WebSocket; window.__rlAttempts = 0; window.WebSocket = class extends Real {
  constructor(url, protocols) { if (String(url).includes(':9191')) window.__rlAttempts++; super(url, protocols); } }; })()`;

async function connectionSteps(page: Page, pageUrl: string): Promise<void> {
  const granted = await allowLocalNetwork(page, pageUrl);
  log(`browser permission for this computer: ${JSON.stringify(granted)}`);
  const bridge = new Bridge();
  const shots: Record<string, { file: string; status: string }> = {};
  const consoleSeen = new Map<string, number>();
  page.on('console', (m) => {
    const text = m.text();
    if (!/local network|private network|loopback|permission|9191|rynthlink|content security/i.test(text) || /account/i.test(text)) return;
    const line = `${m.type()}: ${scrub(text).slice(0, 300)}`;
    consoleSeen.set(line, (consoleSeen.get(line) ?? 0) + 1);
  });
  /** A fresh page at character select with the setting as given: the connector reads it once. */
  const freshPage = async (on: boolean): Promise<void> => {
    if (await inWorld(page)) await logOut(page);
    await ev(page, on ? `localStorage.setItem('${SETTING}', '1')` : `localStorage.removeItem('${SETTING}')`);
    await sleep(page, 3000);
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    if (!(await waitForCharSelect(page, { timeoutMs: 120_000, reloadEveryMs: 40_000, reloadVia: 'goto', url: pageUrl, pollMs: 500 }))) throw new Error('no character select after the reload');
  };
  const helloAfter = async (connections: number, ms: number): Promise<boolean> => until(page, () => bridge.connections > connections && bridge.linked(), ms);
  try {
    await step('12a', 'off connects nothing; on links with an empty token', async () => {
      await bridge.start();
      await freshPage(false);
      await sleep(page, 7000);
      const whileOff = bridge.connections;
      await freshPage(true);
      const linked = await helloAfter(whileOff, 20_000);
      const hello = bridge.hello();
      const permission = await ev<Record<string, string>>(page, `(async () => { const out = { userAgentPlatform: navigator.userAgent.includes('Windows') ? 'Windows' : 'Linux or other' };
        for (const name of ['local-network-access', 'loopback-network']) { try { out[name] = (await navigator.permissions.query({ name })).state; } catch (e) { out[name] = String(e.message); } }
        return out; })()`);
      const before = await chatCount(page, LINE.connected);
      await enterAgain(page);
      await sleep(page, 2000);
      const connectedLines = (await chatCount(page, LINE.connected)) - before;
      await page.keyboard.press('Enter');
      await sleep(page, 300);
      await page.keyboard.type('/ra help', { delay: 20 });
      await page.keyboard.press('Enter');
      const help = await until(page, () => bridge.fake.received.some((r) => r.type === 0x05 && r.text === '/ra help'), 3000);
      shots.connected = await shootRow(page, 'row-connected');
      record('12a', 'off connects nothing; on links with an empty token', verdictOf(whileOff === 0 && linked && hello?.token === '' && connectedLines === 1 && help && bridge.badMessages === 0), {
        connectionsWhileOff: whileOff, linked, helloTokenEmpty: hello?.token === '', ackPieces: bridge.chunksSent, connectedLines, helpArrived: help,
        badMessages: bridge.badMessages, pageOrigin: bridge.origin, browser: { ...permission, attached: !!process.env.AC_ATTACH },
      });
    });

    await step('12c', 'the bridge dropped in the world', async () => {
      const lostBefore = await chatCount(page, LINE.lost);
      await bridge.stop();
      await sleep(page, 3000);
      const lostLines = (await chatCount(page, LINE.lost)) - lostBefore;
      await settingsRow(page);
      const status = await rowStatus(page);
      const count = bridge.connections;
      const messages = bridge.messages;
      await bridge.start();
      // The page looks every 30 s in the world: one has to land here, and send nothing.
      await until(page, () => bridge.connections > count, 40_000);
      await sleep(page, 8000);
      const looks = { connections: bridge.connections - count, messages: bridge.messages - messages, open: bridge.open };
      const beforeLogOut = bridge.connections;
      await logOut(page);
      const linkedAgain = await helloAfter(beforeLogOut, 12_000);
      await enterAgain(page);
      record('12c', 'the bridge dropped in the world', verdictOf(lostLines === 1 && /Log out to character select/.test(status) && lookOnlyVerdict(looks) === 'PASS' && linkedAgain), {
        chatLines: lostLines, rowStatus: status, looksWhileInWorld: looks, linkedAfterLogout: linkedAgain,
      });
    });

    await step('12b', 'no bridge at first', async () => {
      await bridge.stop();
      await logOut(page);
      await sleep(page, 6000);
      await enterAgain(page);
      await sleep(page, 2000);
      shots.notFound = await shootRow(page, 'row-not-found');
      await logOut(page);
      const count = bridge.connections;
      const from = Date.now();
      await bridge.start();
      const linked = await helloAfter(count, 20_000);
      const seconds = round((Date.now() - from) / 1000, 1);
      await enterAgain(page);
      // The connector retries on its own only where the browser says the player allowed it.
      const permission = await permissionStates(page);
      record('12b', 'no bridge at first', verdictOf(Object.values(permission).includes('granted') && /not found/.test(shots.notFound.status) && linked && seconds <= 7), {
        permission, rowStatus: shots.notFound.status, linkedAfterBridgeStart: linked, secondsToLink: seconds,
      });
    });

    await step('12d', 'the Settings row, off and on again', async () => {
      const row = await settingsRow(page);
      const colours = await ev<{ label?: string; status?: string; hint?: string; statusChars?: number; hintChars?: number }>(page, `(() => { const w = [...document.querySelectorAll('.dw-rynth-wrap')].pop(); if (!w) return {};
        const shade = (e) => { let o = 1; for (; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; };
        const c = (e) => getComputedStyle(e).color + ' opacity ' + shade(e);
        const t = (e) => (e.getClientRects().length ? e.textContent.trim().length : 0);
        return { label: c(w.children[0]), status: c(w.children[1]), hint: c(w.children[2]), statusChars: t(w.children[1]), hintChars: t(w.children[2]) }; })()`);
      // Cropped to the Options panel: the rest of the page holds chat and names.
      const panel = await ev<{ x: number; y: number; width: number; height: number } | null>(page, `(() => {
        for (let e = [...document.querySelectorAll('.dw-rynth-wrap')].pop()?.parentElement; e && e !== document.body; e = e.parentElement) {
          const r = e.getBoundingClientRect();
          if ((getComputedStyle(e).position === 'absolute' || getComputedStyle(e).position === 'fixed') && r.width > 150 && r.height > 150)
            return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.min(r.width, innerWidth - r.x), height: Math.min(r.height, innerHeight - r.y) };
        }
        return null; })()`);
      if (panel) await page.screenshot({ path: resolve(OUT, 'panel-context.png'), clip: panel });
      const openBefore = bridge.open;
      await row.locator('input').uncheck();
      const closed = openBefore === 1 && (await until(page, () => bridge.open === 0, 5000));
      shots.off = await shootRow(page, 'row-off');
      await (await settingsRow(page)).locator('input').check();
      await sleep(page, 1500);
      const onAgain = await rowStatus(page);
      record('12f', 'the row\'s status and hint are readable', rowTextVerdict(colours), { textColours: colours, wanted: ROW_TEXT });
      record('12d', 'the Settings row, off and on again', verdictOf(closed && shots.off.status === 'Not connected.' && /next character select/.test(onAgain)), {
        openSocketsBefore: openBefore, socketClosedByUnchecking: closed, statusOnAgain: onAgain, screenshots: shots, textColours: colours,
        context: panel ? 'verification/rynthlink/panel-context.png' : null,
      });
    });
    await step('12e', 'the not-connected chat line', async () => {
      // Watched as it is added: a line said and then cleared by the entry would not be on the page afterwards.
      const enterWatching = async (): Promise<{ added: number; onScreen: number }> => {
        await sleep(page, 6000);
        await ev(page, `(() => { window.__rlSaid = 0; const want = ${JSON.stringify(LINE.notConnected.replace(/\s/g, ''))};
          const has = (node) => (node.textContent ?? '').replace(/\\s/g, '').includes(want);
          new MutationObserver((records) => { if (records.some((r) => [...r.addedNodes].some(has)) || has(document.body)) window.__rlSaid++; })
            .observe(document.body, { childList: true, subtree: true }); })()`);
        // No line of an earlier entry is left to be counted.
        await ev(page, 'window.__ac.gameUI.clearChatWindow(0)');
        const leftOver = await chatCount(page, LINE.notConnected);
        if (leftOver) throw new Error(`the chat panel still holds ${leftOver} line(s) after clearing`);
        await ev(page, 'window.__rlSaid = 0');
        await enterAgain(page);
        await sleep(page, 4000);
        return { added: await ev<number>(page, 'window.__rlSaid'), onScreen: await chatCount(page, LINE.notConnected) };
      };
      await bridge.stop();
      await ev(page, `localStorage.setItem('${SETTING}', '1')`);
      await logOut(page);
      const onRelog = await enterWatching();
      await freshPage(true);
      const onFirstEntry = await enterWatching();
      record('12e', 'the not-connected chat line', verdictOf(onRelog.onScreen > 0 && onFirstEntry.onScreen > 0), { onRelog, onFirstEntry });
    });
    await step('12h', 'the status strip icon, by the mouse', async () => {
      const icon = page.locator('#hud-indicator-rynth');
      const light = (): Promise<string | null> => ev(page, "document.getElementById('hud-indicator-rynth')?.dataset.rynthLight ?? null");
      const hover = (): Promise<string | null> => ev(page, `document.querySelector('[data-ac-tooltip-for="hud-indicator-rynth"]')?.dataset.acText ?? null`);
      // The dialog draws its text line by line, each line's words on its run.
      const asked = async (question: string): Promise<boolean> => (await ev<string>(page, `[...document.querySelectorAll('.ac-dialog-plate [data-ac-line]')]
        .map((t) => t.dataset.acLine).join(' ')`)).replace(/\s/g, '').includes(question.replace(/\s/g, ''));
      const answer = (yes: boolean): Promise<void> => page.locator('.ac-dialog-button').nth(yes ? 0 : 1).click();
      /** The strip alone, the pointer away so that no hover text covers it. */
      const shoot = async (look: string): Promise<void> => {
        await page.mouse.move(400, 300);
        await sleep(page, 500);
        mkdirSync(OUT, { recursive: true });
        await page.locator('#hud-indicators').screenshot({ path: resolve(OUT, `strip-${look}.png`) });
      };

      await freshPage(false);
      await bridge.start();
      let count = bridge.connections;
      await enterAgain(page);
      await sleep(page, 35_000); // longer than the look's 30 s
      const off = { light: await light(), connections: bridge.connections - count };
      await shoot('dull');
      record('12h-a', 'setting off: a dull icon and no connection', iconOffVerdict(off), off);

      count = bridge.connections;
      let messages = bridge.messages;
      await icon.click();
      await until(page, () => bridge.connections > count, 10_000);
      await until(page, async () => (await light()) === 'ready' && bridge.open === 0, 5000);
      await sleep(page, 1000);
      const look = { connections: bridge.connections - count, messages: bridge.messages - messages, open: bridge.open };
      const found = await light();
      await shoot('ready');
      record('12h-b', 'a click in the world: a look that sends nothing, and yellow', verdictOf(lookOnlyVerdict(look) === 'PASS' && found === 'ready' && await inWorld(page)), {
        ...look, light: found,
      });

      await icon.click();
      const askedLogOut = await asked(RYNTH_COPY.askLogOut);
      await answer(false);
      await sleep(page, 3000);
      const stayedOnNo = await inWorld(page) && !(await asked(RYNTH_COPY.askLogOut));
      const hellos = bridge.hellos;
      await icon.click();
      await answer(true);
      const atSelectOnYes = await waitForCharSelect(page, { timeoutMs: 60_000, reloadEveryMs: 0, pollMs: 500 });
      await until(page, () => bridge.hellos > hellos && bridge.linked(), 20_000);
      await sleep(page, 2000);
      await enterAgain(page);
      await sleep(page, 2000);
      const out = { asked: askedLogOut, stayedOnNo, atSelectOnYes: !!atSelectOnYes, hellos: bridge.hellos - hellos, light: await light() };
      await shoot('connected');
      record('12h-c', 'yellow: No stays, Yes logs out, links and turns green', iconLogOutVerdict(out), out);

      await icon.click();
      const askedDisconnect = await asked(RYNTH_COPY.askDisconnect);
      await answer(true);
      await until(page, () => bridge.open === 0, 5000);
      const gone = { asked: askedDisconnect, open: bridge.open, light: await light(), setting: await ev<string | null>(page, `localStorage.getItem('${SETTING}')`) };
      record('12h-d', 'green: Yes closes the link and leaves the setting off', iconDisconnectVerdict(gone), gone);

      await bridge.stop();
      await icon.click();
      await until(page, async () => /not found/.test((await hover()) ?? ''), 10_000);
      const missing = { light: await light(), hover: await hover() };
      await page.screenshot({ path: resolve(OUT, 'strip-hover-not-found.png'), clip: { x: 0, y: 0, width: 520, height: 220 } });
      record('12h-e', 'nothing on the port: dull, and the hover text says not found', iconNotFoundVerdict(missing), missing);
    });
    await step('12g', 'permission not answered: one attempt, then the next tick of the box', async () => {
      await bridge.stop();
      await page.context().clearPermissions();
      try {
        // Logging out makes the page with the box ticked try once: unticked first, so that only the fresh page is counted.
        await freshPage(false);
        // Counted where the page asks for a socket: Playwright reports one only once a handshake goes out, so a refused
        // attempt never appears in its `websocket` event.
        await page.addInitScript(COUNT_ATTEMPTS);
        await freshPage(true);
        await sleep(page, 20_000);
        const attemptsAtSelect = await ev<number>(page, 'window.__rlAttempts');
        const permission = await permissionStates(page);
        await enterAgain(page);
        await sleep(page, 2000);
        const before = await shootRow(page, 'row-no-answer');
        await bridge.start();
        const count = bridge.connections;
        await (await settingsRow(page)).locator('input').uncheck();
        await sleep(page, 1000);
        await (await settingsRow(page)).locator('input').check();
        await sleep(page, 2000);
        await logOut(page);
        const linked = await helloAfter(count, 20_000);
        await enterAgain(page);
        await sleep(page, 2000);
        const after = await shootRow(page, 'row-after-tick');
        record('12g', 'permission not answered: one attempt, then the next tick of the box', verdictOf(Object.values(permission).includes('prompt') && attemptsAtSelect === 1
          && /^No answer from Rynth/.test(before.status) && linked && after.status === 'Connected.'), {
          permission, attemptsAtSelectIn20s: attemptsAtSelect, rowBefore: before.status, linkedAfterTick: linked, rowAfter: after.status,
        });
      } finally {
        await allowLocalNetwork(page, pageUrl);
      }
    });
  } finally {
    // The browser profile is shared by later runs: the setting never stays on.
    await ev(page, `localStorage.removeItem('${SETTING}')`).catch(() => {});
    await ev(page, "window.__ac.gameUI.toggleOptionsPage('gameplay')").catch(() => {});
    await bridge.stop().catch(() => {});
    record('12', 'browser console on local network access', 'SKIPPED', { note: 'recorded, not judged', lines: [...consoleSeen].map(([line, n]) => `${n}x ${line}`) });
  }
}

/** The tree this run ran and the server it ran against: in every report. */
const run = { ...treeState((args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' })), serverBuild: null as string | null, serverStarted: null as string | null };

async function main(): Promise<number> {
  // Said before anything logs in.
  const busy = startCheck(markerPath(), log);
  if (busy) { console.error(`[rl-check] ${busy}`); return 2; }
  const url = gameUrl({ autoenter: false, params: [['fastboot', '0'], ['diag', '1']] });
  // Admin commands go to whatever server the URL names, so anything else than the local one ends here, with no browser.
  assertLocalTarget('rl-check', url);
  try { assertLocalCrowdTarget(url); } catch (e) { console.error(`[rl-check] refusing non-local target: ${clean(e)}`); return 2; }
  let link1: Link | undefined;
  let stateBeforeWorld = '';
  let pressed = false;
  const attackLines: number[] = [];
  /** The guid each attack request the client sent was at. */
  const attackTargets: number[] = [];
  /** The server's own "swing started" lines, one a swing. */
  const swings: number[] = [];
  let useWithTargetLines = 0;
  let session;
  try {
    session = await enterWorld({
      ...sessionArgs(), url, needsStaff: true, initScript: WORLD_SCRIPT, reloadEveryMs: 0, timeoutMs: 240_000, pollMs: 500,
      consoleFilter: /rynthlink|Rynth action|the world threw|sink threw/i,
      onPoll: async (page) => {
        if (pressed || !(await isTrue(page, `${AT_CHAR_SELECT_JS} && typeof window.__acRynth === 'function'`))) return;
        if (only !== 'ws' && !link1) {
          link1 = await connect(page, true);
          await until(page, async () => (await link1!.state()) === 'linked', 10_000);
          stateBeforeWorld = await link1.state();
          await sleep(page, 500);
        }
        pressed = !!(await ev(page, PRESS_CHARSEL_ENTER_JS));
      },
    });
  } catch (e) {
    console.error(`[rl-check] rig fault: ${scrub(String((e as Error)?.message ?? e)).slice(0, 600)}`);
    return 2;
  }
  const { browser, page, url: pageUrl } = session;
  // And what the page really connected to, before the first admin command.
  try { await assertLocalCrowdPage(page); } catch (e) {
    console.error(`[rl-check] ${clean(e)}`);
    await browser.close().catch(() => {});
    return 2;
  }
  Object.assign(run, await readServer(page));
  // A marker means a run of rynthlink-real.ts left the server's switch off: put back before anything else.
  const found = await recoverMarker(markerPath(), {
    here: () => serverHere(page, pageUrl), routesFor: (original) => switchRoutes(original, pageOps(page, pageUrl, null)), say: log,
  });
  if (found === 'left-off' || found === 'refused') {
    await browser.close().catch(() => {});
    return 2;
  }
  page.on('console', (m) => {
    const text = m.text();
    if (/\[CommenceAttack\]|\[AC\] Sent Targeted(Melee|Missile)Attack/.test(text)) attackLines.push(Date.now());
    if (/\[CommenceAttack\]/.test(text)) swings.push(Date.now());
    const sentAt = /\[AC\] Sent Targeted(?:Melee|Missile)Attack: target=0x([0-9a-f]+)/i.exec(text);
    if (sentAt) attackTargets.push(parseInt(sentAt[1], 16) >>> 0);
    if (/UseWithTarget/.test(text)) useWithTargetLines++;
    if (sessionEventKind(text) === 'login-complete') logins++;
  });
  let rigFault = false;
  let cleanup: { deleted: number; left: string[] } | null = null;
  let cleaning: Promise<void> | null = null;
  /** Cleanup, once, as a step of its own: a run that leaves something behind is a failed run. */
  const finishCleanup = (graceMs = 0): Promise<void> => cleaning ??= (async () => {
    let error = '';
    try { cleanup = await cleanUp(page, graceMs ? Date.now() + graceMs : Infinity, writeReport); } catch (e) { error = clean(e); }
    record('C', 'cleanup removes everything the run made', cleanupVerdict(cleanup), cleanup ? { ...(cleanup as { deleted: number; left: string[] }) } : { error });
  })();
  /** The browser profile is shared by later runs: the setting never stays on. */
  let settingChecked: Promise<void> | null = null;
  const removeSetting = (): Promise<void> => settingChecked ??= (async () => {
    const value = await ev<string | null>(page, `(localStorage.removeItem('${SETTING}'), localStorage.getItem('${SETTING}'))`).catch((e) => clean(e));
    record('S', 'the RynthLink setting is off again', verdictOf(value === null), { readBack: value });
  })();
  const writeReport = (): void => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(resolve(OUT, 'report.json'), JSON.stringify({
      tool: 'live RynthLink check', at: new Date().toISOString(), run, exit: exitCode(steps, rigFault), rigFault, control, steps, cleanup,
      links: links.map((l) => ({ framesByType: l.typeCounts(), serverMessages: l.messages.length, serverBytes: l.serverBytes, webPrefixFrames: l.webPrefixFrames })),
    }, null, 2));
  };
  takeSignals(process, async () => {
    aborting = true;
    rigFault = true;
    log('interrupted: cleaning up');
    // The setting and a first report before anything long: the sender kills after its grace.
    await removeSetting();
    writeReport();
    if (only !== 'ws') await finishCleanup(20_000);
    writeReport();
    await browser.close().catch(() => {});
  });
  const core = async (): Promise<void> => {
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
      // The link lived through it: still linked, and what the server says next still arrives.
      const mark = link.messages.length;
      await chat(page, '@loc');
      const stillArriving = await until(page, () => link.messages.length > mark, 5000);
      const stateAfter = await link.state();
      record('1', 'link and login burst', verdictOf(stateBeforeWorld === 'linked' && order.ok && order.sequenceBreaks === 0 && link.webPrefixFrames === 0 && shown
        && stillArriving && stateAfter === 'linked'), {
        stateBeforeWorld, firstFrames: link.frames.slice(0, 4).map((f) => hex(f.r.type)), order, burst,
        webPrefixFrames: link.webPrefixFrames, webLineReachedClient: shown, messagesAfterTheWebLine: link.messages.length - mark, stateAfter,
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
      // Only poses that arrive from here on say anything about drift.
      const walkOver = link.frames.length;
      await sleep(page, 3500);
      const walked = groundDistance(p0, p1);
      const walkRest = stillAfterStop(link.poses(walkOver));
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
      const autoOver = link.frames.length;
      await sleep(page, 3500);
      const autoMoved = groundDistance(a0, a1);
      const autoRest = stillAfterStop(link.poses(autoOver));
      const autoOff = !(await view(page)).autoRun;
      const s0 = link.lastPose();
      await link.send((f) => { f.key(WALK, true, false); f.key(TURN_RIGHT, true, false); });
      await sleep(page, 400);
      const heldBeforeStop = await view(page);
      await link.send((f) => f.stop());
      await sleep(page, 700);
      // Only poses that arrive from here on are compared: all are newer than the stop.
      const stopped = link.frames.length;
      await sleep(page, 3500);
      const rest = stillAfterStop(link.poses(stopped));
      const afterStop = await view(page);
      record('4', 'movement', verdictOf(walked > 1 && walkRest.ok && faces.every((f) => f.off <= 2) && autoOn && autoOff && autoMoved > 1 && autoRest.ok
        && heldBeforeStop.forward && heldBeforeStop.turning && rest.ok && !afterStop.forward && !afterStop.turning), {
        walkedM: round(walked), driftAfterKeyUpM: round(walkRest.driftM, 3), posesAfterKeyUp: walkRest.samples, faces,
        autoRun: { on: autoOn, off: autoOff, movedM: round(autoMoved), driftM: round(autoRest.driftM, 3), posesAfter: autoRest.samples },
        heldBeforeStop: { forward: heldBeforeStop.forward, turning: heldBeforeStop.turning },
        stop: { movedBeforeM: round(groundDistance(s0, link.poses(stopped)[0] ?? s0)), posesAfter: rest.samples, driftM: round(rest.driftM, 3),
          turnedAfterDeg: round(rest.turnedDeg, 1), stillForward: afterStop.forward, stillTurning: afterStop.turning },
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
      record('3', 'pose rate and server time', verdictOf(moving.length > 0 && moving.every((r) => r >= 5) && still >= 0.6 && still <= 2 && times.length >= 2 && rising), {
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
      const beforeRun = link.lastPose();
      await link.send((f) => f.key(RUN, true, true));
      await sleep(page, 400);
      const runSeen = { forward: (await view(page)).forward, movedM: round(groundDistance(beforeRun, link.lastPose())) };
      const running = await jump(6);
      await link.send((f) => f.key(RUN, false, true));
      await sleep(page, 800);
      const after = await view(page);
      record('5', 'jump standing and running', verdictOf(standing.air && standing.landed && standing.riseM > 0.3 && runSeen.forward && runSeen.movedM > 0.2 && running.air && running.landed && running.airborneM > 1 && !after.forward), {
        standing, runBeforeTheJump: runSeen, running, stillForwardAfterKeyUp: after.forward,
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
        actions: rows, eachIdAnsweredOnce: once, attackLines: swung, ownActionsDuringRynthActions: during,
        rynthUseOrCastReportedAsPlayers: forbidden.length, playerUsed, ownActionsAfterPlayerUse: players,
      });
    });

    await step('6c', 'a self buff cast by id', async () => {
      // A pool character may know none: the run teaches it one, and cleanup takes it away again.
      let spell = await findBuff(page);
      let taught = false;
      if (!spell) {
        taughtSpell = true;
        await chat(page, `@addspell ${SPELL_STRENGTH_SELF}`);
        taught = await until(page, async () => !!(spell = await findBuff(page)), 5000);
      }
      if (!spell) { record('6c', 'a self buff cast by id', 'SKIPPED', { reason: 'the character knows no self buff and could not be taught one' }); return; }
      const wand = await createItem(page, WAND);
      await ev(page, `window.acDebug.unwield('MeleeWeapon')`);
      await sleep(page, 1500);
      await ev(page, `window.acDebug.wieldByName(${JSON.stringify(wand.name)})`);
      await sleep(page, 2000);
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 8]), 150));
      await sleep(page, 3000);
      const mark = link.frames.length;
      const castOnce = async (id: number) => {
        const from = link.messages.length;
        const mana = await ev<number>(page, 'window.__ac.playerState.mana.current');
        let lowest = mana;
        await link.send((f) => f.sendAction(A.castSelf, payload(['u32', spell!.id]), id));
        for (let i = 0; i < 24; i++) { await sleep(page, 350); lowest = Math.min(lowest, await ev<number>(page, 'window.__ac.playerState.mana.current')); }
        return {
          accepted: oneResult(link.results(), id, 0).ok, manaSpent: mana - lowest,
          enchantmentEvents: link.messages.slice(from).filter((m) => m.event === 0x02c2 || m.event === 0x02c4).length,
          serverUseErrors: link.messages.slice(from).filter((m) => m.useError).map((m) => hex(m.useError!)),
        };
      };
      let cast = await castOnce(151);
      // Pool characters carry no components. The server's refusal shows that they are required, so "on" is what gets restored.
      if (cast.serverUseErrors.includes(hex(NO_COMPONENTS))) {
        compsSwitchedOff = true;
        if (!(await answered(page, '@requirecomps off', COMPS_OFF))) log('components are still required');
        cast = await castOnce(153);
      }
      const { accepted, manaSpent, enchantmentEvents } = cast;
      const asPlayers = link.ownActions(mark).filter((t) => t === A.castSelf).length;
      // Control: the player's own cast of the same spell does come back as the player's, so none above means something.
      const playerMark = link.frames.length;
      await ev(page, `window.__ac.castSpell(${spell.id}, null)`);
      await sleep(page, 5000);
      const playersOwn = link.ownActions(playerMark).filter((t) => t === A.castSelf).length;
      const verdict = castVerdict({ knowsSpell: true, accepted, manaSpent, enchantmentEvents });
      record('6c', 'a self buff cast by id', verdict === 'PASS' && asPlayers === 0 && playersOwn > 0 ? 'PASS' : 'FAIL', {
        spell: spell.name, spellId: spell.id, taughtForThisRun: taught, accepted, manaSpent, enchantmentEvents, reportedAsThePlayers: asPlayers,
        componentsSwitchedOff: compsSwitchedOff, serverUseErrors: cast.serverUseErrors, playersOwnCastReported: playersOwn,
      });
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 1]), 152));
      await sleep(page, 3000);
      await ev(page, `window.acDebug.wieldByName(${JSON.stringify(sword.name)})`);
      await sleep(page, 2500);
    });

    // `--only health`: step 10 ten times, each round with two dummies of its own (a made one rots after five minutes).
    for (let round10 = 1; round10 <= (only === 'health' ? 10 : 1); round10++) {
    if (only === 'health') {
      await goTo(page, FIELD);
      await link.send((f) => f.face(0));
      await sleep(page, 500);
      a = await create(page, DUMMY_A);
      await link.send((f) => f.face(90));
      await sleep(page, 800);
      b = await create(page, DUMMY_B);
      await sleep(page, 1000);
    }
    await step('10', 'query health keeps the target bar', async () => {
      if (!a || !b) { record('10', 'query health keeps the target bar', 'SKIPPED', { reason: 'no two creatures' }); return; }
      // The other one first, so the second select is a new selection and asks the server for A's health.
      // The trace wraps the page's own functions, so only the run that is after the trace has it.
      if (only === 'health') await ev(page, TRACE_START);
      const framesFrom = link.frames.length;
      const asked: Array<{ t: number; what: string }> = [];
      await ev(page, `window.acDebug.select(${b})`);
      await sleep(page, 700);
      await ev(page, `window.acDebug.select(${a})`);
      await sleep(page, 1000);
      const m0 = link.messages.length;
      await sleep(page, 12_000);
      const before = { selected: link.healthUpdates(a, m0), queried: link.healthUpdates(b, m0) };
      const own = link.frames.length;
      const queries: Array<{ ok: boolean; status: number | null }> = [];
      const m1 = link.messages.length;
      for (let i = 0; i < 3; i++) {
        const id = 200 + (round10 - 1) * 10 + i;
        asked.push({ t: await ev<number>(page, 'performance.now()'), what: `Rynth asks the health of B (action ${id})` });
        await link.send((f) => f.sendAction(control ? A.unknown : A.health, payload(['u32', b]), id));
        await sleep(page, 1600);
        const r = oneResult(link.results(), id, 0);
        queries.push({ ok: r.ok, status: r.status });
      }
      const queriedSinceFirstQuery = link.healthUpdates(b, m1);
      const m2 = link.messages.length;
      await sleep(page, 12_000);
      const after = { selected: link.healthUpdates(a, m2), queried: link.healthUpdates(b, m2) };
      const selected = await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0');
      // The player's own swing at the selected creature: does its health still reach the client?
      const m3 = link.messages.length;
      await ev(page, `window.acDebug.attack(${a})`);
      await sleep(page, 7000);
      const afterHit = { selected: link.healthUpdates(a, m3), queried: link.healthUpdates(b, m3) };
      await ev(page, 'window.acDebug.cancelAttack()');
      await ev(page, "window.acDebug.combatMode('peace')");
      const seen = await ev<Array<{ t: number; what: string }>>(page, TRACE_STOP);
      const who = (g: number): string => (g === a ? 'A' : g === b ? 'B' : g === 0 ? 'nothing' : 'another object');
      const named = (what: string): string => what.replace(/#(\d+)/g, (_, g) => who(Number(g)));
      const t0 = asked[0]?.t ?? 0;
      const at = (t: number): number => Math.round(t - t0);
      // Every change of the client's selection with who made it, and every health query the client sent, kept for each round.
      const selectionChanges = seen.filter((e) => /^(bar|target) /.test(e.what)).map((e) => `${at(e.t)} ms ${named(e.what)}`);
      const clientHealthQueries = seen.filter((e) => e.what.startsWith('query ')).map((e) => `${at(e.t)} ms ${named(e.what)}`);
      const trace = [...asked, ...seen.map((e) => ({ t: e.t, what: named(e.what) })),
        ...link.frames.slice(framesFrom).flatMap((f) => {
          if (f.r.type === 0x06) return [{ t: f.t, what: `client reports an own action ${hex(f.r.id!)}` }];
          if (f.r.type === 0x0c) return [{ t: f.t, what: `client answers action ${f.r.id} status ${f.r.status}` }];
          const of = f.r.type === 0x02 ? readServerMessage(f.r.body).healthOf : undefined;
          return of === a || of === b ? [{ t: f.t, what: `server sends the health of ${who(of!)}` }] : [];
        })].sort((x, y) => x.t - y.t).map((e) => `${at(e.t)} ms ${e.what}`);
      if (selected !== a) log(`step 10 lost the target:\n${trace.join('\n')}`);
      record('10', `query health keeps the target bar${only === 'health' ? ` (round ${round10})` : ''}`, queryHealthVerdict({ queries, before, queriedSinceFirstQuery, selectedAfter: after.selected, stillSelected: selected === a }), {
        control, selectionChanges, clientHealthQueries, selectedCreature: a, queriedCreature: b, stillSelected: selected === a, selectedAtEnd: selected,
        selectedCreatureStillSeen: (await objects(page)).some((o) => o.guid === a), queries, healthUpdatesIn12sBefore: before,
        queriedHealthUpdatesSinceTheFirstQuery: queriedSinceFirstQuery, healthUpdatesIn12sAfter: after, healthUpdatesAfterPlayerHitsSelected: afterHit,
        playerActionsFromTheQueriesOn: link.ownActions(own).map(hex),
      });
      await sleep(page, 2000);
    });
    if (only === 'health') for (const guid of [a, b]) await removeDummy(page, guid);
    }

    const cursor = (): Promise<string> => ev(page, 'String(window.acDebug.cursorState().name)');
    const target = (): Promise<number> => ev(page, '(window.acDebug.getTarget() ?? 0) >>> 0');
    let kitGuid = 0;
    let armedBy = 'a double-click on its cell';
    const arm = async (): Promise<void> => {
      const cell = page.locator(`[data-inv-guid="${kitGuid}"]`).first();
      if (!(await cell.isVisible())) await ev(page, 'window.__ac.gameUI.toggleInventory()');
      await sleep(page, 1500);
      if (await cell.isVisible()) await cell.dblclick({ timeout: 5000 });
      else {
        armedBy = 'the call its double-click makes';
        await ev(page, `window.__ac.gameUI.dragCallbacks.onUseObject(${kitGuid})`);
      }
      await page.mouse.move(700, 300);
      await sleep(page, 1200);
    };

    await step('11', 'a Rynth selection leaves an armed use-on item alone', async () => {
      if (!a || !b) { record('11', 'a Rynth selection leaves an armed use-on item alone', 'SKIPPED', { reason: 'no two creatures' }); return; }
      await goTo(page, FIELD);
      kitGuid = (await createItem(page, HEALING_KIT)).guid;
      // Already in melee, so the attack below changes no combat mode.
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 2]), 250));
      await sleep(page, 2500);
      const idle = await cursor();
      await arm();
      const armed = await cursor();
      const targetBefore = await target();
      let used = useWithTargetLines;
      if (!control) await link.send((f) => f.select(b));
      await sleep(page, 1200);
      const targetAfter = await target();
      await link.send((f) => f.sendAction(A.melee, payload(['u32', a], ['u32', 2], ['f32', 0.5]), 251));
      await sleep(page, 3500);
      const afterRynth = await cursor();
      const usesDuringRynth = useWithTargetLines - used;
      const attackAccepted = oneResult(link.results(), 251, 0).ok;
      await link.send((f) => f.sendAction(A.cancel, new Uint8Array(0), 252));
      await sleep(page, 1000);
      // Still armed: the player's own pick spends it.
      used = useWithTargetLines;
      await ev(page, `window.acDebug.select(${b})`);
      await sleep(page, 1500);
      const spentByPlayer = useWithTargetLines - used;
      record('11', 'a Rynth selection leaves an armed use-on item alone', armedKeptVerdict({
        cursor: { idle, armed, afterRynth }, picked: b, targetBefore, targetAfter, usesDuringRynth, attackAccepted, spentByPlayer,
      }), {
        control, armedBy, cursor: { idle, armed, afterRynth }, selectedByRynth: targetAfter === b, targetWasAlreadyThat: targetBefore === b,
        useWithTargetDuringRynth: usesDuringRynth, attackAccepted, spentByThePlayersOwnPick: spentByPlayer,
      });
    });

    await step('11b', 'a Rynth combat mode change leaves the kit armed with Auto Target on', async () => {
      const name = 'a Rynth combat mode change leaves the kit armed with Auto Target on';
      if (!a || !b || !kitGuid) { record('11b', name, 'SKIPPED', { reason: 'no creatures or kit' }); return; }
      autoTargetWas = await ev<boolean>(page, '!!window.__ac.gameUI.optionsSettings.autoTarget');
      await ev(page, 'window.__ac.gameUI.optionsSettings.autoTarget = true');
      // No target: Auto Target picks one when melee mode comes, which is what used to spend the item.
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 1]), 253));
      await sleep(page, 2500);
      const idle = await cursor();
      await arm();
      const armed = await cursor();
      const targetBefore = await target();
      let used = useWithTargetLines;
      await link.send((f) => f.sendAction(A.mode, payload(['u32', 2]), 254));
      await sleep(page, 3500);
      const after = await cursor();
      const targetAfter = await target();
      const uses = useWithTargetLines - used;
      const accepted = oneResult(link.results(), 253, 0).ok && oneResult(link.results(), 254, 0).ok;
      used = useWithTargetLines;
      await ev(page, `window.acDebug.select(${targetAfter === a ? b : a})`);
      await sleep(page, 1500);
      const spentByPlayer = useWithTargetLines - used;
      const autoTargetActed = targetAfter !== targetBefore && spawned.has(targetAfter);
      record('11b', name, verdictOf(armed !== idle && autoTargetActed && after === armed && uses === 0 && accepted && spentByPlayer > 0), {
        cursor: { idle, armed, after }, autoTargetPickedACreature: autoTargetActed, useWithTargetDuringRynth: uses, bothChangesAccepted: accepted,
        spentByThePlayersOwnPick: spentByPlayer,
      });
      await ev(page, `window.__ac.gameUI.optionsSettings.autoTarget = ${autoTargetWas}`);
      await page.keyboard.press('Escape');
      await ev(page, 'window.__ac.gameUI.toggleInventory()');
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

    await step('13', 'attack key held, the window loses focus, Rynth attacks', async () => {
      await goTo(page, FIELD);
      await ev(page, "window.acDebug.combatMode('peace')");
      await sleep(page, 1500);
      const foe = await create(page, DUMMY_A);
      await ev(page, "window.acDebug.combatMode('melee')");
      await sleep(page, 2500);
      await ev(page, `window.acDebug.select(${foe})`);
      await sleep(page, 700);
      // Only a blur the browser itself raises counts, never one a script dispatches.
      await ev(page, "(() => { window.__rlBlurs = 0; addEventListener('blur', (e) => { if (e.isTrusted) window.__rlBlurs++; }); })()");
      const ask = async (id: number, waitMs: number) => {
        await link.send((f) => f.sendAction(A.melee, payload(['u32', foe], ['u32', 2], ['f32', 0.5]), id));
        await sleep(page, waitMs);
        return oneResult(link.results(), id, 0);
      };
      await page.keyboard.down('End');
      let blurBy = 'another window brought to the front';
      let held, after;
      let blurs = 0;
      let swingsBeforeRynth = 0;
      let swingsByRynth = 0;
      const cdp = await page.context().newCDPSession(page);
      let other = '';
      try {
        await sleep(page, 700);
        // Control: with the key held Rynth's attack is refused busy, so the key really is held.
        held = await ask(350, 1500);
        const beforeBlur = swings.length;
        try {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
          other = (await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, width: 320, height: 240 })).targetId;
          await cdp.send('Target.activateTarget', { targetId: other });
          await sleep(page, 1500);
        } catch (e) { log(`no other window: ${clean(e)}`); }
        blurs = await ev<number>(page, 'window.__rlBlurs');
        if (!blurs) {
          // The browser kept the page focused: focus moved into a frame takes it from the window, and the key's release with it.
          blurBy = 'focus moved into a frame';
          await ev(page, "(() => { const f = document.createElement('iframe'); f.id = 'rl-blur'; document.body.appendChild(f); f.focus(); })()");
          await sleep(page, 1000);
          blurs = await ev<number>(page, 'window.__rlBlurs');
        }
        swingsBeforeRynth = swings.length - beforeBlur;
        const from = swings.length;
        after = await ask(351, 500);
        await until(page, () => swings.length >= from + 2, 12_000);
        swingsByRynth = swings.length - from;
      } finally {
        await ev(page, "document.getElementById('rl-blur')?.remove()").catch(() => {});
        if (other) await cdp.send('Target.closeTarget', { targetId: other }).catch(() => {});
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await cdp.detach().catch(() => {});
        await page.bringToFront().catch(() => {});
        await page.keyboard.up('End').catch(() => {});
      }
      record('13', 'attack key held, the window loses focus, Rynth attacks', verdictOf(blurs > 0 && held.status === 1 && swingsBeforeRynth === 0 && after.ok && swingsByRynth > 0), {
        blurEventsSeen: blurs, blurBy, resultWithKeyHeld: held.status, swingsBetweenBlurAndRynth: swingsBeforeRynth, resultAfterBlur: after.status, swingsByRynth,
      });
      await ev(page, 'window.acDebug.cancelAttack()');
      await ev(page, "window.acDebug.combatMode('peace')");
    });

    /** A melee swing from peace, asked by Rynth, until the server is repeating it. */
    const rynthSwings = async (on: Link, id: number, heading = 0): Promise<{ target: number; repeating: boolean }> => {
      await goTo(page, FIELD);
      await ev(page, "window.acDebug.combatMode('peace')");
      await on.send((f) => f.face(heading));
      await sleep(page, 2500);
      const target = await create(page, DUMMY_A);
      await sleep(page, 1000);
      const from = swings.length;
      await on.send((f) => f.sendAction(A.melee, payload(['u32', target], ['u32', 2], ['f32', 0.5]), id));
      return { target, repeating: await until(page, () => swings.length >= from + 2, 15_000) };
    };
    /** Closes the link; after a swing already on its way, what is still swung and where the character looks. */
    const afterClose = async (on: Link): Promise<{ swings: number; headings: number[] }> => {
      await on.close();
      await sleep(page, 1500);
      const from = swings.length;
      const headings = [(await view(page)).yaw];
      for (let i = 0; i < 4; i++) { await sleep(page, 2000); headings.push((await view(page)).yaw); }
      return { swings: swings.length - from, headings: headings.map((y) => round(y, 2)) };
    };

    await step('8', 'closing the link stops a swing Rynth started', async () => {
      const { repeating } = await rynthSwings(link, 301);
      const after = await afterClose(link);
      const still = after.headings.every((h) => Math.abs(h - after.headings[0]) < 0.02);
      record('8', 'closing the link stops a swing Rynth started', verdictOf(repeating && after.swings === 0 && still), {
        repeatingBeforeClose: repeating, attackAccepted: oneResult(link.results(), 301, 0).ok, swingsAfterClose: after.swings, headingsAfterClose: after.headings,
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

    await step('8c', 'the player\'s own attack goes on after the close', async () => {
      await logOut(page);
      const third = await connectAtSelect(page, true);
      await until(page, async () => (await third.state()) === 'linked', 10_000);
      await enterAgain(page);
      // Rynth swings at a creature to the west; the player then attacks the one standing east (b).
      if (!b) { record('8c', 'the player\'s own attack goes on after the close', 'SKIPPED', { reason: 'no second creature' }); return; }
      const { repeating } = await rynthSwings(third, 401, 270);
      const yawWithRynth = (await view(page)).yaw;
      // The player takes the fight over with the attack key (End: medium).
      await ev(page, `window.acDebug.select(${b})`);
      await sleep(page, 500);
      const sent = attackTargets.length;
      await page.keyboard.press('End');
      await sleep(page, 5000);
      const keyTargets = attackTargets.slice(sent);
      const after = await afterClose(third);
      const turnedFromRynths = after.headings.map((y) => round(angleDiff((y * 180) / Math.PI, (yawWithRynth * 180) / Math.PI), 0));
      record('8c', 'the player\'s own attack goes on after the close', verdictOf(repeating && after.swings > 0 && keyTargets.length > 0
        && keyTargets.every((t) => t === b) && turnedFromRynths.every((d) => d > 90)), {
        repeatingBeforeKey: repeating, attacksSentAfterTheKey: keyTargets.length, allAtThePlayersCreature: keyTargets.every((t) => t === b),
        swingsAfterClose: after.swings, degreesFromRynthsHeadingAfterClose: turnedFromRynths,
      });
      await ev(page, 'window.acDebug.cancelAttack()');
      await ev(page, "window.acDebug.combatMode('peace')");
    });

    record('T', 'Thread entry', 'SKIPPED', { reason: 'needs a Thread entry (a personal dungeon); not a single command this run makes' });
  };
  const rig = (e: unknown): void => {
    rigFault = true;
    console.error(`[rl-check] rig fault: ${scrub(String((e as Error)?.stack ?? e)).slice(0, 900)}`);
  };
  try {
    if (only !== 'ws') {
      try { await core(); } catch (e) { rig(e); }
      await finishCleanup();
    }
    if (only !== 'core' && only !== 'health' && !aborting) {
      if (existsSync(resolve(REPO, 'packages/renderer/src/dreamweave/rynthlink/connector.ts'))) await connectionSteps(page, pageUrl);
      else record('12', 'the real connection', 'SKIPPED', { reason: 'this build has no connector' });
    }
  } catch (e) {
    rig(e);
  } finally {
    await removeSetting();
    writeReport();
    await browser.close().catch(() => {});
  }
  const code = exitCode(steps, rigFault);
  log(`exit ${code}, ${steps.filter((x) => x.verdict === 'SKIPPED').length} step(s) skipped, ${steps.filter((x) => x.verdict === 'FAIL').length} failed`);
  return code;
}

process.exit(await main());

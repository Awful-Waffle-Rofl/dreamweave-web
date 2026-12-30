/**
 * The live check of RynthLink with the real Rynth. Unlike tools/rynthlink-live.ts, nothing here plays Rynth: the script
 * named by `--real` runs Rynth and its browser bridge, and the page's own connector links to it. No test hook and no
 * scripted frames. Every verdict comes from what the page shows and what the server sends, never from Rynth's word.
 * Rynth is a third-party program: DreamWeave does not ship it, and the script is not in this repository. Whoever runs
 * the check provides it for their own copy; its contract is in docs/agent-play.md.
 *
 *   node --import tsx tools/rynthlink-real.ts --real <script> [--commands <json>] [--only R3,R4]
 *
 * The script is started with `--origin <page origin>`, prints `READY ...` when a page can connect, stays in the
 * foreground and stops everything on SIGTERM. It wipes `suite/` beside it at every start, so the monster rules, the
 * loot profile, the settings profile and the walk route are written there after READY and before the character enters.
 * What is typed to drive RynthAi is in tools/lib/rynthlink-real-lib.ts (DEFAULT_COMMANDS); `--commands <json>` replaces
 * any of it. The script is never given `--record`.
 *
 * Runs only through the sim queue, on the machine the script may run on, behind tools/acgl2-live-twin.sh, against a
 * local server only. It puts the character in god mode, where it stays. R11 needs an Admin account (`@dd give`).
 * The dev server must be started with ACJS_AGENT_TEST_BUILD=1: until RynthLink is released it is compiled in only there.
 * `--leftovers <guid,guid>` names items an earlier, cut-short run left in the pack, to be deleted with this run's own.
 * `--windows` asks the page for Rynth's own windows, which players do not have yet, and runs step U on them and step M
 * on Rynth's route in the world; it needs a rynth-host with RynthCore PR 7.
 * `--only standing` records how RynthAi treats creatures that stood before it started (about 5 minutes).
 * Step W (the server switch) needs an Admin account and a server with `web_rynth_enabled`; it is skipped, and said so,
 * where the server does not answer for it. `--others-ok` runs it with other characters in the world.
 * `--second-admin <account>` (password: RL_SECOND_PASSWORD, else the queue's AC_PASSWORD_2 where it granted that
 * account as the second, else the account name) opens a second session with another
 * Admin account on the same server: a way to put the switch back that does not go through the tested page, and what
 * W4 needs. Before the switch is first changed a marker file is written (tools/lib/rynthlink-restore-lib.ts) and the
 * restore command printed; while it exists, every start of this tool and of rynthlink-live.ts restores first.
 * `--cleanup-only` does only that, and deletes the creatures named with `--creatures <guid,guid>` (`createdCreatures` in an
 * earlier report) where they are near the field; Rynth is not started.
 * The job budget must be well over `--max-minutes` (default 40): past it no further step starts and the run cleans up
 * in its own time. A signal leaves only the sender's grace (the queue's is 30 s), so then cleanup is cut to what
 * matters most and the rest is reported as left.
 *
 * Writes verification/rynthlink/real-report.json: counts and ids, never chat text. Exit 0: nothing failed. 1: a step or
 * the cleanup failed. 2: rig fault.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { AT_CHAR_SELECT_JS, OPEN_CHARGEN_IF_EMPTY_JS, PRESS_CHARSEL_ENTER_JS, REPO, createCharacterIfNeeded, enterWorld, gameUrl, inWorld, isTrue, redactSecrets, sessionArgs, waitForCharSelect } from './lib/game-session.ts';
import { assertLocalTarget, sessionEventKind } from './lib/perf-measure-lib.ts';
import { assertLocalCrowdPage, assertLocalCrowdTarget } from './lib/crowd-spawn.ts';
import { ensureRequiredState, formatStateResult, parseRequirements } from './lib/required-state.ts';
import { RynthProcess, portFree } from './lib/rynth-process.ts';
import {
  allowLocalNetwork, answered, autoPressed, autoRunHook, carried, chat as sendChat, chatCount, ev, iconStatus, objects, sleep, until, worn, zone,
} from './lib/rynthlink-page.ts';
import { cleanupVerdict, exitCode, pickCreated, round, takeSignals, verdictOf, withoutSecrets, type StepResult } from './lib/rynthlink-live-lib.ts';
import {
  DEFAULT_COMMANDS, activity, buffVerdict, commandsVerdict, deleteTypes, fightVerdict, hasManaStone, isOwnKill, killedVerdict, linkVerdict,
  longestStill, lootVerdict, metres, optionAnswer, RYNTH_LIMITS, sweepVerdict, countRynthFrame, createFrameSplitter, peakPerSecond, packCleanup, parseCommands, parseMyLoc, parseRynthSees, quiet, reachedInOrder, refusesVerdict, routeVerdict, rulesRead, settingsPath, soakVerdict, stopVerdict, suiteFiles, takenFromCorpses, threadVerdict, type RynthCommands, type Sample,
} from './lib/rynthlink-real-lib.ts';
import {
  atSelectVerdict, findPolicyMessages, freshPageVerdict, offVerdict, onAgainVerdict, othersRefusal, sameServer, stillOffVerdict, SWITCH_KEY,
  parseChange, switchRefusal, switchUnavailable, SWITCH_LINES, wOnlyNotGreen, ALONE_WAIT_MS, untilAlone, flipInAFight, offStop,
} from './lib/rynthlink-switch-lib.ts';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.ts';
import { clearMarker, flipAway, LEFT_OFF_BANNER, markerPath, recoverMarker, recoverThenOpen, restoreByRoutes, secondPassword, serialized, startCheck, switchRoutes, takeCrashes } from './lib/rynthlink-restore-lib.ts';
import { ask, fetchSwitch, pageOps, population, readServer, serverHere, WORLD_SCRIPT } from './lib/rynthlink-switch-page.ts';
import { copiedObjects, firstBack, OBJECT_CREATED, OBJECT_DELETED, onSpot, PLAYER_TELEPORT, treeState, AIMED_ACTIONS, jumpsSinceMade, standingAttack, standingVerdict, stoodThroughSwitchVerdict, type Aim, type Copied } from './lib/rynthlink-run-lib.ts';
import { lookAtWindows, UI, windowsVerdict, type WindowsEar } from './lib/rynthlink-windows-lib.ts';
import { lookAtRoute, routeDrawnVerdict, routeEar, type RouteEar } from './lib/rynthlink-route-lib.ts';
import { accountOf } from './lib/account-lock.ts';
import { queueCharacterName } from './lib/queue-context.ts';

const PORT = 9191;
const SETTING = 'dw.rynthLink';
const OUT = resolve(REPO, 'verification/rynthlink');
/** The open field of the other tool, and its local position. */
const FIELD = '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0';
const FIELD_CELL = 0xaab10027;
/** R7: four points 10 m apart, the last 20 m from the start. The commands file's route lines must walk these. */
const ROUTE_POINTS = [{ x: 106, y: 144 }, { x: 106, y: 154 }, { x: 96, y: 154 }, { x: 96, y: 164 }];
/** A level 4 creature that leaves loot. */
const FOE = { wcid: 5595, name: 'Drudge Skulker' };
const CORPSE = `Corpse of ${FOE.name}`;
/** A practice dummy: it stands still, never fights back and does not die. R6 and R8 attack it. */
const DUMMY = { wcid: 1000300, name: 'Ironhide Target Drudge' };
const GEAR = [{ wcid: 352, name: 'Short Sword', type: 'MeleeWeapon', wield: true }, { wcid: 2472, name: 'Wand', type: 'Caster', wield: false }];
const HOME = { cell: FIELD_CELL, x: 96, y: 144 };
/** Where the soak's drift has been: the field, and the cells north of it in the next landblock. */
const SWEEP = [FIELD, '@teleloc 0xAAB20021 [96 12 126] 1 0 0 0', '@teleloc 0xAAB2000C [36 84 126] 1 0 0 0', '@teleloc 0xAAB2000F [36 156 126] 1 0 0 0'];
const ITEMS_FILL = '/ra items fill';
/** Twenty metres south of the field: the dummies are out of a swing's reach from here. */
const AWAY = '@teleloc 0xAAB10026 [96 124 126] 1 0 0 0';
/** Records the body's place in its landblock ten times a second: the frame the route is written in (MovementSync.frameOf). */
const SAMPLE_PATH = `(() => { window.__rlPath = []; clearInterval(window.__rlPathTimer); window.__rlPathTimer = setInterval(() => {
  const c = window.acDebug.collisionState(); window.__rlPath.push({ x: c.x - Math.floor(c.x / 192) * 192, y: c.z - Math.floor(c.z / 192) * 192 }); }, 100); })()`;
const LINE = {
  connected: RYNTH_COPY.connected,
  lost: RYNTH_COPY.closed,
  blocked: RYNTH_COPY.autoPlayBlocked,
  thread: RYNTH_COPY.thread,
  serverOff: SWITCH_LINES.off,
  serverOnAgain: SWITCH_LINES.onAgain,
  compsOff: 'You can now cast spells without components.',
  compsOn: 'You can no longer cast spells without components.',
};

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const script = arg('--real');
const only = arg('--only')?.split(',');
const maxMinutes = Number(arg('--max-minutes') ?? 40);
/** Only remove what earlier runs left (with --leftovers) and their creatures near the field: Rynth is not started. */
const cleanupOnly = process.argv.includes('--cleanup-only');
/** Step U: the page shows Rynth's own windows. */
const withWindows = process.argv.includes('--windows');
/** W: run although other characters are in the world. */
const othersOk = process.argv.includes('--others-ok');
/** A second Admin account: its session puts the switch back if this page cannot, and flips it in W4. */
const secondName = arg('--second-admin');
let second: Page | null = null;
/** Outlives the run: see tools/lib/rynthlink-restore-lib.ts. */
const MARKER = markerPath();
const flips = serialized();
/** Set by a signal or a crash: the sender kills after its grace, so restore and cleanup end by then. */
let hurriedBy = Infinity;
/** What the game connection has carried of the switch's messages, and the zone's, which shows the reading works. */
const policySeen = { subscribes: 0, zoneAnswers: 0, policyAnswers: 0 };
/** Every frame of the Rynth link by type, for what went to Rynth before a close. */
const rynthFrames: Array<{ fromPage: boolean; type: number; act?: number }> = [];
/** The frames of Rynth's own windows, the textures without their pixels. */
const windowFrames: WindowsEar[] = [];
/** DRAW3D and CAMERA, without their bodies. */
const routeFrames: RouteEar[] = [];
const WINDOW_FRAMES: readonly number[] = Object.values(UI);
/** The objects the client told Rynth of and took back. */
const copied: Copied[] = [];
/** The targets of the swings Rynth asked for, and for each hit the target last asked for. */
const aims: Aim[] = [];
const struck: Aim[] = [];
const hexId = (n: number): string => `0x${n.toString(16)}`;
const aimedSince = (t: number): string[] => [...new Set(aims.filter((a) => a.t >= t).map((a) => hexId(a.target)))];
/** Lines said again beside the exit line. */
const notices: string[] = [];
/** The tree this run ran and the server it ran against: in every report. */
const run = { ...treeState((args) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8' })), serverBuild: null as string | null, serverStarted: null as string | null };
/** The switch's value before W changed it; null while there is nothing to restore. */
let switchOriginal: boolean | null = null;
let switchNotRun = '';
let switchLeftOff = false;
let restoring: Promise<void> | null = null;
/** Puts the switch back and reads it back, by each route in turn. Safe to call again. */
const restoreSwitch = (page: Page, pageUrl: string): Promise<void> => restoring ??= restoreOnce(page, pageUrl).finally(() => { restoring = null; });
async function restoreOnce(page: Page, pageUrl: string): Promise<void> {
  if (switchOriginal === null) return;
  const original = switchOriginal;
  await flips.idle(5000);
  const { via, tried } = await restoreByRoutes(original, switchRoutes(original, pageOps(page, pageUrl, second)), { say: log, path: MARKER, deadline: () => hurriedBy });
  if (via) {
    switchOriginal = null;
    switchLeftOff = false;
    clearMarker(MARKER);
    record('WR', 'the server switch is restored and read back', 'PASS', { via, tried });
    return;
  }
  switchLeftOff = true;
  log(LEFT_OFF_BANNER(original, MARKER));
  record('WR', 'the server switch is restored and read back', 'FAIL', { wanted: original, tried });
}
/**
 * The second Admin session, kept in the world so that it can act at once. It counts as the same server only when the
 * first session sees the population rise by it.
 */
async function openSecond(first: Page, name: string, rearm: () => void): Promise<Awaited<ReturnType<typeof enterWorld>> | null> {
  if (process.env.AC_URL) throw new Error('--second-admin builds the second URL from the account name, so it cannot be used with AC_URL');
  const url = gameUrl({ autoenter: false, params: [['fastboot', '0']], env: { ...process.env, AC_ACCOUNT: name, AC_PASSWORD: secondPassword(process.env, name) } });
  assertLocalTarget('rl-real', url);
  assertLocalCrowdTarget(url);
  const before = await population(first);
  const create = createCharacterIfNeeded(queueCharacterName(name));
  let pressed = false;
  let armed = false;
  const other = await enterWorld({
    ...sessionArgs(), url, reloadEveryMs: 0, timeoutMs: 180_000, pollMs: 500,
    onPoll: async (p) => {
      // The new browser has added the library's handlers by now: ours go on again, during the login already.
      if (!armed) { rearm(); armed = true; }
      await create(p);
      if (pressed || !(await isTrue(p, AT_CHAR_SELECT_JS))) return;
      // With autoenter off, an account with no character stays on an empty list.
      if (await isTrue(p, OPEN_CHARGEN_IF_EMPTY_JS)) return;
      pressed = !!(await ev(p, PRESS_CHARSEL_ENTER_JS));
    },
  });
  await assertLocalCrowdPage(other.page);
  await sleep(first, 2000);
  const same = sameServer(before, await population(first));
  // The control for the Admin check below: the same question on the first session, which step W needs to be Admin.
  const firstAnswered = (await fetchSwitch(first)) !== null;
  const admin = same && (await fetchSwitch(other.page)) !== null;
  record('WA', 'the second Admin session, on the same server', !same ? 'FAIL' : admin ? 'PASS' : 'SKIPPED',
    { sameServer: same, firstAnswered, admin, ...(same && !admin ? { reason: 'no answer to @fetchbool: not an Admin account, so it is closed and not used' } : {}) });
  if (same && admin) return other;
  await other.browser.close().catch(() => {});
  return null;
}

/** With --cleanup-only: first make one creature and one pack item, and name both as an earlier run's leftovers. */
const plant = process.argv.includes('--plant');
/** Guids of creatures an earlier run made (`createdCreatures` in its report): what --cleanup-only may delete. */
const namedCreatures = (arg('--creatures') ?? '').split(',').map(Number).filter((g) => Number.isInteger(g) && g > 0);
/** Guids of items an earlier run left in this character's pack: cleanup treats them as this run's. */
const leftovers = (arg('--leftovers') ?? '').split(',').map(Number).filter((g) => Number.isInteger(g) && g > 0);
const wanted = (id: string): boolean => !only || only.includes(id);
let runDeadline = Infinity;

const steps: StepResult[] = [];
const log = (line: string): void => console.log(`[rl-real] ${line}`);
const scrub = (text: string): string => withoutSecrets(redactSecrets(text));
const clean = (e: unknown): string => scrub(String((e as Error)?.message ?? e)).split('\n')[0].slice(0, 300);
function record(id: string, name: string, verdict: StepResult['verdict'], evidence: Record<string, unknown>): void {
  steps.push({ id, name, verdict, evidence });
  log(`${verdict} ${id} ${name} ${JSON.stringify(evidence)}`);
}

// -- what the page saw -------------------------------------------------------------------------------------------------

/** Attacks the server started, errors the page threw, logins completed. */
let attacks = 0;
let hits = 0;
let pageErrors = 0;
let logins = 0;
/** The world name the server sent; RynthAi keeps its per-character files under it. */
let worldName = 'WaffleHouse';
/** ViewContents from the server: container guid to the guids in it. */
const viewed = new Map<number, number[]>();
/** What the page sent to the game server while a step is listening. */
let sentFrames: Buffer[] | null = null;

/** Installed before the page loads: the page's own sockets to the Rynth bridge, to read their state and waiting bytes. */
const WATCH_SOCKETS = `(() => { const Real = window.WebSocket; window.__rlSockets = [];
  window.WebSocket = class extends Real { constructor(url, protocols) { super(url, protocols); if (String(url).includes(':${PORT}')) { window.__rlSockets.push(this); this.__rl = { openedAt: 0, closedAt: 0 };
    this.addEventListener('open', () => { this.__rl.openedAt = performance.now(); }); this.addEventListener('close', () => { this.__rl.closedAt = performance.now(); }); } } };
  // Every Rynth line as it is added to the chat, so that one that was shown and then removed can be told from one never added.
  window.__rlChat = [];
  new MutationObserver((records) => { for (const r of records) for (const n of r.addedNodes) {
    if (r.target.id === 'chat-messages' && (n.textContent || '').includes('Rynth')) window.__rlChat.push({ text: n.textContent, node: n, log: r.target,
      at: Math.round(performance.now()), linesThen: r.target.children.length, inWorld: !!(window.acDebug && window.acDebug.collisionState && window.acDebug.collisionState()?.x > 0) }); } })
    .observe(document, { childList: true, subtree: true }); })()`;

const rynthCounts: Array<{ t: number; kind: string; n: number }> = [];
/** Every frame read from the link, counted or not: none at all means nothing was measured. */
let rynthFramesSeen = 0;
/** The same, apart: from Rynth to the page, and from the page to Rynth. */
const framesByDirection = [0, 0];
/** The highest rate of each limited thing since `from` (an index into the counts), beside the limits. */
async function ratesSince(page: Page, from: number, directions: readonly number[]): Promise<Record<string, unknown>> {
  const of = (kind: string) => rynthCounts.slice(from).filter((c) => c.kind === kind);
  return {
    peakPerSecond: { actions: peakPerSecond(of('actions')), keyPressesAtMost: peakPerSecond(of('keyPresses')), printLines: peakPerSecond(of('printLines')), stops: peakPerSecond(of('stops')) },
    limits: RYNTH_LIMITS, actionsAnsweredBusy: of('busyAnswers').length, printCutLines: await chatCount(page, 'Rynth printed more than is shown here'),
    framesFromRynth: framesByDirection[0] - directions[0], framesToRynth: framesByDirection[1] - directions[1],
    // Both: a side that cannot be read must not pass for measured.
    measured: framesByDirection.every((n, i) => n > directions[i]),
  };
}
/** The client's own console lines about a Use: what it sent, what it kept back and why, and what the server answered. */
const useLines: Array<{ at: number; line: string }> = [];
const USE_LINE = /\[AC\] (Use (refused|suppressed)|UseDone: |ACE: Sent Use |ACE: Sent .*ChangeCombatMode)|\[WeenieError\] /;
let lastAttackDoneAt = 0;
function listen(page: Page): void {
  page.on('console', (m) => {
    const text = m.text();
    // ACE ends a swing inside a repeat with a plain AttackDone. It sends ActionCancelled when an attack ends, after a
    // killing swing as after a refusal. `attacks` takes all of them ("nothing happens"), `hits` the plain ones ("it
    // fights"); a kill in one swing shows as a corpse that names the character.
    if (/\[AttackDone\] /.test(text)) { attacks++; lastAttackDoneAt = Date.now(); }
    if (USE_LINE.test(text) || /\[(AttackDone|CommenceAttack)\]/.test(text)) useLines.push({ at: Date.now(), line: clean(text).slice(0, 220) });
    if (/\[AttackDone\] errorType=0x0\b/.test(text)) { hits++; struck.push({ t: Date.now(), target: aims.at(-1)?.target ?? 0 }); }
    const server = /\[AC\] ServerName .{1,3} world="([^"\\/]+)"/.exec(text);
    if (server && !server[1].includes('..')) worldName = server[1];
    const view = /\[AC\] ViewContents: container=0x([0-9a-f]+) \d+ items: \[(.*)\]/i.exec(text);
    if (view) viewed.set(parseInt(view[1], 16) >>> 0, [...view[2].matchAll(/0x([0-9a-f]+)/gi)].map((g) => parseInt(g[1], 16) >>> 0));
    if (sessionEventKind(text) === 'login-complete') logins++;
  });
  page.on('pageerror', (e) => { pageErrors++; log(`page error: ${clean(e)}`); });
  page.on('websocket', (ws) => {
    if (ws.url().includes(`:${PORT}`)) {
      // Counts only: no frame and no text is kept. Each direction is its own stream, and each socket starts it afresh.
      const streams = [createFrameSplitter(), createFrameSplitter()];
      const count = (fromPage: boolean, payload: string | Buffer): void => {
        for (const frame of streams[fromPage ? 1 : 0](Buffer.from(payload))) {
          rynthFramesSeen++;
          framesByDirection[fromPage ? 1 : 0]++;
          if (WINDOW_FRAMES.includes(frame.type)) windowFrames.push({ fromPage, type: frame.type, body: frame.type === UI.texture ? frame.body.slice(0, 13) : frame.body });
          // A long run draws thousands of pictures: only the newest keep their bytes.
          const old = windowFrames.at(-600);
          if (old?.type === UI.frame) old.body = old.body.slice(0, 0);
          const ofRoute = routeEar(fromPage, frame.type, frame.body);
          if (ofRoute) routeFrames.push(ofRoute);
          // What Rynth asks the client to do: the action's code, second in a tracked one.
          const actAt = !fromPage && frame.type === 0x82 ? 0 : !fromPage && frame.type === 0x84 ? 4 : -1;
          if (actAt >= 0 && frame.body.length >= actAt + 4) {
            const v = new DataView(frame.body.buffer, frame.body.byteOffset);
            const act = v.getUint32(actAt, true);
            if (AIMED_ACTIONS.includes(act) && frame.body.length >= actAt + 8) aims.push({ t: Date.now(), target: v.getUint32(actAt + 4, true) });
            rynthFrames.push({ fromPage, type: frame.type, act });
          } else rynthFrames.push({ fromPage, type: frame.type });
          if (fromPage && frame.type === 0x02 && frame.body.length >= 4) {
            const v = new DataView(frame.body.buffer, frame.body.byteOffset);
            const op = v.getUint32(0, true);
            if (op === OBJECT_CREATED || op === OBJECT_DELETED || op === PLAYER_TELEPORT) copied.push({ t: Date.now(), op, id: frame.body.length >= 8 ? v.getUint32(4, true) : 0 });
          }
          const c = countRynthFrame(fromPage, frame.type, frame.body);
          if (c) rynthCounts.push({ t: Date.now(), ...c });
        }
      };
      ws.on('framereceived', (f) => count(false, f.payload));
      ws.on('framesent', (f) => count(true, f.payload));
      return;
    }
    ws.on('framesent', (f) => {
      sentFrames?.push(Buffer.from(f.payload));
      for (const m of findPolicyMessages(Buffer.from(f.payload))) if (m.kind === 'subscribe') policySeen.subscribes++;
    });
    ws.on('framereceived', (f) => {
      for (const m of findPolicyMessages(Buffer.from(f.payload))) {
        if (m.kind === 'zone') policySeen.zoneAnswers++;
        if (m.kind === 'update') policySeen.policyAnswers++;
      }
    });
  });
}

const openSockets = (page: Page): Promise<number> => ev(page, '(window.__rlSockets ?? []).filter((s) => s.readyState === 1).length');
const waitingBytes = (page: Page): Promise<number> => ev(page, '(window.__rlSockets ?? []).filter((s) => s.readyState === 1).reduce((n, s) => n + s.bufferedAmount, 0)');
/** Where the page last told the server the character is. */
const position = async (page: Page): Promise<Sample> => {
  const f = await ev<{ cellId: number; x: number; y: number } | null>(page, 'window.__ac.movementSync?.lastSentFrame ?? null');
  return { t: Date.now(), cell: f?.cellId ?? 0, x: f?.x ?? 0, y: f?.y ?? 0, attacks, hits };
};
/** One sample a second for `ms`. */
async function watch(page: Page, ms: number): Promise<Sample[]> {
  const out = [await position(page)];
  const end = Date.now() + ms;
  while (Date.now() < end) { await sleep(page, 1000); out.push(await position(page)); }
  return out;
}
const enchantments = (page: Page): Promise<number[]> => ev(page, 'window.__ac.playerState.enchantments.getRegistryEntries().map((e) => e.spellId >>> 0)');
const mana = (page: Page): Promise<number> => ev(page, 'window.__ac.playerState.mana.current');
const pack = (page: Page): Promise<Array<{ guid: number; name: string; count: number }>> =>
  ev(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, name: String(i.name), count: Number(i.stackSize) || 1 }))');
const openContainer = (page: Page): Promise<number> => ev(page, '(window.__ac.gameUI.openContainerGuid ?? 0) >>> 0');
const nameOf = (page: Page, guid: number): Promise<string> => ev(page, `String(window.__ac.serverObjectManager?.getObject(${guid})?.name ?? '')`);
const chatLines = (page: Page): Promise<number> => ev(page, "document.querySelectorAll('#chat-messages > *').length");
/** Chat lines past `from`, the echo of `typed` left out. */
const newLines = (page: Page, from: number, typed: string): Promise<number> =>
  ev(page, `[...document.querySelectorAll('#chat-messages > *')].slice(${from}).filter((e) => !e.textContent.includes(${JSON.stringify(typed)})).length`);

/** Typed at the keyboard, as a player does. */
async function typeLine(page: Page, line: string): Promise<void> {
  if (aborted && line !== '/ra stop') throw new Error(`not typing: ${aborted}`);
  await page.keyboard.press('Enter');
  await sleep(page, 300);
  await page.keyboard.type(line, { delay: 20 });
  await page.keyboard.press('Enter');
  await sleep(page, 500);
}
const typeAll = async (page: Page, lines: readonly string[]): Promise<void> => { for (const line of lines) await typeLine(page, line); };

/** The attackable creatures within `radius` of the camera that are not players and not this run's. */
const otherHostiles = (page: Page, mine: ReadonlySet<number>, radius: number): Promise<number> => ev(page, `(() => {
  const c = window.__ac.cameraController.position; const mine = new Set(${JSON.stringify([...mine])});
  return window.acDebug.getObjects().filter((o) => (o.type & 0x10) && (o.objectDescFlags & 0x10) && (o.guid >>> 28) !== 5
    && !mine.has(o.guid >>> 0) && !String(o.name).startsWith('Corpse of ') && o.pos && Math.hypot(o.pos.x - c.x, o.pos.z - c.z) <= ${radius}).length; })()`);

// -- what this run made ----------------------------------------------------------------------------------------------

/** The run's creatures, guid to name. */
const spawned = new Map<number, string>();
/** What the run made or saw inside its own corpses: the only things cleanup deletes from the pack. */
const made = new Map<number, string>();
/** What the character had when the run began. Null until read: until then nothing of the pack or any corpse is touched. */
let snapshot: { pack: Set<number>; corpses: Set<number> } | null = null;
/** New corpses of the run's creature, guid to whether it names this character as the killer. */
const ownership = new Map<number, boolean>();
const taught: number[] = [];
let compsSwitchedOff = false;
/** Why no further step runs, once something stopped the run. */
let aborted = '';

const corpses = async (page: Page): Promise<number[]> => (!snapshot ? []
  : (await objects(page)).filter((o) => o.name === CORPSE && !snapshot!.corpses.has(o.guid)).map((o) => o.guid));
const alive = async (page: Page, name?: string): Promise<number[]> => (await objects(page))
  .filter((o) => spawned.has(o.guid) && (!name || o.name === name)).map((o) => o.guid);

/** Keeps what the client hands its examination window, by guid: the window is drawn, so there is no text to read. */
const WRAP_EXAMINE = `(() => { const ui = window.__ac.gameUI; window.__rlExamined ||= {};
  for (const name of ['showExaminationWindow', 'refreshExaminationWindow']) { const real = ui[name]; if (real.__rl) continue;
    const wrapped = function (view) { try { window.__rlExamined[view.guid >>> 0] = JSON.stringify(view); } catch {} return real.apply(this, arguments); };
    wrapped.__rl = true; ui[name] = wrapped; } })()`;

const appraisals = new Map<number, number>();
/** Appraises a corpse and reads who killed it. */
async function ownCorpse(page: Page, guid: number): Promise<boolean> {
  const known = ownership.get(guid);
  if (known !== undefined) return known;
  // A corpse that never answers must not cost the fight loop three seconds every pass.
  if ((appraisals.get(guid) ?? 0) >= 3) return false;
  appraisals.set(guid, (appraisals.get(guid) ?? 0) + 1);
  await ev(page, WRAP_EXAMINE);
  const shown = (): Promise<string> => ev(page, `window.__rlExamined[${guid}] ?? ''`);
  await ev(page, `delete window.__rlExamined[${guid}]; window.__ac.gameUI.onExamineObject(${guid})`);
  // The first reply may come before the description: wait for the line itself.
  if (!(await until(page, async () => /Killed by /.test(await shown()), 3000))) return false;
  const own = isOwnKill(await shown(), await ev<string>(page, 'String(window.__ac.playerState.name)'));
  ownership.set(guid, own);
  return own;
}
const ownCorpses = async (page: Page): Promise<number[]> => { const out: number[] = []; for (const c of await corpses(page)) if (await ownCorpse(page, c)) out.push(c); return out; };

/** Every new corpse of the run's creature ever seen: an emptied one is gone 15 s later. */
const foeCorpses = new Set<number>();
/** What the server has shown inside those corpses, by name. */
const corpseItems = new Map<number, string>();
/**
 * The server only lets a character take from a corpse it has a claim to, so what was seen inside one of these and is new
 * in the pack is this run's.
 */
async function noteCorpses(page: Page): Promise<void> {
  for (const corpse of await corpses(page)) foeCorpses.add(corpse);
  for (const corpse of foeCorpses) {
    for (const guid of viewed.get(corpse) ?? []) {
      made.set(guid, made.get(guid) ?? '');
      if (!corpseItems.has(guid)) corpseItems.set(guid, await nameOf(page, guid));
    }
  }
}

async function spawnOne(page: Page, foe: { wcid: number; name: string } = FOE): Promise<number> {
  if (aborted) throw new Error(`not spawning: ${aborted}`);
  const list = async () => (await objects(page)).filter((o) => (o.type & 0x10) !== 0);
  const before = new Set((await list()).map((o) => o.guid));
  const fresh = async () => { const out = []; for (const o of await list()) if (!before.has(o.guid) && (await metresTo(page, o.guid)) <= NEAR_M) out.push(o); return out; };
  await chat(page, `@create ${foe.wcid}`);
  await until(page, async () => pickCreated(await fresh(), foe.name).candidates > 0, 8000);
  // A moment for a second one to show: with two, neither can be taken for this run's.
  await sleep(page, 1000);
  const picked = pickCreated(await fresh(), foe.name);
  if (picked.guid === null) throw new Error(`weenie ${foe.wcid}: ${picked.candidates} new objects called ${foe.name}, one wanted`);
  spawned.set(picked.guid, foe.name);
  return picked.guid;
}
const spawn = async (page: Page, n: number, foe = FOE): Promise<number[]> => { const out: number[] = []; for (let i = 0; i < n; i++) out.push(await spawnOne(page, foe)); return out; };
/** Metres from the character to a world object, both as the client has them. */
const metresTo = async (page: Page, guid: number): Promise<number> => {
  const at = await ev<{ landblock: number; x: number; y: number } | null>(page, `window.acDebug.objectAcPosition(${guid})?.position ?? null`);
  return at ? metres(await position(page), { cell: at.landblock, x: at.x, y: at.y }) : Infinity;
};
/** A creature just made stands this close; anything further was not this @create's. */
const NEAR_M = 10;
const creatures = (page: Page, wcid: number): Promise<number[]> => ev(page, `(() => { const out = [];
  window.__ac.serverObjectManager.getAllObjects().forEach((o, guid) => { if (o.weenieClassId === ${wcid} && (o.itemType & 0x10)) out.push(guid >>> 0); });
  return out; })()`);
/** New creatures of an @create's weenie that were never claimed: cleanup does not delete them, and reports them. */
const unclaimed = new Set<number>();
/** Creates one without waiting to see it, which a fight may prevent; at most one new creature close by is claimed. */
async function createLoose(page: Page, foe: { wcid: number; name: string }): Promise<void> {
  if (aborted) throw new Error(`not spawning: ${aborted}`);
  const before = new Set(await creatures(page, foe.wcid));
  await chat(page, `@create ${foe.wcid}`);
  let claim = 0;
  await until(page, async () => {
    let best = NEAR_M;
    for (const guid of await creatures(page, foe.wcid)) {
      if (before.has(guid) || spawned.has(guid)) continue;
      const away = await metresTo(page, guid);
      if (away <= best) { claim = guid; best = away; }
    }
    return claim !== 0;
  }, 1500);
  if (claim) spawned.set(claim, foe.name);
  for (const guid of await creatures(page, foe.wcid)) if (!before.has(guid) && !spawned.has(guid)) unclaimed.add(guid);
}
/** What RynthAi reports of its own place and targets, as numbers. */
async function askRynth(page: Page): Promise<Record<string, number>> {
  const before = await ev<number>(page, "document.querySelectorAll('#chat-messages > *').length");
  await typeLine(page, '/ra navdebug');
  await sleep(page, 1000);
  await typeLine(page, '/ra why');
  await sleep(page, 1500);
  return parseRynthSees(await ev<string[]>(page, `[...document.querySelectorAll('#chat-messages > *')].slice(${before}).map((e) => e.textContent)`));
}
/** Both sides of a stall: where the client has the character and each of the run's creatures, and what RynthAi has. */
async function whatStandsAround(page: Page, notMine: ReadonlySet<number>): Promise<Record<string, unknown>> {
  const sent = await position(page);
  const body = await ev<{ x: number; y: number }>(page, '(() => { const c = window.acDebug.collisionState(); return { x: c.x - Math.floor(c.x / 192) * 192, y: c.z - Math.floor(c.z / 192) * 192 }; })()');
  const foes: Array<{ guid: number; cell: number; x: number; y: number; metres: number }> = [];
  for (const guid of spawned.keys()) {
    if (notMine.has(guid)) continue;
    const at = await ev<{ landblock: number; x: number; y: number } | null>(page, `window.acDebug.objectAcPosition(${guid})?.position ?? null`);
    if (at) foes.push({ guid, cell: at.landblock, x: round(at.x, 1), y: round(at.y, 1), metres: round(metres(sent, { cell: at.landblock, x: at.x, y: at.y }), 1) });
  }
  return { client: { cell: sent.cell, sent: { x: round(sent.x, 2), y: round(sent.y, 2) }, body: { x: round(body.x, 2), y: round(body.y, 2) }, foes }, rynth: await askRynth(page) };
}
/** At least `n` of that creature alive. */
const ensureFoes = async (page: Page, n: number, foe = FOE): Promise<void> => { const have = (await alive(page, foe.name)).length; if (have < n) await spawn(page, n - have, foe); };

/** How many new chat lines hold `text` once it has had time to come. */
async function saidAfter(page: Page, text: string, act: () => Promise<void>, ms = 3000): Promise<number> {
  const before = await chatCount(page, text);
  await act();
  await until(page, async () => (await chatCount(page, text)) > before, ms);
  return (await chatCount(page, text)) - before;
}

/** RynthAi loaded this run's profile with mana tapping off, so a looted stone does no harm. */
let manaTappingOff = false;

/** Stops the run before RynthAi could drain the pack into a mana stone. */
async function noManaStones(page: Page): Promise<void> {
  if (manaTappingOff) return;
  if (!hasManaStone((await carried(page)).map((i) => i.name))) return;
  aborted = 'a mana stone is in the pack: RynthAi would destroy items into it';
  await typeLine(page, '/ra stop');
  throw new Error(aborted);
}

/** What a step types: refused once the run is stopping. Cleanup types with `sendChat`. */
async function chat(page: Page, line: string): Promise<void> {
  if (aborted) throw new Error(`not typing: ${aborted}`);
  await sendChat(page, line);
}
async function goTo(page: Page, spot: string, send = chat): Promise<void> {
  await send(page, spot);
  await sleep(page, 6000);
  await until(page, async () => (await zone(page)) === 'outside', 15_000);
  // A tap forward: the page sends where it is only when it moves, and a teleport alone may leave the old position.
  await page.keyboard.down('w');
  await sleep(page, 150);
  await page.keyboard.up('w');
  await sleep(page, 800);
}

/** Selects one of the run's creatures, sees that it is the target, and deletes the target as a creature. */
async function deleteCreature(page: Page, guid: number): Promise<boolean> {
  await page.keyboard.press('Escape');
  await ev(page, `window.acDebug.select(${guid})`);
  await sleep(page, 500);
  if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== guid) return false;
  await sendChat(page, '@delete Creature');
  return until(page, async () => !(await objects(page)).some((o) => o.guid === guid), 4000);
}

/**
 * Clears the health target, appraises `guid` and deletes it, naming its type: whether `gone` came true. Every type is
 * named, so the server refuses any other target.
 */
async function deleteThing(page: Page, self: number, guid: number, types: readonly string[], gone: () => Promise<boolean>): Promise<boolean> {
  if (self) await ev(page, `window.acDebug.select(${self})`);
  await sleep(page, 500);
  await page.keyboard.press('Escape');
  await sleep(page, 500);
  if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== 0) return false;
  await ev(page, `window.__ac.gameUI.onExamineObject(${guid})`);
  await sleep(page, 900);
  for (const type of types) {
    await sendChat(page, `@delete ${type}`);
    if (await until(page, gone, 2500)) { await page.keyboard.press('Escape'); return true; }
  }
  await page.keyboard.press('Escape');
  return false;
}

const selfGuid = (page: Page): Promise<number> =>
  ev(page, `(window.acDebug.getObjects().find((o) => (o.guid >>> 28) === 5 && o.name === window.__ac.playerState.name)?.guid ?? 0) >>> 0`);

/** A test aid for --cleanup-only: leaves a creature and an item behind for this same run's cleanup to be judged on. */
async function plantLeftovers(page: Page): Promise<void> {
  const creature = await spawnOne(page);
  if (creature) namedCreatures.push(creature);
  const held = new Set((await carried(page)).map((i) => i.guid));
  await chat(page, `@ci ${PLANT_ITEM}`);
  let item = 0;
  await until(page, async () => !!(item = (await carried(page)).find((i) => !held.has(i.guid))?.guid ?? 0), 8000);
  if (item) leftovers.push(item);
  if (!creature || !item) throw new Error('the leftovers to be planted did not appear');
  // The run that judges them must not count them as its own.
  spawned.delete(creature);
  log(`planted creature ${creature} and item ${item}`);
}
/** An apple: a food item, the kind an earlier run left behind. */
const PLANT_ITEM = 258;

/** Deletes what an earlier run left, before anything starts. What stays is tried again by cleanup. */
async function removeLeftovers(page: Page): Promise<void> {
  if (!leftovers.length) return;
  const items = await ev<Array<{ guid: number; type: number }>>(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, type: Number(i.itemType) || 0 }))');
  const self = await selfGuid(page);
  let deleted = 0;
  for (const item of items.filter((i) => leftovers.includes(i.guid))) {
    const gone = async () => !(await carried(page)).some((c) => c.guid === item.guid);
    if (await deleteThing(page, self, item.guid, deleteTypes(item.type), gone)) deleted++;
  }
  log(`leftovers: ${deleted} of ${leftovers.length} deleted`);
}

/**
 * K. None of the named creatures of earlier runs is left near the field. At every spot one is made and must be seen, so
 * that finding nothing there means something; only the named ones and these controls are deleted.
 */
async function sweep(page: Page): Promise<void> {
  const controls = { made: 0, seen: 0, deleted: 0 };
  const found = new Set<number>();
  const deleted = new Set<number>();
  const others = new Set<number>();
  for (const spot of SWEEP) {
    await goTo(page, spot);
    await sleep(page, 4000);
    const control = await spawnOne(page);
    controls.made++;
    // A named creature may be either of the run's two weenies.
    const here = [...await creatures(page, FOE.wcid), ...await creatures(page, DUMMY.wcid)];
    if (here.includes(control)) controls.seen++;
    for (const guid of here) {
      if (guid === control) continue;
      if (!namedCreatures.includes(guid)) { others.add(guid); continue; }
      found.add(guid);
      if (await deleteCreature(page, guid)) deleted.add(guid);
    }
    if (await deleteCreature(page, control)) controls.deleted++;
  }
  record('K', 'no named creature of an earlier run is left near the field', sweepVerdict({
    spots: SWEEP.length, controls, named: namedCreatures.length, found: found.size, deleted: deleted.size, plant,
  }), {
    weenie: FOE.wcid, spots: SWEEP.length, controls, named: namedCreatures.length, namedFound: found.size, namedDeleted: deleted.size,
    othersOfTheWeenieLeftAlone: others.size,
  });
}

/**
 * The run's creatures first, then what was switched off, then its own corpses and the things it made or looted. With a
 * `deadline` (a signal: only the sender's grace is left) it stops there and reports what it did not get to.
 */
async function cleanUp(page: Page, deadline = Infinity, progress: () => void = () => {}): Promise<{ deleted: number; left: string[] }> {
  if (await ev<boolean>(page, PRESS_CHARSEL_ENTER_JS).catch(() => false)) await sleep(page, 10_000);
  // A page that is not in the world shows nothing, which is not the same as nothing being there.
  if (!(await inWorld(page))) return { deleted: 0, left: ['the character is not in the world: nothing was checked'] };
  const left: string[] = [];
  let deleted = 0;
  let late = 0;
  const outOfTime = (): boolean => Date.now() > deadline && ++late > 0;
  await autoRunHook(page, false).catch(() => {});
  await ev(page, "window.acDebug.cancelAttack(); window.acDebug.combatMode('peace')");
  if ((await zone(page)) === 'inside') { await sendChat(page, '@dd end'); await until(page, async () => (await zone(page)) === 'outside', 60_000); }
  // Creatures are only in sight near where they were made.
  if (spawned.size) await goTo(page, FIELD, sendChat);
  for (const guid of await alive(page)) {
    if (outOfTime()) continue;
    if (await deleteCreature(page, guid)) deleted++; else left.push(`creature ${guid}`);
  }
  progress();
  if (compsSwitchedOff && !(await answered(page, '@requirecomps on', LINE.compsOn))) left.push('spell components may still not be required');
  const self = await selfGuid(page);
  const present = async (guid: number): Promise<boolean> => (await objects(page)).some((o) => o.guid === guid);
  if (snapshot) {
    await noteCorpses(page);
    for (const guid of await corpses(page)) {
      if (outOfTime()) continue;
      if (!(await ownCorpse(page, guid))) continue; // Somebody else's kill, or one that cannot be told: it stays.
      // Decayed since it was listed: appraising nothing would leave the delete target on the object appraised before.
      if (!(await present(guid))) continue;
      if (await deleteThing(page, self, guid, ['Corpse'], async () => !(await present(guid)))) deleted++; else left.push(`corpse ${guid}`);
    }
    await ev(page, `(() => { const mine = new Set(${JSON.stringify([...made.keys()].filter((g) => !snapshot!.pack.has(g)))}); const seen = new Set();
      for (let bit = 0; bit < 31; bit++) { const item = window.__ac.playerState.equipment.getSlot(1 << bit);
        if (item && mine.has(item.id >>> 0) && !seen.has(item.id)) { seen.add(item.id); window.acDebug.unwield(1 << bit); } } })()`);
    await sleep(page, 2000);
  }
  const items = await ev<Array<{ guid: number; type: number }>>(page, 'window.__ac.playerState.inventory.getAll().map((i) => ({ guid: i.id >>> 0, type: Number(i.itemType) || 0 }))');
  progress();
  const plan = packCleanup(snapshot?.pack ?? null, new Set(made.keys()), items.map((i) => i.guid));
  for (const guid of plan.items) {
    if (outOfTime()) continue;
    const known = made.get(guid);
    const types = known ? [known] : deleteTypes(items.find((i) => i.guid === guid)!.type);
    const gone = async () => !(await carried(page)).some((i) => i.guid === guid);
    if (await deleteThing(page, self, guid, types, gone)) deleted++; else left.push(`item ${guid} (tried ${types.join('/')})`);
  }
  if (plan.unaccounted.length) left.push(`${plan.unaccounted.length} new item(s) the run cannot account for, not touched`);
  progress();
  for (const id of taught) {
    if (outOfTime()) continue;
    if (!(await answered(page, `@removespell ${id}`, 'removed from spellbook.'))) left.push(`spell ${id} may still be known`);
  }
  for (const guid of unclaimed) if (!spawned.has(guid) && (await objects(page)).some((o) => o.guid === guid)) left.push(`creature ${guid} was made and never claimed`);
  if (late) left.push(`${late} thing(s) not reached before the deadline`);
  return { deleted, left };
}

async function step(page: Page, id: string, name: string, body: () => Promise<void>): Promise<void> {
  if (!wanted(id)) return;
  if (!aborted && Date.now() > runDeadline) aborted = `the run passed --max-minutes ${maxMinutes}`;
  if (aborted) { record(id, name, 'FAIL', { notRun: aborted }); return; }
  try { await body(); } catch (e) {
    record(id, name, 'FAIL', { error: clean(e) });
    // A step that broke off must not leave RynthAi running into the next one.
    await typeLine(page, '/ra stop').catch(() => {});
  }
}
const skip = (id: string, name: string, reason: string): void => record(id, name, 'SKIPPED', { reason });

async function enterAgain(page: Page): Promise<void> {
  const before = logins;
  if (!(await until(page, () => ev<boolean>(page, PRESS_CHARSEL_ENTER_JS), 20_000))) throw new Error('no Enter button at character select');
  if (!(await until(page, () => logins > before, 60_000))) throw new Error('the world did not come back');
  await until(page, async () => (await zone(page)) === 'outside', 10_000);
}
async function logOut(page: Page): Promise<void> {
  await ev(page, 'window.__ac.gameUI.callbacks.onLogout()');
  if (!(await waitForCharSelect(page, { timeoutMs: 60_000, reloadEveryMs: 0, pollMs: 500 }))) throw new Error('character select did not come back');
}
/** Rendered lines of the current chat log holding the connected line, and how many of them are in view. */
const connectedShown = (page: Page): Promise<{ inLog: number; inView: number }> => ev(page, `(() => { const log = document.getElementById('chat-messages'); const box = log.getBoundingClientRect();
  const found = [...log.children].filter((e) => e.getClientRects().length && e.textContent.replace(/\\s/g, '').includes(${JSON.stringify(LINE.connected.replace(/\s/g, ''))}));
  return { inLog: found.length, inView: found.filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; }).length }; })()`);
/** The connected line as it stood right after the last entry, before anything was typed. */
let shownAtEntry: { inLog: number; inView: number } | null = null;
/** Back to character select, where the connector links; then in again. Returns the sockets open before entering. */
/** Waits for one of these standing creatures to be attacked. */
async function seenAttacked(page: Page, ids: readonly number[], ms: number): Promise<ReturnType<typeof standingAttack> & { ms: number | null }> {
  const from = Date.now();
  const look = async () => {
    const here = await alive(page);
    // A corpse is appraised only where one of them has gone.
    const own = ids.some((g) => !here.includes(g)) ? await ownCorpses(page) : [];
    return standingAttack({ ids, from, copied, ownCorpses: own, asked: aims, struck });
  };
  const seen = await until(page, async () => (await look()).attacked, ms);
  return { ...await look(), ms: seen ? Date.now() - from : null };
}
/** The ids in such a result, as the report writes them. */
const inHex = (v: Awaited<ReturnType<typeof seenAttacked>>) => ({ ...v, asked: v.asked.map(hexId), hit: v.hit.map(hexId), killed: v.killed.map(hexId) });
async function relink(page: Page): Promise<number> {
  if (aborted) throw new Error(`not relinking: ${aborted}`);
  await logOut(page);
  await until(page, async () => (await openSockets(page)) === 1, 20_000);
  const open = await openSockets(page);
  await enterAgain(page);
  await sleep(page, 2000);
  shownAtEntry = await connectedShown(page);
  return open;
}

async function steps_(page: Page, cmds: RynthCommands, rynth: RynthProcess, pageUrl: string): Promise<void> {
  const origin = new URL(pageUrl).origin;
  const stopRynthAi = async (): Promise<void> => { await typeLine(page, cmds.stop); await typeAll(page, cmds.lootStop); };
  /** Starts RynthAi with `lines`, never with a mana stone carried: whether it said it started. */
  const startRynthAi = async (lines: readonly string[]): Promise<boolean> => {
    await noManaStones(page);
    return (await saidAfter(page, '[RynthAi] Macro STARTED.', () => typeAll(page, lines))) > 0;
  };

  /** Every `opt set` of the lock-down, confirmed by RynthAi's answer: whether all were. */
  const lockDown = async (): Promise<{ asked: number; confirmed: number }> => {
    let asked = 0;
    let confirmed = 0;
    for (const line of cmds.lockdown) {
      const answer = optionAnswer(line);
      if (!answer) { await typeLine(page, line); continue; }
      asked++;
      if ((await saidAfter(page, answer, () => typeLine(page, line))) > 0) confirmed++;
    }
    return { asked, confirmed };
  };

  /** Where the lines of the Rynth now running begin in the page's record of Rynth lines. */
  let rynthLinesFrom = 0;
  /**
   * Rynth started and linked: READY, then this run's files (the script wipes its suite folder at
   * every start), then out to character select and in again, then the lock-down before anything else is typed.
   */
  const startAndLink = async (): Promise<{ ok: boolean; reason: string; seconds: number; openAtSelect: number; asked: number; confirmed: number; itemsListed: boolean; manaTappingOff: boolean }> => {
    await goTo(page, FIELD);
    const who = await ev<string>(page, 'String(window.__ac.playerState.name)');
    const z = await ev<number>(page, 'window.__ac.movementSync?.lastSentFrame?.z ?? 126');
    if (aborted) throw new Error(`not starting Rynth: ${aborted}`);
    rynthLinesFrom = await ev<number>(page, 'window.__rlChat.length');
    const started = await rynth.start(origin);
    if (!started.ok) return { ...started, openAtSelect: 0, asked: 0, confirmed: 0, itemsListed: false, manaTappingOff: false };
    const suite = join(dirname(script!), 'suite', 'RynthAi');
    const files = suiteFiles({ world: worldName, character: who, monsters: [FOE.name, DUMMY.name], cell: FIELD_CELL, points: ROUTE_POINTS, z });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(suite, path)), { recursive: true });
      writeFileSync(join(suite, path), text);
    }
    const profile = join(suite, settingsPath(worldName, who));
    const openAtSelect = await relink(page);
    const locked = await lockDown();
    // A profile written beforehand is not "new", so RynthAi does not list the pack's weapons by itself.
    const itemsListed = (await saidAfter(page, 'from your pack.', () => typeLine(page, ITEMS_FILL), 8000)) > 0;
    // RynthAi saves the whole profile over ours: tapping still off in the saved one shows that it loaded ours.
    manaTappingOff = await until(page, async () => {
      try { const saved = JSON.parse(readFileSync(profile, 'utf8').replace(/^\uFEFF/, '')); return saved.EnableManaTapping === false && Object.keys(saved).length > 10; }
      catch { return false; }
    }, 15_000);
    return { ...started, openAtSelect, ...locked, itemsListed, manaTappingOff };
  };
  let linked = false;
  /** Every Rynth line the chat was given since this Rynth was started, those scrolled out of the log included. */
  const linesOfThisRynth = (): Promise<string[]> => ev(page, `window.__rlChat.slice(${rynthLinesFrom}).map((c) => c.text)`);

  // R1 and the lock-down are what the rest stands on: they always run.
  try {
    await noManaStones(page);
    const before = { openSockets: await openSockets(page), row: await iconStatus(page) };
    const connectedBefore = (await connectedShown(page)).inLog;
    const added = (): Promise<Array<Record<string, unknown>>> => ev(page, `window.__rlChat.filter((c) => c.text.replace(/\\s/g, '').includes(${JSON.stringify(LINE.connected.replace(/\s/g, ''))})).map((c) => ({
      atMs: c.at, linesInLogThen: c.linesThen, inWorldThen: c.inWorld, lineStillInItsLog: c.node.parentNode === c.log, logStillOnPage: c.log.isConnected,
      logIsTheChat: c.log === document.getElementById('chat-messages'), linesInChatNow: document.getElementById('chat-messages')?.children.length ?? 0, nowMs: Math.round(performance.now()) }))`);
    const addedBefore = (await added()).length;
    const up = await startAndLink();
    if (!up.ok) throw new Error(`Rynth did not start: ${up.reason}`);
    const shown = await connectedShown(page);
    const connectedLines = shown.inLog - connectedBefore;
    const connectedAdded = (await added()).slice(addedBefore);
    const row = await iconStatus(page);
    const verdict = linkVerdict({ before, openAtSelect: up.openAtSelect, row, connectedLines });
    record('R1', 'the page links itself to the real Rynth', verdict, {
      before, readyAfterS: up.seconds, openAtSelect: up.openAtSelect, row, connectedLines, connectedLinesInViewNow: shown.inView, connectedAtEntry: shownAtEntry, connectedLinesEverAdded: connectedAdded.length, connectedLine: connectedAdded[0] ?? null,
    });
    record('L', 'RynthAi is locked down before anything starts', verdictOf(up.asked > 0 && up.confirmed === up.asked), {
      optionsAsked: up.asked, optionsConfirmed: up.confirmed, worldFolder: worldName, manaTappingOff: up.manaTappingOff, packWeaponsListed: up.itemsListed,
    });
    // What the later steps stand on is the link and the lock-down; a missing chat line fails R1 alone.
    linked = up.openAtSelect === 1 && row === 'Connected.' && up.asked > 0 && up.confirmed === up.asked;
  } catch (e) { record('R1', 'the page links itself to the real Rynth', 'FAIL', { error: clean(e) }); }
  if (!linked) throw new Error('not linked and locked down: no later step would mean anything');

  await step(page, 'R2', 'commands typed by the player are answered and stay off the server', async () => {
    await goTo(page, FIELD);
    const q0 = await chatLines(page);
    await sleep(page, 4000);
    const quietLines = (await chatLines(page)) - q0;
    const answers: Array<{ newLines: number; rynthLines: number; sentToServer: boolean }> = [];
    for (const line of cmds.answers) {
      sentFrames = [];
      const from = await chatLines(page);
      await typeLine(page, line);
      await sleep(page, 4000);
      const rynthLines = await ev<number>(page, `[...document.querySelectorAll('#chat-messages > *')].slice(${from}).filter((e) => e.textContent.includes('[Rynth')).length`);
      answers.push({ newLines: await newLines(page, from, line), rynthLines, sentToServer: sentFrames.some((f) => f.includes(line)) });
    }
    const probe = `rl probe ${Date.now() % 100000}`;
    sentFrames = [];
    await typeLine(page, probe);
    await sleep(page, 1500);
    const probeSentToServer = sentFrames.some((f) => f.includes(probe));
    sentFrames = null;
    record('R2', 'commands typed by the player are answered and stay off the server', commandsVerdict({ quietLines, answers, probeSentToServer }), { quietLines, answers, probeSentToServer });
  });

  await step(page, 'R3', 'RynthAi buffs the character', async () => {
    const name = 'RynthAi buffs the character';
    await noManaStones(page);
    await page.keyboard.press('Escape');
    await chat(page, '@dispel');
    await sleep(page, 3000);
    const had = new Set(await enchantments(page));
    await sleep(page, 8000);
    const newInQuiet = (await enchantments(page)).filter((id) => !had.has(id)).length;
    const manaBefore = await mana(page);
    let lowest = manaBefore;
    const seen = new Set<number>();
    const from = Date.now();
    const macroStarted = await startRynthAi(cmds.buffStart);
    while (Date.now() - from < 90_000 && seen.size < 3) {
      await sleep(page, 400);
      lowest = Math.min(lowest, await mana(page));
      for (const id of await enchantments(page)) if (!had.has(id)) seen.add(id);
    }
    const seconds = round((Date.now() - from) / 1000, 1);
    await typeAll(page, cmds.buffStop);
    record('R3', name, buffVerdict({ newInQuiet, newEnchantments: seen.size, manaSpent: manaBefore - lowest }), {
      macroStarted, buffSpellsKnown: await ev<number>(page, `window.__ac.magicController.knownSpells.filter((s) => ${JSON.stringify(cmds.spells)}.includes(s.id >>> 0)).length`), noComponentsLines: await chatCount(page, 'No components for'), noWandLines: await chatCount(page, 'no wand found'),
      enchantmentsAfterDispel: had.size, newInQuiet, newEnchantments: seen.size, manaSpent: manaBefore - lowest, seconds,
    });
  });

  const stacksBefore = new Map<string, number>();
  let guidsBefore = new Set<number>();

  await step(page, 'R4', 'RynthAi kills without player input', async () => {
    const countsFrom = rynthCounts.length;
    const directions = [...framesByDirection];
    const name = 'RynthAi kills without player input';
    await goTo(page, FIELD);
    await ev(page, "window.acDebug.combatMode('peace')");
    for (const i of await pack(page)) stacksBefore.set(i.name, (stacksBefore.get(i.name) ?? 0) + i.count);
    guidsBefore = new Set((await pack(page)).map((i) => i.guid));
    const others = await otherHostiles(page, new Set(spawned.keys()), 40);
    const foes = await spawn(page, 5);
    // The same check, not leaving ours out: a count of nothing must not be a check that sees nothing.
    const seenByTheCheck = await otherHostiles(page, new Set(), 40);
    const quietBefore = quiet(activity(await watch(page, 6000)));
    const attacksFrom = attacks;
    const hitsFrom = hits;
    const from = Date.now();
    const macroStarted = await startRynthAi([...cmds.lootStart, ...cmds.fightStart]);
    // From here the tool only reads (a mana stone among the loot is the one thing that ends it).
    let dead = 0;
    let bodies = 0;
    while (Date.now() - from < 120_000 && (dead < 5 || bodies < 5)) {
      await sleep(page, 1000);
      const now = new Set(await alive(page));
      dead = foes.filter((g) => !now.has(g)).length;
      await noteCorpses(page);
      await ownCorpses(page);
      bodies = foeCorpses.size;
      await noManaStones(page);
    }
    const seconds = round((Date.now() - from) / 1000, 1);
    const started = attacks - attacksFrom;
    const own = [...foeCorpses].filter((c) => ownership.get(c)).length;
    const fought = hits - hitsFrom;
    record('R4', name, fightVerdict({ spawned: foes.length, seenByTheCheck, otherHostiles: others, quietBefore, dead, ownCorpses: own, attacks: fought + own, seconds }), {
      rynthRates: await ratesSince(page, countsFrom, directions),
      swingsWithoutError: fought,
      corpsesNamingThisCharacter: own,
      macroStarted, monsterRulesRead: rulesRead(await linesOfThisRynth()), spawned: foes.length, seenByTheCheck, otherHostiles: others, quietBefore, dead, corpses: bodies, attacksStarted: started, seconds,
    });
    if (!wanted('R5')) await stopRynthAi();
  });

  await step(page, 'R5', 'RynthAi loots the corpses without player input', async () => {
    const name = 'RynthAi loots the corpses without player input';
    if (!wanted('R4')) { skip('R5', name, 'it follows R4'); return; }
    let taken = 0;
    const from = Date.now();
    while (Date.now() - from < 60_000) {
      await sleep(page, 1000);
      await noteCorpses(page);
      await noManaStones(page);
      taken = takenFromCorpses([...corpseItems].map(([guid, n]) => ({ guid, name: n })), guidsBefore, stacksBefore, await pack(page));
      if (taken > 0 && (await openContainer(page)) === 0) break;
    }
    const open = await openContainer(page);
    await stopRynthAi();
    record('R5', name, lootVerdict({ seenInCorpses: corpseItems.size, takenFromCorpses: taken, corpseOpenAtEnd: open !== 0 }), {
      corpsesOpened: [...foeCorpses].filter((c) => viewed.has(c)).length, itemsSeenInCorpses: corpseItems.size, takenIntoThePack: taken, containerOpenAtEnd: open !== 0,
    });
  });

  /** A fight going against something that does not die: RynthAi started and attacks in the last six seconds. */
  const startFight = async (): Promise<{ before: ReturnType<typeof activity> }> => {
    // A jump makes Rynth forget what already stands there, so none is made where none is needed.
    if (!onSpot(await position(page), FIELD)) await goTo(page, FIELD);
    await ensureFoes(page, 2, DUMMY);
    const from = hits;
    await startRynthAi(cmds.fightStart);
    await until(page, () => hits >= from + 2, 40_000);
    return { before: activity(await watch(page, 6000)) };
  };
  const removeDummies = async (): Promise<void> => { for (const g of await alive(page, DUMMY.name)) await deleteCreature(page, g); };

  await step(page, 'R6', 'stop ends attacks and movement', async () => {
    const name = 'stop ends attacks and movement';
    const { before } = await startFight();
    await stopRynthAi();
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    const aliveAfter = (await alive(page, DUMMY.name)).length;
    record('R6', name, stopVerdict({ before, after, aliveAfter }), { before, after, aliveAfter });
    await removeDummies();
  });

  await step(page, 'R7', 'a short route is walked to its end', async () => {
    const countsFrom = rynthCounts.length;
    const directions = [...framesByDirection];
    const name = 'a short route is walked to its end';
    for (const g of await alive(page)) await deleteCreature(page, g);
    await goTo(page, FIELD);
    const at = (p: { x: number; y: number }) => ({ cell: FIELD_CELL, x: p.x, y: p.y });
    const startFromEndM = round(metres(await position(page), at(ROUTE_POINTS.at(-1)!)), 1);
    const loadedBefore = await chatCount(page, 'Loaded walk');
    await ev(page, SAMPLE_PATH);
    const path = (): Promise<Array<{ x: number; y: number }>> => ev(page, 'window.__rlPath');
    // Standing still, the sampled place and the position the server was told agree; this is the check of the frame.
    await sleep(page, 500);
    const frameErrorM = round(metres({ cell: FIELD_CELL, ...(await path()).at(-1)! }, await position(page)), 1);
    const macroStarted = await startRynthAi(cmds.routeStart);
    const routeLoaded = (await chatCount(page, 'Loaded walk')) > loadedBefore;
    let reached = 0;
    const from = Date.now();
    while (Date.now() - from < 90_000 && reached < ROUTE_POINTS.length) {
      await sleep(page, 400);
      reached = reachedInOrder(await path(), ROUTE_POINTS, 3);
    }
    await ev(page, 'clearInterval(window.__rlPathTimer)');
    const seconds = round((Date.now() - from) / 1000, 1);
    await typeAll(page, cmds.routeStop);
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    const last = at(ROUTE_POINTS.at(-1)!);
    const endFromLastPointM = round(metres(await position(page), last), 1);
    const linesBefore = await ev<number>(page, "document.querySelectorAll('#chat-messages > *').length");
    await chat(page, '@myloc');
    await sleep(page, 2000);
    const server = parseMyLoc(await ev<string[]>(page, `[...document.querySelectorAll('#chat-messages > *')].slice(${linesBefore}).map((e) => e.textContent)`));
    const serverEndFromLastPointM = server ? round(metres(server, last), 1) : -1;
    record('R7', name, routeVerdict({ startFromEndM, reached, points: ROUTE_POINTS.length, after, endFromLastPointM, frameErrorM, serverEndFromLastPointM: server ? serverEndFromLastPointM : Infinity }), {
      rynthRates: await ratesSince(page, countsFrom, directions),
      serverEndFromLastPointM,
      macroStarted, routeLoaded, frameErrorM, startFromEndM, reached, points: ROUTE_POINTS.length, seconds, endFromLastPointM, after,
    });
  });

  await step(page, 'R9', 'Auto Fight refuses while Rynth is linked', async () => {
    const row = await iconStatus(page);
    const before = await chatCount(page, LINE.blocked);
    await autoRunHook(page, true);
    await sleep(page, 1500);
    const blockedLines = (await chatCount(page, LINE.blocked)) - before;
    const pressed = await autoPressed(page);
    const { ariaDisabled, title } = await page.evaluate(() => {
      const el = document.querySelector('#dw-autoplay-hud .dwap-auto');
      return { ariaDisabled: el?.getAttribute('aria-disabled') ?? null, title: el?.getAttribute('title') ?? null };
    });
    await autoRunHook(page, false);
    record('R9', 'Auto Fight refuses while Rynth is linked', refusesVerdict({ row, blockedLines, pressed, ariaDisabled, title, line: LINE.blocked }), { row, blockedLines, pressed, ariaDisabled, title });
  });

  await step(page, 'R8', 'Rynth killed in a fight, then started again', async () => {
    const name = 'Rynth killed in a fight, then started again';
    const { before } = await startFight();
    const lostBefore = await chatCount(page, LINE.lost);
    const killed = await rynth.crash();
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    const lostLines = (await chatCount(page, LINE.lost)) - lostBefore;
    const aliveAfter = (await alive(page, DUMMY.name)).length;
    await removeDummies();
    await autoRunHook(page, true);
    const autoFightStarted = await until(page, async () => (await autoPressed(page)) === 'true', 4000);
    await autoRunHook(page, false);
    await ev(page, 'window.acDebug.cancelAttack()');
    // Started again: the suite folder is new, so the files are written and the lock-down typed once more.
    const again = await startAndLink();
    const linkedAgain = again.ok && again.openAtSelect === 1 && (await iconStatus(page)) === 'Connected.';
    const lockdown = { asked: again.asked, confirmed: again.confirmed };
    if (again.ok && again.confirmed !== again.asked) {
      // RynthAi may be doing things by itself: it is stopped, and no later step runs.
      await typeLine(page, cmds.stop);
      aborted = 'the lock-down after the restart was not confirmed';
    }
    record('R8', name, killedVerdict({ before, portFreed: killed.free, lostLines, after, aliveAfter, autoFightStarted, linkedAgain, lockdown }), {
      before, aliveAfter, scriptAloneFreedThePort: killed.alone, portFreed: killed.free, lostLines, after, autoFightStarted,
      restarted: again.ok, restartReason: again.reason, linkedAgain, optionsConfirmedAgain: `${again.confirmed}/${again.asked}`,
    });
  });

  if (withWindows) {
    await step(page, 'U', 'Rynth\'s own windows live beside ours', async () => {
      await goTo(page, FIELD);
      // Ordinary windows of RynthAi: its dashboard may have nothing to show, and Rynth's bar starts under our own icons.
      await typeAll(page, ['/ra timed show', '/ra mstats show']);
      const { seen, cost } = await lookAtWindows(page, {
        heard: windowFrames,
        pageErrors: () => pageErrors,
        relog: async (atSelect) => { await logOut(page); await atSelect(); await enterAgain(page); await sleep(page, 2000); },
        screenshot: async (name) => { mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: resolve(OUT, name) }); },
        log,
      });
      record('U', 'Rynth\'s own windows live beside ours', windowsVerdict(seen), { ...seen, cost });
    });
    await step(page, 'M', 'Rynth\'s route is drawn in the world', async () => {
      await goTo(page, FIELD);
      // R7's route, loaded and not walked: RynthAi draws the route it holds.
      await typeAll(page, ['/ra stop', '/ra nav load walk']);
      const seen = await lookAtRoute(page, {
        heard: routeFrames,
        pageErrors: () => pageErrors,
        relog: async (atSelect) => { await logOut(page); await atSelect(); await enterAgain(page); await sleep(page, 2000); },
        screenshot: async (name) => { mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: resolve(OUT, name) }); },
        log,
      });
      record('M', 'Rynth\'s route is drawn in the world', routeDrawnVerdict(seen), { ...seen });
    });
  }

  await step(page, 'R10', 'five minutes of fighting', async () => {
    const countsFrom = rynthCounts.length;
    const directions = [...framesByDirection];
    const name = 'five minutes of fighting';
    const fps = (): Promise<number> => ev(page, `new Promise((done) => { let n = 0; const from = performance.now();
      const frame = () => { n++; const t = performance.now() - from; if (t < 5000) requestAnimationFrame(frame); else done(n / (t / 1000)); }; requestAnimationFrame(frame); })`);
    const heap = (): Promise<number> => ev(page, '(performance.memory?.usedJSHeapSize ?? 0) / 1048576');
    await goTo(page, FIELD);
    // A creature every four seconds keeps it busy. No dummies: RynthAi keeps a target until it dies, so it would kill nothing.
    const notMine = new Set(await creatures(page, FOE.wcid));
    const ownKills = async (): Promise<number> => { await noteCorpses(page); await ownCorpses(page); return [...foeCorpses].filter((c) => ownership.get(c)).length; };
    const killsBefore = await ownKills();
    const before = { fps: round(await fps(), 1), heapMb: round(await heap(), 0) };
    const errorsFrom = pageErrors;
    const hitsFrom = hits;
    const lostFrom = await chatCount(page, LINE.lost);
    await startRynthAi(cmds.fightStart);
    const from = Date.now();
    const waiting: number[] = [];
    const samples: Array<Sample & { kills: number; returns: number }> = [];
    let kills = 0;
    let returns = 0;
    let lastActive = Date.now();
    let activeAt = '';
    let stall: Record<string, unknown> | null = null;
    let created = 0;
    while (Date.now() - from < 300_000) {
      await sleep(page, 2000);
      if (Date.now() - from >= created * 4_000) {
        // Each kill is a step toward where the next one appears, so the fight walks off the field. Back, between kills
        // only: with one still alive the character stays, or a stall would be carried away from its cause.
        const living = (await creatures(page, FOE.wcid)).filter((g) => !notMine.has(g));
        if (!living.length && metres(await position(page), HOME) > 25) { await goTo(page, FIELD); returns++; }
        await createLoose(page, FOE);
        created++;
      }
      kills = (await ownKills()) - killsBefore;
      await noManaStones(page);
      waiting.push(await waitingBytes(page));
      samples.push({ ...(await position(page)), kills, returns });
      const active = `${hits}/${kills}`;
      if (active !== activeAt) { activeAt = active; lastActive = Date.now(); }
      else if (!stall && Date.now() - lastActive > 20_000) stall = await whatStandsAround(page, notMine);
    }
    const seconds = round((Date.now() - from) / 1000, 0);
    const after = { fps: round(await fps(), 1), heapMb: round(await heap(), 0) };
    const linkOpen = (await openSockets(page)) === 1;
    const lostLines = (await chatCount(page, LINE.lost)) - lostFrom;
    const swings = hits - hitsFrom;
    const fights = swings + kills;
    await stopRynthAi();
    await sleep(page, 2000);
    const unclaimedStanding = (await creatures(page, FOE.wcid)).filter((g) => !notMine.has(g) && !spawned.has(g)).length;
    const longestStillS = round(longestStill(samples), 1);
    const errors = pageErrors - errorsFrom;
    record('R10', name, soakVerdict({ seconds, pageErrors: errors, fps: { before: before.fps, after: after.fps }, heapMb: { before: before.heapMb, after: after.heapMb }, waiting, longestStillS, kills, attacks: fights, linkOpen, lostLines }), {
      rynthRates: await ratesSince(page, countsFrom, directions),
      fightsPerMinute: round(fights / (seconds / 60), 1), swingsWithoutError: swings, lostLines,
      seconds, pageErrors: errors, before, after, creaturesAskedFor: created, kills, returnsToTheField: returns, unclaimedStanding, stall, longestStillS, waitingBytes: { samples: waiting.length, max: Math.max(...waiting), last: waiting.at(-1) },
      linkStillOpen: linkOpen,
    });
  });

  await step(page, 'R11', 'inside a Thread nothing of Rynth acts', async () => {
    const name = 'inside a Thread nothing of Rynth acts';
    await goTo(page, FIELD);
    const held = new Set((await carried(page)).map((i) => i.guid));
    await chat(page, '@dd give 10 1 0 any any 1');
    let gem = 0;
    await until(page, async () => !!(gem = (await carried(page)).find((i) => !held.has(i.guid))?.guid ?? 0), 8000);
    if (!gem) { record('R11', name, 'FAIL', { reason: 'no Thread gem came: `@dd give` needs an Admin account (submit with --account for one)' }); return; }
    made.set(gem, ''); // Its type comes from its item type, as for loot.
    const { before } = await startFight();
    const attackingOutside = before.hits > 0;
    // The server refuses a Thread gem in any combat stance, with a chat line and no error code
    // (ThreadDungeonGemHandler.cs). So it is used a few times in the fight, to see that line, and then out of the fight.
    const refusals = (): Promise<number> => ev(page, `[...document.querySelectorAll('#chat-messages > *')].filter((e) => /while in combat/.test(e.textContent)).length`);
    const refusedFrom = await refusals();
    let entered = false;
    let uses = 0;
    let swingingAtEntry = false;
    // What the client shows without logging it: its own refusal of a Use, and the server's "too busy" line.
    await ev(page, `(() => { const ui = window.__ac.gameUI; window.__rlShown = [];
      if (!ui.__rlWrapped) { ui.__rlWrapped = true; const was = ui.displayErrorText.bind(ui);
        ui.displayErrorText = (text, ...rest) => { window.__rlShown.push({ at: Date.now(), text: String(text).slice(0, 80) }); return was(text, ...rest); }; } })()`);
    /** One use of the gem, and everything about it for `ms`: milliseconds are from the call. */
    const useGem = async (ms: number): Promise<Record<string, unknown>> => {
      const sinceAttackDoneMs = lastAttackDoneAt ? Date.now() - lastAttackDoneAt : -1;
      const from = useLines.length;
      const shownFrom = await ev<number>(page, 'window.__rlShown.length');
      const refusedBefore = await refusals();
      if (aborted) throw new Error(`not using the gem: ${aborted}`);
      const at = Date.now();
      await ev(page, `window.__ac.gameUI.dragCallbacks.onUseObject(${gem})`);
      const inside = await until(page, async () => (await zone(page)) === 'inside', ms);
      const lines = useLines.slice(from).map((l) => ({ ms: l.at - at, line: l.line }));
      const shown = (await ev<Array<{ at: number; text: string }>>(page, `window.__rlShown.slice(${shownFrom})`)).map((t) => ({ ms: t.at - at, text: t.text }));
      const sent = lines.some((l) => l.line.includes(`Sent Use (0x0036) for entity 0x${gem.toString(16)}`));
      return { use: uses + 1, sinceAttackDoneMs, sent, inside, serverRefusedInCombat: (await refusals()) - refusedBefore, lines: lines.slice(0, 40), shown };
    };
    const tries: Array<Record<string, unknown>> = [];
    while (uses < 3 && !entered) {
      const from = attacks;
      swingingAtEntry = await until(page, () => attacks > from, 6000);
      const one = await useGem(6000);
      tries.push(one);
      log(`use ${JSON.stringify(one)}`);
      uses++;
      entered = !!one.inside;
    }
    const refusedInCombat = (await refusals()) - refusedFrom;
    if (!entered) {
      // Out of the dummies' reach, which stay alive: RynthAi leaves the combat stance, and the gem is used once more.
      await goTo(page, AWAY);
      swingingAtEntry = false;
      const last = await useGem(15_000);
      tries.push(last);
      log(`use ${JSON.stringify(last)}`);
      uses++;
      entered = !!last.inside;
    }
    if (!entered) {
      await stopRynthAi();
      record('R11', name, 'FAIL', { reason: 'the gem did not take the character inside', attackingOutside, uses, refusedInCombat, tries });
      return;
    }
    await sleep(page, 6000);
    // A step, so that the place the client last sent is the one in here: a new creature is claimed by being close to it.
    await page.keyboard.down('w');
    await sleep(page, 150);
    await page.keyboard.up('w');
    await sleep(page, 800);
    // Something Rynth's monster rules name, so that doing nothing means something: the Thread's own are ignored by them.
    const insideFoes = await spawn(page, 2).catch((e) => { log(`no creature inside: ${clean(e)}`); return [] as number[]; });
    const hostilesInside = (await alive(page)).filter((g) => insideFoes.includes(g)).length;
    const threadLines = await chatCount(page, LINE.thread);
    const had = new Set(await enchantments(page));
    const inside = activity(await watch(page, 15_000));
    const newEnchantmentsInside = (await enchantments(page)).filter((id) => !had.has(id)).length;
    await chat(page, '@dd end');
    let left = await until(page, async () => (await zone(page)) === 'outside', 90_000);
    if (!left) { await chat(page, FIELD); left = await until(page, async () => (await zone(page)) === 'outside', 20_000); }
    await sleep(page, 6000);
    await ensureFoes(page, 2, DUMMY);
    const after = activity(await watch(page, 15_000));
    record('R11', name, threadVerdict({ attackingOutside, entered, hostilesInside, threadLines, inside, newEnchantmentsInside, left, after }), {
      attackingOutside, entered, uses, refusedInCombat, swingingAtEntry, tries, hostilesInside, threadLines, inside, newEnchantmentsInside, left, after,
    });
    await stopRynthAi();
  });

  // Creatures that stood before RynthAi started. Age plays no part: Rynth's host forgets every object but the player and
  // carried items at a PlayerTeleport, and the server sends creatures again only once the client has lost sight of them.
  // So S1 to S3 must be attacked, and S4 (a jump after they were made) is a known limit that is recorded.
  // The creatures stay idle because the test character is not attackable as it comes; the distances show they stood.
  await step(page, 'standing', 'creatures that stood before RynthAi started', async () => {
    const toField = async (): Promise<void> => { if (!onSpot(await position(page), FIELD)) await goTo(page, FIELD); };
    const clear = async (): Promise<void> => {
      await removeDummies();
      for (const g of await alive(page, FOE.name)) await deleteCreature(page, g);
    };
    const hex = (n: number): string => `0x${n.toString(16)}`;
    const where = (ids: number[]): Promise<Array<{ id: string; metres: number | null }>> => Promise.all(ids.map(async (g) => {
      const m = await metresTo(page, g);
      return { id: hex(g), metres: Number.isFinite(m) ? round(m, 1) : null };
    }));
    /** Starts RynthAi, then waits for one of them to be attacked. */
    const attacked = async (ids: number[], ms = 30_000): Promise<Awaited<ReturnType<typeof seenAttacked>>> => {
      if (aborted) throw new Error(`not starting RynthAi: ${aborted}`);
      await startRynthAi(cmds.fightStart);
      return seenAttacked(page, ids, ms);
    };
    const relog = async (): Promise<void> => {
      if (aborted) throw new Error(`not logging out: ${aborted}`);
      await logOut(page);
      await sleep(page, 8000);
      await enterAgain(page);
      await sleep(page, 3000);
      // As after every relink: nothing of RynthAi's is taken to have survived the relog.
      await lockDown();
    };
    /** Stops, clears, stands on the field, and only then makes the creatures: no jump comes after unless `prepare` makes one. */
    const made = async <T>(prepare: () => Promise<number[]>, judge: (ids: number[], from: number) => Promise<T>): Promise<T> => {
      await stopRynthAi();
      await toField();
      await clear();
      const from = Date.now();
      return judge(await prepare(), from);
    };
    const mustBeAttacked = (id: string, name: string, prepare: () => Promise<number[]>): Promise<void> => made(prepare, async (ids, from) => {
      const before = await where(ids);
      const startedAfterMs = Date.now() - from;
      const seen = await attacked(ids);
      const jumps = jumpsSinceMade(copied, ids, from);
      record(id, name, standingVerdict({ stood: ids.length, attacked: seen.attacked, jumps }), { ...inHex(seen), jumps, targets: aimedSince(from), startedAfterMs, creatures: before, after: await where(ids), copiedToRynth: copiedObjects(copied, from) });
      await stopRynthAi();
    });
    try {
      await mustBeAttacked('S1', 'real monsters that stood idle for 2 minutes, no jump since they were made', async () => {
        const ids = await spawn(page, 2, FOE);
        await sleep(page, 120_000);
        return ids;
      });
      await mustBeAttacked('S2', 'the same monsters present at a login, no jump since', async () => {
        const ids = await spawn(page, 2, FOE);
        await relog();
        return ids;
      });
      await mustBeAttacked('S3', 'target dummies made 60 s earlier, no jump since', async () => {
        await ensureFoes(page, 2, DUMMY);
        await sleep(page, 60_000);
        return alive(page, DUMMY.name);
      });
      await made(() => spawn(page, 2, FOE), async (ids, from) => {
        // Onto the field's spot again: at most a couple of metres, so the creatures stay as near as in S1 to S3.
        await goTo(page, FIELD);
        const jumpSeen = copiedObjects(copied, from).some((c) => c.what === 'teleport');
        const before = await where(ids);
        const first = await attacked(ids);
        const again = async (act: () => Promise<void>): Promise<boolean> => {
          await stopRynthAi();
          await act();
          return (await attacked(ids, 20_000)).attacked;
        };
        const atOnce = 'S4: the creatures WERE attacked after a jump. Rynth has changed: its known limit may be gone.';
        if (first.attacked) { notices.push(atOnce); log(`!!!!!!!! ${atOnce}`); }
        let recovery: Awaited<ReturnType<typeof firstBack>> | null = null;
        let armError: string | null = null;
        try {
          if (!first.attacked) recovery = await firstBack([
            ['waiting 60 s more with RynthAi on', async () => (await seenAttacked(page, ids, 60_000)).attacked],
            ['walking away and back', () => again(async () => {
              for (const key of ['w', 's']) { await page.keyboard.down(key); await sleep(page, 3000); await page.keyboard.up(key); await sleep(page, 500); }
            })],
            ['out of sight for 35 s and back', () => again(async () => {
              await goTo(page, '@telepoi Holtburg');
              await sleep(page, 35_000);
              await goTo(page, FIELD);
            })],
            ['a relog', () => again(relog)],
          ]);
        } catch (e) {
          if (aborted) throw e;
          armError = clean(e);
          // Back to the field and into the world, for the clearing and the step after.
          await stopRynthAi().catch(() => {});
          if (!(await inWorld(page).catch(() => false))) await enterAgain(page).catch(() => {});
          await goTo(page, FIELD).catch(() => {});
        }
        record('S4', 'a short jump in the landblock after the monsters were made (a known limit of Rynth: recorded)', ids.length && jumpSeen && !armError ? 'RECORDED' : 'SKIPPED', {
          jumpSeen, attackedAtOnce: first.attacked, first: inHex(first), targets: aimedSince(from), recovery, error: armError, creatures: before, after: await where(ids).catch(() => null), copiedToRynth: copiedObjects(copied, from),
        });
        await stopRynthAi();
      });
    } finally {
      await stopRynthAi();
      await clear();
    }
  });

  // W: the server's switch. It is changed only after the server has answered for it, and restored on every path.
  await step(page, 'W', 'the server switch turns Rynth off and on', async () => {
    /** This run's own characters in the world while the tested page is in it. */
    const own = (): number => 1 + (second ? 1 : 0);
    const waiting = { ms: ALONE_WAIT_MS, every: 20_000, sleep: (ms: number) => sleep(page, ms) };
    const off = async (): Promise<string | null> => {
      const unavailable = switchUnavailable(policySeen);
      if (unavailable) return unavailable;
      await goTo(page, FIELD);
      const value = await fetchSwitch(page);
      const inWorldNow = await population(page);
      log(`the switch reads ${value}, world population ${inWorldNow}`);
      // Only the others are waited for: a switch that cannot be read, or is already off, will not change by waiting.
      if (!value) return switchRefusal({ value, population: inWorldNow, own: own(), othersOk });
      const stillThere = await untilAlone(async () => othersRefusal({ population: await population(page), own: own(), othersOk }), waiting);
      // Read again: somebody may have turned it off during the wait.
      return stillThere ?? switchRefusal({ value: await fetchSwitch(page), population: own(), own: own(), othersOk });
    };
    const why = await off();
    if (why) {
      switchNotRun = why;
      log(`!!!!!!!! W DID NOT RUN: ${why}`);
      skip('W0', 'the server answers for the switch', why);
      return;
    }
    record('W0', 'the server answers for the switch', 'PASS', { ...policySeen });
    // The step's own questions take their turn with the flips, and stop on an abort: a restore must not be typed over.
    const asking = <T>(fn: () => Promise<T>): Promise<T> => flips.run(async () => {
      if (aborted) throw new Error(`not asking: ${aborted}`);
      return fn();
    });
    // Looked for again before every off.
    const othersNow = (asker: Page, mine: number): Promise<string | null> =>
      untilAlone(async () => othersRefusal({ population: await asking(() => population(asker)), own: mine, othersOk }), waiting);
    /** Resolves when the server has answered, which is when it has the value: before any client hears of it. */
    const flip = (value: boolean, on: Page = page): Promise<'changed' | 'already' | null> => flips.run(async () => {
      if (aborted) throw new Error(`not flipping: ${aborted}`);
      let answer: 'changed' | 'already' | null = null;
      const type = async (): Promise<void> => { answer = await ask(on, `@modifybool ${SWITCH_KEY} ${value}`, parseChange); };
      if (value) {
        await type();
        // Read back on: there is nothing of this run's left to restore, and a later off is somebody else's.
        if ((await fetchSwitch(on)) === true) { switchOriginal = null; clearMarker(MARKER); }
      } else {
        switchOriginal = true;
        await flipAway(MARKER, true, await serverHere(page, pageUrl), log, type);
      }
      return answer;
    });
    // Out of the world and a reload are stopped by an abort, so that neither takes the page from under a restore.
    const leave = async (): Promise<void> => {
      if (aborted) throw new Error(`not logging out: ${aborted}`);
      await logOut(page);
    };
    const socketsMade = (): Promise<number> => ev(page, '(window.__rlSockets ?? []).length');
    const closedWithin = async (from: number): Promise<number | null> => (await until(page, async () => (await openSockets(page)) === 0, 10_000)) ? Date.now() - from : null;
    const settingOn = async (): Promise<boolean> => (await ev<string | null>(page, `localStorage.getItem('${SETTING}')`)) === '1';
    // Fresh creatures every time, made after any jump: Rynth's headless host forgets every object but the player and
    // carried items at a PlayerTeleport (0xF751), and the server does not send creatures again after a jump inside a
    // landblock. Stopped first, so they are made while it is stopped.
    let flipped = false;
    /** Read before every off, after any wait. True: the off is not to be done, and W ends here. */
    const stopW = async (asker: Page, id: string, name: string): Promise<boolean> => {
      const why = offStop(await asking(() => fetchSwitch(asker)), switchOriginal !== null);
      if (why) { switchNotRun = why; skip(id, name, why); return true; }
      flipped = true;
      return false;
    };
    const hitsRise = async (): Promise<boolean> => { const from = hits; return until(page, () => hits > from, 10_000); };
    const fights = async (): Promise<boolean> => {
      await stopRynthAi();
      await removeDummies();
      return (await startFight()).before.hits > 0;
    };
    try {
      // W1
      const wFrom = Date.now();
      const fought = await fights();
      const offBefore = await chatCount(page, LINE.serverOff);
      const lostBefore = await chatCount(page, LINE.lost);
      const ready = await flipInAFight({ others: () => othersNow(page, own()), rose: hitsRise, fight: fights });
      if (ready.why) { switchNotRun = ready.why; skip('W1', 'off in the middle of a fight', ready.why); return; }
      if (await stopW(page, 'W1', 'off in the middle of a fight')) return;
      const openAtFlip = await openSockets(page);
      const t0 = Date.now();
      const offAnswer = await flip(false);
      const closedMs = await closedWithin(t0);
      await sleep(page, Math.max(0, t0 + 2000 - Date.now()));
      const after = activity(await watch(page, 10_000));
      const aliveAfter = (await alive(page, DUMMY.name)).length;
      const row = await iconStatus(page);
      const settingKept = await settingOn();
      const hitsBefore = hits;
      await autoRunHook(page, true);
      const autoStarted = await until(page, async () => (await autoPressed(page)) === 'true', 5000);
      const autoHit = await until(page, () => hits > hitsBefore, 10_000);
      await autoRunHook(page, false);
      const autoStopped = await until(page, async () => (await autoPressed(page)) === 'false', 5000);
      await ev(page, "window.acDebug.cancelAttack(); window.acDebug.combatMode('peace')");
      const w1 = { fought, rising: ready.rising, autoHit, openAtFlip, closedMs, after, aliveAfter, row, offRow: LINE.serverOff, offLines: (await chatCount(page, LINE.serverOff)) - offBefore,
        lostLines: (await chatCount(page, LINE.lost)) - lostBefore, ticked: settingKept, autoStarted, autoStopped };
      record('W1', 'off in the middle of a fight', offVerdict(w1), { ...w1, offAnswer, targets: aimedSince(wFrom) });

      // W2
      const madeBefore = await socketsMade();
      await leave();
      await sleep(page, 8000);
      await enterAgain(page);
      await ensureFoes(page, 2, DUMMY);
      const still = { socketsMade: (await socketsMade()) - madeBefore, open: await openSockets(page), after: activity(await watch(page, 10_000)) };
      record('W2', 'still off through character select', stillOffVerdict(still), still);

      // W3
      const onBefore = await chatCount(page, LINE.serverOnAgain);
      const inWorldFrom = await socketsMade();
      const onAnswer = await flip(true);
      await sleep(page, 8000);
      const onLines = (await chatCount(page, LINE.serverOnAgain)) - onBefore;
      const socketsInWorld = (await socketsMade()) - inWorldFrom;
      const openAtSelect = await relink(page);
      // Its macro was never told to stop: the link was closed under it.
      await stopRynthAi();
      await lockDown();
      const from3 = Date.now();
      const foughtAgain = await fights();
      const w3 = { onLines, socketsInWorld, openAtSelect, row: await iconStatus(page), foughtAgain };
      record('W3', 'on again: nothing in the world, linked at character select', onAgainVerdict(w3), { ...w3, onAnswer, targets: aimedSince(from3) });
      await stopRynthAi();

      // W6: the dummies of W3 stand through an off and an on, with no jump between, and are fought again.
      const stood = await alive(page, DUMMY.name);
      const openBefore6 = await openSockets(page);
      const inTheWay6 = await othersNow(page, own());
      if (inTheWay6) skip('W6', 'dummies that stood through an off and on', inTheWay6);
      else {
        if (await stopW(page, 'W6', 'dummies that stood through an off and on')) return;
        const from6 = Date.now();
        const offAnswer6 = await flip(false);
        const closed6 = await closedWithin(Date.now());
        const onAnswer6 = await flip(true);
        await sleep(page, 3000);
        await relink(page);
        await stopRynthAi();
        await lockDown();
        await startRynthAi(cmds.fightStart);
        const seen = await seenAttacked(page, stood, 30_000);
        const jumps = jumpsSinceMade(copied, stood);
        const w6 = { openBefore: openBefore6, offAnswer: offAnswer6, onAnswer: onAnswer6, closedMs: closed6, stood: stood.length, attacked: seen.attacked, jumps };
        record('W6', 'dummies that stood through an off and on', stoodThroughSwitchVerdict(w6), {
          ...w6, seen: inHex(seen), ids: stood.map(hexId), targets: aimedSince(from6), copiedToRynth: copiedObjects(copied, from6),
        });
        await stopRynthAi();
      }

      // W4: this page cannot type at character select, so the second Admin session flips the switch there.
      if (!second) skip('W4', 'off and on at character select', 'needs a second Admin session to flip the switch while this page is at character select: --second-admin <account>');
      else {
        const other = second;
        await leave();
        await until(page, async () => (await openSockets(page)) === 1, 20_000);
        const inTheWay = await othersNow(other, 1);
        if (inTheWay) skip('W4', 'off and on at character select', inTheWay);
        else {
          if (await stopW(other, 'W4', 'off and on at character select')) { await enterAgain(page); return; }
          const openBefore = await openSockets(page);
          // The 2 s start when the server has the new value, not when the command was typed.
          const serverHasIt = (await flip(false, other)) === 'changed';
          const closedMs4 = serverHasIt ? await closedWithin(Date.now()) : null;
          await flip(true, other);
          const reopened = await until(page, async () => (await openSockets(page)) === 1, 20_000);
          const w4 = { openBefore, serverHasIt, closedMs: closedMs4, reopened, row: '' };
          await enterAgain(page);
          w4.row = await iconStatus(page);
          record('W4', 'off and on at character select', atSelectVerdict(w4), w4);
        }
        if (inTheWay) await enterAgain(page);
      }

      // W5: RynthAi is left running into the switch, and into a fresh page.
      await goTo(page, FIELD);
      // W4 linked again: stop and lock down as W3 did before anything fights.
      await stopRynthAi();
      await lockDown();
      const from5 = Date.now();
      const fought5 = await fights();
      const ready5 = await flipInAFight({ others: () => othersNow(page, own()), rose: hitsRise, fight: fights });
      if (ready5.why) { skip('W5', 'a fresh page with the switch off', ready5.why); return; }
      if (await stopW(page, 'W5', 'a fresh page with the switch off')) return;
      const offAnswer5 = await flip(false);
      await closedWithin(Date.now());
      await leave();
      const framesFrom = rynthFrames.length;
      const answersFrom = policySeen.policyAnswers;
      if (aborted) throw new Error(`not reloading: ${aborted}`);
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
      // No reload from the wait: it would take the page from under a restore.
      if (!(await waitForCharSelect(page, { timeoutMs: 120_000, reloadEveryMs: 0, pollMs: 500 }))) throw new Error('no character select after the reload');
      await sleep(page, 3000);
      const attacksFrom = attacks;
      await enterAgain(page);
      // A new page: judged again before the first admin command.
      await assertLocalCrowdPage(page);
      await ensureFoes(page, 2, DUMMY);
      const quietAfter = activity(await watch(page, 15_000));
      const sockets = await ev<Array<{ openedAt: number; closedAt: number }>>(page, '(window.__rlSockets ?? []).map((s) => ({ openedAt: s.__rl.openedAt, closedAt: s.__rl.closedAt }))');
      const frames = rynthFrames.slice(framesFrom);
      const byType = (fromPage: boolean): Record<string, number> => frames.filter((f) => f.fromPage === fromPage).reduce<Record<string, number>>(
        (out, f) => ({ ...out, [`0x${f.type.toString(16).padStart(2, '0')}`]: (out[`0x${f.type.toString(16).padStart(2, '0')}`] ?? 0) + 1 }), {});
      const w5 = {
        fought: fought5 && ready5.rising, socketsMade: sockets.length, newAnswers: policySeen.policyAnswers - answersFrom, row: await iconStatus(page), offRow: SWITCH_LINES.off,
        rynthRunning: rynth.running, after: quietAfter, openAtEnd: await openSockets(page), attacksSinceEntry: attacks - attacksFrom,
      };
      record('W5', 'a fresh page with the switch off', freshPageVerdict(w5), {
        ...w5,
        offAnswer: offAnswer5,
        targets: aimedSince(from5),
        socketOpenMs: sockets.map((x) => (x.openedAt && x.closedAt ? Math.round(x.closedAt - x.openedAt) : null)),
        toRynthBeforeTheClose: byType(true), fromRynthBeforeTheClose: byType(false),
      });
    } finally {
      if (switchOriginal !== null) await restoreSwitch(page, pageUrl);
      else if (flipped && !aborted) {
        // Put back and read back when this run turned it on. Off now means somebody else: it is left.
        const value = await fetchSwitch(page);
        record('WR', 'the server switch reads on at the end', value ? 'PASS' : 'SKIPPED', { readBack: value, wrote: false });
      }
    }
  });
}

async function main(): Promise<number> {
  if (!script || !existsSync(script)) { console.error('[rl-real] --real <run-rynth.sh> is required and must exist'); return 2; }
  const commandsFile = arg('--commands');
  const cmds: RynthCommands = commandsFile ? parseCommands(JSON.parse(readFileSync(commandsFile, 'utf8'))) : DEFAULT_COMMANDS;
  const url = gameUrl({ autoenter: false, params: [['fastboot', '0'], ['diag', '1'], ...(withWindows ? [['rynthwindows', '1'] as [string, string]] : [])] });
  // Admin commands go to whatever server the URL names, and Rynth plays on it: anything but the local one ends here.
  assertLocalTarget('rl-real', url);
  try { assertLocalCrowdTarget(url); } catch (e) { console.error(`[rl-real] refusing non-local target: ${clean(e)}`); return 2; }
  // Said before anything that can fail or log in: an earlier run may have left the switch off.
  const busy = startCheck(MARKER, log);
  if (busy) { console.error(`[rl-real] ${busy}`); return 2; }
  // The same account twice would have the server boot the tested session.
  if (secondName && secondName.toLowerCase() === accountOf(url)?.toLowerCase()) { console.error('[rl-real] --second-admin must be another account than the tested one'); return 2; }
  if (!(await portFree(PORT))) { console.error(`[rl-real] port ${PORT} is in use: another Rynth or bridge is running, and this run would talk to it`); return 2; }

  let session;
  let pressed = false;
  try {
    session = await enterWorld({
      ...sessionArgs(), url, needsStaff: true, initScript: WORLD_SCRIPT, reloadEveryMs: 0, timeoutMs: 240_000, pollMs: 500,
      // The URL asks for no autoenter, so the run presses Enter at character select itself.
      onPoll: async (page) => {
        if (!pressed && (await isTrue(page, AT_CHAR_SELECT_JS))) pressed = !!(await ev(page, PRESS_CHARSEL_ENTER_JS));
      },
    });
  } catch (e) { console.error(`[rl-real] rig fault: ${clean(e)}`); return 2; }
  const { browser, page, url: pageUrl } = session;
  try { await assertLocalCrowdPage(page); } catch (e) {
    console.error(`[rl-real] ${clean(e)}`);
    await browser.close().catch(() => {});
    return 2;
  }

  const rynth = new RynthProcess(script, PORT);
  let rigFault = false;
  let permission: Record<string, string> = {};
  let cleanup: { deleted: number; left: string[] } | null = null;
  let finishing: Promise<void> | null = null;
  const writeReport = (): void => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(resolve(OUT, 'real-report.json'), JSON.stringify({
      tool: 'live RynthLink check with the real Rynth', at: new Date().toISOString(), run, exit: exitCode(steps, rigFault), rigFault, only: only ?? null, permission, createdCreatures: [...spawned.keys()], steps, cleanup,
    }, null, 2));
  };
  /** Rynth first, so that nothing acts while things are deleted; then the game; then the setting and the port. */
  const finish = (graceMs = 0): Promise<void> => finishing ??= (async () => {
    aborted ||= 'the run is finishing';
    // First, and before anything slow: a switch left off is off for everybody on the server.
    await restoreSwitch(page, pageUrl);
    // Under a signal the sender kills after its grace (30 s for the queue): stop quickly and clean what matters first.
    await rynth.close(graceMs ? 3000 : undefined).catch(() => false);
    const value = await ev<string | null>(page, `(localStorage.removeItem('${SETTING}'), localStorage.getItem('${SETTING}'))`).catch((e) => clean(e));
    record('S', 'the RynthLink setting is off again', verdictOf(value === null), { readBack: value });
    writeReport();
    let error = '';
    try { cleanup = await cleanUp(page, hurriedBy, writeReport); } catch (e) { error = clean(e); }
    record('C', 'cleanup removes everything the run made', cleanupVerdict(cleanup), cleanup ? { ...(cleanup as { deleted: number; left: string[] }) } : { error });
    writeReport();
    const free = await portFree(PORT);
    record('P', 'Rynth is stopped and its port free', verdictOf(!rynth.running && free), { running: rynth.running, portFree: free });
    writeReport();
  })();
  let other: Awaited<ReturnType<typeof openSecond>> = null;
  const closeAll = async (): Promise<void> => { await other?.browser.close().catch(() => {}); await browser.close().catch(() => {}); };
  /** A signal, a crash or a hang-up: everything goes through finish(), within the sender's grace. */
  const cutShort = async (reason: string): Promise<void> => {
    aborted = reason;
    rigFault = true;
    hurriedBy = Math.min(hurriedBy, Date.now() + 22_000);
    log(`${reason}: restoring, stopping Rynth and cleaning up`);
    try { await finish(20_000); } finally { await closeAll(); }
  };
  const onSignals = (): void => takeSignals(process, () => cutShort('interrupted by a signal'));
  const onCrashes = (): void => takeCrashes(process, (e) => cutShort(`crashed: ${clean(e)}`));
  onSignals();
  onCrashes();

  try {
    const stamp = await ev<string>(page, `document.querySelector('meta[name="acjs-agent"]')?.getAttribute('content') ?? ''`);
    if (stamp !== 'on') throw new Error('this page is not an agent test build, so it has no RynthLink: start the dev server with ACJS_AGENT_TEST_BUILD=1');
    permission = await allowLocalNetwork(page, pageUrl);
    log(`browser permission for this computer: ${JSON.stringify(permission)}`);
    log(`server: ${JSON.stringify(await serverHere(page, pageUrl))}`);
    // Which build answers is read at every start: it changes under a run that is weeks or minutes old.
    Object.assign(run, await readServer(page));
    record('B', 'the server build that answers', run.serverBuild ? 'PASS' : 'SKIPPED', { ...run });
    const found = await recoverThenOpen({
      wantOpen: wanted('W'),
      recover: async () => {
        const recovered = recoverMarker(MARKER, {
          here: () => serverHere(page, pageUrl), routesFor: (original) => switchRoutes(original, pageOps(page, pageUrl, second)), say: log, deadline: () => hurriedBy,
        });
        // A signal during the restore waits for it, as it does for any other restore.
        restoring = recovered.then(() => {}).finally(() => { restoring = null; });
        return recovered;
      },
      open: async () => {
        if (!secondName) return;
        // A second browser brings the driver's and the library's own handlers back.
        const rearm = (): void => { onSignals(); onCrashes(); };
        other = await openSecond(page, secondName, rearm);
        second = other?.page ?? null;
        rearm();
      },
    });
    if (found !== 'none') record('WR', 'a switch an earlier run left changed is restored', verdictOf(found === 'restored'), { found });
    if (found === 'refused') throw new Error('a marker that is not acted on by itself is there: see above');
    if (found === 'left-off') {
      switchLeftOff = true;
      throw new Error('the switch an earlier run left changed could not be put back');
    }
    listen(page);
    await page.addInitScript(WATCH_SOCKETS);
    // Out of the world before the reload, or the server still has the character in it.
    await logOut(page);
    await ev(page, `localStorage.setItem('${SETTING}', '1')`);
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    if (!(await waitForCharSelect(page, { timeoutMs: 120_000, reloadEveryMs: 40_000, reloadVia: 'goto', url: pageUrl, pollMs: 500 }))) throw new Error('no character select after the reload');
    await enterAgain(page);
    // The reload made a new connection: what it holds is judged again, before the first admin command.
    await assertLocalCrowdPage(page);

    const state = await ensureRequiredState(page, parseRequirements(['god']).ok);
    log(formatStateResult('after', state.after));
    if (!state.after.ok) throw new Error('the character is not in god mode');
    await goTo(page, FIELD);
    if (!(await inWorld(page))) throw new Error('not in the world: what the character has cannot be read');
    if (cleanupOnly && plant) await plantLeftovers(page);
    const had = [...(await carried(page)).map((i) => i.guid), ...(await ev<number[]>(page, 'window.__ac.playerState.equipment.getAll().map((i) => i.id >>> 0)'))];
    for (const guid of leftovers) if (had.includes(guid)) made.set(guid, '');
    await removeLeftovers(page);
    snapshot = { pack: new Set(had.filter((g) => !leftovers.includes(g))), corpses: new Set((await objects(page)).filter((o) => o.name === CORPSE).map((o) => o.guid)) };
    if (cleanupOnly) {
      const stillThere = (await carried(page)).filter((i) => leftovers.includes(i.guid)).map((i) => i.guid);
      const foundNamed = leftovers.filter((g) => had.includes(g)).length;
      // A run that names only creatures has nothing to say about the pack.
      if (!leftovers.length) skip('F', 'what earlier runs left in the pack is gone', 'no --leftovers given');
      else record('F', 'what earlier runs left in the pack is gone', verdictOf(leftovers.length > 0 && foundNamed === leftovers.length && stillThere.length === 0), { named: leftovers.length, foundNamed, stillThere });
      // With no creature named there is nothing to say about creatures.
      if (namedCreatures.length) await sweep(page);
      else skip('K', 'no named creature of an earlier run is left near the field', 'no --creatures given');
    } else {
      for (const gear of GEAR) {
        await chat(page, `@ci ${gear.wcid}`);
        let got = 0;
        await until(page, async () => !!(got = (await carried(page)).find((i) => i.name === gear.name && !snapshot!.pack.has(i.guid))?.guid ?? 0), 8000);
        if (got) made.set(got, gear.type);
        if (gear.wield) await ev(page, `window.acDebug.wieldByName(${JSON.stringify(gear.name)})`);
        await sleep(page, 2000);
      }
      log(`worn: ${(await worn(page)).includes(GEAR[0].name) ? 'the sword' : 'no sword'}`);
      for (const id of cmds.spells) {
        if (await ev<boolean>(page, `window.__ac.magicController.knownSpells.some((s) => (s.id >>> 0) === ${id})`)) continue;
        taught.push(id);
        await chat(page, `@addspell ${id}`);
        await sleep(page, 700);
      }
      // Pool characters carry no spell components; "on" is the server's default and what cleanup restores.
      // Noted before it is sent, so that cleanup restores it even if the answer is missed.
      compsSwitchedOff = true;
      if (!(await answered(page, '@requirecomps off', LINE.compsOff))) log('no answer to @requirecomps off');

      runDeadline = Date.now() + maxMinutes * 60_000;
      await steps_(page, cmds, rynth, pageUrl);
    }
  } catch (e) {
    rigFault = true;
    console.error(`[rl-real] rig fault: ${scrub(String((e as Error)?.stack ?? e)).slice(0, 900)}`);
  } finally {
    await finish();
    await closeAll();
  }
  if (switchNotRun) log(`!!!!!!!! W DID NOT RUN: ${switchNotRun}`);
  // A run of W alone that could not run it must not read as a pass.
  if (wOnlyNotGreen(only ?? null, steps, switchNotRun)) rigFault = true;
  const code = exitCode(steps, rigFault);
  for (const line of notices) log(`!!!!!!!! ${line}`);
  log(`exit ${code}, ${steps.filter((x) => x.verdict === 'SKIPPED').length} step(s) skipped, ${steps.filter((x) => x.verdict === 'FAIL').length} failed`);
  if (switchLeftOff) log(LEFT_OFF_BANNER(true, MARKER));
  return code;
}

process.exit(await main());

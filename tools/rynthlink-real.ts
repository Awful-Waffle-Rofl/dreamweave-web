/**
 * The live check of RynthLink with the real Rynth. Unlike tools/rynthlink-live.ts, nothing here plays Rynth: the script
 * named by `--real` runs Rynth and its browser bridge, and the page's own connector links to it. No test hook and no
 * scripted frames. Every verdict comes from what the page shows and what the server sends, never from Rynth's word.
 *
 *   npx tsx tools/rynthlink-real.ts --real <run-rynth.sh> [--commands <json>] [--only R3,R4]
 *
 * The script is started with `--origin <page origin>`, prints `READY ...` when a page can connect, stays in the
 * foreground and stops everything on SIGTERM. It wipes `suite/` beside it at every start, so the monster rules and the
 * walk route are written there after READY and before the character enters. What is typed to drive RynthAi is in
 * tools/lib/rynthlink-real-lib.ts (DEFAULT_COMMANDS); `--commands <json>` replaces any of it. The script is never given
 * `--record`.
 *
 * Runs only through the sim queue, on the machine the script may run on, behind tools/acgl2-live-twin.sh, against a
 * local server only. It puts the character in god mode, where it stays. R11 needs an Admin account (`@dd give`).
 * Writes verification/rynthlink/real-report.json: counts and ids, never chat text. Exit 0: nothing failed. 1: a step or
 * the cleanup failed. 2: rig fault.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { AT_CHAR_SELECT_JS, PRESS_CHARSEL_ENTER_JS, REPO, enterWorld, gameUrl, isTrue, redactSecrets, sessionArgs, waitForCharSelect } from './lib/game-session.ts';
import { assertLocalTarget, sessionEventKind } from './lib/perf-measure-lib.ts';
import { assertLocalCrowdPage, assertLocalCrowdTarget } from './lib/crowd-spawn.ts';
import { ensureRequiredState, formatStateResult, parseRequirements } from './lib/required-state.ts';
import { RynthProcess, portFree } from './lib/rynth-process.ts';
import {
  answered, autoPressed, autoRunHook, carried, chat, chatCount, ev, objects, rowStatus, settingsRow, sleep, until, worn, zone,
} from './lib/rynthlink-page.ts';
import { cleanupVerdict, exitCode, pickCreated, round, takeSignals, verdictOf, withoutSecrets, type StepResult } from './lib/rynthlink-live-lib.ts';
import {
  DEFAULT_COMMANDS, activity, buffVerdict, commandsVerdict, fightVerdict, fileNameOf, hasManaStone, killedVerdict, linkVerdict, longestStill, lootVerdict,
  metres, monsterRules, navFile, optionAnswer, parseCommands, quiet, refusesVerdict, routeVerdict, soakVerdict, stopVerdict, takenFromCorpses, threadVerdict, type RynthCommands, type Sample,
} from './lib/rynthlink-real-lib.ts';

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
const GEAR = [{ wcid: 352, name: 'Short Sword', wield: true }, { wcid: 2472, name: 'Wand', wield: false }];
const LINE = {
  connected: 'Rynth is connected. Type /ra help for its commands.',
  lost: 'Rynth disconnected. Log out to character select to connect again.',
  blocked: 'Auto Fight and Patrol are off while Rynth is connected.',
  thread: 'Rynth is off inside Threads.',
  compsOff: 'You can now cast spells without components.',
  compsOn: 'You can no longer cast spells without components.',
};

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const script = arg('--real');
const only = arg('--only')?.split(',');
const wanted = (id: string): boolean => !only || only.includes(id);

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
  window.WebSocket = class extends Real { constructor(url, protocols) { super(url, protocols); if (String(url).includes(':${PORT}')) window.__rlSockets.push(this); } }; })()`;

function listen(page: Page): void {
  page.on('console', (m) => {
    const text = m.text();
    if (/\[CommenceAttack\]/.test(text)) attacks++;
    const server = /\[AC\] ServerName .{1,3} world="([^"\\/]+)"/.exec(text);
    if (server && !server[1].includes('..')) worldName = server[1];
    const view = /\[AC\] ViewContents: container=0x([0-9a-f]+) \d+ items: \[(.*)\]/i.exec(text);
    if (view) viewed.set(parseInt(view[1], 16) >>> 0, [...view[2].matchAll(/0x([0-9a-f]+)/gi)].map((g) => parseInt(g[1], 16) >>> 0));
    if (sessionEventKind(text) === 'login-complete') logins++;
  });
  page.on('pageerror', (e) => { pageErrors++; log(`page error: ${clean(e)}`); });
  page.on('websocket', (ws) => {
    if (ws.url().includes(`:${PORT}`)) return;
    ws.on('framesent', (f) => { sentFrames?.push(Buffer.from(f.payload)); });
  });
}

const openSockets = (page: Page): Promise<number> => ev(page, '(window.__rlSockets ?? []).filter((s) => s.readyState === 1).length');
const waitingBytes = (page: Page): Promise<number> => ev(page, '(window.__rlSockets ?? []).filter((s) => s.readyState === 1).reduce((n, s) => n + s.bufferedAmount, 0)');
/** Where the page last told the server the character is. */
const position = async (page: Page): Promise<Sample> => {
  const f = await ev<{ cellId: number; x: number; y: number } | null>(page, 'window.__ac.movementSync?.lastSentFrame ?? null');
  return { t: Date.now(), cell: f?.cellId ?? 0, x: f?.x ?? 0, y: f?.y ?? 0, attacks };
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

const spawned = new Set<number>();
const corpsesAtStart = new Set<number>();
const packAtStart = new Set<number>();
const taught: number[] = [];
let compsSwitchedOff = false;
let aborting = false;

const corpses = async (page: Page): Promise<number[]> => (await objects(page)).filter((o) => o.name === CORPSE && !corpsesAtStart.has(o.guid)).map((o) => o.guid);
const alive = async (page: Page): Promise<number[]> => (await objects(page)).filter((o) => spawned.has(o.guid)).map((o) => o.guid);

async function spawnOne(page: Page): Promise<number> {
  if (aborting) throw new Error('interrupted');
  const list = async () => (await objects(page)).filter((o) => (o.type & 0x10) !== 0);
  const before = new Set((await list()).map((o) => o.guid));
  const fresh = async () => (await list()).filter((o) => !before.has(o.guid));
  await chat(page, `@create ${FOE.wcid}`);
  await until(page, async () => pickCreated(await fresh(), FOE.name).candidates > 0, 8000);
  // A moment for a second one to show: with two, neither can be taken for this run's.
  await sleep(page, 1000);
  const picked = pickCreated(await fresh(), FOE.name);
  if (picked.guid === null) throw new Error(`weenie ${FOE.wcid}: ${picked.candidates} new objects called ${FOE.name}, one wanted`);
  spawned.add(picked.guid);
  return picked.guid;
}
const spawn = async (page: Page, n: number): Promise<number[]> => { const out: number[] = []; for (let i = 0; i < n; i++) out.push(await spawnOne(page)); return out; };
/** At least `n` of the run's creatures alive. */
const ensureFoes = async (page: Page, n: number): Promise<void> => { const have = (await alive(page)).length; if (have < n) await spawn(page, n - have); };

/** How many new chat lines hold `text` once it has had time to come. */
async function saidAfter(page: Page, text: string, act: () => Promise<void>, ms = 3000): Promise<number> {
  const before = await chatCount(page, text);
  await act();
  await until(page, async () => (await chatCount(page, text)) > before, ms);
  return (await chatCount(page, text)) - before;
}

/** Stops the run before RynthAi could drain the pack into a mana stone. */
async function noManaStones(page: Page): Promise<void> {
  if (!hasManaStone((await carried(page)).map((i) => i.name))) return;
  await typeLine(page, '/ra stop');
  aborting = true;
  throw new Error('a mana stone is in the pack: RynthAi would destroy items into it, so the run stops');
}

async function goTo(page: Page, spot: string): Promise<void> {
  await chat(page, spot);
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
  await sleep(page, 700);
  if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== guid) return false;
  await chat(page, '@delete Creature');
  return until(page, async () => !(await objects(page)).some((o) => o.guid === guid), 5000);
}

/** Clears the health target, appraises `guid` and deletes it, as a `type` when one is known. Whether `gone` came true. */
async function deleteThing(page: Page, self: number, guid: number, type: string, gone: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (self) await ev(page, `window.acDebug.select(${self})`);
    await sleep(page, 600);
    await page.keyboard.press('Escape');
    await sleep(page, 600);
    if ((await ev<number>(page, '(window.acDebug.getTarget() ?? 0) >>> 0')) !== 0) continue;
    await ev(page, `window.__ac.gameUI.onExamineObject(${guid})`);
    await sleep(page, 900);
    await chat(page, type ? `@delete ${type}` : '@delete');
    const ok = await until(page, gone, 5000);
    await page.keyboard.press('Escape');
    if (ok) return true;
  }
  return false;
}

/** Creatures, then corpses, then everything that is in the pack or worn and was not before; then what was switched. */
async function cleanUp(page: Page): Promise<{ deleted: number; left: string[] }> {
  if (await ev<boolean>(page, PRESS_CHARSEL_ENTER_JS).catch(() => false)) await sleep(page, 15_000);
  await autoRunHook(page, false).catch(() => {});
  await ev(page, "window.acDebug.cancelAttack(); window.acDebug.combatMode('peace')");
  if ((await zone(page)) === 'inside') { await chat(page, '@dd end'); await until(page, async () => (await zone(page)) === 'outside', 90_000); }
  await goTo(page, FIELD);
  const left: string[] = [];
  let deleted = 0;
  const present = async (guid: number): Promise<boolean> => (await objects(page)).some((o) => o.guid === guid);
  for (const guid of await alive(page)) if (await deleteCreature(page, guid)) deleted++; else left.push(`creature ${guid}`);
  const self = await ev<number>(page, `(window.acDebug.getObjects().find((o) => (o.guid >>> 28) === 5 && o.name === window.__ac.playerState.name)?.guid ?? 0) >>> 0`);
  for (const guid of await corpses(page)) {
    if (await deleteThing(page, self, guid, 'Corpse', async () => !(await present(guid)))) deleted++; else left.push(`corpse ${guid}`);
  }
  await ev(page, `(() => { const keep = new Set(${JSON.stringify([...packAtStart])}); const seen = new Set();
    for (let bit = 0; bit < 31; bit++) { const item = window.__ac.playerState.equipment.getSlot(1 << bit);
      if (item && !keep.has(item.id >>> 0) && !seen.has(item.id)) { seen.add(item.id); window.acDebug.unwield(1 << bit); } } })()`);
  await sleep(page, 2000);
  for (const item of await carried(page)) {
    if (packAtStart.has(item.guid)) continue;
    const gone = async () => !(await carried(page)).some((i) => i.guid === item.guid);
    if (await deleteThing(page, self, item.guid, '', gone)) deleted++; else left.push(`item ${item.guid}`);
  }
  for (const id of taught) if (!(await answered(page, `@removespell ${id}`, 'removed from spellbook.'))) left.push(`spell ${id} may still be known`);
  if (compsSwitchedOff && !(await answered(page, '@requirecomps on', LINE.compsOn))) left.push('spell components still not required');
  return { deleted, left };
}

async function step(page: Page, id: string, name: string, body: () => Promise<void>): Promise<void> {
  if (aborting || !wanted(id)) return;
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
/** Back to character select, where the connector links; then in again. Returns the sockets open before entering. */
async function relink(page: Page): Promise<number> {
  await logOut(page);
  await until(page, async () => (await openSockets(page)) === 1, 20_000);
  const open = await openSockets(page);
  await enterAgain(page);
  await sleep(page, 2000);
  return open;
}
const rowNow = async (page: Page): Promise<string> => {
  await settingsRow(page);
  const text = await rowStatus(page);
  await ev(page, "window.__ac.gameUI.toggleOptionsPage('gameplay')");
  return text;
};

async function steps_(page: Page, cmds: RynthCommands, rynth: RynthProcess, origin: string): Promise<void> {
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

  /**
   * Rynth started and linked: READY, then this run's monster rules and route (the script wipes its suite folder at
   * every start), then out to character select and in again, then the lock-down before anything else is typed.
   */
  const startAndLink = async (): Promise<{ ok: boolean; reason: string; seconds: number; openAtSelect: number; asked: number; confirmed: number }> => {
    await goTo(page, FIELD);
    const who = await ev<string>(page, 'String(window.__ac.playerState.name)');
    const z = await ev<number>(page, 'window.__ac.movementSync?.lastSentFrame?.z ?? 126');
    const started = await rynth.start(origin);
    if (!started.ok) return { ...started, openAtSelect: 0, asked: 0, confirmed: 0 };
    const suite = join(dirname(script!), 'suite', 'RynthAi');
    mkdirSync(join(suite, 'MonsterProfiles', worldName), { recursive: true });
    writeFileSync(join(suite, 'MonsterProfiles', worldName, `${fileNameOf(who)}.json`), monsterRules(FOE.name));
    mkdirSync(join(suite, 'NavProfiles'), { recursive: true });
    writeFileSync(join(suite, 'NavProfiles', 'walk.nav'), navFile(FIELD_CELL, ROUTE_POINTS, z));
    const openAtSelect = await relink(page);
    return { ...started, openAtSelect, ...(await lockDown()) };
  };
  let linked = false;

  // R1 and the lock-down are what the rest stands on: they always run.
  try {
    await noManaStones(page);
    const before = { openSockets: await openSockets(page), row: await rowNow(page) };
    const connectedBefore = await chatCount(page, LINE.connected);
    const up = await startAndLink();
    if (!up.ok) throw new Error(`Rynth did not start: ${up.reason}`);
    const connectedLines = (await chatCount(page, LINE.connected)) - connectedBefore;
    const row = await rowNow(page);
    const verdict = linkVerdict({ before, openAtSelect: up.openAtSelect, row, connectedLines });
    record('R1', 'the page links itself to the real Rynth', verdict, { before, readyAfterS: up.seconds, openAtSelect: up.openAtSelect, row, connectedLines });
    record('L', 'RynthAi is locked down before anything starts', verdictOf(up.asked > 0 && up.confirmed === up.asked), {
      optionsAsked: up.asked, optionsConfirmed: up.confirmed, worldFolder: worldName,
    });
    linked = verdict === 'PASS' && up.confirmed === up.asked;
  } catch (e) { record('R1', 'the page links itself to the real Rynth', 'FAIL', { error: clean(e) }); }
  if (!linked) throw new Error('not linked and locked down: no later step would mean anything');

  await step(page, 'R2', 'commands typed by the player are answered and stay off the server', async () => {
    await goTo(page, FIELD);
    const q0 = await chatLines(page);
    await sleep(page, 4000);
    const quietLines = (await chatLines(page)) - q0;
    const answers: Array<{ newLines: number; sentToServer: boolean }> = [];
    for (const line of cmds.answers) {
      sentFrames = [];
      const from = await chatLines(page);
      await typeLine(page, line);
      await sleep(page, 4000);
      answers.push({ newLines: await newLines(page, from, line), sentToServer: sentFrames.some((f) => f.includes(line)) });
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

  const corpseItems = new Map<number, string>();
  const stacksBefore = new Map<string, number>();
  let guidsBefore = new Set<number>();
  /** What the server has shown inside this run's corpses, by name. */
  const noteCorpseItems = async (): Promise<void> => {
    for (const corpse of await corpses(page)) {
      for (const guid of viewed.get(corpse) ?? []) if (!corpseItems.has(guid)) corpseItems.set(guid, await nameOf(page, guid));
    }
  };

  await step(page, 'R4', 'RynthAi kills without player input', async () => {
    const name = 'RynthAi kills without player input';
    await goTo(page, FIELD);
    await ev(page, "window.acDebug.combatMode('peace')");
    for (const i of await pack(page)) stacksBefore.set(i.name, (stacksBefore.get(i.name) ?? 0) + i.count);
    guidsBefore = new Set((await pack(page)).map((i) => i.guid));
    const others = await otherHostiles(page, spawned, 40);
    const foes = await spawn(page, 5);
    // The same check, not leaving ours out: a count of nothing must not be a check that sees nothing.
    const seenByTheCheck = await otherHostiles(page, new Set(), 40);
    const quietBefore = quiet(activity(await watch(page, 6000)));
    const attacksFrom = attacks;
    const from = Date.now();
    const rulesBefore = await chatCount(page, 'Priority 0 now means');
    const macroStarted = await startRynthAi([...cmds.lootStart, ...cmds.fightStart]);
    // From here the tool only reads (a mana stone among the loot is the one thing that ends it).
    let dead = 0;
    let bodies = 0;
    while (Date.now() - from < 120_000 && (dead < 5 || bodies < 5)) {
      await sleep(page, 1000);
      const now = new Set(await alive(page));
      dead = foes.filter((g) => !now.has(g)).length;
      bodies = (await corpses(page)).length;
      await noteCorpseItems();
      await noManaStones(page);
    }
    const seconds = round((Date.now() - from) / 1000, 1);
    record('R4', name, fightVerdict({ spawned: foes.length, seenByTheCheck, otherHostiles: others, quietBefore, dead, corpses: bodies, attacks: attacks - attacksFrom, seconds }), {
      macroStarted, monsterRulesRead: (await chatCount(page, 'Priority 0 now means')) > rulesBefore, spawned: foes.length, seenByTheCheck, otherHostiles: others, quietBefore, dead, corpses: bodies, attacksStarted: attacks - attacksFrom, seconds,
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
      await noteCorpseItems();
      await noManaStones(page);
      taken = takenFromCorpses([...corpseItems].map(([guid, n]) => ({ guid, name: n })), guidsBefore, stacksBefore, await pack(page));
      if (taken > 0 && (await openContainer(page)) === 0) break;
    }
    const open = await openContainer(page);
    await stopRynthAi();
    record('R5', name, lootVerdict({ seenInCorpses: corpseItems.size, takenFromCorpses: taken, corpseOpenAtEnd: open !== 0 }), {
      corpsesOpened: (await corpses(page)).filter((c) => viewed.has(c)).length, itemsSeenInCorpses: corpseItems.size, takenIntoThePack: taken, containerOpenAtEnd: open !== 0,
    });
  });

  /** A fight going: creatures there, RynthAi started, the server starting attacks. */
  const startFight = async (): Promise<{ ok: boolean; samples: Sample[] }> => {
    await goTo(page, FIELD);
    await ensureFoes(page, 4);
    const from = attacks;
    await startRynthAi(cmds.fightStart);
    const ok = await until(page, () => attacks >= from + 2, 40_000);
    return { ok, samples: await watch(page, 3000) };
  };

  await step(page, 'R6', 'stop ends attacks and movement', async () => {
    const name = 'stop ends attacks and movement';
    const fight = await startFight();
    await ensureFoes(page, 3);
    const busy = await watch(page, 3000);
    await stopRynthAi();
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    const before = activity([...fight.samples, ...busy]);
    record('R6', name, stopVerdict({ before: { ...before, attacks: fight.ok ? Math.max(1, before.attacks) : before.attacks }, after }), {
      fightStarted: fight.ok, before, after, creaturesAliveAfter: (await alive(page)).length,
    });
  });

  await step(page, 'R7', 'a short route is walked to its end', async () => {
    const name = 'a short route is walked to its end';
    for (const g of await alive(page)) await deleteCreature(page, g);
    await goTo(page, FIELD);
    const at = (p: { x: number; y: number }) => ({ cell: FIELD_CELL, x: p.x, y: p.y });
    const startFromEndM = round(metres(await position(page), at(ROUTE_POINTS.at(-1)!)), 1);
    const loadedBefore = await chatCount(page, 'Loaded walk');
    const macroStarted = await startRynthAi(cmds.routeStart);
    const routeLoaded = (await chatCount(page, 'Loaded walk')) > loadedBefore;
    let reached = 0;
    const from = Date.now();
    while (Date.now() - from < 90_000 && reached < ROUTE_POINTS.length) {
      await sleep(page, 400);
      if (metres(await position(page), at(ROUTE_POINTS[reached])) <= 3) reached++;
    }
    const seconds = round((Date.now() - from) / 1000, 1);
    await typeAll(page, cmds.routeStop);
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    record('R7', name, routeVerdict({ startFromEndM, reached, points: ROUTE_POINTS.length, after }), {
      macroStarted, routeLoaded, startFromEndM, reached, points: ROUTE_POINTS.length, seconds, endFromLastPointM: round(metres(await position(page), at(ROUTE_POINTS.at(-1)!)), 1), after,
    });
  });

  await step(page, 'R9', 'Auto Fight refuses while Rynth is linked', async () => {
    const row = await rowNow(page);
    const before = await chatCount(page, LINE.blocked);
    await autoRunHook(page, true);
    await sleep(page, 1500);
    const blockedLines = (await chatCount(page, LINE.blocked)) - before;
    const pressed = await autoPressed(page);
    await autoRunHook(page, false);
    record('R9', 'Auto Fight refuses while Rynth is linked', refusesVerdict({ row, blockedLines, pressed }), { row, blockedLines, pressed });
  });

  await step(page, 'R8', 'Rynth killed in a fight, then started again', async () => {
    const name = 'Rynth killed in a fight, then started again';
    const fight = await startFight();
    await ensureFoes(page, 3);
    const lostBefore = await chatCount(page, LINE.lost);
    const killed = await rynth.crash();
    await sleep(page, 5000);
    const after = activity(await watch(page, 10_000));
    const lostLines = (await chatCount(page, LINE.lost)) - lostBefore;
    await autoRunHook(page, true);
    const autoFightStarted = await until(page, async () => (await autoPressed(page)) === 'true', 4000);
    await autoRunHook(page, false);
    await ev(page, 'window.acDebug.cancelAttack()');
    // Started again: the suite folder is new, so the files are written and the lock-down typed once more.
    const again = await startAndLink();
    const linkedAgain = again.ok && again.openAtSelect === 1 && (await rowNow(page)) === 'Connected.';
    if (again.confirmed !== again.asked) { await typeLine(page, cmds.stop); aborting = true; }
    record('R8', name, killedVerdict({ attackingBefore: fight.ok, portFreed: killed.free, lostLines, after, autoFightStarted, linkedAgain }), {
      attackingBefore: fight.ok, scriptAloneFreedThePort: killed.alone, portFreed: killed.free, lostLines, after, autoFightStarted,
      restarted: again.ok, restartReason: again.reason, linkedAgain, optionsConfirmedAgain: `${again.confirmed}/${again.asked}`,
    });
  });

  await step(page, 'R10', 'five minutes of fighting', async () => {
    const name = 'five minutes of fighting';
    const fps = (): Promise<number> => ev(page, `new Promise((done) => { let n = 0; const from = performance.now();
      const frame = () => { n++; const t = performance.now() - from; if (t < 5000) requestAnimationFrame(frame); else done(n / (t / 1000)); }; requestAnimationFrame(frame); })`);
    const heap = (): Promise<number> => ev(page, '(performance.memory?.usedJSHeapSize ?? 0) / 1048576');
    await goTo(page, FIELD);
    await ensureFoes(page, 4);
    const before = { fps: round(await fps(), 1), heapMb: round(await heap(), 0) };
    const errorsFrom = pageErrors;
    await startRynthAi(cmds.fightStart);
    const from = Date.now();
    const waiting: number[] = [];
    const samples: Array<Sample & { kills: number }> = [];
    let kills = 0;
    let living = new Set(await alive(page));
    while (Date.now() - from < 300_000) {
      await sleep(page, 2000);
      const now = new Set(await alive(page));
      kills += [...living].filter((g) => !now.has(g)).length;
      if (now.size < 2) await spawn(page, 3);
      living = new Set(await alive(page));
      waiting.push(await waitingBytes(page));
      samples.push({ ...(await position(page)), kills });
    }
    const seconds = round((Date.now() - from) / 1000, 0);
    const after = { fps: round(await fps(), 1), heapMb: round(await heap(), 0) };
    await stopRynthAi();
    const longestStillS = round(longestStill(samples), 1);
    const errors = pageErrors - errorsFrom;
    record('R10', name, soakVerdict({ seconds, pageErrors: errors, fps: { before: before.fps, after: after.fps }, heapMb: { before: before.heapMb, after: after.heapMb }, waiting, longestStillS, kills }), {
      seconds, pageErrors: errors, before, after, kills, longestStillS, waitingBytes: { samples: waiting.length, max: Math.max(...waiting), last: waiting.at(-1) },
      linkStillOpen: (await openSockets(page)) === 1,
    });
  });

  await step(page, 'R11', 'inside a Thread nothing of Rynth acts', async () => {
    const name = 'inside a Thread nothing of Rynth acts';
    await goTo(page, FIELD);
    const held = new Set((await carried(page)).map((i) => i.guid));
    await chat(page, '@dd give 10 1 0 any any 1');
    let gem = 0;
    await until(page, async () => !!(gem = (await carried(page)).find((i) => !held.has(i.guid))?.guid ?? 0), 8000);
    if (!gem) { skip('R11', name, 'no Thread gem came: `@dd give` needs an Admin account (submit with --account for one)'); return; }
    const fight = await startFight();
    let entered = false;
    for (let attempt = 0; attempt < 3 && !entered; attempt++) {
      await ev(page, `window.__ac.gameUI.dragCallbacks.onUseObject(${gem})`);
      entered = await until(page, async () => (await zone(page)) === 'inside', 15_000);
    }
    if (!entered) { await stopRynthAi(); record('R11', name, 'FAIL', { reason: 'the gem did not take the character inside', attackingOutside: fight.ok }); return; }
    await sleep(page, 6000);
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
    await ensureFoes(page, 2);
    const after = activity(await watch(page, 15_000));
    record('R11', name, threadVerdict({ attackingOutside: fight.ok, entered, hostilesInside, threadLines, inside, newEnchantmentsInside, left, after }), {
      attackingOutside: fight.ok, entered, hostilesInside, threadLines, inside, newEnchantmentsInside, left, after,
    });
    await stopRynthAi();
  });
}

async function main(): Promise<number> {
  if (!script || !existsSync(script)) { console.error('[rl-real] --real <run-rynth.sh> is required and must exist'); return 2; }
  const commandsFile = arg('--commands');
  const cmds: RynthCommands = commandsFile ? parseCommands(JSON.parse(readFileSync(commandsFile, 'utf8'))) : DEFAULT_COMMANDS;
  const url = gameUrl({ autoenter: false, params: [['fastboot', '0'], ['diag', '1']] });
  // Admin commands go to whatever server the URL names, and Rynth plays on it: anything but the local one ends here.
  assertLocalTarget('rl-real', url);
  try { assertLocalCrowdTarget(url); } catch (e) { console.error(`[rl-real] refusing non-local target: ${clean(e)}`); return 2; }
  if (!(await portFree(PORT))) { console.error(`[rl-real] port ${PORT} is in use: another Rynth or bridge is running, and this run would talk to it`); return 2; }

  let session;
  let pressed = false;
  try {
    session = await enterWorld({
      ...sessionArgs(), url, needsStaff: true, reloadEveryMs: 0, timeoutMs: 240_000, pollMs: 500,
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
  let cleanup: { deleted: number; left: string[] } | null = null;
  let finishing: Promise<void> | null = null;
  const writeReport = (): void => {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(resolve(OUT, 'real-report.json'), JSON.stringify({
      tool: 'live RynthLink check with the real Rynth', at: new Date().toISOString(), exit: exitCode(steps, rigFault), rigFault, only: only ?? null, steps, cleanup,
    }, null, 2));
  };
  /** Rynth first, so that nothing acts while things are deleted; then the game; then the setting and the port. */
  const finish = (): Promise<void> => finishing ??= (async () => {
    await rynth.stop().catch(() => false);
    let error = '';
    try { cleanup = await cleanUp(page); } catch (e) { error = clean(e); }
    record('C', 'cleanup removes everything the run made', cleanupVerdict(cleanup), cleanup ? { ...(cleanup as { deleted: number; left: string[] }) } : { error });
    const value = await ev<string | null>(page, `(localStorage.removeItem('${SETTING}'), localStorage.getItem('${SETTING}'))`).catch((e) => clean(e));
    record('S', 'the RynthLink setting is off again', verdictOf(value === null), { readBack: value });
    const free = await portFree(PORT);
    record('P', 'Rynth is stopped and its port free', verdictOf(!rynth.running && free), { running: rynth.running, portFree: free });
    writeReport();
  })();
  takeSignals(process, async () => {
    aborting = true;
    rigFault = true;
    log('interrupted: stopping Rynth and cleaning up');
    await finish();
    await browser.close().catch(() => {});
  });

  try {
    listen(page);
    await page.addInitScript(WATCH_SOCKETS);
    // Out of the world before the reload, or the server still has the character in it.
    await logOut(page);
    await ev(page, `localStorage.setItem('${SETTING}', '1')`);
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    if (!(await waitForCharSelect(page, { timeoutMs: 120_000, reloadEveryMs: 40_000, reloadVia: 'goto', url: pageUrl, pollMs: 500 }))) throw new Error('no character select after the reload');
    await enterAgain(page);

    const state = await ensureRequiredState(page, parseRequirements(['god']).ok);
    log(formatStateResult('after', state.after));
    if (!state.after.ok) throw new Error('the character is not in god mode');
    await goTo(page, FIELD);
    for (const item of [...(await carried(page)).map((i) => i.guid), ...(await ev<number[]>(page, 'window.__ac.playerState.equipment.getAll().map((i) => i.id >>> 0)'))]) packAtStart.add(item);
    for (const o of await objects(page)) if (o.name === CORPSE) corpsesAtStart.add(o.guid);
    for (const gear of GEAR) {
      await chat(page, `@ci ${gear.wcid}`);
      await until(page, async () => (await carried(page)).some((i) => i.name === gear.name && !packAtStart.has(i.guid)), 8000);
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
    compsSwitchedOff = await answered(page, '@requirecomps off', LINE.compsOff);

    await steps_(page, cmds, rynth, new URL(pageUrl).origin);
  } catch (e) {
    rigFault = true;
    console.error(`[rl-real] rig fault: ${scrub(String((e as Error)?.stack ?? e)).slice(0, 900)}`);
  } finally {
    await finish();
    await browser.close().catch(() => {});
  }
  const code = exitCode(steps, rigFault);
  log(`exit ${code}, ${steps.filter((x) => x.verdict === 'SKIPPED').length} step(s) skipped, ${steps.filter((x) => x.verdict === 'FAIL').length} failed`);
  return code;
}

process.exit(await main());

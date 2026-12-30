import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RynthProcess, portFree } from '../tools/lib/rynth-process.js';
import {
  DEFAULT_COMMANDS, activity, buffVerdict, commandsVerdict, deleteTypes, fightVerdict, fileNameOf, hasManaStone, isOwnKill, killedVerdict, linkVerdict,
  longestStill, lootVerdict, mapCoords, metres, monsterRules, navFile, optionAnswer, RYNTH_LIMITS, sweepVerdict, countRynthFrame, createFrameSplitter, peakPerSecond, packCleanup, parseCommands, parseMyLoc, parseRynthSees, quiet, reachedInOrder,
  refusesVerdict, routeVerdict, rulesRead, soakVerdict, stopVerdict, suiteFiles, takenFromCorpses, threadVerdict, waitingSteady,
} from '../tools/lib/rynthlink-real-lib.js';
import { DRAG, buttonsIn, pictureRects, pointInBoth, windowToDrag, windowsVerdict, type WindowsSeen } from '../tools/lib/rynthlink-windows-lib.js';
import { draw3dBody, lineShape, ringShape, type FakeShape } from './_harness/fakeRynth.js';
import { MIN_RUN_M, ROUTE_FRAMES, routeChanges, routeCounts, routeDrawnVerdict, routeEar, setMoved, zeroCamera, type RouteSeen } from '../tools/lib/rynthlink-route-lib.js';
import { parseUtl } from '../packages/shared/src/routines/vtank.js';
import { openWebSocketTransport } from '../packages/renderer/src/dreamweave/rynthlink/webSocketTransport.ts';

const still = { samples: 10, attacks: 0, hits: 0, movedM: 0 };
const busy = { samples: 10, attacks: 3, hits: 3, movedM: 4 };
/** Attacks the server ended with an error only: refused or cancelled. */
const refused = { samples: 10, attacks: 3, hits: 0, movedM: 0 };

/** Every single change listed must turn a PASS into a FAIL. */
function eachBreaks<T>(rule: (v: T) => string, good: T, breaks: Array<Partial<T>>): void {
  expect(rule(good)).toBe('PASS');
  for (const b of breaks) expect([b, rule({ ...good, ...b })]).toEqual([b, 'FAIL']);
}

describe('Rynth\'s own windows (step U)', () => {
  it('reads the bounds of each window of a picture, and the buttons of an input frame', () => {
    const list = (corners: number[][]): number[] => {
      const b = new Uint8Array(12 + corners.length * 20 + 6 * 2 + 36);
      const v = new DataView(b.buffer);
      v.setUint32(0, corners.length, true); v.setUint32(4, 6, true); v.setUint32(8, 1, true);
      corners.forEach(([x, y], i) => { v.setFloat32(12 + i * 20, x, true); v.setFloat32(16 + i * 20, y, true); });
      return [...b];
    };
    const body = Uint8Array.from([1, 0, 0, 0, 0, 2, 0, 0, 0, ...list([[10, 20], [110, 20], [110, 70]]), ...list([[300, 5], [350, 25]])]);
    expect(pictureRects(body)).toEqual([{ x: 10, y: 20, w: 100, h: 50 }, { x: 300, y: 5, w: 50, h: 20 }]);
    // A move, a button down, a key, a character, a button up.
    expect(buttonsIn(Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 4, 65, 0, 1, 5, 2, 0, 0, 0, 2, 0, 0]))).toBe(2);
    // A move to -1, -1 and a click there: the player clicked elsewhere.
    expect(buttonsIn(Uint8Array.from([1, 0, 0, 0x80, 0xbf, 0, 0, 0x80, 0xbf, 2, 0, 1, 2, 0, 0]))).toBe(0);
  });

  it('presses where its window and ours both are, though the title bar never gets there', () => {
    // The chat at the bottom of a 720 high page, and a window Rynth has stopped at the edge of the screen.
    const chat = { x: 0, y: 600, w: 500, h: 120 };
    expect(pointInBoth({ x: 100, y: 418, w: 320, h: 302 }, chat)).toEqual({ x: 106, y: 660 });
    expect(pointInBoth({ x: 100, y: 100, w: 320, h: 300 }, chat)).toBeNull();
    expect(pointInBoth({ x: 500, y: 418, w: 320, h: 302 }, chat)).toBeNull();
  });

  it('every one of its parts must hold', () => {
    const good: WindowsSeen = {
      windows: 1, dragged: { movedX: DRAG.x, movedY: DRAG.y, gamePresses: 0, rynthButtons: 2 }, beside: { gamePresses: 1, rynthButtons: 0 },
      overDocked: { gamePresses: 0, rynthButtons: 2, panelPresses: 0, shielded: true }, overQuests: { gamePresses: 0, rynthButtons: 2, panelPresses: 0, shielded: true },
      underOurs: { gamePresses: 0, rynthButtons: 0 }, hidden: { drawn: false, pictures: 0, gamePresses: 1, rynthButtons: 0 },
      shownAgain: { drawn: true, pictures: 1 }, atSelect: { reached: true, drawn: false }, nextLogin: { drawn: true, pictures: 1, status: 'Connected.' }, pageErrors: 0,
    };
    eachBreaks(windowsVerdict, good, [
      { windows: 0 }, { dragged: { ...good.dragged, movedX: 0 } }, { dragged: { ...good.dragged, gamePresses: 1 } }, { beside: { gamePresses: 0, rynthButtons: 2 } },
      { underOurs: { gamePresses: 0, rynthButtons: 2 } }, { overDocked: { ...good.overDocked, rynthButtons: 0 } }, { overDocked: { ...good.overDocked, panelPresses: 1 } },
      { overDocked: { ...good.overDocked, shielded: false } }, { overDocked: { ...good.overDocked, gamePresses: 1 } },
      { overQuests: { ...good.overQuests, rynthButtons: 0 } }, { overQuests: { ...good.overQuests, shielded: false } }, { hidden: { ...good.hidden, drawn: true } }, { hidden: { ...good.hidden, pictures: 3 } },
      { shownAgain: { drawn: true, pictures: 0 } }, { atSelect: { reached: true, drawn: true } }, { atSelect: { reached: false, drawn: false } }, { nextLogin: { ...good.nextLogin, status: 'Not connected.' } }, { pageErrors: 1 },
    ]);
  });
});

describe('Rynth\'s route in the world (step M)', () => {
  it('keeps of the wire only the route\'s frames, and knows a camera that places nothing', () => {
    const camera = new Uint8Array(76);
    camera[0] = 0x19;
    expect(zeroCamera(camera)).toBe(true); // the landblock and the size are not the matrix
    camera[72] = 1;
    expect(zeroCamera(camera)).toBe(true);
    camera[67] = 1;
    expect(zeroCamera(camera)).toBe(false);
    expect(zeroCamera(new Uint8Array(8))).toBe(false);
    expect(routeEar(true, 0xb1, camera)).toBeNull();
    const heard = [
      routeEar(false, ROUTE_FRAMES.draw3d, new Uint8Array(8))!, routeEar(true, ROUTE_FRAMES.camera, camera)!,
      routeEar(true, ROUTE_FRAMES.camera, new Uint8Array(76))!,
    ];
    expect(routeCounts(heard)).toEqual({ draw3d: 1, camera: 1, zeroCamera: 1 });
  });

  it('says which shapes moved between two sets, and from where to where', () => {
    const line = (x: number, argb = 0xffff0000) => lineShape(argb, [x, 1, 0], [5, 1, 0], 0.05);
    const ring = ringShape(0xffff0000, [5, 1, 0], 1.5, 0.05, 0.5);
    const body = (...shapes: FakeShape[]): Uint8Array => routeEar(false, ROUTE_FRAMES.draw3d, draw3dBody(0xa9b40000, shapes))!.body!;
    const [jitter, moved, recoloured] = routeChanges([
      body(line(1), ring), body(line(1.001), ring), body(line(1.5), ring), body(line(1.5, 0xff00ff00), ring),
    ]);
    expect(jitter).toMatchObject({ shapes: [2, 2], landblocks: ['a9b40000', 'a9b40000'], moved: 0, which: [] });
    expect(moved).toMatchObject({ moved: 1, which: [{ k: 0, kind: 1, by: 0.499 }], was: [1.001, 1, 0, 5, 1, 0, 0.05], is: [1.5, 1, 0, 5, 1, 0, 0.05] });
    expect(recoloured).toMatchObject({ moved: 1, which: [{ k: 0, kind: 1, by: null }] });
    expect([jitter, moved, recoloured].map(setMoved)).toEqual([false, true, true]);
    // A set cut short moves nothing that is left, and is still another picture; so is the same numbers elsewhere.
    const elsewhere = routeEar(false, ROUTE_FRAMES.draw3d, draw3dBody(0xaab40000, [line(1), ring]))!.body!;
    expect(routeChanges([body(line(1), ring), body(line(1)), body(line(1), ring), elsewhere]).map(setMoved)).toEqual([true, true, true]);
  });

  it('every one of its parts must hold', () => {
    const good: RouteSeen = {
      draw3d: 4, drawn: { groups: 2, vertices: 90, builds: 1, lastBuildMs: 1, rebuilt: 90, shown: true }, standing: { rebuilds: 0, frames: 0 },
      running: { rebuilds: 20, frames: 30, movedM: MIN_RUN_M, movedSets: 20, vertices: 736, rebuilt: 184 }, hidden: { shown: false }, shownAgain: { shown: true }, atSelect: { reached: true, groups: 0 },
      nextLogin: { shown: true, vertices: 90 }, camera: { sent: 12, zero: 2 }, pageErrors: 0,
    };
    eachBreaks(routeDrawnVerdict, good, [
      { draw3d: 0 }, { drawn: null }, { drawn: { ...good.drawn!, shown: false } }, { drawn: { ...good.drawn!, vertices: 0 } },
      { standing: { rebuilds: 1, frames: 1 } }, { running: { ...good.running, rebuilds: 21 } }, { running: { ...good.running, rebuilt: 185 } }, { running: { ...good.running, rebuilds: 0 } }, { running: { ...good.running, frames: 0 } },
      { running: { ...good.running, movedM: 0 } }, { hidden: { shown: true } }, { shownAgain: { shown: false } }, { atSelect: { reached: false, groups: 0 } },
      { atSelect: { reached: true, groups: 2 } }, { nextLogin: { shown: false, vertices: 90 } }, { camera: { sent: 0, zero: 2 } }, { camera: { sent: 12, zero: 0 } }, { pageErrors: 1 },
    ]);
    // The guide line off: nothing moves, so the last build is still the first one, of everything.
    const still = { ...good.running, movedSets: 0, rebuilds: 0, rebuilt: 736 };
    expect(routeDrawnVerdict({ ...good, running: still })).toBe(routeDrawnVerdict(good));
    expect(routeDrawnVerdict({ ...good, running: { ...still, rebuilds: 1 } })).not.toBe(routeDrawnVerdict(good));
  });
});

describe('real Rynth verdicts', () => {
  it('wants no link before Rynth runs, then a link at character select', () => {
    eachBreaks(linkVerdict, { before: { openSockets: 0, row: 'Rynth was not found.' }, openAtSelect: 1, row: 'Connected.', connectedLines: 1 }, [
      { before: { openSockets: 1, row: 'Not connected.' } }, { before: { openSockets: 0, row: 'Connected.' } }, { openAtSelect: 0 }, { row: 'Not connected.' }, { connectedLines: 0 }, { connectedLines: 2 },
    ]);
  });

  it('wants answers from a quiet chat that stayed off the server', () => {
    eachBreaks(commandsVerdict, { quietLines: 0, answers: [{ rynthLines: 3, sentToServer: false }], probeSentToServer: true }, [
      { quietLines: 1 }, { answers: [] }, { answers: [{ rynthLines: 0, sentToServer: false }] }, { answers: [{ rynthLines: 3, sentToServer: true }] }, { probeSentToServer: false },
    ]);
  });

  it('counts buffs, kills and loot only with their proof', () => {
    eachBreaks(buffVerdict, { newInQuiet: 0, newEnchantments: 3, manaSpent: 5 }, [{ newInQuiet: 1 }, { newEnchantments: 2 }, { manaSpent: 0 }]);
    eachBreaks(fightVerdict, { spawned: 5, seenByTheCheck: 5, otherHostiles: 0, quietBefore: true, dead: 3, ownCorpses: 3, attacks: 4, seconds: 90 }, [
      { spawned: 4 }, { seenByTheCheck: 0 }, { otherHostiles: 1 }, { quietBefore: false }, { dead: 2 }, { ownCorpses: 2 }, { attacks: 0 }, { seconds: 121 },
    ]);
    eachBreaks(lootVerdict, { seenInCorpses: 4, takenFromCorpses: 1, corpseOpenAtEnd: false }, [{ seenInCorpses: 0 }, { takenFromCorpses: 0 }, { corpseOpenAtEnd: true }]);
  });

  it('takes loot by new guid, or by a stack that grew', () => {
    const before = new Set([1]);
    const counts = new Map([['Pyreal', 100]]);
    expect(takenFromCorpses([{ guid: 7, name: 'Dagger' }], before, counts, [{ guid: 7, name: 'Dagger', count: 1 }])).toBe(1);
    expect(takenFromCorpses([{ guid: 7, name: 'Dagger' }], before, counts, [{ guid: 1, name: 'Pyreal', count: 100 }])).toBe(0);
    expect(takenFromCorpses([{ guid: 8, name: 'Pyreal' }], before, counts, [{ guid: 1, name: 'Pyreal', count: 130 }])).toBe(1);
    expect(takenFromCorpses([{ guid: 8, name: 'Pyreal' }], before, counts, [{ guid: 1, name: 'Pyreal', count: 100 }])).toBe(0);
    expect(takenFromCorpses([{ guid: 1, name: 'Pyreal' }], before, counts, [{ guid: 1, name: 'Pyreal', count: 100 }])).toBe(0);
    expect(takenFromCorpses([{ guid: 9, name: '' }], before, counts, [{ guid: 3, name: '', count: 1 }])).toBe(0);
  });

  it('wants something going on before a stop, a route or a kill, and quiet after', () => {
    // Movement alone is no fight, and nothing left to attack proves nothing about stopping.
    eachBreaks(stopVerdict, { before: busy, after: still, aliveAfter: 2 }, [
      { before: still }, { before: { samples: 10, attacks: 0, hits: 0, movedM: 9 } }, { before: refused }, { after: busy }, { after: refused }, { after: { ...still, samples: 2 } }, { aliveAfter: 0 },
    ]);
    eachBreaks(routeVerdict, { startFromEndM: 22, reached: 4, points: 4, after: still, endFromLastPointM: 0.4, frameErrorM: 0, serverEndFromLastPointM: 0.6 }, [
      { endFromLastPointM: 3.1 }, { frameErrorM: 1 }, { serverEndFromLastPointM: 3.1 }, { serverEndFromLastPointM: Infinity },{ startFromEndM: 1 }, { startFromEndM: 9000 }, { reached: 3 }, { points: 0, reached: 0 }, { after: busy }]);
    eachBreaks(killedVerdict, { before: busy, portFreed: true, lostLines: 1, after: still, aliveAfter: 1, autoFightStarted: true, linkedAgain: true, lockdown: { asked: 20, confirmed: 20 } }, [
      { before: still }, { before: refused }, { portFreed: false }, { lostLines: 0 }, { lostLines: 2 }, { after: busy }, { aliveAfter: 0 }, { autoFightStarted: false }, { linkedAgain: false },
      { lockdown: { asked: 20, confirmed: 19 } }, { lockdown: { asked: 0, confirmed: 0 } },
    ]);
    eachBreaks(refusesVerdict, { row: 'Connected.', blockedLines: 1, pressed: 'false' as string | null, ariaDisabled: 'true' as string | null, title: 'Off.' as string | null, line: 'Off.' }, [
      { row: 'Not connected.' }, { blockedLines: 0 }, { pressed: 'true' }, { pressed: null }, { ariaDisabled: null }, { title: 'Automations' }, { title: null }]);
  });

  it('judges five minutes of fighting', () => {
    const steady = Array.from({ length: 40 }, (_, i) => (i % 3) * 10);
    expect(waitingSteady(steady)).toBe(true);
    expect(waitingSteady(steady.slice(0, 5))).toBe(false);
    expect(waitingSteady(Array.from({ length: 40 }, (_, i) => i * 500))).toBe(false);
    expect(waitingSteady([...steady, 70_000])).toBe(false);
    eachBreaks(soakVerdict, { seconds: 300, pageErrors: 0, fps: { before: 60, after: 55 }, heapMb: { before: 400, after: 450 }, waiting: steady, longestStillS: 8, kills: 70, attacks: 120, linkOpen: true, lostLines: 0 }, [
      { attacks: 49 }, { linkOpen: false }, { lostLines: 1 },
      { seconds: 200 }, { pageErrors: 1 }, { fps: { before: 60, after: 30 } }, { fps: { before: 0, after: 0 } }, { heapMb: { before: 400, after: 900 } },
      { heapMb: { before: 0, after: 0 } }, { waiting: [] }, { longestStillS: 31 }, { kills: 59 },
    ]);
  });

  it('wants nothing of Rynth inside a Thread and nothing by itself after', () => {
    eachBreaks(threadVerdict, { attackingOutside: true, entered: true, hostilesInside: 2, threadLines: 1, inside: still, newEnchantmentsInside: 0, left: true, after: still }, [
      { attackingOutside: false }, { entered: false }, { hostilesInside: 0 }, { threadLines: 0 }, { inside: busy }, { newEnchantmentsInside: 1 }, { left: false }, { after: busy },
    ]);
  });

  it('reads activity and stillness from samples', () => {
    const s = (t: number, x: number, attacks: number, kills = 0) => ({ t: t * 1000, cell: 0xaab10027, x, y: 0, attacks, hits: attacks, kills });
    expect(activity([s(0, 0, 0), s(1, 3, 2), s(2, 3, 2)])).toEqual({ samples: 3, attacks: 2, hits: 2, movedM: 3 });
    expect(activity([s(0, 0, 0), s(1, 3, 2), s(2, 3, 2)], 1000)).toEqual({ samples: 2, attacks: 0, hits: 0, movedM: 0 });
    expect(quiet(activity([s(0, 0, 0)]))).toBe(false);
    expect(longestStill([s(0, 0, 0), s(10, 0, 1), s(20, 0, 1), s(50, 0, 1), s(51, 0, 2)])).toBe(40);
    expect(longestStill([s(0, 0, 0), s(20, 0, 0, 1), s(40, 2, 0, 1)])).toBe(0);
    expect(metres({ cell: 0xa9b40001, x: 191, y: 0 }, { cell: 0xaab40001, x: 2, y: 0 })).toBeCloseTo(3, 5);
  });

  it('turns everything off before anything starts', () => {
    const options = DEFAULT_COMMANDS.lockdown.map(optionAnswer);
    expect(options).toHaveLength(20);
    expect(options).toContain('[RynthAi] EnableBuffing = False');
    expect(options).toContain('[RynthAi] MakeRationsBelow = 0');
    expect(options).toContain('[RynthAi] StopMacroOnDeath = True');
    expect(optionAnswer('/ra start')).toBeNull();
    expect(DEFAULT_COMMANDS.lockdown.some((l) => l.startsWith('/ra '))).toBe(false);
  });

  it('writes the files RynthAi reads', () => {
    expect(fileNameOf("+Sim Bee-01's")).toBe("_Sim_Bee-01's");
    expect(JSON.parse(monsterRules('Drudge Skulker')).map((r: { Name: string; Priority: number }) => [r.Name, r.Priority])).toEqual([['Default', 0], ['Drudge Skulker', 1]]);
    const a = mapCoords(0xaab10027, 96, 144);
    expect(a.ew).toBeCloseTo((0xaa * 8 + 4 - 1019.5) / 10, 8);
    expect(a.ns).toBeCloseTo((0xb1 * 8 + 6 - 1019.5) / 10, 8);
    expect(mapCoords(0xaab10027, 101, 144).ew - a.ew).toBeCloseTo(0.0208, 4);
    const nav = navFile(0xaab10027, [{ x: 106, y: 144 }, { x: 106, y: 154 }], 120).split('\r\n');
    expect(nav.slice(0, 3)).toEqual(['uTank2 NAV 1.2', '4', '2']);
    expect(nav.slice(3, 8)).toEqual(['0', mapCoords(0xaab10027, 106, 144).ew.toFixed(5), mapCoords(0xaab10027, 106, 144).ns.toFixed(5), '0.50000', '0']);
    expect(nav).toHaveLength(14);
  });

  it('touches nothing in the pack without a snapshot, and only what the run made or looted with one', () => {
    const made = new Set([5, 6]);
    // The early failure: the run broke before the snapshot, and the character's own things are all "new".
    expect(packCleanup(null, made, [1, 2, 5])).toEqual({ items: [], unaccounted: [] });
    expect(packCleanup(new Set([1, 2]), made, [1, 2, 5, 6, 9])).toEqual({ items: [5, 6], unaccounted: [9] });
    expect(packCleanup(new Set([5]), made, [5, 6])).toEqual({ items: [6], unaccounted: [] });
  });

  it('names a type for every delete, and never one a creature, a player or a corpse has', () => {
    expect(deleteTypes(0x1)).toEqual(['MeleeWeapon', 'Generic', 'Stackable', 'Food']);
    expect(deleteTypes(0x40)).toEqual(['Coin', 'Stackable', 'Generic', 'Food']);
    // Meat and draughts are weenie type Food whatever their item type says.
    for (const itemType of [0x80, 0x400000]) expect(deleteTypes(itemType)).toContain('Food');
    // A thrown item can be plain Generic (a plate).
    expect(deleteTypes(0x100)).toContain('Generic');
    for (const itemType of [0, 0x1, 0x2, 0x8, 0x80, 0x100, 0x800, 0x2000, 0x40000000]) {
      const types = deleteTypes(itemType);
      expect(types.length).toBeGreaterThan(0);
      for (const t of types) expect(['', 'Creature', 'Corpse', 'Player', 'Vendor', 'Cow']).not.toContain(t);
    }
  });

  it('counts a kill only when the corpse names this character', () => {
    expect(isOwnKill('Killed by Sim Bee.', 'Sim Bee')).toBe(true);
    expect(isOwnKill('Killed by +Sim Bee.', '+Sim Bee')).toBe(true);
    expect(isOwnKill('Killed by +Sim Bee.', 'Sim Bee')).toBe(true);
    expect(isOwnKill('Killed by Sim Beetle.', 'Sim Bee')).toBe(false);
    expect(isOwnKill('Killed by Other.', 'Sim Bee')).toBe(false);
    expect(isOwnKill('', 'Sim Bee')).toBe(false);
    expect(isOwnKill('Killed by .', '')).toBe(false);
  });

  it('counts route points only in the route order', () => {
    const points = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }];
    expect(reachedInOrder([{ x: 1, y: 0 }, { x: 5, y: 0 }, { x: 9, y: 1 }, { x: 10, y: 9 }], points, 3)).toBe(3);
    expect(reachedInOrder([{ x: 10, y: 9 }, { x: 10, y: 0 }, { x: 1, y: 0 }], points, 3)).toBe(1);
    expect(reachedInOrder([], points, 3)).toBe(0);
  });

  it('keeps counting a stall across a return to the field', () => {
    const at = (t: number, y: number, returns: number) => ({ t, cell: 0xaab10027, x: 96, y, attacks: 1, hits: 1, kills: 1, returns });
    expect(longestStill([at(0, 144, 0), at(20_000, 144, 0), at(22_000, 100, 1), at(40_000, 100, 1)])).toBe(40);
  });

  it('reads the server position and only numbers from what RynthAi says', () => {
    expect(parseMyLoc(['CurrentLandblock: AAB1', 'Location: 0xAAB10027 [106.5 154.25 126.0] 1 0 0 0'])).toEqual({ cell: 0xaab10027, x: 106.5, y: 154.25 });
    expect(parseMyLoc(['Location unknown'])).toBeNull();
    expect(parseRynthSees([
      '[RynthAi]   Pose: cell=0xAAB2000F local=(36.10,155.00,104.50)', '[RynthAi] targets: total=9 ring=3 possible=0 losBlk=3  scanned=4',
      "[RynthAi]   closest: 'Some Name' @ 5.0yd",
    ])).toEqual({ cell: 0xaab2000f, x: 36.1, y: 155, z: 104.5, total: 9, ring: 3, possible: 0, losBlocked: 3, closestM: 4.6 });
  });

  /** The bytes the client's own transport writes for these frames. */
  async function onTheWire(frames: ReadonlyArray<[number, Uint8Array]>): Promise<Uint8Array[]> {
    const sent: Uint8Array[] = [];
    const socket = { binaryType: '', readyState: 1, bufferedAmount: 0, send: (b: Uint8Array) => sent.push(b.slice()), close: () => {},
      onopen: null as (() => void) | null, onclose: null, onerror: null, onmessage: null };
    const opening = openWebSocketTransport({ make: () => socket, log: () => {} });
    socket.onopen!();
    const transport = await opening;
    for (const [type, body] of frames) expect(transport.send(type, body)).toBe(true);
    return sent;
  }

  it('reads the link as the client writes it, split anywhere', async () => {
    const wire = await onTheWire([[0x82, new Uint8Array([7, 8])], [0x92, new Uint8Array(0)], [0x83, new Uint8Array([0, 0, 0, 0, 65])]]);
    const stream = new Uint8Array(wire.flatMap((w) => [...w]));
    for (const step of [1, 3, 5, 6, stream.length]) {
      const split = createFrameSplitter();
      const got: Array<{ type: number; body: number[] }> = [];
      for (let at = 0; at < stream.length; at += step) for (const f of split(stream.subarray(at, at + step))) got.push({ type: f.type, body: [...f.body] });
      expect(got).toEqual([{ type: 0x82, body: [7, 8] }, { type: 0x92, body: [] }, { type: 0x83, body: [0, 0, 0, 0, 65] }]);
    }
  });

  it('counts what the connector limits, per second', () => {
    const f = (...bytes: number[]) => new Uint8Array(bytes);
    const print = (text: string) => f(0, 0, 0, 0, ...new TextEncoder().encode(text));
    expect(countRynthFrame(false, 0x82, f(1))).toEqual({ kind: 'actions', n: 1 });
    expect(countRynthFrame(false, 0xa0, f(1))).toEqual({ kind: 'actions', n: 1 });
    expect(countRynthFrame(false, 0x90, f(0, 0, 0, 0, 1, 0))).toEqual({ kind: 'keyPresses', n: 2 });
    expect(countRynthFrame(false, 0x90, f(0, 0, 0, 0, 0, 1))).toBeNull();
    expect(countRynthFrame(false, 0x91, f(1))).toEqual({ kind: 'keyPresses', n: 1 });
    expect(countRynthFrame(false, 0x83, print('one\r\ntwo\n\nthree'))).toEqual({ kind: 'printLines', n: 3 });
    expect(countRynthFrame(false, 0x92, f())).toEqual({ kind: 'stops', n: 1 });
    expect(countRynthFrame(false, 0x81, f())).toBeNull();
    expect(countRynthFrame(true, 0x0c, f(1, 0, 0, 0, 1, 0x1d, 0, 0, 0))).toEqual({ kind: 'busyAnswers', n: 1 });
    expect(countRynthFrame(true, 0x0c, f(1, 0, 0, 0, 0, 0, 0, 0, 0))).toBeNull();
    expect(countRynthFrame(true, 0x82, f(1))).toBeNull();
    expect(peakPerSecond([])).toBe(0);
    expect(peakPerSecond([{ t: 0, n: 2 }, { t: 999, n: 3 }, { t: 1000, n: 1 }, { t: 1999, n: 1 }])).toBe(5);
    expect(RYNTH_LIMITS).toEqual({ actions: 50, keyPresses: 20, stops: 20, printLines: 200 });
  });

  it('passes a cleanup-only sweep only with named creatures, a control at every spot and none left', () => {
    eachBreaks(sweepVerdict, { spots: 4, controls: { made: 4, seen: 4, deleted: 4 }, named: 2, found: 1, deleted: 1, plant: true }, [
      { named: 0 }, { controls: { made: 3, seen: 3, deleted: 3 } }, { controls: { made: 4, seen: 3, deleted: 4 } },
      { controls: { made: 4, seen: 4, deleted: 3 } }, { deleted: 0 }, { found: 0, deleted: 0 },
    ]);
  });

  it('sees a mana stone', () => {
    expect(hasManaStone(['Short Sword', 'Lesser Mana Stone'])).toBe(true);
    expect(hasManaStone(['Short Sword', 'Mana Scarab'])).toBe(false);
  });

  it('sees that RynthAi read the monster rules, though it says so only at its first start, before the fight', () => {
    // Copied from a real run's log.
    const said = "[RynthAi] Monsters: Priority 0 now means 'never attacked or tracked', even if the monster attacks you (rows with Priority 0: Default). Raise the row's Priority to fight it.";
    const buffing = ['[RynthAi] Macro STARTED.', said];
    const fight = ['[RynthAi] Macro STARTED.'];
    expect(rulesRead([...buffing, ...fight])).toBe(true);
    expect(rulesRead([said.replace('now means', 'now\n means')])).toBe(true);
    expect(rulesRead(fight)).toBe(false);
    expect(rulesRead([])).toBe(false);
  });

  it('writes every profile its commands load, for the script empties the folder', () => {
    const files = suiteFiles({ world: 'World', character: 'Some One', monsters: ['Drudge Skulker'], cell: 0xaab10027, points: [{ x: 106, y: 144 }], z: 120 });
    // A load of another kind stays as typed, and so fails the list below until it is given a file here.
    const loads = Object.values(DEFAULT_COMMANDS).flat().map(String).filter((l) => / load\b/.test(l)).map((l) => {
      const m = /^\/(?:vt|ra) (loot|nav) load (.+)$/.exec(l);
      return !m ? l : m[1] === 'loot' ? `LootProfiles/${m[2]}.utl` : `NavProfiles/${m[2]}.nav`;
    });
    expect(loads.sort()).toEqual(['LootProfiles/keepall.utl', 'NavProfiles/walk.nav']);
    expect(Object.keys(files).sort()).toEqual([...loads, 'MonsterProfiles/World/Some_One.json', 'SettingsProfiles/World/Some_One/Default.json'].sort());
    const rules = parseUtl(files['LootProfiles/keepall.utl']);
    // Action 1 is Keep; without requirements the rule takes every item.
    expect(rules).toMatchObject([{ name: 'Keep everything', action: 1, reqs: [] }]);
    expect(JSON.parse(files['SettingsProfiles/World/Some_One/Default.json'])).toMatchObject({ EnableManaTapping: false });
  });

  it('refuses a commands file of the wrong shape', () => {
    expect(parseCommands({ fightStart: ['/ra combat on'], spells: [2] })).toMatchObject({ stop: '/ra stop', answers: ['/ra help', '/rynth'], fightStart: ['/ra combat on'], spells: [2] });
    for (const bad of [null, [], { fightStart: [] }, { fightStart: ['attack'] }, { lockdown: 'x' }, { stop: 'stop' }, { spells: ['2'] }, { fight: ['/ra'] }]) expect(() => parseCommands(bad)).toThrow(/commands:/);
  });
});

describe('the Rynth script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-real-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const freePort = (): Promise<number> => new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => { const port = (server.address() as { port: number }).port; server.close(() => done(port)); });
  });
  const listener = (port: number) => `"${process.execPath}" -e "require('net').createServer().listen(${port}, '127.0.0.1', () => console.log('READY ws://127.0.0.1:${port}'))"`;
  const script = (name: string, body: string): string => { const file = join(dir, name); writeFileSync(file, `#!/bin/bash\n${body}\n`); return file; };

  it('waits for READY, holds the port until stopped, and frees it', async () => {
    const port = await freePort();
    const rynth = new RynthProcess(script('ok.sh', `exec ${listener(port)}`), port);
    expect((await rynth.start('http://localhost:3231')).ok).toBe(true);
    expect([rynth.running, await portFree(port)]).toEqual([true, false]);
    expect(await rynth.stop()).toBe(true);
    expect([rynth.running, await portFree(port)]).toEqual([false, true]);
  }, 30_000);

  it('reports why the script gave up', async () => {
    const rynth = new RynthProcess(script('no.sh', 'echo "no dat files" >&2; exit 3'), await freePort());
    expect(await rynth.start('http://localhost:3231')).toMatchObject({ ok: false, reason: 'exit 3: no dat files' });
  }, 30_000);

  it('tells whether what the script started went with it', async () => {
    const port = await freePort();
    const clean = new RynthProcess(script('exec.sh', `exec ${listener(port)}`), port);
    await clean.start('http://localhost:3231');
    expect(await clean.crash(2000)).toEqual({ alone: true, free: true });
    const orphaning = new RynthProcess(script('child.sh', `${listener(port)} &\nwait`), port);
    await orphaning.start('http://localhost:3231');
    expect(await orphaning.crash(1000)).toEqual({ alone: false, free: true });
  }, 40_000);

  it('starts nothing after the last stop', async () => {
    const port = await freePort();
    const rynth = new RynthProcess(script('late.sh', `exec ${listener(port)}`), port);
    await rynth.close();
    expect((await rynth.start('http://localhost:3231')).ok).toBe(false);
    expect([rynth.running, await portFree(port)]).toEqual([false, true]);
  }, 30_000);

  it('keeps home paths out of the reason', async () => {
    // Built from pieces: the push scan refuses anything that looks like a real home path.
    const fake = ['', 'home', 'nobody', 'x', 'y'].join('/');
    const rynth = new RynthProcess(script('home.sh', `echo "cannot read ${fake}" >&2; exit 1`), await freePort());
    expect((await rynth.start('http://localhost:3231')).reason).toBe('exit 1: cannot read <path>');
  }, 30_000);

  it('does not start beside something already on the port', async () => {
    const port = await freePort();
    const server = createServer().listen(port, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const rynth = new RynthProcess(script('unused.sh', 'echo READY x'), port);
    expect(await rynth.start('http://localhost:3231')).toMatchObject({ ok: false, reason: `port ${port} is already in use` });
    server.close();
  }, 30_000);
});

describe('the window step U drags', () => {
  // Rynth's windows of the run of 2026-12-30 with release 2026.12.28.1, as logged, over a character whose Quests panel was open.
  const WINDOWS = [[6, 59, 309, 247], [11, 59, 298, 236], [471, 175, 322, 124], [41, 89, 642, 302], [71, 119, 562, 362]].map(([x, y, w, h]) => ({ x, y, w, h }));
  const quests = async (x: number, y: number): Promise<boolean> => !(x >= 8 && x < 348 && y >= 84 && y < 322);

  it('is one it can take hold of again after the drag', async () => {
    // The first lies under the second, which is free at first and would end under the panel; the third lies under the fourth.
    expect(await windowToDrag(WINDOWS, quests)).toEqual(WINDOWS[3]);
  });

  it('is the first one where nothing is in the way, and none where every title bar is covered', async () => {
    const apart = [WINDOWS[0], WINDOWS[2]];
    expect(await windowToDrag(apart, async () => true)).toEqual(WINDOWS[0]);
    // The first one's title bar is covered where it stands, and only there.
    expect(await windowToDrag(apart, async (x, y) => !(x === 160.5 && y === 69))).toEqual(WINDOWS[2]);
    expect(await windowToDrag(apart, async () => false)).toBeNull();
    expect(await windowToDrag([], async () => true)).toBeNull();
  });
});

/**
 * The acgl2-only object census (tools/lib/acgl2-object-census-lib.ts). Fakes only. The camera matrices are built with @ac/world-geom's cameraMatrices (three-free), the frustum test is
 * the lib's plain clip-space test. Positive controls: a scene whose live, in-frustum objects all carry the drawn stamp passes. Negative controls: an object missing from the feed (not
 * drawn, in the frustum, live, no expected reason) fails; and each expected reason excuses only its own case (the same object with the reason removed fails again).
 */
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { cameraProjectionInto, cameraViewMatrixInto } from '@ac/world-geom';
import {
  EXIT_MISSING, EXIT_PASS, EXIT_UNTRUSTED, PHYSICS_NO_DRAW, formatCensus, judgeCensus, judgeObject, objectCensusJs, redactionOf, savedCensus, zoneOf,
  type CensusCamera, type CensusCapture, type CensusObject,
} from '../tools/lib/acgl2-object-census-lib.ts';

/** The camera at the origin looking down -z (identity orientation), 60 degrees vertical, 16:9, near 0.1, far 500 (the world camera's own matrices, not mirrored). */
function camera(): CensusCamera {
  const view = new Float64Array(16), proj = new Float64Array(16);
  cameraViewMatrixInto(view, { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 } });
  cameraProjectionInto(proj, 60, 16 / 9, 0.1, 500, false);
  return { view: Array.from(view), proj: Array.from(proj) };
}

let nextGuid = 1000;
function obj(p: Partial<CensusObject> = {}): CensusObject {
  return { guid: nextGuid++, wcid: 100, name: 'Barrel', setupId: 0x02000010, kind: 'item', wielderId: 0, physicsState: 0, x: 0, y: 0, z: -10, hasRecord: true, drawn: true, why: 'drawn', live: true, cell: undefined, own: false, ...p };
}

function capture(objects: CensusObject[], p: Partial<CensusCapture> = {}): CensusCapture {
  return {
    ok: true, objects, objectsTotal: objects.length, player: { present: true, drawn: true }, camera: camera(), acgl2Enabled: true,
    feed: { tracked: objects.length, held: objects.length, drawn: objects.filter((o) => o.drawn).length, faults: 0, declined: {} }, ...p,
  };
}

const OWN = (): CensusObject => obj({ own: true, kind: 'player', name: 'OwnCharacterName', guid: 0x50000001, x: 0, y: 0, z: -3 });

import { hasNonOwnObjects, notLiveProbeJs, settleNotLive } from '../tools/lib/acgl2-object-census-lib.ts';

describe('zoneOf: a plain frustum test from the world camera matrices', () => {
  const cam = camera();
  it('classifies in-frustum, edge, outside, behind and beyond-far', () => {
    expect(zoneOf(cam, { x: 0, y: 0, z: -10 })).toBe('in-frustum');
    expect(zoneOf(cam, { x: 0, y: 0, z: 10 })).toBe('behind');
    expect(zoneOf(cam, { x: 100, y: 0, z: -10 })).toBe('outside');
    expect(zoneOf(cam, { x: 0, y: 0, z: -1000 })).toBe('beyond-far');
    // half-width at 10 m: tan(30 deg) * (16/9) * 10 = 10.26 m; 9.9 m is 96% of the half-width -> edge at margin 0.1, in-frustum at margin 0.01
    expect(zoneOf(cam, { x: 9.9, y: 0, z: -10 })).toBe('edge');
    expect(zoneOf(cam, { x: 9.9, y: 0, z: -10 }, 0.01)).toBe('in-frustum');
    expect(zoneOf(cam, { x: null, y: 0, z: 0 })).toBe('no-position');
    expect(zoneOf(cam, { x: 0, y: 0, z: -100 }, 0.1, 50)).toBe('beyond-far'); // --range-m
  });
});

describe('judgeCensus: every live, in-range, in-frustum object needs a drawn stamp or an expected reason', () => {
  it('positive control: all drawn passes (exit 0), and the own character counts but is not a judged object', () => {
    const r = judgeCensus(capture([OWN(), obj(), obj({ x: 3 }), obj({ kind: 'creature', name: 'Drudge' })]));
    expect(r.exitCode).toBe(EXIT_PASS); expect(r.counts.MISSING).toBe(0); expect(r.judged).toBe(3);
  });
  it('negative control: an object missing from the feed fails the census (exit 4) and is named', () => {
    const lost = obj({ drawn: false, why: 'part-state', name: 'Lost Chest', guid: 4242 });
    const r = judgeCensus(capture([OWN(), obj(), lost]));
    expect(r.exitCode).toBe(EXIT_MISSING);
    const row = r.rows.find((x) => x.status === 'MISSING')!;
    expect(row.id).toBe('guid:4242'); expect(row.reason).toContain('part-state');
    expect(formatCensus('s', r)).toContain('Lost Chest');
  });
  const base = { drawn: false, why: 'not-live' as string | null };
  it('each expected reason excuses its own case, and ONLY it: the same object without the reason is MISSING', () => {
    const cases: Array<[string, Partial<CensusObject>, Partial<CensusObject>]> = [
      ['NoDraw', { physicsState: PHYSICS_NO_DRAW }, { physicsState: 0 }],
      ['no setup', { setupId: 0 }, { setupId: 0x02000010 }],
      ['not live', { live: false }, { live: true }],
      ['outside the frustum', { x: 500 }, { x: 0 }],
      ['behind', { z: 10 }, { z: -10 }],
      ['frustum edge', { x: 9.9 }, { x: 0 }],
      ['culled by cell (interior, cell not held)', { why: 'cell-not-held', cell: 0x105 }, { why: 'part-state', cell: 0x105 }],
      ['culled by cell (interior, the dungeon drawn set: cellDrawn false)', { why: 'not-live', cellDrawn: false, cell: 0x136 }, { why: 'not-live', cellDrawn: true, cell: 0x136 }],
      ['culled by cell (the dungeon drawn set, but an exterior cell)', { why: 'not-live', cellDrawn: false, cell: 0x136 }, { why: 'not-live', cellDrawn: false, cell: 0x0021 }],
      ['culled by cell (interior, the host cell rule: _culledByCell)', { why: 'not-live', culledByCell: true, cellSlotVisible: false, cell: 0x136 }, { why: 'not-live', culledByCell: true, cellSlotVisible: true, cell: 0x136 }],
      ['culled by cell (interior, _culledByCell, a land-cell object)', { why: 'not-live', culledByCell: true, cellSlotVisible: false, cell: 0x136 }, { why: 'not-live', culledByCell: true, cellSlotVisible: false, cell: 0x0021 }],
      ['culled by cell (interior, _culledByCell, no record answer)', { why: 'not-live', culledByCell: true, cellSlotVisible: false, cell: 0x136 }, { why: 'not-live', culledByCell: true, cellSlotVisible: undefined, cell: 0x136 }],
    ];
    for (const [name, excused, notExcused] of cases) {
      const a = judgeCensus(capture([OWN(), obj(), obj({ ...base, ...excused })]));
      expect(a.exitCode, `${name}: excused`).toBe(EXIT_PASS);
      expect(a.rows.some((r) => r.status === 'expected'), `${name}: has an expected row`).toBe(true);
      const b = judgeCensus(capture([OWN(), obj(), obj({ ...base, ...notExcused })]));
      expect(b.exitCode, `${name}: not excused`).toBe(EXIT_MISSING);
    }
  });
  it('a cell decline excuses only an INTERIOR object: an exterior (land cell) or cell-unknown object declined cell-not-held / cell-unknown is MISSING', () => {
    for (const why of ['cell-not-held', 'cell-unknown']) {
      for (const cell of [0x0021, undefined]) {
        const r = judgeCensus(capture([OWN(), obj(), obj({ drawn: false, why, cell })]));
        expect(r.exitCode, `${why} cell ${cell}`).toBe(EXIT_MISSING);
        expect(r.cellCulled).toBe(0);
      }
      const interior = judgeCensus(capture([OWN(), obj(), obj({ drawn: false, why, cell: 0x105 })]));
      expect(interior.exitCode).toBe(EXIT_PASS); expect(interior.cellCulled).toBe(1);
    }
  });
  it('the interior threshold is env cell 0x100: 0x100 is interior (excused), 0xff is not (MISSING), and so are 0x0 and 0x21', () => {
    for (const [cell, excused] of [[0x100, true], [0x101, true], [0xff, false], [0x21, false], [0x0, false]] as Array<[number, boolean]>) {
      const r = judgeCensus(capture([OWN(), obj(), obj({ drawn: false, why: 'cell-not-held', cell })]));
      expect(r.exitCode, `cell 0x${cell.toString(16)}`).toBe(excused ? EXIT_PASS : EXIT_MISSING);
    }
    expect(judgeObject(obj({ drawn: false, why: 'cell-unknown', cell: 0x100 }), 'in-frustum').status).toBe('expected');
    expect(judgeObject(obj({ drawn: false, why: 'cell-unknown', cell: 0xff }), 'in-frustum').status).toBe('MISSING');
  });
  it('a scene where EVERY in-frustum object is declined cell-unknown is never a pass (exit 4 for exterior objects, exit 3 for interior ones that left nothing drawn)', () => {
    const ext = judgeCensus(capture([OWN(), obj({ drawn: false, why: 'cell-unknown' }), obj({ drawn: false, why: 'cell-unknown', x: 2 })], { feed: { tracked: 2, held: 2, drawn: 0, faults: 0, declined: { 'cell-unknown': 2 } } }));
    expect(ext.exitCode).not.toBe(EXIT_PASS);
    const int = judgeCensus(capture([OWN(), obj({ drawn: false, why: 'cell-unknown', cell: 0x105 }), obj({ drawn: false, why: 'cell-unknown', cell: 0x106 })], { feed: { tracked: 2, held: 2, drawn: 0, faults: 0, declined: { 'cell-unknown': 2 } } }));
    expect(int.exitCode).toBe(EXIT_UNTRUSTED);
    expect(int.controls.failures.join(' ')).toMatch(/drawn/);
  });
  it('the own player in an interior cell (0x100 and above) is exit 3 "interior scene: not judged", never 4, even with a MISSING object; an exterior cell, or none, keeps the 4', () => {
    const missing = (): CensusObject => obj({ drawn: false, why: 'part-state' });
    for (const cell of [0x100, 0x105, 0xffff]) {
      const r = judgeCensus(capture([OWN(), obj(), missing()].map((o) => (o.own ? { ...o, cell } : o))));
      expect(r.counts.MISSING).toBe(1); // the object IS missing; the scene is just not judgeable
      expect(r.exitCode).toBe(EXIT_UNTRUSTED);
      expect(r.controls.failures.join(' ')).toMatch(/interior scene: not judged/);
    }
    for (const cell of [0xff, 0x21, 0x0, undefined]) {
      const r = judgeCensus(capture([OWN(), obj(), missing()].map((o) => (o.own ? { ...o, cell } : o))));
      expect(r.exitCode).toBe(EXIT_MISSING);
      expect(r.controls.failures.join(' ')).not.toMatch(/interior scene/);
    }
  });
  it('zero drawn is not a pass: no non-own object drawn, or feed.drawn === 0, is exit 3 even with minJudged 0', () => {
    const none = judgeCensus(capture([OWN(), obj({ x: 900, drawn: false })]), { minJudged: 0 });
    expect(none.exitCode).toBe(EXIT_UNTRUSTED);
    const feed0 = judgeCensus(capture([OWN(), obj()], { feed: { tracked: 1, held: 1, drawn: 0, faults: 0, declined: {} } }));
    expect(feed0.exitCode).toBe(EXIT_UNTRUSTED); expect(feed0.controls.failures.join(' ')).toContain('0 drawn');
  });
  it('judged counts only drawn or MISSING objects: an object a cell explains is reported as cellCulled, not judged', () => {
    const r = judgeCensus(capture([OWN(), obj(), obj({ drawn: false, why: 'cell-not-held', cell: 0x105 }), obj({ drawn: false, why: 'part-state' })]));
    expect(r.judged).toBe(2); expect(r.cellCulled).toBe(1); expect(r.counts.MISSING).toBe(1);
    expect(formatCensus('s', r)).toContain('1 culled by an interior cell (not judged)');
  });
  it('a held item is judged by its holder: drawn holder -> drawn, missing holder -> MISSING, an unknown holder -> expected', () => {
    const holder = obj({ guid: 7001 }), held = obj({ guid: 7002, wielderId: 7001, drawn: true, why: 'drawn', x: null, z: null });
    expect(judgeCensus(capture([OWN(), holder, held])).counts.MISSING).toBe(0);
    const lostHolder = obj({ guid: 7001, drawn: false, why: 'recolour' });
    const r = judgeCensus(capture([OWN(), obj(), lostHolder, held]));
    expect(r.rows.filter((x) => x.status === 'MISSING')).toHaveLength(2);
    expect(judgeCensus(capture([OWN(), obj(), obj({ wielderId: 99999, drawn: false })])).counts.MISSING).toBe(0);
  });
  it('a held item needs its OWN drawn stamp: a drawn holder with an undrawn held item is MISSING, unless the item carries its own excuse', () => {
    const holder = obj({ guid: 7101 });
    const lost = obj({ guid: 7102, wielderId: 7101, drawn: false, why: 'copies-incomplete', x: null, z: null });
    const r = judgeCensus(capture([OWN(), holder, lost]));
    expect(r.exitCode).toBe(EXIT_MISSING);
    expect(r.rows.find((x) => x.status === 'MISSING')!.reason).toContain('held by a drawn holder');
    for (const excuse of [{ physicsState: PHYSICS_NO_DRAW }, { setupId: 0 }, { live: false }]) expect(judgeCensus(capture([OWN(), holder, { ...lost, ...excuse }])).exitCode).toBe(EXIT_PASS);
    // an item held by the own character follows the same rule
    const ownHeld = obj({ guid: 7103, wielderId: 0x50000001, drawn: false, why: 'part-state', x: null, z: null });
    expect(judgeCensus(capture([OWN(), obj(), ownHeld])).exitCode).toBe(EXIT_MISSING);
    expect(judgeCensus(capture([OWN(), obj(), { ...ownHeld, drawn: true }])).exitCode).toBe(EXIT_PASS);
  });
  it('the own character not posed is MISSING', () => {
    expect(judgeCensus(capture([OWN(), obj()], { player: { present: true, drawn: false } })).exitCode).toBe(EXIT_MISSING);
    expect(judgeCensus(capture([OWN(), obj()], { player: null })).exitCode).toBe(EXIT_MISSING);
  });
  it('controls: a census that did not run acgl2, has no camera or judged nothing is untrusted (exit 3), never a pass', () => {
    const objs = (): CensusObject[] => [OWN(), obj(), obj()];
    expect(judgeCensus(capture(objs(), { acgl2Enabled: false })).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture(objs(), { camera: null })).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture(objs(), { camera: { view: Array(16).fill(Number.NaN), proj: camera().proj } })).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture(objs(), { feed: null })).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture(objs(), { ok: false, why: 'no game loop hook' })).exitCode).toBe(EXIT_UNTRUSTED);
    // vacuous: only the own character, or everything outside the frustum
    expect(judgeCensus(capture([OWN()])).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture([OWN(), obj({ x: 900 })])).exitCode).toBe(EXIT_UNTRUSTED);
    expect(judgeCensus(capture([OWN(), obj({ x: 900 })]), { minJudged: 0 }).exitCode).toBe(EXIT_PASS);
  });
  it('judgeObject reports a missing mesh as a missing draw, not as an excuse', () => {
    expect(judgeObject(obj({ drawn: false, why: null, hasRecord: false }), 'in-frustum')).toMatchObject({ status: 'MISSING', reason: expect.stringContaining('no record') });
  });
});

describe('redaction: nothing private reaches the saved data', () => {
  it('players become placeholders, the own character is <own-player>, no account or URL text', () => {
    const objects = [OWN(), obj({ kind: 'player', name: 'Zara Fakeplayer', guid: 0x50000777 }), obj({ kind: 'player', name: 'Quill Fakeplayer', guid: 0x50000555 }), obj({ name: 'Barrel', guid: 4001 })];
    const cap = capture(objects);
    const json = JSON.stringify(savedCensus('eastham-square', 'high', cap, judgeCensus(cap)));
    for (const secret of ['OwnCharacterName', 'Zara', 'Quill', 'Fakeplayer', String(0x50000001), String(0x50000777), String(0x50000555)]) expect(json).not.toContain(secret);
    expect(json).not.toMatch(/password|account=|https?:\/\/|\/home\//i);
    expect(json).toContain('own-player'); expect(json).toContain('player#1'); expect(json).toContain('player#2'); expect(json).toContain('guid:4001');
    const red = redactionOf(objects);
    expect(red(objects[1]).id).toBe('player#2'); expect(red(objects[2]).id).toBe('player#1'); // numbered by guid order, stable between runs
  });
});

describe('the page task', () => {
  it('parses, holds no backtick, reads the host records and the camera and never the three draw census', () => {
    const js = objectCensusJs({ itemTypeCreature: 16, descFlagPlayer: 8 }, 30);
    expect(js.includes('`')).toBe(false);
    expect(() => new Script(js)).not.toThrow();
    expect(js).toContain('serverObjectManager'); expect(js).toContain('sm.cameraRecord'); expect(js).toContain('o.objCellId'); // the cell comes from the host record first
    expect(js).toContain('acDebug.dungeonCellDrawn'); expect(js).toContain('cellDrawn: dungeonDrawn(o)'); // the dungeon cell answer (surfaceCellDrawn is undefined for a dungeon cell)
    expect(js).not.toContain('renderBufferDirect'); // no three draw hook: the reference is the host's records
  });
});

describe('the page task reads the drawn stamp from the object records', () => {
  const LATEST = 12;
  const run = (objs: Array<[number, Record<string, unknown>]>, selfStamp: number): { objects: Array<{ guid: number; drawn: boolean }>; player: { present: boolean; drawn: boolean } | null } => {
    const win: Record<string, unknown> = {
      __ac: {
        sceneManager: { scene: { children: [] }, cameraRecord: null }, serverObjectManager: { getAllObjects: () => new Map(objs), ownGuids: () => [], records: { self: { drawnFrame: selfStamp, partCount: 5 } } },
        acgl2: { enabled: true, objectFeed: () => null },
      },
      __twin: { loop: () => undefined }, requestAnimationFrame: () => 1,
    };
    win.window = win;
    const out = new Script(objectCensusJs({ itemTypeCreature: 16, descFlagPlayer: 8 }, 1)).runInNewContext(win);
    return JSON.parse(JSON.stringify(out));
  };
  const o = (record: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ weenieClassId: 1, name: 'x', setupId: 2, objectDescFlags: 0, itemType: 0, physicsState: 0, worldX: 0, worldY: 0, worldZ: 0, record, ...extra });
  it('an object is drawn when its record\'s drawnFrame is the newest frame any record carries; an older stamp, a record never posed (-1) and no record at all are not', () => {
    const res = run([[1, o({ drawnFrame: LATEST })], [2, o({ drawnFrame: LATEST - 3 })], [3, o({ drawnFrame: -1 })], [4, o(undefined, { mesh: { userData: {} } })]], LATEST);
    const drawn = new Map(res.objects.map((x) => [x.guid, x.drawn]));
    expect(drawn.get(1)).toBe(true);
    expect(drawn.get(2)).toBe(false);
    expect(drawn.get(3)).toBe(false);
    expect(drawn.get(4)).toBe(false);
    expect(res.player).toEqual({ present: true, drawn: true });
  });
  it('an object exists for the census when it has a record, not a mesh; its cell falls back to the record\'s cell, never to the root\'s', () => {
    type Row = { guid: number; hasRecord: boolean; cell?: number };
    const res = run([
      [1, o({ drawnFrame: -1, cellId: 0xa9b40123 | 0 })], // a record, no mesh, no host cell id
      [2, o(undefined, { mesh: { userData: { objCellId: 0x0105 } } })], // a mesh, no record: the root's cell is not read
      [3, o({ drawnFrame: -1, cellId: 0 }, { objCellId: 0xa9b40130 })], // the host's own cell id wins
      [4, o({ drawnFrame: -1, cellId: -1 })], // the record says indoors in an unknown cell: no cell
    ], LATEST);
    const by = new Map((res.objects as unknown as Row[]).map((x) => [x.guid, x]));
    expect(by.get(1)).toMatchObject({ hasRecord: true, cell: 0x0123 });
    expect(by.get(2)!.hasRecord).toBe(false);
    expect(by.get(2)!.cell).toBeUndefined();
    expect(by.get(3)).toMatchObject({ hasRecord: true, cell: 0x0130 });
    expect(by.get(4)).toMatchObject({ hasRecord: true });
    expect(by.get(4)!.cell).toBeUndefined();
  });
  it('the old stamp on the three root is not read: a root carrying the newest stamp under the old symbol does not make a stale record drawn', () => {
    const root: Record<symbol, number> = { [Symbol('acgl2DrawnFrame')]: LATEST };
    const res = run([[1, o({ drawnFrame: LATEST })], [2, o({ drawnFrame: LATEST - 3 }, { mesh: root })]], LATEST - 5);
    expect(res.objects.find((x) => x.guid === 2)!.drawn).toBe(false);
    expect(res.player).toEqual({ present: true, drawn: false }); // the self record is judged by its own stamp
  });
});

describe('hasNonOwnObjects: the retry and realm diagnostic gate (objectsTotal counts the own character, so it is never 0 on a logged-in page)', () => {
  const obj = (own: boolean) => ({ own }) as any;
  it('an own-only capture has none; any other object counts; an empty capture has none', () => {
    expect(hasNonOwnObjects({ objects: [obj(true)] })).toBe(false);
    expect(hasNonOwnObjects({ objects: [obj(true), obj(false)] })).toBe(true);
    expect(hasNonOwnObjects({ objects: [] })).toBe(false);
  });
});

describe('settleNotLive: wait for the feed\'s not-live decline count to hold still', () => {
  const run = (counts: Array<number | null>, opts: { timeoutMs?: number } = {}) => {
    let t = 0, i = 0;
    const waits: number[] = [];
    return settleNotLive(async () => counts[Math.min(i++, counts.length - 1)], async (ms) => { waits.push(ms); t += ms; }, { now: () => t, ...opts }).then((r) => ({ r, waits }));
  };
  it('settles once the count has been unchanged for 3 consecutive samples, and reports the count and the wait', async () => {
    const { r } = await run([31, 25, 21, 21, 21, 40]);
    expect(r).toEqual({ settled: true, count: 21, waitedMs: 4000, polls: 5 });
  });
  it('a count that keeps changing stops at the bound, unsettled, with the last count', async () => {
    const { r } = await run([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], { timeoutMs: 6000 });
    expect(r.settled).toBe(false);
    expect(r.waitedMs).toBe(6000);
  });
  it('a probe with no feed (null) ends the wait at once, unsettled', async () => {
    const { r, waits } = await run([null]);
    expect(r).toEqual({ settled: false, count: null, waitedMs: 0, polls: 1 });
    expect(waits).toEqual([]);
  });
  it('the probe page task steps frames and reads the not-live slot (index 5) of the feed\'s declined counts; no feed gives null', () => {
    const mk = (feed: any) => { let loops = 0; const win: any = { __ac: { acgl2: feed === null ? undefined : { objectFeed: () => feed } }, __twin: { loop: () => { loops++; } }, requestAnimationFrame: () => 1 }; win.window = win; return { win, loops: () => loops }; };
    const c = mk({ traceWhy: () => undefined, counts: { declined: [0, 0, 0, 0, 0, 7, 0] } });
    expect(new Script(notLiveProbeJs(3)).runInNewContext(c.win)).toBe(7);
    expect(c.loops()).toBe(3);
    expect(new Script(notLiveProbeJs()).runInNewContext(mk(null).win)).toBeNull();
    expect(notLiveProbeJs()).not.toContain('`');
  });
});

describe('a cell cull is reported as one wherever the object stands against the frustum (C2-ob)', () => {
  it('a flood-culled interior object behind the camera is counted as culled by cell, not as outside the frustum', () => {
    const o = obj({ drawn: false, why: 'not-live', cellDrawn: false, culledByCell: true, cell: 0x10c, x: 0, y: 0, z: 50 });
    const r = judgeCensus(capture([OWN(), obj(), o]));
    const row = r.rows.find((x) => x.cell === 0x10c)!;
    expect(row.zone).not.toBe('in-frustum');
    expect(row.reason).toContain('culled by cell');
    expect(r.cellCulled).toBe(1);
  });
  it('an object outside the frustum in a drawn cell is still just outside the frustum', () => {
    const o = obj({ drawn: false, why: 'not-live', cellDrawn: true, cell: 0x125, x: 0, y: 0, z: 50 });
    const r = judgeCensus(capture([OWN(), obj(), o]));
    const row = r.rows.find((x) => x.cell === 0x125)!;
    expect(row.reason).toContain('outside the frustum');
    expect(r.cellCulled).toBe(0);
  });
});

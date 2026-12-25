/**
 * tools/playtest/lever-doors.ts: a strict walk stopped at a door only a lever, switch or pressure plate opens gets through it from the playbook's offline `leverDoors` map.
 * One describe per rule of the owner's order of work (the numbers are the task's): the lookup (1), an open door is never pulled (2), the opener choice (3), use versus plate
 * (4), the swing and the doorway within `reset` (5), and doors that need doors (6). Each test asserts the PATH the step took (what was walked to and used, in order), not only the
 * answer. The world is tests/_harness/leverWorld.ts: doors on a fake clock, links that toggle (a second working shuts an open door).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_RESET_S, OPENER_WALK_MS, guidTarget, globalOf, openLeverDoor, pointTarget, resolveDoor, type DoorRef, type LeverEnv, type LeverPoint } from '../tools/playtest/lever-doors.ts';
import type { LeverDoorMap, LeverOpener } from '../tools/playtest/playbook.ts';
import { hex, LeverWorld } from './_harness/leverWorld.ts';
import { parseMapCoords, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';

const G = 0x70000001, LEAF = 0x70000002, H = 0x70000003, K = 0x70000004, J = 0x70000005;
const S1 = 0x70000010, S2 = 0x70000011, S3 = 0x70000012, PLATE = 0x70000020;
const PLATE_AT: LeverPoint = { cell: 0x01d20114, x: 12.5, y: 8.25, z: -6 };

const opener = (guid: number, o: Partial<LeverOpener> = {}): LeverOpener => ({ guid, wcid: 1000 + (guid & 0xff), kind: 'use', cell: 0x01d20114, x: 10, y: 10, z: -6, via: [], ...o });
const plate = (guid: number): LeverOpener => opener(guid, { kind: 'walk', ...PLATE_AT, wcid: 2000 });
const entry = (openers: LeverOpener[], reset = 30, skipped = 0) => ({ wcid: 5, reset, openers, skipped });
const ref = (guid: number, name = 'Iron Door'): DoorRef => ({ guid, name });

function rig(map: LeverDoorMap, build: (w: LeverWorld) => void): { w: LeverWorld; env: LeverEnv; notes: string[] } {
  const w = new LeverWorld();
  build(w);
  const notes: string[] = [];
  const env: LeverEnv = { map, agent: w, now: () => w.now, sleep: w.sleep, checkDeadline: () => undefined, note: (l) => { notes.push(l); } };
  return { w, env, notes };
}
const useSwitch = (w: LeverWorld, guid: number, toggles: number[]): void => w.addOpener({ guid, kind: 'use', toggles });
const stepOnPlate = (w: LeverWorld, guid: number, toggles: number[]): void => w.addOpener({ guid, kind: 'walk', toggles, at: PLATE_AT });

// ----------------------------------------------------------------------------------------------------------------------------------- 1 lookup

describe('1. the lookup', () => {
  it('a door the map does not hold is stuck door-unopenable, names the door by guid and name, and touches nothing', async () => {
    const { w, env } = rig({}, (x) => { x.addDoor(G, 'Iron Door'); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'door-unopenable', door: { guid: G, name: 'Iron Door' } });
    expect(!r.ok && r.detail).toContain(`(guid ${G})`);
    expect(!r.ok && r.detail).toContain("names nothing that opens this door; the guide step needs instructions that reach an opener the data has, or the data needs the opener");
    expect(w.acts).toEqual([]);
  });

  it('a door whose openers are all traps (empty list) is stuck onlytraps, and nothing is walked to or used', async () => {
    const { w, env } = rig({ [G]: entry([], 30, 2) }, (x) => { x.addDoor(G, 'Iron Door'); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'onlytraps', door: { guid: G } });
    expect(!r.ok && r.detail).toContain('2 skipped');
    expect(w.acts).toEqual([]);
  });

  it('the second leaf of a double door follows leafOf once to its parent and works the PARENT\'s opener', async () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1)]), [LEAF]: { leafOf: G } };
    const { w, env } = rig(map, (x) => { x.addDoor(G, 'Iron Door'); x.addDoor(LEAF, 'Iron Door'); useSwitch(x, S1, [G, LEAF]); });
    const r = await openLeverDoor(env, ref(LEAF));
    expect(r.ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(LEAF)}`]);
  });

  it('leafOf is followed once only: a leaf of a leaf, or of a door the map lacks, is noopener', () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1)]), [LEAF]: { leafOf: G }, [K]: { leafOf: LEAF }, [J]: { leafOf: 424242 } };
    expect(resolveDoor(map, LEAF)?.guid).toBe(G);
    expect(resolveDoor(map, K)).toBeNull();
    expect(resolveDoor(map, J)).toBeNull();
    expect(resolveDoor(map, 777)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------------------------------ 2 never pull an open door

describe('2. a door that is open in the client\'s view is never pulled', () => {
  it('open now: ok, no walk, no Use, no point (a second activation through a link would SHUT it)', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), plate(PLATE)]) }, (x) => { x.addDoor(G, 'Iron Door', 30, true); useSwitch(x, S1, [G]); stepOnPlate(x, PLATE, [G]); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: true });
    expect(w.acts).toEqual([]);
    expect(w.isOpen(G)).toBe(true);
  });
});

// --------------------------------------------------------------------------------------------------------------------------- 3 which opener

describe('3. the opener: the first, in the map\'s order, that the client\'s own walk reaches with the door shut', () => {
  it('the first opener is used when it is reachable; the second is never touched', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), opener(S2)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); useSwitch(x, S2, [G]); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`]);
  });

  it('an opener the walk cannot reach is passed over: the second is walked to and used, the first never Used', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), opener(S2)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); useSwitch(x, S2, [G]); x.unreachable.add(hex(S1)); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(G)}`]);
  });

  it('an opener whose Use is refused is passed over for the next one', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), opener(S2)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); useSwitch(x, S2, [G]); x.useRefused.add(S1); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(G)}`]);
  });

  it('every opener unreachable is stuck opener-beyond-door naming the door and each opener', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), opener(S2)]) }, (x) => { x.addDoor(G, 'Iron Door'); x.unreachable.add(hex(S1)); x.unreachable.add(hex(S2)); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'opener-beyond-door', door: { guid: G, name: 'Iron Door' } });
    expect(!r.ok && r.detail).toContain(`switch ${S1}`);
    expect(!r.ok && r.detail).toContain(`switch ${S2}`);
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
  });

  it('an opener stood at but the door never swings: noswing (not opener-beyond-door), every opener tried', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1), opener(S2)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); useSwitch(x, S2, [G]); x.deaf.add(G); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'noswing', door: { guid: G } });
    expect(w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(S1)}`, `use ${hex(S2)}`]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------- 4 use versus walk

describe('4. kind use: walk to it and Use it. kind walk: walk onto its exact point, never Use it', () => {
  it('use: the walk to the switch comes first, then exactly one Use sent to the switch\'s guid', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); });
    await openLeverDoor(env, ref(G));
    expect(w.acts.slice(0, 2)).toEqual([`walk ${guidTarget(S1)}`, `use ${guidTarget(S1)}`]);
    expect(w.acts.filter((c) => c.startsWith('use '))).toHaveLength(1);
  });

  it('walk: the walk goes onto the plate\'s exact point (cell, x, y, z as the playbook gave them), the plate is never Used, and the door swings', async () => {
    const { w, env } = rig({ [G]: entry([plate(PLATE)]) }, (x) => { x.addDoor(G, 'Iron Door'); stepOnPlate(x, PLATE, [G]); });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.calls).toContain(`point ${PLATE_AT.cell} ${PLATE_AT.x} ${PLATE_AT.y} ${PLATE_AT.z} within 0.5`);
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
    expect(w.acts).toEqual([`point ${PLATE_AT.cell} ${PLATE_AT.x} ${PLATE_AT.y} ${PLATE_AT.z} within 0.5`, `walk ${hex(G)}`]);
  });

  it('walk: the plate is not walked onto a second time on the way back once the door stands open at the doorway (a second trigger would shut it)', async () => {
    const { w, env } = rig({ [G]: entry([plate(PLATE)]) }, (x) => { x.addDoor(G, 'Iron Door'); stepOnPlate(x, PLATE, [G]); });
    await openLeverDoor(env, ref(G));
    expect(w.calls.filter((c) => c.startsWith('point '))).toHaveLength(1);
    expect(w.isOpen(G)).toBe(true);
  });

  it('the playbook position becomes map coordinates the client reads back to the same metre: landblock column and row added to the local x and y', () => {
    const g = globalOf(PLATE_AT);
    expect(g).toEqual({ x: 0x01 * 192 + 12.5, y: 0xd2 * 192 + 8.25 });
    // The agent's own toGlobal agrees with ours, and the text parses back through the agent's own reader to within 3 cm.
    expect(g).toEqual(toGlobal(PLATE_AT.cell, PLATE_AT.x, PLATE_AT.y));
    const { target, z } = pointTarget(PLATE_AT);
    const back = parseMapCoords(target)!;
    expect(Math.hypot(back.x - g.x, back.y - g.y)).toBeLessThan(0.03);
    expect(z).toBe(-6);
    // Another landblock: column 0xA9, row 0xB4.
    const p: LeverPoint = { cell: 0xa9b40105, x: 100.125, y: 3.5, z: 12 };
    const gp = globalOf(p);
    expect(gp).toEqual({ x: 0xa9 * 192 + 100.125, y: 0xb4 * 192 + 3.5 });
    const bp = parseMapCoords(pointTarget(p).target)!;
    expect(Math.hypot(bp.x - gp.x, bp.y - gp.y)).toBeLessThan(0.03);
  });
});

// ------------------------------------------------------------------------------------------------------------------- 5 swing, then the doorway

describe('5. confirm the swing, walk on to the doorway within reset seconds, pull once more if shut, then timed-door', () => {
  it('opens, the doorway is reached inside reset (default 30 s when the map says 0): ok, with the door confirmed open by the client state read', async () => {
    const { w, env, notes } = rig({ [G]: entry([opener(S1)], 0) }, (x) => { x.addDoor(G, 'Iron Door', DEFAULT_RESET_S); useSwitch(x, S1, [G]); x.walkMs.set(G, 20_000); });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.isOpen(G)).toBe(true);
    expect(notes.some((n) => n.includes('opened by switch'))).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`]);
  });

  it('shut on arrival (the walk outlasted reset): the opener is worked ONCE more, then the doorway is reached open', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1)], 30) }, (x) => { x.addDoor(G, 'Iron Door', 30); useSwitch(x, S1, [G]); x.walkQueue.set(G, [40_000, 5_000]); });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`, `walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`]);
  });

  it('shut on arrival twice: stuck timed-door naming the door, after exactly two workings of the opener (the retry is once, not a loop)', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1)], 30) }, (x) => { x.addDoor(G, 'Iron Door', 30); useSwitch(x, S1, [G]); x.walkMs.set(G, 40_000); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'timed-door', door: { guid: G, name: 'Iron Door' } });
    expect(w.acts.filter((c) => c === `use ${hex(S1)}`)).toHaveLength(2);
    expect(w.acts.filter((c) => c === `walk ${hex(G)}`)).toHaveLength(2);
  });

  it('a plate: shut on arrival means the plate is walked onto once more (the door is shut, so the second trigger opens it)', async () => {
    const { w, env } = rig({ [G]: entry([plate(PLATE)], 30) }, (x) => { x.addDoor(G, 'Iron Door', 30); stepOnPlate(x, PLATE, [G]); x.walkQueue.set(G, [40_000, 5_000]); });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.calls.filter((c) => c.startsWith('point '))).toHaveLength(2);
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------------------------------- 6 doors that need doors

describe('6. an opener behind another lever door: recursion with a visited set, depth 3', () => {
  it('walking to G\'s switch stops at lever door H: H is opened FIRST (its own switch), then the switch of G is walked to and used', async () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1)]), [H]: entry([opener(S2)]) };
    const { w, env } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); useSwitch(x, S1, [G]); useSwitch(x, S2, [H]);
      x.blocks.set(hex(S1), [H]);
    });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.acts).toEqual([
      `walk ${hex(S1)}`, // stopped at H
      `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(H)}`, // H opened and walked up to
      `walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`,
    ]);
  });

  it('a plate behind a lever door is the same: the lever door is opened, then the plate point is walked onto', async () => {
    const map: LeverDoorMap = { [G]: entry([plate(PLATE)]), [H]: entry([opener(S2)]) };
    const key = `point ${PLATE_AT.cell} ${PLATE_AT.x} ${PLATE_AT.y} ${PLATE_AT.z}`;
    const { w, env } = rig(map, (x) => { x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); stepOnPlate(x, PLATE, [G]); useSwitch(x, S2, [H]); x.blocks.set(key, [H]); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts.map((c) => c.replace(/ within .*/, ''))).toEqual([key, `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(H)}`, key, `walk ${hex(G)}`]);
  });

  it('a door met a second time is stuck lever-cycle naming it: G\'s switch is behind H, and H\'s switch is behind G', async () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1)]), [H]: entry([opener(S2)]) };
    const { w, env } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); useSwitch(x, S1, [G]); useSwitch(x, S2, [H]);
      x.blocks.set(hex(S1), [H]); x.blocks.set(hex(S2), [G]);
    });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'lever-cycle', door: { guid: G, name: 'Iron Door' } });
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
  });

  it('a chain deeper than 3 lever doors is stuck lever-cycle, with the walk made to no more than depth 3', async () => {
    const D = [G, H, K, J, 0x70000006];
    const sw = [S1, S2, S3, 0x70000013, 0x70000014];
    const map: LeverDoorMap = {};
    D.forEach((d, i) => { map[d] = entry([opener(sw[i])]); });
    const { w, env } = rig(map, (x) => {
      D.forEach((d, i) => { x.addDoor(d, `Door ${i}`); useSwitch(x, sw[i], [d]); if (i + 1 < D.length) x.blocks.set(hex(sw[i]), [D[i + 1]]); });
    });
    const r = await openLeverDoor(env, ref(G, 'Door 0'));
    expect(r).toMatchObject({ ok: false, reason: 'lever-cycle' });
    expect(!r.ok && r.detail).toContain('deep');
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
  });

  it('a chain of three lever doors opens, innermost first (depth 3 is allowed)', async () => {
    const D = [G, H, K, J];
    const sw = [S1, S2, S3, 0x70000013];
    const map: LeverDoorMap = {};
    D.forEach((d, i) => { map[d] = entry([opener(sw[i])]); });
    const { w, env } = rig(map, (x) => {
      D.forEach((d, i) => { x.addDoor(d, `Door ${i}`); useSwitch(x, sw[i], [d]); if (i + 1 < D.length) x.blocks.set(hex(sw[i]), [D[i + 1]]); });
    });
    const r = await openLeverDoor(env, ref(G, 'Door 0'));
    expect(r.ok).toBe(true);
    expect(w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(0x70000013)}`, `use ${hex(S3)}`, `use ${hex(S2)}`, `use ${hex(S1)}`]);
  });

  it('G\'s first opener is behind a door that cannot be opened (noopener): that opener is passed over and the second opener works', async () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1), opener(S2)]) };
    const { w, env } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); useSwitch(x, S1, [G]); useSwitch(x, S2, [G]);
      x.blocks.set(hex(S1), [H]); // H is in no map entry
    });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(G)}`]);
  });

  it('every opener of G lies behind G itself (the walk is stopped by G): opener-beyond-door, not a cycle', async () => {
    const { env } = rig({ [G]: entry([opener(S1)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); x.blocks.set(hex(S1), [G]); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'opener-beyond-door', door: { guid: G } });
  });
});

describe('2b. rule 2 holds after the opener is reached, after recursion and before the retry pull', () => {
  it('G\'s switch is behind lever door H, and H\'s switch also opens G: G stands open after H, so S1 is never Used (a second activation would shut it) and the doorway is walked to', async () => {
    const map: LeverDoorMap = { [G]: entry([opener(S1)]), [H]: entry([opener(S2)]) };
    const { w, env } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); useSwitch(x, S1, [G]); useSwitch(x, S2, [H, G]);
      x.blocks.set(hex(S1), [H]);
    });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, `walk ${hex(S2)}`, `use ${hex(S2)}`, `walk ${hex(H)}`, `walk ${hex(G)}`]);
    expect(w.acts.includes(`use ${hex(S1)}`)).toBe(false);
    expect(w.isOpen(G)).toBe(true);
  });

  it('the same for a plate: the plate behind H is not stepped on once H\'s switch has opened G', async () => {
    const key = `point ${PLATE_AT.cell} ${PLATE_AT.x} ${PLATE_AT.y} ${PLATE_AT.z}`;
    const map: LeverDoorMap = { [G]: entry([plate(PLATE)]), [H]: entry([opener(S2)]) };
    const { w, env } = rig(map, (x) => { x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Bronze Gate'); stepOnPlate(x, PLATE, [G]); useSwitch(x, S2, [H, G]); x.blocks.set(key, [H]); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.calls.filter((c) => c.startsWith('point ')).length).toBe(1);
    expect(w.isOpen(G)).toBe(true);
  });

  it('on the retry: something else opens G while the walk goes back to the switch, so the switch is not Used a second time', async () => {
    const { w, env } = rig({ [G]: entry([opener(S1)], 30) }, (x) => {
      x.addDoor(G, 'Iron Door', 30); useSwitch(x, S1, [G]); x.walkQueue.set(G, [40_000, 5_000]);
      x.onWalk = (t, world) => { if (t === hex(S1) && world.calls.includes(`use ${hex(S1)}`)) { const d = world.doors.get(G)!; d.open = true; d.openedAt = world.now; } };
    });
    const r = await openLeverDoor(env, ref(G));
    expect(r.ok).toBe(true);
    expect(w.acts.filter((c) => c === `use ${hex(S1)}`)).toHaveLength(1);
    expect(w.acts.filter((c) => c === `walk ${hex(G)}`)).toHaveLength(2);
  });

  it('the second pull restarts the open timer: the note counts seconds from the second swing', async () => {
    const { env, notes } = rig({ [G]: entry([opener(S1)], 30) }, (x) => { x.addDoor(G, 'Iron Door', 30); useSwitch(x, S1, [G]); x.walkQueue.set(G, [40_000, 5_000]); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(notes.find((n) => n.includes('at the doorway'))).toContain('at the doorway 5 s after it swung');
  });
});

describe('an opener that is not in view', () => {
  /** Where switch `n` stands, and its walk key in the fake world. */
  const at = (n: number): LeverPoint => ({ cell: 0x01d20114, x: n, y: 10, z: -6 });
  const far = (guid: number, n: number): LeverOpener => opener(guid, { x: n });
  const point = (n: number, within = 2): string => `point ${0x01d20114} ${n} 10 -6 within ${within}`;
  const key = (n: number): string => `point ${0x01d20114} ${n} 10 -6`;
  const hiddenSwitch = (w: LeverWorld, guid: number, n: number, toggles: number[]): void => { w.addOpener({ guid, kind: 'use', toggles, at: at(n) }); w.hidden.add(guid); };

  it('is walked to by its recorded point, with the longer limit, then asked for by guid and used', async () => {
    const { w, env } = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts).toEqual([`walk ${hex(S1)}`, point(1), `walk ${hex(S1)}`, `use ${hex(S1)}`, `walk ${hex(G)}`]);
    expect(w.pointLimits).toEqual([OPENER_WALK_MS]);
  });

  it('behind a second lever door, whose opener is pulled first; the one behind that door itself is skipped; then the first opener is used', async () => {
    const S4 = 0x70000013;
    const map: LeverDoorMap = { [G]: entry([far(S1, 1)]), [H]: entry([far(S2, 2), far(S3, 3)]) };
    const { w, env, notes } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Oak Door');
      hiddenSwitch(x, S1, 1, [G]); hiddenSwitch(x, S2, 2, [H]); hiddenSwitch(x, S3, 3, [H]);
      x.addDoor(S4, 'unused'); x.blocks.set(key(1), [H]); x.blocks.set(key(2), [H]);
      x.hidden.add(G); x.hidden.add(H); // neither door is in view from the switches
    });
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(S3)}`, `use ${hex(S1)}`]);
    expect(w.acts.indexOf(point(2))).toBeLessThan(w.acts.indexOf(point(3)));
    expect(notes.some((n) => n.includes('its swing is not confirmed'))).toBe(true);
  });

  it('a door that reads shut after the far switch is noswing still; an opener in view keeps to today\'s rule for a door that reads unknown', async () => {
    const deaf = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); x.deaf.add(G); });
    expect(await openLeverDoor(deaf.env, ref(G))).toMatchObject({ ok: false, reason: 'noswing' });
    const near = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); x.hidden.add(G); });
    expect(await openLeverDoor(near.env, ref(G))).toMatchObject({ ok: false, reason: 'noswing' });
    expect(near.w.acts.some((c) => c.startsWith('point '))).toBe(false);
  });

  it('a switch that is gone costs one walk to its point, and the failure says it is not there', async () => {
    const { w, env } = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); x.hidden.add(S1); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'opener-unreachable' });
    expect(!r.ok && r.detail).toContain('the walk reached its recorded point and it is not there');
    expect(w.acts).toEqual([`walk ${hex(S1)}`, point(1), `walk ${hex(S1)}`]);
  });

  it('a walk stopped at a lever door opens that door, even when the switch is not listed: no walk by its point first', async () => {
    const map: LeverDoorMap = { [G]: entry([far(S1, 1)]), [H]: entry([far(S2, 2)]) };
    const { w, env } = rig(map, (x) => { x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Oak Door'); useSwitch(x, S1, [G]); useSwitch(x, S2, [H]); x.blocks.set(hex(S1), [H]); });
    w.inView = async (g) => g !== S1;
    expect((await openLeverDoor(env, ref(G))).ok).toBe(true);
    expect(w.acts.some((c) => c.startsWith('point '))).toBe(false);
    expect(w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(S2)}`, `use ${hex(S1)}`]);
  });

  it('a swing not seen at the switch but seen open at the door is confirmed', async () => {
    const { w, env } = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); x.hidden.add(G); x.onWalk = (t, lw) => { if (t === hex(G)) lw.hidden.delete(G); }; });
    env.doubted = new Set();
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: true });
    expect(r).not.toHaveProperty('unconfirmed');
    expect(env.doubted.size).toBe(0);
    expect(w.acts).toContain(`use ${hex(S1)}`);
  });

  it('in view and not reachable (no way, or sleeping monsters) is never walked to by its point', async () => {
    for (const text of ['stopped 8.0 m short: no way there', 'stopped: sleeping monsters stand in the only way on']) {
      const { w, env } = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); useSwitch(x, S1, [G]); });
      env.agent = { ...w, walkTo: async (t: string) => { w.calls.push(`walk ${t}`); return { ok: false, text }; }, walkToPoint: w.walkToPoint, use: w.use, doorOpen: w.doorOpen, inView: w.inView };
      expect(await openLeverDoor(env, ref(G))).toMatchObject({ ok: false, reason: 'opener-beyond-door' });
      expect(w.acts).toEqual([`walk ${hex(S1)}`]);
    }
  });

  it('a switch whose point cannot be walked to is opener-unreachable, not beyond the door', async () => {
    const { env } = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); x.unreachable.add(key(1)); });
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'opener-unreachable' });
    expect(!r.ok && r.detail).toContain('it is out of view, and the walk to its recorded point failed');
    expect(!r.ok && r.detail).not.toContain('beyond');
  });

  it('on the far side of its own door is beyond it, and the next opener is tried', async () => {
    const only = rig({ [G]: entry([far(S1, 1)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); x.blocks.set(key(1), [G]); });
    expect(await openLeverDoor(only.env, ref(G))).toMatchObject({ ok: false, reason: 'opener-beyond-door' });
    const two = rig({ [G]: entry([far(S1, 1), far(S2, 2)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, [G]); hiddenSwitch(x, S2, 2, [G]); x.blocks.set(key(1), [G]); });
    expect((await openLeverDoor(two.env, ref(G))).ok).toBe(true);
    expect(two.w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(S2)}`]);
  });

  it('whose swing nobody saw is tried last the next time, so a dead far switch does not keep the second one from being tried', async () => {
    const { w, env } = rig({ [G]: entry([far(S1, 1), far(S2, 2)]) }, (x) => { x.addDoor(G, 'Iron Door'); hiddenSwitch(x, S1, 1, []); hiddenSwitch(x, S2, 2, [G]); x.hidden.add(G); });
    env.doubted = new Set();
    expect(await openLeverDoor(env, ref(G))).toMatchObject({ ok: true, unconfirmed: true });
    expect(w.isOpen(G)).toBe(false);
    expect(await openLeverDoor(env, ref(G))).toMatchObject({ ok: true });
    expect(w.acts.filter((c) => c.startsWith('use '))).toEqual([`use ${hex(S1)}`, `use ${hex(S2)}`]);
    expect(w.isOpen(G)).toBe(true);
  });

  it('two doors that hold each other\'s switches end in a cycle', async () => {
    const map: LeverDoorMap = { [G]: entry([far(S1, 1)]), [H]: entry([far(S2, 2)]) };
    const { w, env } = rig(map, (x) => {
      x.addDoor(G, 'Iron Door'); x.addDoor(H, 'Oak Door');
      hiddenSwitch(x, S1, 1, [G]); hiddenSwitch(x, S2, 2, [H]); x.blocks.set(key(1), [H]); x.blocks.set(key(2), [G]);
    });
    expect(await openLeverDoor(env, ref(G))).toMatchObject({ ok: false, reason: 'lever-cycle' });
    expect(w.acts.length).toBeLessThan(8);
    expect(w.acts.some((c) => c.startsWith('use '))).toBe(false);
  });
});

describe('a port that cannot read doors or walk to a point cannot work a lever', () => {
  it('noopener, naming the door, with no calls', async () => {
    const w = new LeverWorld();
    w.addDoor(G, 'Iron Door');
    const env: LeverEnv = { map: { [G]: entry([opener(S1)]) }, agent: { walkTo: w.walkTo, use: w.use }, now: () => w.now, sleep: w.sleep, checkDeadline: () => undefined, note: () => undefined };
    const r = await openLeverDoor(env, ref(G));
    expect(r).toMatchObject({ ok: false, reason: 'noopener' });
    expect(w.calls).toEqual([]);
  });
});

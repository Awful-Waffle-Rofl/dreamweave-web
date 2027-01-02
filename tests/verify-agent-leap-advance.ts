/**
 * AGENT.leap-advances-route: which landings of a route's leap count (leapAdvance), on flat synthetic floors (no DATs).
 * Owner ruling, 2026-12-22: "Accept any landing that advances the current route"; never one that leads backwards or
 * onto a different route. The live fault: the walker's leap searches found a jump that flew past the aim within a few
 * points and then spent the whole rung looking for one that came back to it, so no take-off was "found".
 *
 * The world: a near floor x −10..0, a 4 m pit, a hall x 4..20 the route crosses to (5.5, 0), (10, 0), (18, 0) and turns
 * north to the goal (18, 10). Round it, floors that are NOT the route: a loop behind (a walk round the pit), a corridor
 * beside the hall behind a wall, a way to the goal from the far north, and a closed pocket.
 */
import { describe, expect, it } from 'vitest';
import { judgeLeapLanding, leapWalkOn, makeLeapAdvance, type LeapRoutePoint } from '../packages/renderer/src/agent/leapAdvance.ts';
import { jumpOptions, reaimJump, takeoffJump, type JumpKit, type JumpSpec } from '../packages/renderer/src/agent/jumpPlan.ts';
import { PathSearch, flightCrossesDisk, type NavPoint, type NavProbe } from '../packages/renderer/src/agent/navPlanner.ts';

type Rect = [number, number, number, number]; // x0 x1 y0 y1
const inside = (rects: Rect[], x: number, y: number): boolean => rects.some((r) => x >= r[0] && x <= r[1] && y >= r[2] && y <= r[3]);
/** A body walks a straight line while there is floor, on the floor it stands on. */
const probeOf = (rects: Rect[]): NavProbe => (from, to) => {
  const n = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 0.1));
  let p: NavPoint = { x: from.x, y: from.y, z: from.z };
  for (let i = 1; i <= n; i++) {
    const x = from.x + ((to.x - from.x) * i) / n, y = from.y + ((to.y - from.y) * i) / n;
    if (!inside(rects, x, y)) break;
    p = { x, y, z: from.z };
  }
  return p;
};

const NEAR: Rect = [-10, 0, -2, 2];
const HALL: Rect = [4, 20, -2, 2];
const NORTH: Rect = [16, 20, -2, 12];
const WORLD: Rect[] = [
  NEAR, HALL, NORTH,
  [-10, -8, -20, -2], [-10, 20, -20, -18], [16, 20, -20, -2], // the loop behind: near floor to the hall's far end
  [4, 14, 2.4, 4.4], // a corridor beside the hall, a wall between
  [4, 7, 4, 30], [4, 20, 27, 30], [16, 20, 12, 30], // and a long way from it to the goal
  [6, 9, -6, -4], // a closed pocket
];
const ROUTE: LeapRoutePoint[] = [{ x: 5.5, y: 0, z: 0, leap: 4 }, { x: 10, y: 0, z: 0 }, { x: 18, y: 0, z: 0 }];
const GOAL = { x: 18, y: 10, z: 0 };
const FROM: NavPoint = { x: -0.5, y: 0, z: 0 };
const at = (x: number, y: number, z = 0): NavPoint => ({ x, y, z });

describe('the landings that take the route on', () => {
  const rule = makeLeapAdvance(probeOf(WORLD), ROUTE, GOAL);

  it.each([
    ['just past the gap, beside the aim', 6, 1.5],
    ['past the next doorway', 12, 0],
    ['past two doorways', 19, 0.5],
  ])('%s counts', (_name, x, y) => {
    expect(rule(FROM, at(x, y))).not.toBeNull();
  });

  it('the walk goes on from the point that leaves the least to go, never back to one flown over', () => {
    const bent = makeLeapAdvance(probeOf(WORLD), ROUTE, GOAL);
    expect(bent(FROM, at(12, 0))).toBeGreaterThanOrEqual(2);
    expect(bent(FROM, at(19, 0.5))).toBe(3); // the goal itself: the route's length
  });

  it.each([
    ['backwards, farther back on the near floor (there is a walk round)', -6, 0, 0],
    ['backwards, nearer the lip on the near floor', -0.1, 0, 0],
    ['backwards, on the loop behind', -9, -19, 0],
    ['a different route, far off', 10, 28.5, 0],
    ['a corridor beside the hall behind a wall, within 5 m of the route', 9, 3.4, 0],
    ['a closed side pocket', 7.5, -5, 0],
    ['another floor, under the hall', 8, 0, -6],
    ['in the pit', 2, 0, -6],
  ])('%s is refused', (_name, x, y, z) => {
    expect(rule(FROM, at(x, y, z))).toBeNull();
  });

  it('a landing that leaves less than 1 m less to go than the take-off is refused', () => {
    // From half a metre short of the route's first point (23 m to go): 22.2 m is too little gain, 21.4 m is enough.
    expect(rule(at(5, 0), at(5.8, 0))).toBeNull();
    expect(rule(at(5, 0), at(6.6, 0))).not.toBeNull();
  });

  it('a spot farther than 5 m from the route ahead is refused, though a straight walk reaches it', () => {
    const wide = makeLeapAdvance(probeOf([NEAR, [4, 20, -2, 12]]), ROUTE, GOAL);
    expect(wide(FROM, at(10, 7))).toBeNull();
    expect(wide(FROM, at(10, 4))).not.toBeNull();
  });

  it('a later drop or leap is never flown past', () => {
    const dropped = makeLeapAdvance(probeOf(WORLD), [ROUTE[0], ROUTE[1], { ...ROUTE[2], drop: 6 }], GOAL);
    expect(dropped(FROM, at(19, 0.5))).toBeNull(); // out past the doorway the drop starts from: not on the route up to it
    expect(dropped(FROM, at(12, 0))).toBeLessThanOrEqual(1);
  });

  it('a goal with no height is not a point to land by', () => {
    const flat = makeLeapAdvance(probeOf(WORLD), [ROUTE[0]], { x: 18, y: 0 });
    expect(flat(FROM, at(17, 0))).toBeNull();
  });
});

describe('walking on and judging the landing', () => {
  const rule = makeLeapAdvance(probeOf(WORLD), ROUTE, GOAL);

  it('drops the points flown past and takes the leap mark off', () => {
    expect(leapWalkOn(ROUTE, 0)).toEqual([{ x: 5.5, y: 0, z: 0, leap: undefined }, ROUTE[1], ROUTE[2]]);
    expect(leapWalkOn(ROUTE, 0)[0].leap).toBeUndefined();
    expect(leapWalkOn(ROUTE, 2)).toEqual([ROUTE[2]]);
    expect(leapWalkOn(ROUTE, 3)).toEqual([]);
    expect(ROUTE[0].leap).toBe(4); // the route given is untouched
  });

  it('a leap\'s jump is judged by where the body came to rest', () => {
    // A good touchdown that slid back to the near floor is a miss; a touchdown off the plan that rests on the route counts.
    expect(judgeLeapLanding(true, rule, FROM, at(-6, 0))).toEqual({ onTarget: false, flown: null });
    expect(judgeLeapLanding(false, rule, FROM, at(12, 0)).onTarget).toBe(true);
    // Any other jump keeps the touchdown's verdict.
    expect(judgeLeapLanding(true, null, FROM, at(-6, 0))).toEqual({ onTarget: true, flown: null });
    expect(judgeLeapLanding(false, null, FROM, at(12, 0))).toEqual({ onTarget: false, flown: null });
  });
});

/** A jump kit over the same floors: the pit is too deep to land in (MAX_DAMAGE), nothing stands in the air. */
const MAX_DAMAGE = 10;
function kitOf(rects: Rect[], forward = 8): JumpKit {
  return {
    floor: (x, y, fromZ) => (inside(rects, x, y) && fromZ >= -0.05 ? 0 : fromZ >= -30.05 ? -30 : null),
    airStep: (from, dx, dy) => ({ x: from.x + dx, y: from.y + dy }),
    launch: (power, walk) => ({ forward: walk ? 3.12 : forward, up: Math.sqrt(19.6 * 1.5 * power) }),
    chargeSeconds: 1,
  };
}
const EAST = { x: 1, y: 0 };
const anywhereAcross = (rest: NavPoint): boolean => rest.x > 4 && Math.abs(rest.z) < 0.5;

describe('a jump search under the rule', () => {
  const kit = kitOf(WORLD);

  it('takes only a jump whose rest passes, and every variation of it', () => {
    expect(jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: anywhereAcross })).toHaveLength(1);
    expect(jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: () => false })).toHaveLength(0);
    // Only the nominal rest passes: a variation that rests elsewhere refuses the jump.
    const [o] = jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: anywhereAcross });
    const nominalOnly = (rest: NavPoint): boolean => Math.abs(rest.x - o.to.x) < 1e-6;
    expect(jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: nominalOnly })).toHaveLength(0);
  });

  it('ends on the first jump that passes, and takes no other', () => {
    const probe = probeOf(WORLD.filter((r) => r[2] === -2)); // the near floor, the hall and its north arm only
    const run = (advance?: ReturnType<typeof makeLeapAdvance>) => {
      const s = new PathSearch(probe, FROM, ROUTE[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: kitOf([NEAR, HALL, NORTH], 11), maxDamage: MAX_DAMAGE, ...(advance ? { advance } : {}) } });
      let r; do r = s.step(1000); while (!r);
      return r;
    };
    const r = run(makeLeapAdvance(probe, ROUTE, GOAL));
    expect(r.status).toBe('found');
    if (r.status !== 'found') return;
    const last = r.path[r.path.length - 1];
    expect(last.jump?.onward).toBe(true);
    expect(last.x).toBeGreaterThan(8); // it rests past the aim, and the search does not walk back to it
    // A rule that refuses everything leaves no jump at all, though the same search without it crosses.
    const never = Object.assign((() => null) as () => number | null, { key: 'never' });
    expect(run(never).status).toBe('none');
    expect(run().status).toBe('found');
  });
});

describe('a leap is aimed at its own point', () => {
  // A far side 1.2 m wide, off every line the grid's eight directions draw from the near floor.
  const rects: Rect[] = [NEAR, [5, 14, 2.1, 3.3]];
  const route: LeapRoutePoint[] = [{ x: 6.5, y: 2.7, z: 0, leap: 5 }, { x: 13, y: 2.7, z: 0 }];
  const rule = makeLeapAdvance(probeOf(rects), route, null);
  const search = (advance: ReturnType<typeof makeLeapAdvance>) => {
    const s = new PathSearch(probeOf(rects), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: kitOf(rects), maxDamage: MAX_DAMAGE, advance } });
    let r; do r = s.step(1e9); while (!r);
    return r;
  };

  it('finds the jump between the grid\'s directions, and finds none when the leap gives nothing to aim at', () => {
    const r = search(rule);
    expect(r.status).toBe('found');
    if (r.status !== 'found') return;
    const { jump } = r.path[r.path.length - 1];
    expect(jump!.onward).toBe(true);
    expect(rule(jump!.from, jump!.to)).not.toBeNull();
    const plain = Object.assign((a: NavPoint, b: NavPoint) => rule(a, b), { key: 'no aim' });
    expect(search(plain).status).toBe('none');
  });

  it('a step of the search flies one direction, not a whole node\'s', () => {
    let flights = 0;
    const kit = kitOf(rects);
    const counted: JumpKit = { ...kit, launch: (p, w) => { flights++; return kit.launch(p, w); } };
    const s = new PathSearch(probeOf(rects), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: counted, maxDamage: MAX_DAMAGE, advance: Object.assign((): number | null => null, { key: 'never', aim: rule.aim }) } });
    let most = 0;
    for (let i = 0; i < 5000; i++) {
      const before = flights;
      let asked = 0;
      if (s.step(0.5, () => (asked++ < 2 ? 0 : 1))) break; // one turn of the search
      most = Math.max(most, flights - before);
    }
    expect(flights).toBeGreaterThan(200);
    expect(most).toBeLessThanOrEqual(26); // 13 charges, walking and running
  });

  it('a search with no leap still takes a whole point a turn: its rungs\' walls are counted in points', () => {
    // Every jump is refused after one flight, so a point's flights are seven charges, walking and running, a direction.
    const kit: JumpKit = { ...kitOf([NEAR]), airStep: (from, dx, dy) => ({ x: from.x + dx, y: from.y + dy }) };
    let flights = 0;
    const counted: JumpKit = { ...kit, launch: (p, w) => { flights++; return kit.launch(p, w); } };
    const s = new PathSearch(probeOf([NEAR]), { x: -0.5, y: 1.5, z: 0 }, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: counted, maxDamage: MAX_DAMAGE } });
    let asked = 0;
    expect(s.step(0.5, () => (asked++ < 2 ? 0 : 1))).toBeNull();
    expect(flights).toBeGreaterThan(14);
    expect(flights % 14).toBe(0);
  });

  it('a search that used up the aimed flights is not one that tried everything', () => {
    // Open air only to the east: the grid jumps one way from a lip point, the aimed leaps five.
    const kit: JumpKit = { ...kitOf(rects), airStep: (from, dx, dy) => (dx > 0.9 ? { x: from.x + dx, y: from.y + dy } : { x: from.x, y: from.y }) };
    const ends = (maxFlights: number): boolean => {
      const s = new PathSearch(probeOf(rects), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit, maxDamage: MAX_DAMAGE, maxFlights, advance: Object.assign((): number | null => null, { key: 'never', aim: rule.aim }) } });
      let r; do r = s.step(1e9); while (!r);
      if (r.status !== 'none') throw new Error(r.status);
      return r.enclosed;
    };
    expect(ends(1500)).toBe(true);
    expect(ends(120)).toBe(false);
  });

  /** A leap's search in this world: its answer and the flights it took. */
  const counted = (kit: JumpKit, advance: ReturnType<typeof makeLeapAdvance>, maxFlights?: number) => {
    const flown: Array<{ power: number; walk: boolean }> = [];
    let table = 26; // the first look at every charge's launch flies nothing
    const s = new PathSearch(probeOf(rects), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: {
      kit: { ...kit, launch: (p, w) => { if (table > 0) table--; else flown.push({ power: p, walk: w }); return kit.launch(p, w); } }, maxDamage: MAX_DAMAGE, advance, ...(maxFlights ? { maxFlights } : {}),
    } });
    let r; do r = s.step(1e9); while (!r);
    return { r, flown };
  };
  const ruleLike = (passes: (a: NavPoint, b: NavPoint) => boolean): ReturnType<typeof makeLeapAdvance> =>
    Object.assign((a: NavPoint, b: NavPoint) => (passes(a, b) ? 0 : null), { key: 'test', aim: rule.aim });

  it('the lowest arcs that reach are flown first at a point, before any higher one', () => {
    const { r, flown } = counted(kitOf(rects), rule);
    expect(r.status).toBe('found');
    // A charge below 0.45 comes down short of the far lip, 5 m off, and so does every walk.
    expect(flown.slice(0, 15).map((f) => f.power)).toEqual([0.45, 0.6, 0.75].flatMap((p) => Array<number>(5).fill(p)));
    expect(flown.some((f) => f.walk || f.power < 0.35)).toBe(false);
    // Three charges along five headings a point, and a last one's variations.
    expect(flown.length).toBeLessThanOrEqual(4 * 15);
  });

  it('a gap no charge reaches over costs no flight', () => {
    const { r, flown } = counted(kitOf(rects, 2), rule);
    expect(r.status).toBe('none');
    expect(flown).toHaveLength(0);
  });

  it('a far floor below the take-off is reached by charges that would fall short on the level', () => {
    const far: Rect = [5, 30, -6, 6], floors = [NEAR, far];
    const down: JumpKit = {
      ...kitOf(floors),
      floor: (x, y, fromZ) => (inside([NEAR], x, y) && fromZ >= -0.05 ? 0 : inside([far], x, y) && fromZ >= -4.05 ? -4 : fromZ >= -30.05 ? -30 : null),
    };
    const low: LeapRoutePoint[] = [{ x: 6.5, y: 0, z: -4, leap: 5 }, { x: 13, y: 0, z: -4 }];
    const flown: number[] = [];
    const s = new PathSearch(probeOf(floors), FROM, low[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: {
      kit: { ...down, launch: (p, w) => { flown.push(p); return down.launch(p, w); } }, maxDamage: MAX_DAMAGE, advance: makeLeapAdvance(probeOf(floors), low, null),
    } });
    let r; do r = s.step(1e9); while (!r);
    expect(r.status).toBe('found');
    // The first 26 look at the launches. A tap falls 4 m in a second: 8 m out, where on the level it comes down after 1.3 m.
    expect(flown[26]).toBe(0.02);
  });

  it('the higher arcs and the grid\'s own ways are put off, and not lost', () => {
    // Only a full charge's landing counts, 13 m out: the last of the arcs.
    const far = counted(kitOf([NEAR, [5, 40, -20, 20]]), ruleLike((_a, b) => b.x > 10.5));
    expect(far.r.status).toBe('found');
    expect(far.flown[far.flown.length - 1].power).toBeGreaterThan(0.6);
    // Only a landing due east of the near floor's south side counts: no heading of the fan, one of the grid's.
    const side = counted(kitOf([NEAR, [5, 40, -20, 20]]), ruleLike((_a, b) => b.x > 5 && b.y < -0.5));
    expect(side.r.status).toBe('found');
  });

  it('the aimed flights, all used up, take none from the grid\'s', () => {
    const only = ruleLike((_a, b) => b.x > 5 && b.y < -0.5);
    const kit = kitOf([NEAR, [5, 40, -20, 20]]);
    const { r, flown } = counted(kit, only, 60);
    expect(flown.length).toBeGreaterThan(60);
    expect(r.status).toBe('found');
  });

  it('at the take-off the jump keeps the way it was planned when a wall turned it on the way', () => {
    // Past x = 2 the body slides along a wall: no more y. The line to where it came down leaves y too low.
    const turned: JumpKit = { ...kitOf([[-10, 30, -5, 5]]), airStep: (from, dx, dy) => ({ x: from.x + dx, y: from.x + dx > 2 ? from.y : from.y + dy }) };
    const passes = (rest: NavPoint): boolean => rest.x > 4 && rest.y > 1.3;
    const dir = { x: Math.cos(Math.PI / 6), y: Math.sin(Math.PI / 6) };
    const [o] = jumpOptions(turned, FROM, dir, { maxDamage: MAX_DAMAGE, max: 1, passes });
    const taken = takeoffJump(turned, FROM, { ...o, onward: true }, MAX_DAMAGE, passes);
    expect(taken).not.toBeNull();
    expect(taken!.power).toBe(o.power);
    expect(taken!.dir.y).toBeCloseTo(0.5, 6);
  });
});

describe('the search that may hop on the way', () => {
  // A stepping stone in a 7.5 m gap, and a jumper whose 4.4 m reaches it but never straight across.
  const rects: Rect[] = [NEAR, [2.5, 5, -2, 2], [7.5, 20, -2, 2]];
  const route: LeapRoutePoint[] = [{ x: 9, y: 0, z: 0, leap: 7.5 }, { x: 18, y: 0, z: 0 }];
  const search = (advance: ReturnType<typeof makeLeapAdvance>, hops: boolean) => {
    const s = new PathSearch(probeOf(rects), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: kitOf(rects, 4), maxDamage: MAX_DAMAGE, advance, hops } });
    let r = s.step(1e9);
    while (!r) r = s.step(1e9);
    return r;
  };
  const rule = makeLeapAdvance(probeOf(rects), route, null);

  it('finds the way over the stone only when hops are allowed, the last jump passing the rule', () => {
    expect(search(rule, false).status).toBe('none');
    const r = search(rule, true);
    expect(r.status === 'found' ? r.path.filter((q) => q.jump).map((q) => !!q.jump!.onward) : r.status).toEqual([false, true]);
  });

  it('never hops down into the gap: a stone 2.5 m below both sides is no way, though a jump climbs out of it', () => {
    // A jumper who rises 3 m, and a far side near enough to make from 2.5 m down: only the stone's depth rules it out.
    const near: Rect[] = [NEAR, [2.5, 5, -2, 2], [7, 20, -2, 2]];
    const deep = (stoneZ: number): JumpKit => ({
      ...kitOf(near, 3),
      floor: (x, y, fromZ) => (inside([near[1]], x, y) ? (fromZ >= stoneZ - 0.05 ? stoneZ : -300) : inside(near, x, y) && fromZ >= -0.05 ? 0 : -300),
      launch: (power, walk) => ({ forward: walk ? 3.12 : 3, up: Math.sqrt(19.6 * 3 * power) }),
    });
    const hopping = (stoneZ: number) => {
      const s = new PathSearch(probeOf(near), FROM, route[0], { within: 0.6, spacing: 1, margin: 12, maxNodes: 3000, jumps: { kit: deep(stoneZ), maxDamage: 100, advance: makeLeapAdvance(probeOf(near), route, null), hops: true } });
      let r = s.step(1e9);
      while (!r) r = s.step(1e9);
      return r.status;
    };
    expect(hopping(-1)).toBe('found');
    expect(hopping(-2.5)).toBe('none');
  });

  it('never ends by walking on from a hop: with no landing passing the rule there is no way', () => {
    const never = Object.assign(() => null, { key: 'never' });
    expect(search(never, true).status).toBe('none');
  });
});

describe('the take-off check keeps out of portals and bodies, as the plan did', () => {
  const wide: Rect[] = [[-10, 0, -6, 6], [5, 30, -6, 6]];
  const kit = kitOf(wide);
  const across = (rest: NavPoint): boolean => rest.x > 5 && Math.abs(rest.z) < 0.5;
  const planned: JumpSpec = { ...jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: across })[0], onward: true };
  const hop: JumpSpec = { ...planned, onward: undefined };
  const clearOf = (...disks: Array<{ x: number; y: number; z: number; r: number }>) => (to: NavPoint, via: NavPoint): boolean => !flightCrossesDisk(via, to, disks);

  it('a body on the line of the leap gives a leap at another heading, clear of it', () => {
    const npc = { x: 3, y: 0, z: 0, r: 0.35 };
    expect(flightCrossesDisk(FROM, planned.to, [npc])).toBe(true);
    const spec = takeoffJump(kit, FROM, planned, MAX_DAMAGE, across, clearOf(npc));
    expect(spec).not.toBeNull();
    expect(Math.abs(spec!.dir.y)).toBeGreaterThan(0.1);
    expect(flightCrossesDisk(FROM, spec!.touch!, [npc])).toBe(false);
    expect(flightCrossesDisk(spec!.touch!, spec!.to, [npc])).toBe(false);
  });

  it('a body no heading clears: no leap', () => {
    expect(takeoffJump(kit, FROM, planned, MAX_DAMAGE, across, clearOf({ x: 3, y: 0, z: 0, r: 2 }))).toBeNull();
  });

  it('a landing inside a portal is refused, re-aimed or as planned, for a leap and for any other jump', () => {
    const portal = { x: planned.to.x, y: planned.to.y, z: 0, r: 4 };
    expect(reaimJump(kit, FROM, hop, MAX_DAMAGE)).not.toBeNull();
    expect(reaimJump(kit, FROM, hop, MAX_DAMAGE, clearOf(portal))).toBeNull();
    expect(takeoffJump(kit, FROM, hop, MAX_DAMAGE, null, clearOf(portal))).toBeNull();
    expect(takeoffJump(kit, FROM, planned, MAX_DAMAGE, across, clearOf(portal))).toBeNull();
    // Standing where the re-aim finds no charge, the plan itself is asked: refused through the portal, taken clear of it.
    expect(takeoffJump(kit, at(-8.5, 0), hop, MAX_DAMAGE, null, clearOf({ x: -6, y: 0, z: 0, r: 1 }))).toBeNull();
    expect(takeoffJump(kit, at(-8.5, 0), hop, MAX_DAMAGE, null, clearOf(portal))).toBe(hop);
  });
});

describe('the check again from where the body stands', () => {
  const kit = kitOf(WORLD);
  const planned = (): JumpSpec => ({ ...jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: anywhereAcross })[0], onward: true });

  it('takes the re-aimed jump when it holds from here', () => {
    const spec = takeoffJump(kit, at(-0.7, 0), planned(), MAX_DAMAGE, anywhereAcross);
    expect(spec?.onward).toBe(true);
    expect(spec?.from).toEqual(at(-0.7, 0));
  });

  it('does not jump when the re-aim finds no charge: the plan is never flown unchecked', () => {
    // From 8 m back no charge lands within reach of the planned landing.
    expect(takeoffJump(kit, at(-8.5, 0), planned(), MAX_DAMAGE, anywhereAcross)).toBeNull();
    const unchecked = { ...planned(), onward: undefined };
    expect(takeoffJump(kit, at(-8.5, 0), unchecked, MAX_DAMAGE, null)).toBe(unchecked); // any other jump: as before
  });

  it('turns to another heading when none holds along the planned one', () => {
    // From here the far side starts 0.4 m to the side: only a leap turned towards it comes down on it.
    const beside: JumpKit = kitOf([NEAR, [5, 30, 0.4, 6]]);
    const passes = (rest: NavPoint): boolean => rest.x > 5 && Math.abs(rest.z) < 0.5;
    const straight: JumpSpec = { ...jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1, passes: anywhereAcross })[0], onward: true };
    expect(jumpOptions(beside, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 9, passes })).toHaveLength(0);
    const spec = takeoffJump(beside, FROM, straight, MAX_DAMAGE, passes);
    expect(spec?.onward).toBe(true);
    expect(spec!.to.y).toBeGreaterThan(0.4);
  });

  it('does not jump when the re-aimed jump, or a variation of it, fails the rule from here', () => {
    expect(takeoffJump(kit, at(-0.7, 0), planned(), MAX_DAMAGE, () => false)).toBeNull();
    expect(takeoffJump(kit, at(-0.7, 0), planned(), MAX_DAMAGE, null)).toBeNull();
    const spec = takeoffJump(kit, at(-0.7, 0), planned(), MAX_DAMAGE, anywhereAcross)!;
    expect(takeoffJump(kit, at(-0.7, 0), planned(), MAX_DAMAGE, (rest) => Math.abs(rest.x - spec.to.x) < 1e-6)).toBeNull();
  });
});

/** The live page's cost of the search's work, ms: a flight and a probe of the walk on a slow PC (verify-agent-leap-advance-dat). */
const FLIGHT_MS = 14, PROBE_MS = 1.5;
/** The walker's share of a 100 ms frame for a standing search, and the most it stands at one indoors (AgentApi), ms. */
const SLICE_MS = 25, WALL_MS = 6000;

/**
 * A leap's search as the walker runs it on a slow page: a step a tick, the next tick 100 ms later or when its work is done.
 * `ms`: how long the walker stood.
 */
function onSlowPage(probe: NavProbe, kit: JumpKit, aim: LeapRoutePoint, passes: (rest: NavPoint) => boolean) {
  let page = 0, work = 0, table = 26; // the first look at every charge's launch flies nothing
  const advance = Object.assign((_a: NavPoint, b: NavPoint) => (passes(b) ? 0 : null), { key: 'slow page', aim: { x: aim.x, y: aim.y, within: aim.leap! + 3.5 } });
  const s = new PathSearch((a, b) => { work += PROBE_MS; return probe(a, b); }, { x: -10, y: 0, z: 0 }, aim as NavPoint, { within: 0.6, spacing: 1, margin: 35, maxNodes: 6000, jumps: {
    kit: { ...kit, launch: (p, w) => { if (table > 0) table--; else work += FLIGHT_MS; return kit.launch(p, w); } }, maxDamage: MAX_DAMAGE, advance,
  } });
  for (;;) {
    work = 0;
    const r = s.step(SLICE_MS, () => page + work);
    page += Math.max(100, work);
    if (r) return { r, ms: page };
  }
}

describe('a large near floor does not keep the put-off jumps past the walker\'s wall', () => {
  // 480 m² to stand on, a 5 m gap, and a far side.
  const floor: Rect = [-20, 0, -12, 12];
  const far: Rect[] = [floor, [5, 40, -15, 15]];
  const aim: LeapRoutePoint = { x: 6.5, y: 0, z: 0, leap: 5 };
  // A 1.2 m rail on the far lip: only a body above it crosses.
  const railed: Rect[] = [floor, [5, 20, -12, 12]];
  const rail: JumpKit = { ...kitOf(railed), airStep: (f, dx, dy) => (f.x < 5 && f.x + dx >= 5 && f.z < 1.2 ? { x: 4.99, y: f.y + dy } : { x: f.x + dx, y: f.y + dy }) };

  it.each([
    ['only a high arc reaches', far, kitOf(far), (b: NavPoint) => b.x > 10.6 && Math.abs(b.z) < 0.5],
    ['only a side heading lands it', far, kitOf(far), (b: NavPoint) => b.x > 5 && b.y < -2.5],
    ['a 1.2 m rail on the far lip', railed, rail, (b: NavPoint) => b.x > 5 && Math.abs(b.z) < 0.5],
  ])('%s: found inside 6 s', (_name, rects, kit, passes) => {
    const { r, ms } = onSlowPage(probeOf(rects), kit, aim, passes);
    expect(r.status).toBe('found');
    expect(ms).toBeLessThan(WALL_MS);
  });
});

describe('a planned jump whose flight from here comes down nowhere', () => {
  // No floor at all off the two sides: a flight that misses them never lands.
  const wide: Rect[] = [[-10, 0, -6, 6], [5, 30, -6, 6]];
  const kit: JumpKit = { ...kitOf(wide), floor: (x, y, fromZ) => (inside(wide, x, y) && fromZ >= -0.05 ? 0 : null) };
  const hop = jumpOptions(kit, FROM, EAST, { maxDamage: MAX_DAMAGE, max: 1 })[0];
  const clearOf = (x: number, y: number) => (to: NavPoint, via: NavPoint): boolean => !flightCrossesDisk(via, to, [{ x, y, z: 0, r: 1 }]);

  it('is asked along the legs it was planned on: refused through a disk, taken clear of it', () => {
    const here = at(-8.5, 0);
    expect(reaimJump(kit, here, hop, MAX_DAMAGE)).toBeNull();
    expect(takeoffJump(kit, here, hop, MAX_DAMAGE, null, clearOf(-6, 0))).toBeNull();
    expect(takeoffJump(kit, here, hop, MAX_DAMAGE, null, clearOf(-6, 5))).toBe(hop);
  });
});

// @vitest-environment happy-dom
/**
 * RynthLink: Rynth's route drawn in the world and the camera it is told (dreamweave/rynthlink/route), through the real
 * link, world and gate, into a real marker record. DRAW3D bodies are written from the protocol's layout (fakeRynth.ts),
 * and the camera is judged the way rynth-host reads it (RynthCore HostContext.Draw3D.cs WorldToScreen).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { CULL_NONE, MarkerRecord, type MarkerItemRec } from '@ac/world-geom/records/markers.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { linearOfHex } from '../packages/renderer/src/dreamweave/markerGeometry.js';
import type { RynthConnector } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import {
  BUILD_GAP_MS, CAMERA_GAP_MS, createRynthRoute, ROUTE_OFFSET, ROUTE_ORDER,
} from '../packages/renderer/src/dreamweave/rynthlink/route/rynthRoute.js';
import { MAX_BODY_BYTES } from '../packages/renderer/src/dreamweave/rynthlink/route/rynthShapes.js';
import { CAPABILITIES } from '../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import { mountRynthStripIcon } from '../packages/renderer/src/dreamweave/rynthlink/stripIcon.js';
import { createRynthWindows } from '../packages/renderer/src/dreamweave/rynthlink/windows/rynthWindows.js';
import { draw3dBody, FakeRynth, lineShape, ringShape, triangleShape, type FakeShape } from './_harness/fakeRynth.js';
import { rynthWorldRig } from './_harness/rynthWorldRig.js';

const HELLO = 0x01;
const UI_VIEW = 0x08;
const DRAW3D = 0xc0;
/** The rig's player cell is 0xa9b40019. */
const HERE = 0xa9b40000;
const corner = (landblock: number): { x: number; z: number } => ({ x: (landblock >>> 24) * 192, z: ((landblock >>> 16) & 0xff) * 192 });

const RED = 0xffff0000;
const HALF_GREEN = 0x8046ff82;
/** A triangle on the ground, `x` east of the landblock's corner. */
const flat = (x: number, argb = RED): FakeShape => triangleShape(argb, [x, 1, 20], [x + 1, 1, 20], [x, 1, 21]);
/** Vertices of what one shape becomes: a line is a band and three wall steps, a ring 48 of those. */
const LINE_VERTICES = 16;
const RING_VERTICES = 48 * 16;

beforeEach(() => {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  for (const name of ['log', 'warn'] as const) vi.spyOn(console, name).mockImplementation(() => {});
  // happy-dom lays nothing out: the page is 800 x 600.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  document.body.innerHTML = '<canvas id="game-canvas"></canvas>';
});
afterEach(() => {
  document.body.innerHTML = '';
  resetEdition();
  vi.restoreAllMocks();
});

const makeWindows = (now: () => number) => createRynthWindows({
  doc: document,
  gameCanvas: () => document.getElementById('game-canvas'),
  storage: null,
  now,
  nextFrame: (fn) => fn(),
  log: () => {},
});

function cameraAt(x: number, y: number, z: number): CameraRecord {
  const camera = new CameraRecord();
  // Turned a little and tipped down, so that no term of the matrix is zero by chance.
  const [yaw, pitch] = [0.4, -0.3];
  const [sy, cy, sp, cp] = [Math.sin(yaw / 2), Math.cos(yaw / 2), Math.sin(pitch / 2), Math.cos(pitch / 2)];
  camera.setPose(x, y, z, cy * sp, sy * cp, -sy * sp, cy * cp);
  camera.setLens(75, 800 / 600, 0.1, 4000);
  camera.update();
  return camera;
}

/** The link, the world, the windows and the route, as main.ts and runtime.ts join them. */
function rig() {
  let windows!: ReturnType<typeof makeWindows>;
  const r = rynthWorldRig((now) => (windows = makeWindows(now)));
  const camera = cameraAt(corner(HERE).x + 30, 100, corner(HERE).z + 10);
  const mine = {
    ...r, windows, camera,
    record: new MarkerRecord(),
    /** A drawn frame: the items written. */
    draw(): MarkerItemRec[] {
      mine.record.begin();
      r.runtime.route!.emit(mine.record, camera);
      return mine.record.items.slice(0, mine.record.itemCount);
    },
    /** A frame of the game and its draw, after time enough for anything paced. */
    next(ms = 200): MarkerItemRec[] {
      r.at.t += ms;
      r.frame();
      return mine.draw();
    },
    stats: () => r.runtime.route!.stats(),
    /** The mesh of the i-th opacity, as the record holds it now. */
    mesh: (i = 0) => mine.record.meshDefs[i],
  };
  return mine;
}
type Rig = ReturnType<typeof rig>;

/** Linked and in the world, with a set of two triangles of one opacity on screen. */
function shown(shapes: FakeShape[] = [flat(10), flat(30)]): Rig {
  const r = rig();
  r.start();
  r.draw();
  r.rynth.draw3d(HERE, shapes);
  expect(r.next().length).toBeGreaterThan(0);
  return r;
}

describe('the capability', () => {
  it('a runtime made without the windows: HELLO is what it was, and a DRAW3D is dropped', () => {
    const r = rynthWorldRig();
    r.start();
    const hello = r.rynth.received.find((f) => f.type === HELLO)!;
    expect(new TextDecoder().decode(hello.body))
      .toBe(JSON.stringify({ protocol: 1, token: 'REDACTED', client: 'DreamWeave Web', account: 'alpha', capabilities: CAPABILITIES }));
    expect(r.runtime.route).toBeNull();
    r.rynth.draw3d(HERE, [flat(10)]);
    r.frame();
    expect(r.runtime.state).toBe('linked');
  });

  it('on: offered beside the windows', () => {
    const r = rig();
    r.login();
    r.open();
    expect((r.rynth.received[0].json as { capabilities: string[] }).capabilities).toEqual([...CAPABILITIES, 'ui', 'draw3d']);
  });

  it('without a link the route costs one test: it reads no clock and writes nothing', () => {
    const route = createRynthRoute({ now: () => { throw new Error('read'); }, log: () => {}, windows: { wanted: true, viewWidth: 800, viewHeight: 600 } });
    const record = new MarkerRecord();
    route.receive(draw3dBody(HERE, [flat(10)]));
    route.world(true, HERE | 0x19);
    route.emit(record, cameraAt(0, 0, 0));
    expect(record.itemCount).toBe(0);
    expect(record.meshDefs).toHaveLength(0);
  });
});

describe('where it stands', () => {
  it('outdoors: the landblock\'s corner in the item, the points relative to it, blended over the world and behind it', () => {
    const r = shown([triangleShape(HALF_GREEN, [10, 1.5, 20], [11, 1.5, 20], [10, 1.5, 21])]);
    const [item] = r.draw();
    expect([item.x, item.y, item.z]).toEqual([0xa9 * 192, 0, 0xb4 * 192]);
    expect(item.a).toBeCloseTo(0.5, 2);
    expect([item.order, item.offsetFactor, item.offsetUnits, item.cull, item.depth]).toEqual([ROUTE_ORDER, ROUTE_OFFSET, ROUTE_OFFSET, CULL_NONE, 0]);
    expect([item.r, item.g, item.b]).toEqual([1, 1, 1]);
    const mesh = r.mesh();
    expect(item.mesh).toBe(mesh.id);
    expect(Array.from(mesh.positions)).toEqual([10, 1.5, 20, 11, 1.5, 20, 10, 1.5, 21]);
    const colour = linearOfHex(0x46ff82);
    Array.from(mesh.colors!).forEach((c, i) => expect(c).toBeCloseTo(colour[i % 3], 6));
  });

  it('in a dungeon: the same formula, with points below and beside its corner', () => {
    const r = rig();
    r.state.cell = 0x01250101;
    r.start();
    r.draw();
    r.rynth.draw3d(0x01250000, [triangleShape(RED, [-40, -6, 300], [-39, -6, 300], [-40, -6, 301])]);
    const [item] = r.next();
    expect([item.x, item.y, item.z]).toEqual([0x01 * 192, 0, 0x25 * 192]);
    expect(Array.from(r.mesh().positions).slice(0, 3)).toEqual([-40, -6, 300]);
  });

  it('a line and a ring become their bands and walls', () => {
    const r = shown([lineShape(RED, [10, 1, 10], [20, 1, 10], 0.1), ringShape(RED, [30, 1, 30], 3, 0.2, 0)]);
    expect(r.stats().vertices).toBe(LINE_VERTICES + RING_VERTICES);
    expect(r.stats().groups).toBe(r.record.meshDefs.length);
  });

  it('a crossing: kept while one landblock away, hidden and kept two away, and placed again by a set of the new one', () => {
    const r = shown();
    const id = r.mesh().id;
    for (const cell of [0xaab40001, 0xa8b30001, 0xa9b50001]) {
      r.state.cell = cell;
      expect(r.next()).toHaveLength(1);
    }
    for (const cell of [0xabb40001, 0xa9b20001, 0x01250101]) {
      r.state.cell = cell;
      expect(r.next()).toHaveLength(0);
      expect(r.stats().shown).toBe(false);
      expect(r.record.hasMesh(id)).toBe(true);
    }
    r.state.cell = 0xaab40001;
    expect(r.next()).toHaveLength(1);
    expect(r.rynth.cameras().at(-1)!.landblock).toBe(0xaab40000);
    // The same place said from the next landblock: one build, and the item moves with the corner.
    const builds = r.stats().builds;
    r.rynth.draw3d(0xaab40000, [flat(10 - 192), flat(30 - 192)]);
    const [item] = r.next();
    expect(item.x + Array.from(r.mesh().positions)[0]).toBe(0xa9 * 192 + 10);
    expect(r.stats().builds).toBe(builds + 1);
  });

  it('the same numbers from another landblock are another place', () => {
    const r = shown();
    const builds = r.stats().builds;
    r.rynth.draw3d(0xaab40000, [flat(10), flat(30)]);
    const [item] = r.next();
    expect(r.stats().builds).toBe(builds + 1);
    expect([item.x, item.z]).toEqual([0xaa * 192, 0xb4 * 192]);
  });

  it('an empty set takes the meshes away and keeps their ids for the next', () => {
    const r = shown();
    const id = r.mesh().id;
    r.rynth.draw3d(0, []);
    expect(r.next()).toHaveLength(0);
    expect(r.record.meshDefs).toHaveLength(0);
    r.rynth.draw3d(HERE, [flat(10)]);
    expect(r.next()[0].mesh).toBe(id);
  });

  it('a new world\'s record is given the meshes', () => {
    const r = shown();
    r.record = new MarkerRecord();
    const items = r.draw();
    expect(items).toHaveLength(1);
    expect(r.record.hasMesh(items[0].mesh)).toBe(true);
  });
});

describe('what is rebuilt', () => {
  /** 10.0045 and 10.0055 are a millimetre apart and round to different centimetres. */
  const at = (x: number, argb = RED): FakeShape => triangleShape(argb, [x, 1, 20], [40, 1, 20], [40, 1, 21]);

  it('a millimetre of jitter, across the middle of two centimetres too, builds and defines nothing', () => {
    const r = shown([at(10.0045)]);
    const define = vi.spyOn(r.record, 'defineMesh');
    const builds = r.stats().builds;
    for (const x of [10.0055, 10.0045, 10.0035, 10.0055]) {
      r.rynth.draw3d(HERE, [at(x)]);
      r.next();
    }
    expect(r.stats().builds).toBe(builds);
    expect(define).not.toHaveBeenCalled();
  });

  it('a real move builds once, and so does a slow drift past the built set', () => {
    const r = shown([at(10)]);
    const builds = r.stats().builds;
    r.rynth.draw3d(HERE, [at(10.05)]);
    r.next();
    expect(r.stats().builds).toBe(builds + 1);
    expect(r.mesh().positions[0]).toBeCloseTo(10.05, 4);
    // A centimetre at a time: judged against what is built, not against the last one heard.
    for (const x of [10.06, 10.07]) {
      r.rynth.draw3d(HERE, [at(x)]);
      r.next();
    }
    expect(r.stats().builds).toBe(builds + 2);
  });

  it('a colour, a shape more and a shape less are each a change', () => {
    const r = shown([at(10)]);
    let builds = r.stats().builds;
    for (const shapes of [[at(10, HALF_GREEN)], [at(10, HALF_GREEN), flat(50)], [flat(50)]]) {
      r.rynth.draw3d(HERE, shapes);
      r.next();
      expect(r.stats().builds).toBe(++builds);
    }
  });

  it('triangles sent in both windings are drawn once', () => {
    const [a, b, c, d] = [[10, 1, 10], [11, 1, 10], [11, 1, 11], [10, 1, 11]] as const;
    // As RynthAi's flat ring sends a segment (NavMarkerRenderer.FlatRing): each of its two triangles both ways round.
    const r = shown([triangleShape(HALF_GREEN, a, c, b), triangleShape(HALF_GREEN, a, d, c), triangleShape(HALF_GREEN, a, b, c), triangleShape(HALF_GREEN, a, c, d)]);
    expect(r.stats().vertices).toBe(6);
    expect(r.mesh().indices.length).toBe(6);
    // The same corners in another colour are another triangle.
    r.rynth.draw3d(HERE, [triangleShape(HALF_GREEN, a, c, b), triangleShape(0x80ff0000, a, b, c)]);
    r.next();
    expect(r.stats().vertices).toBe(6);
  });

  it('as many as a set can hold, each in both windings, are each drawn once', () => {
    const both = Array.from({ length: 4096 }, (_, i) => {
      const [x, z] = [(i % 64) / 2, Math.floor(i / 64) / 2];
      const [a, b, c] = [[x, 1, z], [x + 0.4, 1, z], [x, 1, z + 0.4]] as const;
      return [triangleShape(RED, a, b, c), triangleShape(RED, c, b, a)];
    }).flat();
    expect(shown(both).stats().vertices).toBe(4096 * 3);
  });
});

describe('the end that moves', () => {
  /** A front far longer than the end may carry: 300 triangles of one opacity, 900 vertices. */
  const front = (east = 0, recoloured = -1): FakeShape[] => Array.from({ length: 300 }, (_, i) => flat(i + east, i === recoloured ? 0xff00ff00 : RED));
  /** A line of the same opacity, `x` east of where it ends: as RynthAi's guide line, the last of the set. */
  const guide = (x: number, z = 30): FakeShape => lineShape(RED, [x, 1, z], [350, 1, z], 0.05);
  const WHOLE = 900 + LINE_VERTICES;
  /** The front is one mesh; a line's band and its three wall steps are four opacities, so the end is four. */
  const MESHES = 1 + 4;
  const send = (r: Rig, shapes: FakeShape[]): MarkerItemRec[] => {
    r.rynth.draw3d(HERE, shapes);
    return r.next();
  };
  const frontMesh = (r: Rig) => r.record.meshDefs.find((m) => m.positions.length === 900 * 3)!;
  /** Two steps of the guide line: the split now stands before it. */
  function split(): Rig {
    const r = shown([...front(), guide(0)]);
    expect(r.stats()).toMatchObject({ rebuilt: WHOLE, vertices: WHOLE });
    expect(send(r, [...front(), guide(1)])).toHaveLength(MESHES);
    expect(r.stats().rebuilt).toBe(WHOLE);
    return r;
  }

  it('a guide line that moves builds the end alone, and the front\'s mesh is not touched', () => {
    const r = split();
    const { id, version, positions } = frontMesh(r);
    const define = vi.spyOn(r.record, 'defineMesh');
    for (const x of [2, 3, 4]) {
      expect(send(r, [...front(), guide(x)])).toHaveLength(MESHES);
      expect(r.stats()).toMatchObject({ rebuilt: LINE_VERTICES, vertices: WHOLE, groups: MESHES });
    }
    expect(define).toHaveBeenCalledTimes(3 * 4);
    expect(define.mock.calls.map((c) => c[0])).not.toContain(id);
    expect(frontMesh(r)).toMatchObject({ id, version });
    expect(frontMesh(r).positions).toBe(positions);
  });

  it('a line added at the end is built with the end', () => {
    const r = split();
    const { version } = frontMesh(r);
    send(r, [...front(), guide(1), guide(2, 40)]);
    expect(r.stats()).toMatchObject({ rebuilt: 2 * LINE_VERTICES, vertices: WHOLE + LINE_VERTICES });
    expect(frontMesh(r).version).toBe(version);
  });

  it('a change in the middle builds both twice, and then the end again', () => {
    const r = split();
    const green = front(0, 100);
    for (const [x, rebuilt] of [[1, WHOLE], [2, WHOLE], [3, LINE_VERTICES], [4, LINE_VERTICES]]) {
      send(r, [...green, guide(x)]);
      expect([x, r.stats().rebuilt, r.stats().vertices]).toEqual([x, rebuilt, WHOLE]);
    }
  });

  it('a set that gets shorter loses the end, its meshes with it, and takes their ids again', () => {
    const r = split();
    send(r, [...front(), guide(1), guide(2, 40)]);
    const frontId = frontMesh(r).id;
    const endIds = r.record.meshDefs.filter((m) => m.id !== frontId).map((m) => m.id);
    expect(endIds).toHaveLength(4);
    send(r, [...front(), guide(1)]);
    expect(r.stats()).toMatchObject({ rebuilt: LINE_VERTICES, vertices: WHOLE });
    expect(send(r, front())).toHaveLength(1);
    expect(r.stats()).toMatchObject({ rebuilt: 0, vertices: 900, groups: 1 });
    expect(r.record.meshDefs.map((m) => m.id)).toEqual([frontId]);
    send(r, [...front(), guide(5)]);
    expect(r.record.meshDefs.map((m) => m.id).sort()).toEqual([frontId, ...endIds].sort());
    // Shorter than the split: both are built, and the front, now empty, loses its mesh.
    expect(send(r, [flat(7)])).toHaveLength(1);
    const [only, ...more] = r.record.meshDefs.map((m) => m.id);
    expect([more, endIds.includes(only)]).toEqual([[], true]);
    expect(r.stats()).toMatchObject({ rebuilt: 3, vertices: 3 });
  });

  it('hiding keeps both parts, a new record is given both, and logout and the link\'s end take both', () => {
    const r = split();
    r.state.teleporting = true;
    expect(r.next()).toHaveLength(0);
    expect(r.record.meshDefs).toHaveLength(MESHES);
    r.state.teleporting = false;
    r.record = new MarkerRecord();
    expect(r.next()).toHaveLength(MESHES);
    r.world.worldEnded();
    expect(r.record.meshDefs).toHaveLength(0);
    expect(send(r, [...front(), guide(1)])).toHaveLength(4); // all in the end again, the triangles with the line's band
    expect(r.stats().rebuilt).toBe(WHOLE);
    send(r, [...front(), guide(2)]);
    r.rynth.close();
    expect(r.record.meshDefs).toHaveLength(0);
  });

  it('a front that creeps while the end moves is built again before it is two centimetres off', () => {
    const r = split();
    let endAlone = 0;
    for (let k = 1; k <= 40; k++) {
      send(r, [...front(0.002 * k), guide(1 + 0.5 * k)]);
      if (r.stats().rebuilt === LINE_VERTICES) endAlone++;
      const drawn = r.record.meshDefs.find((m) => m.positions.length >= 900 * 3)!.positions[0];
      expect(Math.abs(drawn - 0.002 * k)).toBeLessThan(0.02);
    }
    expect(endAlone).toBeGreaterThan(20); // the split did stand in most of them
  });

  it('whatever came before, the picture is that of a fresh build of the last set', () => {
    /** mulberry32: the same sequences in every run. */
    const seeded = (seed: number) => () => {
      let t = (seed += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    /** The route alone, each set drawn at once. */
    function alone() {
      let t = 0;
      const route = createRynthRoute({ now: () => t, log: () => {}, windows: { wanted: true, viewWidth: 0, viewHeight: 0 } });
      route.connected(() => {});
      const record = new MarkerRecord();
      const camera = { viewProj: new Float64Array(16) };
      /** Every triangle drawn, with its place, colour and opacity. */
      const draw = (landblock: number, shapes: FakeShape[]): string[] => {
        route.world(true, landblock | 1);
        route.receive(draw3dBody(landblock, shapes));
        t += 1000;
        record.begin();
        route.emit(record, camera);
        const out = new Set<string>();
        for (const item of record.items.slice(0, record.itemCount)) {
          const mesh = record.meshDefs.find((m) => m.id === item.mesh)!;
          const vertex = (i: number): string => [mesh.positions[3 * i] + item.x, mesh.positions[3 * i + 1], mesh.positions[3 * i + 2] + item.z,
            mesh.colors![3 * i], mesh.colors![3 * i + 1], mesh.colors![3 * i + 2]].map((n) => n.toFixed(3)).join();
          for (let i = 0; i < mesh.indices.length; i += 3) out.add(`${item.a} ${vertex(mesh.indices[i])} ${vertex(mesh.indices[i + 1])} ${vertex(mesh.indices[i + 2])}`);
        }
        return [...out].sort();
      };
      return { draw, stats: () => route.stats() };
    }
    let endAlone = 0, both = 0;
    for (let seed = 1; seed <= 36; seed++) {
      const random = seeded(seed);
      const below = (n: number): number => Math.floor(random() * n);
      const shape = (): FakeShape => {
        const x = below(300) / 2, z = below(300) / 2, argb = random() < 0.7 ? RED : HALF_GREEN;
        return random() < 0.15 ? lineShape(argb, [x, 1, z], [x + 3, 1, z + 1], 0.05) : triangleShape(argb, [x, 1, z], [x + 1, 1, z], [x, 1, z + 1]);
      };
      let shapes = Array.from({ length: 80 + below(200) }, shape);
      let landblock = HERE;
      const kept = alone();
      for (let step = 0; step < 10; step++) {
        const what = random();
        if (step > 0) {
          const at = below(shapes.length);
          if (what < 0.4) shapes = [...shapes.slice(0, -1), shape()];
          else if (what < 0.55) shapes = [...shapes, shape()];
          else if (what < 0.65) shapes = shapes.slice(0, Math.max(1, shapes.length - 1 - below(random() < 0.7 ? 3 : 200)));
          else if (what < 0.75) shapes = shapes.map((s, i) => (i === at ? shape() : s));
          else if (what < 0.85) shapes = [...shapes.slice(0, at), shape(), ...shapes.slice(at)];
          else if (what < 0.9) landblock = landblock === HERE ? 0xaab40000 : HERE;
        }
        const picture = kept.draw(landblock, shapes);
        expect([seed, step, picture]).toEqual([seed, step, alone().draw(landblock, shapes)]);
        const { rebuilt, vertices } = kept.stats();
        if (rebuilt < vertices) endAlone++;
        else both++;
      }
    }
    expect(endAlone).toBeGreaterThan(50);
    expect(both).toBeGreaterThan(50);
  });
});

describe('the pace of building', () => {
  /** The route alone, on a clock of its own: every read moves it `step` ms, so a build seems to take `step`. */
  function paced() {
    const clock = { t: 1000, step: 0 };
    const route = createRynthRoute({ now: () => (clock.t += clock.step), log: () => {}, windows: { wanted: true, viewWidth: 0, viewHeight: 0 } });
    route.connected(() => {});
    route.world(true, HERE | 0x19);
    const record = new MarkerRecord();
    const camera = cameraAt(0, 0, 0);
    const emit = (): number => { record.begin(); route.emit(record, camera); return route.stats().builds; };
    return { clock, route, emit };
  }
  const set = (n: number): Uint8Array => draw3dBody(HERE, Array.from({ length: n }, (_, i) => flat(10 + 2 * i)));

  it('one build a drawn frame, of the newest set only, and none within 50 ms of the last', () => {
    const p = paced();
    p.route.receive(set(1));
    p.route.receive(set(2));
    expect(p.route.stats().builds).toBe(0); // nothing is built until a frame is drawn
    expect(p.emit()).toBe(1);
    expect(p.route.stats().vertices).toBe(6);
    p.route.receive(set(3));
    p.clock.t += BUILD_GAP_MS - 1;
    expect(p.emit()).toBe(1);
    p.route.receive(set(4));
    p.clock.t += 1;
    expect(p.emit()).toBe(2);
    expect(p.route.stats().vertices).toBe(12);
  });

  it('a costly build holds the next back twenty times as long', () => {
    const p = paced();
    p.route.receive(set(1));
    p.clock.step = 10;
    expect(p.emit()).toBe(1);
    p.clock.step = 0;
    expect(p.route.stats().lastBuildMs).toBe(10);
    p.route.receive(set(2));
    p.clock.t += 199;
    expect(p.emit()).toBe(1);
    p.clock.t += 1;
    expect(p.emit()).toBe(2);
  });
});

describe('what another program may send', () => {
  const good = flat(10);

  it('a shape past a limit is left out and the rest drawn; one at the limit is drawn', () => {
    const bad: FakeShape[] = [
      triangleShape(RED, [NaN, 1, 1], [2, 1, 1], [2, 1, 2]),
      triangleShape(RED, [1, 1, 1], [2, Infinity, 1], [2, 1, 2]),
      triangleShape(RED, [1, 1, 1], [2, 1, 1], [4001, 1, 1]),
      lineShape(RED, [1, 1, 1], [1, 1, 4001], 0.1),
      lineShape(RED, [1, 1, 1], [9, 1, 1], 10.5),
      lineShape(RED, [1, 1, 1], [9, 1, 1], -1),
      ringShape(RED, [4001, 1, 1], 3, 0.1, 0),
      ringShape(RED, [1, 1, 1], 201, 0.1, 0),
      ringShape(RED, [1, 1, 1], -3, 0.1, 0),
      ringShape(RED, [1, 1, 1], 3, 11, 0),
      ringShape(RED, [1, 1, 1], 3, 0.1, 51),
      ringShape(RED, [1, 1, 1], 3, 0.1, NaN),
    ];
    for (const shape of bad) {
      const r = shown([good, shape]);
      expect([shape, r.stats().vertices]).toEqual([shape, 3]);
      r.runtime.close();
    }
    const atLimit: Array<[FakeShape, number]> = [
      [triangleShape(RED, [4000, 0, 0], [2, 1, 1], [2, 1, 2]), 3],
      [lineShape(RED, [1, 1, 1], [9, 1, 1], 10), LINE_VERTICES],
      [ringShape(RED, [1, 1, 1], 200, 10, 50), RING_VERTICES],
    ];
    for (const [shape, vertices] of atLimit) {
      const r = shown([good, shape]);
      expect([shape, r.stats().vertices]).toEqual([shape, 3 + vertices]);
      r.runtime.close();
    }
  });

  it('keeps to the protocol\'s counts', () => {
    const lines = Array.from({ length: 513 }, (_, i) => lineShape(RED, [i, 1, 1], [i, 1, 9], 0.1));
    expect(shown(lines).stats().vertices).toBe(512 * LINE_VERTICES);
    const rings = Array.from({ length: 257 }, (_, i) => ringShape(RED, [i, 1, 1], 1, 0.1, 0));
    expect(shown(rings).stats().vertices).toBe(256 * RING_VERTICES);
    const triangles = Array.from({ length: 8193 }, (_, i) => flat(i / 4));
    expect(shown(triangles).stats().vertices).toBe(8192 * 3);
  });

  it('a body it cannot read, or too big to, keeps the last set and the link', () => {
    const r = shown();
    const builds = r.stats().builds;
    const whole = draw3dBody(HERE, [flat(50)]);
    const huge = new Uint8Array(MAX_BODY_BYTES + 1);
    huge.set(whole);
    for (const body of [new Uint8Array(3), whole.subarray(0, whole.length - 1), draw3dBody(HERE, [flat(50)], 2), huge]) {
      r.rynth.frame(DRAW3D, body);
      expect(r.next()).toHaveLength(1);
    }
    expect(r.stats()).toMatchObject({ builds, vertices: 6 });
    expect(r.runtime.state).toBe('linked');
    // Just inside the limit it is read: what follows the last shape is not looked at.
    r.rynth.frame(DRAW3D, huge.subarray(0, MAX_BODY_BYTES));
    r.next();
    expect(r.stats().vertices).toBe(3);
  });

  it('a kind it does not know ends the set there', () => {
    const r = shown([flat(10), [9, RED, 1, 2, 3], flat(30)]);
    expect(r.stats().vertices).toBe(3);
  });
});

describe('shown, hidden and cleared', () => {
  /** Hidden: no items, and the mesh stays for when it comes back. */
  const hidden = (r: Rig): void => {
    expect(r.next()).toHaveLength(0);
    expect(r.stats().shown).toBe(false);
    expect(r.record.meshDefs).toHaveLength(1);
  };
  const cleared = (r: Rig): void => {
    expect(r.draw()).toHaveLength(0);
    expect(r.record.meshDefs).toHaveLength(0);
    expect(r.stats()).toMatchObject({ groups: 0, vertices: 0, shown: false });
  };

  it('a teleport hides it, and it comes back without a resend', () => {
    const r = shown();
    r.state.teleporting = true;
    hidden(r);
    r.state.teleporting = false;
    expect(r.next()).toHaveLength(1);
  });

  it('in a Thread nothing shows, and it returns when the player next gives Rynth a command', () => {
    const r = shown();
    r.state.zone = 'inside';
    hidden(r);
    r.state.zone = 'outside';
    hidden(r);
    expect(r.world.chat('/ra start')).toBe(true);
    expect(r.next()).toHaveLength(1);
  });

  it('the icon that hides Rynth\'s windows hides the route, and what came meanwhile is there when they return', () => {
    const r = shown();
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const connector = {
      enabled: true, canLook: false, light: () => 'connected', refusal: () => null, shortStatus: () => null,
      status: () => ({ kind: 'connected', text: 'Connected.' }), onChange: () => () => {},
    } as unknown as RynthConnector;
    mountRynthStripIcon(slot, connector, { tag: () => {}, shown: () => false, show: () => {}, logOut: () => null, confirm: () => null }, r.windows);
    slot.click();
    expect(r.windows.wanted).toBe(false);
    hidden(r);
    r.rynth.draw3d(HERE, [flat(10), flat(30), flat(50)]);
    hidden(r);
    slot.click();
    expect(r.next()).toHaveLength(1);
    expect(r.stats().vertices).toBe(9);
  });

  it('logout clears it; a set that comes at character select is there in the next world', () => {
    const r = shown();
    const id = r.mesh().id;
    r.world.worldEnded();
    r.state.inWorld = false;
    cleared(r);
    r.rynth.draw3d(HERE, [flat(10)]);
    expect(r.draw()).toHaveLength(0);
    r.state.inWorld = true;
    expect(r.next().map((i) => i.mesh)).toEqual([id]);
    // And the same set as before the logout is built anew.
    r.world.worldEnded();
    r.rynth.draw3d(HERE, [flat(10)]);
    expect(r.next()).toHaveLength(1);
  });

  it('a set that comes before the world is bound is kept: Rynth does not send it again', () => {
    const r = rig();
    r.login();
    r.open();
    r.rynth.ack();
    r.rynth.draw3d(HERE, [flat(10)]);
    r.runtime.bindWorld(r.world);
    r.enterWorld();
    expect(r.next()).toHaveLength(1);
  });

  it('an unbound world shows nothing', () => {
    const r = shown();
    r.runtime.bindWorld(null);
    expect(r.draw()).toHaveLength(0);
    expect(r.record.meshDefs).toHaveLength(1);
  });

  it('the link\'s end clears it, and a new link starts with nothing', () => {
    const r = shown();
    r.rynth.close();
    cleared(r);
    const next = new FakeRynth();
    r.world.worldEnded();
    r.login();
    r.open(next);
    next.ack();
    r.enterWorld();
    expect(r.next()).toHaveLength(0);
    next.draw3d(HERE, [flat(10)]);
    expect(r.next()).toHaveLength(1);
  });
});

describe('the camera', () => {
  const zeros = Array.from({ length: 16 }, () => 0);
  const turn = (camera: CameraRecord): void => { camera.setPose(camera.pos[0] + 1, camera.pos[1], camera.pos[2], 0, 0, 0, 1); camera.update(); };

  it('goes while the windows are drawn, set or no set, with the size of the last UI_VIEW and the pose\'s landblock', () => {
    const r = rig();
    r.login();
    r.open();
    r.rynth.ack();
    r.runtime.bindWorld(r.world);
    r.next();
    expect(r.rynth.cameras()).toHaveLength(0); // character select
    r.enterWorld();
    r.next();
    const view = r.rynth.received.filter((f) => f.type === UI_VIEW).at(-1)!;
    const v = new DataView(view.body.buffer, view.body.byteOffset);
    const [camera] = r.rynth.cameras();
    expect(camera).toMatchObject({ landblock: HERE, width: v.getFloat32(0, true), height: v.getFloat32(4, true), bytes: 76 });
    expect(camera.width).toBeGreaterThan(0);
  });

  it('on change only, and at most thirty a second', () => {
    const r = shown();
    const sent = (): number => r.rynth.cameras().length;
    const first = sent();
    for (let i = 0; i < 5; i++) r.next();
    expect(sent()).toBe(first);
    turn(r.camera);
    r.draw();
    expect(sent()).toBe(first + 1);
    turn(r.camera);
    r.at.t += Math.floor(CAMERA_GAP_MS);
    r.draw();
    expect(sent()).toBe(first + 1);
    r.at.t += 1;
    r.draw();
    expect(sent()).toBe(first + 2);
    // A second of a camera that moves every 10 ms.
    const before = sent();
    for (let i = 0; i < 100; i++) { r.at.t += 10; turn(r.camera); r.draw(); }
    expect(sent() - before).toBeLessThanOrEqual(30);
    expect(sent() - before).toBeGreaterThanOrEqual(20);
  });

  it('a new landblock or a new size is a change, though the camera is still', () => {
    const r = shown();
    const first = r.rynth.cameras().length;
    r.state.cell = 0xaab40001;
    r.next();
    expect(r.rynth.cameras()).toHaveLength(first + 1);
    expect(r.rynth.cameras().at(-1)!.landblock).toBe(0xaab40000);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    window.dispatchEvent(new Event('resize'));
    r.next();
    expect(r.rynth.cameras()).toHaveLength(first + 2);
    expect(r.rynth.cameras().at(-1)!.width).toBe(1000);
  });

  it.each([
    ['a Thread', (r: Rig) => { r.state.zone = 'inside'; r.next(); }, (r: Rig) => { r.state.zone = 'outside'; r.world.chat('/ra start'); r.next(); }],
    ['the icon', (r: Rig) => { r.windows.setWanted(false); r.next(); }, (r: Rig) => { r.windows.setWanted(true); r.next(); }],
    ['logout', (r: Rig) => { r.world.worldEnded(); r.state.inWorld = false; }, (r: Rig) => { r.state.inWorld = true; r.next(); }],
  ] as const)('%s: one all-zero camera, then nothing until it is shown again', (_what, hide, show) => {
    const r = shown();
    const real = r.rynth.cameras().at(-1)!;
    const first = r.rynth.cameras().length;
    hide(r);
    r.draw();
    r.next();
    expect(r.rynth.cameras()).toHaveLength(first + 1);
    expect(r.rynth.cameras().at(-1)).toEqual({ ...real, m: zeros });
    show(r);
    expect(r.rynth.cameras()).toHaveLength(first + 2);
    expect(r.rynth.cameras().at(-1)).toEqual(real);
  });

  it('none all-zero where none was sent, and the last one is forgotten when the link closes', () => {
    const r = rig();
    r.windows.setWanted(false);
    r.start();
    r.next();
    r.world.worldEnded();
    expect(r.rynth.cameras()).toHaveLength(0);
    r.windows.setWanted(true);
    r.next();
    expect(r.rynth.cameras()).toHaveLength(1);
    r.rynth.close();
    const next = new FakeRynth();
    r.world.worldEnded();
    r.login();
    r.open(next);
    next.ack();
    r.enterWorld();
    r.next();
    expect(next.cameras()).toHaveLength(1); // the camera has not moved, and this one has not heard of it
  });

  it('a link that is lost and made again is told the camera, though nothing moved and no world ended', () => {
    const r = shown();
    r.rynth.close();
    const next = new FakeRynth();
    r.login();
    r.open(next);
    next.ack();
    r.next();
    expect(next.cameras()).toEqual([r.rynth.cameras().at(-1)]);
  });

  it('places a point where our own camera draws it, from the camera\'s landblock or the next', () => {
    const r = shown();
    const camera = r.camera;
    const sent = r.rynth.cameras().at(-1)!;
    /** Our own: projection * view, column vectors, clip -w..w. */
    const ours = (x: number, y: number, z: number): [number, number] => {
      const m = camera.viewProj;
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * 0.5 * sent.width, (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * 0.5 * sent.height];
    };
    /** rynth-host's: a point of the player's landblock, shifted to the camera's, row vectors. */
    const rynths = (player: number, x: number, y: number, z: number): [number, number] => {
      const sx = x + ((player >>> 24) - (sent.landblock >>> 24)) * 192;
      const sz = z + (((player >>> 16) & 0xff) - ((sent.landblock >>> 16) & 0xff)) * 192;
      const m = sent.m;
      const w = sx * m[3] + y * m[7] + sz * m[11] + m[15];
      expect(w).toBeGreaterThan(0.001);
      return [((sx * m[0] + y * m[4] + sz * m[8] + m[12]) / w + 1) * 0.5 * sent.width, (1 - (sx * m[1] + y * m[5] + sz * m[9] + m[13]) / w) * 0.5 * sent.height];
    };
    for (const player of [HERE, 0xaab40000, 0xa9b30000]) {
      for (const [dx, y, dz] of [[20, 90, -20], [10, 80, -60], [45, 101, -15]] as const) {
        // In front of the camera: the same point of the world, named from the player's landblock.
        const world = [camera.pos[0] + dx - 30, y, camera.pos[2] + dz] as const;
        const [x1, y1] = ours(...world);
        const [x2, y2] = rynths(player, world[0] - corner(player).x, world[1], world[2] - corner(player).z);
        expect(x2).toBeCloseTo(x1, 0);
        expect(y2).toBeCloseTo(y1, 0);
      }
    }
  });
});

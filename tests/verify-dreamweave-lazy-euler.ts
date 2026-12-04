/**
 * DreamWeave perf: dreamweave/perf/lazyObjectEuler (Object3D.rotation converted from the quaternion only
 * when read, `?lazyeuler=`), driving the real three.js.
 *
 * (a) Exactness: seeded random sequences of quaternion / rotation / matrix operations on a small object
 *     tree, traced value for value (Object.is) after every step, with the patch off (stock three) and on.
 *     Rotation reads happen only at seeded checkpoints, so conversions really are deferred across several
 *     quaternion changes, and each read uses a different path (getters, raw `_x`, toArray, iteration,
 *     clone, equals, copy, JSON.stringify, Object.keys / spread, structuredClone, Quaternion.setFromEuler).
 * (b) Operation count: a synthetic town-sized animated scene (part quaternions set every frame, as
 *     AnimatedEntity does, then updateMatrixWorld) runs one Euler conversion per part per frame stock and
 *     none patched; a read converts once.
 * (c) Guard: a mismatched THREE.REVISION, a switched-off page and an unexpected prototype shape leave three
 *     untouched and warn once; the verified revision is the installed three's.
 * (d) The switch: `?lazyeuler=0` off, DreamWeave default on, upstream off.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import {
  installLazyObjectEuler, uninstallLazyObjectEuler, lazyObjectEulerInstalled, resetLazyEulerWarningForTests,
  LAZY_EULER_VERIFIED_REVISION, LAZY_EULER_DREAMWEAVE_DEFAULT,
} from '../packages/renderer/src/dreamweave/perf/lazyObjectEuler.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

afterEach(() => {
  uninstallLazyObjectEuler();
  resetLazyEulerWarningForTests();
  vi.restoreAllMocks();
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 0x100000000);
}

const ORDERS: THREE.EulerOrder[] = ['XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY'];

/** One seeded run: returns the trace of every observable value. Objects are created inside, so a run's Eulers are adopted iff the patch is on. */
function runSequence(seed: number, steps: number): unknown[] {
  const r = rng(seed);
  const trace: unknown[] = [];
  // Euler.reorder of an unknown order reads three's module scratch quaternion as the last reorder left it: start every run from the same scratch.
  new THREE.Euler().reorder('XYZ');
  const ang = () => (r() - 0.5) * 4 * Math.PI;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const randQ = () => {
    // Occasionally an axis-aligned or gimbal-lock quaternion, to hit the asin clamp branches.
    if (r() < 0.15) return new THREE.Quaternion().setFromAxisAngle(pick([new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]), pick([Math.PI / 2, -Math.PI / 2, Math.PI]));
    return new THREE.Quaternion(r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5).normalize();
  };
  const randV = () => new THREE.Vector3((r() - 0.5) * 20, (r() - 0.5) * 20, (r() - 0.5) * 20);

  const root = new THREE.Group();
  let objs: THREE.Object3D[] = [];
  for (let i = 0; i < 6; i++) {
    const o = i === 5 ? new THREE.PerspectiveCamera() : new THREE.Object3D();
    o.rotation.order = pick(ORDERS);
    (i > 0 && r() < 0.5 ? objs[i - 1] : root).add(o);
    objs.push(o);
  }
  const loose = new THREE.Euler(0, 0, 0, pick(ORDERS));
  const looseQ = new THREE.Quaternion();

  const readRotation = (e: THREE.Euler): unknown => {
    switch (Math.floor(r() * 12)) {
      case 0: return [e.x, e.y, e.z, e.order];
      case 1: { const raw = e as unknown as Record<string, unknown>; return [raw._x, raw._y, raw._z, raw._order]; }
      case 2: return e.toArray();
      case 3: return [...e];
      case 4: { const c = e.clone(); return [c.x, c.y, c.z, c.order]; }
      case 5: return e.equals(new THREE.Euler(e.x, e.y, e.z, e.order));
      case 6: { const c = new THREE.Euler().copy(e); return c.toArray(); }
      case 7: return JSON.stringify(e);
      case 8: return [Object.keys(e).join(','), JSON.stringify({ ...e })];
      // An Object3D's rotation holds its change callback, which structuredClone refuses in stock three too: trace the outcome either way.
      case 9: try { return JSON.stringify(structuredClone(e)); } catch (err) { return (err as Error).name; }
      case 10: return new THREE.Quaternion().setFromEuler(e).toArray();
      default: return new THREE.Matrix4().makeRotationFromEuler(e).toArray();
    }
  };

  for (let step = 0; step < steps; step++) {
    const o = pick(objs);
    const other = pick(objs);
    const op = Math.floor(r() * 27);
    switch (op) {
      case 0: o.setRotationFromQuaternion(randQ()); break;
      case 1: o.lookAt(randV()); break;
      case 2: o.applyQuaternion(randQ()); break;
      case 3: o.rotateX(ang()); break;
      case 4: o.rotateY(ang()); break;
      case 5: o.rotateZ(ang()); break;
      case 6: o.rotateOnWorldAxis(randV().normalize(), ang()); break;
      case 7: o.quaternion.set(r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5).normalize(); break;
      case 8: o.quaternion.slerp(randQ(), r()); break;
      case 9: o.quaternion.copy(other.quaternion); break;
      case 10: if (o !== other && o.constructor === other.constructor) o.copy(other, false); break;
      case 11: { // clone replaces the object in the list
        const k = objs.indexOf(o);
        const c = o.clone(false);
        root.add(c);
        objs = objs.map((x, i) => (i === k ? c : x));
        break;
      }
      case 12: o.updateMatrix(); break;
      case 13: { // decompose a composed matrix into the object's own quaternion
        const m = new THREE.Matrix4().compose(randV(), randQ(), new THREE.Vector3(1 + r(), 1 + r(), 1 + r()));
        m.decompose(o.position, o.quaternion, o.scale);
        break;
      }
      case 14: o.rotation.set(ang(), ang(), ang(), r() < 0.3 ? pick(ORDERS) : undefined); break;
      case 15: o.rotation.order = pick(ORDERS); break;
      case 16: { const axis = pick(['x', 'y', 'z'] as const); o.rotation[axis] = ang(); break; } // partial write while a conversion may be pending
      case 17: o.rotation.reorder(pick(ORDERS)); break;
      case 18: o.setRotationFromMatrix(new THREE.Matrix4().makeRotationFromQuaternion(randQ())); break;
      case 19: o.setRotationFromAxisAngle(randV().normalize(), ang()); break;
      case 20: o.rotation.setFromQuaternion(randQ(), r() < 0.5 ? pick(ORDERS) : undefined, r() < 0.5 ? false : undefined); break;
      case 21: o.rotation.copy(other.rotation); break;
      case 22: o.rotation.fromArray(r() < 0.5 ? [ang(), ang(), ang()] : [ang(), ang(), ang(), pick(ORDERS)]); break;
      case 23: { // a standalone Euler converted with update=false from a quaternion that is then mutated
        looseQ.copy(randQ());
        loose.setFromQuaternion(looseQ, r() < 0.5 ? pick(ORDERS) : undefined, false);
        looseQ.set(0, 0, 0, 1);
        break;
      }
      case 25: if (r() < 0.3) (o.rotation as { order: string }).order = 'BAD'; else root.updateMatrixWorld(true); break; // an unknown order (stock warns)
      case 24: trace.push(JSON.stringify(o.toJSON()).replace(/"uuid":"[^"]*"/g, '"uuid":"-"')); break; // uuids are random per object
      default: root.updateMatrixWorld(true); break;
    }
    // Every step: quaternions and matrices (they never read the Euler).
    for (const x of objs) trace.push(...x.quaternion.toArray(), ...x.matrix.elements, ...x.matrixWorld.elements);
    // Seeded checkpoints: read rotations through a random path.
    if (r() < 0.25) for (const x of objs) if (r() < 0.5) trace.push(readRotation(x.rotation));
    if (r() < 0.1) trace.push(readRotation(loose));
  }
  for (const x of objs) trace.push(readRotation(x.rotation));
  trace.push(readRotation(loose));
  return trace;
}

function firstDifference(a: unknown[], b: unknown[]): string | null {
  if (a.length !== b.length) return `length ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i++) {
    const x = JSON.stringify(a[i], (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : Object.is(v, -0) ? '-0' : v));
    const y = JSON.stringify(b[i], (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : Object.is(v, -0) ? '-0' : v));
    if (typeof a[i] === 'number' ? !Object.is(a[i], b[i]) : x !== y) return `entry ${i}: ${x} vs ${y}`;
  }
  return null;
}

describe('lazyObjectEuler: exactness against stock three', () => {
  it('seeded operation sequences trace identically with the patch off and on', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}); // the unknown-order steps warn, in stock and patched alike
    let stockConversions = 0, lazyConversions = 0;
    for (let seed = 1; seed <= 40; seed++) {
      uninstallLazyObjectEuler();
      let stock: unknown[] = [];
      stockConversions += countConversions(() => { stock = runSequence(seed, 300); });
      expect(installLazyObjectEuler({ enabled: true })).toBe('installed');
      // The run is not vacuous: its Eulers are adopted.
      const probe = new THREE.Object3D();
      expect(typeof Object.getOwnPropertyDescriptor(probe.rotation, '_x')?.get).toBe('function');
      let lazy: unknown[] = [];
      lazyConversions += countConversions(() => { lazy = runSequence(seed, 300); });
      expect(firstDifference(stock, lazy), `seed ${seed}`).toBeNull();
    }
    // Conversions really were deferred (and some were resolved by reads).
    expect(lazyConversions).toBeGreaterThan(0);
    expect(lazyConversions).toBeLessThan(stockConversions);
  });

  it('a stock (pre-install) Euler keeps the eager path and the same values', () => {
    const before = new THREE.Object3D();
    installLazyObjectEuler({ enabled: true });
    before.quaternion.set(0.1, 0.2, 0.3, 0.927);
    expect('value' in (Object.getOwnPropertyDescriptor(before.rotation, '_x') ?? {})).toBe(true);
    uninstallLazyObjectEuler();
    const ref = new THREE.Object3D();
    ref.quaternion.set(0.1, 0.2, 0.3, 0.927);
    expect(before.rotation.toArray()).toEqual(ref.rotation.toArray());
  });

  it('Eulers adopted while installed keep their values after uninstall', () => {
    installLazyObjectEuler({ enabled: true });
    const o = new THREE.Object3D();
    o.quaternion.set(0.3, -0.1, 0.4, 0.86).normalize();
    uninstallLazyObjectEuler();
    const ref = new THREE.Object3D();
    ref.quaternion.set(0.3, -0.1, 0.4, 0.86).normalize();
    expect(o.rotation.toArray()).toEqual(ref.rotation.toArray());
    o.rotation.y = 1;
    ref.rotation.y = 1;
    expect(o.quaternion.toArray()).toEqual(ref.quaternion.toArray());
  });
});

/** A town-sized animated scene: 312 server objects x 20 parts, every part re-posed every frame. */
function animatedScene() {
  const scene = new THREE.Scene();
  const parts: THREE.Object3D[] = [];
  for (let i = 0; i < 312; i++) {
    const g = new THREE.Group();
    g.position.set(i, 0, 0);
    for (let k = 0; k < 20; k++) { const p = new THREE.Group(); p.position.set(0, k * 0.1, 0); g.add(p); parts.push(p); }
    scene.add(g);
  }
  return { scene, parts };
}

function countConversions(run: () => void): number {
  const proto = THREE.Euler.prototype as unknown as { setFromRotationMatrix: (...a: unknown[]) => unknown };
  const original = proto.setFromRotationMatrix;
  let n = 0;
  proto.setFromRotationMatrix = function (this: unknown, ...a: unknown[]) { n++; return original.apply(this, a); };
  try { run(); } finally { proto.setFromRotationMatrix = original; }
  return n;
}

function animate(scene: THREE.Scene, parts: THREE.Object3D[], frames: number): void {
  for (let f = 0; f < frames; f++) {
    const t = f * 0.016;
    for (let i = 0; i < parts.length; i++) {
      const a = 0.5 * Math.sin(t + i), h = a / 2;
      parts[i].quaternion.set(Math.sin(h), 0, 0, Math.cos(h)); // AnimatedEntity's per-frame part pose
    }
    scene.updateMatrixWorld();
  }
}

describe('lazyObjectEuler: operation count', () => {
  it('stock converts once per part per frame; patched converts none until a read', () => {
    const FRAMES = 10;
    const stock = animatedScene();
    const stockN = countConversions(() => animate(stock.scene, stock.parts, FRAMES));
    expect(stockN).toBe(stock.parts.length * FRAMES); // 6,240 parts x 10 frames

    installLazyObjectEuler({ enabled: true });
    const lazy = animatedScene();
    const lazyN = countConversions(() => animate(lazy.scene, lazy.parts, FRAMES));
    expect(lazyN).toBe(0);
    // Same matrices either way.
    for (let i = 0; i < stock.parts.length; i += 97) expect(lazy.parts[i].matrixWorld.elements).toEqual(stock.parts[i].matrixWorld.elements);
    // A read converts once, a second read none, and the value is stock's.
    expect(countConversions(() => { void lazy.parts[7].rotation.x; void lazy.parts[7].rotation.z; })).toBe(1);
    expect(lazy.parts[7].rotation.toArray()).toEqual(stock.parts[7].rotation.toArray());
  });
});

describe('lazyObjectEuler: guard', () => {
  const protoState = () => {
    const proto = THREE.Euler.prototype as unknown as Record<string, unknown>;
    return { sfq: proto.setFromQuaternion, fields: ['_x', '_y', '_z', '_order'].map((f) => Object.getOwnPropertyDescriptor(proto, f)) };
  };

  it('the verified revision is the installed three', () => {
    expect(THREE.REVISION).toBe(LAZY_EULER_VERIFIED_REVISION);
  });

  it('a mismatched revision leaves three untouched and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = protoState();
    expect(installLazyObjectEuler({ enabled: true, revision: '187' })).toBe('revision-mismatch');
    expect(installLazyObjectEuler({ enabled: true, revision: '187' })).toBe('revision-mismatch');
    expect(lazyObjectEulerInstalled()).toBe(false);
    expect(protoState()).toEqual(before);
    expect(before.fields).toEqual([undefined, undefined, undefined, undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    // Stock behaviour: the conversion is eager and the fields are data.
    const n = countConversions(() => { new THREE.Object3D().quaternion.set(0, 0, 0.6, 0.8); });
    expect(n).toBe(1);
    expect('value' in (Object.getOwnPropertyDescriptor(new THREE.Euler(), '_x') ?? {})).toBe(true);
  });

  it('switched off leaves three untouched without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = protoState();
    expect(installLazyObjectEuler({ enabled: false })).toBe('switched-off');
    expect(protoState()).toEqual(before);
    expect(warn).not.toHaveBeenCalled();
  });

  it('an unexpected prototype shape (three already defines _x on Euler.prototype) leaves it untouched', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const proto = THREE.Euler.prototype as unknown as Record<string, unknown>;
    Object.defineProperty(proto, '_x', { get() { return 0; }, set() { /* none */ }, configurable: true });
    try {
      const sfq = proto.setFromQuaternion;
      expect(installLazyObjectEuler({ enabled: true })).toBe('shape-mismatch');
      expect(proto.setFromQuaternion).toBe(sfq);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      delete proto._x;
    }
  });

  it('an Object3D whose quaternion no longer syncs through Euler.setFromQuaternion is refused', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const qproto = THREE.Quaternion.prototype as unknown as Record<string, unknown>;
    const original = qproto._onChange;
    // Stand-in for a three whose Object3D syncs another way: the quaternion's change callback is dropped.
    qproto._onChange = function (this: unknown) { return this; };
    try {
      expect(installLazyObjectEuler({ enabled: true })).toBe('shape-mismatch');
      expect(lazyObjectEulerInstalled()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      qproto._onChange = original;
    }
  });
});

describe('lazyObjectEuler: page switch', () => {
  it('?lazyeuler=0 turns it off; DreamWeave default on; upstream off', () => {
    expect(LAZY_EULER_DREAMWEAVE_DEFAULT).toBe(true);
    const base = { dreamWeave: true, urlOverrides: false, dreamWeaveDefault: LAZY_EULER_DREAMWEAVE_DEFAULT };
    expect(perfSwitchOn('lazyeuler', { ...base, search: '' })).toBe(true);
    expect(perfSwitchOn('lazyeuler', { ...base, search: '?lazyeuler=0' })).toBe(false);
    expect(perfSwitchOn('lazyeuler', { ...base, dreamWeave: false, search: '' })).toBe(false);
  });
});

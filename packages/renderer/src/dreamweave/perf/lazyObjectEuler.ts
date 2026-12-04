/**
 * DreamWeave perf (PERF.integrated-gpu-cpu-bound, the held 2026-11-15 item): Object3D.rotation
 * converted from the quaternion only when it is read.
 *
 * three.js keeps every Object3D's `rotation` (Euler) in step with its `quaternion`: the quaternion's
 * change callback (set in the Object3D constructor) calls
 * `rotation.setFromQuaternion(quaternion, undefined, false)` on EVERY quaternion change, which builds a
 * rotation matrix and runs asin + two atan2. Almost nothing reads `rotation` back (the matrix is composed
 * from the quaternion), so on the 4x-throttled Holtburg profile that sync was about 3.6% of the frame.
 *
 * The patch: `Euler.prototype.setFromQuaternion` called with `update === false` (the sync's signature)
 * records the quaternion's four components and the order instead of converting. The conversion runs,
 * with three's own code on those recorded values, the first time any of `_x` / `_y` / `_z` is read or
 * written. Because the components are copied at call time, the result is bit-identical to the eager
 * conversion whatever happens to the quaternion afterwards.
 *
 * How every read is caught: the Euler's `_x` / `_y` / `_z` / `_order` become own ENUMERABLE accessor
 * properties, created on the instance by its constructor's first field assignment (prototype setters
 * installed here), in the stock key order, with the values kept in non-enumerable own fields. So three's
 * internal readers (Quaternion.setFromEuler and Euler.copy / equals read `euler._x` directly), the public
 * getters, toArray, iteration, clone, JSON.stringify, Object.keys / spread / structuredClone all see the
 * resolved values. What changes is reflection only: `Object.getOwnPropertyDescriptor(e, '_x')` is an
 * accessor, `Object.getOwnPropertyNames` lists the hidden fields, and `Euler.prototype` has the four
 * accessors.
 *
 * `_order` needs no resolve: the record carries its own order (the one stock converted with), and stock
 * sets `_order` eagerly, so the patch does too.
 *
 * An Euler created before install keeps its stock data fields and the stock eager path (the patched
 * method falls through when the instance has no record field). Uninstall restores the prototype; Eulers
 * adopted meanwhile keep working through their own accessors.
 *
 * Guard (a three upgrade must not silently break this): install happens only when THREE.REVISION is
 * {@link LAZY_EULER_VERIFIED_REVISION} AND a shape probe passes (a fresh Euler's own fields are the
 * stock four data properties; Object3D's quaternion sync calls `Euler.prototype.setFromQuaternion` with
 * `(quaternion, undefined, false)` on the object's own rotation; after install a set of conversions is
 * bit-identical to the original method's). Otherwise three is left untouched and one warning is logged.
 *
 * Switch: `?lazyeuler=0` turns it off (perfSwitch.ts), DreamWeave default on, off in the upstream edition.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';

/** THREE.REVISION the patch was verified against (three 0.186.1). */
export const LAZY_EULER_VERIFIED_REVISION = '186';

/** The DreamWeave default for `?lazyeuler=`. */
export const LAZY_EULER_DREAMWEAVE_DEFAULT = true;

/** `?lazyeuler=`: Object3D.rotation converted from the quaternion only when read. */
export const lazyEulerOn: () => boolean = pagePerfSwitch('lazyeuler', LAZY_EULER_DREAMWEAVE_DEFAULT);

export type LazyEulerStatus = 'installed' | 'already-installed' | 'switched-off' | 'revision-mismatch' | 'shape-mismatch';

/** The four stock Euler fields, in their constructor order. */
const FIELDS = ['_x', '_y', '_z', '_order'] as const;
const ORDERS: Record<string, true> = { XYZ: true, YXZ: true, ZXY: true, ZYX: true, YZX: true, XZY: true };

/** An adopted Euler's hidden state. `__qo === null`: no conversion pending. */
interface LazyEuler {
  /** `__ev`: `__eo` is one of the six orders (kept by the `_order` setter, so the hot path needs no lookup). */
  __ex: number; __ey: number; __ez: number; __eo: string; __ev: boolean;
  __qx: number; __qy: number; __qz: number; __qw: number; __qo: string | null;
}

type SetFromQuaternion = (this: THREE.Euler, q: THREE.Quaternion, order?: THREE.EulerOrder, update?: boolean) => THREE.Euler;

// Scratch for the deferred conversion: a stock-shaped Euler stand-in (never adopted), a quaternion and a matrix.
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _scratch = { _x: 0, _y: 0, _z: 0, _order: 'XYZ', _onChangeCallback() { /* update is always false */ } };
/** A stock Euler (created at module load, before any install: plain data fields) for the install self-test's reference. */
const _stockRef = new THREE.Euler();

/** Run the recorded conversion with three's own code (Euler.prototype.setFromRotationMatrix, looked up per call). */
function resolve(e: LazyEuler): void {
  const qq = _q as unknown as { _x: number; _y: number; _z: number; _w: number };
  qq._x = e.__qx; qq._y = e.__qy; qq._z = e.__qz; qq._w = e.__qw;
  // Quaternion -> matrix exactly as the stock setFromQuaternion does (makeRotationFromQuaternion = compose).
  _m.makeRotationFromQuaternion(_q);
  (THREE.Euler.prototype.setFromRotationMatrix as (this: unknown, m: THREE.Matrix4, order: string, update: boolean) => unknown)
    .call(_scratch, _m, e.__qo as string, false);
  e.__ex = _scratch._x; e.__ey = _scratch._y; e.__ez = _scratch._z;
  e.__qo = null;
}

function valueAccessor(key: '__ex' | '__ey' | '__ez'): PropertyDescriptor {
  return {
    get(this: LazyEuler) { if (this.__qo !== null) resolve(this); return this[key]; },
    set(this: LazyEuler, v: number) { if (this.__qo !== null) resolve(this); this[key] = v; },
    enumerable: true,
    configurable: true,
  };
}

/** Own properties an adopted Euler gets: the four stock names first (stock key order), then the hidden state. */
const hidden = (value: unknown): PropertyDescriptor => ({ value, writable: true, enumerable: false, configurable: true });
const OWN_ACCESSORS: PropertyDescriptorMap = {
  _x: valueAccessor('__ex'),
  _y: valueAccessor('__ey'),
  _z: valueAccessor('__ez'),
  _order: {
    get(this: LazyEuler) { return this.__eo; },
    set(this: LazyEuler, v: string) { this.__eo = v; this.__ev = ORDERS[v] === true; },
    enumerable: true,
    configurable: true,
  },
};

function adopt(e: object): void {
  Object.defineProperties(e, OWN_ACCESSORS);
  Object.defineProperties(e, {
    __ex: hidden(undefined), __ey: hidden(undefined), __ez: hidden(undefined), __eo: hidden(undefined), __ev: hidden(false),
    __qx: hidden(0), __qy: hidden(0), __qz: hidden(0), __qw: hidden(1), __qo: hidden(null),
  });
}

/** Prototype accessors: the constructor's first field assignment adopts the instance, then stores through it. */
function prototypeAccessor(key: typeof FIELDS[number]): PropertyDescriptor {
  return {
    get() { return undefined; },
    set(this: Record<string, unknown>, v: unknown) { adopt(this); this[key] = v; },
    enumerable: false,
    configurable: true,
  };
}

let originalSetFromQuaternion: SetFromQuaternion | null = null;

function lazySetFromQuaternion(this: THREE.Euler, q: THREE.Quaternion, order?: THREE.EulerOrder, update?: boolean): THREE.Euler {
  const self = this as unknown as LazyEuler;
  const orig = originalSetFromQuaternion as SetFromQuaternion;
  // Only the sync's no-callback form defers; a stock (never adopted) Euler keeps the stock path.
  if (update !== false || self.__qo === undefined) return orig.call(this, q, order, update);
  // setFromRotationMatrix's default parameter: an undefined order means the current one. An unknown order warns
  // and converts nothing in stock: leave that to the original (any pending record stays valid).
  let o: string;
  if (order === undefined) {
    if (!self.__ev) return orig.call(this, q, order, update);
    o = self.__eo;
  } else {
    if (ORDERS[order] !== true) return orig.call(this, q, order, update);
    o = order;
    // Stock sets `_order` to an explicit order eagerly.
    self.__eo = o;
    self.__ev = true;
  }
  const qq = q as unknown as { _x: number; _y: number; _z: number; _w: number };
  self.__qx = qq._x; self.__qy = qq._y; self.__qz = qq._z; self.__qw = qq._w;
  self.__qo = o;
  return this;
}

let installed = false;
let warned = false;

function warnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[lazyObjectEuler] ${message}: three left untouched`);
}

/** Stock shape: a fresh Euler's own keys and data fields, and Object3D's sync calling Euler.prototype.setFromQuaternion(q, undefined, false). */
export function lazyEulerShapeProblem(): string | null {
  const proto = THREE.Euler.prototype as unknown as Record<string, unknown>;
  if (typeof proto.setFromQuaternion !== 'function' || typeof proto.setFromRotationMatrix !== 'function') return 'Euler methods missing';
  for (const f of FIELDS) if (Object.getOwnPropertyDescriptor(proto, f)) return `Euler.prototype already has ${f}`;
  const e = new THREE.Euler(1, 2, 3, 'YXZ');
  const keys = Object.keys(e).join(',');
  if (keys !== 'isEuler,_x,_y,_z,_order') return `Euler own keys are ${keys}`;
  for (const f of FIELDS) if (!('value' in (Object.getOwnPropertyDescriptor(e, f) ?? {}))) return `Euler.${f} is not a data field`;
  if (e.x !== 1 || e.y !== 2 || e.z !== 3 || e.order !== 'YXZ') return 'Euler getters do not read the fields';
  // Object3D's quaternion -> rotation sync, observed through the prototype method.
  const original = proto.setFromQuaternion as SetFromQuaternion;
  const calls: { self: unknown; q: unknown; order: unknown; update: unknown; n: number }[] = [];
  proto.setFromQuaternion = function (this: THREE.Euler, q: THREE.Quaternion, order?: THREE.EulerOrder, update?: boolean) {
    calls.push({ self: this, q, order, update, n: arguments.length });
    return original.call(this, q, order, update);
  };
  let o: THREE.Object3D;
  try {
    o = new THREE.Object3D();
    o.quaternion.set(0.1, 0.2, 0.3, 0.927);
  } finally {
    proto.setFromQuaternion = original;
  }
  if (calls.length !== 1) return `Object3D quaternion sync made ${calls.length} setFromQuaternion calls`;
  const c = calls[0];
  if (c.self !== o.rotation || c.q !== o.quaternion || c.order !== undefined || c.update !== false) return 'Object3D quaternion sync has a new signature';
  return null;
}

/** After install: deferred conversions must equal the original method's, bit for bit, in every order. */
function selfTestProblem(): string | null {
  const orig = originalSetFromQuaternion as SetFromQuaternion;
  const qs = [[0.1, 0.2, 0.3, 0.927], [0.5, 0.5, 0.5, 0.5], [0.7071067811865476, 0, 0, 0.7071067811865476], [0, 0.7071067811865475, 0, 0.7071067811865476], [-0.3, 0.1, 0.9, 0.3]];
  for (const order of Object.keys(ORDERS) as THREE.EulerOrder[]) {
    for (const [x, y, z, w] of qs) {
      const q = new THREE.Quaternion(x, y, z, w);
      const lazy = new THREE.Euler(0, 0, 0, order);
      lazy.setFromQuaternion(q, undefined, false);
      const ref = _stockRef as unknown as { _x: number; _y: number; _z: number; _order: string };
      ref._order = order;
      orig.call(_stockRef, q, undefined, false);
      if (!Object.is(lazy.x, ref._x) || !Object.is(lazy.y, ref._y) || !Object.is(lazy.z, ref._z) || lazy.order !== ref._order) {
        return `self-test differs for ${order} (${x},${y},${z},${w})`;
      }
    }
  }
  return null;
}

export interface LazyEulerInstallOptions {
  /** Default lazyEulerOn() (the page switch). */
  enabled?: boolean;
  /** Default THREE.REVISION (tests pass another to prove the guard). */
  revision?: string;
}

/** Install the patch if the switch is on, the revision is the verified one and three has the expected shape. */
export function installLazyObjectEuler(options: LazyEulerInstallOptions = {}): LazyEulerStatus {
  if (installed) return 'already-installed';
  if (!(options.enabled ?? lazyEulerOn())) return 'switched-off';
  const revision = options.revision ?? THREE.REVISION;
  if (revision !== LAZY_EULER_VERIFIED_REVISION) {
    warnOnce(`THREE.REVISION ${revision} is not the verified ${LAZY_EULER_VERIFIED_REVISION}`);
    return 'revision-mismatch';
  }
  const shape = lazyEulerShapeProblem();
  if (shape) { warnOnce(shape); return 'shape-mismatch'; }
  const proto = THREE.Euler.prototype as unknown as Record<string, unknown>;
  originalSetFromQuaternion = proto.setFromQuaternion as SetFromQuaternion;
  for (const f of FIELDS) Object.defineProperty(proto, f, prototypeAccessor(f));
  proto.setFromQuaternion = lazySetFromQuaternion;
  installed = true;
  const self = selfTestProblem();
  if (self) { uninstallLazyObjectEuler(); warnOnce(self); return 'shape-mismatch'; }
  return 'installed';
}

/** Put the prototype back (tests, and the self-test's failure path). Adopted Eulers keep working. */
export function uninstallLazyObjectEuler(): void {
  if (!installed) return;
  const proto = THREE.Euler.prototype as unknown as Record<string, unknown>;
  proto.setFromQuaternion = originalSetFromQuaternion;
  for (const f of FIELDS) delete proto[f];
  originalSetFromQuaternion = null;
  installed = false;
}

export function lazyObjectEulerInstalled(): boolean {
  return installed;
}

/** Tests: forget the once-only warning. */
export function resetLazyEulerWarningForTests(): void {
  warned = false;
}

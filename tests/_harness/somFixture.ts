/**
 * somFixture - one place that builds a ServerObjectManager for tests, with NO three import.
 *
 * A server object has no scene node any more (C1b-3f-5): the manager reads its Setup (`setupModelRenderer.loadSetupModel`) and the object's parts are the record's slots, so the
 * fixture's job is a Setup with N parts and the plain-object stand-ins a few tests still use for a spare anchor.
 *
 * API:
 *   makeSom(opts?) -> { som }
 *     opts.setup       value | (setupId) => value : what setupModelRenderer.loadSetupModel returns.
 *                      Omitted: with opts.numParts > 0 a Setup with that many parts (fakeSetup), else the renderer has no loadSetupModel at all (the legacy `{}` renderer).
 *     opts.smr         extra / overriding fields merged over the stub setup renderer.
 *     opts.appearance  'none' (default, `{}`) | 'palette' (`{ loadPaletteColors: () => null }`) | object used as is.
 *     opts.numParts    number of parts of the default Setup (default 0: no Setup, so a created object has a record but no parts).
 *     opts.playerGuid  calls som.setPlayerGuid(guid).
 *     opts.terrain     calls som.setTerrainCollision(terrain).
 *   fakeSetup(numParts?) : a Setup-shaped stand-in with `numParts` parts.
 *   fakeGroup(numParts?) / fakeObject3D(name?) / FakeScene : plain-object stand-ins, exported so a test can build a spare anchor without three.
 */
import { ServerObjectManager } from '../../packages/renderer/src/world/ServerObjectManager.js';

export class FakeVec3 {
  constructor(public x = 0, public y = 0, public z = 0) {}
  set(x: number, y: number, z: number): this { this.x = x; this.y = y; this.z = z; return this; }
  setScalar(s: number): this { this.x = s; this.y = s; this.z = s; return this; }
  copy(v: { x: number; y: number; z: number }): this { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
  clone(): FakeVec3 { return new FakeVec3(this.x, this.y, this.z); }
}

export class FakeQuat {
  constructor(public x = 0, public y = 0, public z = 0, public w = 1) {}
  set(x: number, y: number, z: number, w: number): this { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(q: { x: number; y: number; z: number; w: number }): this { this.x = q.x; this.y = q.y; this.z = q.z; this.w = q.w; return this; }
  clone(): FakeQuat { return new FakeQuat(this.x, this.y, this.z, this.w); }
}

export class FakeObject3D {
  name = '';
  visible = true;
  userData: Record<string, unknown> = {};
  parent: FakeObject3D | null = null;
  children: FakeObject3D[] = [];
  position = new FakeVec3();
  scale = new FakeVec3(1, 1, 1);
  quaternion = new FakeQuat();
  rotation = new FakeVec3();
  readonly isObject3D = true;
  constructor(name = '') { this.name = name; }
  add(...objs: FakeObject3D[]): this {
    for (const o of objs) {
      if (o.parent) o.parent.remove(o);
      o.parent = this;
      this.children.push(o);
    }
    return this;
  }
  remove(...objs: FakeObject3D[]): this {
    for (const o of objs) {
      const i = this.children.indexOf(o);
      if (i >= 0) { this.children.splice(i, 1); o.parent = null; }
    }
    return this;
  }
  removeFromParent(): this { if (this.parent) this.parent.remove(this); return this; }
  traverse(fn: (o: FakeObject3D) => void): void { fn(this); for (const c of this.children.slice()) c.traverse(fn); }
  getObjectByName(name: string): FakeObject3D | undefined {
    if (this.name === name) return this;
    for (const c of this.children) { const f = c.getObjectByName(name); if (f) return f; }
    return undefined;
  }
  updateMatrix(): void {}
  updateMatrixWorld(): void {}
}

export class FakeScene extends FakeObject3D {
  readonly isScene = true;
}

/** A group-like mesh with `numParts` children named part_0.. (the shape createSetupMeshWithOverrides returns). */
export function fakeGroup(numParts = 0): FakeObject3D {
  const g = new FakeObject3D();
  for (let i = 0; i < numParts; i++) g.add(new FakeObject3D(`part_${i}`));
  return g;
}

export function fakeObject3D(name = ''): FakeObject3D { return new FakeObject3D(name); }

/** A Setup-shaped stand-in with `numParts` parts (GfxObj 0x01000001 + index), no placement frames (identity), no lights, holding locations or spheres. */
export function fakeSetup(numParts = 1): Record<string, unknown> {
  const parts: number[] = [];
  for (let i = 0; i < numParts; i++) parts.push(0x01000001 + i);
  return {
    parts, placementFrames: new Map(), defaultScale: [], parentIndex: [],
    holdingLocations: new Map(), connectionPoints: new Map(), lights: new Map(),
    spheres: [], cylSpheres: [], radius: 0, height: 0, stepDownHeight: 0,
  };
}

export interface MakeSomOpts {
  setup?: unknown | ((setupId: number) => unknown);
  smr?: Record<string, unknown>;
  appearance?: 'none' | 'palette' | Record<string, unknown>;
  numParts?: number;
  playerGuid?: number;
  terrain?: unknown;
}

export interface MadeSom {
  som: ServerObjectManager;
}

export function makeSom(opts: MakeSomOpts = {}): MadeSom {
  const numParts = opts.numParts ?? 0;
  const smr: Record<string, unknown> = {};
  // `numParts` > 0 gives every Setup the object loads that many parts (what makes an object "have a model"): a Setup the test supplies (or none: null) is topped up with the fake parts it does not carry itself.
  const withParts = (v: unknown): unknown => (numParts > 0 ? { ...fakeSetup(numParts), ...((v ?? {}) as object) } : v);
  const wrap = (fn: unknown): unknown => (typeof fn === 'function' ? (...a: unknown[]) => withParts((fn as (...x: unknown[]) => unknown)(...a)) : () => withParts(fn));
  if ('setup' in opts) {
    smr.loadSetupModel = wrap(opts.setup);
  } else if (numParts > 0) {
    smr.loadSetupModel = () => fakeSetup(numParts);
  }
  if (opts.smr) {
    Object.assign(smr, opts.smr);
    if ('loadSetupModel' in opts.smr) smr.loadSetupModel = wrap(opts.smr.loadSetupModel);
  }

  const ap = opts.appearance ?? 'none';
  const appearance = ap === 'none' ? {} : ap === 'palette' ? { loadPaletteColors: () => null } : ap;

  const som = new ServerObjectManager(smr as never, appearance as never);
  if (opts.playerGuid !== undefined) som.setPlayerGuid(opts.playerGuid);
  if (opts.terrain !== undefined) som.setTerrainCollision(opts.terrain as never);
  return { som };
}

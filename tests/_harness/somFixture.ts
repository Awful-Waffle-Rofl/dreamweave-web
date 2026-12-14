/**
 * somFixture - one place that builds a ServerObjectManager for tests, with NO three import.
 *
 * Why: dozens of tests imported three only to hand the ServerObjectManager (SOM) a Scene, a Group mesh or a stub
 * setup renderer. Everything here is a plain-object stand-in with the same observable surface the SOM reads
 * (name / visible / userData / parent / children / position / scale / quaternion / add / remove / traverse).
 *
 * LIMITS (3f-5 work, not fixable from tests): the SOM still types its scene and meshes as three objects, and
 * ServerObjectManager.ts (rebuild path, `obj.mesh instanceof THREE.Group`) only re-binds an animated entity to a
 * rebuilt mesh when the mesh is a real THREE.Group. A fake group never satisfies that, so a test that rebuilds the
 * appearance of an animated remote object must keep three until the SOM stops using instanceof.
 *
 * API (frozen for P2 stage 1):
 *   makeSom(opts?) -> { som, scene }
 *     opts.setup       value | (setupId) => value : what setupModelRenderer.loadSetupModel returns.
 *                      Omitted: the renderer has no loadSetupModel at all (the legacy `{}` renderer).
 *     opts.smr         extra / overriding fields merged over the stub setupModelRenderer.
 *     opts.appearance  'none' (default, `{}`) | 'palette' (`{ loadPaletteColors: () => null }`) | object used as is.
 *     opts.meshes      'none' (default) | 'create' (smr.createSetupMeshWithOverrides returns a fake group with
 *                      opts.numParts children named part_0..) | 'build' (som.buildMesh is replaced by the same
 *                      fake-group factory, the legacy `(som as any).buildMesh = ...` pattern).
 *     opts.numParts    number of `part_<i>` children on each fake group (default 0).
 *     opts.scene       'recording' (default, keeps children, sets parent like a real Scene) | 'noop'
 *                      (legacy `{ add(){}, remove(){} }`, parent stays null) | any object, used as is.
 *     opts.playerGuid  calls som.setPlayerGuid(guid).
 *     opts.terrain     calls som.setTerrainCollision(terrain).
 *   fakeGroup(numParts?) / fakeObject3D(name?) / FakeScene : the stand-ins, exported so a test can build an
 *     injected `mesh:` value or a spare anchor without three.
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

export interface MakeSomOpts {
  setup?: unknown | ((setupId: number) => unknown);
  smr?: Record<string, unknown>;
  appearance?: 'none' | 'palette' | Record<string, unknown>;
  meshes?: 'none' | 'create' | 'build';
  numParts?: number;
  scene?: 'recording' | 'noop' | object;
  playerGuid?: number;
  terrain?: unknown;
}

export interface MadeSom {
  som: ServerObjectManager;
  /** The scene handed to the SOM (the FakeScene for 'recording'). */
  scene: FakeScene | object;
}

export function makeSom(opts: MakeSomOpts = {}): MadeSom {
  const numParts = opts.numParts ?? 0;
  const smr: Record<string, unknown> = {};
  if ('setup' in opts) {
    const s = opts.setup;
    smr.loadSetupModel = typeof s === 'function' ? s : () => s;
  }
  if (opts.meshes === 'create') smr.createSetupMeshWithOverrides = () => fakeGroup(numParts);
  if (opts.smr) Object.assign(smr, opts.smr);

  const ap = opts.appearance ?? 'none';
  const appearance = ap === 'none' ? {} : ap === 'palette' ? { loadPaletteColors: () => null } : ap;

  const sc = opts.scene ?? 'recording';
  const scene = sc === 'recording' ? new FakeScene() : sc === 'noop' ? { add: () => {}, remove: () => {} } : sc;

  const som = new ServerObjectManager(smr as never, appearance as never, scene as never);
  if (opts.meshes === 'build') (som as unknown as { buildMesh: () => unknown }).buildMesh = () => fakeGroup(numParts);
  if (opts.playerGuid !== undefined) som.setPlayerGuid(opts.playerGuid);
  if (opts.terrain !== undefined) som.setTerrainCollision(opts.terrain as never);
  return { som, scene };
}

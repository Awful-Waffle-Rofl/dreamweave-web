import { Mat4 } from '@ac/world-geom/math/mat4obj.js';
import { Quat, Vec3 } from '@ac/world-geom/math/vec3obj.js';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { ObjectRecordStore, type ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/**
 * TEST FIXTURES (C14z: three is gone from the repo). Three small three-free stand-ins for what the tests used three objects for:
 *  - `TestNode`: an opaque tree node (a name, a parent, children, a place, `userData`, `visible`). Nothing in the game reads a node any more (the world is records); a test that
 *    needs "some object with a place and children" builds one of these. It computes nothing: no matrices.
 *  - `TestCamera`: a camera-shaped pose + lens object that owns a world `CameraRecord`. `lookAt` aims it; `updateMatrixWorld` publishes it into the record and copies the record's matrices
 *    (the CORE.18 mirror is in the record's projection, as the world camera's is), which is what the smoke pages and the visibility tests read.
 *  - `looseAnchor`: a script anchor (an `ObjectRecord` from a private store) for a test that only needs "some anchor to play a script on".
 */
export class TestNode {
  name = '';
  parent: TestNode | null = null;
  readonly children: TestNode[] = [];
  readonly position = new Vec3();
  readonly quaternion = new Quat();
  readonly scale = new Vec3(1, 1, 1);
  visible = true;
  userData: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  geometry: any; material: any;
  readonly rotation = new Vec3();
  readonly matrixWorld = new Mat4();
  isMesh = true;
  // A test passes what the three constructor took (geometry, material): kept as plain fields, nothing reads them.
  constructor(geometry?: unknown, material?: unknown) { this.geometry = geometry; this.material = material; }
  updateMatrixWorld(_force?: boolean): void { /* no matrices: a node is a name, a tree and a place */ }
  updateWorldMatrix(_up?: boolean, _down?: boolean): void { /* none */ }
  removeFromParent(): this { this.parent?.remove(this); return this; }
  clear(): this { for (const c of [...this.children]) this.remove(c); return this; }
  clone(_recursive?: boolean): TestNode { const n = new TestNode(this.geometry, this.material); n.name = this.name; n.visible = this.visible; n.position.copy(this.position); n.userData = { ...this.userData }; return n; }
  getWorldPosition(target: Vec3): Vec3 { return target.copy(this.position); }
  add(...nodes: TestNode[]): this {
    for (const n of nodes) { n.parent?.remove(n); n.parent = this; this.children.push(n); }
    return this;
  }
  remove(...nodes: TestNode[]): this {
    for (const n of nodes) { const i = this.children.indexOf(n); if (i >= 0) { this.children.splice(i, 1); n.parent = null; } }
    return this;
  }
  traverse(visit: (n: TestNode) => void): void {
    visit(this);
    for (const c of this.children) c.traverse(visit);
  }
  getObjectByName(name: string): TestNode | undefined {
    if (this.name === name) return this;
    for (const c of this.children) { const f = c.getObjectByName(name); if (f) return f; }
    return undefined;
  }
}

export class TestCamera extends TestNode {
  fov: number; aspect: number; near: number; far: number;
  readonly record = new CameraRecord();
  readonly matrixWorld = new Mat4();
  readonly matrixWorldInverse = new Mat4();
  readonly projectionMatrix = new Mat4();
  readonly projectionMatrixInverse = new Mat4();
  constructor(fov = 50, aspect = 1, near = 0.1, far = 2000) {
    super();
    this.fov = fov; this.aspect = aspect; this.near = near; this.far = far;
    this.userData['acMirrorX'] = true; // the record's projection already carries the CORE.18 mirror: mirrorCameraX must not apply it twice
  }
  /** Aim at a point (three's lookAt for a camera: the camera looks down its -Z). */
  lookAt(x: number | { x: number; y: number; z: number }, y?: number, z?: number): this {
    const t = typeof x === 'number' ? { x, y: y!, z: z! } : x;
    const m = new Mat4().lookAt(this.position, t, { x: 0, y: 1, z: 0 });
    m.decompose(new Vec3(), this.quaternion, new Vec3());
    return this;
  }
  /** Publish the pose and lens into the record and copy its matrices. */
  updateMatrixWorld(_force?: boolean): void {
    const r = this.record;
    r.setLens(this.fov, this.aspect, this.near, this.far);
    r.setPose(this.position.x, this.position.y, this.position.z, this.quaternion.x, this.quaternion.y, this.quaternion.z, this.quaternion.w);
    r.update();
    this.matrixWorld.fromArray(r.world);
    this.matrixWorldInverse.fromArray(r.view);
    this.projectionMatrix.fromArray(r.projection);
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  }
  updateProjectionMatrix(): void { this.updateMatrixWorld(); }
}

const looseStore = new ObjectRecordStore();
let nextLoose = 1;
/** A script anchor for a test: a fresh `ObjectRecord`. */
export function looseAnchor(): ObjectRecord {
  const r = looseStore.acquire(nextLoose++);
  r.geometry = true; // a built object: the script player's emitters ride only a record whose model is built (isRecordAnchor)
  return r;
}

const anchors = new WeakMap<object, ObjectRecord>();
/** The script anchor of a test's stand-in node: one record per node (made on first ask). */
export function scriptAnchor(node: object): ObjectRecord {
  let rec = anchors.get(node);
  if (rec === undefined) { rec = looseAnchor(); anchors.set(node, rec); }
  return rec;
}

/** An inert geometry stand-in: a test that built a three geometry only to hand a node something to hold passes any arguments and reads nothing back. */
export class TestGeometry {
  constructor(..._ignored: unknown[]) { /* inert */ }
  setAttribute(..._a: unknown[]): this { return this; }
  setIndex(..._a: unknown[]): this { return this; }
  dispose(): void { /* inert */ }
}
/** An inert material stand-in (same rule as TestGeometry), with the few fields tests set on one. */
export class TestMaterial {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any;
  name = '';
  visible = true;
  transparent = false;
  opacity = 1;
  side = 0;
  userData: Record<string, unknown> = {};
  constructor(params?: Record<string, unknown>) { if (params) Object.assign(this, params); }
  dispose(): void { /* inert */ }
}
export const FrontSide = 0, BackSide = 1, DoubleSide = 2;
/** A colour stand-in: linear r, g, b with the setters tests used; no colour management (the hex is taken as the raw 0xRRGGBB bytes / 255). */
export class TestColor {
  r = 1; g = 1; b = 1;
  constructor(r: number | string = 1, g?: number, b?: number) {
    if (g === undefined) this.setHex(typeof r === 'number' ? r : 0xffffff); else { this.r = r as number; this.g = g; this.b = b ?? 0; }
  }
  setHex(hex: number): this { this.r = ((hex >> 16) & 255) / 255; this.g = ((hex >> 8) & 255) / 255; this.b = (hex & 255) / 255; return this; }
  getHex(): number { return (Math.round(this.r * 255) << 16) | (Math.round(this.g * 255) << 8) | Math.round(this.b * 255); }
  set(c: number | TestColor): this { return typeof c === 'number' ? this.setHex(c) : this.copy(c); }
  setRGB(r: number, g: number, b: number): this { this.r = r; this.g = g; this.b = b; return this; }
  copy(c: { r: number; g: number; b: number }): this { this.r = c.r; this.g = c.g; this.b = c.b; return this; }
  clone(): TestColor { return new TestColor(this.r, this.g, this.b); }
  multiplyScalar(s: number): this { this.r *= s; this.g *= s; this.b *= s; return this; }
  lerp(c: { r: number; g: number; b: number }, t: number): this { this.r += (c.r - this.r) * t; this.g += (c.g - this.g) * t; this.b += (c.b - this.b) * t; return this; }
  getRGB(out: { r: number; g: number; b: number }, _space?: string): { r: number; g: number; b: number } { out.r = this.r; out.g = this.g; out.b = this.b; return out; }
  getHexString(): string { return this.getHex().toString(16).padStart(6, '0'); }
  equals(c: { r: number; g: number; b: number }): boolean { return c.r === this.r && c.g === this.g && c.b === this.b; }
}
/** A light stand-in: a node with the intensity / colour / distance fields tests read. */
export class TestLight extends TestNode {
  intensity: number; color: TestColor; distance = 0; decay = 2;
  constructor(color: number | TestColor = 0xffffff, intensity = 1, distance = 0) {
    super();
    this.color = typeof color === 'number' ? new TestColor(color) : color.clone();
    this.intensity = intensity; this.distance = distance;
  }
}
/** An inert texture stand-in. */
export class TestTexture {
  image: unknown; needsUpdate = false; colorSpace = '';
  constructor(image?: unknown, ..._rest: unknown[]) { this.image = image; }
  dispose(): void { /* inert */ }
}
export class Vec2 {
  constructor(public x = 0, public y = 0) {}
  set(x: number, y: number): this { this.x = x; this.y = y; return this; }
  copy(v: { x: number; y: number }): this { this.x = v.x; this.y = v.y; return this; }
  clone(): Vec2 { return new Vec2(this.x, this.y); }
  length(): number { return Math.hypot(this.x, this.y); }
}
export class Vec4 {
  constructor(public x = 0, public y = 0, public z = 0, public w = 0) {}
  set(x: number, y: number, z: number, w: number): this { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
  copy(v: { x: number; y: number; z: number; w: number }): this { this.x = v.x; this.y = v.y; this.z = v.z; this.w = v.w; return this; }
  clone(): Vec4 { return new Vec4(this.x, this.y, this.z, this.w); }
  applyMatrix4(m: { readonly elements: ArrayLike<number> }): this {
    const x = this.x, y = this.y, z = this.z, w = this.w, e = m.elements;
    this.x = e[0]! * x + e[4]! * y + e[8]! * z + e[12]! * w; this.y = e[1]! * x + e[5]! * y + e[9]! * z + e[13]! * w;
    this.z = e[2]! * x + e[6]! * y + e[10]! * z + e[14]! * w; this.w = e[3]! * x + e[7]! * y + e[11]! * z + e[15]! * w;
    return this;
  }
}
export { Mat4, Quat, Vec3 };
export const radToDeg = (r: number): number => r * 180 / Math.PI;
/** The structural pick ray (`PickRaycaster`): an origin, a direction, near and far (three's defaults). No intersection testing: that is acgl2's pick. */
export class TestRaycaster {
  readonly ray: { origin: Vec3; direction: Vec3 };
  near = 0; far = Infinity;
  constructor(origin: Vec3 = new Vec3(), direction: Vec3 = new Vec3(0, 0, -1), near = 0, far = Infinity) {
    this.ray = { origin, direction }; this.near = near; this.far = far;
  }
}
export const SRGBColorSpace = 'srgb', AdditiveBlending = 2, RGBAFormat = 1023, RepeatWrapping = 1000;

import { createSkyAnchor, skyAnchorInfo } from '../../packages/renderer/src/effects/SkyAnchors.js';
/** A sky Setup anchor as SkyboxRenderer makes one (C14z: a record with a sky side record), with the carrier's `props`. `leave(anchor)` is the group being rebuilt. */
export function skyAnchor(props = 0, over: { weather?: boolean } = {}): ObjectRecord {
  return createSkyAnchor({ props, weather: over.weather ?? (props & 12) !== 0, frame: { local: new Vec3(), cell: new Vec3() }, pass: 'before' as never, position: { x: 0, y: 0, z: 0 }, alive: true });
}
export function leaveSky(anchor: ObjectRecord): void { const i = skyAnchorInfo(anchor); if (i) i.alive = false; }

const partLinks = new WeakMap<object, ObjectRecord>();
/** TEST FIXTURE: the old production link between a node and its record (PartRecordLink, deleted in C14z: nothing in production linked a node any more). */
export function linkPartRecord(node: object, rec: ObjectRecord): void { partLinks.set(node, rec); }
export function unlinkPartRecord(node: object): void { partLinks.delete(node); }
export function linkedRecord(node: object): ObjectRecord | undefined { return partLinks.get(node); }

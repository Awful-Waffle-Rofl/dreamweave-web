/**
 * DreamWeave perf (anim fast, `?animfast=`, dreamweave/perf/animFast.ts): the animation update with the switch on gives the same matrices,
 * local transforms, body state and call arguments as with it off, bit for bit.
 *
 * What changes with the switch: `applyPartTransforms` and `ServerObjectManager.syncBodyToMesh` write a node's quaternion without three's
 * quaternion -> Euler sync (so the node's `.rotation` goes stale), and `updateAnimations` reuses its stepped set, motion frame and step info.
 *
 *  - Twin worlds on the real dat: the same eight creatures (the four ml-fight-replay Setups, half of them running so the physics step, the
 *    sequence offset and the draw lag all run) are built twice and driven with the same seeded frame times and body rotations, A with the
 *    switch off, B with it on. The drive includes seeded body turns (with a tilt), grounded UpdatePositions (the interpolation path, which
 *    replaces the sequence offset's orientation), a hitch, a no-cell stretch, and a seeded non-zero sequence velocity and omega (the
 *    harness's own cycles carry none). After every frame each node's position, quaternion, local and world matrix, and each body's
 *    position and orientation, must be identical (Object.is), and the two seams the scratch reuse feeds (AnimatedEntity.update's motion
 *    record, RemotePhysicsObject.update's offset and {steps, phase, epoch}) are logged per call and must agree call for call. The
 *    comparison itself is proven able to see a one-ulp difference; the hand-run mutants are listed in the PR.
 *  - applyPartTransforms alone (no dats): random frames posed both ways give identical nodes.
 *  - The Euler is not read: every `.rotation` line in packages/renderer/src and tools/ is listed with why it is not on a node the animation
 *    update poses (the only server-object-adjacent one, main.ts's playerModel, is the local player's own group, which syncBodyToMesh never
 *    touches: the local player has no physics body there). A new or reworded `.rotation` line fails the scan until it is looked at.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { RemoteSequenceTable } from '../packages/renderer/src/world/RemoteSequenceTable.js';
import { applyPartTransforms } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { animFastOn, animFastStats, setAnimFastOverride } from '../packages/renderer/src/dreamweave/perf/animFast.js';
import { setCreatureWalkOverride } from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The four Setups of the ml-fight-replay pack, with one of their wcids' ObjDesc (local ace_world rows; tools/bench-creature-walk.ts). */
const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, sub: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]], scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, sub: [[67115279, 72, 128], [67115279, 200, 56]], scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, sub: [[67111922, 96, 16]], scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, sub: [[67116470, 0, 8], [67114021, 8, 0], [67116470, 8, 128], [67116470, 136, 112]], scale: 1.1, state: 1032 },
] as const;

const READY = 3;
const RUN_FORWARD = 0x44000007;

function world(portal: DatDatabase): { som: ServerObjectManager; scene: THREE.Scene } {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const model = new ModelRenderer(portal, mf);
  const smr = new SetupModelRenderer(portal, model);
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager(smr, new AppearanceManager(portal), scene);
  som.setPortalDb(portal);
  return { som, scene };
}

function create(som: ServerObjectManager, c: (typeof CREATURES)[number], guid: number, forward: number): THREE.Object3D {
  const o = som.createObject({
    guid, name: `creature_${guid}`, pluralName: '', weenieClassId: 1, itemType: 16,
    position: { landblock: 0x15b3002e, x: 131.68, y: 128.4, z: 20.6, rw: 0.86, rx: 0, ry: 0, rz: 0.51 },
    setupId: c.setup, peTableId: 0, motionTableId: c.mtable, iconId: 0, physicsState: c.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: c.palette,
    subPalettes: c.sub.map(([paletteId, offset, length]) => ({ paletteId, offset, length })), textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0, soundTableId: 0, objScale: c.scale, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: forward, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as never);
  expect(o?.mesh, `setup 0x${c.setup.toString(16)} built`).toBeTruthy();
  return o!.mesh!;
}

/** Seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function nodes(root: THREE.Object3D): THREE.Object3D[] { const out: THREE.Object3D[] = []; root.traverse((o) => out.push(o)); return out; }

/** The first difference between two same-shaped subtrees (position, quaternion, scale, local and world matrices, bit for bit), or null. */
export function firstNodeDifference(a: THREE.Object3D, b: THREE.Object3D): string | null {
  const na = nodes(a), nb = nodes(b);
  if (na.length !== nb.length) return `node count ${na.length} vs ${nb.length}`;
  for (let i = 0; i < na.length; i++) {
    const x = na[i], y = nb[i];
    if (x.name !== y.name) return `node ${i} name ${x.name} vs ${y.name}`;
    const xs = [x.position.x, x.position.y, x.position.z, x.quaternion.x, x.quaternion.y, x.quaternion.z, x.quaternion.w, x.scale.x, x.scale.y, x.scale.z, ...x.matrix.elements, ...x.matrixWorld.elements];
    const ys = [y.position.x, y.position.y, y.position.z, y.quaternion.x, y.quaternion.y, y.quaternion.z, y.quaternion.w, y.scale.x, y.scale.y, y.scale.z, ...y.matrix.elements, ...y.matrixWorld.elements];
    for (let k = 0; k < xs.length; k++) if (!Object.is(xs[k], ys[k])) return `node ${i} (${x.name}) value ${k}: ${xs[k]} vs ${ys[k]}`;
  }
  return null;
}

describe('the comparison can see a one-ulp difference', () => {
  it('firstNodeDifference reports a quaternion component nudged by one ulp, and a matrix element', () => {
    const mk = (): THREE.Group => { const g = new THREE.Group(); const c = new THREE.Group(); c.name = 'part_0'; c.quaternion.set(0.1, 0.2, 0.3, 0.9); g.add(c); g.updateMatrixWorld(true); return g; };
    const a = mk(), b = mk();
    expect(firstNodeDifference(a, b)).toBeNull();
    const q = b.children[0].quaternion as unknown as { _w: number };
    q._w = q._w + Number.EPSILON; // 1 ulp at 0.9
    expect(firstNodeDifference(a, b)).toMatch(/part_0/);
    const c = mk();
    c.children[0].matrixWorld.elements[5] += 1e-16;
    expect(firstNodeDifference(a, c)).toMatch(/part_0/);
  });
});

describe('applyPartTransforms: the quiet write poses nodes exactly as the stock write does', () => {
  afterEach(() => { setAnimFastOverride(null); });
  it('random frames (the same sequence both ways): identical positions, quaternions and matrices; only the Euler is left stale', () => {
    const r = rng(20261208);
    const build = (): THREE.Group => { const g = new THREE.Group(); for (let i = 0; i < 24; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); } return g; };
    const A = build(), B = build();
    const partsA = A.children as THREE.Object3D[], partsB = B.children as THREE.Object3D[];
    let staleEuler = 0;
    for (let f = 0; f < 200; f++) {
      const frames = partsA.map(() => {
        const q = new THREE.Quaternion(r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5).normalize();
        return { origin: { x: r() * 4 - 2, y: r() * 4 - 2, z: r() * 4 - 2 }, orientation: { w: q.w, x: q.x, y: q.y, z: q.z } };
      });
      setAnimFastOverride(false); applyPartTransforms(partsA, frames);
      animFastStats.posed = 0;
      setAnimFastOverride(true); applyPartTransforms(partsB, frames);
      expect(animFastStats.posed).toBe(frames.length);
      A.updateMatrixWorld(true); B.updateMatrixWorld(true);
      expect(firstNodeDifference(A, B), `frame ${f}`).toBeNull();
      for (let i = 0; i < partsA.length; i++) if (!partsB[i].rotation.equals(partsA[i].rotation)) staleEuler++;
    }
    // The trade, stated: the quiet write leaves `.rotation` behind (so nothing may read it: see the scan below).
    expect(staleEuler).toBeGreaterThan(0);
  });
  it('a hole or a null frame in the arrays is skipped the same way, and the switch off counts nothing', () => {
    const parts = [new THREE.Group(), null, new THREE.Group()];
    const frames = [{ origin: { x: 1, y: 2, z: 3 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, { origin: { x: 1, y: 2, z: 3 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, undefined as never];
    setAnimFastOverride(true); animFastStats.posed = 0; applyPartTransforms(parts, frames);
    expect(animFastStats.posed).toBe(1);
    setAnimFastOverride(false); animFastStats.posed = 0; applyPartTransforms(parts, frames);
    expect(animFastStats.posed).toBe(0);
  });
});

describe('nothing reads the Euler of a node the animation update poses', () => {
  /**
   * Every `.rotation` property use (a source line, trimmed, comments excluded) under packages/renderer/src and tools/, per file, with why
   * it is not on a node `applyPartTransforms` / `syncBodyToMesh` poses. Keyed on the line text, so a swapped or reworded line fails with
   * the line printed instead of passing on an unchanged count. tests/ is not scanned: it builds its own synthetic nodes, and a test that
   * reads a posed node's Euler fails for itself.
   */
  const KNOWN: Record<string, { why: string; lines: string[] }> = {
    "packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.ts": {
      why: "a marker mesh the overlay builds",
      lines: [
        "m.rotation.x = -Math.PI / 2; // flat on the ground",
      ],
    },
    "packages/renderer/src/dreamweave/dungeon3d/Dungeon3DView.ts": {
      why: "the 3D view's own player marker",
      lines: [
        "this.player.rotation.y = -headingRad;",
      ],
    },
    "packages/renderer/src/dreamweave/frontdoor/preview/kit.ts": {
      why: "the front-door preview holder",
      lines: [
        "this.holder.rotation.set(0, (this.heading * Math.PI) / 180, 0);",
      ],
    },
    "packages/renderer/src/dreamweave/perf/objectBatch/eligibility.ts": {
      why: "a Texture.rotation (UV transform), not an Object3D",
      lines: [
        "if (tex.channel !== 0 || tex.offset.x !== 0 || tex.offset.y !== 0 || tex.repeat.x !== 1 || tex.repeat.y !== 1 || tex.rotation !== 0",
      ],
    },
    "packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.ts": {
      why: "a quest marker mesh",
      lines: [
        "m.inner.rotation.y = face;",
      ],
    },
    "packages/renderer/src/effects/SkyboxRenderer.ts": {
      why: "sky meshes",
      lines: [
        "mesh.rotation.set(0, rotate * Math.PI / 180, 0);",
        "mesh.rotation.set(0, 0, angle * Math.PI / 180);",
      ],
    },
    "packages/renderer/src/main.ts": {
      why: "playerModel.rotation.y: the local player's own group, whose body is null, so syncBodyToMesh never writes its quaternion (its parts ARE posed quietly: nothing reads their Euler)",
      lines: [
        "playerModel.rotation.y = cameraController.playerYaw + Math.PI; // face player's direction, not camera",
      ],
    },
    "packages/renderer/src/scene/CameraController.ts": {
      why: "the camera",
      lines: [
        "this.camera.rotation.set(this.appliedViewPitch, this.yaw, 0, 'YXZ');",
      ],
    },
    "packages/renderer/src/scene/RendererWarmup.ts": {
      why: "the warm-up camera",
      lines: [
        "if (i < WARM_HEADINGS) cam.rotation.set(0, (i / WARM_HEADINGS) * Math.PI * 2, 0, 'YXZ');",
        "else cam.rotation.set(WARM_DOWN_PITCH, 0, 0, 'YXZ');",
      ],
    },
    "packages/renderer/src/terrain/TerrainRenderer.ts": {
      why: "a terrain alpha match record's rotation field, not an Object3D",
      lines: [
        "alphaResult.rotation, splitNWtoSE,",
        "bucket, cx, cz, CELL_SIZE, hSW, hSE, hNW, hNE, match.rotation, splitNWtoSE,",
      ],
    },
    "packages/renderer/src/ui/BarberPanel.ts": {
      why: "the barber preview's model group, written, never read",
      lines: [
        "built.rotation.set(0, headingToModelYaw(m.view.heading), 0);",
      ],
    },
    "packages/renderer/src/ui/GameUI.ts": {
      why: "examine / paperdoll figure clones and their own model groups: written, never read. A clone() copies the quaternion through its onChange, so the clone's Euler starts in sync; its parts are then posed quietly like any other applyPartTransforms caller",
      lines: [
        "model.rotation.set(0, headingToModelYaw(EXAMINE_HEADING_DEG), 0);",
        "model.rotation.set(0, cam.yaw, 0);",
        "clone.rotation.set(0, paperdollFigureRotationY(), 0);",
      ],
    },
    "packages/renderer/src/ui/goarrow/ArrowHud.ts": {
      why: "a 2D canvas particle field",
      lines: [
        "ctx.rotate(p.rotation);",
      ],
    },
    "packages/renderer/src/ui/maps/UbMaps.ts": {
      why: "the map widget's own number",
      lines: [
        "this.rotation = 0;",
        "return [this.map ? this.landblock : 0, this.manual, this.follow, this.showAll, this.drawZ.toFixed(1), this.scale.toFixed(2), this.rotation.toFixed(1),",
        "this.drag = { x: e.clientX, y: e.clientY, ox: this.offsetX, oy: this.offsetY, rot: this.rotation, rotate: e.shiftKey };",
        "this.rotation = d.rot + (d.x - clientX + d.y - clientY);",
        "const r = (this.rotation * Math.PI) / 180;",
        "if (following) this.rotation = me.heading;",
        "const r = (this.rotation * Math.PI) / 180;",
        "const rad = (this.rotation * Math.PI) / 180;",
        "const r = ((-this.rotation) * Math.PI) / 180;",
      ],
    },
    "tools/lib/material-audit-lib.ts": {
      why: "a Texture.rotation, not an Object3D",
      lines: [
        ": 'o' + round([t.offset.x, t.offset.y, t.repeat.x, t.repeat.y, t.rotation, t.center.x, t.center.y]);",
      ],
    },
    "tools/perf2-probe.ts": {
      why: "the camera",
      lines: [
        "camYaw: cam ? Math.round(cam.rotation.y * 1000) / 1000 : null,",
      ],
    },
  };

  /** The trimmed lines of a source text that use the `.rotation` property, comment lines excluded. */
  function rotationLines(text: string): string[] {
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      if (/\.rotation\b/.test(line)) out.push(t);
    }
    return out;
  }
  function walk(dir: string, out: string[]): void {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (e !== 'node_modules' && e !== 'archive') walk(p, out); } else if (p.endsWith('.ts')) out.push(p);
    }
  }

  it('the scan lists a use, ignores a comment, and a swapped line in a known file would fail', () => {
    expect(rotationLines('const e = part.rotation.x;\n// part.rotation.y\n * obj.rotation\n  m.rotation = 1;')).toEqual(['const e = part.rotation.x;', 'm.rotation = 1;']);
    const known = KNOWN['packages/renderer/src/ui/GameUI.ts'].lines;
    const swapped = [...known.slice(0, 2), 'so.mesh.rotation.y;'];
    expect(swapped).not.toEqual(known);
    expect(rotationLines(swapped.join('\n'))).toEqual(swapped);
  });

  it('every `.rotation` use in packages/renderer/src and tools is a known one, not on a node the animation update poses', () => {
    const found: Record<string, string[]> = {};
    for (const rootDir of ['packages/renderer/src', 'tools']) {
      const files: string[] = []; walk(join(REPO, rootDir), files);
      for (const f of files) { const l = rotationLines(readFileSync(f, 'utf8')); if (l.length > 0) found[relative(REPO, f).split('\\').join('/')] = l; }
    }
    expect(found, 'a new or changed `.rotation` use: check it is not on a node applyPartTransforms / syncBodyToMesh poses (their Euler is stale with ?animfast=), then list its line in KNOWN').toEqual(Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, v.lines])));
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('anim fast on the real dat: twin worlds', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setElidePartsOverride(true); });
  const realPhysics = RemoteSequenceTable.prototype.physics;
  afterEach(() => { setAnimFastOverride(null); setCreatureWalkOverride(null); RemoteSequenceTable.prototype.physics = realPhysics; });

  /**
   * The ml-fight idle and run cycles carry no sequence velocity or omega in this harness (every call reads zero), so the scratch record's
   * velocity / omega fields would go unchecked. The sequence's physics() is replaced, in both worlds alike, with a seeded non-zero pair
   * that changes on each call of each table (fresh objects, as the real one returns clones).
   */
  function injectSequencePhysics(): void {
    const calls = new WeakMap<object, number>();
    RemoteSequenceTable.prototype.physics = function (this: RemoteSequenceTable) {
      const c = (calls.get(this) ?? 0) + 1; calls.set(this, c);
      return { velocity: { x: 0.04 * (c % 7), y: 0.3 + 0.01 * (c % 11), z: 0 }, omega: { x: 0, y: 0, z: 0.03 * (1 + (c % 5)) } };
    };
  }

  /** A number as an exact string (-0 apart from 0), for the call logs. */
  const fx = (x: number | null | undefined): string => (x === null || x === undefined ? 'null' : Object.is(x, -0) ? '-0' : String(x));
  const fv = (v: { x: number; y: number; z: number }): string => `${fx(v.x)},${fx(v.y)},${fx(v.z)}`;
  const fq = (q: { w: number; x: number; y: number; z: number }): string => `${fx(q.w)},${fx(q.x)},${fx(q.y)},${fx(q.z)}`;
  type AnimLike = { update(dt: number, motion?: { frame: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } }; velocity: { x: number; y: number; z: number }; omega: { x: number; y: number; z: number } }): void };

  /**
   * Record every call at the two seams the scratch reuse feeds: `AnimatedEntity.update(dt, motion)` (the motion record as it arrives: frame
   * origin and orientation, velocity, omega) and `RemotePhysicsObject.update(dt, offset, env, now, step)` (the offset and the step info
   * {steps, phase, epoch}), as exact number strings, so the two worlds' logs can be compared call for call.
   */
  function spy(w: { som: ServerObjectManager }, guids: number[], log: string[], tally: { nonZeroVelocity: number; nonZeroOmega: number; epochs: Set<number>; steps: number }): void {
    const animated = (w.som as unknown as { animatedObjects: Map<number, AnimLike> }).animatedObjects;
    for (const g of guids) {
      const body = w.som.getObject(g)!.physics!;
      const bu = body.update.bind(body);
      (body as { update: unknown }).update = (dt: number, off: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } } | null, env: never, now: number, step?: { steps: number; phase: number | null; epoch?: number }) => {
        log.push(`P${g} dt=${fx(dt)} off=${off ? `${fv(off.origin)}|${fq(off.orientation)}` : 'null'} step=${step ? `${step.steps}/${fx(step.phase)}/${step.epoch}` : 'none'}`);
        if (step) { tally.steps += step.steps; if (step.epoch !== undefined) tally.epochs.add(step.epoch); }
        return bu(dt, off as never, env, now, step as never);
      };
      const an = animated.get(g)!;
      const au = an.update.bind(an);
      an.update = (dt, motion) => {
        log.push(`M${g} dt=${fx(dt)} ${motion ? `fo=${fv(motion.frame.origin)} fq=${fq(motion.frame.orientation)} v=${fv(motion.velocity)} w=${fv(motion.omega)}` : 'none'}`);
        if (motion) { if (motion.velocity.x || motion.velocity.y || motion.velocity.z) tally.nonZeroVelocity++; if (motion.omega.x || motion.omega.y || motion.omega.z) tally.nonZeroOmega++; }
        au(dt, motion);
      };
    }
  }

  it('eight creatures (half running) over 400 frames of seeded dt, body turns and grounded position updates: every node, body and call log identical to the switch-off twin', () => {
    setCreatureWalkOverride(true);
    injectSequencePhysics();
    const A = world(portal), B = world(portal);
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [];
    const guids: number[] = [];
    for (let i = 0; i < 8; i++) {
      const c = CREATURES[i % CREATURES.length];
      const guid = 0x80004000 + i;
      const fwd = i % 2 === 0 ? READY : RUN_FORWARD;
      guids.push(guid);
      rootsA.push(create(A.som, c, guid, fwd));
      rootsB.push(create(B.som, c, guid, fwd));
    }
    const logA: string[] = [], logB: string[] = [];
    const tallyA = { nonZeroVelocity: 0, nonZeroOmega: 0, epochs: new Set<number>(), steps: 0 }, tallyB = { nonZeroVelocity: 0, nonZeroOmega: 0, epochs: new Set<number>(), steps: 0 };
    spy(A, guids, logA, tallyA); spy(B, guids, logB, tallyB);
    const r = rng(7);
    let rootWrites = 0, moved = 0, positionUpdates = 0;
    const start = guids.map((g) => ({ ...A.som.getObject(g)!.physics!.pos }));
    for (let f = 0; f < 400; f++) {
      // The same seeded frame time, body turn and position update for both worlds (drawn once, before either runs).
      const dt = f === 150 ? 0.3 : 1 / 120 + r() * (1 / 20);
      const turn = f % 5 === 2 ? { a: r() * 6.283, tilt: (r() - 0.5) * 0.4 } : null;
      // A grounded UpdatePosition every 7th frame: a short hop and a new heading, which the interpolation manager walks toward (its
      // adjustOffset REPLACES the offset's orientation, the case the motion scratch's frame must not carry into the next object).
      const hop = f % 7 === 3 ? guids.map(() => ({ dx: (r() - 0.5) * 6, dy: (r() - 0.5) * 6, yaw: r() * 6.283 })) : null;
      for (const [w, fast] of [[A, false], [B, true]] as const) {
        setAnimFastOverride(fast);
        // Frames 120-199: one creature has no cell, so the first loop skips it and the catch-all loop advances its sequence (unless a stale
        // `stepped` set from an earlier frame still lists it: the case the per-frame clear is for).
        w.som.getObject(guids[1])!.physics!.inCell = !(f >= 120 && f < 200);
        if (turn) {
          for (const g of guids) {
            const body = w.som.getObject(g)!.physics!;
            const h = turn.a / 2, t = turn.tilt / 2;
            // a yaw about +z with a small tilt about +x (AC axes), normalised: not a pure yaw, so the Euler extraction has work to do
            const qz = { w: Math.cos(h), x: 0, y: 0, z: Math.sin(h) }, qx = { w: Math.cos(t), x: Math.sin(t), y: 0, z: 0 };
            const q = { w: qz.w * qx.w, x: qz.w * qx.x, y: qz.x * qx.w + qz.y * qx.z, z: qz.z * qx.w };
            const n = Math.hypot(q.w, q.x, q.y, q.z);
            body.orient = { w: q.w / n, x: q.x / n, y: q.y / n, z: q.z / n };
          }
          if (w === A) rootWrites++;
        }
        if (hop) {
          for (const [k, g] of guids.entries()) {
            const h = hop[k].yaw / 2;
            w.som.updatePosition({
              guid: g, flags: 0x4, landblock: 0x15b3002e, x: 131.68 + hop[k].dx, y: 128.4 + hop[k].dy, z: 20.6,
              rw: Math.cos(h), rx: 0, ry: 0, rz: Math.sin(h),
              instanceSequence: 1, positionSequence: 10 + f, teleportSequence: 1, forcePositionSequence: 1,
            } as never);
          }
          if (w === A) positionUpdates++;
        }
        w.som.updateAnimations(dt);
      }
      A.scene.updateMatrixWorld(); B.scene.updateMatrixWorld();
      // The call logs so far agree entry for entry (the first difference is named, not the whole log).
      expect(logB.length, `frame ${f}: call count`).toBe(logA.length);
      for (let k = Math.max(0, logA.length - 64); k < logA.length; k++) if (logA[k] !== logB[k]) expect(logB[k], `frame ${f} call ${k}`).toBe(logA[k]);
      for (let i = 0; i < guids.length; i++) {
        const oa = A.som.getObject(guids[i])!, ob = B.som.getObject(guids[i])!;
        const pa = oa.physics!, pb = ob.physics!;
        for (const [k, x, y] of [
          ['pos.x', pa.pos.x, pb.pos.x], ['pos.y', pa.pos.y, pb.pos.y], ['pos.z', pa.pos.z, pb.pos.z],
          ['orient.w', pa.orient.w, pb.orient.w], ['orient.x', pa.orient.x, pb.orient.x], ['orient.y', pa.orient.y, pb.orient.y], ['orient.z', pa.orient.z, pb.orient.z],
          ['worldX', oa.worldX, ob.worldX], ['worldY', oa.worldY, ob.worldY], ['worldZ', oa.worldZ, ob.worldZ],
        ] as const) expect(Object.is(x, y), `frame ${f} object ${i} body ${k}: ${x} vs ${y}`).toBe(true);
        expect(firstNodeDifference(rootsA[i], rootsB[i]), `frame ${f} object ${i}`).toBeNull();
      }
    }
    expect(logB).toEqual(logA);
    for (const [i, g] of guids.entries()) { const p = B.som.getObject(g)!.physics!.pos; moved += Math.hypot(p.x - start[i].x, p.y - start[i].y); }
    // Not vacuous: the bodies were turned, hopped (interpolation ran) and the runners ran; the logs saw steps, more than one node epoch,
    // and a non-zero sequence velocity and omega arriving through the scratch record; the fast path really ran in B only.
    expect(rootWrites).toBeGreaterThan(50);
    expect(positionUpdates).toBeGreaterThan(40);
    expect(moved).toBeGreaterThan(5);
    expect(logA.length).toBeGreaterThan(8 * 400);
    expect(tallyB.steps).toBeGreaterThan(100);
    expect(tallyB.epochs.size).toBeGreaterThan(1);
    expect(tallyB.nonZeroVelocity, 'a non-zero sequence velocity reached an anim.update').toBeGreaterThan(0);
    expect(tallyB.nonZeroOmega, 'a non-zero sequence omega reached an anim.update').toBeGreaterThan(0);
    const parts = rootsB[0].children.filter((p) => /^part_/.test(p.name));
    const before = parts.map((p) => p.quaternion.clone());
    setAnimFastOverride(true); animFastStats.posed = 0;
    B.som.updateAnimations(0.2);
    expect(animFastStats.posed).toBeGreaterThan(8 * 10);
    expect(parts.some((p, i) => !p.quaternion.equals(before[i])), 'some part turned').toBe(true);
    setAnimFastOverride(false); animFastStats.posed = 0;
    A.som.updateAnimations(0.2);
    expect(animFastStats.posed).toBe(0);
    expect(animFastOn()).toBe(false);
  });
});

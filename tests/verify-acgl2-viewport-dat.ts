/**
 * The portal-space tunnel on acgl2's second viewport against the three.js tunnel, on the real dats (skips without them): the DidMapper's Setup and
 * Animation, and the part matrices of the tunnel object at fixed times, where the three side is `SetupModelRenderer.createSetupMesh` with
 * `applyPartTransforms` of the Animation's frame (what `PortalSpaceRenderer` does each render) and the acgl2 side is the part rows the viewport wrote
 * for the same clock reading.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats, type PortalTunnel } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import type { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { applyPartTransforms, collectPartObjects } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { PORTAL_ANIMATION_ID, PORTAL_SETUP_ID, portalAnimFrame as threeFrame } from '../packages/renderer/src/effects/PortalSpaceRenderer.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const TARGET = { framebuffer: null, width: 1280, height: 720 };
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

describe.skipIf(!HAS_DATS)('acgl2 portal tunnel vs the three.js tunnel (real dats)', () => {
  let a: Acgl2;
  let fake: ReturnType<typeof createFakeGl>;
  let tunnel: PortalTunnel;
  let group: THREE.Object3D;
  let anim: Animation;

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats);
    tunnel = a.createPortalTunnel({ x: 0, y: 0, width: 1280, height: 720 });
    const renderer = new SetupModelRenderer(portalDb, { createMesh: () => new THREE.Group() } as unknown as ModelRenderer);
    group = renderer.createSetupMesh(PORTAL_SETUP_ID)!;
    anim = new Animation(new DatReader(portalDb.getFileData(PORTAL_ANIMATION_ID)!));
  });

  it('the DidMapper names the shipped Setup and Animation, and the tunnel built from them', () => {
    expect(tunnel.dids).toEqual({ setup: 0x02000306, animation: 0x030005ac });
    expect(tunnel.ready).toBe(true);
    expect(anim.partFrames.length).toBe(120);
  });

  it('at fixed clock readings the part rows equal three.js\'s applyPartTransforms of the same animation frame', () => {
    const parts = collectPartObjects(group);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    const h = tunnel.objectHandle;
    const rec = tunnel.viewport.objects.recOf(h)!;
    const rows = { first: 0, count: 0 };
    expect(a.world!.dyn!.rowsOf(h, rows)).toBe(true);
    tunnel.start(0);
    for (const t of [0, 0.0249, 0.5, 1.234, 2.999, 3.1, 61.3]) {
      tunnel.render(TARGET, { nowMs: t * 1000, rollDeg: 0, viewDistanceRatio: null });
      const frame = threeFrame(t, 120);
      expect(tunnel.frameAt(t * 1000)).toBe(frame);
      applyPartTransforms(parts, anim.partFrames[frame].frames);
      group.updateMatrixWorld(true);
      const sh = a.parts!.tex.shadow;
      for (let k = 0; k < rec.parts.length; k++) {
        const e = group.getObjectByName(`part_${rec.parts[k].index}`)!.matrixWorld.elements;
        const i = rows.first + k;
        // row layout: (m00 m01 m02 tx), (m10 ...), (m20 ...): three's column-major elements e[0], e[4], e[8], e[12] ...
        const got = [sh[i * 16], sh[i * 16 + 1], sh[i * 16 + 2], sh[i * 16 + 3], sh[i * 16 + 4], sh[i * 16 + 5], sh[i * 16 + 6], sh[i * 16 + 7], sh[i * 16 + 8], sh[i * 16 + 9], sh[i * 16 + 10], sh[i * 16 + 11]];
        const want = [e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]];
        for (let c = 0; c < 12; c++) expect(Math.abs(got[c] - want[c]), `t=${t} part ${k} element ${c}`).toBeLessThan(1e-4);
      }
    }
  });

  it('dispose is terminal and frees the viewport the core made for it: the set is empty, its uniform buffer and block texture are deleted', () => {
    tunnel.render(TARGET, { nowMs: 0, rollDeg: 0, viewDistanceRatio: null, gameFovDeg: 90 }); // the viewport's FrameUbos exists
    const deletedBuf = fake.deleted('buffer').length, deletedTex = fake.deleted('texture').length;
    expect(a.viewports!.count).toBe(1);
    tunnel.dispose();
    expect(a.viewports!.count).toBe(0);
    expect(fake.deleted('buffer').length - deletedBuf).toBe(1);
    expect(fake.deleted('texture').length - deletedTex).toBe(1);
    // the tunnel's own refusal, before it would rebuild its object into the destroyed viewport's band
    expect(() => tunnel.render(TARGET, { nowMs: 0, rollDeg: 0, viewDistanceRatio: null, gameFovDeg: 90 })).toThrow(/portal tunnel disposed/);
    expect(() => tunnel.viewport.render(TARGET)).toThrow(/disposed/);
  });
});

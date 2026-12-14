/**
 * The portal-space tunnel on acgl2's second viewport, on the real dats (skips without them): the DidMapper's Setup and
 * Animation, and the part matrices of the tunnel object at fixed times: the part rows the viewport wrote for a clock reading against matrices FROZEN from the
 * three.js tunnel (`SetupModelRenderer.createSetupMesh` with `applyPartTransforms` of the Animation's frame) before it was deleted.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats, type PortalTunnel } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { PORTAL_ANIMATION_ID, portalAnimFrame as clockFrame } from '../packages/renderer/src/effects/PortalSpaceClock.js';
import { GOLDEN_PART_ROWS } from './_harness/acgl2ViewportGolden.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const TARGET = { framebuffer: null, width: 1280, height: 720 };
vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

describe.skipIf(!HAS_DATS)('acgl2 portal tunnel on the real dats', () => {
  let a: Acgl2;
  let fake: ReturnType<typeof createFakeGl>;
  let tunnel: PortalTunnel;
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
    anim = new Animation(new DatReader(portalDb.getFileData(PORTAL_ANIMATION_ID)!));
  });

  it('the DidMapper names the shipped Setup and Animation, and the tunnel built from them', () => {
    expect(tunnel.dids).toEqual({ setup: 0x02000306, animation: 0x030005ac });
    expect(tunnel.ready).toBe(true);
    expect(anim.partFrames.length).toBe(120);
  });

  it('at fixed clock readings the part rows equal the FROZEN matrices printed from the three.js tunnel (applyPartTransforms of the same animation frame)', () => {
    const h = tunnel.objectHandle;
    const rec = tunnel.viewport.objects.recOf(h)!;
    const rows = { first: 0, count: 0 };
    expect(a.world!.dyn!.rowsOf(h, rows)).toBe(true);
    expect(rec.parts.length).toBe(2);
    tunnel.start(0);
    for (const [key, want] of Object.entries(GOLDEN_PART_ROWS)) {
      const t = Number(key);
      tunnel.render(TARGET, { nowMs: t * 1000, rollDeg: 0, viewDistanceRatio: null });
      expect(tunnel.frameAt(t * 1000)).toBe(clockFrame(t, 120));
      const sh = a.parts!.tex.shadow;
      for (let k = 0; k < rec.parts.length; k++) {
        const i = rows.first + k;
        // row layout: (m00 m01 m02 tx), (m10 ...), (m20 ...)
        for (let c = 0; c < 12; c++) expect(Math.abs(sh[i * 16 + c] - want[k][c]), `t=${t} part ${k} element ${c}`).toBeLessThan(1e-4);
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

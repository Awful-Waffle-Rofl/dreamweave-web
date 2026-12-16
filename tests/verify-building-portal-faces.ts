/**
 * BLDG.portal-face-drawn-over-interior → RENDER.untextured-skipped-in-buildings-and-cells.
 *
 * The Training Academy pyramid at Holtburg West Outpost (building
 * 0x010014C3) showed a bright blue slab in its doorway: polygon 1, surface
 * 0x080006FD (solid 0xFF0000FF). Retail never draws it, and not because it
 * is a portal: D3DPolyRender::DrawMesh @ 0059d4a0 skips every mesh subset
 * whose surface is untextured (`(type & 6) == 0`) while
 * RenderDeviceD3D::ObjBuildingOrBuildingPart is set (DrawBuilding @ 0059f2a0,
 * around the building's part draw) or its bool is set (DrawEnvCell @
 * 0059f170) - skipNoTexture is 1 in acclient.exe's .data. Every drawing-BSP
 * portal face of the EoL buildings is untextured, so the building pass
 * (ModelRenderer.createMesh `buildingPass`) covers them and also the seam
 * faces (0x01002286's black 0x080000DF). Ordinary objects keep their
 * untextured surfaces; env cells skip them (the pink 0x08000B79 slabs of the
 * 0xB2AA cells).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { PlainMesh } from './_harness/plainScene.js';
import { ModelRenderer, surfaceIsTextured } from '../packages/renderer/src/models/ModelRenderer.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { Surface } from '../packages/dat-parser/src/file-types/Surface.js';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { cellGeometryGroup } from './_harness/worldGeomBoomScene.js';

describe('the building pass skips untextured surfaces; ordinary objects keep them', () => {
  it('the textured test is DrawMesh\'s (type & 6)', () => {
    const s = new Surface();
    for (const [type, textured] of [[0x1, false], [0x11, false], [0x2, true], [0x4, true], [0x10114, true]] as const) {
      s.type = type;
      expect(surfaceIsTextured(s)).toBe(textured);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('EoL buildings, objects and cells (DAT)', () => {
  let portal: DatDatabase;
  let models: ModelRenderer;
  let cells: EnvCellRenderer;
  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    const factory = new MaterialFactory(portal, new TextureManager(portal));
    models = new ModelRenderer(portal, factory);
    cells = new EnvCellRenderer(portal, openDat(DAT_PATHS.cell), factory);
  }, 240_000);




  it('the 0xB2AA cells (only untextured pink 0x08000B79 / 0x08000B7A faces) draw no structure; a dungeon cell still does', () => {
    const structural = (cellId: number): number => {
      let n = 0;
      cellGeometryGroup(cells, cellId)?.traverse((o) => { if (o instanceof PlainMesh && o.userData.cellGeometry) n++; });
      return n;
    };
    expect(cells.loadEnvCell(0xb2aa0100)!.surfaces).toEqual([0x08000b79, 0x08000b7a]);
    expect(structural(0xb2aa0100)).toBe(0);
    expect(structural(0x01030100)).toBeGreaterThan(0);
  });
});

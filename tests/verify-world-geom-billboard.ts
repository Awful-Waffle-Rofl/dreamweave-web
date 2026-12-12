/**
 * @ac/world-geom billboardRotationInto - the three.js-free billboard part rotation (degrade modes 2-5), extracted from the renderer's
 * billboardRotation (acgl2 M4 prep: the three.js renderer and acgl2 orient a billboard part from ONE copy).
 *
 * The pinned values in tests/_harness/worldGeomBillboardGoldenValues.ts were recorded from the ORIGINAL renderer billboardRotation
 * by tools/wg-billboard-golden-gen.ts at the pre-extraction commit, never by the code under test, over 7 modes (0 and 6 are not
 * degrade modes) x 6 part rotations x 63 viewers (a ring of headings and heights at two radii, the six axis directions, straight
 * above and below, at the part, and either side of the 1e-6 degenerate threshold). A SHA-256 per (mode, rotation) block, plus the
 * full text of every degenerate or boundary viewer. Each case is checked twice: through the renderer wrapper (three.js Vector3 and
 * Quaternion) and through the pure function; every component exact, `-0` kept.
 * Frames: render space (Y-up), a unit quaternion {x, y, z, w}; see packages/world-geom/src/billboard.ts.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { billboardRotation, isBillboardMode } from '../packages/renderer/src/models/DegradeLod.js';
import { billboardRotationInto } from '@ac/world-geom/billboard.js';
import * as G from './_harness/worldGeomBillboardGrids.js';
import { BILLBOARD_GOLDEN } from './_harness/worldGeomBillboardGoldenValues.js';

const viaRenderer: G.Fn = (mode, q, p, v) => {
  const out = billboardRotation(mode, new THREE.Quaternion(q.x, q.y, q.z, q.w), new THREE.Vector3(p.x, p.y, p.z), new THREE.Vector3(v.x, v.y, v.z));
  return { x: out.x, y: out.y, z: out.z, w: out.w };
};
const viaPure: G.Fn = (mode, q, p, v) => billboardRotationInto(mode, q, p, v, { x: 0, y: 0, z: 0, w: 1 });

describe('@ac/world-geom billboardRotationInto vs the pre-extraction renderer', () => {
  it('pins every (mode, rotation) block (the golden table is complete)', () => {
    const keys = G.MODES.flatMap((m) => G.ROTATIONS.map((r) => `mode${m}/${r.name}`));
    expect(Object.keys(BILLBOARD_GOLDEN).sort()).toEqual(keys.sort());
    for (const g of Object.values(BILLBOARD_GOLDEN)) expect(Object.keys(g.edge).sort()).toEqual(G.viewers().filter((v) => v.edge).map((v) => v.name).sort());
  });

  for (const [label, fn] of [['the renderer wrapper', viaRenderer], ['the pure function', viaPure]] as const) {
    describe(label, () => {
      for (const b of G.blocks(fn)) {
        it(`${b.key}: all ${b.lines.length} viewers match the old renderer exactly`, () => {
          expect(b.edgeLines).toEqual(BILLBOARD_GOLDEN[b.key].edge);
          expect(G.digest(b.lines)).toBe(BILLBOARD_GOLDEN[b.key].digest);
        });
      }
    });
  }

  it('positive controls: the grid reaches a real rotation, the degenerate copies and every mode distinctly', () => {
    const edge = (k: string): Record<string, string> => BILLBOARD_GOLDEN[k].edge;
    // identity rotation, mode 2: a viewer straight above or below leaves the frame unchanged (up x heading is zero)
    expect(edge('mode2/yaw37')['straight above 1']).toBe(G.line(2, 'yaw37', G.ROTATIONS[1].q));
    expect(edge('mode2/yaw37')['at the part']).toBe(G.line(2, 'yaw37', G.ROTATIONS[1].q));
    // a viewer along the axis (mode 3 about X, identity rotation, viewer on the X axis) leaves it alone; off the axis it does not
    expect(edge('mode3/identity')['axis +x']).toBe('3|identity|0|0|0|1');
    expect(edge('mode3/identity')['axis +y']).not.toBe('3|identity|0|0|0|1');
    // the 1e-6 threshold: 9.9e-7 is a copy, 1.1e-6 turns the part
    expect(edge('mode2/pitch20')['just inside 1e-6']).toBe(G.line(2, 'pitch20', G.ROTATIONS[2].q));
    expect(edge('mode2/pitch20')['just outside 1e-6']).not.toBe(G.line(2, 'pitch20', G.ROTATIONS[2].q));
    // Normal (1) and the non-degrade modes (0, 6) never move the part
    for (const m of [0, 1, 6]) for (const r of G.ROTATIONS) for (const l of Object.values(edge(`mode${m}/${r.name}`))) expect(l).toBe(G.line(m, r.name, r.q));
    // each billboard mode answers an off-axis viewer differently
    const answers = new Set([2, 3, 4, 5].map((m) => edge(`mode${m}/compound`)['axis +z'].split('|').slice(2).join('|')));
    expect(answers.size).toBe(4);
  });

  it('the output may alias the input rotation', () => {
    for (const mode of [2, 3, 4, 5]) {
      for (const r of G.ROTATIONS) {
        const q = { ...r.q };
        const expected = billboardRotationInto(mode, r.q, G.PART_POS, { x: 14, y: 9, z: -1 }, { x: 0, y: 0, z: 0, w: 1 });
        billboardRotationInto(mode, q, G.PART_POS, { x: 14, y: 9, z: -1 }, q);
        expect(q).toEqual(expected);
      }
    }
  });

  it('isBillboardMode is true for exactly modes 2-5', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(isBillboardMode)).toEqual([false, false, true, true, true, true, false]);
  });
});

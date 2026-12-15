/**
 * tools/acgl2-live-particles.ts verdict (C5a): the live check passes only when acgl2 is healthy, drew the world emitters (and, for a weather scenario, the sky's), and three holds
 * no particle mesh at all. Each failing reading below fails for exactly its own reason, so a green live run cannot hide a three mesh behind a healthy acgl2.
 */
import { describe, expect, it } from 'vitest';
import { PARTICLES_JS, recordVerdict, verdict } from '../tools/acgl2-live-particles.ts';

const good = {
  enabled: true, healthOk: true,
  world: { emitters: 12, particles: 80, instances: 80, refused: 0, dropped: 0, degradedOut: 1 },
  sky: [{ emitters: 0, instances: 0 }, { emitters: 2, instances: 40 }],
  threeSimulated: 14, threeMeshes: 0, threeInstanced: 0,
  recordEmitters: 5, nodeEmitters: 9, claimedObjects: 2, partChecked: 6, partMissing: 0, partMaxDelta: 1e-9,
};

describe('acgl2-live-particles verdict', () => {
  it('a healthy page with world instances and no three particle mesh is ok', () => {
    expect(verdict(good, 1, 1, 0)).toEqual({ ok: true, why: [] });
    expect(verdict(good, 1, 1, 1).ok).toBe(true); // a rain scenario also wants sky instances
  });
  it('a three particle node fails, whichever kind it is', () => {
    expect(verdict({ ...good, threeMeshes: 1 }, 1, 1, 0).why).toEqual(['three particle_gfx nodes: 1 (want 0)']);
    expect(verdict({ ...good, threeInstanced: 2 }, 1, 1, 0).why).toEqual(['three instanced meshes under particles_ nodes: 2 (want 0)']);
  });
  it('a page that could not count three meshes fails (null is not zero)', () => {
    expect(verdict({ ...good, threeMeshes: null, threeInstanced: null }, 1, 1, 0).ok).toBe(false);
  });
  it('no world emitters, no instances, no sky instances and an unhealthy instance each fail on their own', () => {
    expect(verdict({ ...good, world: { ...good.world, emitters: 0 } }, 1, 1, 0).why).toEqual(['world emitters 0 < 1']);
    expect(verdict({ ...good, world: { ...good.world, instances: 0 } }, 1, 1, 0).why).toEqual(['world instances 0 < 1']);
    expect(verdict({ ...good, sky: [{ emitters: 0, instances: 0 }, { emitters: 0, instances: 0 }] }, 1, 1, 1).why).toEqual(['sky instances 0 < 1']);
    expect(verdict({ ...good, healthOk: false }, 1, 1, 0).why).toEqual(['acgl2 instance not healthy']);
    expect(verdict({ ...good, enabled: false }, 1, 1, 0).why).toEqual(['acgl2 not enabled']);
  });
  it('the page task reads books only: it reads no scene (there is none) and never the page address', () => {
    expect(PARTICLES_JS).toContain('threeMeshes'); // the regression-guard counters stay in the report, constant 0
    expect(PARTICLES_JS).not.toContain('traverse');
    expect(PARTICLES_JS).not.toContain('sceneManager');
    expect(PARTICLES_JS).not.toContain('location');
  });
  it('C5b: record emitters and part frames that match the posed frames pass; a drift or too few emitters each fail for their own reason', () => {
    expect(recordVerdict(good, 3, 4)).toEqual({ ok: true, why: [] });
    expect(recordVerdict(good, 0, 0).ok).toBe(true); // no wish: only the drift and missing-node checks apply
    expect(recordVerdict({ ...good, recordEmitters: 1 }, 3, 0).why).toEqual(['record emitters 1 < 3']);
    expect(recordVerdict({ ...good, partChecked: 0 }, 0, 4).why).toEqual(['part frames checked 0 < 4']);
    expect(recordVerdict({ ...good, partMaxDelta: 0.2 }, 0, 0).why).toEqual(['record part frame differs from the posed frames the animation wrote by 0.2']);
    expect(recordVerdict({ ...good, partMissing: 2 }, 0, 0)).toEqual({ ok: true, why: [] }); // a dormant (never drawn) part has no three node: the record path does not need one
  });
});

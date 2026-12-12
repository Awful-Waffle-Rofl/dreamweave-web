/**
 * @ac/world-geom StaticDefaultAnimation - the three.js-free default-animation stepping of a DAT static, extracted from the renderer's
 * StaticAnimationDriver (acgl2 M4 prep), together with the AnimationPlayer and SequenceFrame it runs on (three-free already; moved
 * as-is, the renderer paths forward to them).
 *
 * The pinned values in tests/_harness/worldGeomStaticAnimGoldenValues.ts were recorded from the ORIGINAL StaticAnimationDriver by
 * tools/wg-staticanim-golden-gen.ts at the pre-extraction commit, never by the code under test, over a 60-step schedule (60 Hz to
 * 3 s quanta, the HUGE_QUANTUM edge, zero and negative steps), with the keyframe pose blend on and off:
 *  - 3 hand-built animations (always run): the full part pose line of every step;
 *  - 20 real Setup DefaultAnimations from portal.dat (need the dats): a digest and a readable summary. 14 are spread across the id
 *    range, 6 carry hooks.
 * Each case is checked twice: through the renderer (StaticAnimationDriver over part_N objects) and through the pure stepper. See
 * tests/_harness/worldGeomStaticAnimGrids.ts for the line format.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import { StaticAnimationDriver, tagStaticDefaultAnimation, HUGE_QUANTUM as RENDERER_HUGE_QUANTUM } from '../packages/renderer/src/world/StaticAnimationDriver.js';
import { setPoseBlend } from '../packages/renderer/src/animation/AnimationPlayer.js';
import * as RendererPlayer from '../packages/renderer/src/animation/AnimationPlayer.js';
import * as WorldGeomPlayer from '@ac/world-geom/AnimationPlayer.js';
import { StaticDefaultAnimation, staticStepAllowed, HUGE_QUANTUM } from '@ac/world-geom/staticAnimation.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import * as G from './_harness/worldGeomStaticAnimGrids.js';
import { REAL_STATIC_ANIM_GOLDEN, SYNTH_STATIC_ANIM_GOLDEN } from './_harness/worldGeomStaticAnimGoldenValues.js';

function viaRenderer(anim: Animation, parts: number, blend: boolean): string[] {
  setPoseBlend(blend);
  try {
    return G.linesViaDriver(
      (loadAnimation, onHook) => new StaticAnimationDriver({ loadAnimation, onHook }),
      (o: THREE.Object3D) => tagStaticDefaultAnimation(o, 0x02000001, anim.id),
      anim, parts,
    );
  } finally { setPoseBlend(true); }
}

/** The pure path: the same schedule, with the driver's own gate (a quantum advances only when staticStepAllowed). */
function viaPure(anim: Animation, blend: boolean): string[] {
  setPoseBlend(blend);
  try {
    let fired: string[] = [];
    const sda = new StaticDefaultAnimation(anim, (h) => { fired.push(G.hookName(h)); });
    const lines: string[] = [];
    lines.push(...G.stepLines(0, 0, fired, sda.pose().map(G.renderPose)));
    fired = [];
    G.STEPS.forEach((dt, i) => {
      const frames = staticStepAllowed(dt) ? sda.step(dt) : sda.pose();
      lines.push(...G.stepLines(i + 1, dt, fired, frames.map(G.renderPose)));
      fired = [];
    });
    return lines;
  } finally { setPoseBlend(true); }
}

describe('@ac/world-geom StaticDefaultAnimation - hand-built animations vs the pre-extraction driver', () => {
  it('pins every hand-built animation in both blend modes (the golden table is complete)', () => {
    expect(Object.keys(SYNTH_STATIC_ANIM_GOLDEN).sort()).toEqual(['synth-1p-2f', 'synth-2p-4f', 'synth-3p-9f']);
    for (const g of Object.values(SYNTH_STATIC_ANIM_GOLDEN)) expect(Object.keys(g.lines).sort()).toEqual(['blend', 'keyframe']);
  });

  for (const [name, g] of Object.entries(SYNTH_STATIC_ANIM_GOLDEN)) {
    for (const blend of [true, false]) {
      const variant = blend ? 'blend' : 'keyframe';
      it(`${name} / ${variant}: the renderer poses exactly what the old driver posed`, () => {
        expect(viaRenderer(G.syntheticAnim(g.parts, g.frames), g.parts, blend)).toEqual(g.lines[variant]);
      });
      it(`${name} / ${variant}: the pure stepper steps exactly what the old driver stepped`, () => {
        expect(viaPure(G.syntheticAnim(g.parts, g.frames), blend)).toEqual(g.lines[variant]);
      });
    }
  }

  it('positive controls: the schedule loops, fires hooks, ignores over-long and non-positive quanta, and the blend changes the pose', () => {
    // 9 frames at 30 fps: a 2 s step (60 frames) and a 2.5 s one (75) would each move the pose, so a held pose proves the step was dropped.
    const g = SYNTH_STATIC_ANIM_GOLDEN['synth-3p-9f'];
    const rows = (v: string): string[][] => g.lines[v].map((l) => l.split('|'));
    const step = (v: string, t: number, part: number): string[] => rows(v).find((r) => r[0] === `t${t}` && r[3] === String(part))!;
    const pose = (t: number): string[] => step('keyframe', t, 0).slice(4);
    // hooks fire during the run
    expect(g.lines.blend.some((l) => l.split('|')[2] !== '-')).toBe(true);
    // schedule indices: 2 s = step 12 (runs), 2.5 s = 13, 3 s = 16, 0 = 19, -1 = 20 (each leaves the pose and fires nothing)
    expect(pose(12)).not.toEqual(pose(11));
    for (const [from, to] of [[12, 13], [15, 16], [18, 19], [19, 20]]) {
      expect(pose(to)).toEqual(pose(from));
      expect(step('keyframe', to, 0)[2]).toBe('-');
    }
    // the keyframe and blended poses differ somewhere
    expect(g.lines.blend).not.toEqual(g.lines.keyframe);
    // the animation loops: over the whole schedule part 0 returns to a pose it had before
    const poses = rows('keyframe').filter((r) => r[3] === '0').map((r) => r.slice(4).join('|'));
    expect(new Set(poses).size).toBeLessThan(poses.length);
  });

  it('the renderer path and world-geom are one module instance (one AnimationPlayer, one pose-blend state)', () => {
    expect(RendererPlayer.AnimationPlayer).toBe(WorldGeomPlayer.AnimationPlayer);
    expect(RendererPlayer.poseBlendStats).toBe(WorldGeomPlayer.poseBlendStats);
    expect(RendererPlayer.setPoseBlend).toBe(WorldGeomPlayer.setPoseBlend);
  });

  it('HUGE_QUANTUM and staticStepAllowed are what the renderer driver gates on', () => {
    expect(HUGE_QUANTUM).toBe(2);
    expect(RENDERER_HUGE_QUANTUM).toBe(HUGE_QUANTUM);
    expect([0, -1, NaN, 1 / 60, 2, 2.0000001, 3].map(staticStepAllowed)).toEqual([false, false, false, true, true, false, false]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('@ac/world-geom StaticDefaultAnimation - real Setup DefaultAnimations vs the pre-extraction driver', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); });
  const readAnim = (id: number): Animation => new Animation(new DatReader(portal.getFileData(id)!));

  it('pins 20 animations, 14 spread across the id range and 6 with hooks', () => {
    expect(Object.keys(REAL_STATIC_ANIM_GOLDEN).length).toBe(20);
    expect(Object.values(REAL_STATIC_ANIM_GOLDEN).filter((e) => e.hooks > 0).length).toBeGreaterThanOrEqual(6);
  });

  for (const [setup, e] of Object.entries(REAL_STATIC_ANIM_GOLDEN)) {
    for (const blend of [true, false]) {
      const variant = blend ? 'blend' : 'keyframe';
      it(`setup ${setup} (anim ${e.anim}, ${e.parts} parts, ${e.frames} frames, ${e.hooks} hooks) / ${variant}: the renderer matches the old driver and so does the pure stepper`, () => {
        const anim = readAnim(parseInt(e.anim, 16));
        expect(anim.numFrames).toBe(e.frames);
        const r = viaRenderer(anim, e.parts, blend);
        expect(G.digestLines(r)).toBe(e.variants[variant].digest);
        expect(G.summaryOf(r, e.parts)).toBe(e.variants[variant].summary);
        expect(viaPure(anim, blend)).toEqual(r);
      });
    }
  }
});

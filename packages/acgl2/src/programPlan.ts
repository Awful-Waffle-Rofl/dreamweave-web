/**
 * The programs an `Acgl2` with these settings will ask for, as source texts, before there is an instance: what the program bank (gl/ProgramBank.ts) links while the front door
 * is up. Each branch mirrors the instance's own (`buildBase`, `prepare`, the post stages' `prepare`); tests/verify-acgl2-program-plan.ts drives an instance per graphics preset
 * and fails on a program the plan misses or adds. A difference costs compile time only: the instance compiles what it does not find.
 */
import type { ProgramPlan } from './index.js';
import { linkCostOf } from './gl/LinkQueue.js';
import { LOOK_GRADE, LOOK_PLAIN, LOOK_VIVID, lookCopy, type Look } from './gl/ProgramSet.js';
import { grassProgramsOfMask } from './grass/contract.js';
import { POST_COPY_DEPTH_FRAGMENT, POST_COPY_FRAGMENT, POST_VERTEX } from './post/shaders.js';
import { GRADE_FRAGMENT, GRADE_FRAGMENT_VIVID } from './shaders/grade.js';
import { GODRAYS_BLUR_FRAGMENT, GODRAYS_COMPOSITE_FRAGMENT, GODRAYS_MASK_FRAGMENT } from './shaders/godRays.js';
import { hasGradeTwin } from './shaders/gradeInline.js';
import { softProgramSources } from './shaders/softDepth.js';
import {
  fadeProgramSources, grassProgramSources, multiProgramSources, programSources, swayProgramSources, waterLevel2ProgramSources, waterProgramSources,
  type ProgramSource, type ShaderParams,
} from './shaders/index.js';
import { farProgramSources } from './shaders/far.js';
import { rainProgramSources } from './shaders/rain.js';
import { WATER_LEVEL2 } from './water/contract.js';

export interface ProgramBankSpec {
  /** `scene`: a `ProgramSet` program. `post`: a fullscreen program of the post chain. */
  kind: 'scene' | 'post';
  /** The `ProgramSource` name, or `post:...`: the cost table and the queue's order go by it. */
  name: string;
  vertex: string;
  fragment: string;
  /** `ProgramSource.feedback` (scene programs only). */
  feedback?: readonly string[];
}

export interface ProgramPlanInput {
  /** The feature programs the settings draw with (`Acgl2.prepare`). */
  features: ProgramPlan;
  /** The colour look the settings ask for (`Acgl2Init.look`). */
  look: 'none' | 'grade' | 'vivid';
  /** `Acgl2Init.oneCopy`. */
  oneCopy: boolean;
  /** `shaderParamsFor` what the instance will read from the context. */
  params: ShaderParams;
  /** The gl_DrawID forms too (`?acgl2exec=multidraw` on a context that has it). */
  multiDraw: boolean;
  /** The context links through the queue (no parallel compile): the post stages then ask for one program more. */
  queued: boolean;
}

/** The plan in pieces, each cheap enough to build in one task (the caller may hand the page back between them). */
export function programPlanSteps(i: ProgramPlanInput): Array<() => ProgramBankSpec[]> {
  const look: Look = i.look === 'vivid' ? LOOK_VIVID : i.look === 'grade' ? LOOK_GRADE : LOOK_PLAIN;
  const { features: f, params: p, multiDraw: multi } = i;
  const steps: Array<() => ProgramBankSpec[]> = [];
  /** Each source in the copies the sets hold: one at the wanted look, or (`?onecopy=0`) every look up to it. */
  const scene = (sources: () => ProgramSource[]): void => {
    steps.push(() => {
      const out: ProgramBankSpec[] = [];
      for (const src of sources()) {
        for (let l = hasGradeTwin(src.name) && i.oneCopy ? look : LOOK_PLAIN; l <= (hasGradeTwin(src.name) ? look : LOOK_PLAIN); l++) {
          try {
            const c = lookCopy(src, l as Look);
            out.push({ kind: 'scene', name: c.name, vertex: c.vertex, fragment: c.fragment, ...(c.feedback ? { feedback: c.feedback } : {}) });
          } catch { /* a copy that cannot be wrapped: the instance finds that out itself and takes the look below */ }
        }
      }
      return out;
    });
  };
  const post = (name: string, fragment: string): void => { steps.push(() => [{ kind: 'post', name: `post:${name}`, vertex: POST_VERTEX, fragment }]); };

  scene(() => programSources({ ...p, multiDraw: multi }));
  const sway = f.sway;
  if (sway) scene(() => swayProgramSources(p, { single: true, multi, fadeSingle: f.detailFade, fadeMulti: f.detailFade && multi }));
  if (f.softGlow) {
    scene(() => softProgramSources(programSources({ ...p, multiDraw: multi })));
    if (sway) scene(() => softProgramSources(swayProgramSources(p, { single: true, multi, fadeSingle: false, fadeMulti: false })));
  }
  if (f.water >= WATER_LEVEL2) scene(() => waterLevel2ProgramSources(p));
  else if (f.water > 0) scene(() => waterProgramSources(p));
  if (f.detailFade) scene(() => fadeProgramSources(p, true, multi));
  const grass = f.grass;
  if (grass !== null) scene(() => grassProgramSources(grassProgramsOfMask(grass.programs), grass.receiver));
  if (f.farScenery === true) scene(() => farProgramSources(p));
  if (f.rain === true) scene(() => rainProgramSources());
  if (look !== LOOK_PLAIN) post('grade', GRADE_FRAGMENT);
  if (look === LOOK_VIVID && i.queued) post('gradeVivid', GRADE_FRAGMENT_VIVID); // without the queue the stage links it only when it draws, which the inline grade does not
  if (f.godRays) {
    post('godraysMask', GODRAYS_MASK_FRAGMENT); post('godraysBlur', GODRAYS_BLUR_FRAGMENT); post('godraysComposite', GODRAYS_COMPOSITE_FRAGMENT);
    post('copy', POST_COPY_FRAGMENT); post('copyDepth', POST_COPY_DEPTH_FRAGMENT);
  }
  return steps;
}

/** The order to link in while nothing waits on any one program: longest first by the cost table (gl/LinkQueue.ts). */
export const byLinkCost = (specs: ProgramBankSpec[]): ProgramBankSpec[] => specs.sort((a, b) => linkCostOf(b.name) - linkCostOf(a.name));

/** Every program the settings will ask for, longest first. */
export function programPlan(i: ProgramPlanInput): ProgramBankSpec[] {
  return byLinkCost(programPlanSteps(i).flatMap((step) => step()));
}

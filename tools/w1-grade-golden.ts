/**
 * w1-grade-golden: SHA-256 of every shader source the colour grade touches, so a test can prove that with the `vividGrade` effect OFF the programs are text for text what they were.
 * One function, run in two trees: tests/verify-acgl2-vivid-grade.ts runs it on the current code and compares with tests/fixtures/w1-grade-golden-240b3f963.json, which this file's CLI wrote from
 * origin/acgl2 at 240b3f963 (before W1). It imports only names that exist in both trees.
 *
 *   in a tree at the revision to capture (with node_modules): npx tsx tools/w1-grade-golden.ts > golden.json
 *
 * Output: { programs: { <name>: { v, f, tf? } }, stage, core } with `v` the vertex hash, `f` the fragment hash, `tf` the grade twin's fragment hash for a program that has a twin, `stage` the grade stage's
 * fragment and `core` the shared grade maths (acGradeCore).
 */
import { createHash } from 'node:crypto';
import { programSources, multiProgramSources, fadeProgramSources, swayProgramSources, waterProgramSources, waterLevel2ProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { gradeTwinFragment, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GLSL_GRADE_CORE } from '../packages/acgl2/src/shaders/gradeMath.js';
import { GRADE_FRAGMENT } from '../packages/acgl2/src/shaders/grade.js';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const PARAMS = { multiDraw: false } as never;

export interface GradeGolden { programs: Record<string, { v: string; f: string; tf?: string }>; stage: string; core: string }

/** `fragmentOf` and `vertexOf` let a caller hash a program's fragment or vertex after undoing a named, intentional edit (a test's pre-edit helper); default: the text as built. */
export function goldenHashes(fragmentOf: (name: string, fragment: string) => string = (_n, f) => f, vertexOf: (name: string, vertex: string) => string = (_n, v) => v): GradeGolden {
  const all = [
    ...programSources(PARAMS), ...multiProgramSources(PARAMS), ...fadeProgramSources(PARAMS, true, true),
    ...swayProgramSources(PARAMS, { single: true, multi: true, fadeSingle: true, fadeMulti: true }), ...waterProgramSources(PARAMS), ...waterLevel2ProgramSources(PARAMS),
  ];
  const programs: GradeGolden['programs'] = {};
  for (const s of all) {
    const frag = fragmentOf(s.name, s.fragment);
    programs[s.name] = { v: sha(vertexOf(s.name, s.vertex)), f: sha(frag), ...(hasGradeTwin(s.name) ? { tf: sha(gradeTwinFragment(frag)) } : {}) };
  }
  return { programs, stage: sha(GRADE_FRAGMENT), core: sha(GLSL_GRADE_CORE) };
}

if (process.argv[1] && /w1-grade-golden\.ts$/.test(process.argv[1])) process.stdout.write(`${JSON.stringify(goldenHashes(), null, 1)}\n`);

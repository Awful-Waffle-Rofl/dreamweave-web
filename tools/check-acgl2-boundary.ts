/**
 * Boundary guard for @ac/acgl2 and the @ac/world-geom records home: both must stay free of three.js and of @ac/renderer.
 * Lists every file the TypeScript compiler pulls into packages/acgl2/tsconfig.json and packages/world-geom/tsconfig.records.json
 * (`tsc --listFilesOnly -p`), and exits 1, printing the offenders, when any path sits under
 * node_modules/three/, node_modules/@types/three/ or packages/renderer/.
 * Usage: npx tsx tools/check-acgl2-boundary.ts   (selftest: npx tsx tools/check-acgl2-boundary.selftest.ts)
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORBIDDEN_SEGMENTS = ['node_modules/three/', 'node_modules/@types/three/', 'packages/renderer/'];

/** Pure: the listed paths that break the boundary (backslashes are normalised before matching). */
export function boundaryViolations(files: readonly string[]): string[] {
  return files.filter((f) => {
    const p = f.replace(/\\/g, '/');
    return FORBIDDEN_SEGMENTS.some((seg) => p.includes(seg));
  });
}

/** The compile graphs the boundary holds for: acgl2 itself and the three-free records home. */
export const BOUNDARY_PROJECTS = ['packages/acgl2/tsconfig.json', 'packages/world-geom/tsconfig.records.json'] as const;

function checkProject(root: string, tsc: string, project: string): number {
  const r = spawnSync(process.execPath, [tsc, '--listFilesOnly', '-p', project], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = (r.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (r.status !== 0 || files.length === 0) {
    console.error(`check-acgl2-boundary: tsc --listFilesOnly failed for ${project} (status ${r.status}, ${files.length} files)`);
    console.error(r.stderr || r.stdout);
    return 2;
  }
  const bad = boundaryViolations(files);
  if (bad.length > 0) {
    console.error(`check-acgl2-boundary: ${bad.length} forbidden file(s) in the ${project} compile graph:`);
    for (const f of bad) console.error(`  ${f}`);
    return 1;
  }
  console.log(`check-acgl2-boundary: ok ${project} (${files.length} files, none under ${FORBIDDEN_SEGMENTS.join(', ')})`);
  return 0;
}

function main(): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  let worst = 0;
  for (const project of BOUNDARY_PROJECTS) worst = Math.max(worst, checkProject(root, tsc, project));
  return worst;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());

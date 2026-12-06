/**
 * Mutation proof for the three-texonly patch: change one thing in the patch, run the equivalence harness (tools/three-texonly-equivalence.ts) in a child
 * process, and require that it FAILS (exit 1). A mutant the harness lets through is either an equivalent mutant (the table says why) or a hole in the harness.
 *
 *   timeout -k 30 1800 npx tsx tools/three-texonly-mutate.ts [--only <substring>[,...]] [--list]
 *
 * Every mutation first asserts its target text occurs EXACTLY ONCE (a pattern that silently matches nothing would read as a survivor), backs the file up by
 * COPY, and restores by copy in a finally block, then checks the restored file is byte-identical to the backup. It never uses a checkout. Exit 0: every
 * mutation ended as its table row says. Exit 1: a mutant survived that the table says is killed, or one expected to survive was killed (the row is stale).
 * Exit 2: bad arguments, a mutation that does not apply, or a harness run that failed for another reason than a verdict (no browser, a crash, a timeout).
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = 'tools/lib/three-texonly-runtime.js';
const TRANSFORM = 'tools/lib/three-texonly.ts';

export interface Mutation {
  readonly name: string;
  readonly file: string;
  /** Exact text, must occur once in the file. */
  readonly from: string;
  readonly to: string;
  /** killed: the harness must exit 1. survives: it must exit 0, and `why` says why that is not a hole. */
  readonly expect: 'killed' | 'survives';
  readonly why?: string;
  /** Phrases the harness output must contain for a killed mutant (which detector fired). */
  readonly mentions?: readonly string[];
}

const T = '\t';

export const MUTATIONS: readonly Mutation[] = [
  { name: 'digest drops the colour term (the required proof)', file: RUNTIME, from: 'out[ n ++ ] = c.r; out[ n ++ ] = c.g; out[ n ++ ] = c.b;', to: '', expect: 'killed',
    // Both detectors must fire: the equivalence of the on run, and verify mode (which runs the full path, so only its own contract check can see it).
    mentions: ['on differs from off', 'verify found'] },
  { name: 'digest drops opacity', file: RUNTIME, from: 'out[ n ++ ] = material.opacity;', to: '', expect: 'killed' },
  { name: 'digest drops emissive', file: RUNTIME, from: 'out[ n ++ ] = e.r * k; out[ n ++ ] = e.g * k; out[ n ++ ] = e.b * k;', to: '', expect: 'killed' },
  { name: 'digest drops alphaTest', file: RUNTIME, from: 'out[ n ++ ] = material.alphaTest > 0 ? material.alphaTest : 0;', to: '', expect: 'killed' },
  { name: 'digest drops the exposure', file: RUNTIME, from: 'out[ n ++ ] = exposure;', to: '', expect: 'killed' },
  { name: 'digest drops the fog colour', file: RUNTIME, from: 'out[ n ++ ] = fc.r; out[ n ++ ] = fc.g; out[ n ++ ] = fc.b;', to: '', expect: 'killed' },
  { name: 'digest drops the fog near and density', file: RUNTIME, from: 'out[ n ++ ] = fog.isFog ? fog.near : ( fog.isFogExp2 ? fog.density : 0 );', to: '', expect: 'killed' },
  { name: 'digest drops the map transform', file: RUNTIME, from: `${T}${T}out[ n ++ ] = 1;\n${T}${T}for ( let i = 0; i < 9; i ++ ) out[ n ++ ] = el[ i ];\n\n${T}} else {\n\n${T}${T}out[ n ++ ] = 0;\n\n${T}}\n\n${T}const am`, to: `${T}${T}out[ n ++ ] = 1;\n\n${T}} else {\n\n${T}${T}out[ n ++ ] = 0;\n\n${T}}\n\n${T}const am`, expect: 'killed' },
  { name: 'digest drops the alphaMap transform', file: RUNTIME, from: `${T}${T}out[ n ++ ] = 1;\n${T}${T}for ( let i = 0; i < 9; i ++ ) out[ n ++ ] = el[ i ];\n\n${T}} else {\n\n${T}${T}out[ n ++ ] = 0;\n\n${T}}\n\n${T}const customs`, to: `${T}${T}out[ n ++ ] = 1;\n\n${T}} else {\n\n${T}${T}out[ n ++ ] = 0;\n\n${T}}\n\n${T}const customs`, expect: 'killed' },
  { name: 'digest ignores the custom uniform values', file: RUNTIME, from: `${T}${T}n = __toFlat( u.value, out, n );\n${T}${T}if ( n < 0 ) return - 1;`, to: `${T}${T}n = n;`, expect: 'killed' },
  { name: 'the skip never copies the map into the uniforms', file: RUNTIME, from: 'if ( map ) { mu.map.value = map; mu.mapTransform.value.copy( map.matrix ); }', to: 'if ( map ) { mu.mapTransform.value.copy( map.matrix ); }', expect: 'killed' },
  { name: 'the skip uploads no sampler', file: RUNTIME, from: 'if ( v.needsUpdate !== false ) u.setValue( gl, v.value, textures );', to: '', expect: 'killed' },
  { name: 'the skip forgets receiveShadow', file: RUNTIME, from: "pu.setValue( gl, 'receiveShadow', object.receiveShadow );", to: '', expect: 'survives', why: 'the receiveShadow uniform is only used (so only active) by a program compiled with USE_SHADOWMAP, and such a Lambert lists the shadow MATRIX uniforms (directionalShadowMatrix, spotLightMatrix, ...), which makes its list ineligible (case "shadow-receiving Lambert"); the sync is kept to mirror three\'s own refresh' },
  { name: 'a camera change may take the skip', file: RUNTIME, from: 'if ( refreshProgram || refreshLights ) why', to: 'if ( refreshProgram ) why', expect: 'survives', why: 'three clears _currentCamera at the end of every render(), so a camera change always arrives with an invalid snapshot; this guard is a second line of defence' },
  { name: 'the unmodelled-uniform rule is gone (any uniform of the list is accepted)', file: RUNTIME, from: `${T}${T}} else if ( id in lib || id in UniformsLib.lights ) {\n\n${T}${T}${T}if ( ok ) bad = 'lib:' + id;\n${T}${T}${T}ok = false;`, to: `${T}${T}} else if ( id in lib || id in UniformsLib.lights ) {\n\n${T}${T}${T}if ( ok ) bad = 'lib:' + id;\n${T}${T}${T}ok = ok;`, expect: 'killed', mentions: ['shadow-receiving Lambert'] },
  // F1 (review of #271): the three guarded slots. Without each guard a material whose map, alphaMap or fog is switched off (no needsUpdate) keeps its stale value.
  { name: 'the digest does not refuse a stale mapTransform', file: RUNTIME, from: '( info.hasMT && ! material.map ) || ', to: '', expect: 'killed', mentions: ['map nulled without needsUpdate'] },
  { name: 'the digest does not refuse a stale alphaMapTransform', file: RUNTIME, from: '( info.hasAMT && ! material.alphaMap ) || ', to: '', expect: 'killed', mentions: ['alphaMap nulled without needsUpdate'] },
  { name: 'the digest does not refuse stale fog uniforms', file: RUNTIME, from: '( info.hasFog && ! ( fog && material.fog === true ) )', to: 'false', expect: 'killed', mentions: ['fog turned off without needsUpdate'] },
  { name: 'a three library sampler (envMap) is accepted by the sampler branch', file: RUNTIME, from: `if ( ok ) bad = 'sampler:' + id;\n${T}${T}${T}${T}ok = false;`, to: `if ( ok ) bad = 'sampler:' + id;`, expect: 'survives', why: 'every three library sampler a Lambert or Basic program lists comes with a uniform of its own that the rule for library uniforms already refuses (envMapIntensity, aoMapIntensity, lightMapIntensity, bumpScale, and a <map>Transform for the rest), so the sampler branch is a second line of defence; the envMap case pins the outcome' },
  // The custom-sampler replay (docs/perf-lab.md section 6): dropping it leaves a custom unit bound to the previous material's texture, and reordering it moves every unit.
  { name: 'the skip replays only map and alphaMap, not custom samplers', file: RUNTIME, from: 'if ( v.needsUpdate !== false ) u.setValue( gl, v.value, textures );', to: "if ( v.needsUpdate !== false && ( u.id === 'map' || u.id === 'alphaMap' ) ) u.setValue( gl, v.value, textures );", expect: 'killed', mentions: ['custom sampler'] },
  { name: 'the skip replays the samplers in reverse list order', file: RUNTIME, from: `const u = samplers[ i ];\n${T}${T}${T}const v = mu[ u.id ];`, to: `const u = samplers[ samplers.length - 1 - i ];\n${T}${T}${T}const v = mu[ u.id ];`, expect: 'killed' },
  { name: 'a global or local clipping state may take the skip', file: RUNTIME, from: "else if ( clipping ) why = 'clipping';", to: '', expect: 'survives', why: 'a program with clipping planes declares the clippingPlanes uniform, which the list classifier treats as a custom uniform it cannot digest, so the list is already ineligible' },
  // Killed by the nested-render case's COUNT only: its side scene's draws report needsProgramChange and would skip. The GL state and pixels still match, so
  // this rule is policy (a program change re-wires the material's light uniforms; the patch stays out of it), not something the equivalence check needs.
  { name: 'a program change may take the skip', file: RUNTIME, from: "else if ( needsProgramChange ) why = 'programChange';", to: '', expect: 'killed', mentions: ['nested render', 'expected exactly 6'] },
  { name: 'the snapshot is not invalidated where three resets the current material', file: TRANSFORM, from: "to: () => `${RESET} __to.valid = false;`", to: 'to: () => RESET', expect: 'survives', why: 'every reset in r186 is paired with _currentCamera = null or a render-target switch that the camera/lights rule or a full refresh already follows; the invalidation is a second line of defence (the harness cannot reach a state where it alone matters)' },
  { name: 'the verify hook never checks the setter caches', file: RUNTIME, from: "if ( miss ) __toViolation( st, u.id, 'setter cache miss' );", to: '', expect: 'survives', why: 'with a sound digest verify finds no violation either way; the colour mutation above (which requires the "verify found" problem in its output) is what proves the detector fires' },
];

function applyMutation(m: Mutation): { restore(): void } {
  const path = join(ROOT, m.file);
  const original = readFileSync(path, 'utf8');
  const n = original.split(m.from).length - 1;
  if (n !== 1) throw new Error(`mutation "${m.name}": its target text occurs ${n} times in ${m.file}, not exactly once`);
  const dir = mkdtempSync(join(tmpdir(), 'texonly-mutate-'));
  const backup = join(dir, 'backup');
  copyFileSync(path, backup);
  writeFileSync(path, original.replace(m.from, () => m.to));
  return {
    restore(): void {
      copyFileSync(backup, path);
      if (readFileSync(path, 'utf8') !== original) throw new Error(`mutation "${m.name}": ${m.file} is not byte-identical to its backup after the restore`);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function harness(extra: string[] = []): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'tools/three-texonly-equivalence.ts'), ...extra], { cwd: ROOT, encoding: 'utf8', timeout: 600000, killSignal: 'SIGKILL' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function main(): number {
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) { for (const m of MUTATIONS) console.log(`${m.expect.padEnd(8)} ${m.name}`); return 0; }
  const oi = argv.indexOf('--only');
  const only = oi >= 0 ? (argv[oi + 1] ?? '').split(',').filter(Boolean) : null;
  const rows = MUTATIONS.filter((m) => !only || only.some((o) => m.name.includes(o)));
  if (rows.length === 0) { console.error('three-texonly-mutate: --only matches no mutation'); return 2; }
  const base = harness();
  if (base.code !== 0) { console.error(`three-texonly-mutate: the UNMUTATED harness does not pass (exit ${base.code}); fix that first\n${base.out.split('\n').slice(-15).join('\n')}`); return 2; }
  console.log('baseline: harness passes');
  let wrong = 0;
  for (const m of rows) {
    let res: { code: number | null; out: string };
    const applied = applyMutation(m);
    try { res = harness(); } finally { applied.restore(); }
    if (res.code !== 0 && res.code !== 1) { console.error(`three-texonly-mutate: "${m.name}": the harness exited ${res.code} (not a verdict)\n${res.out.split('\n').slice(-15).join('\n')}`); return 2; }
    const killed = res.code === 1;
    const failing = res.out.split('\n').filter((l) => l.startsWith('FAIL')).length;
    const as = (killed ? `killed (${failing} failing cases)` : 'SURVIVED');
    const missing = killed ? (m.mentions ?? []).filter((p) => !res.out.includes(p)) : [];
    const fine = killed === (m.expect === 'killed') && missing.length === 0;
    if (!fine) wrong++;
    console.log(`${fine ? 'ok  ' : 'WRONG'} ${m.name}: ${as}${m.expect === 'survives' && !killed ? ` - equivalent: ${m.why}` : ''}${missing.length ? ` - but the output lacks ${JSON.stringify(missing)}` : ''}`);
  }
  // The restored tree is the unmutated one: prove it.
  const after = harness();
  if (after.code !== 0) { console.error(`three-texonly-mutate: the harness does not pass AFTER the restores (exit ${after.code})`); return 2; }
  console.log(`${rows.length - wrong}/${rows.length} mutations ended as expected; the restored tree passes`);
  return wrong ? 1 : 0;
}

if (process.argv[1] && process.argv[1].endsWith('three-texonly-mutate.ts')) process.exit(main());

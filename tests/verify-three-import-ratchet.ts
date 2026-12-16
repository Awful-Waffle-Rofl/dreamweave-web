/**
 * three.js removal ratchet: the number of files importing `three` may only go down. tools/three-import-count.ts counts the
 * importing files per bucket (packages, tools, tests, root); tools/three-import-baseline.json holds the committed counts.
 * A bucket ABOVE its baseline fails (do not add a new three import: use @ac/world-geom/math or @ac/acgl2). A bucket BELOW it
 * is fine and expected during the cutover; the lander rewrites the baseline with `npx tsx tools/three-import-count.ts --write`.
 * The counter reads import lines only; this test itself reads no source text.
 */
import { describe, it, expect } from 'vitest';
import {
  BUCKETS, bucketOf, compareToBaseline, countByBucket, importsThree, readBaseline, repoRoot, threeImporters,
} from '../tools/three-import-count.ts';

const files = threeImporters(repoRoot);
const now = countByBucket(files);
const base = readBaseline();

describe('three import ratchet', () => {
  it('no bucket imports three in more files than the baseline', () => {
    const { over } = compareToBaseline(now, base);
    const detail = over.map((b) => `${b}: ${now[b]} > ${base[b]} (new importers: ${files.filter((f) => bucketOf(f) === b).slice(-5).join(', ')} ...)`).join('\n');
    expect(over, `three is being removed: do not add new imports of it.\n${detail}\nRun \`npx tsx tools/three-import-count.ts --list\` to see every importer.`).toEqual([]);
  });

  it('notes (without failing) when the baseline is stale', () => {
    const { under } = compareToBaseline(now, base);
    if (under.length) console.warn(`three-import baseline is stale (${under.map((b) => `${b}: ${now[b]} < ${base[b]}`).join(', ')}); run \`npx tsx tools/three-import-count.ts --write\``);
    expect(true).toBe(true);
  });

  it('a bucket below its baseline passes (the lander lowers the baseline)', () => {
    expect(compareToBaseline({ packages: 1, tools: 1, tests: 1, root: 0 }, { packages: 2, tools: 1, tests: 1, root: 0 }))
      .toEqual({ over: [], under: ['packages'] });
    expect(compareToBaseline({ packages: 3, tools: 1, tests: 0, root: 0 }, { packages: 2, tools: 1, tests: 1, root: 0 }).over).toEqual(['packages']);
  });

  it('the baseline names exactly the four buckets with whole-number counts', () => {
    expect(Object.keys(base).sort()).toEqual([...BUCKETS].sort());
    for (const b of BUCKETS) expect(Number.isInteger(base[b]) && base[b] >= 0).toBe(true);
  });
});

describe('three import detector', () => {
  // The module name is spelled out here (and only here) so no source line of this file reads as a three import itself.
  const MOD = ['thr', 'ee'].join('');
  const fix = (t: string): string => t.replace(/@@/g, MOD);
  const yes = [
    "import * as THREE from '@@';",
    'import { Vector3 } from "@@";',
    "import type { Object3D } from '@@';",
    "import { GLTFLoader } from '@@/examples/jsm/loaders/GLTFLoader.js';",
    "import '@@';",
    "export { Vector3 } from '@@';",
    "} from '@@';",
    "const T = await import('@@');",
    "  const m = import('@@/addons/x.js');",
    "const T = require('@@');",
    "import T = require('@@');",
    "const T = await import(/* @vite-ignore */ '@@');",
    "const T = await import(\n  '@@'\n);",
    "import {\n  A,\n  B } from '@@';",
    "export {\n  A } from '@@';",
    "import { A }\n  from\n  '@@';",
    "import { A } from\n  '@@';",
    "import a from './a'; import b from '@@';",
    "const T = await import(`@@`);",
    "import { A } from `@@/examples/x.js`;",
  ];
  const no = [
    "// import * as THREE from '@@';",
    "/* import * as THREE from '@@'; */",
    "/*\n import { A } from '@@';\n*/\nconst x = 1;",
    "import { x } from 'three-mesh-bvh';",
    "import { y } from './three';",
    "import { z } from '@ac/threejs-shim';",
    "const s = 'from three';",
    "import { w } from 'threeish/three';",
    "const u = 'http://x'; const v = 1; // from '@@'",
  ];
  it.each(yes)('counts %j', (t) => expect(importsThree(fix(t))).toBe(true));
  it.each(no)('ignores %j', (t) => expect(importsThree(fix(t))).toBe(false));
  it('importsThree works on whole files, and buckets split by top directory', () => {
    expect(importsThree(fix("import a from './a';\nimport * as THREE from '@@';\n"))).toBe(true);
    expect(importsThree("import a from './a';\n")).toBe(false);
    expect(bucketOf('packages/renderer/src/a.ts')).toBe('packages');
    expect(bucketOf('tools/x.ts')).toBe('tools');
    expect(bucketOf('tests/x.ts')).toBe('tests');
    expect(bucketOf('services/x.ts')).toBe('root');
    expect(bucketOf('vite.config.ts')).toBe('root');
  });
});

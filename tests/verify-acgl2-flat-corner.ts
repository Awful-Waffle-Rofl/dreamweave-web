/**
 * `flatFromFirstCorner` (gl/Capabilities.ts): a triangle's `flat` values come from its first corner, Direct3D's own rule. With GL's rule (the last corner) the browser puts a geometry shader behind every draw of a program
 * that has a `flat` varying, and every world program has one. Two things to hold: the rule is set on every context the package draws on, restored ones included, and which corner it is cannot be seen, because a `flat`
 * value is the same at all three corners. A new `flat` varying fails the list below until someone writes down why that is true of it.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, createTunnelCore } from '../packages/acgl2/src/index.js';
import { flatFromFirstCorner } from '../packages/acgl2/src/gl/Capabilities.js';
import { CHECK_VERTEX, SCATTER_VERTEX } from '../packages/acgl2/src/shaders/particleGpu.js';
import { farProgramSources } from '../packages/acgl2/src/shaders/far.js';
import { GRASS_ALL_PROGRAMS, fadeProgramSources, grassProgramSources, multiProgramSources, programSources, swayProgramSources, viewportProgramSources, waterLevel2ProgramSources, waterProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { grassCardVerts } from '../packages/acgl2/src/shaders/grassStyles.js';
import { GRASS_STYLES } from '../packages/acgl2/src/grass/contract.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const EXT = 'WEBGL_provoking_vertex', FIRST = 0x8e4d;
const P = { partsPerRow: 256, surfacesPerRow: 512 };

/** Every `flat` varying of the package: what it belongs to, which is never smaller than a triangle. */
const BELONGS_TO: Readonly<Record<string, string>> = {
  'land v_block': 'instance', 'land v_side': 'instance', 'land v_slot': 'draw',
  'mesh v_slot': 'draw', 'mesh v_part': 'instance', 'mesh v_dt': 'draw', 'mesh v_hl': 'instance',
  'cell v_slot': 'draw', 'cell v_part': 'instance', 'cell v_dt': 'draw', 'cell v_hl': 'instance',
  'shadow v_slot': 'draw', 'sky v_slot': 'draw', 'particle v_slot': 'draw',
  'far v_view': 'instance', 'far v_rot': 'instance', 'far v_tint': 'instance',
  'grass v_fade': 'instance', 'grassBlade v_fade': 'instance', 'grassCard v_fade': 'instance', 'grassCard v_seed': 'quad', 'grassShell v_cell': 'quad', 'grassShell v_k': 'instance',
  'scatter v_data': 'point', 'check v_ok': 'point',
};

describe('the rule is set', () => {
  const asked = (fake: ReturnType<typeof createFakeGl>): number[] => fake.log.filter((c) => c.name === 'provokingVertexWEBGL').map((c) => c.args[0] as number);
  it('on the world\'s context before anything is drawn, and again on a restored one', () => {
    const fake = createFakeGl({ extensions: [EXT] }), a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    expect(asked(fake)).toEqual([FIRST]);
    const firstDraw = fake.log.findIndex((c) => /^draw(Arrays|Elements)/.test(c.name));
    if (firstDraw >= 0) expect(fake.log.findIndex((c) => c.name === 'provokingVertexWEBGL')).toBeLessThan(firstDraw);
    a.restoreContext();
    expect(asked(fake)).toEqual([FIRST, FIRST]);
  });
  it('on the portal tunnel\'s own context', () => {
    const fake = createFakeGl({ extensions: [EXT] });
    try { createTunnelCore(fake.gl, { files: [] } as never, { width: 64, height: 64 } as never); } catch { /* it has no files to draw; the context is set up before it looks for them */ }
    expect(asked(fake)).toEqual([FIRST]);
  });
  it('and a browser without the extension keeps GL\'s rule', () => {
    const fake = createFakeGl(), a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull(); expect(flatFromFirstCorner(fake.gl)).toBe(false); expect(asked(fake)).toEqual([]);
  });
});

describe('which corner it is cannot be seen', () => {
  const base = (n: string): string => (/^land/.test(n) ? 'land' : /^mesh/.test(n) ? 'mesh' : /^cell/.test(n) ? 'cell' : /^shadow/.test(n) ? 'shadow' : /^particle/.test(n) ? 'particle' : n);
  const all = [
    ...programSources(P), ...viewportProgramSources(P), ...multiProgramSources(P), ...fadeProgramSources(P, true, true), ...swayProgramSources(P, { single: true, multi: true, fadeSingle: true, fadeMulti: true }),
    ...waterProgramSources(P), ...waterLevel2ProgramSources(P), ...farProgramSources(P), ...grassProgramSources(GRASS_ALL_PROGRAMS, false), ...grassProgramSources(GRASS_ALL_PROGRAMS, true),
    { name: 'scatter', vertex: SCATTER_VERTEX, fragment: '' }, { name: 'check', vertex: CHECK_VERTEX, fragment: '' },
  ];
  it('every flat varying is on the list, and nothing on the list is gone', () => {
    const seen = new Set<string>();
    for (const s of all) for (const m of s.vertex.matchAll(/^\s*flat out \w+ (\w+);/gm)) seen.add(`${base(s.name)} ${m[1]}`);
    expect([...seen].sort()).toEqual(Object.keys(BELONGS_TO).sort());
  });
  it('what belongs to a draw or an instance is worked out from nothing a corner has: no attribute of the mesh, no vertex number', () => {
    const taint = /\ba_(pos|normal|uv|color)\b|\bgl_VertexID\b/;
    for (const s of all) for (const m of s.vertex.matchAll(/^\s*flat out \w+ (\w+);/gm)) {
      if (!/draw|instance/.test(BELONGS_TO[`${base(s.name)} ${m[1]}`]!)) continue;
      const main = s.vertex.slice(s.vertex.indexOf('void main() {')), sets = [...main.matchAll(new RegExp(`\\b${m[1]} = ([^;]+);`, 'g'))].map((x) => x[1]!);
      expect(sets.length, `${s.name} ${m[1]} is set in main`).toBeGreaterThan(0);
      // follow the locals the value is made of, all the way down
      const done = new Set<string>(), todo = sets.slice();
      while (todo.length) {
        const e = todo.pop()!; expect(e, `${s.name} ${m[1]}`).not.toMatch(taint);
        for (const id of e.match(/\b[a-zA-Z_]\w*\b/g) ?? []) if (!done.has(id)) { done.add(id); for (const d of main.matchAll(new RegExp(`(?:\\b(?:float|int|uint|vec[234]|ivec[234]|uvec4)\\s+|[{;]\\s*)${id} = ([^;]+);`, 'g'))) todo.push(d[1]!); }
      }
    }
  });
  it('a card\'s seed is one per crossed quad: no triangle of the strip that covers anything spans two', () => {
    const v = all.find((s) => s.name === 'grassCard')!.vertex, i = v.indexOf('  int stride = 6;'), j = v.indexOf('  float yaw = ', i);
    expect(i).toBeGreaterThan(0); expect(j).toBeGreaterThan(i);
    const js = v.slice(i, j).replace(/\bint (\w+)/g, 'let $1').replace('gl_VertexID / stride', 'Math.floor(id / stride)').replace('gl_VertexID % stride', 'id % stride');
    const corner = new Function('id', 'quads', `${js} return [q, lv];`) as (id: number, quads: number) => [number, number];
    expect(v).toContain('v_seed = gHash(h0 ^ (0x7f4a7c15u * uint(q + 1)));');
    for (const d of GRASS_STYLES.filter((s) => s.program === 'grassCard')) {
      const n = grassCardVerts(d); let covered = 0;
      for (let t = 0; t + 2 < n; t++) { const c = [0, 1, 2].map((k) => corner(t + k, d.cardQuads)), distinct = new Set(c.map(String)).size === 3; if (!distinct) continue; covered++; expect(new Set(c.map((x) => x[0])).size, `${d.name} triangle ${t}`).toBe(1); }
      expect(covered, d.name).toBe(2 * d.cardQuads);
    }
  });
  it('a shell\'s cell is one per grid quad, six vertices each', () => {
    const v = all.find((s) => s.name === 'grassShell')!.vertex;
    expect(v).toContain('int qid = gl_VertexID / 6;'); expect(v).toContain('v_cell = u_gW.xy + cc;');
    const cc = /ivec2 cc = ([^;]+);/.exec(v); expect(cc, 'the cell is read from the quad\'s centre').not.toBeNull(); expect(cc![1]).not.toMatch(/\bcv\b|\bcor\b|\bp\b/);
  });
});

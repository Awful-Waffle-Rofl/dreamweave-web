/**
 * `flatFromFirstCorner` (gl/Capabilities.ts): a triangle's `flat` values come from its first corner, Direct3D's own rule. With GL's rule (the last corner) the browser puts a geometry shader behind every draw of a program
 * that has a `flat` varying, and every world program has one. Two things to hold: the rule is set on every context the package draws on, the world's restored one included, and which corner it is cannot be seen, because a `flat`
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
  'mesh v_slot': 'draw', 'mesh v_part': 'instance', 'mesh v_dt': 'instance', 'mesh v_hl': 'instance',
  'cell v_slot': 'draw', 'cell v_part': 'instance', 'cell v_dt': 'instance', 'cell v_hl': 'instance',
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
    expect(firstDraw, 'the start-up self-check draws').toBeGreaterThan(0);
    expect(fake.log.findIndex((c) => c.name === 'provokingVertexWEBGL')).toBeLessThan(firstDraw);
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
  const flats = (v: string): string[] => [...v.matchAll(/^\s*flat out \w+ (\w+);/gm)].map((m) => m[1]!);
  it('every flat varying is on the list, and nothing on the list is gone', () => {
    const seen = new Set<string>();
    for (const s of all) for (const f of flats(s.vertex)) seen.add(`${base(s.name)} ${f}`);
    expect([...seen].sort()).toEqual(Object.keys(BELONGS_TO).sort());
    for (const s of all) expect(s.vertex.match(/\bflat\b(?= +(?:out|\w+p\b))/g)?.length ?? 0, `${s.name}: every flat varying is declared in the form read here`).toBe(flats(s.vertex).length);
  });
  /** The functions of a shader text: name to body. */
  const functions = (src: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const m of src.matchAll(/^(?:void|float|int|uint|bool|mat3|[iu]?vec[234]) (\w+)\([^)]*\)\s*\{/gm)) { const a = m.index! + m[0].length; let k = a, d = 1; while (d > 0) { const c = src[k++]; d += c === '{' ? 1 : c === '}' ? -1 : 0; } out.set(m[1]!, `${out.get(m[1]!) ?? ''}${src.slice(a, k - 1)}\n`); }
    return out;
  };
  /**
   * Everything a value set in main goes back to: every expression assigned to a name on the way (its declaration, `+=` and the like, the rest of the same declaration included), what the functions it calls return, and
   * the globals (`g_*`) helpers set. It takes too much rather than too little. `from` = the varying, or null for the conditions of main's early exits (they zero the flat values, so all corners must take the same one).
   */
  const reach = (text: string, from: string | null): string[] => {
    const fns = functions(text.replace(/\/\/[^\n]*/g, '')), main = fns.get('main')!;
    const set = (body: string, id: string): string[] => [...body.matchAll(new RegExp(`(?<![\\w.])${id}(?:\\.\\w+)?\\s*[-+*/|&^]?=(?!=)\\s*([^;]+);`, 'g'))].map((x) => x[1]!);
    const out: string[] = [], todo: Array<readonly [string, string]> = [], done = new Set<string>();
    if (from !== null) for (const e of set(main, from)) todo.push([e, 'main']);
    else for (const m of main.matchAll(/\bif \(/g)) { let k = m.index! + 4, d = 1; while (d > 0) { const c = main[k++]; d += c === '(' ? 1 : c === ')' ? -1 : 0; } if (/^\s*(\{[^}]*)?\breturn;/.test(main.slice(k))) todo.push([main.slice(m.index! + 4, k - 1), 'main']); }
    if (from !== null) expect(todo.length, `${from} is set in main`).toBeGreaterThan(0);
    while (todo.length) {
      const [e, scope] = todo.pop()!; out.push(e);
      for (const id of e.match(/(?<![\w.])[a-zA-Z_]\w*/g) ?? []) {
        if (done.has(`${scope} ${id}`)) continue; done.add(`${scope} ${id}`);
        for (const [name, body] of fns) if (id.startsWith('g_') || name === scope) for (const x of set(body, id)) todo.push([x, name]);
        const called = fns.get(id); if (called !== undefined) for (const r of called.matchAll(/return ([^;]+);/g)) todo.push([r[1]!, id]);
      }
    }
    return out;
  };
  it('what belongs to a draw or an instance goes back to nothing a corner has: no attribute of the mesh, no vertex number; nor does any early exit', () => {
    const corner = /\ba_(pos|normal|uv|color)\b|\bgl_VertexID\b/;
    const quad = (name: string, e: string): string => (name === 'grassShell' ? e.replace('gl_VertexID / 6', '') : e); // the shell's quads, six vertices each, are what its exits go by
    for (const s of all) for (const f of flats(s.vertex)) if (/draw|instance/.test(BELONGS_TO[`${base(s.name)} ${f}`]!)) for (const e of reach(s.vertex, f)) expect(quad(s.name, e), `${s.name} ${f}`).not.toMatch(corner);
    for (const s of all) for (const e of reach(s.vertex, null)) expect(quad(s.name, e), `${s.name}, an early exit`).not.toMatch(corner);
    // it does follow: a part's data goes back to the part's own row, a blade's fade to the instance
    const of = (n: string, f: string): string => reach(all.find((s) => s.name === n)!.vertex, f).join('\n');
    expect(of('mesh', 'v_part')).toContain('u_draw.x + gl_InstanceID'); expect(of('mesh', 'v_hl')).toContain('u_draw.x + gl_InstanceID'); expect(of('cell', 'v_part')).toContain('u_draw.x + gl_InstanceID');
    expect(of('meshMulti', 'v_part')).toContain('gl_DrawID'); expect(of('grassCard', 'v_fade')).toContain('gl_InstanceID');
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
  it('a shell\'s cell is one per grid quad, six vertices each: it goes back to the quad\'s number, never to the corner\'s', () => {
    const v = all.find((s) => s.name === 'grassShell')!.vertex, from = reach(v, 'v_cell');
    expect(from).toContain('gl_VertexID / 6'); for (const e of from) expect(e.replace('gl_VertexID / 6', '')).not.toMatch(/\bgl_VertexID\b/);
    expect(v).toContain('int cv = gl_VertexID % 6;');
  });
});

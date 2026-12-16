/**
 * The OFF frame is E5+E3's frame, pinned against the OLD code.
 *
 * `off-golden.json` is the normalised GL call list of four frames through the real `drawAcgl2Frame` with the grade on and the bloom off, RECORDED FROM c3e2b7ea (E5+E3's head, before
 * E1 touched PostChain, GradeStage or the grade shader) and never regenerated from a later head: a test that compares the chain with a reference built from the same modules compares
 * a function with itself (the review of #735 measured it: a grade that always took the scene program with the bloom off passed that comparison). If E5+E3's own frame changes
 * legitimately, regenerate from the NEW base, not from this branch.
 *
 * Two variants: the plain frame (the grade is the one stage and draws straight onto the canvas) and the markers' frame (`keepDepth`, the grade writes a texture and the depth copy runs).
 * `GOLDEN_DUMP=1` prints the lists as JSON between GOLDEN_JSON_BEGIN / GOLDEN_JSON_END instead of asserting (how the file was made).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };

function offFrames(frames: number, markers: boolean): string[] {
  const warn = console.warn; console.warn = () => {};
  try {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    a.post.grade = true;
    const api: Acgl2FrameApi = { invalidateGlState: () => {}, beginFrame: () => {}, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {}, ...(markers ? { drawMarkers: () => {}, markersActive: () => true } : {}) };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const from = fake.log.length;
    for (let i = 0; i < frames; i++) {
      drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, hdrCeiling: 1.3 }) as never, now: () => 0, fog: fogOff as never, post: a.post });
    }
    const str = (x: unknown): string => {
      if (typeof x === 'object' && x !== null) return (x as { kind?: string }).kind ?? 'obj';
      const s = String(x); return s.length > 40 ? `${s.slice(0, 24)}...(${s.length})` : s;
    };
    return fake.log.slice(from).map((c) => `${c.name}(${c.args.map(str).join(',')})`);
  } finally { console.warn = warn; }
}

describe('OFF golden (grade on, bloom off) = the E5+E3 frame at c3e2b7ea', () => {
  if (process.env.GOLDEN_DUMP) {
    it('dump', () => { console.log(`GOLDEN_JSON_BEGIN${JSON.stringify({ plain: offFrames(4, false), markers: offFrames(4, true) })}GOLDEN_JSON_END`); });
    return;
  }
  const golden = JSON.parse(readFileSync(new URL('./off-golden.json', import.meta.url), 'utf8')) as { plain: string[]; markers: string[] };
  it('the plain frame matches the call list recorded at c3e2b7ea', () => { expect(offFrames(4, false)).toEqual(golden.plain); });
  it('the markers\' frame (depth carried onto the canvas) matches the call list recorded at c3e2b7ea', () => { expect(offFrames(4, true)).toEqual(golden.markers); });
  it('the golden is not trivially empty and the two variants differ (a comparison that cannot fail proves nothing)', () => {
    expect(golden.plain.length).toBeGreaterThan(100);
    expect(golden.markers).not.toEqual(golden.plain);
  });
});

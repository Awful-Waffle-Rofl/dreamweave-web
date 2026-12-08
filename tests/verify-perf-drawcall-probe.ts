/**
 * tools/perf-drawcall-probe.ts: the census page task against a fake three-like renderer and a fake WebGL context (node:vm, no browser), and its sums.
 */
import { describe, it, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { censusCountJs, censusSums, formatCensus, installCensusJs, takeCensusJs, type CensusFrame } from '../tools/perf-drawcall-probe.ts';

type Draws = { name: string; draws: number };
function world() {
  const gl: Record<string, unknown> = { drawElements() { /* a real draw */ }, drawArrays() { /* a real draw */ }, getExtension: () => null };
  const origDrawElements = gl.drawElements;
  const info = { autoReset: true, render: { calls: 0, triangles: 0 }, reset() { this.render.calls = 0; this.render.triangles = 0; } };
  let target: unknown = null;
  const renderer = {
    info, getContext: () => gl, getRenderTarget: () => target,
    render(s: Draws) { if (info.autoReset) info.reset(); for (let i = 0; i < s.draws; i++) (gl.drawElements as () => void)(); info.render.calls += s.draws; },
  };
  // The Enhanced pipeline's frame: world with autoReset on, then the passes with it off, then the snapshot written back.
  const sm = {
    renderer,
    render() {
      renderer.render({ name: 'world', draws: 20 }); info.autoReset = false; target = {};
      renderer.render({ name: 'ao', draws: 2 }); renderer.render({ name: 'composite', draws: 1 });
      info.render.calls = 20; info.autoReset = true; target = null;
    },
  };
  const win: Record<string, unknown> = { __ac: { sceneManager: sm } };
  const run = (js: string): unknown => runInNewContext(js, { window: win, Object });
  return { gl, origDrawElements, renderer, sm, run, win };
}

describe('perf-drawcall-probe census', () => {
  it('counts the real GL draws per render call and per frame, and the renderer counter before and after each call', () => {
    const w = world();
    expect(w.run(installCensusJs())).toBe(true);
    expect(w.run(installCensusJs())).toBe(false);
    w.sm.render(); w.sm.render();
    expect(w.run(censusCountJs())).toBe(2);
    const frames = w.run(takeCensusJs()) as CensusFrame[];
    expect(frames).toHaveLength(2);
    const f = frames[1];
    expect(f.glTotal).toBe(23);
    expect(f.renders.map((r) => [r.what, r.ar, r.before, r.after, r.gl, r.target])).toEqual([
      ['world', true, 20, 20, 20, 'canvas'], ['ao', false, 20, 22, 2, 'RT'], ['composite', false, 22, 23, 1, 'RT'],
    ]);
    // sum of the reads (the old recorder rule) = 20 + 22 + 23 = 65; the increments = 20 + 2 + 1 = 23 = the true GL count; the last read 23.
    expect(censusSums(f)).toEqual({ gl: 23, oldTotal: 65, deltaTotal: 23, last: 23 });
    expect(f.infoAfter).toBe(20); // the pipeline wrote the world snapshot back
    expect(formatCensus('fake', frames).join('\n')).toMatch(/true GL draws 23 .* old recorder rule \(sum of reads\) 65 \| delta rule \(sum of increments\) 23/);
  });
  it('take puts everything back: the gl methods, renderer.render and sceneManager.render are the originals again, and the handle is gone', () => {
    const w = world();
    const origRender = w.renderer.render, origSm = w.sm.render;
    w.run(installCensusJs());
    expect(w.gl.drawElements).not.toBe(w.origDrawElements);
    w.run(takeCensusJs());
    expect(w.gl.drawElements).toBe(w.origDrawElements);
    expect(Object.prototype.hasOwnProperty.call(w.renderer, 'render') && w.renderer.render === origRender).toBe(true);
    expect(w.sm.render).toBe(origSm);
    expect(w.run('window.__drawCensus === undefined')).toBe(true);
    expect(w.run(takeCensusJs())).toBeNull();
  });
  it('a page with no renderer throws and wraps nothing', () => {
    const w = world();
    (w.win.__ac as { sceneManager: { renderer: unknown } }).sceneManager.renderer = null;
    expect(() => w.run(installCensusJs())).toThrow(/no renderer/);
    expect(w.run('window.__drawCensus === undefined')).toBe(true);
  });
});

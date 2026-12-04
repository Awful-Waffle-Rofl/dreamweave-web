/**
 * Self-test for tools/lib/perf-frame-recorder.ts: the page task runs in a node:vm context against a fake page (fake scene,
 * renderer and FramePhaseTimer). No browser.
 * Usage: npx tsx tools/perf-frame-recorder.selftest.ts   (exit 1 on a failed check)
 */
import { runInNewContext } from 'node:vm';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import { COST_KEYS, CONTEXT_KEYS, costOf, installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type FrameRecording } from './lib/perf-frame-recorder.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fail++; console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`); } else console.log(`ok   ${name}`);
};

function fakePage() {
  let clock = 0;
  const scene = { updateMatrixWorld() { clock += 2; } };           // own method on the instance
  class Renderer { info = { render: { calls: 123, triangles: 4567 } }; render(s: typeof scene) { clock += 1; s.updateMatrixWorld(); clock += 3; } }
  const renderer = new Renderer();                                    // render lives on the prototype: install must not leave an own property
  class Timer { frames = 0; frameMs = new Float64Array(FRAME_PHASES.length); begin() { this.frames++; this.frameMs.fill(0); } }
  const fp = new Timer();
  const rafs: Array<(t: number) => void> = [];
  const win: Record<string, unknown> = {
    __ac: { framePhases: fp, sceneManager: { scene, renderer }, degradeLod: { controller: { degMul: 0.75 } },
      serverObjectManager: { getAllObjects: () => new Map([[1, 1], [2, 2], [3, 3]]) }, contentSize: { objects: 9 } },
  };
  const ctx = { window: win, performance: { now: () => clock }, requestAnimationFrame: (f: (t: number) => void) => { rafs.push(f); return rafs.length; }, Object, Math, Float64Array };
  const run = (js: string): unknown => runInNewContext(js, ctx);
  const frame = (): void => { fp.begin(); fp.frameMs[FRAME_PHASES.indexOf('anim')] = 5; renderer.render(scene); fp.frameMs[FRAME_PHASES.indexOf('render')] = 6; clock += 10; const f = rafs.shift(); if (f) f(clock); };
  return { scene, renderer, fp, win, run, frame, tick: (): void => { clock += 1; } };
}

const p = fakePage();
const origScene = p.scene.updateMatrixWorld, origBegin = Object.getOwnPropertyDescriptor(p.fp, 'begin');
eq('before install: render is not an own property of the renderer', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), false);
eq('install returns true', p.run(installFrameRecorderTask()), true);
eq('second install is a no-op', p.run(installFrameRecorderTask()), false);
eq('install wrapped scene.updateMatrixWorld', p.scene.updateMatrixWorld !== origScene, true);
eq('install wrapped renderer.render as an own property', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), true);
p.run(`window.__ac.framePhases.begin()`);          // first begin only starts the recording
for (let i = 0; i < 4; i++) p.frame();
const rec = p.run(readFrameRecorderTask()) as FrameRecording;
eq('recorded frames (last begin is still open)', rec.frames.length, 4);
eq('render.matrix = time inside updateMatrixWorld during render', rec.frames[1].cost['render.matrix'], 2);
eq('render.submit = render minus matrix', rec.frames[1].cost['render.submit'], 4);
eq('phase ms are copied (anim)', rec.frames[1].cost.anim, 5);
eq('cost keys are a subset of the declared ms keys', rec.frames.every((f) => Object.keys(f.cost).every((k) => COST_KEYS.includes(k))), true);
eq('every declared phase is a cost key', FRAME_PHASES.every((ph) => ph in rec.frames[1].cost), true);
eq('context holds the counts', rec.frames[1].context, { drawCalls: 123, triangles: 4567, degMul: 0.75 });
eq('no context key leaks into cost', rec.frames.every((f) => CONTEXT_KEYS.every((k) => !(k in f.cost))), true);
eq('no cost key leaks into context', rec.frames.every((f) => Object.keys(f.context).every((k) => (CONTEXT_KEYS as readonly string[]).includes(k))), true);
eq('session context (server objects, contentSize)', rec.context, { serverObjects: 3, contentSize: { objects: 9 } });
eq('costOf accepts a recorded frame', Object.keys(costOf(rec.frames[0])).length, COST_KEYS.length);
let threw = '';
try { costOf({ cost: { drawCalls: 123 }, context: {} }); } catch (e) { threw = (e as Error).message; }
eq('costOf refuses a count placed under cost', /not a ms key/.test(threw), true);
eq('reset drops frames but keeps recording', [p.run(resetFrameRecorderTask()), (p.run(readFrameRecorderTask()) as FrameRecording).frames.length], [true, 0]);
eq('uninstall returns true', p.run(uninstallFrameRecorderTask()), true);
eq('uninstall restored scene.updateMatrixWorld (same function)', p.scene.updateMatrixWorld, origScene);
eq('uninstall removed the own render property (prototype method back)', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), false);
eq('uninstall restored FramePhaseTimer.begin (no own property left)', [Object.prototype.hasOwnProperty.call(p.fp, 'begin'), origBegin === undefined], [false, true]);
eq('recorder handle removed', p.run('window.__perfRec === undefined'), true);
eq('uninstall twice is a no-op', p.run(uninstallFrameRecorderTask()), false);
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');

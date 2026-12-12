/**
 * The page, the browser flags and the event filter behind tests/fixtures/trace/ (the recorder is tools/gen-trace-fixture.ts). Kept apart so the filter that trimmed a committed
 * fixture is one function with one definition.
 *
 * The page the fixture was recorded from, and so the answers the tests may rely on BY CONSTRUCTION (not by anything read out of the trace):
 *   - a requestAnimationFrame loop whose callback `tick` calls `frameStep`; `frameStep` spins about 2 ms in `spin`, issues 20 gl.clearColor + gl.clear pairs on a WebGL2 canvas,
 *     and on every 10th frame (frame 0, 10, 20, ...) spins about 30 ms more;
 *   - those long frames therefore take the main thread past one vsync, and the frame after one is a catch-up frame run straight after it.
 */
import type { TraceEvent } from './trace-summary.ts';
import { redactDeep } from './trace-redact.ts';

export const FIXTURE_NAME = 'chromium-raf-webgl';
export const HITCH_EVERY = 10;
export const HITCH_MS = 30;
export const SPIN_MS = 2;
export const GL_PAIRS = 20;

export const FIXTURE_HTML = `<!doctype html><canvas id=c width=640 height=360></canvas><script>
const gl = document.getElementById('c').getContext('webgl2');
function spin(ms){const t=performance.now();while(performance.now()-t<ms);}
function frameStep(n){ spin(${SPIN_MS}); for(let i=0;i<${GL_PAIRS};i++){gl.clearColor(Math.random(),0,0,1);gl.clear(gl.COLOR_BUFFER_BIT);} if(n%${HITCH_EVERY}===0) spin(${HITCH_MS}); }
let n=0; function tick(){ frameStep(n++); requestAnimationFrame(tick);} requestAnimationFrame(tick);
</script>`;

/** SwiftShader because the machine that records the fixture has no GPU; --expose-gc is a leftover that costs nothing. */
export const FIXTURE_FLAGS = ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--js-flags=--expose-gc'];

const KEPT_THREADS = ['CrRendererMain', 'CrGpuMain', 'VizCompositorThread'];

/**
 * The kept events: every metadata event, everything on the renderer main thread, the GPU process main and viz threads, the compositor frame reporter, the display instants and the CPU
 * profile (whose chunks are written by another thread of the renderer process). The rest (mojo, raster workers, network, cc internals) is dropped only to keep the committed file
 * small; nothing is edited or synthesized.
 */
export function keepEvents(events: TraceEvent[]): TraceEvent[] {
  const name = new Map<string, string>();
  for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') name.set(`${e.pid}:${e.tid}`, (e.args as { name?: string }).name ?? '');
  return events.filter((e) => e.ph === 'M' || KEPT_THREADS.includes(name.get(`${e.pid}:${e.tid}`) ?? '') || e.name === 'PipelineReporter' || e.name === 'Display::FrameDisplayed' || e.name === 'Profile' || e.name === 'ProfileChunk');
}

/**
 * A time slice of a real trace, for a fixture recorded from the game itself (too big to commit whole): keepEvents, then only the events that overlap [fromUs, toUs] (trace clock). The metadata
 * events are all kept. CPU-profile events are kept from the start: a sample's time is the profile's start plus the running sum of the time deltas of every chunk before it, so dropping early
 * chunks would move the samples; chunks emitted more than `profileTailUs` after the slice are not needed and are dropped. Every string is REDACTED (trace-redact.ts: credential query parameters
 * such as the lab login in the game's page URL); nothing else is edited or synthesized.
 */
export function sliceEvents(events: TraceEvent[], fromUs: number, toUs: number, profileTailUs = 500_000): TraceEvent[] {
  return keepEvents(events).filter((e) => {
    if (e.ph === 'M') return true;
    if (e.name === 'Profile') return true;
    if (e.name === 'ProfileChunk') return e.ts <= toUs + profileTailUs;
    const end = e.ts + (typeof e.dur === 'number' ? e.dur : 0);
    return end >= fromUs && e.ts <= toUs;
  }).map((e) => redactDeep(e));
}

/**
 * DreamWeave perf (particle records on the card, `?gpuparticles=0` off): a world particle emitter whose blend needs no order is uploaded to the graphics card once per particle,
 * at its birth, and the vertex shader moves it; the CPU then writes one small header per drawn emitter per frame (packages/acgl2/README.md "Particle records on the card",
 * docs/superpowers/specs/2026-12-28-gpu-particles-design.md). On by default in DreamWeave since the live check of that design (section 6).
 *
 * Two levels. The PAGE switch is read once, at start: it decides whether acgl2 compiles the particle programs with the record branch and makes the record store. The live
 * override (`acDebug.setGpuParticles`) only sends every emitter down today's attribute path (false) or back to the store (true or null); it can never turn on what the page
 * did not build.
 */
import { pagePerfSwitch } from './perfSwitch.js';

export const GPU_PARTICLES_DREAMWEAVE_DEFAULT = true;
/** What this page built (`Acgl2Init.particleRecords`). */
export const gpuParticlesPage: () => boolean = pagePerfSwitch('gpuparticles', GPU_PARTICLES_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: false = the attribute path for every emitter, true / null = the store again, where the page built it. */
export function setGpuParticlesOverride(on: boolean | null): void { override = on; }
export function gpuParticlesOverride(): boolean | null { return override; }
/** Whether this frame's eligible emitters draw from records (`FrameInput.particleRecords`). */
export function gpuParticlesOn(): boolean { return gpuParticlesPage() && override !== false; }
/** What the acgl2 init gets from the page switch (dreamweave/acgl2/install.ts): nothing at all when it is off. */
export function gpuParticlesInit(): { particleRecords?: true } { return gpuParticlesPage() ? { particleRecords: true } : {}; }

/** What `acDebug.setGpuParticles` reads of an acgl2 instance (`Acgl2.particleStore`, `Acgl2.particles`). */
interface GpuParticlesSource {
  particleStore?: { usable: boolean; reason: string | null; stats: object } | null;
  particles?: { stats: { gpuEmitters: number; gpuBirths: number; gpuHoles: number; mergeableRuns: number } } | null;
}

/** The store's state and the last frame's counts. `usable` false with `reason`: this page draws every particle by the attribute path. */
export function gpuParticlesReport(instance: unknown): Record<string, unknown> {
  const a = (instance ?? null) as GpuParticlesSource | null;
  const store = a?.particleStore ?? null;
  const st = a?.particles?.stats;
  return {
    on: gpuParticlesOn(), override, usable: store?.usable ?? false,
    reason: store !== null ? store.reason : gpuParticlesPage() ? 'no acgl2 instance' : 'the page was opened with particle records off (?gpuparticles=0)',
    store: store !== null ? { ...store.stats } : null,
    frame: st ? { gpuEmitters: st.gpuEmitters, gpuBirths: st.gpuBirths, gpuHoles: st.gpuHoles, mergeableRuns: st.mergeableRuns } : null,
  };
}

/** The shader parameters an `Acgl2` builds its sources with, from the context's limits: the one rule for the instance and for a plan made before it (programPlan.ts). */
import { partsPerRow, surfacesPerRow, type Limits } from './gl/Capabilities.js';
import type { ShaderParams } from './shaders/common.js';

/** `particleGpu`: the particle records on the card are in use (particles/GpuStore.ts). The `linearTex` key is present only in the measurement mode, so the default object is exactly what it was. */
export function shaderParamsFor(limits: Limits, filterSpace: 'gamma' | 'linear', particleGpu = false): ShaderParams {
  return { partsPerRow: partsPerRow(limits), surfacesPerRow: surfacesPerRow(limits), ...(filterSpace === 'linear' ? { linearTex: true } : {}), ...(particleGpu ? { particleGpu: true } : {}) };
}

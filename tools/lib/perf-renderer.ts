/**
 * The WebGL renderer a perf run measured on: the page task that reads it, and the software-renderer check.
 *
 * A frame-time number from a software rasteriser (SwiftShader, llvmpipe, the Microsoft Basic Render Driver) says nothing about the real GPU, so a run on one is
 * refused. The string is UNMASKED_RENDERER_WEBGL through the page's own renderer (`sceneManager.renderer.getContext()`, the way tools/perf-soak.ts reads it),
 * recorded with the canvas drawing-buffer size and the device pixel ratio, because the same GPU at another resolution is another measurement.
 */
import type { PerfPage } from './perf-scenario.ts';

export interface RendererRecord {
  /** UNMASKED_RENDERER_WEBGL, or 'unknown' when the context exposes no WEBGL_debug_renderer_info (a masked renderer: recorded, not refused). */
  gpu: string;
  /** The canvas drawing-buffer size in device pixels. */
  canvas: { width: number; height: number };
  /** window.devicePixelRatio. */
  dpr: number;
  /** The renderer's own pixel ratio (three's getPixelRatio), or null when it does not answer. */
  pixelRatio: number | null;
  /** Whether `gpu` names a software rasteriser. */
  software: boolean;
}

/** Names that mean a CPU rasteriser. "software" alone is included because ANGLE reports "Software Adapter" for WARP. */
export const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render|basic render driver|software adapter|\bwarp\b|mesa offscreen|software/i;

export function isSoftwareRenderer(gpu: string): boolean {
  return SOFTWARE_RENDERER_RE.test(gpu);
}

/** Page expression answering `{ gpu, canvas, dpr, pixelRatio }` (no `software`: that is judged host-side by isSoftwareRenderer). */
export function readRendererJs(): string {
  return `(() => {
    const r = window.__ac && window.__ac.sceneManager && window.__ac.sceneManager.renderer;
    if (!r) throw new Error('renderer record: window.__ac.sceneManager.renderer is missing');
    const gl = typeof r.getContext === 'function' ? r.getContext() : null;
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    const gpu = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown';
    const c = r.domElement || {};
    return { gpu, canvas: { width: Number(c.width) || 0, height: Number(c.height) || 0 }, dpr: Number(window.devicePixelRatio) || 1,
      pixelRatio: typeof r.getPixelRatio === 'function' ? Number(r.getPixelRatio()) : null };
  })()`;
}

export async function readRenderer(page: PerfPage): Promise<RendererRecord> {
  const v = (await page.evaluate(readRendererJs())) as Omit<RendererRecord, 'software'>;
  if (!v || typeof v.gpu !== 'string') throw new Error('renderer record: the page answered no renderer string');
  return { ...v, software: isSoftwareRenderer(v.gpu) };
}

/** One line for the log and the summary. */
export function formatRenderer(r: RendererRecord): string {
  return `${r.gpu} (${r.software ? 'SOFTWARE' : 'hardware'}), canvas ${r.canvas.width}x${r.canvas.height}, dpr ${r.dpr}${r.pixelRatio === null ? '' : `, renderer pixel ratio ${r.pixelRatio}`}`;
}

/** What differs between two reads of the renderer (empty = the same): the string, the canvas size, the DPR and the pixel ratio. */
export function rendererChanges(a: RendererRecord, b: RendererRecord): string[] {
  const out: string[] = [];
  if (a.gpu !== b.gpu) out.push(`gpu ${a.gpu} -> ${b.gpu}`);
  if (a.canvas.width !== b.canvas.width || a.canvas.height !== b.canvas.height) out.push(`canvas ${a.canvas.width}x${a.canvas.height} -> ${b.canvas.width}x${b.canvas.height}`);
  if (a.dpr !== b.dpr) out.push(`dpr ${a.dpr} -> ${b.dpr}`);
  if (a.pixelRatio !== b.pixelRatio) out.push(`pixel ratio ${String(a.pixelRatio)} -> ${String(b.pixelRatio)}`);
  return out;
}

/** A GL context stand-in for a rig whose frames are acgl2's alone: the frame clears the target with raw GL, so every method is a no-op that answers undefined (`getParameter` answers null). */
export function noopGl(): WebGL2RenderingContext {
  const base: Record<string, unknown> = { FRAMEBUFFER_BINDING: 1, FRAMEBUFFER: 0x8d40, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400, SCISSOR_TEST: 0xc11, getParameter: () => null };
  return new Proxy(base, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : () => undefined) }) as unknown as WebGL2RenderingContext;
}

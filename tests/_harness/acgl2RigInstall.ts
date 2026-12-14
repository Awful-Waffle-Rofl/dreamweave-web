/**
 * The install tests were written when `?acgl2=1` switched acgl2 on. The page no longer reads a URL for that (the install takes the renderer choice, switch.ts `rendererChoice`),
 * so a rig keeps the spelling only to say "start enabled": it hands the install the one renderer choice and whether it starts on. Nothing here is how a page decides.
 */
import { rendererChoice, type RendererChoice } from '../../packages/renderer/src/dreamweave/acgl2/switch.ts';

/** The `choice` and `startEnabled` install deps for the rig spelling `search` (`?acgl2=1` = start enabled; anything else leaves the switch for `setEnabled`). */
export function rigInstall(search: string): { choice: RendererChoice; startEnabled: boolean } {
  return { choice: rendererChoice(), startEnabled: /^(1|true|on|yes)$/i.test(new URLSearchParams(search).get('acgl2') ?? '') };
}

/** A GL context stand-in for a rig whose frames are acgl2's alone: the frame clears the target with raw GL, so every method is a no-op that answers undefined (`getParameter` answers null). */
export function noopGl(): WebGL2RenderingContext {
  const base: Record<string, unknown> = { FRAMEBUFFER_BINDING: 1, FRAMEBUFFER: 0x8d40, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400, SCISSOR_TEST: 0xc11, getParameter: () => null };
  return new Proxy(base, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : () => undefined) }) as unknown as WebGL2RenderingContext;
}

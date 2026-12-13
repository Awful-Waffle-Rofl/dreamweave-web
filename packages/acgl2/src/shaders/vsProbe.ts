/**
 * H11 vertex-stage probe (debug only; `?acgl2vsprobe=<tokens>` on the host, `Acgl2.setVsProbe(spec)` here). Default none: every program and the
 * executor are byte-identical to a build without it. A probe BREAKS PIXELS on purpose: each token deletes one suspect from the `mesh` vertex
 * stage or the executor so the A/B can attribute the per-vertex / per-draw cost of the opaque pass.
 *
 *   scissor     a 1x1 scissor around the viewport centre for every executor run: rasteriser and fragment work vanish, vertex + setup + submission stay.
 *   fakeplace   no part-texture fetch and no block-offset fetch: the part is placed from `u_viewProj`'s clip-w row and the part index (an arrangement in front of
 *               the camera), so triangles stay on screen. Pairs with `fakefetch`, which places identically.
 *   fakefetch   the same placement, PLUS the five real texel fetches per vertex, consumed by a branch no real data can take, so the compiler cannot drop them.
 *               fakefetch - fakeplace = the cost of the part-matrix and block-offset fetches with the placement held equal.
 *   nosurf      the vertex stage does not fetch the surface record (the fragment stage still does).
 *   noattr      the vertex stage reads only a_pos (normal and uv are constants): fewer vertex attributes fetched, the 36-byte stride unchanged.
 *   noalu       the vertex stage skips the fog, the vertex light and the detail tiling (constant varyings).
 *   nouniform   the executor sets `u_draw` only for a program's first draw ever: no per-draw uniform call (and, as a side effect, every draw reads one part row).
 *   nodraw      the executor issues every state call and uniform but no drawElements: the draw submission and everything the GPU does with a draw is gone.
 *   noexec      the executor returns at once: no GL call at all for the lists (the CPU list work - cull, fill, feed - remains).
 *   all         scissor, fakeplace, nosurf, noattr, noalu and nouniform (not nodraw / noexec).
 */
export const VSP_SCISSOR = 1;
export const VSP_FAKEPLACE = 2;
export const VSP_FAKEFETCH = 4;
export const VSP_NOSURF = 8;
export const VSP_NOATTR = 16;
export const VSP_NOALU = 32;
export const VSP_NOUNIFORM = 64;
export const VSP_NODRAW = 128;
export const VSP_NOEXEC = 256;
/** The tokens that change the `mesh` vertex shader (the rest act in the executor). */
export const VSP_SHADER_MASK = VSP_FAKEPLACE | VSP_FAKEFETCH | VSP_NOSURF | VSP_NOATTR | VSP_NOALU;

const TOKENS: Readonly<Record<string, number>> = {
  scissor: VSP_SCISSOR, fakeplace: VSP_FAKEPLACE, fakefetch: VSP_FAKEFETCH, nosurf: VSP_NOSURF, noattr: VSP_NOATTR, noalu: VSP_NOALU, nouniform: VSP_NOUNIFORM, nodraw: VSP_NODRAW, noexec: VSP_NOEXEC,
  all: VSP_SCISSOR | VSP_FAKEPLACE | VSP_NOSURF | VSP_NOATTR | VSP_NOALU | VSP_NOUNIFORM,
};

/** The mask a spec names (tokens separated by `+`, `,`, `|` or whitespace - a `+` in a URL query arrives as a space - case-insensitive). `none`, empty and any unknown token give 0 for that token; `fakefetch` wins over `fakeplace`. */
export function parseVsProbe(spec: string | null | undefined): number {
  if (!spec) return 0;
  let m = 0;
  for (const w of spec.toLowerCase().split(/[+,|\s]+/)) m |= TOKENS[w.trim()] ?? 0;
  if ((m & VSP_FAKEFETCH) !== 0) m &= ~VSP_FAKEPLACE;
  return m;
}

/** The program name of the `mesh` variant for a mask's shader bits (`mesh` itself when none). */
export function meshProbeName(mask: number): string {
  const s = mask & VSP_SHADER_MASK;
  return s === 0 ? 'mesh' : `meshVp${s}`;
}

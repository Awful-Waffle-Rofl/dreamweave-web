/**
 * The four grass VERTEX stages (`grass`, `grassBlade`, `grassCard`, `grassShell`) with the edits of the distance-rule grass PR (P9) undone, for the tests that pin the grass text to its value from before
 * that PR (tests/verify-acgl2-grass-shadow.ts); the blade family then also goes through preGroundGrass. Shared so a later intentional edit is named once, here, instead of re-hashing the pins.
 *
 * That PR's deviations in these stages, each undone by one guarded replacement (it must match exactly the expected number of times, so any OTHER change to the source still fails the caller's comparison):
 *   1. the window grew from 8 x 8 cells (9 x 9 vertices) to 9 x 9 cells (10 x 10 vertices), so a hysteresis of one cell around the character is covered: the block sizes, the window's metre size, the cell and vertex strides;
 *   2. the lattice centre is the character, not the camera: a `relCam` (shell: `aRel`) line, and the geometry's horizontal position and the shadow tap use it instead of `rel` (shell: `p`);
 *   3. the comments of those two lines.
 */
import { expect } from 'vitest';

export const preAnchorGrass = (vertex: string): string => {
  const cut = (src: string, piece: string, by: string, n = 1): string => {
    expect(src.split(piece).length - 1, `${n} x ${JSON.stringify(piece.slice(0, 70))}`).toBe(n);
    return src.split(piece).join(by);
  };
  const shell = vertex.includes('vec2 aRel');
  let v = vertex;
  // 1. the window size
  v = cut(v, 'vec4 g_vtx[100];', 'vec4 g_vtx[81];');
  v = cut(v, 'vec4 g_cell[81];', 'vec4 g_cell[64];');
  v = cut(v, 'wl.x >= 216.0 || wl.y >= 216.0', 'wl.x >= 192.0 || wl.y >= 192.0');
  v = cut(v, 'g_cell[cc.x + cc.y * 9]', 'g_cell[cc.x + cc.y * 8]');
  v = cut(v, 'int vi = cc.x + cc.y * 10;', 'int vi = cc.x + cc.y * 9;');
  v = cut(v, 'g_vtx[vi + 10], vNE = g_vtx[vi + 11]', 'g_vtx[vi + 9], vNE = g_vtx[vi + 10]');
  if (shell) {
    // 2. the shell's quad: the camera-relative position and the shadow tap add the centre's offset to the camera
    v = cut(v, '  vec2 aRel = u_g[3].yz; // the centre minus the camera: a position relative to the camera is p + aRel\n', '');
    v = cut(v, 'vec3 pos = vec3(p.x + aRel.x, gy - u_g[1].z + shell * u_gS[3].y, p.y + aRel.y);', 'vec3 pos = vec3(p.x, gy - u_g[1].z + shell * u_gS[3].y, p.y);');
    v = cut(v, 'grassShadowVis(vec3(p.x + aRel.x, gy - u_g[1].z, p.y + aRel.y), nShell)', 'grassShadowVis(vec3(p.x, gy - u_g[1].z, p.y), nShell)', 0);
    expect(v).not.toContain('aRel');
  } else {
    v = cut(v, '  vec2 relCam = rel + u_g[3].yz; // relative to the camera, where the geometry is drawn\n', '');
    v = cut(v, 'vec2 horiz = relCam + ', 'vec2 horiz = rel + ');
    v = v.split('relCam.x').join('rel.x').split('relCam.y').join('rel.y'); // the shadow tap, in the receiver variants only
    expect(v).not.toContain('relCam');
  }
  // 3. the window's comment (the `grass` program only; the styled programs share their window read with the shell)
  if (!shell && v.includes('  // The window: the block of terrain data around the lattice centre.\n')) {
    v = cut(v, '  // The window: the block of terrain data around the lattice centre.\n', '  // The window: the 8 x 8 cell block of terrain data around the camera.\n');
  }
  if (v.includes("relative to the lattice centre (the character; the camera with no anchor), metres (east, north).")) {
    v = cut(v, "relative to the lattice centre (the character; the camera with no anchor), metres (east, north).", 'camera-relative metres (east, north).');
  }
  return v;
};

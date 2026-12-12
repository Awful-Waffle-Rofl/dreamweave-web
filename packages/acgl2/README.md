# @ac/acgl2

A three.js-free WebGL2 core for drawing Asheron's Call world geometry the way the retail client does: geometry and draw lists
prepared at load, a small program family, uniform buffers, texture arrays, a redundant-state cache, no scene graph. It shares
one GL context and depth buffer with three.js for now. `tools/check-acgl2-boundary.ts` fails CI if this package ever pulls
in `three` or `@ac/renderer`.

This is the GL core (M1-4). The world model (M1-5) and the host bridge (M1-6) build on it.

## Modules (`src/`)

| Module | What it is |
| --- | --- |
| `gl/GlStateCache.ts` | Shadow of the GL state the executor depends on; every setter compares first; `invalidate()` forgets everything; counts `glCalls`, program switches, texture binds, draws, triangles. |
| `gl/Capabilities.ts` | Device limits read once, optional `WEBGL_multi_draw` / `KHR_parallel_shader_compile`, sizes derived from the limits, and the startup self-check (`{ ok, reason }`). |
| `gl/MeshArena.ts` | One vertex buffer (32 B/vertex), one Uint32 index buffer with pre-offset indices, one VAO; free-list allocator (no compaction), doubling growth with a GPU-side copy. |
| `gl/TextureArrays.ts` | `TEXTURE_2D_ARRAY` buckets keyed by (width, height, wrap), plain RGBA8 (no sRGB decode on read), refcounted layers, full mip chains averaged in GAMMA space, limits from the device. |
| `gl/DataTextures.ts` | RGBA32F part-matrix texture and surface-record texture (layouts documented in the file), row-coalesced dirty uploads, pure packers. |
| `gl/Ubo.ts` | std140 `Frame` and `Blocks` packers (pure) and the two per-frame buffers. |
| `gl/ProgramSet.ts` | Compiles and links the whole family at init, polls `COMPLETION_STATUS_KHR`, never relinks. |
| `shaders/` | GLSL ES 3.00 sources for `land`, `mesh`, `punch` (+ `gl_DrawID` variants, compiled only when multidraw is switched on). RETAIL's colour model, not three's: gamma-space `texel * light`, per-vertex linear fog (see `common.ts`). |
| `draw/Executor.ts` | Runs a pre-built `Int32Array` draw list through the state cache, setting blend, depth test / func / mask, frontFace, alpha-to-coverage, stencil, cull, colour mask and polygon offset explicitly per pipeline; opt-in `coalesce` and `multidraw`. |
| `draw/Pipelines.ts` | The standard program + fixed-function state table a draw list indexes. |

## Checks

- Unit tests (fake context, `tests/_harness/acgl2FakeGl.ts`): `npx vitest run tests/verify-acgl2-*.ts`.
- Do the shaders compile and link in a real browser: `npx tsx tools/glsl-compile-check.ts --provider acgl2`.
- Does the core DRAW the right pixels on a real WebGL2 context (SwiftShader): `npx tsx tools/acgl2-gl-smoke.ts`. Both browser
  checks need a browser, so they run on the main PC, not through the sim queue.
- What three.js generates for the colour output and fog: `npx tsx tools/acgl2-capture-three-programs.ts`.

## Colour and fog: retail, not three.js

Retail's D3D9 fixed-function pipeline works in gamma space, and so does acgl2: textures are RGBA8 sampled with no sRGB decode,
mips are averaged in gamma space, the vertex light and `texel * light` are gamma-space, fog is mixed in the same space, and the
result is written as-is to any target that stores display-encoded values (the canvas, or the 8-bit RGBA8 scene target). Only a
linear HalfFloat HDR target takes the finished colour decoded once at the end (`Frame.fogParams.z = 0`). Sun, ambient and fog colours in the Frame block are retail's raw values.

Fog is retail's `FOGVERTEXMODE=LINEAR`: the VERTEX stage computes `(depth - near) / (far - near)` clamped, the fragment stage mixes
it. D3D interpolates that factor in screen space; the varying carries `vec2(f * w, w)` so the divide in the fragment stage recovers
the screen-space value exactly (GLSL ES 3.00 has no `noperspective`). three.js does something else (an sRGB round trip and a
per-fragment smoothstep): `tools/acgl2-capture-three-programs.ts` prints it, and `shaders/common.ts` says why acgl2 differs.

Depth: retail's Z compare is LESS (`zfuncVal`, SetSurface `0059c4d0`), so the standard pipelines use LESS. A redraw that must pass at
the depth a punch just stamped uses `PIPE_MESH_OPAQUE_LEQUAL`; every vertex shader declares `invariant gl_Position` so the two
programs produce the same depth.

## Host contract (the context is shared with three.js)

Around every acgl2 pass: `renderer.resetState()` AND `acgl2.invalidateGlState()` BEFORE our passes, `renderer.resetState()` AFTER
them, and `renderer.resetState()` after constructing `Acgl2`. The executor and the upload paths also set what three.js leaves
behind and our cache owns (frontFace, depth func, alpha-to-coverage, stencil test, the UNPACK_* pixel-store values), so a missed
reset cannot flip the world inside out or fail an upload; framebuffer, viewport, scissor box and bound buffers are the host's.

`resetState()` rebinds the CANVAS framebuffer and resets the viewport, so a host that draws into a render target must re-set that target
(`renderer.setRenderTarget(rt)`) after every `resetState()` and hand `drawOpaque` / `drawAlpha` the framebuffer and size it has bound.
The stencil buffer is the host's too: acgl2 draws with the target's own depth/stencil attachment, and the host's autoClear / clear is
what empties it.

**The mirror.** `FrameInput.view` (f64) carries the AC -> Y-up mirror (an eye-space x reflection) and `proj` is a plain perspective; the
meshes are wound for that and the executor's front face is fixed (CCW, back faces culled). A host whose camera carries the mirror in
its projection instead (dreamweave-web's CORE.18 `mirrorCameraX` puts a clip-x reflection into `camera.projectionMatrix`) converts:
view = diag(-1,1,1,1) * (camera view), proj = the projection with that reflection taken out again. `proj * view` is then the same clip
transform the host's own renderer draws with, which `tools/acgl2-host-world-smoke.ts` proves pixel-for-pixel (the host frame equals the
world model driven by its own convention, and its terrain covers the same pixels as three drawing the same terrain from the mirrored
camera). A host camera WITHOUT the mirror is not a case acgl2 supports; the dreamweave-web host keeps such a frame on three.

**Output encoding.** `FrameInput.outputSrgb` is true when the target stores display-encoded values: the canvas, and the dreamweave-web
Enhanced scene target in both its 8-bit and its HalfFloat form (it is sRGB-tagged and XR-flagged so three encodes into it); false only
for an ordinary linear target.

## Rules the code follows because a real driver enforces them

- A buffer ever bound to a non-element target can never be bound to `ELEMENT_ARRAY_BUFFER`: the arena's index buffer is created
  and written through `ELEMENT_ARRAY_BUFFER` with its VAO bound (the element binding is per VAO).
- `texSubImage3D` raises INVALID_OPERATION with `UNPACK_FLIP_Y_WEBGL` or `UNPACK_PREMULTIPLY_ALPHA_WEBGL` set, and flipped float rows
  put every part at the wrong row: every upload sets the pixel store first (shadowed in the cache).
- Raw GL calls outside the cache (uploads) call `cache.note()` so `stats.glCalls` is honest.

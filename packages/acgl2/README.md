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
| `gl/TextureArrays.ts` | `TEXTURE_2D_ARRAY` buckets keyed by (width, height, format, wrap), refcounted layers, full mip chains, limits from the device. |
| `gl/DataTextures.ts` | RGBA32F part-matrix texture and surface-record texture (layouts documented in the file), row-coalesced dirty uploads, pure packers. |
| `gl/Ubo.ts` | std140 `Frame` and `Blocks` packers (pure) and the two per-frame buffers. |
| `gl/ProgramSet.ts` | Compiles and links the whole family at init, polls `COMPLETION_STATUS_KHR`, never relinks. |
| `shaders/` | GLSL ES 3.00 sources for `land`, `mesh`, `punch` (+ `gl_DrawID` variants). The colour output and fog are copied from a capture of three's own program (see `common.ts`). |
| `draw/Executor.ts` | Runs a pre-built `Int32Array` draw list through the state cache; opt-in `coalesce` and `multidraw`. |
| `draw/Pipelines.ts` | The standard program + fixed-function state table a draw list indexes. |

## Checks

- Unit tests (fake context, `tests/_harness/acgl2FakeGl.ts`): `npx vitest run tests/verify-acgl2-*.ts`.
- Do the shaders compile and link in a real browser: `npx tsx tools/glsl-compile-check.ts --provider acgl2`.
- Does the core DRAW the right pixels on a real WebGL2 context (SwiftShader): `npx tsx tools/acgl2-gl-smoke.ts`. Both browser
  checks need a browser, so they run on the main PC, not through the sim queue.
- What three.js generates for the colour output and fog: `npx tsx tools/acgl2-capture-three-programs.ts`.

## Rules the code follows because a real driver enforces them

- A buffer ever bound to a non-element target can never be bound to `ELEMENT_ARRAY_BUFFER`: the arena's index buffer is created
  and written through `ELEMENT_ARRAY_BUFFER` with its VAO bound.
- Raw GL calls outside the cache (uploads) call `cache.note()` so `stats.glCalls` is honest.
- The host resets three.js's own GL state cache after constructing `Acgl2` and after any draw in between; `invalidateGlState()` is
  the matching call for this package's cache.

# Black-frame watcher

A debug tool for the owner's irregular single black frame (seen a handful of times, never reproduced). It records what was
true around the next one. It only reads: it never changes what the game draws. Off by default; with the switch off nothing
is installed.

## Turn it on and get the incidents out

- Open the page with `?blackframe=1` (a dev server or a URL-overrides build, like every `?name=1` perf switch), or in the
  console `acDebug.blackFrame(true)`.
- When the console shows `[dw-blackframe] incident #...`, type `/perfview blackframes` in chat (prints each incident and
  downloads `dwblackframes-<time>.json`), or copy `acDebug.blackFramesExport()` (one JSON string).

Other handles: `acDebug.blackFrames()` (incidents), `acDebug.blackFrame()` (counters), `acDebug.blackFramesClear()`,
`window.__ac.blackFrame` (the control: `on`, `enable()`, `disable()`, `incidents()`, `exportJson()`, `stats()`, `recent(n)`,
`events()`). A deployed build (`__DW_DIAG__` false) does not carry the watcher at all.

Soak: `npx tsx tools/perf-soak.ts --blackframe [--renderadapt]` loads the page with the watcher, counts incidents at each
sample, writes the export into the soak JSON as `blackFrames` and prints a summary (never a budget breach).
`--renderadapt` adds `?renderAdapt=1`: an automated browser turns dynamic resolution OFF
(`packages/renderer/src/scene/RenderScale.ts:88`, `navigator.webdriver`), and the owner's browser has it ON.

## What it records

Per drawn frame, in a ring of the last 240 (typed columns): frame index, time, dt, the sampled mean and peak
luminance and mean alpha, whether the world draw ran and why not (`canvas-hidden`, `portal-space`, `no-draw`,
`context-lost`, `threw`), draw calls and triangles, indoor view, canvas size and pixel ratio, texture-count delta, the
Enhanced pipeline's target-allocation counter (`GfxPipeline.allocEpoch`), the gfx preset, context loss, document visibility,
the portal and teleport state, and flags (`RESIZED_AFTER_DRAW`, `NON_WORLD_RENDER`, `TARGET_LEFT_BOUND`, ...).
Events (overlay mounted or unmounted or restyled, context lost or restored, resize, visibility, gfx and portal changes)
go to a second ring of 128.

The luminance is read AFTER the frame is composited to the canvas, at the end of the rAF task (a microtask scheduled by the
render wrapper), so a pixel-ratio step applied after the draw is seen. It reads 8 thin rows of the canvas into a pixel-pack
buffer behind a fence and reduces them to 8 x 32 samples when the fence has signalled, 1 to 3 frames later. The CPU never
waits on the GPU.

Cost, measured with a fake GL and the real `SceneManager` (so the JavaScript path, the sampler and a native 61 KB copy, but not the
driver's own `readPixels` and fence work): about 2.3 microseconds per frame, against a 200 microsecond limit; heap growth about
95 bytes per frame with the watcher on and under 1 byte with it off (`tests/verify-rend-per-frame-allocations.ts`). The page also
measures its own per-frame cost into the export (`stats.sampleCostUs`), which includes the driver calls on a real GPU.

## The rule (constants in `blackFrameWatcher.ts` `BLACK_FRAME_CONFIG`)

A frame is black when its mean luminance is under 0.004 and its brightest sample is under 0.03. It is an incident only when
the canvas was on screen for the player (not under the opaque portal tunnel) and the picture was bright just before: the
median of the previous 30 sampled frames is at least 0.03 (with at least 20 of them), and the sampled frame right before was
at least a quarter of that median. So a dark dungeon never reaches the baseline, a fade of 5 or more frames ends dim, and
black at startup has no baseline. Three more kinds are incidents on their own: a frame where the world draw did not run but
`renderer.render()` drew into the canvas, a draw that threw, and a frame that ended with a render target still bound.
After an incident the rule is quiet for 60 frames. Each incident keeps the ring at detection time, the next 60 frames, the
event ring and page facts (GPU, gfx, what covers the screen centre, the tracked overlays), up to 10 incidents.

## What it cannot see

- A black DOM overlay. The portal tunnel's backdrop (`#portal-space-tunnel`, opaque `#000`), the loading curtain and a
  modal scrim are not in the WebGL buffer. The overlay events and the portal/teleport flags beside each frame are how that
  class is ruled in or out: an incident row with `portalCovering` or an `overlay-*` event next to it points there, and a
  black frame with no overlay event and a bright sampled canvas is not a canvas problem.
- A compositor stall that repeats an old frame (the frame time `dt` shows a long frame, nothing more).
- A frame whose draw never started because `frameStep` threw earlier: no frame is recorded (a gap in `t`, a doubled `dt`).
- It has never seen a real black frame: the rule and thresholds are unproven against one.

## Recon: paths that can present a frame whose world was not drawn

Verified in this tree (`path:line`):

1. A pixel-ratio step after the draw, same task (leading suspect). `main.ts:23653` draws; `main.ts:23675` calls
   `frameSignals`, which calls `DynamicResolution.frame` (`scene/DynamicResolution.ts:435-443` `apply`), whose `onChange`
   (`scene/SceneManager.ts:211-213`) calls `renderer.setPixelRatio`. three 0.186 turns that into `setSize` and assigns
   `canvas.width` (`node_modules/three/src/renderers/WebGLRenderer.js:646`, `:683`). A canvas resize discards the drawing buffer,
   so the frame just drawn is replaced by an empty buffer before it is presented. The browser effect is unverified here
   (no live run). The window `resize` event is not the same case: it runs before rAF (`main.ts:2452`), and the draw follows.
   Dynamic resolution is off under automation (`scene/RenderScale.ts:88`), which is why no tool run has shown it.
2. The black DOM overlay class: `GameUI.mountPortalSpaceTunnel` mounts an opaque `#000` overlay; the owner reported a flash
   on portal entry on 2026-12-02 and `dreamweave/perf/PortalTunnelReveal.ts` hides it until the tunnel's first frame.
   Not in the canvas; the watcher logs overlay events and the portal state.
3. `SceneManager.render` skips a hidden canvas (`scene/SceneManager.ts:392`) and `main.ts:23642` skips the world while the
   portal covers it: the canvas keeps its last frame (not black unless it was resized, see 1).
4. `GfxPipeline.renderFrame`: a throw in `draw()` (`dreamweave/gfx/GfxPipeline.ts:392`) skips the composite
   (`GfxPipeline.ts:423`), so the canvas keeps its last frame. A hook `before` that throws is logged and the frame still draws.
5. Warm-up passes draw into the canvas (`scene/RendererWarmup.ts`, `setRenderTarget(null)`); `main.ts:23633` holds them
   while the tunnel reveal is pending. The watcher's `NON_WORLD_RENDER` flag catches a draw into the canvas without the world.
6. WebGL context loss: three's `render` returns at once while lost (`WebGLRenderer.js:1646`).

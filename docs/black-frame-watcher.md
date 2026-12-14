# Black-frame watcher

A debug tool for the owner's irregular single black frame (seen a handful of times, never reproduced). It records what was
true around the next one. It only reads: it never changes what the game draws. Off by default; with the switch off nothing
is installed.

## Turn it on and get the incidents out

- Open the page with `?blackframe=1` (a dev server or a URL-overrides build, like every `?name=1` perf switch), or in the
  console `acDebug.blackFrame(true)`. The `acDebug` and `window.__ac` handles exist only on the dev server, or on a URL-overrides
  build opened with `?debug` as well (`utils/debugTools.ts`): on a URL-overrides build WITHOUT `?debug` the watcher starts and
  prints its incident lines, but `acDebug.blackFrames*` and `window.__ac.blackFrame` are absent. `/perfview blackframes` needs a
  diagnostics page or a staff character (`scenarioCapture.ts`).
- When the console shows `[dw-blackframe] incident #...`, type `/perfview blackframes` in chat (prints each incident and
  downloads `dwblackframes-<time>.json`), or copy `acDebug.blackFramesExport()` (one JSON string).

Other handles: `acDebug.blackFrames()` (incidents), `acDebug.blackFrame()` (counters), `acDebug.blackFramesClear()`,
`window.__ac.blackFrame` (the control: `on`, `enable()`, `disable()`, `incidents()`, `exportJson()`, `stats()`, `recent(n)`,
`events()`). `disable()` then `enable()` keeps the earlier incidents (one watcher serves the whole page life); the baseline restarts
clean at each `enable()`. A deployed build (`__DW_DIAG__` false) does not carry the watcher: checked by building the dreamweave edition with
`VITE_ACJS_EDITION=dreamweave npx vite build --outDir <scratch> --emptyOutDir` (no `VITE_ACJS_URL_OVERRIDES`, about 25 seconds)
and grepping every output file: `dw-blackframe`, `PIXEL_RATIO_AFTER_DRAW`, `watcher-on`, `watcher-error`, `context-restored` and the
class names `BlackFrameWatcher`, `OverlayWatcher`, `PboRowSampler` each matched 0 files, while the same build with
`VITE_ACJS_URL_OVERRIDES=1` matched the first five in 2 files (the bundle and its source map). What a deployed bundle still holds is the
`/perfview blackframes` usage and branch text, which prints that the watcher is not on this page, and the `blackframe` switch name;
its source map embeds the text of `main.ts` and `perfSwitch.ts`, which mention the handles.

Soak: `npx tsx tools/perf-soak.ts --blackframe [--renderadapt]` loads the page with the watcher, counts incidents at each
sample, writes the export into the soak JSON as `blackFrames` and prints a summary (never a budget breach).
`--renderadapt` adds `?renderAdapt=1`: an automated browser turns dynamic resolution OFF
(`packages/renderer/src/scene/RenderScale.ts:88`, `navigator.webdriver`), and the owner's browser has it ON.

## What it records

Per drawn frame, in a ring of the last 240 (typed columns): frame index, time, dt, the sampled mean and peak
luminance and mean alpha, whether the world draw ran and why not (`canvas-hidden`, `portal-space`, `no-draw`,
`context-lost`, `threw`), draw calls and triangles, indoor view, canvas size and pixel ratio, texture-count delta, the
target-allocation counter (constant 0: the Enhanced pipeline owns no GPU targets under acgl2), the gfx preset, context loss, document visibility,
the portal and teleport state, and flags (`RESIZED_AFTER_DRAW`, `NON_WORLD_RENDER`, `TARGET_LEFT_BOUND`, ...).
Events (overlay mounted or unmounted or restyled, context lost or restored, resize, visibility, gfx and portal changes)
go to a second ring of 128.

The luminance is read AFTER the frame is composited to the canvas, at the end of the rAF task (a microtask scheduled by the
render wrapper), so a pixel-ratio step applied after the draw is seen. The read size is the real drawing buffer
(`gl.drawingBufferWidth/Height`), not the canvas attribute size. It queues 8 thin rows of the canvas into a pixel-pack
buffer behind a fence. The finished reads are collected at the START of the next frame, before that frame's draw, with
`clientWaitSync` at timeout 0 (the first poll carries the flush bit, so the fence is submitted without a wait); a read whose
fence has not signalled is simply collected a frame later, so results land 1 to 3 frames late and the CPU never waits on the
GPU. After a WebGL context loss the sampler drops every buffer and fence it held, and a restore starts a fresh sampler.

Cost, measured with a fake GL and the real `SceneManager` (so the JavaScript path, the sampler and a native 61 KB copy, but not the
driver's own `readPixels` and fence work): about 2.3 microseconds per frame, against a 200 microsecond limit; heap growth about
95 bytes per frame with the watcher on and under 1 byte with it off (`tests/verify-rend-per-frame-allocations.ts`). The page also
measures its own per-frame cost into the export (`stats.sampleCostUs`), which includes the driver calls on a real GPU.
The driver-side cost (the real `readPixels`, fence and `getBufferSubData` round trips) is UNMEASURED until a live run on a real
GPU: the 2.3 microsecond figure is JavaScript only, and `sampleCostUs` times main-thread calls, so it cannot show GPU-process
latency. A live run should compare frame-time medians with the watcher on and off, interleaved.

## Dynamic-resolution facts (observation only)

Each frame row carries `drChanges` (`DynamicResolution.changes`), `drDistance` (its draw-distance step) and `pixelRatioCalls` (calls
to `renderer.setPixelRatio` so far), and two flags: `drApplied` (the controller applied a step since the last frame ended, whether
or not the canvas size changed) and `PIXEL_RATIO_AFTER_DRAW` (`setPixelRatio` was called after this frame's world draw, in the
same task; three rewrites `canvas.width/height` on every call even for the same ratio, which may clear the buffer: browser
behaviour, unverified). `RESIZED_AFTER_DRAW` stays: the size really did change. The incident context repeats the controller's
counters. The hook is an observer on `renderer.setPixelRatio` that calls straight through; it never changes when the ratio is applied.

## The rule (constants in `blackFrameWatcher.ts` `BLACK_FRAME_CONFIG`)

A frame is black when its mean luminance is under 0.004 and its brightest sample is under 0.03. It is an incident only when
the canvas was on screen for the player (not under the opaque portal tunnel) and the picture was bright just before: the
median of the previous 30 sampled frames is at least 0.03 (with at least 20 of them), and the sampled frame right before was
at least a quarter of that median. So a dark dungeon never reaches the baseline, a fade of 5 or more frames ends dim, and
black at startup has no baseline. Three more kinds are incidents on their own: a frame where the world draw did not run but
`renderer.render()` drew into the canvas, a draw that threw, and a frame that ended with a render target still bound.
A canvas fade of 1 to 4 frames IS reported, by design: the frame before the black one is still at least a quarter of the baseline
median, so the rule reads it as a black flash. (The game's known fades are DOM overlays, which this rule cannot see.) After an
incident the rule is quiet for 60 frames. A watcher error (a throwing GL call) is logged as an event, never rethrown into the
game, and after 5 frames in a row with an error the watcher switches itself off and says so once. Each incident keeps the ring at detection time, the next 60 frames, the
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
2. The black DOM overlay class: the portal tunnel used to be a separate canvas in an opaque `#000` overlay (the owner reported a flash
   on portal entry on 2026-12-02). Since C9 the tunnel is acgl2's second viewport on the page canvas (`dreamweave/acgl2/portalTunnelHost.ts`),
   there is no overlay element, and the watcher logs the portal state.
3. `SceneManager.render` skips a hidden canvas (`scene/SceneManager.ts:392`) and `main.ts:23642` skips the world while the
   portal covers it: the canvas keeps its last frame (not black unless it was resized, see 1).
4. `GfxPipeline.renderFrame`: a throw in `draw()` still runs every entered hook's `after` and reaches the caller, so the canvas keeps its last frame (there is no composite step any more). A hook `before` that throws is logged and the frame still draws.
5. (Retired in C0w: three's `scene/RendererWarmup.ts` warm-up passes drew into the canvas under the cover; acgl2's cover-time
   upload settle (`Acgl2.settleUploads`) issues buffer and texture uploads only, no draw.) The watcher's `NON_WORLD_RENDER` flag still
   catches a draw into the canvas without the world.
6. WebGL context loss: three's `render` returns at once while lost (`WebGLRenderer.js:1646`).

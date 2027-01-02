# Ground cover implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** green ground, roads, rock and sand carry their own plants and stones at High, for less graphics time than today's grass.

**Architecture:** plants are drawn from small pictures made once by our own shape code. A capture program works each plant out once into a buffer, and one instanced draw reads it. Later, planting moves to once per
24 m tile with a list of the plants that exist, so a frame only lights and draws them.

**Tech stack:** TypeScript, WebGL2 (GLSL ES 3.00, transform feedback), vitest, the repo's fake GL and `glslEval` harnesses, `tools/glsl-compile-check.ts`, the sim queue.

**Spec:** `docs/superpowers/specs/2027-01-01-ground-cover-design.md`. Read it with this plan.

**Reference code (throwaway, read only):** local branch `spike/ground-cover`, commit `8f671a2ec`. `packages/acgl2/src/shaders/groundCover.ts` has the planting numbers, the picture shapes and the packed record.
`packages/acgl2/src/grass/GrassPass.ts` has a working capture, bake and list. Copy numbers and GLSL shapes. Do not copy its structure: it links programs itself, asks GL for state and builds strings every frame.

## Global constraints

- High only. No player setting. No change to ground textures or any client file. No new plants on marsh (4), patchy dirt (8), mossy rock (14) or any other ground the spec lists as unchanged.
- Nothing stands taller than 0.8 m. Nothing collides or can be selected.
- Style 8 stays in the table and keeps drawing exactly what it draws today. Its generated shader text may change only by moving text into a shared constant.
- Zero three.js in acgl2. Nothing allocated per frame once settled (existing `*-alloc` tests are the standard). No `gl.getParameter` or other GL question on a frame path. All binds go through `GlStateCache`.
- The pass may never break the world: a link failure or a throw turns ground cover off for the session with one warning (`Acgl2.grassFail`).
- New program names start with `grass`, so `registerProgram` binds the `Grass` block: `grassPlace`, `grassCover`, `grassBake`, and later `grassPlant`, `grassLight`.
- No new test may read source text from `packages/**` files (`tests/verify-test-suite-hygiene.ts`). Evaluate exported GLSL strings or drive the real class on the fake GL instead. ASCII only. The repository is public: no personal paths.
- Each pull request: `--repo Awful-Waffle-Rofl/dreamweave-web --base main`. Before it opens: `npx tsc -p tsconfig.json --noEmit`, `npx tsx tools/glsl-compile-check.ts --provider acgl2`, every `tests/verify-acgl2-*.ts`
  file, and the draw census check from the root `CLAUDE.md`, all through the sim queue.
- Read `CLAUDE.md`, `packages/acgl2/CLAUDE.md` and `tests/CLAUDE.md` before editing. Before a live run, read the `dw-live-runs` skill.

## Review focus

What the spec implies and a player is most likely to meet. Each has a test in the task named.

1. Recall or portal to a far place: every tile changes at once. No plant from the old place shows, and the new place fills nearest first (Task 5).
2. Walking into a dungeon or a building and out again: nothing draws inside, and the same plants are back outside without planting again (Task 5).
3. Switching High to Medium and back, or a changed reach or density, in the middle of a picture bake or a fence wait (Tasks 2 and 5).
4. Losing the graphics context at the same moments (Tasks 2 and 5).
5. Stones and gravel inside houses: the building-cell rule that keeps grass out applies to every kind (Task 4).

---

### Task 0 (P1): prove the plant list while running. Throwaway

Work on `spike/ground-cover` in its own worktree. Nothing here merges. It runs beside Task 1.

**Build, as look 21:** look 18, but planted per 24 m tile.

- A tile is one landcell. Its points are the world lattice points whose own (unmoved) position is in it. The patch move can carry a point into the next tile, so planting reads the 3 x 3 cells around the tile.
- Plant at most one tile a frame: capture, `copyBufferSubData` into a `STREAM_READ` buffer, `fenceSync`, `flush`. In a later frame, only when `clientWaitSync(sync, 0, 0)` has signalled, `getBufferSubData` from that
  second buffer, drop empty records, and `bufferSubData` the rest into one shared record buffer. Reading the captured buffer directly would make the Direct3D layer wait for the card.
- Each frame: one capture over the ranges of the tiles in view (one `drawArrays` per range inside one begin/end) works out distance, growth, light and shadow, then one instanced draw.
- Skip a tile whose ground grows nothing.

**Measure:** a new mode of `tools/spike/cover-live.ts`: run in a straight line for 60 s (the client's own movement, key held) on green and on sand, looks 8 and 21 interleaved in one page, at least three pairs of each. Record the worst
and mean time spent in list work per frame (`performance.now()` around it), mean processor time per frame, and frame times above 1.5 times the median. Then the standing cost at green, road, rock, sand and snow as before. Both cards:
`--machine midrange1` is the RX 570, `--machine alt` the RTX 4060.

```
sim submit --class exclusive --machine midrange1 --budget 30m --scene 0:0xA6B3 --scene 0:0x9056 --source commit:<sha> --repo dreamweave-web --no-page \
  --pull runs-acgl2/p1 --label p1-run -- bash tools/acgl2-live-twin.sh npx tsx tools/spike/cover-live.ts --out runs-acgl2/p1 <flags>
```

- [ ] **Pass**, on the RX 570: no frame over 1 ms of list work, mean processor time up by no more than 0.1 ms against look 8, graphics time at each of the five spots at or below look 8. Report the RTX 4060 numbers beside it.
- [ ] Record ten seconds of each run as frames at 10 per second and look for plants appearing, vanishing or jumping.
- [ ] Result goes in a table with every number, passed or not. If it fails, Task 5 is dropped and the owner is asked about rock and sand.

### Task 1 (W1): programs that capture

**Files:** modify `packages/acgl2/src/shaders/index.ts`, `gl/ProgramSet.ts`, `gl/ProgramBank.ts`, `programPlan.ts`, `tools/lib/glsl-check.ts` and its acgl2 provider, `tests/_harness/acgl2FakeGl.ts`. Test: `tests/verify-acgl2-capture-programs.ts`.

**Produces:** `ProgramSource.feedback?: readonly string[]`, `ProgramBankSpec.feedback?: readonly string[]`. A source with `feedback` is linked with `gl.transformFeedbackVaryings(program, feedback, gl.INTERLEAVED_ATTRIBS)` between
`attachShader` and `linkProgram`, in the set and in the bank. `lookCopy` carries the field.

- [ ] Write the failing tests:
  - a `ProgramSet` over `{ name: 'grassPlace', vertex, fragment, feedback: ['o_a0', 'o_a1'] }` records the call order attach, attach, varyings, link, with and without a link queue;
  - a source without `feedback` makes no `transformFeedbackVaryings` call;
  - two bank entries with equal text and different `feedback` are two programs, and a claim never returns the one with the other list;
  - `programPlanSteps` passes `feedback` through.
- [ ] Run `tests/verify-acgl2-capture-programs.ts`: it fails on the missing call.
- [ ] Implement. The bank's `sceneKey` appends `\0` and the joined names only when there are any, so today's keys do not change. Update the comment at the top of `ProgramBank.ts`. The compile check links with the varyings too.
- [ ] Run the new file, `verify-acgl2-program-plan.ts`, `verify-acgl2-link-queue*.ts` and the compile check: pass. Commit.

### Task 2 (W1): plant pictures

**Files:** create `packages/acgl2/src/shaders/plantPictures.ts`, `packages/acgl2/src/grass/PlantPictures.ts`. Modify `gl/ProgramRegister.ts`. Test: `tests/verify-acgl2-plant-pictures.ts`.

**Produces:**

```ts
// shaders/plantPictures.ts
export const PLANT_SIZE = 128;
export type PlantPicture = 'short' | 'verge' | 'dry' | 'seed' | 'flower' | 'clover' | 'cloverHead' | 'broad' | 'fern' | 'twig' | 'brush' | 'gravel';
export const PLANT_PICTURES: Readonly<Record<PlantPicture, { first: number; count: number; /* and what the bake needs */ }>>;
export const PLANT_LAYERS: number;            // at most 32
export function plantBakeSource(): ProgramSource; // name 'grassBake'
// grass/PlantPictures.ts
export const PLANT_BAKE_PER_FRAME = 4;
export class PlantPictures {
  constructor(d: { gl: WebGL2RenderingContext; cache: GlStateCache; executor: Executor });
  step(prog: LinkedProgram): boolean;         // draws up to PLANT_BAKE_PER_FRAME pictures, all mip sizes; true once all are drawn
  get texture(): WebGLTexture | null;         // null until all are drawn
  contextLost(): void;
  dispose(): void;
}
```

Pictures: those the approved look uses. Leave out the spike's frost, cactus, litter, dune and ice shapes. Texel: red, green and blue are the shares of plant colour, accent and flower centre, premultiplied by coverage in alpha. Each mip size is
drawn by the shape code at its own sharpness, never `generateMipmap`. 4x anisotropic filtering where the context has it. Sampler `u_plants` sits on `TEX_UNIT_ARRAY` (all 16 units are taken), set by name in `registerProgram`, always
bound through the cache. `step` runs in the frame's preparation, before a frame target is bound, and restores the framebuffer and viewport the way `particles/GpuStore.ts` `flush` does.

- [ ] Write the failing tests: layers are contiguous from 0, do not overlap and add up to `PLANT_LAYERS <= 32`; `step` draws 4 pictures x 8 sizes, `texture` stays null until the last; viewport and framebuffer are as before after each step; losing the
  context or disposing halfway and starting again draws every picture again and leaks no texture or framebuffer; a settled pass calls no GL.
- [ ] Implement. Run the file and the compile check: pass. Commit.

### Task 3 (W1): today's grass, each plant worked out once, drawn from pictures

**Files:** create `packages/acgl2/src/shaders/groundCover.ts`, `packages/acgl2/src/grass/CoverCapture.ts`. Modify `grass/contract.ts`, `grass/GrassPass.ts`, `shaders/grassStyles.ts`, `shaders/index.ts`, `shaders/gradeInline.ts`, `gl/LinkQueue.ts` (cost
table), `index.ts`, `packages/renderer/src/dreamweave/acgl2/switch.ts` (the style range in its comment). Test: `tests/verify-acgl2-ground-cover.ts`, and the existing grass tests that pin the look list or the default.

**Consumes:** Tasks 1 and 2.

**Produces:**

```ts
// grass/contract.ts
GrassStyleProgram gains 'grassCover'; GRASS_PROGRAM_BITS.grassCover = 16; GrassStyleDef gains coverFarM: number (0 = off)
GRASS_STYLES[9] = { ...row 8, name: 'ground cover', program: 'grassCover', coverFarM: 26 }; GRASS_DEFAULT_STYLE = 9
// shaders/groundCover.ts
export const COVER_FEEDBACK: readonly string[]; export const COVER_POINT_BYTES = 64;
export function coverPlaceSource(receive: boolean): ProgramSource;  // 'grassPlace', feedback COVER_FEEDBACK
export function coverDrawSource(): ProgramSource;                   // 'grassCover', reads the record as per-instance attributes 0 to 3
// grass/CoverCapture.ts
export class CoverCapture { ensure(points: number): void; run(draw: () => void): void; readonly vao: WebGLVertexArrayObject | null; contextLost(): void; dispose(): void }
```

`grassProgramSources` turns the one style program `grassCover` into three sources: `grassPlace`, `grassCover`, `grassBake`. `GrassDeps.program` takes any of those names.

**Same plants, same places** comes from shared text, not from a copy: move the part of `grassCardVertex` from the hash to `grow`, lean, normal, light and tint into one exported GLSL constant that both programs include.

- [ ] Write the failing tests:
  - row 9 equals row 8 in every placement field, and is the default; the table has ten looks;
  - a frame with style 9 makes one capture over the whole lattice with `RASTERIZER_DISCARD` on, then exactly one instanced draw of 18 vertices by the same count, and leaves no transform feedback object, discard flag or feedback buffer bound;
  - style 8 still draws with `grassCard` and no capture;
  - nothing draws until the pictures are ready, and the previous look keeps drawing until then on a live switch;
  - a throw in the capture turns the pass off once and the world draws on;
  - no allocation per frame after the first 60 frames.
- [ ] Implement. Past `coverFarM` the second and third card narrow away over 0.75 to 1.25 times that distance. Light and the five-tap shadow are worked out in the capture, every frame.
- [ ] Update the existing tests that name nine looks or style 8 as the default. Change expected values only: loosen nothing.
- [ ] Run every `verify-acgl2-*` file, tsc and the compile check: pass. Commit.
- [ ] Live, paired, style 9 against 8 at 64 m: at least 0.3 ms cheaper on green on the RX 570, no measurable processor time. Stills at noon, dusk and night of green, road and forest: the same plants stand in the same places. A walk under moving tree
  shade shows no flash.
- [ ] Code review, fixes, pull request 1 (with the spec and this plan).

### Task 4 (W2): the looks

**Files:** create `packages/acgl2/src/shaders/coverPlants.ts`. Modify `shaders/groundCover.ts`, `shaders/grassGround.ts`. Test: `tests/verify-acgl2-cover-plants.ts`.

**Consumes:** Task 3's record and pictures.

**Produces**, as exported GLSL strings written in the subset `glslEval` runs (floats, no structs):

```glsl
// 0 nothing, 1 green plant as today, 2 road, 3 rock, 4 sand
float coverRule(float ty, float ro, float rnd, float keep, float a);
float coverHeight(float size, float vary);   // min(size * vary, 0.8)
```

and `drawnGround(...)`, which gives the land type picked at the point (before any road), its texture layer and the road's opacity `ro` (1 on a full-road cell, where the type is the nearest corner's).

`coverRule`, in order: green type (1, 3, 9, 21, 28), `0.04 < ro <= 0.8` and `a < 0.5` gives 2; `rnd < keep` gives 1; type 15, 2 or 27 gives 0; `ro > 0.8` gives 2; types 0, 13, 23, 24, 26, 30, 31 give 3; types 10, 11, 12 give 4; else 0. `keep` is today's
density after the ground gate and patch weight.

Kinds, sizes, colours and shares: `plantAt` at `8f671a2ec`, the green, road (type 32), bare rock and sand `opt == 2` branches, and the eight-place step in `main` that moves a road point to the darkest spot near it. Types 4, 8 and 14 with rule 1 are plain
tufts as today. Road, rock and sand points use their own random number, `u01(gHash(h0 ^ 0x6d2b79f5u))`, for density and thinning: `rnd` is already known to be above `keep` there. The `GRASS_ROAD_CUTOFF` gate applies to rule 1 only, in the vertex stage, and
the cover fragment has no road discard. The building-cell gate comes before every rule.

- [ ] Write the failing tests over `coverRule`, every type 0 to 31:
  - `rnd < keep` and `ro <= 0.04` gives 1 for every type;
  - with `rnd >= keep`, types 15, 2 and 27 give 0 at `ro` 0, 0.5 and 1; every type the spec lists as unchanged gives 0 at `ro` 0;
  - `ro` 1 gives 2 on every type but 15, 2 and 27;
  - `coverHeight` never exceeds 0.8 and leaves 0.38 x 1 alone;
  - total plants per square metre on green within 3 percent of style 8 over 200 x 200 m (the twin in `verify-acgl2-grass-patches.ts`).
- [ ] Add a check to the GL smoke page that captures a small known scene and reads the records back: a building cell holds no record of any kind, a road cell holds only gravel and stones, a snow cell with a road holds none.
- [ ] Implement, run as in Task 3, commit.
- [ ] Live stills of green, road, rock, sand and snow at noon and night beside the approved ones. Cost at the five spots on both cards.
- [ ] Code review, fixes, pull request 2. Its body carries the cost table.

### Task 5 (W3): planted tiles and the list. Only if Task 0 passed

**Files:** create `packages/acgl2/src/grass/CoverTiles.ts` (bookkeeping, no GL), `packages/acgl2/src/grass/CoverList.ts` (GL). Modify `grass/GrassField.ts`, `shaders/groundCover.ts`, `grass/GrassPass.ts`, `grass/contract.ts`. Tests:
`tests/verify-acgl2-cover-tiles.ts`, `tests/verify-acgl2-cover-list.ts`.

**Produces:**

```ts
// GrassField: constructor(cells = GRASS_WIN_CELLS, back = GRASS_WIN_BACK); a tile is planted with (3, 1)
export interface CoverTile { readonly cellX: number; readonly cellZ: number; first: number; count: number }
export class CoverTiles {
  constructor(capacityRecords: number);
  want(x: number, z: number, reachM: number): boolean;     // tiles within reach plus one; true when the set changed
  next(): CoverTile | null;                                // nearest wanted tile not planted
  start(t: CoverTile, signature: number): number;          // ticket
  finish(ticket: number, count: number): number;           // first record, or -1: the tile left or changed
  check(t: CoverTile, signature: number): void;            // a different signature plants it again; the old plants draw until then
  ranges(out: Int32Array): number;                         // merged [first, count] pairs of the tiles in view
  clear(): void;
}
// contract.ts
GrassInput.list?: boolean   // false = Task 3's whole-lattice capture; knobs.grassList, for the paired runs
GrassStats gains tiles, tilesWaiting, listMs
```

- The place program splits: `grassPlant` (once per tile: position, kind, size, colours, random numbers, no light) and `grassLight` (every frame: distance, growth, light, shadow; writes Task 3's record, so the draw does not change).
- The signature covers the tile's 3 x 3 cells: heights, types, road bits, buildings and whether the land has the block at full detail. A tile is planted only when its block and the neighbours it reads have a slot at full detail and the
  ground textures are in. When the world's terrain counter moves, check at most 8 tiles a frame.
- A tile is skipped without planting when its four corners are all snow or ice, or when no corner grows anything and none has a road bit.
- Reading back follows Task 0. A failed wait, or a throw while reading, sets the list off for the session and Task 3's capture takes over.

- [ ] Write the failing tests for `CoverTiles`: an empty tile takes no records; a changed signature plants again and frees the old part once the new one is in; a tile leaving frees its part; a result for a tile that left is refused; a jump of 5 km leaves no
  tile of the old place in `ranges` on the same frame and `next` gives the nearest first; 10 minutes of walking back and forth never runs out of room and never grows memory.
- [ ] Write the failing tests for `CoverList` on the fake GL: no `getBufferSubData` before the fence has signalled; at most one capture and one read back a frame; `clientWaitSync` is called with timeout 0; leaving the landscape for 600 frames and coming back plants
  nothing again; context loss, a style change and a reach change during a wait start over cleanly; a failed wait falls back to the whole-lattice capture; no allocation per frame once settled.
- [ ] Add a test that the patch move never exceeds 24 m (`varyShiftM`, `varyPull`), so 3 x 3 cells are enough.
- [ ] Implement, run as in Task 3, commit.
- [ ] Live: Task 0's measurements on the real build, same bars.
- [ ] Code review, fixes, pull request 3.

### Task 6 (G1, L1): final check and landing

- [ ] On main with all three merged: paired cost at the five spots on both cards, a 60 s run on green and on sand, a hilly road, noon, dusk and night, relog, recall, dungeon in and out, High to Medium and back.
- [ ] Every ground at or below style 8 on the RX 570 (or the owner's answer, if Task 0 failed), not measurably dearer on the RTX 4060.
- [ ] Stills and one running clip to the owner before release. Clean up the spike worktree after that.

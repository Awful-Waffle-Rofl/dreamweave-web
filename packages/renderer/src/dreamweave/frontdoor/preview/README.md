# Front door character preview

A live 3D paper doll for the DreamWeave front door. It runs in a DOM page before the game engine exists. It is
fed piece by piece from the hosted character-creation set (`docs/chargen-set.md`; the format is
`../../chargenSet/format.ts`).

| file | what |
|---|---|
| `kit.ts` | `createCharacterPreview` / `createLookPreview`: its own WebGLRenderer on your canvas, camera, light, idle animation, input, resize, context loss |
| `controller.ts` | what is shown and when: latest request wins, the last complete figure is held, status events, intent prefetch |
| `figure.ts` | the renderer stack over a resident DAT, the build ids (the set tool's own id functions), the look snapshot path |
| `fetcher.ts` | pointer / pack / object fetches: verify, de-duplicate, cache, retry |
| `intent.ts` | the 150 ms rest detector and the Save-Data / slow-connection policy |
| `dev/` | a dev page with heritage, sex and option controls (see "Dev page" below) |

## API

```ts
import { createCharacterPreview, createLookPreview } from './dreamweave/frontdoor/preview/index.js';

const preview = createCharacterPreview(canvas, { baseUrl: '/' });   // the set at <baseUrl>chargen/v1/
preview.onStatus((s) => spinner.hidden = s.state !== 'loading');
await preview.setAppearance(heritage, gender, creatorCharacterInfo(creator).appearance);
preview.prefetchIntent({ shirtStyle: 3 });   // pointer / focus rests on an option
preview.prefetchIntent(null);                // it left
preview.rotate(Math.PI / 8);                 // radians, positive = clockwise from above
preview.zoom(1);                             // notches: + towards the face, - towards the full body
preview.dispose();

const select = createLookPreview(canvas2, { fetcher: preview.debug.fetcher });  // share caches if both are up
await select.setLook({ heritage, gender, setup, palette, sub_palettes, texture_changes, anim_parts });
```

- `appearanceInfo` is the creator's shape: `AppearanceInfo` from `@ac/shared`, as
  `dreamweave/onboarding/encode.ts` `creatorCharacterInfo(c).appearance` builds it.
- Options: `baseUrl` (runtime config, default same-origin `/`), `fetcher` (share one between previews),
  `fetch` (injected), `input` (drag and wheel on the canvas, default on), `zoomedIn` (start on the face).
- `setAppearance` / `setLook` resolve once the request settles (shown, replaced by a newer one, or failed).
  They never reject: failures arrive as a status.

### Status events

| state | when |
|---|---|
| `loading` | a request has been in flight for 150 ms (a warm click never emits it) |
| `ready` | its figure is on screen |
| `partial` | a look's pieces were not all in the set: those fell back to the base figure (`dropped` counts them) |
| `unavailable` | the request failed (network, hash, missing pack): the previous figure stays (`reason`) |

The last complete figure stays on screen while a new one's pieces are in flight. Only the latest request is
ever shown.

### Look snapshots

`CharacterLook` is `{ heritage, gender, setup, palette, sub_palettes: [{ palette, offset, length }],
texture_changes: [{ part, old, new }], anim_parts: [{ part, model }] }`. `sub_palettes[].offset/length` are
WIRE bytes. The kit multiplies them by 8 (`SUBPALETTE_WIRE_SCALE`), because webAC's parsed ranges are the
bytes x 8 (`models/AppearanceOverrides.ts`). `heritage` + `gender` pick the set's pack. The set only carries
starter pieces, so worn non-starter gear is dropped piece by piece: a missing part keeps the setup's own
part, a missing texture keeps the part's surface, and a missing sub-palette leaves its range on the base
palette. The status is then `partial`, and nothing is requested for the missing pieces.

## Network behaviour

- Nothing is requested until the first `setAppearance` / `setLook` / `prefetchIntent`. The caller owns the
  consent gate: the set is game data (CLAUDE.md hard rules, `docs/chargen-set.md`).
- `pointer.json` uses `cache: 'no-cache'`. Packs and objects use default caching (immutable content-hash
  names). In memory, objects are kept by hash, and requests in flight are shared.
- Every payload is inflated (`DecompressionStream`) and checked with SHA-256 (`crypto.subtle`, or the
  format's pure-TS hash). A mismatch is rejected and never retried. Network errors and 408/425/429/5xx are
  retried with backoff (4 attempts, 250 ms doubling). Other statuses fail at once.
- A first figure costs the pointer, the heritage + sex pack and its big files, in one parallel batch. An
  option click costs only the big files that option's build adds.
- Intent prefetch fires after the pointer or keyboard has rested 150 ms on one option, and fetches only
  that option's pieces. It is off when `navigator.connection.saveData` is set or `effectiveType` is
  `slow-2g`, `2g` or `3g`. A heritage / sex intent fetches that pack and its default figure.

## Rendering

The figure is built over the kit's own `DatDatabase(DatResidentSource)` by `CharacterModelBuilder` (looks go
through `buildAppearanceOverrides` and `SetupModelRenderer.createSetupMeshWithOverrides`). It is drawn as
gmCG3DView does:
- CreatureMode ambient 0.3 and one distant light (`CreatureViewRender.buildCreatureModeScene`);
- the mirrored CreatureMode camera (`CreatureViewCamera.placeCreatureModeCamera`), lerped between the
  full-body and face positions of `ChargenAppearanceView`;
- `ChargenViewAnimator`: the idle loop while zoomed out, the rest pose past half zoom (retail: zoomed in =
  StopAnimation).

The kit also handles the rest of its own lifecycle:
- A `ResizeObserver` keeps the drawing buffer at CSS size x `devicePixelRatio`.
- On WebGL context loss, drawing pauses. On restore it resumes, and three re-uploads.
- `dispose()` frees what the kit created: listeners, the loop, the figure, materials, textures and the
  renderer. It does not force context loss on your canvas.

## Dev page

```
DW_CHARGEN_SET_DIR=/path/to/generated/out npx vite --config tools/frontdoor-preview-dev.vite.config.ts
open http://localhost:3000/src/dreamweave/frontdoor/preview/dev/index.html?pair=1:1
```

The dev config maps `/chargen/v1/*` to `$DW_CHARGEN_SET_DIR/chargen/v1/*`, for `vite` serve only. The set is
never committed or bundled. Query parameters:
- `?pair=<heritage>:<gender>` picks the heritage and sex;
- any `AppearanceInfo` field sets that field (`&shirtColor=2&shirtHue=0.5`);
- `&zoom=<notches>` sets the zoom.

`window.__dwPreview` exposes the kit and its status history to probes.

## Tests

- `tests/verify-frontdoor-preview-fetcher.ts` runs without dats. It covers the fetcher against a synthetic
  set (request counts, de-duplication, hash rejection, retry/backoff, 404), the intent policy, the
  controller (hold, spinner delay, latest wins, failure) and the look filter.
- `tests/verify-frontdoor-preview-coverage.ts` is LOCAL ONLY (it needs `ACJS_DAT_DIR`). It walks every
  heritage + sex and every option value through this kit's fetch-then-build path. The DAT it reads holds only
  what the fetcher requested. It also runs `setLook` (`ready` and `partial`) and a wire-level mutation (one
  dep dropped from a re-packed index must fail). With `ACJS_CHARGEN_SET_DIR` it also compares the on-disk
  pointer with a fresh build.

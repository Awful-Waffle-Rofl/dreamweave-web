# DreamWeave world map picture set

DreamWeave hosts ONE baked picture of the landscape, plus a downscaled overview, on its own server, fetched by the
browser when the player opens the world map. The generated set is never committed to this repository. Deploying it
is owner-only.

Owner exception, 2026-12-04: this is world data (it is rendered from `cell.dat`), which the hard rule otherwise
forbids hosting. The owner approved this single set, hosted the way the chargen set is (see `docs/chargen-set.md`).
The exception is recorded in the world map exception under CLAUDE.md "Hard rules". Nothing else from `cell.dat` or
`portal.dat` is hosted, and the client requests the set only after the player's dat consent, like every other
game-data request.

## What it is

- One full picture, JPEG, about 3.7 MB, 2 px per landscape cell (4080 x 4080), plus a 1020 px overview, about 0.3 MB.
- Rendered from the pinned `cell.dat` and `portal.dat` (`DAT_PINS` in `packages/renderer/src/dreamweave/files/pins.ts`)
  by `npm run world-map` (`tools/build-world-map.ts`). A run measured 13.6 s.
- The wire format (the contract) is `packages/renderer/src/dreamweave/map/worldMapFormat.ts`.

## Bake versions

`pointer.json` carries `bake`, the bake algorithm's version (`WORLD_MAP_BAKE_VERSION`).

- 2 (2026-12-05): the world's outermost vertex ring copies its inward neighbour. In the DATs that ring is not sea
  (type 11 on the west edge, types 6 and 11 on the south edge), so bake 1 left a one pixel land-coloured strip down the
  west side of the picture and along its south side, a thin line inside the ocean, and the JPEG encoder spread faint
  ringing over the 8 x 8 block holding it. A client keeps working with a bake-1 set: on load it repairs the west
  columns 0-7 and the last block of rows (`worldMapEdge.ts`) by snapping every pixel near the sea colour to exactly the
  sea colour, and giving a non-sea strip pixel its inward neighbour. That repair is APPROXIMATE (sea pixels land within
  about 1 of the re-bake; a coast pixel within L1 40 of the sea colour is flattened to sea, and a strip pixel on a real coast stays approximate); only a re-bake and upload (owner) is exact.

## Regenerate and upload (owner)

```
npm run world-map -- --dats /path/to/dat/dir --out /path/outside/the/repo
```

- The inputs must be the pinned end-of-retail files; the tool refuses any DAT whose full SHA-256 does not match
  `DAT_PINS`.
- `--out` must be outside any git work tree; the tool refuses otherwise. It writes `<out>/worldmap/v1/<sha>.jpg` (the
  full image and the overview) and `pointer.json`.
- Upload the `<sha256>.jpg` files first and `pointer.json` last, so a reader never sees a pointer naming an image that
  is not there yet. A new set never overwrites an old image (names are content hashes). Copy the tree to the web host's
  directory that is served at `/worldmap/v1/` (the same mount mechanism the chargen set uses; the compose file that
  mounts it lives in the server repo, not here).

## Output tree

```
<out>/worldmap/v1/pointer.json     no-cache; names the current images, and the cell + portal pins they were rendered from
<out>/worldmap/v1/<sha256>.jpg     immutable; the full map and the overview
```

Every image name is the lower-case hex SHA-256 of the stored JPEG bytes. The reader checks the pointer's pins against
`DAT_PINS` and refuses a pointer built from other files.

## Serving

| path | Cache-Control |
|---|---|
| `worldmap/v1/pointer.json` | `no-cache` |
| `worldmap/v1/*.jpg` | `public, max-age=31536000, immutable` |

These headers are in `deploy/web/Caddyfile`. They cover only the default `/worldmap/v1/` mount: a non-default prefix
(for example `/maps/worldmap/v1/`) needs its own header lines. Never put the set under `/assets/`, because `/assets/*`
is immutable and `pointer.json` would be cached for a year. A missing `.jpg` 404 may inherit the immutable header, as
chargen's does; uploading the images before `pointer.json` avoids it. Serve the JPEGs as `image/jpeg` with no `Content-Encoding`. The CSP
(`deploy/web/entrypoint.sh`) needs no change: a same-origin path is covered by `'self'` in both `img-src` and
`connect-src`.

## Configuration

- config.json key `worldMapUrl`: a same-origin path ending `/worldmap/v1/` (for example `/worldmap/v1/` or
  `/maps/worldmap/v1/`). DreamWeave edition only, ignored elsewhere. Absent = `/worldmap/v1/` on the page's own origin.
- Set it with the env var `ACJS_WORLD_MAP_URL`, or `"worldMapUrl"` in a `deploy/web/env/*.json` file. The pattern is
  `WORLD_MAP_PATH` in `packages/renderer/src/config/RuntimeConfig.ts`, enforced identically by `entrypoint.sh` and
  `tools/lib/web-release.mjs`.
- `worldMapUrl` is the full set directory, like `chargenSetUrl`. The client passes `worldMapBaseUrl(worldMapUrl)` (the
  directory above `worldmap/v1/`, `/` when absent) to `pointerUrl(base)` and `imageUrl(hash, base)` in `worldMapFormat.ts`,
  which append `worldmap/v1/...` themselves.

## Checks

- `tests/verify-dreamweave-frontdoor-creator.ts` (`runtime config: worldMapUrl`): the path pattern, edition gating, and
  the base URL helper.
- `tests/verify-dreamweave-edition.ts`: `entrypoint.sh` and the static release write the same config.json key and refuse
  the same bad paths.

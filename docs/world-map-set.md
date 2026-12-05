# DreamWeave world map picture set

DreamWeave hosts ONE baked picture of the landscape, plus a downscaled overview, on its own server, fetched by the
browser when the player opens the world map. The generated set is never committed to this repository. Deploying it
is owner-only.

Owner exception, 2026-12-04: this is world data (it is rendered from `cell.dat`), which the hard rule otherwise
forbids hosting. The owner approved this single set, hosted the way the chargen set is (see `docs/chargen-set.md`).
Nothing else from `cell.dat` or `portal.dat` is hosted, and the client requests the set only after the player's dat
consent, like every other game-data request (CLAUDE.md hard rules).

## What it is

- One full picture, JPEG, about 3.7 MB, 2 px per landscape cell (4080 x 4080), plus an overview a quarter of that size a
  side, about 0.3 MB.
- Rendered from the pinned `cell.dat` and `portal.dat` (`DAT_PINS` in `packages/renderer/src/dreamweave/files/pins.ts`)
  by `npm run world-map` (`tools/build-world-map.ts`) [?] the tool name is pending the parallel build task; confirm
  against `package.json` before relying on it.
- The wire format (the contract) is `packages/renderer/src/dreamweave/map/worldMapFormat.ts`.

## Regenerate and upload (owner)

```
npm run world-map -- --cell /path/to/client_cell_1.dat --portal /path/to/client_portal.dat --out /path/outside/the/repo   # [?] flags pending the tool
```

- The inputs must be the pinned end-of-retail files; the tool refuses any other file.
- `--out` must be outside this repository and outside any git work tree. The tool writes `<out>/worldmap/v1/`.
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

These headers are in `deploy/web/Caddyfile`. Serve the JPEGs as `image/jpeg` with no `Content-Encoding`. The CSP
(`deploy/web/entrypoint.sh`) needs no change: a same-origin path is covered by `'self'` in both `img-src` and
`connect-src`.

## Configuration

- config.json key `worldMapUrl`: a same-origin path ending `/worldmap/v1/` (for example `/worldmap/v1/` or
  `/assets/worldmap/v1/`). DreamWeave edition only, ignored elsewhere. Absent = `/worldmap/v1/` on the page's own origin.
- Set it with the env var `ACJS_WORLD_MAP_URL`, or `"worldMapUrl"` in a `deploy/web/env/*.json` file. The pattern is
  `WORLD_MAP_PATH` in `packages/renderer/src/config/RuntimeConfig.ts`, enforced identically by `entrypoint.sh` and
  `tools/lib/web-release.mjs`.
- `worldMapUrl` is the full set directory, like `chargenSetUrl`. The client passes `worldMapBaseUrl(worldMapUrl)` (the
  directory above `worldmap/v1/`, `/` when absent) to `pointerUrl(base)` and `imageUrl(base, hash)` in `worldMapFormat.ts`,
  which append `worldmap/v1/...` themselves.

## Checks

- `tests/verify-dreamweave-frontdoor-creator.ts` (`runtime config: worldMapUrl`): the path pattern, edition gating, and
  the base URL helper.
- `tests/verify-dreamweave-edition.ts`: `entrypoint.sh` and the static release write the same config.json key and refuse
  the same bad paths.

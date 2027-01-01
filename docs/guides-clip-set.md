# DreamWeave guide clip set

Short clips cut from DreamWeave's own YouTube videos, hosted on our own server. They are our videos, not game files, so
the "No hosted game files" rule does not cover them. The set is never committed to this repository. Deploying it is
owner-only.

## What it is

- `clips.json` (`ClipSet` in `packages/renderer/src/dreamweave/guides/contract.ts`) and, per clip, one video and one
  poster picture. 1280x720 H.264 with AAC, `faststart`.
- Cut by a tool in the video project from the finished exports.

## Folder and mount

The folder is mounted into the web container so that it is served at `/guides/v1/` on the page's own origin, the same
way as the world map set (`docs/world-map-set.md`); the compose file that mounts it lives in the server repo.

```
guides/v1/clips.json       no-cache; names the clips
guides/v1/<sha256>.mp4     immutable
guides/v1/<sha256>.jpg     immutable
```

Upload the `.mp4` and `.jpg` files first and `clips.json` last. A changed clip gets a new file name and keeps its `id`.

The client drops a clip that does not validate (file names must be `<64 hex>.mp4` and `<64 hex>.jpg`) and keeps the
rest; of two clips with one id the first stays.

The cache headers are in `deploy/web/Caddyfile`. The security policy needs no change: `'self'` covers the path in
`media-src`, `img-src` and `connect-src`.

## With no set

Nothing is offered in the game, and the Start screen shows the guide list's Level 0 video with a button that opens it on
YouTube.

# The guide clip set

Short pieces of the channel's videos, offered in the game at the moment they help (design:
`docs/superpowers/specs/2026-12-31-guides-and-news-design.md`). DreamWeave serves them from its own site, outside git.

## What is in the folder

Served at `/guides/v1/` on the page's own origin:

- `clips.json`: the set (`ClipSet` in `packages/renderer/src/dreamweave/guides/contract.ts`).
- `<sha256>.mp4`: 1280x720 H.264 with AAC, `faststart`.
- `<sha256>.jpg`: the poster.

The client takes the set whole or not at all (`dreamweave/guides/clipSet.ts`): one bad entry, or a file name that is not
a 64-character hex hash, and nothing is offered. A missing set is not an error either.

## Deploying one

Mount the folder into the web container at `/srv/guides/v1/`, the way the world map set is mounted (the compose file
lives in the server repo). `deploy/web/Caddyfile` sets the cache headers: hashed files are immutable, `clips.json` is
revalidated. A new set needs no client release. Never reuse a file name for different bytes.

The page's security policy already allows a same-origin video and poster.

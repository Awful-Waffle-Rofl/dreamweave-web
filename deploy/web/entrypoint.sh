#!/bin/sh
# Write the runtime config the client reads at boot, derive the Content
# Security Policy from it, then serve.
set -eu
json_escape() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
# scheme://host[:port] of a URL ('' if none).
origin_of() { printf '%s' "$1" | sed -n 's#^\([a-z][a-z0-9+.-]*://[^/?#]*\).*#\1#p'; }

# DreamWeave fork: the edition, from up to three sources that must AGREE (a typo or a conflict exits 2: a
# DreamWeave bundle with an upstream CSP and a `wss:` wildcard would be silently wrong):
#   - the image's own edition, baked at build time (/etc/acjs/edition, ARG EDITION in the Dockerfile),
#   - ACJS_ENV=dreamweave|dreamweave-stage|<name>: that file of deploy/web/env (baked at /etc/acjs/env), whose
#     `edition` key (absent = webac) and bridgeUrl / sourceUrl apply (an explicit ACJS_* variable wins for those two),
#   - ACJS_EDITION: an explicit assertion, never an override.
# None set = upstream's behaviour, byte for byte.
ENV_DIR="${ACJS_ENV_DIR:-/etc/acjs/env}"
# Set only by the env file below: an ambient SHOW_FRAMERATE in the container must never reach a config.json.
SHOW_FRAMERATE=""
TELEMETRY_ON=""
SHADOW_INDOOR_SKIP_OFF=""
PORTAL_WORKER_OFF=""
EARLY_PROGRAMS_OFF=""
SEARCH_INDEXING=""
EDITION_FILE="${ACJS_EDITION_FILE:-/etc/acjs/edition}"
env_str() { sed -n "s/^ *\"$2\": *\"\([^\"]*\)\".*/\1/p" "$1" | head -n 1; }
EDITION=""
note_edition() { # $1 = where it came from, $2 = its value
  case "$2" in webac|dreamweave) ;; *) echo "$1: edition must be exactly webac or dreamweave, got '$2'" >&2; exit 2 ;; esac
  if [ -n "$EDITION" ] && [ "$EDITION" != "$2" ]; then echo "edition conflict: $1 says $2 but another source says $EDITION" >&2; exit 2; fi
  EDITION="$2"
}
[ ! -f "$EDITION_FILE" ] || note_edition "the image ($EDITION_FILE)" "$(tr -d '[:space:]' < "$EDITION_FILE")"
[ -z "${ACJS_EDITION:-}" ] || note_edition "ACJS_EDITION" "$ACJS_EDITION"
if [ -n "${ACJS_ENV:-}" ]; then
  case "$ACJS_ENV" in *[!a-z0-9-]*) echo "ACJS_ENV must be an env file name such as dreamweave-stage" >&2; exit 2 ;; esac
  ENV_FILE="$ENV_DIR/$ACJS_ENV.json"
  [ -f "$ENV_FILE" ] || { echo "ACJS_ENV=$ACJS_ENV: no $ENV_FILE" >&2; exit 2; }
  FILE_EDITION="$(env_str "$ENV_FILE" edition)"
  note_edition "ACJS_ENV=$ACJS_ENV" "${FILE_EDITION:-webac}"
  [ -n "${ACJS_BRIDGE_URL:-}" ] || ACJS_BRIDGE_URL="$(env_str "$ENV_FILE" bridgeUrl)"
  [ -n "${ACJS_SOURCE_URL:-}" ] || ACJS_SOURCE_URL="$(env_str "$ENV_FILE" sourceUrl)"
  [ -n "${ACJS_CHARGEN_CATALOG_URL:-}" ] || ACJS_CHARGEN_CATALOG_URL="$(env_str "$ENV_FILE" chargenCatalogUrl)"
  [ -n "${ACJS_CHARGEN_SET_URL:-}" ] || ACJS_CHARGEN_SET_URL="$(env_str "$ENV_FILE" chargenSetUrl)"
  [ -n "${ACJS_WORLD_MAP_URL:-}" ] || ACJS_WORLD_MAP_URL="$(env_str "$ENV_FILE" worldMapUrl)"
  # The front door is opt-in: `"frontDoor": true` in the env file (ACJS_FRONT_DOOR=1 also turns it on).
  [ -n "${ACJS_FRONT_DOOR:-}" ] || { grep -q '^ *"frontDoor": *true' "$ENV_FILE" && ACJS_FRONT_DOOR=1 || true; }
  # The FPS meter starts shown only where the env file says `"showFramerate": true` (none of the committed ones does); no ACJS_* variable.
  grep -q '^ *"showFramerate": *true' "$ENV_FILE" && SHOW_FRAMERATE=1 || true
  # World telemetry (the light first_minute event) is on only where the env file says `"telemetry": true` (stage and prod); no ACJS_* variable, so an ambient setting can never reach a config.json.
  grep -q '^ *"telemetry": *true' "$ENV_FILE" && TELEMETRY_ON=1 || true
  # The indoor sun-shadow skip (packages/renderer/src/dreamweave/acgl2/shadowHost.ts) is on by default; its kill switch is written only from an env file saying `"shadowIndoorSkip": false` (no ACJS_* variable).
  grep -q '^ *"shadowIndoorSkip": *false' "$ENV_FILE" && SHADOW_INDOOR_SKIP_OFF=1 || true
  # The worker-drawn portal tunnel (packages/renderer/src/dreamweave/acgl2/tunnelOverlay.ts): its kill switch is written only from an env file saying `"portalWorker": false` (or from ACJS_PORTAL_WORKER=0, below).
  grep -q '^ *"portalWorker": *false' "$ENV_FILE" && PORTAL_WORKER_OFF=1 || true
  # The front door's early shader programs (packages/renderer/src/dreamweave/acgl2/earlyPrograms.ts): written the same way, from the env file or ACJS_EARLY_PROGRAMS=0, below.
  grep -q '^ *"earlyPrograms": *false' "$ENV_FILE" && EARLY_PROGRAMS_OFF=1 || true
  # Search engines may index the page only where the env file says `"searchIndexing": true` (prod); no ACJS_* variable.
  grep -q '^ *"searchIndexing": *true' "$ENV_FILE" && SEARCH_INDEXING=1 || true
fi
EDITION="${EDITION:-webac}"
if [ "$EDITION" = "dreamweave" ]; then
  # The DreamWeave edition connects to its relay over TLS and nothing else: no default bridge (ws://localhost) here.
  case "${ACJS_BRIDGE_URL:-}" in wss://*) ;; *) echo "the dreamweave edition needs a wss:// ACJS_BRIDGE_URL (or ACJS_ENV=dreamweave|dreamweave-stage)" >&2; exit 2 ;; esac
fi
BRIDGE_URL="${ACJS_BRIDGE_URL:-ws://localhost:9090}"
ASSET_BASE="${ACJS_ASSET_BASE:-}"
# RELEASE.dat-streaming: the DAT set pointer to stream (docs/dat-streaming.md),
# e.g. https://dats.example.org/v1/sets/eol-p2072-c982-h497-l994.json.
# Empty = the client downloads the whole DATs from ASSET_BASE.
DAT_SET_URL="${ACJS_DAT_SET_URL:-}"
if [ -n "$DAT_SET_URL" ]; then
  DAT_SET_JSON="{\"manifestUrl\":\"$(json_escape "$DAT_SET_URL")\"}"
else
  DAT_SET_JSON="null"
fi
# AGPL-3.0 §13: the public repository, shown as the launcher's source link.
SOURCE_URL="${ACJS_SOURCE_URL:-}"
if [ -n "$SOURCE_URL" ]; then
  SOURCE_JSON="\"$(json_escape "$SOURCE_URL")\""
else
  SOURCE_JSON="null"
fi
# ERA.dm-support: hosts of classic (Dark Majesty) DAT sets, by era id, as a
# JSON object, e.g. {"classic-dereth":"https://dats.example.org/sets/classic-dereth"}
# (docs/dark-majesty-support.md). Only with the server operator's OK; empty =
# players import their own files. The client validates the entries.
ERA_ASSET_BASES="${ACJS_ERA_ASSET_BASES:-}"
# Only a flat {"era-id":"http(s)://…", …} object passes; anything else would
# break config.json (and with it the whole runtime config), so it becomes {}.
ERA_PAIR='"[a-z0-9][a-z0-9-]*":"https?://[^"\\[:space:]]+"'
if printf '%s' "$ERA_ASSET_BASES" | grep -Eq "^\{($ERA_PAIR)(,$ERA_PAIR)*\}$"; then
  ERA_ASSET_BASES_JSON="$ERA_ASSET_BASES"
else
  [ -n "$ERA_ASSET_BASES" ] && echo "ACJS_ERA_ASSET_BASES ignored: expected {\"era-id\":\"https://…\"}" >&2
  ERA_ASSET_BASES_JSON="{}"
fi
# Classic eras' streamed DAT set pointers, by era id, as a flat JSON object,
# e.g. {"classicace-infiltration":"https://dats.example.org/v1/sets/classicace-infiltration-1.9.json"}
# (docs/dat-streaming.md §6.9). An era without one loads its whole DATs.
ERA_DAT_SETS="${ACJS_ERA_DAT_SETS:-}"
if printf '%s' "$ERA_DAT_SETS" | grep -Eq "^\{($ERA_PAIR)(,$ERA_PAIR)*\}$"; then
  ERA_DAT_SETS_JSON="$ERA_DAT_SETS"
else
  [ -n "$ERA_DAT_SETS" ] && echo "ACJS_ERA_DAT_SETS ignored: expected {\"era-id\":\"https://…/v1/sets/<set>.json\"}" >&2
  ERA_DAT_SETS_JSON="{}"
fi
# siteLinks: this image serves deploy/web/site (/about/, /servers/, …) beside
# the client, so the launcher links to those pages.
# DreamWeave fork: the character creator's catalog (an https URL, or a same-origin path), DreamWeave edition only.
CHARGEN_CATALOG_URL="${ACJS_CHARGEN_CATALOG_URL:-}"
# The same two patterns as RuntimeConfig.ts / web-release.mjs (the path one's (?!/) spelled as "a first character
# that is not /"). grep matches per line, so any whitespace (a newline included) is refused before it runs.
chargen_ok() {
  case "$1" in *[[:space:]]*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[^"\\;]*)?$' && return 0
  printf '%s\n' "$1" | grep -Eq '^/([^/"\\;][^"\\;]*)?$'
}
if [ -n "$CHARGEN_CATALOG_URL" ] && ! chargen_ok "$CHARGEN_CATALOG_URL"; then
  echo "ACJS_CHARGEN_CATALOG_URL must be an https:// URL (plain host) or a /path" >&2; exit 2
fi
if [ -n "$CHARGEN_CATALOG_URL" ]; then
  CHARGEN_JSON="\"$(json_escape "$CHARGEN_CATALOG_URL")\""
else
  CHARGEN_JSON="null"
fi
# DreamWeave fork: where the front door preview fetches the character-creation set: a same-origin path ending
# /chargen/v1/ (same pattern as RuntimeConfig.ts CHARGEN_SET_PATH). Absent = /chargen/v1/ on the page's own origin.
CHARGEN_SET_URL="${ACJS_CHARGEN_SET_URL:-}"
CHARGEN_SET_JSON=""
if [ -n "$CHARGEN_SET_URL" ]; then
  case "$CHARGEN_SET_URL" in *[[:space:]]*) echo "ACJS_CHARGEN_SET_URL must be a /path ending chargen/v1/" >&2; exit 2 ;; esac
  printf '%s\n' "$CHARGEN_SET_URL" | grep -Eq '^/([^/"\\;][^"\\;]*)?chargen/v1/$|^/chargen/v1/$' \
    || { echo "ACJS_CHARGEN_SET_URL must be a /path ending chargen/v1/" >&2; exit 2; }
  CHARGEN_SET_JSON=",\"chargenSetUrl\":\"$(json_escape "$CHARGEN_SET_URL")\""
fi
# DreamWeave fork: where the world map fetches its baked picture set (docs/world-map-set.md): a same-origin path ending
# /worldmap/v1/ (same pattern as RuntimeConfig.ts WORLD_MAP_PATH). Absent = /worldmap/v1/ on the page's own origin.
WORLD_MAP_URL="${ACJS_WORLD_MAP_URL:-}"
WORLD_MAP_JSON=""
if [ -n "$WORLD_MAP_URL" ]; then
  case "$WORLD_MAP_URL" in *[[:space:]]*) echo "ACJS_WORLD_MAP_URL must be a /path ending worldmap/v1/" >&2; exit 2 ;; esac
  printf '%s\n' "$WORLD_MAP_URL" | grep -Eq '^/([^/"\\;][^"\\;]*)?worldmap/v1/$|^/worldmap/v1/$' \
    || { echo "ACJS_WORLD_MAP_URL must be a /path ending worldmap/v1/" >&2; exit 2; }
  WORLD_MAP_JSON=",\"worldMapUrl\":\"$(json_escape "$WORLD_MAP_URL")\""
fi
FRONT_DOOR_JSON=""
SHOW_FRAMERATE_JSON=""
[ "${SHOW_FRAMERATE:-}" != "1" ] || SHOW_FRAMERATE_JSON=',"showFramerate":true'
SHADOW_INDOOR_SKIP_JSON=""
[ "${SHADOW_INDOOR_SKIP_OFF:-}" != "1" ] || SHADOW_INDOOR_SKIP_JSON=',"shadowIndoorSkip":false'
PORTAL_WORKER_JSON=""
# ACJS_PORTAL_WORKER=0 (set in the server's compose file) turns the worker off with a container restart, no rebuild; any other value changes nothing.
[ "${ACJS_PORTAL_WORKER:-}" != "0" ] || PORTAL_WORKER_OFF=1
[ "${PORTAL_WORKER_OFF:-}" != "1" ] || PORTAL_WORKER_JSON=',"portalWorker":false'
EARLY_PROGRAMS_JSON=""
# ACJS_EARLY_PROGRAMS=0 turns the early programs off the same way.
[ "${ACJS_EARLY_PROGRAMS:-}" != "0" ] || EARLY_PROGRAMS_OFF=1
[ "${EARLY_PROGRAMS_OFF:-}" != "1" ] || EARLY_PROGRAMS_JSON=',"earlyPrograms":false'
TELEMETRY_JSON=""
[ "${TELEMETRY_ON:-}" != "1" ] || TELEMETRY_JSON=',"telemetry":true'
[ "${ACJS_FRONT_DOOR:-}" != "1" ] || FRONT_DOOR_JSON=',"frontDoor":true'
if [ "$EDITION" = "dreamweave" ]; then
  # DreamWeave fork: one world, no automation (features.automation false), no webAC site pages, and no game-data
  # host of any kind: the asset base, DAT sets and era maps are written empty whatever the environment says.
  printf '{"assetBase":"","bridgeUrl":"%s","datSet":null,"sourceUrl":%s,"siteLinks":false,"eraAssetBases":{},"eraDatSets":{},"edition":"dreamweave","features":{"automation":false},"chargenCatalogUrl":%s%s%s%s%s%s%s%s%s}\n' \
    "$(json_escape "$BRIDGE_URL")" "$SOURCE_JSON" "$CHARGEN_JSON" "$FRONT_DOOR_JSON" "$CHARGEN_SET_JSON" "$WORLD_MAP_JSON" "$SHOW_FRAMERATE_JSON" "$SHADOW_INDOOR_SKIP_JSON" "$TELEMETRY_JSON" "$PORTAL_WORKER_JSON" "$EARLY_PROGRAMS_JSON" > /srv/config.json
else
  printf '{"assetBase":"%s","bridgeUrl":"%s","datSet":%s,"sourceUrl":%s,"siteLinks":true,"eraAssetBases":%s,"eraDatSets":%s}\n' \
    "$(json_escape "$ASSET_BASE")" "$(json_escape "$BRIDGE_URL")" "$DAT_SET_JSON" "$SOURCE_JSON" "$ERA_ASSET_BASES_JSON" "$ERA_DAT_SETS_JSON" > /srv/config.json
fi

# DreamWeave fork: search indexing fails closed. The DreamWeave edition is hidden (robots.txt disallows everything and the
# Caddyfile adds X-Robots-Tag: noindex) unless the env file positively opens it, so stage and any unnamed host stay out.
# robots.txt is written both ways, so a restarted container can never keep an open one. The upstream edition keeps its own
# site's robots.txt and gets no header. tools/lib/web-release.mjs dreamweaveRobots writes the same two texts.
ACJS_INDEXING=open
if [ "$EDITION" = "dreamweave" ]; then
  if [ "$SEARCH_INDEXING" = "1" ]; then
    printf 'User-agent: *\nAllow: /\n\nSitemap: https://www.acdreamweave.com/sitemap.xml\n' > /srv/robots.txt || echo "warning: could not write /srv/robots.txt" >&2
  else
    ACJS_INDEXING=blocked
    printf 'User-agent: *\nDisallow: /\n' > /srv/robots.txt || echo "warning: could not write /srv/robots.txt" >&2
  fi
fi
export ACJS_INDEXING

# Update notifier: the build this image carries, plus an optional urgent flag
# (ACJS_UPDATE_URGENT=1 makes in-world players see a dialog).
BUILD_ID="$(cat /srv/build-id.txt 2>/dev/null | tr -d '[:space:]')"
URGENT=false; [ "${ACJS_UPDATE_URGENT:-}" = "1" ] && URGENT=true
printf '{"build":"%s","urgent":%s}\n' "$(json_escape "${BUILD_ID:-dev}")" "$URGENT" > /srv/version.json

BRIDGE_ORIGIN="$(origin_of "$BRIDGE_URL")"
# The bridge's HTTP side (server list) lives on the same host as its WebSocket.
BRIDGE_HTTP_ORIGIN="$(printf '%s' "$BRIDGE_ORIGIN" | sed 's#^wss://#https://#; s#^ws://#http://#')"
ASSET_ORIGIN="$(origin_of "$ASSET_BASE")"
DAT_SET_ORIGIN="$(origin_of "$DAT_SET_URL")"
# Each classic set host's origin (the https URLs inside ACJS_ERA_ASSET_BASES).
ERA_ORIGINS="$(printf '%s %s' "$ERA_ASSET_BASES_JSON" "$ERA_DAT_SETS_JSON" | grep -o 'https\{0,1\}://[^"/]*' | sort -u | tr '\n' ' ')"
# wss: stays open so a player can point "Custom…" at a server's own bridge.
CONNECT="'self' wss: $BRIDGE_ORIGIN $BRIDGE_HTTP_ORIGIN $ASSET_ORIGIN $DAT_SET_ORIGIN $ERA_ORIGINS"
if [ "$EDITION" = "dreamweave" ]; then
  # DreamWeave fork: exactly 'self', the relay's wss origin, mega, archive.org (the fallback copy of the game-file
  # zip), ws://127.0.0.1:9191, and the character catalog's origin when it is on another host. Nothing else, ever.
  # ws://127.0.0.1:9191 is the player's own PC, not a host: the RynthLink bridge to the player's own Rynth program,
  # dialled only with the "Connect Rynth" setting on. No wildcard, no other port, not localhost.
  # (tools/lib/web-release.mjs dreamweaveConnect lists the same entries for the static release;
  # tests/verify-dreamweave-edition.ts pins both.)
  CONNECT="'self' $BRIDGE_ORIGIN https://g.api.mega.co.nz https://*.userstorage.mega.co.nz https://archive.org ws://127.0.0.1:9191"
  CHARGEN_ORIGIN="$(origin_of "$CHARGEN_CATALOG_URL")"
  [ -z "$CHARGEN_ORIGIN" ] || CONNECT="$CONNECT $CHARGEN_ORIGIN"
fi
# DreamWeave only: the Abilities and Market pages load in a frame from the catalog's origin (the market site, which allows
# framing by this host); no frame-src at all when the catalog is unset or same-origin.
FRAME_SRC=""
[ "$EDITION" != "dreamweave" ] || [ -z "$CHARGEN_ORIGIN" ] || FRAME_SRC="frame-src $CHARGEN_ORIGIN; "
export ACJS_CSP="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; connect-src $CONNECT; ${FRAME_SRC}object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile

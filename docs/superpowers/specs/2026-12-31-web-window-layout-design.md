# Web window layout: fit the browser, and stop changing the desktop layout

Status: approved by the owner 2026-12-31. Server part: ACE `Docs/WebClient/ui-layout-v2.md`.

## Why

The web client reads and writes the desktop client's saved window layout (the PlayerModule chat-window options,
0x10000086-8a). Two things go wrong:

1. A height saved on a large desktop monitor is used as is. In an 800 px browser a 1000 px panels window (Inventory,
   Character, Spellbook, Options, Map, Social) opens with its bottom 200 px off screen. Its wide resize edge is at the
   bottom; the top edge only moves it and there is no room to move. Only two 5x5 px corners can still resize it.
2. Every move, resize or open/close in the browser is written into the desktop layout. Logging in can be enough: docked
   windows are placed for the browser's size and `applySnapPositions` saves those positions.

Separately, the assess window's wrapper never gets its stored size, so any press on its edge or title starts from the
authored 310x400 and saves that.

## Goals

- **Fit.** No window is taller than 95% of the browser or wider than 100% of it, and each is fully on screen: at login, when
  it opens, while it is being resized and when the browser is resized.
- **Own layout.** The web client keeps its own positions, sizes and open floaty chat windows, on the game server, per
  character. It never changes the desktop's. Chat filters, tab names and chat opacity stay shared (settings, not layout).
- **First login.** With no web layout stored, the client copies the desktop layout, shrunk to fit the browser, and saves it.
- **Docks win.** A docked ("stuck") window is placed by its dock, not by its stored coordinates, in any browser of any size. Its
  height is also limited to the room at the docked edge, so it stays flush with what it is docked to.
- **Assess window** keeps its size when moved or resized.
- **Reset window layout** also covers the assess window (7) and the transaction dock (6), and has a chat command, `/resetui`.

## Not goals

- Restoring desktop layouts already overwritten: the old values are gone.
- A double-click size toggle. A separate "bring windows back" button: Fit does it.
- Moving per-browser state that is not window geometry (main chat maximized flag, Main's pop-out record, Quests height).
- Any change outside the DreamWeave edition (`isDreamWeave()`), except the assess window wrapper fix, which is a plain bug.

## Record v2

The stored property stays `WebUiLayout` (9045). `windows` keeps every v1 rule. `rects` is new:

```
{"v":2,"windows":{ "<id>": <dock, as v1>, ... },"rects":{ "<id>": {"x":0,"y":0,"w":310,"h":372,"open":true}, ... }}
```

- Root: exactly the keys `v`, `windows`, `rects`. `v` is the integer 2.
- `rects`: at most 32 entries, ids as in v1, no duplicates. Each is a non-empty object with keys only from `x`, `y`
  (integers 0 to 10000), `w`, `h` (integers 1 to 10000) and `open` (boolean), no duplicates.
- Size limit (8192 bytes) and depth limit (4) are unchanged.

Versions on the wire (opcodes unchanged):

| Client sends | Server does |
|---|---|
| Request, version 1 | answers header version 1. A stored v2 record is sent as v1: `{"v":1,"windows":...}` without `rects` |
| Request, version 2 or higher | answers header version 2 with the stored record as it is, v1 or v2 JSON, or None |
| Save, version 1 | the body must be a v1 record. If a valid v2 record is stored, its `rects` are kept and `windows` replaced, stored as v2. Otherwise stored as v1 |
| Save, version 2 | the body must be a v2 record; it replaces the whole stored record |

A record whose `v` differs from the save's header version is refused. An old server answers a version 2 request with header
version 1; the client then keeps sizes and positions for the session only, saves docks as v1, and still never writes the
desktop layout. The server is deployed first.

## How the client uses it

- `rects` absent (None, or a v1 record) means "never copied": copy from the desktop blob, fitted, then save v2. A copy happens
  once. An empty `rects` means "copied or reset": defaults apply, the desktop is not read again.
- The stored size is the size the player chose. Fit changes what is drawn, never what is stored. Only three things write
  `rects`: the first copy, a player's move/resize/open/close, and a reset. A move keeps the stored `w` and `h`.
- Logging in, resizing the browser, or a docked window following another never saves.
- The live copy of the PlayerModule keeps the desktop's `x`, `y`, `w`, `h` and `visible` exactly as received, for every
  window, and every options save sends them back unchanged. A character with no desktop layout gets none written.

## Approaches considered

| Approach | Trade-off |
|---|---|
| Record v2 on the game server (chosen by the owner) | follows the character to every computer; needs a server deploy first |
| This browser's storage | web deploy only, but a second computer starts over |
| Draw smaller, keep sharing one layout | smallest change, but the browser still moves desktop windows |

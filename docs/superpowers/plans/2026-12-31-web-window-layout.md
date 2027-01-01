# Web Window Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every window fits the browser, and the web client keeps its own window layout on the game server instead of changing the desktop client's.

**Architecture:** A pure fit module decides the drawn size. A small store holds the web layout's `rects`; the existing snap controller and layout session carry it to the server as record v2 together with the docks. GameUI reads and writes window geometry through the store in the DreamWeave edition and leaves the PlayerModule copy untouched.

**Tech Stack:** TypeScript, vitest with happy-dom, C# (ACE.Server) with MSTest.

**Spec:** `docs/superpowers/specs/2026-12-31-web-window-layout-design.md`

## Global Constraints

- Height limit 95% of the HUD's logical height, rounded down; width limit 100%. A window's own minimum size wins over both.
- Docks win over coordinates. Fit never changes what is stored.
- DreamWeave only (`isDreamWeave()`), except the assess wrapper fix. Other editions keep writing the PlayerModule.
- New code under `packages/renderer/src/dreamweave/ui/snap/`; keep the GameUI diff small.
- New test files execute code; they never match source text (`tests/verify-test-suite-hygiene.ts`). No `Math.random`, no real delays.
- ASCII hyphens only. The repository is public: no names of players, no home paths.

## Review Focus

- Login on a second, smaller browser, then on the first again: nothing was saved by the small one, and sizes are back.
- A docked window whose leader is closed or not drawn yet when the layout arrives: no crash, no save, dock kept.
- The player drags a window before the layout reply arrives: the drag is kept and the rest is still copied from the desktop.
- Switching character without a page load: no rect of the first character reaches the second.
- A layout reply with a broken or oversized `rects` entry: the entry is dropped, the other windows still load.

---

### Task 1: Server record v2 (ACE repo)

**Files:**
- Create: `Docs/WebClient/ui-layout-v2.md`
- Modify: `Source/ACE.Server/WebClient/UiLayoutWire.cs`, `Source/ACE.Server/WebClient/WebUiLayoutRecord.cs`, `Source/ACE.Server/WorldObjects/Player_WebUiLayout.cs`, `Source/ACE.Server/Network/Handlers/DreamWeaveUiLayoutHandler.cs`
- Test: `Source/ACE.Server.Tests/WebUiLayout/*`

**Interfaces:**
- Produces: the wire table and record rules in the spec, byte for byte. `ui-layout-v1.md` and every v1 golden stay unchanged and green.

- [ ] Failing tests: v2 record rules (each refusal in the spec, and the limits' both sides); v1 request on a stored v2 record returns header 1 with no `rects`; v2 request returns a v1 or v2 record as stored with header 2; v1 save keeps stored `rects`; v1 save over nothing, over v1, and over an invalid stored value stores v1; v2 save replaces; header and record version mismatch refused; a v2 golden in the document and the test.
- [ ] Implement, run the three test classes alone and the whole project, commit.

### Task 2: Fit module and the assess window

**Files:**
- Create: `packages/renderer/src/dreamweave/ui/snap/fitWindow.ts`
- Modify: `packages/renderer/src/ui/GameUI.ts` (`showExaminationWindow`, `getFloatyWindowGeometry`, `wireFloatyWindowBorders`, `reclampFloatyWindowsToScreen` and the resize handler, main chat restore and maximize, floaty chat restore and resize), `dreamweave/ui/snap/snapController.ts`
- Test: `tests/verify-dreamweave-window-fit.ts`

**Interfaces:**
- Produces: `MAX_HEIGHT_SHARE = 0.95`; `fitSize(want: { w?: number; h?: number }, screen: Screen, anchor?: HeightAnchor | null): { w?: number; h?: number }` (missing in, missing out; `anchor` is `heightAnchor()`'s value and limits `h` to `anchor.bottom` or `screen.h - anchor.top`).

- [ ] Failing tests, real GameUI: on a 1500x800 screen a stored 310x1000 panels window draws 760 high with its bottom on screen; docked above a 100 px toolbar at the bottom it draws 700 high with its bottom at y 700; a stored 2000x2000 assess window and main chat, a 1024x928 floaty chat and a 3000 wide combat bar all fit; growing the browser to 1500x1200 draws 1000 again; a drag cannot pass 760; 600 high still gives the panels window at least its 372 minimum.
- [ ] Failing tests, assess window stored 510x700: a 1 px press on the title keeps 510x700 stored; a 1 px drag of corner 0x1000067d gives 511x700 or 510x699, never 310x400; the same in a browser too small for it leaves the stored size alone after a move.
- [ ] Implement, run, commit.

### Task 3: The web layout store

**Files:**
- Create: `packages/renderer/src/dreamweave/ui/snap/webRects.ts`
- Modify: `dreamweave/ui/snap/snapModel.ts` (parse and serialize), `uiLayoutWire.ts`, `uiLayoutSession.ts`, `snapController.ts`, `wireWindowSnap.ts`
- Test: `tests/verify-dreamweave-web-rects.ts` and the existing `verify-dreamweave-ui-*` files

**Interfaces:**
- Produces:
  - `interface WebRect { x?: number; y?: number; w?: number; h?: number; open?: boolean }`
  - `class WebRects { get(id: number): WebRect | undefined; patch(id: number, p: WebRect): void; forget(id: number, keys: readonly (keyof WebRect)[]): void; replaceAll(m: ReadonlyMap<number, WebRect>): void; entries(): ReadonlyMap<number, WebRect>; clear(): void }`
  - `seedRects(desktop: ReadonlyMap<number, WebRect>, screen: Screen): Map<number, WebRect>`: fits sizes, clamps positions on screen, rounds to integers in the record's ranges, drops empty entries.
  - `UiLayout` gains `rects: Map<number, WebRect> | null` (null: the record has none).
  - The session reports the server's wire version with the loaded record; `save` uses that version.

- [ ] Failing tests: parse and serialize round trip for v1 and v2; a bad rect entry dropped alone; at most 32 rects; request sends version 2; a version 1 reply leads to version 1 saves without `rects`; `seedRects` on a 1920x1080 layout for a 1280x720 screen.
- [ ] Implement, run, commit.

### Task 4: GameUI uses the store; the desktop layout is read-only

**Files:**
- Modify: `packages/renderer/src/ui/GameUI.ts` (every `serverChatOptions` geometry read and write, `persistFloatyWindowGeometry`, `persistFloatyChatState`, `buildChatWindowOptionsData`, `resetSnapWindowSizes`, `resetSnapWindowGeometry`, `applySnapPositions`), `packages/renderer/src/main.ts` wiring
- Test: `tests/verify-dreamweave-desktop-layout-untouched.ts`

**Interfaces:**
- Consumes: `WebRects`, `seedRects`, `fitSize`.

- [ ] Failing test, the one the owner asked for: load a desktop blob with geometry for windows 2-15 and 17 and an id the client does not draw; log in, take a first copy, move, resize, maximize main chat, open and close a floaty chat, dock, resize the browser, reset; flush the options save; every window's `x`, `y`, `w`, `h`, `visible` in the serialized and re-parsed blob equals the one received, while a changed chat filter and tab name are in it. The same with no blob: no geometry written.
- [ ] Failing tests: first login copies and saves once; a second login with `rects` present ignores a changed desktop blob; docks right and bottom saved at 1920x1080 are flush at 1280x720 and at 2560x1440 whatever `x` and `y` say; logging in, a browser resize and a follower moving send no save; each Review Focus line.
- [ ] Implement, run, commit.

### Task 5: Reset and `/resetui`

**Files:**
- Modify: `dreamweave/ui/snap/snapController.ts` (reset covers windows 6 and 7 as well), GameUI reset functions, the DreamWeave client command list
- Test: `tests/verify-dreamweave-resetui.ts`

- [ ] Failing tests: reset puts an open and a closed assess window and transaction dock back at their default place and size; the saved record has empty or default `rects` and the default docks; `/resetui` runs the same reset, prints one line ("Window layout reset.") and is in the command suggestions; it is never sent to the server as chat.
- [ ] Implement, run the full changed set, `tests/verify-test-suite-hygiene.ts`, `npx tsc -p tsconfig.json --noEmit`, commit.

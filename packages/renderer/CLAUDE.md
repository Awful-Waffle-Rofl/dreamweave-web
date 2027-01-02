# packages/renderer/ rules

Loaded when you Read a file under this folder.

- **Vite only bundles an asset referenced as `new URL(<string or template literal>, import.meta.url)`.** A variable first argument works under `vite dev` and in vitest but is left unrewritten by `vite build`, so the file is never emitted and 404s in production - silently, when `font-display: swap` falls back to another font. `tools/check-built-assets.mjs` runs after the web image's vite build and fails when a source `.woff2` has no hashed copy in the build output.
- **After moving code out of `main.ts` or `GameUI.ts`,** run `npx vitest run tests/verify-orphan-imports-dropped.ts` locally before pushing: it fails on any import the move left unused, and `tsc --noEmit` does not catch that. It is a vitest file; `npx tsx` on it fails with `__dirname is not defined` (`tests/verify-orphan-imports-dropped.ts:18`).
- **`tests/verify-no-random-in-gameplay.ts` scans source lines for `Math.random`,** so even a COMMENT containing that token trips it outside the approved directories.
- **A `PreviewFigures` method (`dreamweave/frontdoor/preview/figure.ts:254`) is called by some tests on a hand-built `this`** (`PreviewFigures.prototype.<method>.call({...}, ...)`). When such a method starts reading a new field or calling a private helper, those stubs throw, and the preview controller turns the throw into an `unavailable` status that a weak assertion can miss. Before changing a `PreviewFigures` method, grep `tests/` for `PreviewFigures.prototype.` and update every stub.
- **A capture-phase `blur` listener on `window` also fires for every element's blur** (the chat input losing focus to a click): check `ev.target === window` when you mean the window itself.
- **happy-dom does no hit-testing,** so a test that calls `dispatchEvent` cannot see a CSS `pointer-events` bug. `LayoutRenderer` sets `pointer-events: none` on its root and on every DAT element (`packages/renderer/src/ui/LayoutRenderer.ts:847`, `:1676`), and the value is inherited: anything built by hand inside a DAT pane must set `pointerEvents: 'auto'` on its own root, as retail's map `contentArea` does. Pin it with a stub pane carrying `none` and assert the nearest ancestor with a non-empty value is `auto` (a world map panel once had every control dead in headless Edge with all tests green).
- **On the real host `AgentHost.self()` is the last SENT movement frame** (`self:` in `main.ts:19437`, `movementSync.lastSentFrame`), not where the body is: `MovementSync.shouldSendPositionEvent` (`packages/renderer/src/network/MovementSync.ts:224-234`) sends at most once a second within a cell, so `self()` can lag a run by up to about a second (4-11 m). Code that judges distance, arrival or steering must read the live body (`AgentHost.bodyPosition`, `main.ts:19746`; in AgentApi, `liveMe()` at `packages/renderer/src/agent/AgentApi.ts:17792`), never `self()` or `me()` (Patrol ran 4-11 m past every point because `walkTo` judged arrival from `self()`).

## Browser-UX exceptions to retail

Named places where the client deliberately differs from the decompiled retail client, so a parity check does not
"fix" them back. Add a line here when you add one.

- **Portal space exit (2026-12-21).** Retail holds the tunnel 2-5 s after the destination is in (TELEPORT_ANIM_MIN_CONTINUE_TIME 2 s, then a wait
  for the 120-frame loop to be 1.1-1.3 s from its end, 5 s cap). An ARRIVAL of ours leaves CONTINUE 0.3 s after the later of `end()` and the pass
  that first showed the tunnel, or when the arrival's hold drops, whichever is later (`TELEPORT_ANIM_CONTINUE_FLOOR_TIME`,
  `effects/PortalSpaceModel.ts`). A LOGOFF keeps retail's CONTINUE timing exactly (`session/LogoutFlow.ts` relies on it while ACE's logout runs). `?portalfastexit=0` gives an arrival retail's timing back too, but the hold still wins there, as on origin/main.
  The 1 s tunnel zoom-out, the 1 s world zoom-in, the roll and the sounds are retail's. The hold (GPU warm and arrival ring) also stays: without
  it the fade-out's first world draw links every remaining program in one frame (PERF.firefox-cover-compile-stall). Its binding caps are the
  ring's 4.5 s deadline, the 6 s `WORLD_READY_CAP_MS` and, while shader programs are still linking, the 10 s `PROGRAM_HOLD_CAP_MS`
  (`dreamweave/acgl2/worldReady.ts`); `TELEPORT_ANIM_WARM_HOLD_MAX_TIME` (30 s) is only the absolute backstop.
  LoginComplete goes out when the animation ends, so ACE keeps the player hidden and unable to act for that much less time too.
- **Early shader programs (2026-12-29).** While the front door is up, `dreamweave/acgl2/earlyPrograms.ts` links the world's programs on the
  game's own context into a `ProgramBank` (acgl2 `gl/ProgramBank.ts`); `ProgramSet` claims them by exact source text, so a wrong guess costs
  time, never correctness, and unclaimed ones are deleted after the first world frame. A new program or compile switch must be added to
  acgl2 `programPlan.ts` as well: `tests/verify-acgl2-program-plan.ts` fails when the plan and an instance differ. Off: `?earlyprograms=0`,
  deployment `ACJS_EARLY_PROGRAMS=0`. Without parallel compile one link blocks every GL answer on the page, so the front door preview asks its
  context only under a lease (`dreamweave/frontdoor/doorLinks.ts`; no game link is dispatched while one is held) and stands still, under "Loading
  game assets", until the links are done. A new GL call path of the preview must take a turn too.
- **Auto Target (2026-12-31).** Retail's pick after a lost target is the last attacker if recent, else the nearest attackable compass item (ClientCombatSystem::AutoTarget @ 0056bc80). Ours passes over the Allegiance Avatar fighting beside the player, which the server sends as attackable only so it can be healed (`autoTargetPick`, `dreamweave/combat/friendlyFighter.ts`). Click and the select keys still reach it.
- **Raise buttons (2026-12-26).** Retail frees them on the first quality change of any kind (m_bAwaitingRaise, gmStatManagementUI::ListenToElementMessage @ 004efbe0),
  so a fast second press could pay the old price into part of the next rank. In the DreamWeave edition they stay off until the server's answer to that raise shows (`dreamweave/ui/raiseInFlight.ts`).
- **XP for next level (2026-12-26).** Retail reads "Infinity!" from level 275. The DreamWeave edition extends the dat's level chart as the server does (`dreamweave/levelChart.ts`), so it does so only at the server's ceiling.
- **Main chat maximize (2026-12-30).** Retail forgets m_Maximized at logout but keeps the grown size, so the next click grows the window again. The DreamWeave edition keeps the flag, and the place and height it goes back to, per character in the browser (`dreamweave/ui/mainChatMaximizeStore.ts`).

## Airborne movement

Paths are under `packages/renderer/` unless they start with `tests/`. Built in #1086 (the sweep) and #1092 (the client moves on it).

- `src/world/AirborneBody.ts` is the 3-D sweep (`stepAirborneBody`, `:1122`). `src/player/AirborneFrame.ts` turns frame time into its steps (`AirFlight`, `:167`; the jump planner's `plannedFlight`, `:377`).
- Air steps are exactly 1/30 s at any frame rate (`src/player/AirborneFrame.ts:128`, why at `:7`), except that a server correction sideways shortens the running one (`:298`). With a step per drawn frame, a jump that landed at 30 Hz missed at 60 and 144 (#1092).
- `takeOffBody` (`src/world/AirborneBody.ts:66`) needs the floor's real normal: pass `takeOffNormal` (`src/player/AirborneFrame.ts:355`). A flat one stops running jumps on a ramp (`:352`).
- Remote bodies still use the older path, which collides only sideways (`src/world/RemoteTransition.ts:132`, `:217`; `src/world/RemotePhysics.ts:1047`). So does the planner's take-off shift (`src/main.ts:20243`).

Deliberate differences from retail (bare line numbers are in `src/world/AirborneBody.ts`):

- One rule for creatures (`:823`): every moving object within one body radius of touching the body sideways, and at its height, when a jump starts is an upright wall for that jump, where retail refuses it. It stands at the object's reach, or where the body is when that is closer; the body slides along it, and the wall alone never stops a rise. It ends when the feet are above the object, or the object is more than about 6 m away. A creature overhead, or met later in the flight, keeps the sweep's answer (`tests/verify-airborne-creature-overlap.ts:368`). In mid-air an object that moves into the body becomes such a wall (`:830`), so the body does not land on it (`tests/verify-airborne-creature-overlap.ts:516`). Do not add a case for one more arrangement of creatures: four rounds of that were replaced by this.
- A fixed object (lifestone, chest, door) is a wall only after a take-off it refused (`:834`).
- Feet rest 5 mm lower than retail's (`:12`). A velocity under 0.25 m/s is not zeroed in the air (`:1120`).
- Terrain does not catch a body 0.5 m or more under it, so a cellar is not lifted to the grass (`:131`).
- A take-off whose first step gets nowhere is flown again, sliding off the wall it runs into (`:1170`). A running jump into a building corner, or into the corner a creature makes with a wall, still mostly does nothing.
- Shapes are tested by kind, not cell by cell (`:768`). A long frame counts as one step towards the stationary stop (`:1108`). Steep terrain hands over to the terrain slide (`:89`).

Known misses are named in `tests/verify-airborne-body-retail.ts:37` (7 of 270 jumps) and `tests/verify-airborne-body-census.ts:37-42` (4 of 564 take-offs, 14 of 288 walk-ins).

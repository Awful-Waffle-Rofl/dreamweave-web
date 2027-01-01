# DreamWeave front door

A responsive DOM page (no UI framework) that replaces the first-run screen in the DreamWeave edition. The shell, the UI kit and the **Start** screen (account and game files on one screen), then character creation,
character select ("Character select", below), a preview, the one ACE session the door and the engine share ("One ACE session per sign-in")
and the hand-off to the engine ("Hand-off").

The look and every player-facing string come from the owner-approved design (`dw-frontdoor-design`: `Main.dc.html`,
`CharacterSelect.dc.html`, `Creator1.dc.html`). All text lives in `copy.ts`; a string the design lacks is marked
`TODO(owner copy)` there.

## Files

| File | What |
|---|---|
| `kit.ts` | Tokens (CSS custom properties on `#dreamweave-front-door`), the injected stylesheet, `header`, `card`, `button`, `textField`, `checkbox`, `tip` ((i) tooltip), `message`, `progressBar`, icons |
| `fonts/` | Self-hosted Cinzel + Inter woff2 and their OFL texts (see `NOTICE.md`) |
| `state.ts` | `FrontDoorState` and the store |
| `accountFlow.ts` | Continue: the door session's sign-in (a login whose result is the CharacterList), the design's result states, Remember me |
| `filesFlow.ts` | The game-files controller (firstRun.ts's logic without its UI): consent gate, mega download, own files, cancel |
| `start.ts` | The Start view |
| `select/` | The character select screen (see "Character select" below) |
| `creator/` | The one-screen character creator (see "The creator" below) |
| `skillCopy.ts` | One-sentence skill descriptions by skill id for the creator's popover (all from the owner: the design and the 2026-11-29 skill-copy draft) |
| `zoomCheck.ts` | The browser-zoom warning on Start and Character select: `estimateZoom` (outerWidth / innerWidth), `isZoomed` (5% off 100% and within 0.015 of a standard zoom step, so docked devtools and side panels usually do not trigger it; a panel that lands the ratio within 1.5% of a step can) and `createZoomWarning`, an info line (in the DOM only while zoomed) re-checked on `resize`. Heuristic: Firefox can read ~1 (no warning, accepted); copy is `ZOOM_COPY` |
| `frontDoor.ts` | The shell and the router/state API |
| `serverStatus.ts` | The server status poller behind the header pill (see "Server status pill" below) |
| `doorConnection.ts` | `DoorConnection`, the page's one connection with a door view and an engine view, the login-event cache and the adoption replay |
| `doorSession.ts` | `DoorSession`, the door's one ACE session (sign-in, create, re-list on one `DoorConnection`); see "One ACE session per sign-in" below |
| `handoff.ts` | The hand-off to the engine: Play enters the world, logout / Exit Game come back to select (see "Hand-off" below) |
| `index.ts` | `mountFrontDoor` with the real services |
| `dev/` | `dev/select.html` (the select screen; see below) and `dev/index.html` under `vite`: the screen with fake services (`?files=choose|downloading|ready&account=created|wrong|unreachable|returning|busy&tip=account|remember|files`) |

## API

```ts
const door = mountFrontDoor({ bridgeUrl });   // bootEntry.ts does this; one instance per page

door.show('start' | 'character');             // change the view
door.state();                                 // Readonly<FrontDoorState>
door.subscribe((s) => { ... });               // every state change; returns an unsubscribe
door.setView('character', (ctx) => ({ el, update(state) { ... }, dispose() { ... } }));
door.signOut();                               // drops the in-memory credential, back to Start
door.whenFilesReady();                        // resolves when the game files are ready
door.suspend(); door.resume({ notice });      // the hand-off: hidden while in the world, back on select after
door.refresh(); door.idle();                  // re-list the account; wait until no door session operation is running
// createFrontDoor({ ..., onPlay(slot, session) { ... } })  // the hand-off seam: Play on the select screen (below)
```

`FrontDoorState`:

- `view`: `'start' | 'character' | 'creator'`.
- `session`: `null` until Continue succeeds, then `{ username, password, accountName, characters: { guid, name, deleted }[], slotCount, summaries, likelyCreated, notice }`. `summaries` is the parsed character-summaries answer or null (see "Character select").
  `password` is the credential held in memory for this tab (also when Remember me is off). `accountName` is the name
  the CharacterList carries (a later CharacterCreate must send exactly that).
- `files`: `{ kind: 'choose', consent, error }`, `{ kind: 'downloading', source, pct, bytesDone, bytesTotal, etaSeconds, rows }` or `{ kind: 'ready', persistWarning }`.
- `account`: the Start form (`name`, `password`, `remember`, `busy`, `result`).
- `play`: `null`, `{ guid, phase: 'waiting' }` (Play pressed, files not ready) or `{ guid, phase: 'handed' }` (`onPlay` ran).

A view factory gets `{ doc, state(), show(view), signOut() }` and returns `{ el, update(state), dispose? }`. `update`
runs on every state change, so patch the DOM in place rather than rebuilding it (focus and typing survive).

## Behaviour worth knowing

- **Consent.** Nothing is sent to the game-files client (so no game-file or dat request) until the consent box is
  ticked and Start download is pressed. The box starts ticked, and returns ticked after cancel, failure or reset
  (owner, 2026-12-10); unticking it blocks every start. Mounting alone makes no request. Own files need no consent.
- **Account.** Continue signs in on the door's session (`DoorSession.signIn`, onboarding/headlessSession.ts `signInOn`): login,
  CharacterList, summaries; the session stays up ("One ACE session per sign-in"). ACE creates an unknown account at its first login, so new and returning players use the same call.
  "Created" is inferred (nothing listed and no stored record of that name), not read from the wire.
- **Remember me.** On (default): after a successful login the credential is written to the existing
  `dreamweave.account.v1` record (`saveSignedInAccount`, accountStore.ts; record format unchanged). Off: memory only.
  Any name ACE accepts is stored (1-50 characters; Continue refuses only a longer one). A typed account is saved `claimed: true`; a record for a different name that has characters or is unclaimed is never replaced (the player is told it was kept). Sign out deletes the record only when it is this account's, claimed, and has no characters.
- **Off by default.** The door shows only when the runtime config says `"frontDoor": true` (config.json, from the env
  file's `"frontDoor": true` or `ACJS_FRONT_DOOR=1` in `deploy/web/entrypoint.sh`; `?frontDoor=1` in dev builds).
  Absent = today's first-run screen, unchanged. A throw while mounting falls back to the first-run screen.
  The same way, `ACJS_PORTAL_WORKER=0` turns off the worker that draws the portal tunnel (config.json `"portalWorker": false`, which an env file can
  also say). A changed compose variable takes effect when the service is recreated
  (`docker compose up -d dw-web`; a plain `docker restart` keeps the old value), then at the next page load.
  `ACJS_EARLY_PROGRAMS=0` (config.json `"earlyPrograms": false`, `?earlyprograms=0` for one page) works the same way and
  stops the world's shader programs from being linked while the door is up (`dreamweave/acgl2/earlyPrograms.ts`).
- **The old auto-login is OFF while the door is up.** `createFrontDoor` calls `setFrontDoorActive(true)`
  (`return/wiring.ts`): `returnTakeAutoLogin()` then returns null and `returnRefreshBanner()` does nothing, so the
  stored login cannot fire underneath and collide with Continue. `suspend()` (the world is up) clears it and `resume()`
  sets it again; main.ts asks the hand-off before the stored login anyway.
- **Mounting.** `files/bootEntry.ts` mounts the door when the boot gate needs the files, and also (already ready)
  right after the gate. It stays on screen; the gate resolves only when the files are ready. Z order is
  `ZLayer.BOOT_NOTICE` because the boot loading overlay (`DEBUG_OVERLAY`) is opaque and up during the gate.
- **Tooltip.** `tip()` opens on hover, keyboard focus and tap (a tap pins it); Escape or a tap elsewhere closes it.
  On a browser without parallel compile the character preview takes turns with those links (`doorLinks.ts`): it draws one picture when one is wanted,
  says "Loading game assets" and starts its idle animation when the links are done. Play ends the turns and the text; the figure
  stays still until the links are done. From Play until the portal tunnel's first picture only the tunnel's program is linked and the door stays up (at most
  `TUNNEL_WAIT_MS` after the world is entered). While a figure is waited for the shortest links go first.

## The creator

`creator/creatorView.ts` is the owner-approved one-screen creator (`dw-frontdoor-design/Creator1.dc.html`) in vanilla
DOM. Three columns: your look (heritage, body, Face / Hair / Clothes tabs with per-item colour rows), Create + name +
the live paper doll, and how you play (starting styles, attributes, skills with search and a popover).

| File | What |
|---|---|
| `creator/creatorView.ts` | The view: draws a `Creator` (onboarding/creatorState.ts) and routes clicks into it |
| `creator/model.ts` | View-model: skill groups and rows, look rows, the step / swatch targets. No rule lives here |
| `creator/fit.ts` | `fitMode(width, height)`: `fit` from 1100 x 640 up, else `stack` (the select screen). The creator uses `creatorFitMode(width)`: `fit` from 1100 wide at any height, its grid filling the window but never shorter than `FIT_FLOOR` (840, compact 730: the tallest Look tab), so switching Look tabs never changes its height and a short window scrolls the page; compact below 935 high (`creatorFitCompact`). The view sets `data-fit` on the door root |
| `creator/startArea.ts` | Holtburg by NAME from the catalog; the heritage's first primary area (and a warning) when it is excluded or missing |
| `creator/create.ts` | Create: one `createCharacterHeadless` session with the signed-in account's credentials. A `name` failure carries `reason: 'in_use' | 'refused'` |
| `creator/names.ts` | The suggested character name: heritage-flavoured syllable lists over `crypto.getRandomValues`, always passing `nameAcceptable` |
| `creator/heritageAugs.ts` | The augmentation each heritage starts with (static map, cited to ACE `PlayerFactory.SetInnateAugmentations`; the catalog does not carry it) |
| `creator/css.ts` | The creator's styles, installed once on top of the kit |
| `dev/creator.html` | Dev page with fake services and the test catalog: `?preview=0`, `?account=returning`, `?fail=name|banner`, `?probe=1`, `?act=tab:clothes,preset:<name>,up:<skill>,help:<skill>,search:<q>,name:<n>` |

- **Create's sub-line** reads "Ready to play as soon as the game files finish" while the files are still coming and
  "Ready to play right away" once they are ready (`createSubReady`, `TODO(owner copy)`).
- **Rules come from creatorState.** Credits, costs, what a preset's `editable` block allows, appearance bounds: all
  through `creatorState.ts` over the catalog. The additions there are `switchPreset`, `isEdited` and the skill arrows
  (`adjacentSkillLevel`, `canStepSkill`, `stepSkill`). The CharacterCreate bytes are `creatorCharacterCreate` (webAC's
  one encoder); `tests/verify-dreamweave-onboarding.ts` has a golden case for this screen's path.
- **Start area.** No picker: Holtburg, looked up by name. ACE does not check the area against the heritage
  (`PlayerFactory.Create` indexes `StarterAreas[startArea]` directly), so the fallback is the catalog's own rule.
- **Routing.** An account with no playable character opens the creator after sign-in; otherwise the select screen
  offers "Create a new character". A created character is added to the session and the door returns to the
  select screen, which lists the account again (with summaries) so the new character shows its level and look.
- **Preview.** `createCharacterPreview(canvas, { baseUrl })`, fed `creatorCharacterInfo(c).appearance`; intent
  prefetch on pointer / keyboard rest on an appearance control. `baseUrl` comes from the runtime config key
  `chargenSetUrl` (a same-origin path ending `chargen/v1/`; absent = `/chargen/v1/` on the page's origin), through
  `ACJS_CHARGEN_SET_URL` or the env file's `chargenSetUrl`.
- **Swatches** are buttons painted with the real colour (the preview kit's `swatchColors`, preview/swatches.ts: the retail
  creator's spot colours from the chargen set's palette data). A neutral hatched placeholder shows until the colour is known;
  a colour the set lacks (or a page with no preview) shows the swatch's number instead. Labels stay "Hair color 3" etc.
  The Gear Knight (heritage 6) is the exception: its body is one paletted atlas that the face colours recolour directly,
  mostly from the dark end of each range, so its swatches are the texel-weighted mean of the chosen palette over the
  indices its own body textures use under the chosen hair style, which swaps the atlas (the retail skin and eye spots
  are near-white highlights there). Its swatch refs carry `bodyStyle`, so stepping the style asks for new colours.
- **The Gear Knight's look** (heritage 6, by id; owner ruling 2026-11-30) is one **Colors** list in place of Face and Hair:
  Primary color (the hair colour, with the hair-style stepper, which swaps the body atlas's trim pattern), Secondary color
  (the skin shade) and Tertiary color (the eye colour, no stepper). Its eye strip, nose and mouth choices are identity
  ObjDescs on an invisible head part, so they are not offered. CharacterCreate carries the same fields as before.
- **Starting styles never lock.** The creator is started `unlocked` (creatorState `Creator.unlocked`): a preset's `editable`
  attributes / skills have no effect (the credits and rules still bound every change; Olthoi stay off). The style row ends
  with a **Custom** chip: selected automatically the moment attributes or skills differ from the chosen style
  (`isCustom`), pressing it changes no value, pressing a style again re-applies that style. The preset stays the LAST CHOSEN
  style, so its `template_option` is what CharacterCreate carries for a custom build. The appearance lock still applies.
- **Name.** The field starts with a generated name (`names.ts`) and the player can Create without typing. While the player
  has not typed in the field, a heritage change, "Surprise me" or the "Another name" button suggests a new one, and a
  NameInUse answer is replaced silently and retried once (any other refusal, or a typed name, keeps the inline error).
- **Heritage and style popovers (round 4).** A heritage chip shows the augmentation that heritage starts with, a style chip
  its blurb. The popover FOLLOWS HOVER: it goes when the pointer leaves the chip, selected or not (selecting no longer
  keeps it open: the CSS shows it on `:focus-visible`, keyboard focus only, not on a mouse click's focus), and while any chip
  of a section is hovered no focused one shows, so never two at once. The view's re-focus after a rebuild that follows a mouse press
  is marked `data-mouse` (the CSS skips it, since some browsers would call a script re-focus `:focus-visible`); the mark goes on
  blur or the next key press, so the keyboard path still shows the popover. The heritage (i) and credits (i) tooltips: the
  heritage one opens below its icon.
- **Heritage names.** The catalog's heritage name is the dat text (id 6 is "Gear"). The creator shows `heritageDisplayName(id,
  catalogName)` (select/summaries.ts, the same table the select screen uses): id 6 is "Gear Knight", every other id keeps
  the catalog name. By id, never by name; nothing on the wire changes.
- **Starting-style grid.** 4 chips per row, every chip (Custom too) one fixed height (46 px, 38 px compact). The expected set
  is 7 presets + Custom = two full rows. `dev/creator.html?presets=7` adds the three dev extras and a seventh, "Dual Wield"
  (`dual-wield`, order 70), to the fixture in the page (the shared catalog fixture is unchanged); `?presets=6` is the old six.

## Round 4: sign-in feedback, the Game files modal, header links

- **Busy buttons.** `setButtonBusy(button, busy)` (kit.ts) puts a CSS-only spinner before the label and sets `aria-busy`
  while Continue (`account.busy`) or Create (`creating`) runs. Under `prefers-reduced-motion` the ring does not turn (a static
  ring). `dev/index.html?account=busy` holds Continue busy for a look.
- **Game files is a modal** (filesScreen.ts): a `role="dialog"` `aria-modal` box over the current view with a dimmed
  backdrop, an X and a Back button, Escape and a backdrop press close it. Focus moves into the dialog, Tab wraps inside
  (`wrapTabFocus`) and, when the panel rebuilds (Start download, ready) and focus falls to the body, is pulled back into the dialog.
  While it is open one document-level keydown listener (Escape, Tab wrap) covers keys that reach the document; it is removed on
  close, suspend and dispose. Focus returns to the control that opened it (the header entry, or the select screen's link). The page
  behind (header and view) stays visible under the dim and is `inert` while it is open. The consent gate, progress, folder
  picker and cancel are the unchanged `filesPanel`.
- **Discord is an icon** (inline SVG, `currentColor`, `aria-label` and `title` "Discord"); Website and Source stay text.
- **Cursor.** The engine's window-wide cursor (ui/GlobalCursor.ts) is `html * { cursor: ... !important }`, which beat every
  plain `cursor:pointer` here, so no control showed a hand. kit.ts adds id-scoped `!important` rules: a hand over links,
  buttons, labels and checkboxes, "help" over the (i) buttons, not-allowed over disabled buttons. Header links also gain a
  hover / focus-visible colour and underline.

## Character select

`select/selectView.ts` is the `character` view (`dw-frontdoor-design/CharacterSelect.dc.html`): the account's characters
as cards on the left (highest level first), the selected character in a live paper doll on the right with its offline
bonus, last played and Play.

| File | What |
|---|---|
| `select/model.ts` | `buildCards`: the CharacterList slots joined to the summaries by guid, ordered and formatted (select/summaries.ts's `sortSummaries`, `formatDetailLine`, `formatLastPlayed`, `formatOfflineBonus`); `pickSelection`, `slotsFull` |
| `select/remember.ts` | The last character played per account, in localStorage under `dreamweave.frontdoor.lastcharacter.v1:<account>` (the account record has no field for it), every access guarded |
| `select/selectView.ts` | The view; `createPreview` is the preview kit's `createLookPreview` |
| `select/css.ts` | Styles, keyed off `data-fit` from `fitMode` (no page scroll from 1100 x 640 up; only the card list scrolls). The creator has its own rule, `creatorFitMode` |
| `dev/select.html` | Dev page over fake services and the golden summaries fixture: `?summaries=0`, `?many=1`, `?full=1`, `?preview=0`, `?files=choose`, `?pick=<name>`, `?play=1`, `?probe=1` |

- **Data.** Continue signs in with `withSummaries: true`; the answer's `summaries` land on the session
  (null = older server, feature off, or timeout). Cards come from the CharacterList slots, so a summary for a guid not on
  the list is ignored. With no summary a card is names-only (ordered by name, after the characters that have one) and the
  stage shows the design's silhouette instead of a doll (the wire carries no heritage or sex without a summary). A character marked
  for deletion is greyed with "Being deleted" and can be neither selected nor played.
- **Selection.** The remembered character is preselected when it is still playable, else the first card. Clicking a
  card, or pressing Play, remembers it. Preselecting does not write.
- **Notice.** `session.notice` (Remember me could not save, or kept another account's record) is one persistent status
  line above the cards, and above the creator; hidden when there is none.
- **Keyboard.** The cards are a `radiogroup` of `radio`s with one roving tab stop; arrows, Home and End move and select,
  skipping pending deletions (`aria-disabled`). Focus lands on the selected card once on arrival and stays on the same
  character across redraws. Waiting for the files is announced through one always-present live region.
- **Doll.** `setLook(summary.look, { heritage, gender })`; a summary with a null look draws that heritage and sex's default
  figure. The loading chip shows at once on a new selection. The
  screen is complete without WebGL (a status chip says the preview is unavailable).
- **Create.** "Create a new character" opens the creator. It is off, with a note, when `slotCount` is reached
  (pending-deletion characters still hold a slot, the way `listCharactersHeadless` counts them) and absent when the door
  has no creator.
- **Play and the hand-off seam.** The select view does not enter the world itself; `handoff.ts` does (see "Hand-off"). The door's `onPlay(slot, session)` option (passed
  through `mountFrontDoor({ onPlay })` and `dreamweaveBootGate({ onPlay })`) is the seam the hand-off step fills in. It runs
  exactly once per press: at once when the game files are ready, else the screen shows "Waiting for game files... you'll
  enter as soon as they finish" (with Cancel) and it runs the moment they finish. A waiting Play is dropped by picking
  another character, opening the creator, or signing out. After it ran the screen is locked ("Entering Dereth...") and
  `state.play` is `{ phase: 'handed' }`; the hand-off step clears it by disposing the door (and, as noted above,
  `setFrontDoorActive(false)`).

## Server status pill

`serverStatus.ts` asks the relay's same-origin `GET <bridge>/status` (a cached silent ping of ACE; see the relay's
README) and the header shows one of: `Server online`, `Server offline`, `Checking...`, `Status unavailable`, or nothing.
The status URL comes from the bridge URL (`statusUrl`: `wss:` -> `https:`, `ws:` -> `http:`, path kept, query and
fragment dropped, `/status` appended). The poller (`createServerStatusPoller`, fetch, timers, clock and visibility all
injectable) polls every 30 s while online and 15 s otherwise, nothing while the tab is hidden (a tab shown after a stale
result fetches at once), one request in flight, a 5 s deadline. A 404 means the relay predates the feature or has the
probe off: the pill hides and the relay is asked again every 5 min. A network error, another HTTP status or a body that
is not `{"server":"online"|"offline"|"unknown"}` reads `unknown`.

- **Lifecycle.** `frontDoor.ts` starts the poller on mount and `resume()`, stops it in `suspend()` and `dispose()`:
  never polled in the world. `resume()` sets the pill to `Checking...` (the pre-world value is stale) in the same update
  that sets the banner.
- **No poller.** With no usable bridge URL (not `ws(s)://`) or `serverStatus: null`, the door starts `hidden`, never
  `Checking...` forever.
- **Header.** `status` is patched in place and kept out of `headerShape`, so a status change never rebuilds the header.
  The pill sits right of the nav links in both header variants.
- The state of the pill also drives the "server is back" line (see "Lost in the world" under "Hand-off").

## One ACE session per sign-in

Every extra ACE login races the release of the one before it ("account already logged on", retry loops, relay connect-rate
refusals), and retail enters the world on the logon connection it already holds, keeping it across a character logout. So the
page holds ONE ACE session per sign-in, and everything that follows runs on it:

```
sign in -> character select (list + summaries) -> [create, re-list, Back ...] -> Play: the engine ADOPTS the session
   -> world -> logoff: the session is KEPT, back at select (post-logoff list) -> Play adopts again -> ...
   ends by: sign out | idle cap | pagehide | second tab | drop | failed enter | URL login / era reload
```

Pieces:

- `DoorConnection` (`doorConnection.ts`) wraps the page's one Worker-hosted connection (`createNetConnection`, the engine's own
  factory) and has two views: the door's and the engine's. Only the owner's view may send; the cache of the login events
  (`REPLAY_EVENT_ORDER`: connected, serverReached, timeSync, handshakeComplete, characterList, serverName) is what an adoption replays.
- `DoorSession` (`doorSession.ts`) owns it for the door: the cores (`signInOn` / `createOn` / `summariesOn`,
  `onboarding/headlessSession.ts`) run behind ONE queue so they never overlap, with the idle cap, the pagehide close and the
  `onEnd` banner.
- `handoff.ts` (`frontDoorHandoff`) is the door-to-engine controller; main.ts acts on its pure `hook*` decisions
  (`hookAdoptConnection`, `hookLeaveSession`, `hookLeaveEnd`, `hookConnectDelay`, `hookConnectAdopts`).
- `frontDoor.ts` gates what the door starts (below) and turns the session's ends into the select screen's banner.

### 1. Sign-in and select

`doorSession.ts` makes the connection on the first sign-in and does one inner connect. Continue, the creator, create, Back,
re-list and Sign out are that one connect. ACE sends the list, the DDD interrogation (answered with the pinned `DAT_ITERATIONS`)
and, with summaries asked for, the characters' levels and looks.

- A re-list sends the summaries request at least `SUMMARIES_MIN_GAP_MS` (2.25 s) after the previous one: ACE drops a closer one
  without answering, so a refresh that is too early waits instead of being dropped.
- ACE sends no new CharacterList after a create: the new character joins the list the session reports.
- **The release window.** ACE keeps a session for 2 s after its connection ends (`Session.Terminate` sets `TerminationEndTicks`
  to now + 2 s and `NetworkManager.Find` still returns it), and a login inside that window is answered "Cannot have two accounts
  logged on". So `ACE_RELEASE_MS` (3 s) separates a FRESH login from the end of any earlier session of the account: `frontDoor.ts`
  `gated` runs the door's operations one at a time and skips the wait for a re-list or create while `doorSession.live`;
  `idle()` resolves at once on a live session; `DoorSession` never connects within `ACE_RELEASE_MS` of its own last end; and
  `DoorConnection` waits the same window before a forwarded login that replaces a live session (a resume after a real drop is
  not delayed: nothing is live then). The wait never applies to a live session.

### 2. Play adopts the session

`attach` takes the door's `connection()`; main.ts builds NO connection of its own in door mode
(`hookAdoptConnection(frontDoorHandoff)` hands it the door's `DoorConnection`; null with no door, so the old `createNetConnection`
runs), and that object stays the page's `aceConnection` for every later Play.

- On Play the door only drops work still queued or running (`DoorSession.yieldToEngine`, `frontDoor.ts` `yieldForPlay`) and
  leaves the session up; a sign-in still under way is closed (nothing to adopt). `deliver` then skips BOTH waits (the door's
  `idle()` and the leave's release window) when the session is live, past login, at character select, held by the door and
  for the same account and password (`sessionAdoptable`): `takeLogin` resolves at +0 ms. A session that is not adoptable keeps
  both waits and logs in fresh on the same connection object.
- The engine's `connect()` adopts when `canAdopt`: the same account and password on the wire under the engine's CURRENT login
  profile, the same profile wire shape the session logged in with (client version, auth style, protocol), and the same bridge
  URL ignoring the `trace` query parameter (the engine's URL carries the page's telemetry tag, the door runs before the reporter
  exists). It then replays `REPLAY_EVENT_ORDER` on a macrotask. main.ts's consumers (AccountTabGuard claim, `loginCase` /
  `provenLoginRetry`, `handoff.characterList` 'connecting' -> 'enter', the sky's `timeSync`) all work from the replay; the 750 ms
  connect delay after a launcher is 0 when it adopts (`hookConnectDelay`), and `PreworldReporter.sessionAdopted()` keeps an
  adopted Play from being timed as a 0 ms login (its `char_list` carries token `adopted`).
- The DDD interrogation was answered at the door's login with the pinned iterations; the files flow only lets files with exactly
  those iterations through (localImport.ts, storedVersion.ts), so they equal the engine's own `totalIterations`. `eventDiag` is
  fixed when the worker is created, so the door's connection takes the engine's value (`diagnosticsOn()`).

### 3. Leaving the world

A leave still delivers the engine its own `disconnected`: the release flips the owner at once, so the connection's real (late)
close goes to the door channel, and `releaseToDoor` sends the engine ONE synthetic deliberate `disconnected` (macrotask; kept or
not; none if the engine already saw its session end). main.ts's end-of-session cleanup (session event gate, DDD status, streaming
hold, liveness, ping tracker, indicator) hangs on it, and it touches nothing of the socket.

- **Logoff keeps the session.** ACE sends CharacterLogOff, CharacterList and ServerName back to back from one method
  (`Session.SendFinalLogOffMessages`, after the logout animation) and puts the session back at AuthConnected, where
  CharacterEnterWorldRequest is accepted again (retail's ClientNet::ExitWorldDisconnect keeps the logon record too). The logoff
  leave (`'exit_logoff'`: Log Out and Exit Game both end in CharacterLogOff) is the only leave that keeps it
  (`hookLeaveSession` -> 'keep', only while the engine's session is up and past login). `hookLeaveEnd` releases the
  connection with `keep: true`.
  - The CharacterList and ServerName that follow go to the DOOR channel and replace the connection's cache (the cache is updated
    before events are routed, so a list the engine saw first is cached too); the engine never consumes them as a login's list.
  - `DoorSession.engineReleased({ keep: true })` re-arms the idle cap and waits for that list (`LOGOFF_LIST_WAIT_MS`, 5 s: ACE
    sends it right behind the logoff, after a database pass for pending character deletions); it replaces the characters and
    `frontDoor` shows them (`onRelist`), and queues ONE summaries request on the live session for the levels and looks (spaced like any
    other; Play drops it as it drops any door work, and an adoptable Play never waits on it).
  - `backToDoor(kept)` asks for no headless re-list and stamps no release wait, so the next Play adopts at +0 ms. A kept session
    that has already ended when the door resumes (`takeLogin` sees it not live) takes the normal path below.
- **Every other leave ends the session** (refused, drop, error, world box, a failed Enter World): `hookLeaveSession` ->
  'disconnect', `releaseToDoor({ keep: false })` (CharacterLogOff + Disconnect), the door's session object clears its flags from
  that release, `leaving()` stamps the release window, and the door lists the account again `ACE_RELEASE_MS` later (only a lost in-world
  connection sets `noRelist`, which leaves the list to the next Play; a pre-world refusal still re-lists). The next Play signs in fresh on the same connection object.
- `abandon()` (URL login, era reload) ends the door's session and drops the connection, so those paths log in fresh, as before the door.

### 4. When the session ends by itself

`DoorSession.onEnd` -> `frontDoor.ts` stamps the end (the next login waits out the release window) and shows the select screen's
banner. Nothing logs in again by itself; the next action signs in fresh, except where noted.

| Cause (`DoorEndCause`) | When | Banner | After |
|---|---|---|---|
| `connection_lost` | server boot or restart, dropped socket, `serverTimeout`, a drop while a kept logoff waits for its list | the lost-connection text (marked, so the "server is back" swap applies) | next action signs in fresh |
| `account_ended` | a second tab or window took the account (ACE boots the old session with `CharacterError.Logon`: latest login wins) or an AccountBoot | `TODO_COPY.accountTakenElsewhere` ("This account was signed in from another window. Sign in again to play here."), `TODO_COPY.accountInUse` for a boot | next action signs in fresh |
| `banned` | AccountBanned | the sign-in failure line for a ban | |
| `idle` | 30 minutes (`DOOR_IDLE_CAP_MS`) with no door operation while the door owns the session; re-armed by every door operation and by a kept logoff | none (quiet) | next action signs in fresh |
| `page_hidden` | pagehide while the door owns the session (best effort: the page is going away) | none (quiet) | next action signs in fresh |
| `logoff_not_kept` | a kept logoff got no post-logoff list in 5 s (ACE shutting down, the socket silently gone), or the door held no record of the session | none (quiet) | the door lists the account again on a fresh sign-in after `ACE_RELEASE_MS` |

While the engine owns the session the idle cap and pagehide do not apply (the world's own liveness does).

### Telemetry

`PreworldReporter` (the page's pre-world outcomes, `client_preworld` on the bridge) exists only once the engine boots, after the door.
It reports what the engine does with the session: an adopted Play (`sessionAdopted()`) as a `char_list` with token `adopted` and
no `sinceLoginMs`, and a leave as `left_for_launcher` with its reason (`exit_logoff` for a kept logoff). The door's own session
ends by cause (the table above) have no place there and are not reported: the reporter has no channel before the engine exists,
and a new one was deliberately not added. They show on the screen as the banners above and, per session, on the bridge as
`session_open` / `session_close` (with `reason`).

## Hand-off

`handoff.ts` (`frontDoorHandoff`, one per page) connects the door to the engine. bootEntry.ts attaches the mounted door
and gives it the controller's `onPlay`; main.ts asks the controller at a few points and acts on the pure `hook*`
decisions at the bottom of `handoff.ts`. With no door attached every answer leaves main.ts on its old path, so with the
flag off it runs unchanged.

- **Play.** main.ts `runLauncher` calls `takeLogin()` before the old stored login and the launcher: it resolves with the
  session's username and password and the chosen guid once Play is pressed and the waits above are over. main.ts logs
  in with them as a launcher login. On the CharacterList (asked before the old character select would be built, so it
  never is), `characterList()` answers `enter` with that guid's slot and main.ts calls `gameUI.autoEnterCharacter`. The
  door stays on "Entering Dereth..." (no Sign out) until `worldEntered()` at main.ts's `gameStarted = true`, which hides
  it, disposes its view (the doll's WebGL context with it) and clears `setFrontDoorActive`.
- **Failure.** The character gone (`missing`), a refused login, a pre-world ServerDied or char-select CharacterError, or
  no progress for `ENTER_TIMEOUT_MS` (120 s; every CharacterList, the server's enter-ready, PlayerCreate, an enter retry
  and the world packs arriving restart it): main.ts `leaveForLauncher('refused', text)`. Its door branch tears down a
  world that had started (as raiseServerDied does), cancels a pending auto-enter, clears the engine's copy of the
  password, and `leaving(text)` makes the text the door's error banner (`session.noticeKind: 'error'`). A timeout while
  the door is still waiting on its own sessions brings the door back by itself.
- **Return.** Logout (CharacterLogOff) and Exit Game both end in `leaveForLauncher('exit_logoff')`, which keeps the session
  (section 3) and calls `runLauncher` again: `takeLogin()` resumes the door on the select screen for the same account (the session
  never left memory), Play unlocked, with the post-logoff list. Any other leave disconnects and the door lists the account again
  `ACE_RELEASE_MS` later; Play before then cancels that re-list. While the door holds the screen (`holdsScreen()`), the closing
  session's late CharacterList and ServerName are dropped and a second leave does nothing. A list after the world that is not the
  engine's resume of a drop for a character still listed (the Disconnected screen's Quit Game relaunch, or a resume whose
  character is gone) goes back to the door.
- **Lost in the world.** With the door attached, main.ts `raiseServerDied` no longer shows the engine's Disconnected
  screen (not for a connection the automatic resume gave up on, nor for an account-level end: another tab or login took
  the account, a boot, a ban). `routeLossToDoor` (handoff.ts) records the end and leaves for the door, which comes back
  on the select screen with the loss text as an error banner (`doorBannerText` cuts the "pick another world" advice: the
  door has one world, and joins the paragraphs with a space). Rules of this route:
  - `makeDoorLossSteps` runs raiseServerDied's bookkeeping (resume off, `worldSession.left` with the REAL `endCause` and
    network diagnostics, ping reset, connection indicator off) BEFORE `leaveForLauncher`, because the world telemetry
    keeps only the first `left` of a session and leaveForLauncher's own would say `local`.
  - **`noRelist`**: `leaving(text, { noRelist: true })` makes `backToDoor` skip the 3 s re-list. The door keeps its
    cached list and the banner and starts no session operation by itself: a re-list would sign the same account in
    behind the player's back (booting another tab that took it, retrying "account in use" for up to 130 s) and a
    failing one would overwrite the banner. Play still logs in fresh. A pre-world refusal keeps its re-list.
  - **No reload**: `hookLeaveMayReload` skips the pending-update reload here (it would lose the banner and the reloaded
    page could list the account on its own); the update waits for the next natural break.
  - **Leave reasons** (`PreworldReporter.LAUNCHER_LEAVE_REASONS`): `connection_lost` for a lost connection,
    `account_ended` for an account-level end, `refused` before the world.
  - **Cause marker and "server is back"**: a connection-loss banner (not an account-level end) is handed to the door
    with `cause: 'connection_lost'` (`LeaveOptions.cause` -> `HandoffDoor.resume`). The door remembers that banner's
    text; when the status poller answers offline or unknown while it is up and then online, it replaces the banner
    with the info line `SELECT_COPY.serverBack` ("The server is back. Press Play to return."). Online answers with no
    down answer before (a blip; the value left from before the world is not an answer) change nothing. The marker ends
    on any other notice, on Play, on suspend and on swap. The swap only edits text: it never starts a session.
- **URL login / era reload.** Not the door's: `abandon()` disposes it and the page runs as before.

## Guides & news

`deps.guides` (the list source and the clip set) turns on the header's "Guides & news" link, the Start screen's video beside a
download, and the card or patch line on character select. The code is in `../guides/`, which the in-game part shares; who
sees what: `docs/superpowers/specs/2026-12-31-guides-and-news-design.md`.

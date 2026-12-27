# RynthLink client, Phase 1 (design)

Status: design, 2026-12-21, awaiting owner approval. Code references are at commit `2e503d03`.
`main.ts` is `packages/renderer/src/main.ts`; `DW/` is `packages/renderer/src/dreamweave/`.

RynthLink is a protocol from the author of Rynth (https://github.com/tombohar/RynthLink, MIT, draft 0.5).
The player runs `rynth-host`, a separate Windows program. The game client copies the server's messages to it
and carries out the actions it asks for. This document covers the client half, inside DreamWeave Web.

## Why

Players who already use Rynth want to play in the browser and keep their bot, metas and loot rules. The
built-in Auto Fight and Patrol serve new players and stay as they are. Rynth is the advanced option beside them.

Success: an existing Rynth user connects, types `/ra start`, and the character buffs, fights and loots in the
browser as it does in the retail client.

## Goals

- A player connects their own local `rynth-host` and it plays the character, controlled by `/ra` chat commands.
- Protocol capabilities: the required frames plus `move`, `jump`, `select`, `own_actions` and `action_results`.
- Nothing changes for a player who never connects Rynth: no socket and no prompt, no per-frame work beyond one null check.
- Everything except the socket and pairing can be built and tested before Rynth's own changes are published.

## Non-goals

- Rynth's windows over the game (`ui`), shapes in the world (`draw3d`), optional plugins: Phase 2 or later.
- `replay`. A player who connects after entering the world is told to log out to character select once.
- Any change to the ACE server, the relay, or the retail client.
- Hosting or shipping `rynth-host` or its plugins.

## Constraints

- Automation is off inside Threads (repo CLAUDE.md, hard rule).
- Rynth and Auto Fight / Patrol never run at the same time.
- Rynth is switched by its own code constant in `edition.ts` and a guard in `automationEntry.ts`, never by config.
  One exception, added later: the game server can turn it off for everybody ("The server's switch").
- Upstream files get small guarded hooks only. All logic lives under `DW/rynthlink/`.
- `main.ts` cannot be imported by a test and new source-scan tests are banned, so logic must sit outside it.

## Approaches considered

**1. Where Rynth's actions enter the client**

| Approach | Trade-off |
|---|---|
| Forward the raw bytes to the server | Smallest. Skips the client's own state: attack requests, cast checks, stance changes, optimistic equip. An identify would open the Examine window for every item Rynth looks at. |
| **Run each action through the client's existing operation (chosen)** | More mapping work. The client stays consistent, and it can tell Rynth accepted, busy or refused. Raw sending remains for the types where it is equivalent. |

**2. How to reach those operations** (`AgentHost`, built inside `startAgentImplCore`, `main.ts:19286`)

| Approach | Trade-off |
|---|---|
| Move the host factory out of `main.ts` | Cleanest end state, but a very large upstream diff over many closure variables. |
| Start the auto-play runtime | Also builds the routine engine and the agent API, which Rynth must not run beside. |
| **Split in place into a memoized `ensureAgentHost()` (chosen)** | About 8 lines. Risk: the host may be built earlier than auto-play builds it today, so it needs one live Fight and one live Patrol check. |

**3. How to copy server messages**

| Approach | Trade-off |
|---|---|
| A new raw event from the network worker | Exact, but changes `packages/network` and costs a copy per message. |
| **Rebuild the bytes from the existing `message` and `gameEvent` events (chosen)** | Exact too: `deserializeMessage` keeps opcode, ids and the whole remaining payload (`MessageSerializer.ts:405-431`). No upstream change. |

## Module layout (`DW/rynthlink/`)

| File | Purpose |
|---|---|
| `frames.ts` | Encode and decode the frame types, with size checks. No I/O. |
| `transport.ts` | The `LinkTransport` interface |
| `session.ts` | HELLO, HELLO_ACK, buffer flush, backpressure, close |
| `tap.ts` | Copies inbound messages, watches outbound actions |
| `gate.ts` | May Rynth act now: world, teleport, Thread zone |
| `actions.ts` | The action table and its results |
| `movement.ts` | Keys, autorun, stop, face, jump, key ownership |
| `pose.ts` | POSE, SERVER_TIME, SELECTION |
| `controller.ts` | Puts it together. The only class `main.ts` sees. |
| `copy.ts` | Player-facing lines |
| `webSocketTransport.ts`, `connector.ts` | Last PR: the socket, when to connect. Its Settings row was removed on 2026-12-27 |

```ts
interface LinkTransport {
  send(type: number, body: Uint8Array): boolean; // false: closed or over budget
  close(): void;
  readonly bufferedBytes: number;
  onFrame: ((type: number, body: Uint8Array) => void) | null;
  onClose: ((why: string) => void) | null;
}
interface TapSink {
  serverMessage(bytes: Uint8Array): void;
  serverTime(ticks: number, atMs: number): void;
  ownAction(type: number, payload: Uint8Array): void;
  sessionEnded(): void;
}
interface RynthTap {
  attach(sink: TapSink): void;
  detach(): void;
  /** Runs fn; game actions sent inside it are Rynth's, returned as types and not reported as the player's. */
  asRynth<T>(fn: () => T): { value: T; sent: number[] };
}
type GateState = 'open' | 'wait' | 'thread' | 'offline';
```

`TapSink`, `asRynth`, `GateState`, the result codes and the frame constants are frozen in the first PR, because
later PRs are built in parallel on top of them.

## Behaviour

### Copying server messages

- The tap attaches where the connection is created, before any other listener, at both creation sites:
  `defaultMakeConnection` (`DW/frontdoor/doorSession.ts:128`) and the no-door branch (`main.ts:9313`).
- Game events are forwarded on `gameEvent` and skipped on `message`; everything else is forwarded on `message`.
- **Before a link exists**, character-select messages are kept (at most 256 KiB) so a player can connect Rynth
  while at character select. They are dropped at world entry.
- **While a link is being accepted**, up to 4 MiB, 8,000 messages or 15 s are held. The size of a real login burst
  is not measured yet; the live check measures it and the bound is set from that.
- On overflow or a late connect, the link closes and the player is told to log out to character select and back in.
- **The website sign-in code is never forwarded.** `@weblogin` answers with a System chat line that carries a
  single-use code (`DW/webpages/launchCode.ts:4-16`). System chat lines starting `[WEB] ` are dropped from the copy.
- The password is never in this path: only server-to-client messages are copied. HELLO carries the account name
  from the character list and no `datDir`; `rynth-host` then looks in its own default game folder.

### Position, clock, selection

- POSE comes from `movementSync.peekFrame(syncPositionNow())` and `acQuaternionFromYaw(playerYaw)`, which is what
  the client reports to the server. `onGround` is the client's own contact state.
- Sent on change at up to 20 Hz, once a second when still, and at once after a FACE, a cell change or a landing.
- SERVER_TIME follows each `timeSync` event, plus one on connect.
- SELECTION is sent when the player's target changes, not when Rynth changed it.
- Hidden tabs keep working: `BackgroundTicker` already runs the frame step without drawing.

### The player's own actions

`sendMessage` on the connection is the one funnel every sender uses. The tap reports outgoing game actions as
OWN_ACTION, except movement, ping and login-complete messages, and except Rynth's own (`asRynth`). Double
reporting matters: Rynth adds to its busy count for each use and cast it hears about, so its own actions coming
back would stall it. Only the type is ever sent, never the contents.

Some operations send later than the call that asked for them: an attack from the wrong stance swings about a second
after the stance change, and a wield into a full slot waits for the old item to come off. Those late sends are
reported as the player's own, and that is harmless: Rynth counts only use, use with target and the two casts. So
`asRynth` stays a plain synchronous wrapper, and those four must send inside it. A test pins that for all four.

### When the connection changes

- **Game connection drops, same account signs in again:** the link stays open. Rynth starts the character over when
  the new character list arrives. Keys are released and pre-link buffering restarts.
- **Log out to character select, or switch character:** the link stays open, as the protocol asks.
- **Another account signs in in the same tab:** the link closes, because HELLO names the account and is sent once.
  The page connects again for the new account if the token still works.
- **Rynth closes or crashes:** keys are released and the player is told. The page retries only while at character
  select, every 5 seconds, because a link made in the world has missed the login.

`TapSink.sessionEnded()` means the game connection ended; it releases control and clears the buffers, and never closes
the link by itself.

### Actions Rynth asks for

One rule for every type, checked in order:

| Check | Result to Rynth |
|---|---|
| Not in the world, teleporting, or Thread zone not known yet | busy, code `0x1D` |
| Inside a Thread | refused |
| Type not on the list, or a malformed payload | refused |
| An item move is pending or a swing is running, for the types that wait on it | busy, `0x1D`, without the red on-screen line |
| More than 50 actions in one second | busy (the relay drops messages past 200 a second) |
| The operation sent something, or started something pending | accepted |
| Nothing was sent | busy if the client is busy, else refused |
| The send threw, or the connection is down | failed |

The list has 32 types: the 22 in the RynthLink spec, plus 10 that RynthHost's code sends and the spec does not list.

| Type | Runs through | Note |
|---|---|---|
| `0x0008`, `0x000A` melee, missile | `host.attack` | Same target already pending: accepted, nothing sent again |
| `0x0015` Talk | `sendGameAction` | `@` commands included. Rynth itself turns `/word` into `@word` |
| `0x0019` put, `0x0054` merge, `0x0055` split | `runPlacement` | Exact slot kept. Exists in `main.ts`, needs exposing |
| `0x001A` wield | `host.wieldAt` | Refused for an item not carried |
| `0x0035` use with target | `host.useWithTarget` | |
| `0x0036` use | `sendGameAction(Use)` after a resolve check | Not `host.use`: that can wield, open a trade or raise a dialog, and always reports success |
| `0x0048`, `0x004A` cast | `host.cast` | Refused outside magic mode |
| `0x0053` combat mode | `host.setCombatMode` | Already in that mode: accepted |
| `0x005D` tell, `0x01DF`, `0x01E1` emotes | `sendGameAction` | |
| `0x0063` teleport to lifestone (unlisted) | `sendGameAction` | No payload |
| `0x00C8` identify | `host.appraise(guid, quiet)` | Never opens the Examine window, unless the player asked for the same item |
| `0x00CD` give | `host.give` | |
| `0x0195` stop viewing | the client's own container close when it is the open one, else raw | Needs exposing |
| `0x01B7` cancel attack | `host.cancelAttack` | |
| `0x01BF` query health | `sendGameAction` | Live check: must not freeze the player's target bar |
| `0x0275` answer a confirmation | the open dialog's own answer | Needs a hook that remembers the dialog's type and context |
| `0x027D` salvage | `host.salvage` | Judged by what was sent |
| `0x001B` drop (unlisted) | `host.drop` | |
| `0x005F` buy, `0x0060` sell (unlisted) | `sendGameAction`, only for the open vendor | |
| `0x01F6`, `0x01F7`, `0x01F8`, `0x01FA`, `0x01FB`, `0x0204` trade (unlisted) | `host.tradeAction`; opening one is raw after the peace-mode check | RynthAi has trade chat commands |

The four raise and train types (`0x0044` to `0x0047`) stay off the list in Phase 1. Only Rynth's own windows send
them, and those are Phase 2.

If Rynth does not list `action_results`, the same path runs and no result is sent.

### Movement

`movement.ts` keeps the keys Rynth wants apart from the keys applied to the client and reconciles them each
frame. A window blur releases every held key (`main.ts:21960`), and a bot must keep running when the player
switches windows, so the wanted keys are applied again on the next frame.

- KEY, AUTORUN and STOP drive the agent entry points of `CameraController`. AUTORUN uses the synthetic source,
  because the plain one reads as the player taking over.
- FACE sets the heading at once. Rynth assumes the turn is instant and reads the heading back from the next
  POSE, so a gradual turn would look like a failed one. Visible effect: the character snaps round.
- JUMP uses the existing `JumpDrive`: the signs of `vx` and `vy` choose the keys, `extent` the charge.
- **The player always wins.** Pressing a movement key, autorun or Stop releases Rynth's keys. Rynth's wanted keys
  are applied again one second after the player lets go. Its other actions continue throughout.
- When both hold the same key, releasing Rynth's must not release the player's, and the reverse.
- Everything is released, and nothing re-applied, on link loss, game disconnect, teleport, death, logout and
  inside a Thread.
- Released includes combat. When Rynth was the last to attack, a release drops what the attack controller has not
  sent, cancels a swing waiting on a stance change and sends CancelAttack, inside `asRynth`. It does this once per
  attack. An attack the player has made by hand since is left alone, and so is an attack key the player holds, which
  Rynth's own cancel leaves held too.
- A selection made for Rynth (SELECT, and while linked the swing's, the cast's and Auto Target's) leaves an armed
  "use item on..." waiting for the player's own pick.
- While the player holds an attack key, Rynth's attack is answered busy and its delayed swing is not sent.
- A key or button let go unheard (focus lost, the attack button let go off the button) would hold that for good, so
  while linked the request is abandoned then, and once when a link becomes linked. A repeat the server runs is kept.
- The server keeps one health target per player. After Rynth asks for another creature's health, the client asks for
  its selection's again, if it had asked for it.

### Threads

| Zone | Rynth's control | What happens |
|---|---|---|
| Unknown | paused | Actions answer busy. One chat line if it lasts 10 s. |
| Outside | on | |
| Inside | off | `/ra stop` goes to Rynth, actions are refused, and the player reads "Rynth is off inside Threads." |

After leaving a Thread, control stays off until the player types a Rynth command. Server messages and position keep
flowing inside a Thread, because Rynth would otherwise lose track of the world and need a relog. That is reading,
not automation.

### Auto Fight and Patrol

`AutoPlayController` gets an optional `blocked()` check in `zoneAllows()`, which every way of turning it on uses.
While a link is accepted, both toggles refuse with one line. If either is on when a link is accepted, it stops.

### Chat

Lines whose first word is in Rynth's `commandPrefixes` go to Rynth, not the server. PRINT lines appear in chat.
With no link, those words behave as they do today.

### Connecting (last PR)

- **Connect Rynth**, off by default and remembered (`dw.rynthLink` in localStorage). Its one control is Rynth's icon in
  the status strip (`stripIcon.ts`): a click turns it on, a right-click turns it off, and the hover text says what the link
  is doing. It was first a checkbox row in Settings, which the owner had removed on 2026-12-27.
- The page dials `ws://127.0.0.1:9191`, the player's RynthLink browser bridge. There is no pairing link. The page's
  HELLO carries an empty token, which the bridge fills in.
- It connects at character select, once the character list has named the account, and tries again 5 s after a failed
  attempt ends, while still there. Nothing is tried in the world. Chrome asks permission before a website reaches the
  player's own PC, so the status line says the prompt is coming.
- A browser gives a page no reason for a failed connection, so "not running" and "permission refused" share one line.
- The page security policy gains one loopback address, `ws://127.0.0.1:9191`, in both copies
  (`deploy/web/entrypoint.sh` and `tools/lib/web-release.mjs`), with both pinning tests updated. The comment there
  says no other host is ever added; approving this design approves this one. The policy change and the release switch
  both come after a live check with the real Rynth.

### A hostile peer on the port

Any program on the player's PC can listen on the bridge's port, so nothing it sends is trusted.
Whoever listens on that port can play the character, server commands included (a `Talk` that starts with `@`); what
follows limits what it can do beyond that.

- Chat prefixes: only `/ra /rynth /vt /mt /ub /rnav /rdef /ginv /lua /rn /ro /rsort /rv /rq` are accepted from HELLO_ACK
  (rynth-host and its plugins). Others are ignored, so it cannot claim `@passwd` or `/tell`. `/myquests` is a server
  command and is not one of them. While linked, `/vt`, `/mt` and `/ub` go to Rynth instead of this client's own.
- A second: 50 actions and selections, 20 controls put down (letting go and STOP are never held back), 200 printed
  lines. An action payload is at most 16 KiB.
- A printed line starts with `[Rynth` and never has the colour of a tell or of a system message.
- With no link and the character in the world, server messages are not copied at all.

## The server's switch

The owner can turn Connect Rynth off and on for everybody, live, with `@modifybool web_rynth_enabled false|true` on the
game server (default true). This is the one exception to "switches are code constants": `RYNTH_LINK_RELEASED` stays the
code switch for whether the client has the feature, and this is the server's say on whether it may be used now.

- **Wire** (`DW/rynthlink/policy.ts`). C2S `0x44570016` RynthPolicySubscribe: u32 version 1, u32 flags 0. S2C
  `0x44570017` RynthPolicyUpdate: u32 version 1, u32 flags, bit 0 = allowed. Sent once per subscribe and on every change
  of the setting. The server's side is specified in the game server's repository (`Docs/WebClient/rynth-policy-v1.md`).
- **Asked** only while the setting is on: at login-complete, before the zone subscribe, and when it is turned on
  in the world. No answer (an older server): allowed.
- **Off:** the link is closed, what Rynth held is released, nothing is dialled or retried and no permission is asked.
  The icon's hover text and one chat line say so. The setting stays on. The page remembers "off" until an update says otherwise,
  across logout and login, but not across a reload.
- **On again:** nothing links by itself in the world; the hover text and one chat line say to log out to character select.
- **Before the first answer of a page** the client does not know, so a dial at character select, or the permission
  question, can happen with the switch off. The link then closes at login-complete, before Rynth can act.
- **Limits:** the server cannot tell Rynth's actions from the player's, so this switches off this client's own link and
  nothing else. It does not touch Rynth in the retail client, nor Auto Fight or Patrol.

## The status strip icon

The setting is also an icon in the status strip (`DW/rynthlink/stripIcon.ts`), in the slot retail's mini-game icon
has: dull, yellow (Rynth answered on its port, no link) or green (linked). In the world, where a link is never made,
the connector LOOKS for Rynth with the setting on: it opens the socket and closes it without HELLO, at world entry,
on a click, after a lost link and every 30 s while the page is visible, one at a time. With the permission
unanswered it looks from a click only. A look is cancelled at logout, on the server's "off" and when the setting
goes off.

## Testing

- `tests/_harness/fakeRynth.ts`: an in-memory `rynth-host` stand-in. No sockets.
- Eight small test files, `tests/verify-dreamweave-rynthlink-*.ts`: frames, tap, session, actions, movement, pose,
  gate, exclusion. Each runs alone on the sim queue.
- Cases that must exist: rebuilt bytes equal the originals; nothing lost across the front door, Play and logout; the
  `[WEB] ` line never leaves the page; every listed action gives exactly one result; Rynth's uses and casts never come
  back as OWN_ACTION; both hold the same key; keys survive a window blur; Thread entry and exit.
- The fake host only proves we match our reading of the spec. Frames recorded from the real `rynth-host` replace the
  hand-made ones in the last PR.
- Live: RynthLink's own checklist, items 1 to 13 and 27 to 30, against a local ACE server.

## Pull requests

| PR | Content | Needs |
|---|---|---|
| 1 | `frames`, `transport`, `session`, fake host, frozen contracts | - |
| 2 | `ensureAgentHost()` split and the exposed placement and container operations. Live Fight and Patrol check. | - |
| 3 | `tap`, the edition switch and guard, creation-site hooks | 1 |
| 4 | `actions` | 1 |
| 5 | `movement`, `pose`, `gate` | 1 |
| 6 | `controller`, `main.ts` wiring, exclusion with auto-play | 2, 3, 4, 5 |
| 7 | WebSocket, connector, Settings row; then, after a live check, security policy, recorded frames, switch on for players | 6 and Rynth's published changes |

PRs 1 and 2 run in parallel, then 3, 4 and 5. Until PR 7 the switch is on only in the agent test build, so no
player can reach any of it.

## Risks

1. **A fight and loot over RynthLink has never been shown on a live server.** Mitigation: the live check in PR 7 is
   the gate for release and for Phase 2.
2. **A hung `rynth-host` leaves keys held.** The protocol has no heartbeat and only a closed socket releases keys.
   Mitigation: ask the author for one; the player's own key press or Stop always takes over.
3. **Two attackers.** The client repeats a melee swing by itself while Rynth also sends swings. Live check.
4. **The host split could disturb Auto Fight or Patrol.** Mitigation: PR 2 ships alone with a live check of both.
5. **Browsers may tighten local connections further.** Test Chrome, Edge and Firefox in PR 7.

## Needed from Rynth's author

1. A fixed port, one frame per binary WebSocket message, and whether the length prefix stays.
2. An `Origin` allowlist: play, web-stage, and a way to add a local development address.
3. How the page gets the token.
4. The 13 unlisted action types added to the spec.
5. A heartbeat, for example every 2 seconds.
6. A build of `rynth-host` players can download.

## Left to the builder

Internal class structure, test file internals, exact wording in `copy.ts` (shown to the owner in PR 7), and the
tuning numbers above once measured.

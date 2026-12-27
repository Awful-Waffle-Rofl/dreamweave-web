# Hovering health bars - design

Date: 2026-12-26. Repos: `Awful-Waffle-Rofl/dreamweave-web` (bars) and `Awful-Waffle-Rofl/WaffleACE` (health feed).
Wire contract: WaffleACE `Docs/WebClient/health-feed-v1.md`.

## Intent

An optional small health bar over hurt or selected creatures, so a fight can be read without selecting each target.

## Owner decisions (2026-12-26)

- Build the feed and the bars.
- The bar carries three light dividers, at 75, 50 and 25 percent, so it is clear when a creature passes each mark.
- Fellowship members get bars from the fellowship data the client already receives. Nothing new is built on the server
  for them, and the feed never carries a player.

## Where each bar's value comes from

| Creature | Source |
|---|---|
| Monsters and pets | the health feed; no entry means full health, once a Snapshot has arrived |
| Fellowship members | the retail FellowshipFullUpdate / FellowshipUpdateFellow, already kept by `GameUI` |
| The current selection | its retail UpdateHealth reply (`hudState.target.healthFraction` once `healthReceived`), which wins over the feed |

Order for one creature: selection reply, then fellow, then feed. A value of 0 draws no bar. No known value draws no bar.
The player never gets a bar over their own head. An old server that never answers the subscribe leaves the selection
and fellow bars working.

The server sends a fellow's vitals only to clients that said their fellowship pane is shown. `GameUI.setFellowVitalsWanted`
already asks for them with the pane closed. It holds one boolean today, set by the agent; the bars become a second
requester, so one requester letting go must not cancel the other.

## Which creatures get a bar

- The selection, at any range, when its value is known (full health included).
- Any other creature with a value from 1 to 99, within 35 m, nearest first, at most 24.
- Only what the overlay's `anchorOf` accepts (drawn and built). The overlay has no depth test, which is why a creature at
  full health that is not selected gets no bar: a bar on everything would show monsters behind hills.

## Look

Sizes are 1080p values times the overlay's screen-height factor (`ctScale`). All of them are named constants.

- 72 x 8 px, dark backing `rgba(0,0,0,0.62)`, 1 px light outline `rgba(255,255,255,0.38)` (a dark one leaves the empty
  part invisible on dark ground), 2 px corner radius.
- Fill from the left, coloured by quarter (owner pick, 2026-12-26): `#4CB06A` green from 75 percent, `#C9C23A` yellow from
  50, `#E8902E` orange from 25, `#D8402F` red below. Monsters, fellows and pets are coloured alike.
- Dividers: three 1 px lines, `rgba(255,255,255,0.85)`, at 25, 50 and 75 percent of the inner width, drawn over both the
  fill and the empty part, always visible. Each starts on a whole pixel: one on a half pixel smears into a pale 2 px band.
- The bar stands on the head anchor. The debuff row sits above it with a 3 px gap, and numbers start above whichever
  of the two is shown.

## Setting

A third switch beside the two existing ones: "Health bars over creatures", key `dwHealthBars`, stored as `healthBars` in
the same `dreamweave.combatOverlay.v1` record. Off by default, and a record without the field reads as off. The
subscribe goes out only when the switch is on (at login, or when it is turned on in the world).

## Cost rules

The overlay's own rules hold: pooled elements, one anchor projection per target per frame, no style write when the
rounded value is unchanged, no layout read, nothing built while the switch is off. The fill is a `transform: scaleX`
on one element, not a width change, so a hit never causes layout.

# Ctrl+click quick move - design

Status: approved by the owner 2026-12-06 (all three PRs). Reading copy: Claude Doc "Web Client - Ctrl+Click Quick Move: scope and plan".

## Goal

Ctrl+click (Cmd+click on macOS) on an item cell does in one click what the player would otherwise do by dragging
the item to the panel that is open. DreamWeave edition only (`isDreamWeave()`), web client only. No ACE change:
every action reuses a path the client already has.

## Gestures

| # | Panel open | Ctrl+click on | Action | PR | Existing path reused (GameUI.ts unless noted) |
| --- | --- | --- | --- | --- | --- |
| 1 | Vendor | Vendor ware (shop list) | Buy now, through the Buy button's path including `vendorBuyRefusal` | 1 | shop-list Buy handler |
| 2 | Vendor | Own pack item | Add whole stack to the sell list | 1 | `acceptVendorSellDrag(vendorDragItemOf(item))` |
| 3 | Vendor | Buy-list or sell-list entry | Remove it from the list (same as its double-click) | 1 | the lists' `onDoubleClick` handlers |
| 4 | Trade | Own pack item | Add to my side of the trade | 1 | `dragCallbacks.onDropToTrade(guid)` |
| 5 | Trade | Worn item on the paperdoll | Add to trade | 1 | `dragCallbacks.onDropEquippedToTrade(slot)` |
| 6 | Salvage (Ust) | Own pack item, or worn item | Add to the salvage list | 2 | `addSalvageItem` |
| 7 | House buy/rent | Own pack item | Add to the payment tray of the shown tab | 2 | `dragCallbacks.onDropToHousePayment(guid, tab)` |
| 8 | Open external container (chest, corpse, house storage) | Item in that container | Take it into the main pack | 3 | `containerCallbacks.onTakeItem(guid)` |
| 9 | Open external container | Own pack item | Put it into the container | 3 | `containerCallbacks.onStoreItem(guid, 0)` |

Everything else (no panel open, a side-pack item, a selected NPC or player) falls through to the normal click.

## Rules

- Resolver: `packages/renderer/src/dreamweave/input/quickMove.ts`, a pure function from (source cell kind, guid,
  open-panel state) to one action or `none`. No DOM.
- Priority when several panels are open: trade, vendor, salvage, house payment, open container. First open wins.
- Fires on `click` (release), not on press. Retail selection on mousedown (`onItemListPress`) stays as it is, so the
  item is selected and the split size is the whole stack. The browser sends no `click` after a drag, so ctrl+drag
  still drags.
- Modifier: `ctrlKey` on Windows/Linux, `metaKey` on macOS (macOS turns Ctrl+click into a right-click = Examine).
- Does nothing while an armed target mode is waiting (`itemListTargetedClick` consumed the press).
- When a quick move applies to a cell in the current panel state (the resolver returns an action that is wired), the
  cell's double-click binding must not act (pack double-click = Use, which wields). When nothing applies (no panel
  open, a side-pack item, an action not wired yet), ctrl+double-click behaves as it always did: Use, Take.
- `MouseEvent.detail` is not consulted: browsers keep counting it up for rapid clicks near one spot, so a burst of
  fast ctrl+clicks on different items must all move. Instead a quick move on an item (guid) is dropped when the SAME
  guid ran one less than `QUICK_MOVE_REPEAT_MS` (500 ms) ago (`dreamweave/input/quickMoveRepeat.ts`); a different guid
  always runs at once. This still stops the second click of a double-click, and a double buy. One exception: a stacked
  ware (`buyNow`, shop stack >= 2) on the player's mule vendor (wcid 1003150, ACE `MuleSummonHandler.MuleVendorWcid`)
  may repeat, because a withdrawal leaves the ware listed with a smaller count. Container moves keep their own
  one-in-flight queue (`QUICK_MOVE_QUEUE_GAP_MS`), unchanged.
- Every quick move moves the whole stack (the sell and trade adds select the item and reset the split first).
- No new chat text: the reused paths already print their refusals; when nothing applies the click just selects.
- Options toggle "Ctrl+click quick move", default ON, browser-local, following
  `dreamweave/combat/combatOverlaySettings.ts`.
- Rows 8-9: ACE walks the player to the container and plays a pickup motion for each item
  (ACE `Player_Inventory.cs:1231-1279`). While a pickup is in progress ACE queues at most one PutItemInContainer, only in
  the pickup's Return phase (`:1019-1029`); any other is answered with WeenieError YoureTooBusy plus
  InventoryServerSaveFailed. The client picks the GameAction per item, and a container quick move can emit any of three:
  PutItemInContainer, StackableMerge (the item merges into a stack at the destination) and StackableSplitToContainer
  (a lowered split). ACE refuses the last two while the player IsBusy, with no queueing at all
  (`Player_Inventory.cs:2680`, `:3384`). So container quick moves go through a client-side FIFO queue
  (`dreamweave/input/quickMoveQueue.ts`, pure, injected clock and send):
  - the first quick move is sent at once; further ctrl+clicks while one is in flight are queued, and a guid already
    queued, retrying or in flight is skipped;
  - the next is never sent inside the handler that settled the previous one: it goes out through the queue's scheduler
    at least 250 ms later (above the client's 0.2 s Use repeat gate);
  - a move settles when the client's inventory update for that guid arrives (`GameUI.itemRequestAnswered`:
    ServerSaysMoveItem, -Remove, -SetStackSize, a delete) or fails (`InventoryServerSaveFailed` for that guid);
  - a failure that is a busy refusal (WeenieError YoureTooBusy, or one noted after the move was sent, within 2 s before the save failure) re-sends
    the same move after 1.2 s, at most 2 times, then drops it and moves on; any other failure drops it at once;
  - a send that puts nothing on the wire (a refusal, a gate) or throws counts as a failure without a retry: the queue
    moves on after the gap instead of waiting out the timeout;
  - a safety timeout of 10 s, measured from the send, advances the queue so a lost answer never stalls it;
  - the queue is cleared when the container closes, the player moves out of range, another container is shown, on
    teleport and on logout.
- A press that ran an armed target mode makes the click that follows it a no-op for every quick move, container
  store included; a new press on any cell starts a fresh gesture.

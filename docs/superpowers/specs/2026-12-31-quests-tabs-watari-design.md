# Quests window tabs, Watari Jun stamp list and turn-in signal

Status: approved by the owner 2026-12-31. Mockup: https://claude.ai/artifact/Bu9zgoyvTsdCJf4ReRdfrA (first frame).

## Why

- Kill Tasks became its own window with its own skull icon in the main icon row. The owner wants it inside the
  Quests window: fewer main icons.
- Quest stamps pay rewards every 50 to 100 stamps up to 5,000. Today only the bottom of the Character Information panel
  shows the next one, and that panel opens from a key command alone. It knows about waiting gems only: the client drops
  the crate and Drift Pack bits the server sends (`parseStamps`,
  `packages/renderer/src/dreamweave/quests/questTracker.ts`), so a waiting crate is never mentioned and crate-only rungs
  show a blank reward.

## Owner's decisions (2026-12-31)

- Kill tasks: tabs in the Quests window (option 1A). Cap how many active ones show.
- Stamps: the vertical list (2B), as a tab of the same window. It is a view of rewards, not a second quest tracker.
- Signal: a badge on the Quests icon plus a pop-up (3A + 3C).
- The stamp ladder at the bottom of Character Information goes away; the Stamps tab replaces it.
- A character that has gems of its own to collect shows the badge, alts included.

## Goals, non-goals, what would make it a failure

- Goal: one window, one main icon, for quests, hunts and stamp rewards.
- Goal: with no window open, a player can still tell that a reward is waiting.
- Non-goals: server changes (except the two chat lines that say `in the Kill Tasks window`); retail client changes; new kill task rules; crate contents (the server does not send
  them, and fixed text would go stale at the next loot change).
- Failure: a hunt or a reward becomes harder to find than today; a badge that never clears; any new icon in the row.

## Approaches considered

1. One window with tabs (picked). The Kill Tasks view and its model move in as a tab body. Shortest window; hunts and
   quest steps are not visible together.
2. One window with stacked sections. Both visible, but about 500 px tall with three hunts.
3. A button in Quests that opens today's separate window. Smallest change, still two windows.

## Behaviour

### The window

- The Quests window (id 21) has the tabs `Quest`, `Kill tasks`, `Stamps`, in that order, under the title bar.
- The chosen tab is remembered per character. The first time it is `Quest`.
- `Kill tasks` is listed while the server supports kill tasks; `Stamps` while the server has sent a ladder with the
  milestone system on. With only `Quest` left there is no tab row and the window looks as it does today. If the chosen
  tab goes away, the window shows `Quest`.
- The Quest tab holds everything the window shows today, the `Just started` row and the button row included.
- Folded, the window is its title bar, as today. The title still names the tracked quest.
- One size is saved for the window, as today. Unsized, it fits the open tab, and on Kill tasks and Stamps it stops above the
  toolbar and the main chat and scrolls, as today's Kill Tasks window does. Sized, the tab body scrolls.
- Each tab keeps its own scroll position while the window is open.

### Kill tasks tab

- Same rows, order, colours, Undo, `ready to turn in`, `more`, timers and directions as today's Kill Tasks window
  (`KillTasksModel` is unchanged).
- Cap: 5 active hunts. The rest sit under the `more` line. Hunts ready to turn in fold into one line and never use one
  of the 5. If the player makes the window taller, more rows fit, as today; a window made shorter
  still lists 5 and scrolls.
- The tab label carries the number of active hunts, and a gold dot while at least one is ready to turn in.
- With no hunts the tab says `No kill tasks yet.`
- A Track or a Random that lands on a kill task opens Quests on this tab with the row in view; one that lands on a quest
  opens the Quest tab. That includes the Track button of the `Quest started` pop-up. A kill never changes the tab.
- A kill task route keeps running when the player changes tab. Closing the window ends it, as closing the Kill Tasks
  window does today.

### Removed

- The Kill Tasks window (id 24), its x, its skull icon and the `Show Kill Tasks window` checkbox in Options.
- A saved place, size or closed state of window 24 is ignored. A window docked to it docks to Quests instead.
- Tasks the player had hidden stay hidden.
- Once per character, at the first login with this version: a player who had Quests closed or folded but Kill Tasks
  showing, and who has hunts, gets Quests opened on the `Kill tasks` tab, so nobody loses sight of their hunts. After that a closed window
  stays closed until the player, a Track or a Random opens it.

### Stamps tab

- Top: the account total, `612 stamps on this account`. Under it a bar from the last payout to the next one and
  `138 to the next payout: Mines gem, Low crate`.
- While something can be collected: a gold box `Ready at Watari Jun` with the rewards, gems first (`Drift gem, 2 Low crates`) and a
  `Go (/mp)` button. The button does exactly what typing `/mp` does; Watari stands where that recall lands.
- The list, top to bottom: every milestone with something to collect, the last one passed, a `You: 612` line, then the
  next 5. `Show N earlier milestones` and `Show the rest, up to 5,000` open the other ends.
- A diamond marks a milestone paid by Watari (gem, crate, Drift Pack); a circle marks one that applies by itself. Each
  row names its rewards and how far away it is (`in 88`). A collected one says `Collected`.
- All milestones passed: the `You` line says `Every milestone reached`.
- The account's best count (`highWater`) places `You` and every distance, as the server's ladder does. When it is above
  the current total (a character was deleted), a muted line says `Milestones count your best: 640`. A gem the current
  total no longer covers is shown with its distance from the total, not as ready.

### What counts as waiting

One rule, used by the box, the dot, the badge and the pop-up:

- a gem: the rung has Gem, not GemClaimed, and `accountTotal` is at least the threshold;
- a crate: Reached, a crate tier, not CrateClaimed;
- a Drift Pack: Reached, Pack, not PackClaimed.

The number is the count of those rewards. It falls when the server's next stamp update says so, never on a guess. A
reward refused for lack of pack room therefore stays lit.

### Signal outside the window

- Quests closed: the Quests icon carries a gold badge with the number; its tooltip says `2 rewards waiting at Watari Jun`.
- Quests folded: the same badge in the title bar. Quests open on another tab: a gold dot on the `Stamps` label.
- Pop-up when a reward starts waiting during play because the best count passed its milestone: `750 quest stamps reached`, the rewards, `Show`
  (opens Quests on Stamps) and an x. It uses the `Quest started` pop-up's place, look and 12 seconds; if both are due,
  they show one after the other. Several milestones at once make one pop-up, for the highest, listing everything new.
- No pop-up at login, on a reconnect, for a character switch or for rewards that apply by themselves.

## Left to the builder

- File layout, as long as DreamWeave code stays under `packages/renderer/src/dreamweave/`.
- How the tab bodies share redraw, focus and scroll handling.
- Exact pixel values, following the mockup and the window's current styles.

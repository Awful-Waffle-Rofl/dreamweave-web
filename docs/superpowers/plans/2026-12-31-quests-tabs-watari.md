# Quests window tabs and Watari Jun rewards: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** One Quests window with the tabs Quest, Kill tasks and Stamps, and a badge and pop-up when Watari Jun has a reward.

**Architecture:** `QuestsPinsPanel` keeps the frame and gains a tab row; the other two tabs are `QpTabBody` objects (`quests/qpTab.ts`)
it mounts into its body. The Kill Tasks window's drawing code becomes such a body and its window half goes away. Stamps is a new pure
model plus a body. One function decides what is waiting at Watari; box, dot, badge and pop-up all read it.

**Tech stack:** TypeScript, plain DOM, vitest with happy-dom.

**Spec:** `docs/superpowers/specs/2026-12-31-quests-tabs-watari-design.md`. Mockup: https://claude.ai/artifact/Bu9zgoyvTsdCJf4ReRdfrA

## Global constraints

- DreamWeave code lives under `packages/renderer/src/dreamweave/`; upstream files (`main.ts`, `GameUI.ts`) get minimal guarded hooks.
- Server text reaches the DOM only through `textContent` and attributes.
- ASCII only in code, comments, docs and player text (write a multiplication sign as `\u00d7`, as today).
- No new test reads `packages/**/*.ts` source text. No `Math.random` anywhere, comments included. No real delays in tests.
- Nothing new in the main icon row. No server message is added or changed.
- Tab names exactly `Quest`, `Kill tasks`, `Stamps`, in that order. Colours are the window's own (#16140a, #c9a04a, #e4cc83, #e9e1c8,
  #b9ae8a, #7fc47f, #ffd24a). Tab row 26 px high, 6 px gap under it.
- A pointer click on any new button leaves no focus on it (Enter opens chat in the game); a keyboard press keeps it.
- Per-frame `update` does no work beyond comparing versions when nothing changed.

## Review focus

1. A row, tab count or title changing between mousedown and mouseup on a Kill tasks button: the click still lands (Task 2).
2. The kill task list or the ladder arriving after the window opened with that tab remembered: Quest shows, then the remembered tab, and
   the saved choice is not overwritten (Task 2).
3. A layout or geometry saved by the old client with window 24 in it, 21 docked to 24 included: no loop, no lost Quests window, and
   nothing of id 24 is ever sent to the server (Task 2).
4. Login, reconnect and character switch with rewards already waiting: badge at once, no pop-up (Task 3).
5. An alt with the account's crates collected and its own gem not: badge 1, the row says the gem is ready and the crate collected
   (Tasks 1, 3).

---

### Task 1: Stamp rewards - parser, model, Stamps tab body, old ladder removed

**Files:**
- Modify: `quests/questTracker.ts` (`StampLadderRow`, `parseStamps`), `ui/GameUI.ts` (`charInfoStampsList`, `charInfoStampsSource` and
  their mount and dispose), `main.ts` (the `charInfoStampsSource` line)
- Create: `quests/stampRewards.ts` (pure), `quests/StampsTab.ts` (DOM)
- Delete: `ui/charInfoStamps/` and its two test files with their `shard-timings.json` lines; drop the stamps cases in
  `tests/verify-dreamweave-charinfo-augs-gameui.ts`
- Test: `tests/verify-dreamweave-stamp-rewards.ts`, `tests/verify-dreamweave-stamps-tab.ts`, wire cases in
  `tests/verify-dreamweave-quest-tracker-v2.ts`

(`quests/`, `ui/` are under `packages/renderer/src/dreamweave/` except `ui/GameUI.ts` and `main.ts`, which are under `packages/renderer/src/`.)

**Produces:**

```ts
// questTracker.ts
export interface StampLadderRow { threshold: number; reached: boolean; gem: boolean; gemClaimed: boolean;
  crate: 0 | 1 | 2 | 3; crateClaimed: boolean; pack: boolean; packClaimed: boolean; label: string }
// stampRewards.ts
export interface StampReward { threshold: number; kind: 'gem' | 'crate' | 'pack'; name: string }
export function waitingRewards(s: StampsState | null): StampReward[];
export function rewardList(r: readonly StampReward[]): string;
export function waitingText(n: number): string;
export interface StampNotice { threshold: number; rewards: StampReward[] }
export class StampNotices { next(s: StampsState | null): StampNotice | null; reset(): void }
export function buildStampsView(s: StampsState, open: { earlier: boolean; later: boolean }): StampsView;
// StampsTab.ts
export class StampsTab implements QpTabBody { constructor(doc: Document, deps: { stamps(): StampsState | null; goMarketplace(): void }); reset(): void }
```

Decisions:
- Row flags: bit0 Reached, 1 Gem, 2 GemClaimed, 3-4 crate tier `(flags & 0x18) >> 3`, 5 CrateClaimed, 6 Pack, 7 PackClaimed.
- Names: `Portal gem: Drift` gives `Drift gem`; tiers 1, 2, 3 give `Low crate`, `Medium crate`, `High crate`; pack `Drift Pack`. Every other
  comma-separated part of the label applies by itself.
- `waitingRewards` is the spec's "What counts as waiting", in threshold order, empty when null or not enabled.
- `rewardList` sorts gems, crates, packs, groups equal names (`2 Low crates`, `2 Drift Packs`); past 4 groups the first 3 and ` and more`.
- `StampNotices`: the first enabled state after `reset()`, null or a disabled state is the baseline and gives null. Later, the waiting
  rewards of rungs with `prev.highWater < threshold <= highWater`; none gives null; `threshold` is the highest of them.
- View texts are the spec's and the mockup's: `612 stamps on this account` (`1 stamp`), `138 to the next payout: ` + rewards,
  `Every payout reached`, `Ready at Watari Jun`, `Go (/mp)`, `Show 5 earlier milestones` (`1 earlier milestone`) / `Hide earlier milestones`,
  `Show the rest, up to 5,000` (the ladder's last threshold) / `Show fewer`, `You`, `88 to the next one`, `Every milestone reached`, `in 88`,
  `Ready`, `Collected`, `Milestones count your best: 640`.
- A ready row names what is waiting in its main line; what was already collected goes in the muted line (`Low crate collected`), with
  the part that applies by itself. A passed rung whose gem the total no longer covers says `Gem in 40`.
- `StampsTab.available`: enabled with at least one row. `count` is always 0; `dot` is `waitingRewards(...).length > 0`. It redraws only when
  the state object or an open flag changed. The earlier/later flags last until `reset()`. Styles are its own `<style>`, classes `dwst-*`.
  Go's `title`: `Recall to the Marketplace, the same as typing /mp`. The list grows with the window (no inner scroll box).

Steps: failing test, code, pass, commit, for each of: parser; model; notices; tab body; removal.

- [ ] Parser: a row with flags 0x01|0x02|0x10|0x20|0x40 reads reached, gem, unclaimed, crate 2, crateClaimed, pack, pack unclaimed.
- [ ] Model: 612 stamps, 100 and 250 collected, 500 not: waiting is Drift gem and Low crate; the shown rungs are 500, 600, You, 700, 750, 800,
  900, 1,000; `Show 5 earlier milestones`. Also 0 and 5,000 stamps, best above total, alt with only the gem, crate-only rung.
- [ ] Notices: baseline silent; 740 to 760 gives 750; 240 to 510 gives one notice for 500 with everything new; a total falling and
  rising again under the same best is silent; a switch turned on is silent; reset then a high count is silent.
- [ ] Tab body: focus, `Go` calls `goMarketplace` once, a second `update` with the same state returns false and keeps the same nodes.
- [ ] Removal: `git grep -n "charInfoStamps\|mountStampsSection\|stampsModel"` prints nothing. The Character Information panel still
  ends with the augmentation list.

### Task 2: Tabs in the Quests window, Kill Tasks window retired

**Files:**
- Modify: `quests/QuestsPinsPanel.ts`, `quests/questsPinsModel.ts` (`QpUiState.tab`), `quests/killTasksWiring.ts`, `quests/killTasksStorage.ts`,
  `quests/questWindowOptions.ts`, `quests/randomOfferBox.ts` (comments), `reportissue/ReportIssueForm.ts`, `ui/snap/snapModel.ts`,
  `ui/snap/snapController.ts`, `ui/snap/keepClearIds.ts`, `ui/FloatyWindowModel.ts`, `ui/GameUI.ts`, `main.ts`, `docs/rynthlink.md`
- Create: `quests/KillTasksTab.ts` from the drawing half of `quests/KillTasksWindow.ts` (`git mv`, then edit); no window half remains
- Test: `verify-dreamweave-kill-tasks-window.ts` becomes `verify-dreamweave-kill-tasks-tab.ts` (`git mv`); new
  `tests/verify-dreamweave-quests-tabs.ts`; update joined, anchors, size-reset, opacity, offer-box, snap and pins-window tests

**Produces (Task 3 uses):**

```ts
// QuestsPinsPanel
interface QuestsPinsDeps { tabs?(): Partial<Record<'killTasks' | 'stamps', QpTabBody>>; keepClear?(): ReadonlyArray<HeightRect>; closed?(): void }
showTab(tab: QpTabId): void;                 // opens the window; also unfolds it for killTasks and stamps; saves the choice
get shownTab(): QpTabId | null;              // null while closed or folded
get sizedHeight(): number | null;            // the player's saved height, null when the window fits its content
// KillTasksTab implements QpTabBody { reveal(id: string): void; endSession(): void }
// killTasksWiring: createKillTasks(doc, deps) -> { model, tab, supported, track, randomSent, update, endSession }
```

Decisions:
- `QpUiState` gains `tab: QpTabId` (default `quest`, parsed defensively). The shown tab is the saved one while its body is `available`, else
  `quest`; falling back never writes the choice.
- The tab row (buttons, `aria-pressed`, `count` after the name, a 7 px gold dot) is there only while another tab is available. Folded: no row.
- While a tab other than Quest stays on screen its body element is never detached, moved or rebuilt by the window; the title and the tab row
  are replaced around it. The body's class gives it the scroll box behaviour of `.dwqp-body`.
- The window keeps each tab's scroll position until it closes.
- Unsized, on Kill tasks and Stamps: `capHeight` with `keepClear` (toolbar, main chat); on Quest exactly as today.
- Kill tasks tab: `count` is the hunts in progress, under `more` included, hidden and ready ones not; `dot` is `ready.count > 0`; `available` is
  `store.supported`. Rows: `max(5, rowsThatFit(sizedHeight))`, with the tab row's 32 px added to `KT_CHROME_PX`. No hunts and nothing else to
  list: `No kill tasks yet.`
- `killTasksWiring`: `revealQuests` becomes `showTab(tab)`. A marked row: `tab.reveal(id)`, `model.show(id)`, `showTab('killTasks')`. A quest answer:
  `showTab('quest')`. The panel's own Track (toast, Just started) goes through `killTasks.track` in `main.ts`.
- `userClose` calls `closed`, which main.ts wires to `killTaskDirections.stop()`. A tab change or a fold does not stop the route.
- Once per character (storage key `dw-qp-kill-tab:<scope>`, written at the first supported list): Quests closed or folded, the old
  `dw-kill-tasks-closed:` choice not `1`, and hunts to show: `showTab('killTasks')`. The hidden-tasks key is unchanged.
- Window 24: out of `SNAPPABLE_WINDOW_IDS`, `LATE_DEFAULT_DOCK_IDS`, `PLAYER_CLOSED_LEADER_IDS`, the default layout and the migration steps.
  `parseUiLayout` drops an entry for 24 and turns `to: 24` into `to: 21`; window 21 docked to 24 gets no entry (the controller then gives it
  its default). The id stays reserved: `isClientLocalWindowId(24)` stays true.
- Gone: `KILL_TASKS_ROOT_ID`, the skull icon, `openKillTasks`, `KT_OPTION_*`, `KillTasksWindowControl` and its GameUI members.

Steps: failing test, code, pass, commit, for each of: tab row and saved choice; Kill tasks body; wiring and first-login opening;
snap and geometry; options, icon and docs.

- [ ] Tabs: order and names; no row with only Quest; remembered; late `available` (Review focus 2); fold and unfold keep the tab; scroll
  kept per tab; Quest tab output unchanged against the existing window tests.
- [ ] Kill tasks body: every ported case; the click-lands case with the tab count changing under it (Review focus 1); 7 hunts show 5 and
  `2 more`; a sized window of 200 px still shows 5; one of 600 px shows more.
- [ ] Wiring: Track and Random to a kill task and to a quest, from closed, folded and open on each tab; closing stops the route, a tab
  change does not; the first-login opening runs once, never for a player who had Kill Tasks closed, never without hunts.
- [ ] Snap (Review focus 3): old layouts with 24 as window, as leader, with 21 following 24, and an old-default Pins entry docked to 24.
- [ ] Consumer sweep: `git grep -nE "KillTasksWindow|KILL_TASKS_|KT_OPTION|killTasksIcon|openKillTasks|dwap-kill-tasks"` over packages, tests, tools
  and docs; report each remaining hit and why it stays.

### Task 3: Badge, pop-up, wiring

**Files:**
- Modify: `quests/QuestsPinsPanel.ts`, `quests/questsPinsModel.ts` (`StartedNotices` loses its toast half), `reportissue/ReportIssueForm.ts`,
  `main.ts`, `packages/renderer/CLAUDE.md` only if a retail exception is added
- Create: `quests/toastQueue.ts`
- Test: `tests/verify-dreamweave-quests-toasts.ts`, `tests/verify-dreamweave-quests-badge.ts`, one joined test over a real
  `QuestTrackerStore` and `QuestTrackerFeed` fed with encoded kind 4 bytes

**Consumes:** Tasks 1 and 2 as listed.

**Produces:**

```ts
export type QpToast = { kind: 'started'; started: QuestStarted } | { kind: 'stamps'; notice: StampNotice };
export class ToastQueue { push(t: QpToast): void; current(nowMs: number): QpToast | null; drop(kind: QpToast['kind']): void; clear(): void }
export function setQuestsIconBadge(icon: HTMLElement, count: number): void;   // ReportIssueForm.ts
// QuestsPinsDeps: stamps?(): { waiting: readonly StampReward[]; version: number }
// QuestsPinsPanel: onStampNotice(n: StampNotice): void
```

Decisions:
- A toast's 12 s (`QP_TOAST_MS`) start when it is first shown, so the second one gets its full time. A newer toast of the same kind
  replaces the held one and starts again. A stamps toast whose rewards are all collected is dropped.
- Stamps toast: title `750 quest stamps reached`, line `rewardList(...)` + ` waiting at Watari Jun`, a `Show` button (`showTab('stamps')`,
  then dismissed), an x. Same element id, place and look as `Quest started`; the glyph is the stamp.
- Badge: a gold pill (`#ffd24a` on `#16140a` text, 18 px high) at the icon's top right corner, number of `waitingRewards`; none at 0.
  `title` and `aria-label` become `Quests (Ctrl+K)` + newline + `waitingText(n)`, and go back at 0. Folded: the same pill with the stamp glyph in the title bar.
- `main.ts`: `StampsTab.goMarketplace` is `gameUI.callbacks.onChatSend?.('/mp')`, the typed path. `StampNotices.next` runs once per store revision and
  `reset` at session end. DreamWeave edition only.

Steps: failing test, code, pass, commit, for each of: queue; panel toast and title badge; icon badge; joined test.

- [ ] Queue: both due at once show 0-12 s and 12-24 s; a started one arriving at 5 s waits until 12 s; same kind replaces.
- [ ] Joined (Review focus 4, 5): login with 2 waiting gives badge 2 and no toast; earning past 750 gives a toast and badge 4; the update after the
  talk gives badge 0 and no toast; session end and a second login are silent.
- [ ] Mutation proof on a `cp -a` copy: removing the baseline rule of `StampNotices`, and the `accountTotal` test of a gem, each fail a test.

### Task 4 (ACE repository): the two chat lines

`QuestTrackerCommandService.cs`: `It is a kill task, shown in your Kill Tasks window.` becomes `It is a kill task, shown in your Quests window.`;
`It is in the Kill Tasks window.` becomes `It is in your Quests window, under Kill tasks.` Update `Docs/WebClient/quest-tracker-v8.md` and
`QuestTrackerFeedV8Tests.cs`. No other change.

### After the tasks

Whole-branch review, privacy scan, draft PR, CI, a run in the live game (tabs, badge, pop-up at the owner's graphics settings), merge.

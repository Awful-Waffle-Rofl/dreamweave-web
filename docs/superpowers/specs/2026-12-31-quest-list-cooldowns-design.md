# Quest List: cooldown timers, folding sections, new filter defaults

Status: approved by the owner 2026-12-31 (mockup options A and C combined, with the changes below).

## Why

The list already writes "Available again in 14h 5m" on a quest on cooldown, but the On cooldown group sits below Not started. 745 of the 831
guides are repeatable, so hundreds of rows come first and players never see the time.

## What the owner asked for

1. "Hide above my level", "Hide locked" and "Hide out of season" are on by default.
2. A quest on cooldown is one line: its name, and the time left on the right.
3. The On cooldown section can be folded.
4. Ready again lists the most recently completed quest first.
5. Not started is the last section.
6. While searching, a folded section opens by itself when one of its quests matches.
7. One combined list: no One-time and Repeatable tabs.

## Design

**One list.** Every quest is in one list, by section. A finished one-time quest goes to Complete, as does a repeatable whose solve limit is reached, and a
one-time quest never enters Ready again or On cooldown. The tabs told the player which quests can be done only once, so a one-time quest's row reads
`Ready to start, one-time` or `In progress, one-time`.

**Section order:** In progress, Ready again, On cooldown, Complete, Not started.

**On cooldown rows** are one line: name, clock icon, time left. No level pills, no reward lines, no "Available again in" line. Hovering the row shows the
local clock time it is ready. Soonest first, unknown times last (unchanged). Time text: `11d 6h`, `14h 5m`, `42m`, `<1m`, and `On cooldown` when the server sent no time.
Under an hour the time is gold, else muted. A tracked quest keeps its gold name and "Tracking".

**Folding.** On cooldown and Complete have a header that folds the section: a real button with a chevron, the label and the count. On cooldown also shows
`next in 42m` on the right. It starts open, and the choice is saved with the other list choices. Complete starts folded every time the window opens, and
replaces the "Show completed (n)" button, because that button sat below all of Not started. The other sections do not fold.

**Search.** While the search box holds text, both sections are open whatever their fold state, and a section with no match is not shown (as today). A header
click during a search folds that section for that search text only; changing the text opens it again. Clearing the box brings the saved state back. The saved
choice is never changed by a search.

**Hidden matches.** With the three filters on by default, a search can miss a quest that exists. When a search has matches in the list that the filters or the reward
filter leave out, a line at the end says `3 more matches are hidden by the filters above.` (`1 more match is hidden ...`).

**Defaults for players who already have saved choices.** The saved object was written whole on every change, so a saved `false` is not a choice anyone made.
The object gains `v: 2`. An object without it keeps its reward filter and takes the new defaults once; from then on the player's own choice stands.

**Ready again order** needs the completion time, which the status record does not carry. Wire v11 (WaffleACE `Docs/WebClient/quest-tracker-v11.md`) appends
`completedAtUnix` u32 to it. Newest first; a quest with no time goes last; ties keep the usual order. With an older server the group keeps today's order.

## Approaches considered

- **A, one line each (picked):** quickest to scan, loses level and reward text while a quest cools down.
- **B, full rows:** keeps both, but takes the most room and cuts off long names.
- **C, folded to one line (picked for the fold):** smallest, hides the times until opened, so the section starts open.

For the completion time: remembering it in the browser was rejected (it misses other devices and everything done before), and reusing `availableAtUnix` was
rejected (cooldowns differ in length, and older clients read a value above 0 as "on cooldown").

## Not in scope

The retail client, the Quests window, the Kill tasks tab, and which quests Random offers.

# Quest List: one list, clear sections, cooldown timers, filter pills and Order by

Status: approved by the owner 2026-12-31 (mockup options A and C combined), revised the same day after the first checkpoint.

## Why

The list already wrote "Available again in 14h 5m" on a quest on cooldown, but the On cooldown group sat below Not started. 745 of the 831 guides are
repeatable, so hundreds of rows came first and players never saw the time. Section headers were small grey text that did not read as sections, and three
"Hide ..." checkboxes plus a reward button made filtering hard to follow.

## One list

No One-time and Repeatable tabs. Every quest is in one list, by section. A finished one-time quest goes to Complete, as does a repeatable whose solve limit
is reached, and a one-time quest never enters Ready again or On cooldown. A one-time quest's row reads `Ready to start, one-time` or
`In progress, one-time`.

## Sections

Order: **In progress, Ready again, On cooldown, Complete, Not available yet, Not started.**

**Not available yet** holds the rows that would be Not started but that the character cannot start now: minimum level above the player's level (when the
level is known), locked, or out of season. They keep their reason text and dimming and have no Track button. A quest in progress stays in In progress
whatever its level.

**Every section folds.** One saved choice per section. The first time, Complete and Not available yet are folded and the rest are open. A folded section
takes no page rows.

**The tracked quest is never in Not available yet.** If it is locked, above level or out of season and not started, it stays first in Not started with its
reason text.

**Headers** are full-width button bars: opaque background `#3a3217` with a 1px `#5f5126` border, the same for every section, radius 4px, padding 5px 8px. In the bar: chevron, section icon, label (13px bold, normal
case), count (`#b9ae8a` 12px), and on On cooldown `next in 42m` in gold at the right. Rows sit under the bar with 8px side padding, and there is 4px of
extra space above each bar. The bar sticks to the top of the scrolling list. The look lives in one CSS class (`.dwql-bar`).
Folding or opening from a stuck bar brings the list to that bar. Each section keeps one header button, updated in place and never detached, so a click
that spans a redraw is not lost.

**Keyboard on Order by.** After a mouse interaction the first key press blurs the select, changes nothing in it and reaches the game. Escape always blurs
it. A player who tabbed to it can change it with the arrow keys.

The chevron, icon and label take the section's colour. Icons are 13px stroke SVGs (stroke 2.4, round caps and joins), kept with the colours in one table
keyed by section (`SECTION_LOOKS`):

| Section | Colour | Icon |
|---|---|---|
| In progress | `#e4cc83` | play triangle |
| Ready again | `#8fce8a` | circular arrow |
| On cooldown | `#a9c3dd` | the shared clock |
| Complete | `#b9ae8a` | check mark |
| Not available yet | `#b9ae8a` | padlock |
| Not started | `#e9e1c8` | plus |

**Search** opens every section with a match, whatever its saved state, and a section with no match is not shown. A header click during a search folds that
section for that search text only. Clearing the box brings the saved state back. A search never changes the saved choices.

**On cooldown rows** are one line: name, clock icon, time left (`11d 6h`, `14h 5m`, `42m`, `<1m`, `On cooldown` with no time), gold under an hour. Hovering
shows the local time it is ready. Soonest first, unknown times last. A tracked quest keeps its gold name and "Tracking".

**Ready again** lists the most recently completed first (wire v11 `completedAtUnix`); a quest with no time goes last. With an older server the order is the
usual one.

## Filters

Nothing is hidden by default. The three "Hide ..." checkboxes and the Rewards button are gone.

- A funnel button at the right end of the search row (aria-label and title `Filters`). With filters on it has the active style and shows how many.
- Its popover has two parts. **Show only quests that are:** Repeat (One-time, Repeatable) and Not available because (Level too high, Locked, Out of season).
  **Show only quests that reward:** the reward chips and groups.
- Every chosen chip is also a removable pill in a row under the search box (`Ring x`, a button labelled `Remove Ring`), followed by `Clear`. No pills, no row.
- Every pill says "show only these". Inside one group (Repeat, Not available because, Rewards) a quest needs to match any chosen one; across groups it must
  match all. A Not available because pill therefore leaves only that section, and opens it (a header click folds it until the choice or the search text
  changes; nothing is saved). A quest of unknown kind matches neither One-time nor Repeatable. The tracked quest always stays.
- A search whose matches are left out by pills says `3 more matches are hidden by your filters.` (`1 more match is hidden ...`).
- **The die** sends only the search text and the reward mask, as before. The Repeat and Not available pills do not affect what it picks.

## Order by

In the top row, between the level and the die: **Order by** Suggested, Rec level, XP, Luminance, Stamps, MMDs. Always highest first. Saved.

**Rec level** goes by the recommended level, then by the top of a range; a quest with none goes last. Tracked quest first and On cooldown soonest first, as
for the others. It adds no amount to the sub line: the row's own `Rec 150` pill turns gold. It needs no server data, so it never sends an amounts request
and works below v11.

Suggested is the usual order. With another choice each section sorts by that amount: tracked quest first, ties in the Suggested order, quests with 0 last.
On cooldown always stays soonest first. A sorted row shows its amount in gold at the start of its sub line (`200M XP`, `12.5M XP`, `950K XP`,
`37,500 luminance`, `1 stamp`, `10 MMDs`, `0.2 MMDs`, `under 0.1 MMD`, with `up to ` in front when flagged, except before `under 0.1 MMD`). It replaces `Ready to start`, `In progress` and
`Completed`; a reason and `one-time` stay after it. A quest with 0 keeps its normal text. Cooldown rows do not change. One MMD is 250,000 note value.

Amounts come from wire v11 (op 13 and kind 10, WaffleACE `Docs/WebClient/quest-tracker-v11.md`). They are asked for only while the list is open and the
order is by an amount: when that becomes true, and again when the catalog hash, the player's level or a quest's complete or cooldown flag changes, at most
once a second. They are forgotten at session end. Until they arrive the list shows the Suggested order. Below v11 the control offers only Suggested and
Rec level; a saved XP, Luminance, Stamps or MMDs choice acts as Suggested there and is not overwritten.

## Saved choices

The object is `v: 2`: the reward mask, the Repeat and Not available choices, the folds and the order. An object without `v: 2` keeps only its reward mask:
it was written whole on every change, so nothing else in it was a choice anyone made.

## Not in scope

The retail client, the Quests window, the Kill tasks tab, and which quests Random offers.

# DreamWeave web: item hover popover - technical design and PR plan

Pins: dreamweave-web origin/main f4dee0eb, ACE origin/master 6297f9c31. Read with `git show` and `git grep`. Paths are relative to each repo root.
Approved UI design: https://claude.ai/artifact/E8WfMxxSxAmbFAa9rq91RD (owner sign-off 2026-12-06).

## 1. Problem and goals

When the player hovers an item for 250 ms in the main pack, side packs, paperdoll, vendor, trade or loot (corpse/chest) windows, a read-only 300 px popover appears. It shows the item's end-of-retail appraisal regrouped into labelled sections, and it replaces the name-only tooltip on those surfaces.

Each row must be a line the end-of-retail builder `ItemAppraisalText.ts` already prints, plus a short list of owner-approved additions:
- property-tag numbers the server already sends;
- requirement met/unmet marks;
- the icon, title and section labels.

Settings > UI Options gets an on/off toggle and a dwell-time slider. Off brings back the name-only tooltip.

**Non-goals:** no server change, endpoint or wire field. No 1999-era builder. No tier badge. No comparison with equipped items. No world (3D) hover. No interaction inside the popover. No new explanatory text.

## 2. Current state

**Hover and tooltip plumbing**
- `GameUI.ts:39673-39731` builds one `TooltipHover` from a document `mousemove`. It finds the hover target with `closest('[data-ac-tooltip-text]')` (`:39690`) and decides whether a tooltip may show through `tooltipOn` (`:39684`).
- A `dragstart` resets the machine (`:39714-39718`). A MutationObserver re-checks what is under a still mouse (`:39752-39796`).
- `tagHudTooltip` (`:39827-39836`) stamps the text. `showHudTooltip` (`:39875-39928`) draws a fixed box at `ZLayer.TOOLTIP` (`ZIndexRegistry.ts:152`), scaled by `hudScaleFactor` (`:39906`, `:39921`).
- The observer ignores DOM changes inside `.ac-dat-tooltip` (`DatTooltip.ts:285-291`).
- The machine is retail-faithful and does not fit the popover's rules. Its delay runs from the last mouse move (`DatTooltip.ts:443`), it expires after a set duration (`:455-462`), and every element switch restarts the delay (`:415-419`). The popover needs an instant swap between items and no expiry.

**Item cells on each surface**

| Surface | Cell attributes today | Tooltip today |
|---|---|---|
| Pack | `invGuid` (`GameUI.ts:19385`), `acSelGuid` (`:19301`) | `tagHudTooltip(itemHoverText(...))` (`:19387`) |
| Paperdoll | `acSelGuid` when worn (`:18906`) | tagged at `:18915-18917` |
| Side-pack cells | `acSelGuid` on the inset (`:19854`) | name tagged on the cell (`:19876`) |
| Loot (corpse/chest) | `acSelGuid` (`:20636`) | tagged at `:20657` |
| Trade | `guid` and `acSelGuid` (`:34548`, `:34553`) | `tagHudTooltip(cell, item.name)` (`:34549`) |
| Vendor | `itemCell` index only (`:35831`) | none in end-of-retail: `vendorHoverText` returns null when there is no era text (`:35758-35759`) |

**Builder and context**
- `buildItemAppraisalText` (`ItemAppraisalText.ts:240`) adds each line through `Body.add` (`:220-223`). Every run carries `section` (the retail function name), `text` and `color` (`:66-74`).
- `color` is 1 (green) when an active enchantment raised the stat and 2 (red) when one lowered it, using `enchColor` (`:235-238`).
- The examine path builds the builder's context at `main.ts:13485-13498` (weenie info, viewer Shield skill, nether flag, resolvers).
- The examine title comes from `resolveExamineHeader` (`examineHeader.ts:59-80`) and `examineTitle` (`ExaminationWindow.ts:72`).

**Appraisal requests**
- No raw appraisal cache exists. `BackgroundAppraisal.ts:40-50` is only a yes/no gate on background looks, not a cache.
- `onIdentifyResponse` (`main.ts:13408-13528`) keeps folded properties in `agentAppraisals` (`:13422`). Quiet replies, tracked in `quietAppraisals` (`:608`), skip the Examine window (`:13512-13515`).
- Prior art: `radarAppraise` (`main.ts:21954-21958`) sends a quiet appraisal with `quietAppraisals.add(g); sendIdentifyAction(g, true)`. The reappraise flag skips the busy count (`:15442-15469`). The background gate is `backgroundAppraisalAllowed` (`:5931-5946`).
- ACE always succeeds an item appraisal unless `ResistItemAppraisal >= 999` (`ACE Player.cs:486-497`), and keeps one appraisal target per player (`:413-436`).

**Fork text in the Use string (server-side writer)**

`WritePropertyDetails` (`ACE AppraiseInfo.cs:491-521`) writes:
- `[ownUse + "\n\n"] + "Property Details:\n" + lines joined by "\n"`;
- then, if there are weapon-mod lines, `"\n\n" + "Weapon Mods:\n" + lines`;
- with no leading or trailing padding (`:510-520`).

Every bullet line producer seen starts with `"- "`: `AppraiseInfo.cs:374,407,413,432`, `LifeCasterDisplay.cs:74,86,120`, `SalvageTool.cs:192`, and `WeaponModParagonDisplay` pins in `WeaponModParagonDisplayTests.cs:116,143-144`. `WeaponModDisplay.cs:149-152` also appends a Paragon summary line.

**Viewer stats**
- `PlayerState.getSkillCurrent` / `getSkillBase` (`PlayerState.ts:331-338`), `getAttributeCurrent` (`:316`), `getVitalBaseMax` / `getVitalMaxNoVitae` (`:321-328`), `level` (`:438`).
- Advancement class comes from `SkillSystem.getAdvancementClass` (`SkillSystem.ts:119`).

**Rules the requirement marks must mirror (ACE)**
- Wield checks: `Player_Inventory.cs:2556-2662`. Skill compares Current, RawSkill compares Base, Training compares advancement class, Level compares level, plus the Attrib and Vital variants.
- Use and activation checks: `WorldObject_Use.cs:290-406`.

**Settings prior art**
- DreamWeave UI Options rows sit inside `if (isDreamWeave())` (`GameUI.ts:32199-32214`).
- `combatOverlaySettings.ts:6-71` is the store pattern: one localStorage key, default ON, listeners, survives blocked storage.
- `addSliderRow` (`GameUI.ts:33117`) and `addToggleRow` (`:33568`) build the rows.

**Fork rules (dreamweave-web `CLAUDE.md` "Hard rules")**
- Keep diffs to upstream files minimal: DreamWeave code goes under `dreamweave/`, reached from guarded hook points.
- New tests may not grep source text.
- After moving code out of `main.ts` or `GameUI.ts`, run `verify-orphan-imports-dropped`.

**Builder churn:** `ItemAppraisalText.ts` changes only through upstream syncs (`git log`: 3 sync commits since 2026-09).

## 3. Options

**A. Consume the builder's run stream (recommended).**
- A pure classifier maps each run, keyed on (`section`, anchored pattern over `text`), to a typed popover row, keeping its `color` and a back-reference to the source line.
- Any run no rule matches goes to Notes word for word, so a line is never dropped silently.
- The builder gets zero changes, so there are no sync conflicts. This is the most literal form of the owner's rule that every row is a line the builder prints.
- The cost is coupling to retail wording. That wording is decomp-pinned and stable, and the coverage tests turn any change into a loud CI failure on the sync PR.

**B. Attach typed fields to each run inside `ItemAppraisalText.ts`.**
- Each `add(...)` would also record a structured value such as `{k:'damage', min, max, type}`.
- Structured, and no regex is needed.
- About 60-80 changed lines inside an upstream file that every sync touches, which goes against the fork's minimal-upstream-diff rule.

**C. Split the builder into per-section pure functions shared by the text and the popover.**
- The cleanest code in principle.
- The largest upstream diff and the largest regression surface over about 25 existing `verify-appraisal-*` suites.
- Not recommended under the fork rule.

**Recommendation: A.** It is the cheapest option that cannot drift without a test failing. No builder logic is duplicated; the popover only reformats printed lines. Two small pure helpers live under `dreamweave/` and work on printed text, not on the builder's internals: one splits a protections line, the other splits the Use string. The owner-approved additions (tag numbers, met/unmet marks) read the raw property maps directly, because they are additions by definition.

## 4. Technical plan

The new module is `packages/renderer/src/dreamweave/ui/itemPopover/` (shortened to IP below). Tests are `tests/verify-dreamweave-item-popover-*.ts`, following `tests/verify-dreamweave-combat-overlay*.ts`. Fixtures go through `tests/_harness/aceAppraisal.ts`.

**Test commands (every step):**
- One file: `ACJS_TEST_LOCK=0 ACJS_TEST_WORKERS=1 timeout -k 30 300 npx vitest run <file>`.
- Typecheck before each commit: `NODE_OPTIONS=--max-old-space-size=4096 timeout -k 30 900 npx tsc -p tsconfig.json --noEmit`.
- Vitest already caps each worker's heap at 1536 MB (`vitest.config.ts`).
- A full run, only in PR7, takes lock wait plus about 2-3 minutes. Budget it as wait plus run and compare failing-file sets against a baseline at the same base commit.
- node is at `/usr/bin/node`. Docker node is not needed here: that rule is for the market ClientApp.
- Every worktree needs `npm ci` first.

**PR0 - orchestrator.** Commit this design as `docs/superpowers/specs/2026-12-06-item-hover-popover-design.md`. Docs only, no review needed.

**PR1 - worker. `IP/useBlocks.ts` + `verify-dreamweave-item-popover-use-blocks.ts`.**
- Pure function `splitUseText(use): { own: string|null; blocks: {title:'Property Details'|'Weapon Mods'; bullets:string[]}[]; raw: string }`.
- Splitting rules (from `AppraiseInfo.cs:499-520`):
  - The details header is found at text start, or as the LAST `"\n\nProperty Details:\n"`.
  - `"Weapon Mods:\n"` is found at text start (when there is no details block), or after `"\n\n"` following the details block.
  - Bullet lines are split on `"\n"`; a leading `"- "` is stripped. A line without `"- "` stays a bullet with its text as sent; nothing is dropped.
  - Everything before the first header is `own` (the item's own Use text, shown as a note).
- Safe failure:
  - No header found: `own = use`, `blocks = []`.
  - An unknown header-like line inside a block stays a bullet.
  - Proven by a round-trip property test: own + headers + bullets with "- " added back must equal the input exactly when the input fits the writer's shape. For any other input, every character must appear in some output field.
- Verify: the test file.

**PR2 - engineer. Classifier + view model: `IP/lineRules.ts`, `IP/popoverModel.ts`, `IP/protections.ts`; tests `...-model.ts` and `...-coverage.ts`.**

`buildItemPopoverModel(text: ItemAppraisalText, add: PopoverAdditions) -> PopoverModel`. The input is the same builder output the Examine window gets. Sections:

| Section | Source line(s) |
|---|---|
| header | name from `examineTitle` + icon (additions); sub-line = `Skill: ...` or `Covers ...` (`ShowWeaponAndArmorData`) |
| headline | see ladder below |
| key stats | `Bonus to Attack Skill`, Melee/Missile/Magic Defense bonus, `Range`, Mana Conversion, `Item XP`, heal/boost |
| protections | one row per `ShowArmorMods` resistance line, split into label, adjective and number by `IP/protections.ts` (a regex over `<Label>: <Adj>  (<n>)` and the negative-sentence form) |
| tags | `Properties:` items split on `", "`, plus `Cleave: N enemies in front arc.` |
| server detail | `ShowUsage` run through `splitUseText` |
| spells | `Spells:`, `Spellcraft:`, `Mana: c / m.`, `Mana Cost:`, `Spell Descriptions:` / `Enchantments:` entries (shown only while Shift is held) |
| set + ratings | `Set:`, `Ratings:`, `This item adds N Vitality.` |
| requirements | `Wield requires ...`, `Use requires ...`, `Activation requires ...` split on `", "`, level restriction |
| notes | everything unmatched |
| description | `ShowDescription` long or short text |
| footer | workmanship and tinker lines, `Value:`, `Burden:` |

Headline ladder, first match wins, always one line; if nothing matches there is no headline:
1. Caster: `ShowCasterData` `Damage bonus for X spells:` with ` vs. Monsters:` and ` vs. Players:`.
2. Launcher: `Damage Bonus: ` prefix (launcher marker per `ItemAppraisalText.ts:652,658`) with `Damage Modifier:` and `Elemental Damage Bonus:`.
3. Melee or ammo: `Damage: ` with `Speed:`.
4. Shield: `Base Shield Level:` with `Effective Shield Level :`, relabelled "with your skill".
5. Armor: `Armor Level:` (the run text starts with `"\n"`, `:375`).
6. `Item Level: a / b`.

Element colour comes from the type words in the printed line (`damageTypeToString`, `appraisalFormat.ts:110-121`). Several types, or Prismatic, render neutral.

Buff marks: run `color` 1 -> green with an up-triangle, 2 -> red with a down-triangle. This is exactly retail's `enchColor` result; there is no second implementation of the mask rule.

Cantrips are spell names starting with `Minor `, `Major `, `Epic ` or `Legendary `, ordered first; everything else keeps the builder's order.

A failed appraisal needs nothing special: the builder already prints `Spells: unknown.` and drops the activation block (`ItemAppraisalText.ts:394,458,587`).

Every row carries `src: {line: number} | {addition: 'title'|'icon'|'tagNumber'|'reqStatus'|'label'}`.

Verify with golden tests built from builder output for: melee sword, two-type weapon, bow with elemental bonus, ammo, caster, armor with protections and buffs, shield, cloak, jewelry, consumable, mana stone, failed appraisal, life caster with Property Details, weapon with Weapon Mods. Two property tests:
- **Provenance:** every number and name token in a row with a `line` source is a substring of that examine line.
- **Coverage:** every non-empty examine line is used by exactly one row.

A mutation proof is required: delete one rule and the coverage test must fail.

**PR3 - worker, parallel with PR1. `IP/requirements.ts` + `IP/propTags.ts`; tests `...-requirements.ts` and `...-proptags.ts`.**

`requirementStatus(req, viewer): 'met'|'unmet'|null`:
- Wield types follow `Player_Inventory.cs:2564-2658`: 1 = current skill, 2 = base skill, 3 = current attribute, 4 = base attribute, 5 = vital max, 6 = vital base, 7 = level, 8 = advancement class >= difficulty.
- Types 9, 10, 11 and 12 -> null (no mark).
- Use and activation follow `WorldObject_Use.cs:313-394`: Arcane Lore current, item skill current, use-requires-skill trained plus current, specialized, level, attribute current, vital max.
- Allegiance rank and heritage -> null unless the viewer snapshot has them.
- Retired skill ids: missile -> Missile Weapons. Melee depends on `GetHighestMeleeSkill`: port it, or return null (`WorldObject.cs:1212-1223`).
- The status is joined to requirement rows by the raw property ids (Ints 158-160, 270-278, 366-369, 109, 115/176, 257-260), not by parsing text.

`propTagNumbers(data, spellName)`:
- Biting Strike `{v*100}%` (Float 147, `WorldObject_Weapon.cs:385`).
- Crushing Blow `x{1+v}` (Float 136; `DamageEvent.cs:604,622`; default 1.0 at `WorldObject_Weapon.cs:486,493`).
- Resistance Cleaving `<Type> x{1+v}` (Float 157 + Int 263, `:659-660`).
- Cast on Strike spell name (DID 55).
- Cleave count is already in the text.
- Everything else is name only.
- Up to 2 decimals, trailing zeros trimmed.

Verify: both test files, with fixtures at every boundary (exactly the requirement, one below).

**PR4 - worker, parallel. `IP/settings.ts` + GameUI Options rows; tests `...-settings.ts` and `...-options.ts`.**
- Store key `dreamweave.itemPopover.v1`, shape `{v:1, enabled:boolean, dwellMs:number}`. Defaults ON and 250. Clamp 100-1000. Blocked or corrupt storage reads as the defaults. Listeners as in `combatOverlaySettings.ts`.
- Rows go in the `isDreamWeave()` block (`GameUI.ts:32199`):
  - toggle "Item details on hover" via `addToggleRow`;
  - dwell slider via `addSliderRow`, seeding `optionsSettings[...]` as at `:32206-32213`.
- Verify: copy the shape of `verify-dreamweave-combat-overlay-options.ts`.

**PR5 - worker, parallel. `IP/hoverMachine.ts` + `IP/placement.ts`; tests `...-hover.ts` and `...-placement.ts`.**

Pure dwell machine with an injected clock:
- Dwell runs from ENTRY into a cell; moving inside the cell does not restart it.
- After a popover was shown, entering another item cell within 300 ms swaps at once.
- Leaving item cells hides it.
- `dragStart()`, `examineOpened()`, `windowBlur()` and `mouseLeftWindow()` hide it.
- After `examineOpened()`, the popover stays down until a DIFFERENT cell is entered (see open question 2).

Placement, given the anchor rect, popover size, viewport and scale:
- Right of the tile with a 6 px gap; flip to the left when it would overflow.
- Vertical position clamped into the viewport.
- Max height 70% of the viewport.

Verify: the test files, including boundary cases (exact fit, flip, top and bottom clamp).

**PR6 - worker, after PR2. `IP/view.ts` + `IP/icons.ts`; test `...-view.ts`, plus an optional gallery tool.**
- The DOM builder turns a `PopoverModel` into a root with class `ac-dat-tooltip dw-item-popover`. The class keeps the HUD MutationObserver quiet (`DatTooltip.ts:285-291`).
- Root style: `pointer-events:none`, `position:fixed`, `ZLayer.TOOLTIP`, 300 design px wide, HUD scale applied (`GameUI.ts:39921`).
- No scrollbar: the description is clamped to 3 lines. Overflow handling: see open question 3.
- Icons are inline SVG strings (element x8, stopwatch, shield, check, cross, triangles, diamond), drawn by the client, following `dreamweave/tips/art.ts:1-4`.
- Palette: fire #ff5b45, cold #7cc8ff, acid #8fdc5a, electric #f2d64b, nether #b48cff, physical #e6dfd0.
- Verify on a happy-dom render:
  - a Shift on/off re-render shows and hides the spell descriptions;
  - the skeleton state shows "Appraising...";
  - colours and marks are present.
- Visual check: a dev-only gallery page that renders every PR2 fixture model, with a Playwright screenshot (`playwright` is in devDependencies). The screenshot goes to the owner as an artifact and is compared with the canvas, night and owner settings included.

**PR7 - engineer, last. Wiring: `IP/appraisalCache.ts`, `IP/ItemPopoverWiring.ts`, plus hook points in `GameUI.ts` and `main.ts`; tests `...-wiring.ts` (mountGameUI) and `...-cache.ts`.**

GameUI changes:
1. A `markItemPopoverCell(cell, guid, surface)` helper sets `data-ac-item-guid` (decimal, `>>> 0`) and `data-ac-item-surface`. Call it at exactly six sites: `:19385` pack, `:18906` paperdoll, `:19876` side pack (`packGuid !== 0`), `:20636` loot, `:34548` trade, `:35831` vendor (when `item.guid !== undefined`).
2. The mousemove at `:39689` also forwards `closest('[data-ac-item-guid]')` and `e.shiftKey` to the port. `updateHudMouseOver` (`:39788`) forwards the re-hit-test target. `dragstart` (`:39714`) calls `dragStart()`.
3. `tooltipOn` (`:39684`) adds `&& !(port?.enabled() && el.dataset.acItemGuid)`. The name tooltip disappears only while the popover is on.
4. `showExaminationWindow` (`:38582`) calls `port?.examineOpened()`.
5. `setItemPopoverPort(port)`.

main.ts changes:
1. Pull `main.ts:13485-13498` out into a local `itemAppraisalContext(guid, data)` used by BOTH the Examine window and the popover.
2. `onIdentifyResponse` stores raw `data` in the cache (LRU of 200 entries, with timestamp) for item pages, then calls `wiring.appraisalArrived(guid)`.
3. The appraisal request is `backgroundAppraisalAllowed(g) && (quietAppraisals.add(g), sendIdentifyAction(g, true))`, the radar pattern.
4. Header source = the `main.ts:13454-13458` lookup (inventory, equipment, open container, vendor stock) with `examineTitle`.
5. A viewer snapshot from `playerState` and `playerSkillTable`.
6. The wiring is built only when `isDreamWeave() && eraRules.appraisalText === 'eor'`.

Cache policy:
- Show the cached reply at once.
- Ask again when there is no entry, or it is older than 10 s.
- At most 1 request in flight per guid, and at most 4 per second overall.

Shift state comes from window `keydown`/`keyup` (`key === 'Shift'`) and `e.shiftKey`. A window `blur` with `ev.target === window` clears it.

Verify:
- the wiring tests (each surface's cell carries the attributes; the name tooltip is suppressed when enabled and comes back when disabled; drag closes the popover; examine closes it; a reply landing while hovered re-renders in place);
- `npx vitest run tests/verify-orphan-imports-dropped.ts`;
- the full suite compared with the baseline failing set.
- The PR's how-to-test line is a live check by the owner on stage: hover each surface, each category, Shift, toggle off.

## 5. Invariants for fan-out

- **Hook sites (PR7):** all six call the same `markItemPopoverCell` helper, with the same attribute names, decimal `>>> 0` guid, and a surface name from the closed set `pack|sidepack|paperdoll|vendor|trade|loot`. None of them is hand-inlined.
- **Model tests (PR2):** every category fixture goes through `aceAppraisal`, gets its builder context from one shared test helper that copies `itemAppraisalContext`, and is run through BOTH property tests. No category is exempt from coverage.
- **Additions (PR2/PR3):** only the five tag numbers, the requirement status, title, icon and labels may carry an `addition` source. Anything else that does is a defect.
- **Wiring vs examine (PR7):** the popover and the Examine window call the same `itemAppraisalContext`.
- **Reconciliation after PR1-PR5:** diff the `src` and `addition` tags across all fixture outputs (structural dump), not only the agents' reports.

## 6. Risks and unknowns

- **Upstream syncs** that reword a builder line break a classifier rule. With option A the line falls to Notes; the coverage tests fail on the sync PR. [drv from `ItemAppraisalText.ts` churn being sync-only, `git log origin/main -- ItemAppraisalText.ts`]
- **Life and summoner casters** get no caster headline. The server removes the client caster properties and moves them into Property Details (`ACE AppraiseInfo.cs:366-369`). The ladder then reaches "Damage:" if a weapon profile is sent, which may be wrong for a caster. Use a captured appraisal to decide whether to skip the weapon rung for casters. [obs `ACE AppraiseInfo.cs:366-369`; outcome [?]]
- **Trade-partner items** may never get an appraisal. The client's `identifyLocations` has no trade list (`main.ts:5916-5923`), while ACE searches `TradedByOther` (`ACE Player_Inventory.cs:694`). If those objects are not in `serverObjectManager`, `sendIdentifyAction` suppresses the request (`main.ts:15455-15457`) and the popover stays at "Appraising...". [obs those lines; behaviour [?] - verify in PR7]
- **A popover request moves ACE's single appraisal target** away from an open Examine window. For items it only costs one extra round trip, because items never roll (`ACE Player.cs:413-436,486-497`). [obs]
- **Requirement marks can disagree with the server** in a few cases: the facet and buff waivers (`Player_Inventory.cs:2558`, `WorldObject_Use.cs:310`), retired melee skills (`WorldObject.cs:1214-1215`), and vital max versus `getVitalMaxNoVitae`. Uncertain cases show no mark. [obs those citations; vitae handling [?]]
- **No `ConvertToMoASkill` in the client:** PR3 must port it or return null for retired ids. [obs `git grep ConvertToMoASkill origin/main -- packages` returned nothing]
- **Crushing Blow** `x(1+v)` reads as the total critical multiplier against max damage. Execution mods and crit-damage ratings multiply on top (`DamageEvent.cs:610-611,622`), so it is the weapon's own figure, not the final number. [obs]
- **Shift-held spell descriptions** can overflow 70% of the viewport, which is when the overflow policy applies. [drv from the "never scrolls" requirement]
- **Shift is also the walk key** (`AgentApi.ts:847` maps walk to ShiftLeft). The popover only reads it and never consumes it. [obs]
- **DAT icon set:** not checked whether one exists. Inline SVG avoids the question. [?]

## 7. Owner decisions (2026-12-06)

1. DreamWeave edition and end-of-retail era only (`isDreamWeave() && eraRules.appraisalText === 'eor'`).
2. While Examine is open, hovering a different item still shows a popover.
3. Overflow past the 70% height cap: clip with a fade above a footer that always shows; Shift and right-click Examine show the rest.
4. Crushing Blow shows as the weapon's total crit multiplier `x{1+v}` (for example "x3").

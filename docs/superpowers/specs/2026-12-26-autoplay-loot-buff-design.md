# Auto-play: Loot and Buff (design)

Status: approved and built 2026-12-26; see "Settled while building". The choices marked "owner" are settled; the ones marked "call" are
the author's and can be overturned. Extends `2026-12-01-autoplay-mvp-design.md`, which listed buffs and looting as non-goals
of the first release.

## Why

Auto-play fights and patrols for a new player but leaves every corpse on the ground and lets buffs lapse. Veterans get both from
VirindiTank or RynthAi. A new player should get them from the same button, without learning filters, item lists or buff profiles.

## Goals

- Two more switches in the auto-play panel, **Buff** and **Loot**, stored as preferences like Attack and Nav, both on at first.
- Loot takes items from the character's own kills, by a preset or by the player's own VTank `.utl` file (owner).
- Buff keeps up VTank's full automatic buff list (owner), recast at 5 minutes left, or 10 minutes when idle (owner).
- Anything auto-play is not doing, and why, is one line in the panel's Status section.

## Non-goals

- Loot or Buff while the player plays by hand (owner: auto-play only for now). The takeover rule is unchanged.
- Editing filters, item management, vendoring, combining salvage bags, draining items into mana stones, tidying packs.
- Chests, World Event reward chests, the player's own corpse, fellows' or strangers' corpses.
- Bundling anyone's personal filter: the presets were Starter and Light only (owner); Quest Items joined them on 2026-12-27 (see "Presets").
- Any of the upstream VirindiTank, UtilityBelt or Mag-Tools windows and commands. `automationAllowed()` stays false.

## Anti-goals

- An item used up, salvaged by mistake or wielded because of looting or buffing (spell components aside).
- A character stuck swapping between wand and weapon, or standing in magic mode under attack.
- A filter that loads "successfully" while part of it silently does nothing.

## What exists

The upstream engine has both features; `dreamweave/autoplay/profile.ts` builds its profile with `buffs: false, looting: false`.

| Piece | Where | Today |
|---|---|---|
| Buff planner | `agent/macro/buffPlan.ts` `planBuffs` | Picks the best known, castable level per spell family. Good as is |
| Buff caster | `agent/macro/vtMacro.ts` `buffStep`, `toMagic`, `fightHold` | Wields only a caster on the profile's item list |
| Loadout | `dreamweave/autoplay/controller.ts` `pinnedLoadout` | Cuts the item list to the fight weapon, so a melee or missile run lists no caster |
| Loot pass | `agent/RoutineEngine.ts` `loot-nearby`, `lootOne`; `agent/AgentApi.ts` `loot` | Own kills within 5 m; see "Looting" for the gaps |
| Rules | `RoutineEngine.ts` `lootRuleFor`; `packages/shared/src/routines/vtank.ts` `parseUtlFile`, `utlToLoot` | First match wins. Item-id and buffed-value rules never match |
| Buffed values | `packages/shared/src/magtools/itemInfo.ts` `mtBuffedInt`, `mtBuffedFloat`, `mtBuffedMissileDamage`, `mtBuffedTinkedDoT` | Written for the item-info line; not used by loot rules |
| File reading | `ui/automation/vtankFileIn.ts` `pickVTankFiles`, `readVTankFiles` | Works; reads Windows-1252 |

## Approaches considered

1. **Turn the engine's modules on and close its gaps (chosen).** The planner, corpse book and rule engine are tested and shared
   with the playtest runner. The work is the gaps listed below, plus the panel.
2. **Port RynthAi's loot controller.** It is faster at pickups, but it is written against the native client's hooks (cached
   containers, animation state) and would duplicate a loot pass we already have. Its rules are copied instead of its code.
3. **Write a small new looter for auto-play.** Rejected: it would re-derive loot rights, refusals and the appraisal waits, and a later
   loot assist for manual play would need it moved.

Corpse and buff behaviour goes in the shared agent layer, behind settings, so a later assist for manual play can use it. Nothing in it may
depend on the auto-play controller or on a test build.

## Switches and runs

- Preferences `dw-autoplay-buff` and `dw-autoplay-loot` ("1" / "0"), both on by default (call).
- The master button still needs Attack or Nav. With only Buff or Loot enabled it starts nothing and says to enable Attack or Nav (call).
- Buff works with Attack, Nav or both. Loot needs kills, so in a Nav-only run it does nothing.
- Changing Buff, Loot or the filter mid-run applies to the run going (`RoutineEngine.update` takes new loot rules and items but not modules or settings;
  those go through `setModule` and `setSetting`), without dropping the weapon choice, the corpse memory or the route position.
- `AutoPlayController.setRun(attack, nav)` has other callers: the strict playtest bridge (`agentAutoplay.ts`) and RynthLink
  (`rynthlink/controller.ts`). Buff and Loot are off unless a caller asks for them, so the playtest runner, which loots for itself, is unchanged.
  Only the panel passes the preferences.
- Thread rule, takeover, portal and death stops are unchanged.

## Buffing

VTank's behaviour, minus its two usual failures.

**Which buffs (owner).** The planner's list as it stands: every attribute, every trained skill, armor, all protections and banes, regeneration
and the weapon auras. A buff already up from gear at the same strength or better is not cast.

**When.** Changed 2027-01-01 (owner): under 10 minutes left is recast when the character is not fighting, and under 5 minutes left is recast
whatever the character is doing. Before, no buff was cast under attack; with monsters arriving without a gap every buff ran out in a live run.

| Situation | Buffs |
|---|---|
| A monster is attacking the character, coming at it or casting at it | Those under 5 minutes left, or not on the character; the rest wait |
| Monsters in range, none of them on the character yet | Those under 5 minutes left, before the next attack starts |
| Nothing in range, a corpse waiting | A buff under 5 minutes left first, with the rest of its round, then the corpse; with none under 5, the corpse first |
| Idle: nothing in range, no corpse waiting (patrol walking included) | Those under 10 minutes left |

- A buff with under 5 minutes left is "pressing" when it can be cast now: not resting after misses, the mana for it is there, and the wand is in
  hand or may be brought out (the empty-wield and mana rests below). The time left counts any level: a better level just learned while a lower one is
  still up waits for a lull.
- A round that has a pressing buff is not held and not cut by a monster, including one that began in a lull, and it does not wait for the 5 quiet
  seconds. It stays so until the round ends, and covers every buff with under 10 minutes left, so the wand comes out once. The fight resumes with
  the weapon back. No attack is made while the round runs; healing and the other recharges still come first.
- Once a round has begun, it covers every buff with under 10 minutes left, so the wand comes out once. The round must not reach past 10 minutes.
- With nothing pressing, the owner's ruling of 2026-11-04 for the hunt loop applies: buffs wait for the lull however long the fight is, also in a
  Nav-only run. `fightHold` (`vtMacro.ts`) keeps its 60 second limit for a routine without the assist; the limit setting is also its on switch (0
  turns it off), so the assist's "no limit" has its own value.
- A monster that arrives during a round with nothing pressing interrupts it. The fight weapon goes back in hand, and the round resumes in the next lull.
- Buff gems, foods and potions are not used (call). The engine's buff-item step would otherwise eat food from the pack.

**Wand.** No list to maintain. In order: a caster already in hand; the run's own wand (`WeaponChoice.wand`); any other carried caster whose wield requirements the
character meets. A caster the server refuses is not tried again in that run, and the next one is. With none left, buffing is off for the run and
Status says so. Magic mode is never requested without a caster in hand. The buff wand must not change the fight weapon and must not add
caster auras to a melee or missile character's list (an item entry with `noBuffs` does both).

**Weapon back.** As soon as the round ends, or is interrupted, the fight weapon and its offhand are wielded again, rather than when the next
monster arrives. This matters most for a run with no named weapon, where a wand left in hand would be taken for the fight weapon. A Nav-only run puts back whatever was in hand before the round.

**Missing spells, skill, mana or components.** Per buff, never for the whole round:
- No version known, or only the version for casting on others: skipped.
- Strongest level not reliable: the next level down (existing rule, 75% cast chance).
- Components short: the best level the pack can pay for, else skipped. Status counts the buffs skipped for components.
- Out of mana: wait for mana with the weapon in hand, without holding up a fight (see "Failures").
- Three casts in a row that do not take: that buff rests a minute (existing rule).
- Untrained magic school: not used, because the server makes those casts fizzle. With Creature, Life and Item all untrained, buffing is off and Status says so.

## Looting

RynthAi's rules, on the existing loot pass.

**Whose corpses.** The character's own kills. No fellowship or other corpses (call; RynthAi's default).

**Order.** Fight, then loot, then idle buffs, then walk on; the 5 minute rebuff goes before the fight and a waiting corpse (see "Buffing", changed 2027-01-01). While monsters remain in range a corpse waits. Once it has waited 8 seconds it is looted
if no monster is within 5 yards (4.6 m) and nothing is attacking the character (RynthAi's starvation rule), and no buff round with a pressing buff is
under way (see "Buffing"): that round is finished first.

**Reach (owner: patrol area).**

| Run | A kill is looted when its corpse is |
|---|---|
| Attack only | Within 10 yards (9.1 m) |
| Patrol outdoors | Inside the 40 m patrol radius around the anchor |
| Patrol in a dungeon | Within a 25 m walk, with no drop |

After looting, an Attack-only run stays where it is, as it does after a fight. A kill whose corpse is out of reach is let go at once: today it costs a wait
of up to 5 seconds each time.

**How long a corpse is owed.** As long as the client can see it, up to 5 minutes, which is how long a monster's corpse lasts. Today a kill is forgotten after 2 minutes, so a long
fight loses its loot. A corpse held back by a full pack or burden does not count as waiting: it holds up neither buffs nor the patrol, and it is looted
only if there is room again while it is still in reach.

**Taking items.** First matching rule wins. Items are moved into a pack, never "used". The details of an item are requested only when a rule needs them.

**Salvage rules (owner).** With an Ust carried, take the item and salvage it between corpses, as now. Without one, leave it on the corpse; today it is
taken and kept. Existing salvage bags are never combined (`CombineSalvage` off).

**Extras without a rule.** Scrolls the character can learn are taken and read. Taking mana stones and draining items into them is off, because
draining destroys the item (call).

**Limits.** No new corpse is started with 2 or fewer free pack slots (RynthAi's reserve), or at or over 100% burden, where the server starts
slowing the character. The fight goes on, Status says why, and looting resumes by itself when there is room.

**Failures.**

| Case | Today | Required |
|---|---|---|
| Pack fills mid-corpse | Corpse marked finished | Corpse kept open for a retry while it lasts; Status line |
| "You are too encumbered to carry that!" | Not recognised as full; item retried | Treated as the burden limit |
| Item refused for another reason | Retried up to 20 times | 3 tries, then left |
| Loot interrupted by an attack | Corpse can be marked finished | Resumed after the fight |
| Corpse never opens | Up to 30 tries, then 200 s | Tried again after 30 s, 3 times, then let go |
| Player opened the corpse by hand | Looted, then closed on the player | Looted, left open |
| Player opens something else mid-loot | Loot reopens its corpse | Loot gives that corpse up until the player is done |

**Speed.** The pass drops to peace mode and waits at least 1.5 s before each corpse. Kept for now; the live check measures seconds per corpse, and
only a result the owner finds slow opens a follow-up.

## Filters

**Picker.** A dropdown under the Loot switch: Quest Items, Starter, Light, each loaded file by name, "Load a file...". The choice is stored per server and
character, with Quest Items as the default (owner 2026-12-27; Starter before). A choice already made is kept. A loaded file is stored in the browser (IndexedDB), shared by all characters, replaced when a file of the same
name is loaded, and removable from the dropdown. Nothing is uploaded.

**Item-id rules.** Decal's key 218103808 is the item's class id. `vtank.ts:733` maps it to the item type, so such rules never match and no
problem is reported. Loot rules get a class-id test, and the importer uses it for `==`, `!=`, `<=` and `>=`. Export must still write the original key.

**Buffed-value rules.** VTClassic requirement types 2000, 2001, 2003, 2005, 2006 and 2008 are evaluated instead of marked `unsupported`, using the
existing `magtools/itemInfo.ts` helpers, checked against VTClassic's published `ComputedItemInfo.cs` (MIT; the address is in
`docs/vtank-formats.md`). RynthAi is not a reference here: it compares unbuffed values.

Measured on one 507-rule endgame filter with 335 active rules: 53 are marked unsupported and 44 use the item id, so 97 can never match today.
The target is 0 for these causes.

**Loading a file.**

| File | Today (`parseUtlFile` + `utlToLoot`) | Required |
|---|---|---|
| Empty | 0 rules, no error | Refused: "has no loot rules" |
| Valid header, 0 rules | 0 rules, no error | Refused: "has no loot rules" |
| Text, JSON or binary | Throws "not a VTClassic loot profile" | Refused: "is not a VTank loot filter"; the filter in use stays |
| Cut short | Throws "expected 18 characters, file ends" | Refused as damaged; the filter in use stays |
| Over 5 MB | Read in full | Refused before reading |
| Some rules cannot be evaluated | Listed as problems nobody sees | Loaded; panel shows "12 of 335 rules can't be used" |
| All active rules cannot be evaluated | Loads and never takes anything | Refused, with the reason |
| Browser storage unavailable | n/a | Used for this visit; panel says it will not be remembered |

## Presets

Data in the repo, in the engine's own rule form, with a test that runs each rule on sample items. Order is as listed.

| # | Rule | Light | Starter |
|---|---|---|---|
| 1 | Rares (the rare icon underlay `0x06005B0C`) | keep | keep |
| 2 | Pyreals and trade notes | keep | keep |
| 3 | DreamWeave currency and tokens, by class id | keep | keep |
| 4 | Keys (item type Key) | keep | keep |
| 5 | Scarabs, Prismatic Tapers and peas | keep | keep |
| 6 | Healing kits | keep up to 5 | keep up to 5 |
| 7 | Value at least 2,500 and burden at most 50 | - | keep |
| 8 | Value at least 10,000 and burden at most 300 | - | keep |

- Scrolls the character can learn come from the extras, not from a rule.
- Rule 5 matters because the full buff list burns components and this server charges them by default.
- Rule 3's list: Marae Lassel Doubloon 1004101, ML Treasure Map 1004100, Prismatic Drift Stone 1001600, Raw Drift Crystal 1002531, the Atlan Drift
  infusions 1007400 to 1007402, Fiber, Knot, Knotting Pouch, Pattern and Knotted Thread Cache 1007000 to 1007004, and class ability tokens 1000500 to 1000999 and
  1002000 to 1002499. Only publicly announced items go in; nothing that reveals a quest step.
- Quest Items (owner 2026-12-27, the default): the "DreamWeave" and "Quest & Trophies" parts of the Beginner loot template on
  www.acdreamweave.com, and nothing kept for its worth. It keeps rares, trade notes, keys, rule 3's list, DreamWeave's quest drops (by class id,
  under one label, so no name gives a quest away) and the trophies that are on in the template. The template leaves some trophies off,
  the Lucky Gold Letter among them; those that take a creature's drop a step of our quest guides waits for by class id are on here. Pyreals, components, healing kits and gear stay on the corpse.
  The other drops our quest guides ask for (about 400, such as Virindi masks and tesserae) are left out on purpose (owner 2026-12-27).
- Rules 7 and 8 use starting values (call). They are tuned from the live runs, against how fast a starting pack fills.

## Panel

**Changed 2026-12-27 (owner):** the four switches are icons in one row, lit when on and dim when off, with Loot last. A right arrow on Loot opens the
filter list beside the panel. The Status section is gone: the light around the Automations button says whether auto-play runs, and
pointing at Buff or Loot says why it is not doing its part (a full pack, no usable wand, a wait for mana). The status lines below
are still made in the agent test build, where `tools/autoplay-loot-buff-live.ts` judges its cases with them. The layout and the Status text below
are the first release's.

```
Attack                      On
Nav                        Off
Buff                        On
Loot                        On
  Filter: [ Starter        v ]
> Status
  Fighting with Iron Sword
  Buffs: 24 up, next in 41 min
  Loot: 18 taken, 9 slots free
```

Status lines added: buffs up and the next recast; buffing now; no wand you can use; no buff magic trained; N buffs skipped for components; items taken and
free slots; looting stopped (pack or burden); filter rules that cannot be used. The engine's own reports stay out of chat, as today. A line changes at
most once a second. Controls keep the panel's rule of never holding keyboard focus; the dropdown gives focus back when it closes.

## Settled while building

Where this section and the text above differ, this section is what the code does.

**Looting**
- A corpse is looted because its own description says the character killed it, whatever the age of the kill. The kill list only says that a corpse is
  about to appear: the run stands up to 5 seconds for it, and for the description of one in reach.
- A corpse with no description, and one named after a player seen while Loot was looking, is never looted. Nothing the client is told marks a player's corpse.
- Blows landing break a loot off; it is taken up again after the fight. A corpse that becomes ready breaks off a route leg, which is then walked again.
- A monster the run would not fight does not keep a loot from starting, unless it is hitting the character.
- Room is counted over all packs, side packs included.
- A monster the run would not fight still holds back salvaging, until it leaves range.
- With every pack full the rest of that corpse is left at once, apart from what goes onto a carried stack, and tried again when there is room.
- Behind a container the player has open, the run stands 10 seconds and then goes on.
- The next corpse is opened no sooner than 1 second after the last item arrived, because the server is still busy with the pick-up. "You're too busy!" is
  asked again after a second, up to 3 times, and counts as no try of that corpse's.

**Buffing**
- After a monster's interruption the wand comes out again only after 5 quiet seconds; after a corpse, at once. A monster casting at the character holds buffs for 10 seconds from its last cast. Neither holds a pressing buff (see "When").
- A wand brought out with no cast landed bars the buffs it was for, 10 minutes; two such in 10 minutes bar all buffs until 10 minutes after the first. Rounds
  broken off by a monster, cut by the engine, or left for mana that has come back do not count.
- A buff that keeps not landing rests 1, then 5, then 15 minutes.
- A buff the round's own wand grants is cast anyway, so it stays when the wand goes back.
- The shield gets no armor buffs from auto-play: the wand takes it off.
- Out of mana: what the mana covers is cast first. The wand is never brought out while it covers no due buff, by the spell's known cost: the weapon
  stays in hand and the line says waiting for mana. With the wand already out, the round is left after 5 seconds with a monster in range, 30
  without, and a pressing round with a monster on the character at once.
- With the buff assist on, Stamina to Mana is cast only when the mana covers its cost and it gives back more than it costs, the strongest level
  that does both: as stamina runs down the recharge stops, and it does not spend mana on a cast that returns less.
- One thing brings the wand out all the same: a spell that gives mana back (Stamina to Mana), a spell it can pay for, which the recharge would
  cast once the wand is in hand, by its own settings (mana below "Get Mana at", stamina enough to give some) and not resting after refusals. The wait below comes first.
- A spell's cost is never taken to be more than the maximum mana, so a buff that costs more is still tried with a full bar; a refusal then rests
  it. A refusal raises a buff's cost above the spell table's only when the bar held the table's cost.
- After a round was left for want of mana, none starts for 60 seconds while a monster is in Monster Range or on the character, attacking at that
  moment or not, even if the mana covers a cheap buff meanwhile. With nothing in range one starts as soon as the mana covers a due buff. Once it
  does, the wield that the want of mana emptied is no longer counted as empty.
- No step of a round is waited on past 10 seconds. A wield the server answers late, up to 30 seconds, still has its weapon put back.
- What is held when auto-play starts is what it fights with (owner). A wielded weapon whose skill is not yet read counts as usable; only one known to be
  untrained falls to the wand. Gear a round still owes counts as held at a restart, and the round's wand does not; a weapon the client only shows as
  wielded, not yet confirmed by the server, is still owed.
- A refused wield of the run's weapon is asked again after about a second when nothing holds it (a busy answer), after 5 seconds when the client holds it
  or it has failed 3 times in a row, never the minute other items wait. Meanwhile, with a caster or nothing in the main hand, the fight waits: no war spell
  with the caster, no punching. After 3 refusals in a row each new run says one chat line naming the weapon and the client's words.
- A refused second weapon or shield is left out and the fight goes on with the main weapon: asked again after 5 seconds twice, then at most once a minute.
- A weapon the client shows in hand and the server has not confirmed is not asked for again and holds nothing up; it is still owed if refused later.
- Once a put-back is confirmed nothing is owed: what the player does with the hands afterwards is what the next run fights with.
- With the main weapon still owed, its second weapon taken in the main hand is the player's choice and is not undone.
- With Buff or Loot on, a healing, stamina or mana spell refused 3 times in a row rests 10 seconds, or until there is mana for it if that was the reason, so
  that the buffs and the fight get their turn. Refusals that pass by themselves (busy, in the air, broken by movement) count apart: 10 in a row, 3 seconds.
- Status says `Buffs: N up, M to cast` while buffs are due and wait their turn; the time of the next one is shown only when none is due.

**Changes every routine gets, with both settings off**
- Decal key 218103808 is the class id everywhere, in loot and in sell-by-loot-rules, for files loaded from now on; a routine saved before keeps its
  item type test. A rule written as "not this id" now matches every other item whose id is known.
- Buffed-value rules are evaluated, and a requirement of a known type is read by its number of lines, as VTClassic does.
- Keep-up-to counts carried items by the whole rule, examining them where the rule needs it.
- A corpse's listing gives value and burden, so value rules examine fewer items.
- A spell ACE refuses as one the character does not know (0x03FC with no word in chat) leaves the client's spell list at the first refusal, with one line in
  chat, until it is learned again or the next login. Before, only the code other servers send was read, and a heal the server had forgotten was cast for ever.

**Known limits**
- A page reload or relog in the middle of a buff round forgets which weapon was put away; the wand then counts as the weapon until the player wields another.
- A filter changed in the middle of a corpse applies from the next one.
- A run stopped, or a weapon put away by hand, within 30 seconds of a wield the server has not answered: the hands may end up other than the player left them.

## Verification

- **Unit tests** beside `tests/verify-dreamweave-autoplay-fight.ts` and `-hud.ts`. The first one pins `buffs: false`, `EnableBuffing: false` and
  `EnableLooting: false`; those pins become "off unless asked for".
- **Each fix is proved by reverting it:** the wand entry, the class-id rule, the no-Ust skip, the encumbered text, the full-pack retry, the
  out-of-reach let-go.
- **Filter tests** use small hand-made `.utl` samples. Personal filters are never committed; this repo is public.
- **Live check**, in this order, watched for wand swap loops and time per corpse:
  1. Melee with trained Life, Creature and Item, a wand in the pack, no buffs up; then again attacked in the middle of the round.
  2. Archer on an outdoor patrol: corpses at range are looted, nothing outside the radius.
  3. Caster in a dungeon.
  4. A character knowing only a few low buffs, with few components.
  5. No wand at all; a wand the character cannot wield.
  6. A nearly full pack; then over 100% burden.
  7. An imported endgame filter: an item-id rule and a buffed-weapon rule each take their item.

## Left to the builder

Setting names, module boundaries, how the round and the weapon swap are tracked, IndexedDB layout, dropdown markup, and the exact status wording.

## Work items

| ID | Item | Deps |
|---|---|---|
| W1 | Buff wand choice, weapon and offhand put back, no-caster handling | - |
| W2 | Buff timing, one round, lull only, skip reasons | W1 |
| W3 | Corpse reach, order, limits, failure table | - |
| W4 | Class-id and buffed-value rules, no-Ust skip, file refusals | - |
| W5 | Presets and their tests | W4 |
| W6 | Switches, filter picker and storage, run wiring, status lines | - |
| R1 | Whole-change review | W1 to W6 |
| L1 | Merge | R1 |
| V1 | Live check | L1 |

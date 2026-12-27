# Auto-play Loot and Buff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-play picks up loot by a preset or the player's own VTank filter, and keeps the character's buffs up, from two more switches in its panel.

**Architecture:** The upstream macro engine already buffs and loots. Two settings (`DreamWeaveBuffAssist`, `DreamWeaveLootAssist`) switch its buffing and looting to the behaviour in the spec; with them absent every routine behaves as before. The auto-play controller sets them, and the panel stores the player's choices.

**Tech Stack:** TypeScript, vitest, happy-dom, IndexedDB.

**Spec:** `docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md`. Read it with your task; its tables are requirements.

## Global Constraints

- `agent/` means `packages/renderer/src/agent/`, `autoplay/` means `packages/renderer/src/dreamweave/autoplay/`, `routines/` means `packages/shared/src/routines/`.
- The contract is already committed: `agent/macro/assist.ts`, `autoplay/lootFilter.ts`, `autoplay/lootPresets.ts`, and four members on `RoutineEngine` (`lootReach`, `buffAssist()`, `lootAssist()`, `displacedGear()`). Fill in bodies; do not change a name or type there without asking.
- Nothing under `agent/` may import from `dreamweave/autoplay/controller.ts` or depend on a test build.
- With an assist setting absent or false, behaviour is unchanged. Existing tests of the macro, looting and routines pass unedited, except the pins Task 6 names.
- Timers use the engine's injected clock (`now`), never a real delay in a test.
- `automationAllowed()` stays false. No chat line is added; what auto-play is not doing goes in the Status section.
- Public repo: no personal filter, name, path or account in code, tests or commits. ASCII hyphens only.
- No new test that reads `packages/**/*.ts` as text (`tests/verify-test-suite-hygiene.ts`). The token `Math.random` is banned, comments included.
- Each fix the spec lists under "proved by reverting it" is reverted once by hand, its test seen failing, and restored from a file copy.

**Test command** (one job for all files of a step):

```bash
timeout -k 30 40m sim run --class work --caps node --mem 2 --max-wait 15m --budget 20m \
  --source worktree:<worktree> --repo dreamweave-web --label <task> -- bash tools/sim-vitest.sh <test files>
```

It ends with `VITEST_EXIT=0`. Type-check after committing: `bash tools/sim-tsc.sh`.

**File ownership.** Tasks 1+2, 3, 4+5 and 6 run in parallel, each in its own worktree branched from `feat/autoplay-loot-buff`. In a shared file, touch only your part:

| File | Tasks 1+2 | Task 3 | Tasks 4+5 | Task 6 |
|---|---|---|---|---|
| `agent/macro/vtMacro.ts` | all | - | - | - |
| `agent/RoutineEngine.ts` | `decide` call in `macroStep`, `buffAssist`, `displacedGear` | loot parts of `macroStep`, corpse and kill methods, `lootOne` after `api.loot`, `loot-nearby`, `lootAssist` | `lootRuleFor`, `needsExamination`, `decide` inside `lootOne` | - |
| `agent/AgentApi.ts` | - | `loot` | item types only (`wcid`) | - |
| `main.ts` | - | - | the `openContainer` listing | HUD and controller wiring |

## Review Focus

1. **Auto-play stopped while the wand is out** (the player takes over mid-round, then presses the button again): the fight weapon goes back in hand, and the next run fights with it, not with the wand. Tasks 1 and 6.
2. **A monster that attacks, stops and attacks again**: no wand, sword, wand, sword loop. A new round waits for 5 quiet seconds after an interruption. Task 2.
3. **A filter with a pattern JavaScript cannot compile** (.NET syntax such as `(?i)sword` or `(?<n>a)\k<n>`, or a plain typo): that rule is translated or counted as unusable; every other rule still works and looting never throws. Task 4.
4. **The stored filter's file is gone** (site data cleared, another browser): Starter is used and the panel says so. Task 6.
5. **Loot or auto-play switched off with a corpse open**: the item in flight finishes, no further item is taken, and the corpse is closed. Task 3.

---

### Task 1: Buff wand and weapon back (W1)

**Files:**
- Create: `agent/macro/buffRound.ts`
- Modify: `agent/macro/vtMacro.ts` (`toMagic`, `buffWeapons`, `decide`), `agent/RoutineEngine.ts` (`displacedGear`)
- Test: `tests/verify-dreamweave-buff-wand.ts`

**Interfaces:**
- Consumes: `assistOn`, `assistWand`, `BUFF_ASSIST`, `DisplacedGear` from `assist.ts`; `AgentApi.equip(guid)`, `AgentApi.appraise(guid, { quiet: true })`, `AgentItem.wieldReqs`, `AgentItem.appraised`.
- Produces:
  - `pickBuffWand(items: BuffWandItem[], o: { preferred: number | null; refused: ReadonlySet<number> }): { wand: BuffWandItem } | { examine: number[] } | null`, `BuffWandItem` being the fields of `AgentItem` it reads (`guid, name, where, itemType, appraised, wieldReqs`)
  - `class BuffRound` holding: is a round under way, the displaced gear, the refused casters of this run. Task 2 adds its timing to the same class.
  - `VtMacro.displacedGear(): DisplacedGear | null`

Rules for `pickBuffWand`, in order: a caster in hand; the preferred one; any other carried caster with no unmet requirement, by inventory order. `refused` ones are never returned. An unexamined caster is examined first (`examine`) and becomes a last-resort candidate after 5 seconds without an answer.

- [ ] **Step 1: Failing tests for `pickBuffWand`**, one per rule above, plus: only refused casters gives `null`; a caster whose `wieldReqs` has `met: false` is never picked.
- [ ] **Step 2: Failing tests on `VtMacro.decide`** with the fake host (`tests/_harness/agentFake.ts`, as `verify-vtank-macro.ts` does), settings from `buffAssistSettings(true, wandId)`, a melee profile whose Items tab lists only the sword:
  - `a wand not on the Items tab is wielded for a due buff`
  - `the round over, the sword then the shield are put back, with no monster in sight`
  - `attacked mid-round: the next step wields the sword, not a cast`
  - `a refused wand is not asked for twice; the next caster is`
  - `no caster: no step asks for magic mode, buffAssist().problem is no-wand, and the fight step still comes`
  - `the wand never adds caster auras: the due list with it in hand equals the one with the sword in hand`
  - `an empty Items tab (a Nav-only run): what was in hand before the round is what is buffed and what is put back`
  - `nothing in hand before the round: the wand stays, displacedGear() is null`
  - `displacedGear() still names the sword after the engine is stopped mid-round and after a new start, until the sword is in hand`
  - `the setting absent: toMagic wields listed casters only` (the 2026-11-17 behaviour)
- [ ] **Step 3: Run them.** Expected: fail on the missing module and on `wielding`.
- [ ] **Step 4: Implement.** The put-back is a step in `decide` directly after the buff step: with a round's gear displaced and no buff step to run (over, held, or problem), equip the weapon, then the offhand. It comes before combat planning, so combat sees the right weapon.
- [ ] **Step 5: Run** the new file with `verify-vtank-macro`, `verify-macro-buff-plan`, `verify-macro-fight-parity`, `verify-bug-vtank-loot-wears-items`, `verify-dreamweave-autoplay-weapon`, `verify-test-suite-hygiene`. Expected: `VITEST_EXIT=0`.
- [ ] **Step 6: Mutation:** remove the wand entry path from `toMagic`; the first test of Step 2 fails. Restore, commit.

### Task 2: Buff timing, one round, skip reasons (W2, after Task 1, same implementer)

**Files:**
- Modify: `agent/macro/buffRound.ts`, `agent/macro/vtMacro.ts` (`fightHold`, `buffStep`), `agent/beyondVtank.ts` (the `FightBeforeBuffs` text), `agent/RoutineEngine.ts` (`buffAssist`, the `decide` call's `buffing` and `idle`)
- Test: `tests/verify-dreamweave-buff-round.ts`

**Interfaces:**
- Consumes: Task 1's `BuffRound`; `FIGHT_HOLD_NO_LIMIT`, `REBUFF_S`, `IDLE_REBUFF_S`, `BuffAssistStatus`.
- Produces: `VtMacro.buffAssist(): BuffAssistStatus`, returned by `RoutineEngine.buffAssist()` while the assist is on, else null. `export const BUFF_LULL_MS = 5000` in `buffRound.ts`.

Behaviour (spec, "Buffing: When"), all only with the assist on:

| Situation | Step |
|---|---|
| Any monster in the look is attacking you or coming at you (not stuck), targetable or not, combat on or off | no buff, no limit |
| Less than `BUFF_LULL_MS` since such a monster interrupted a round | no buff |
| Monster in range, not on you; no round under way | buffs under 300 s, before the attack step |
| No monster within Monster Range (combat on or off), no corpse waiting | buffs under 600 s |
| A round under way | everything under 600 s, whatever the row above; nothing at or past 600 s |

- [ ] **Step 1: Failing tests**, with a fake clock:
  - each row of the table, with buffs at 299, 301, 599 and 601 seconds left
  - `a round begun by a buff at 299 s also casts the one at 599 s and not the one at 601 s, monster in range or not`
  - `held for 10 minutes of fighting: still no cast` (default routines still give up the hold after 60 s)
  - `a monster outside Monster Range that is attacking holds the round, in a run with combat off too`
  - `interrupted, then quiet for 4.9 s: no wand; at 5 s the round resumes with what is left`
  - `never a buff gem, food or potion with the assist on` (a due buff only a carried gem can give: no step)
  - `components for level 6 only: level 6 is cast; for no level: skippedForComponents is 1 and the other buffs are cast`
  - `Creature, Life and Item untrained: problem is no-skill, no magic mode`; `Life untrained only: no Life spell is planned`
  - `a buff known only for others is not in up, due or skipped, and gives no step twice`
  - `buffAssist(): phase, up and nextInS for: all up (41 min left on the first gives 41*60 - 600), casting, held`
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Run** with the Task 1 list plus `verify-routine-beyond-vtank`, `verify-macro-buff-items`, `verify-routine-live-2026-10-18`, `verify-routine-self-buff-other-2026-10-17`. **Step 5: Commit.**

### Task 3: Corpse reach, order, limits, failures (W3)

**Files:**
- Create: `agent/macro/lootReach.ts`
- Modify: `agent/RoutineEngine.ts` (as the ownership table says), `agent/macro/corpseBook.ts`, `agent/macro/lootExtras.ts`, `agent/AgentApi.ts` (`loot`)
- Test: `tests/verify-dreamweave-loot-assist.ts`, `tests/verify-dreamweave-loot-container.ts`

**Interfaces:**
- Consumes: `LootReach`, `LootAssistStatus`, `LOOT_RESERVE_SLOTS`, `lootAssistSettings`; `AgentApi.floorRoute(o, true)`; `holdAllows` (`beyondVtank.ts`) for the area test.
- Produces:
  - `inLootReach(reach: LootReach, me: { x: number; y: number }, o: { dist: number; bearing: number }, walk: () => { len: number; drops: number; leaps: number } | 'none' | null): boolean`. `walk` null (one room, or the landscape): the straight distance decides. `'none'`: out of reach. For `walk`, any drop or leap: out of reach.
  - `lootLookM(reach: LootReach): number`: `meters` for range and walk, `2 * meters` for area.
  - `RoutineEngine.lootAssist()`; `LootOptions.leaveIfOpen?: boolean` and `AgentResult.foreignContainer?: true` from `AgentApi.loot`.

Numbers: a kill is owed for 300 s; a kill with no corpse seen 5 s after the death, or with its corpse out of reach, is let go; a corpse waits at most 8 s while monsters are in range if none is within 4.6 m and none is attacking; a corpse that never opens is set aside 30 s, and for good after the third time.

- [ ] **Step 1: Failing tests, engine** (fake host, `lootAssistSettings(true)`, one keep-everything rule):
  - `inLootReach` for each kind at its edge: 9.1 / 9.2 m; 40 / 40.1 m from the anchor with the character 60 m from the corpse; a 24.9 / 25.1 m walk; a 10 m walk with a drop; `'none'`; null at 24 m
  - `a corpse out of reach is let go in the same step: no wait, the patrol leg starts`
  - `a kill 299 s old is looted, 301 s old is not`
  - `monsters in range: the corpse waits; after 8 s with none within 4.6 m it is looted; with one at 4 m, or one attacking from 20 m, it is not`
  - `a corpse waiting holds the idle buffs; one blocked by the pack or burden holds neither buffs nor the patrol`
  - `2 free slots: no corpse is started, stopped is pack; 3 free: it is. 100% burden: stopped is burden; 99%: it is looted. Room again: looted without a restart`
  - `the pack fills on the second of three items: the corpse is not finished; with room again the third is taken`
  - `a loot broken off by an attack is resumed after the fight and takes only what is left`
  - `never opens: tried at 0, 30 and 60 s, then let go`
  - `mana stones and donors on the corpse and in the Consumables tab: none taken, none drained`; `a scroll the character can learn is taken and read`
  - `CombineSalvage off: two partial bags stay two`
  - `Loot switched off (setModule and the settings) with a corpse open: at most the item in flight arrives, and the corpse is closed`; the same for `stop()`
  - `the setting absent: a kill is owed 120 s and the reach is CorpseApproachRange-Max`
- [ ] **Step 2: Failing tests, container** (`AgentApi.loot`):
  - `"You are too encumbered to carry that!" ends the takes at once and is reported as full, tried once`
  - `an item refused for another reason is tried 3 times`
  - `leaveIfOpen: a corpse open before the call is looted and still open after; one the call opened is closed`
  - `the player opens a chest mid-loot: the answer has foreignContainer, nothing is used again; the engine starts no corpse while the chest is open and comes back to this one after`
- [ ] **Step 3: Run, see them fail. Step 4: Implement. Step 5: Run** with `verify-vtank-looting`, `verify-agent-loot-names`, `verify-agent-loot-settle-phases`, `verify-agent-corpse-listing`, `verify-agent-routine-engine`, `verify-macro-salvage`, `verify-bug-vtank-loot-wears-items`, `verify-dreamweave-autoplay-hold`, `verify-stream-corpse-gear-2026-10-17`, `verify-test-suite-hygiene`.
- [ ] **Step 6: Mutations:** the encumbered text, the full-pack retry, the let-go. Restore, commit.

`AgentApi.loot` has another user, the strict playtest's loot step: its answers for calls without the new options stay as they are, apart from the encumbered text.

### Task 4: Class-id and buffed-value rules, no-Ust skip, file loading (W4)

**Files:**
- Modify: `routines/RoutineDoc.ts`, `routines/vtank.ts`, `routines/vtankExport.ts`, `routines/validateRoutine.ts`, `agent/RoutineEngine.ts` (`lootRuleFor`, `needsExamination`, `lootOne`'s `decide`), `agent/AgentApi.ts` (item types), `main.ts` (`openContainer` listing), `autoplay/lootFilter.ts`, `docs/vtank-formats.md` (what the importer maps)
- Test: `tests/verify-dreamweave-loot-rules.ts`, `tests/verify-dreamweave-loot-filter-file.ts`

**Interfaces:**
- Consumes: `mtBuffedInt`, `mtBuffedFloat`, `mtBuffedTinkedDoT`, `mtBuffedMissileDamage` (`packages/shared/src/magtools/itemInfo.ts`); `findUst`; `assistOn(settings, LOOT_ASSIST)`; `parseUtlFile`, `utlToLoot`.
- Produces:
  - `PropTest.kind` gains `'wcid'` (key 0; ops `eq ne le ge`). Task 5 uses it.
  - `LootMatch.buffed?: Array<{ type: 2000 | 2001 | 2003 | 2005 | 2006 | 2008; args: number[] }>`, `args` in the file's line order.
  - the item given to `lootRuleFor` and to `loot`'s `decide` has `wcid?: number`.
  - `parseLootFilter`, `loadLootFilterFile` as declared in `lootFilter.ts`.

- [ ] **Step 1: Read VTClassic's `ComputedItemInfo.cs`** at the address in `docs/vtank-formats.md`, and note for each of the six types what it computes and where the existing helper differs (rounding, cantrips, which properties). It is the reference; RynthAi is not.
- [ ] **Step 2: Failing tests, rules**, each from a small hand-made `.utl` text through `parseUtlFile`, `utlToLoot` and `lootRuleFor`:
  - key 218103808 with `==`, `!=`, `<=`, `>=` against an item's `wcid`; two on one rule both hold; `problems` is empty; an item with no `wcid` never matches, `!=` included
  - `a class-id-only rule asks for no examination`
  - export writes 218103808 and import of that export equals the first import
  - each buffed type: an item just at the limit matches, just under does not, with the expected number worked out by hand from `ComputedItemInfo.cs` in a comment; an unexamined item does not match; export and import round trip
  - `a pattern JavaScript cannot compile: (?i)sword matches "Iron Sword"; "[" is unsupported and counted; the rule after it still matches; nothing throws`, for name, spell and string-property patterns
  - `a Salvage rule with no Ust, assist on: left, and no later rule takes it; with an Ust: taken and salvaged; assist off: taken`
- [ ] **Step 3: Failing tests, file**, one per row of the spec's "Loading a file" table with its wording, plus: Windows-1252 text survives; 5 MB is accepted and one byte more is refused without `arrayBuffer` being called; `unusable` and `total` count switched-on rules only; a disabled rule that cannot be tested is not counted.
- [ ] **Step 4: Run, see them fail. Step 5: Implement. Step 6: Run** with `verify-vtank-import`, `verify-vtank-import-files`, `verify-vtank-export`, `verify-vtank-loot-editor`, `verify-vtank-looting`, `verify-plugin-loot-sets`, `verify-routine-sync`, `verify-test-suite-hygiene`.
- [ ] **Step 7: Mutations:** the class-id mapping, the no-Ust skip. Restore, commit.

A regular expression that takes exponential time is out of scope: the file is the player's own.

### Task 5: Presets (W5, after Task 4, same implementer)

**Files:** Modify `autoplay/lootPresets.ts`; test `tests/verify-dreamweave-loot-presets.ts`.

**Interfaces:** Consumes Task 4's `wcid` tests. Produces `LOOT_PRESETS` filled in, in the spec's order; rule 3 is one rule per class-id range (`ge` and `le` tests), all with the label "DreamWeave currency and tokens".

- [ ] **Step 1: Failing test:** a table of sample items (name, type, `wcid`, value, burden, icon underlay, flags, as the live listing and an examination give them) with the expected rule for Starter and for Light. At least: a rare; Pyreal; a trade note; each class-id range at both ends and one id outside each; a key and a lockpick (not a key: left); a scarab, a Prismatic Taper, a pea; a healing kit with 4 and with 5 held; value 2,500 burden 50 and 2,499 / 51; value 10,000 burden 300 and 9,999 / 301; a Drudge Charm (left). Also: Light is Starter without rules 7 and 8, and no preset rule is `unsupported`.
- [ ] **Step 2: Run, see it fail. Step 3: Fill in the rules** (value and burden come from the examination; only rules 1, 7 and 8 may ask for one, and 1 only if the listing cannot carry the underlay). **Step 4: Run. Step 5: Commit.**

### Task 6: Switches, filter picker, wiring, status (W6)

**Files:**
- Create: `autoplay/lootFilterStore.ts`
- Modify: `autoplay/AutoPlayHud.ts`, `autoplay/controller.ts`, `autoplay/profile.ts`, `autoplay/copy.ts`, `main.ts` (HUD and controller deps)
- Test: `tests/verify-dreamweave-loot-filter-store.ts`; extend `tests/verify-dreamweave-autoplay-hud.ts` and `tests/verify-dreamweave-autoplay-fight.ts`

**Interfaces:**
- Consumes: the whole contract; `pickVTankFiles`'s picker pattern (`ui/automation/vtankFileIn.ts`), the IndexedDB backend pattern of `dreamweave/files/folderBinding.ts`.
- Produces:
  - `interface AutoPlayAssist { buff: boolean; loot: LootRule[] | null }` (controller.ts)
  - `setRun(attack, nav, questTarget?, assist?: AutoPlayAssist): Promise<void>`; absent means both off
  - `setAssist(assist: AutoPlayAssist): void` changes the run going without restarting it
  - `buildAutoProfile(..., opts: { ...; assist?: AutoPlayAssist; buffWandId?: number })`
  - `type LootFilterChoice = { kind: 'preset'; id: LootPresetId } | { kind: 'file'; name: string }`
  - `createLootFilterStore(o: { files: FilterFileBackend; prefs: Pick<Storage, 'getItem' | 'setItem'> | null }): LootFilterStore` with `list(): Promise<string[]>`, `load(name): Promise<LootFilterLoad | null>`, `save(name, text): Promise<{ remembered: boolean }>`, `remove(name): Promise<void>`, `choice(who: string): LootFilterChoice`, `choose(who: string, c: LootFilterChoice): void`. Files are stored as text and parsed at load. `who` is server and character.
  - `AutoPlayModules` gains `buff` and `loot`; `AutoPlayHudDeps` gains what the picker needs.

`lootReach` at a run's start: a plan with a hold gives `{ kind: 'area', ...hold }`; a plan without one `{ kind: 'walk', meters: 25 }`; no plan `{ kind: 'range', meters: 9.144 }`; a Nav-only run or Loot off gives null. Cleared at stop with the other owner-set fields.

- [ ] **Step 1: Failing tests, controller and profile:**
  - `without an assist: buffs and looting off` (the pins at `verify-dreamweave-autoplay-fight.ts:133-135` keep passing and are renamed "off unless asked for")
  - `with both: modules on, settings equal buffAssistSettings(true, wand) and lootAssistSettings(true), loot is the rules given`; Nav only: buff on, looting off
  - `the three reaches`
  - `setAssist mid-run: engine.start is not called again; module, settings and rules change; the weapon choice and route point stay`; `a filter change alone keeps the kills owed`
  - `setRun(true, false) from RynthLink and from the playtest bridge: both off`, and mid-run it turns them off
  - `Attack toggled mid-run, and the ammo switch to the wand: the assist carries over`
  - `stopped by the player or a takeover with displacedGear() set: the weapon and offhand are equipped once; stopped by death, portal, logout or a Thread: nothing is sent`
  - `turned on with displacedGear() set and its caster in hand: the weapon is equipped before the weapon pick, and the run fights with it`
- [ ] **Step 2: Failing tests, store:** a saved file is listed, loads equal, is replaced by the same name and is gone after `remove`; the choice is kept per `who`, Starter by default; a chosen file that is gone gives Starter and is reported; a backend that throws gives `remembered: false` and the filter still loads for this page; a corrupt stored record is skipped.
- [ ] **Step 3: Failing tests, panel:** Buff and Loot switches on at first, stored under `dw-autoplay-buff` and `dw-autoplay-loot`; only Buff or Loot on: the button starts nothing and says to enable Attack or Nav; toggling Buff, Loot or the filter while running calls `setAssist`, not `setRun`; the dropdown lists Starter, Light, the files, "Load a file..."; a refused file keeps the choice and shows the reason; "12 of 335 rules can't be used"; "won't be remembered"; a file can be removed, and removing the one in use falls back to Starter; the dropdown blurs when it closes or changes; a cancelled picker changes nothing.
- [ ] **Step 4: Failing tests, status lines** from `buffAssist()` and `lootAssist()`, polled at most once a second, never in chat: `Buffs: 24 up, next in 41 min`; `Buffing`; `Buffs: waiting for the fight to end`; `No buffs: no wand you can use`; `No buffs: no buff magic trained`; `3 buffs skipped: not enough components`; `Loot: 18 taken, 9 slots free`; `Not looting: pack is full`; `Not looting: carrying too much`. The Nav-only line no longer claims only healing works when Buff is on.
- [ ] **Step 5: Run, see them fail. Step 6: Implement. Step 7: Run** every `tests/verify-dreamweave-autoplay-*.ts` with `verify-dreamweave-rynthlink-exclusion`, `verify-orphan-imports-dropped`, `verify-test-suite-hygiene` (`--mem 4`). **Step 8: Commit.**

### Task 7: Whole-change review and merge (R1, L1)

- [ ] Merge the four branches into `feat/autoplay-loot-buff`, merge `origin/main`, run every test file named above in one job and `bash tools/sim-tsc.sh`.
- [ ] One end-to-end test with real engine and controller (`tests/verify-dreamweave-autoplay-loot-buff-run.ts`): a melee run with Buff and Loot kills a monster, loots its corpse, buffs with the pack wand, and has the sword back in hand.
- [ ] Panel checked in a real browser: four switches, the dropdown, a loaded and a refused file.
- [ ] `code-reviewer` on the whole diff against the spec; fixes go back to the task's implementer. Draft PR, CI green, merge. Merging deploys nothing.

### Task 8: Live check (V1)

- [ ] The spec's seven live cases, about 5 minutes each, through the sim queue, watching for wand swap loops and seconds per corpse. Set preset rules 7 and 8 from what a starting pack fills with. Defects go back through a small PR.

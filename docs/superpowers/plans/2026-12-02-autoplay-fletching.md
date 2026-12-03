# Auto-play heal upkeep and ammo fletching - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-play (Fight and Patrol) heals through VTank's recharge as today, pinned by a test, and between fights fletches the best ammunition for the wielded launcher from heads and shafts in the pack, at 75%+ success.

**Architecture:** A new pure planner `dreamweave/autoplay/ammoCraft.ts` picks one craft (highest-difficulty recipe whose result fits the launcher's AmmoType and passes a 75% ACE skill check). The VTank macro's "nothing to fight" step runs it when the profile carries the `DreamWeaveAmmoCraft` setting, which only `buildAutoProfile` sets; the craft is executed by the same use-on-item + "Yes" path VTank crafting uses.

**Tech Stack:** TypeScript, vitest (tests live in `tests/verify-*.ts`), the fork's `FakeHost` agent harness (`tests/_harness/agentFake.ts`).

**Spec:** `docs/superpowers/specs/2026-12-02-autoplay-fletching-design.md`

## Global Constraints

- Success floor: `1 - 1/(1 + exp(0.03 * (skill - difficulty))) >= 0.75` with the character's BUFFED Fletching (skill id 37), trained or specialized. Equivalent: skill >= difficulty + 37 passes, difficulty + 36 fails. Lum-aug bonus ignored.
- Restock only while carried ammo of the launcher's AmmoType (packed + equipped, summed stacks) is below `200`.
- Highest recipe difficulty wins; ties: larger `count` first, then result name ascending (case-insensitive).
- Only the final head + shaft step: no recursion into ingredients, no oil/head-upgrade rows (their results have AmmoType 0 in the table).
- Never mid-fight: only from the macro's "nothing to fight" step (`vtMacro.ts` step 8, after `if (hasTarget) return null;`), in peace mode.
- Auto profile sets `AutoCraftItems: false` (VTank default is on) and `DreamWeaveAmmoCraft: true`. No other profile's behaviour changes.
- No new chat lines. ASCII hyphens only in code, comments and commits.
- Test runs carry a hard ceiling: `timeout -k 30 600 npx vitest run <file>`. Exit 124 = budget fired, not a failure: inspect leftover processes before rerunning. One vitest run on the machine at a time (`tests/_harness/suite-guard.ts`).

## Review Focus

1. **Launcher not yet examined** (its AmmoType unknown right after Fight turns on): no craft and no throw; crafting starts once the examination lands. Test in Task 1.
2. **An equipped ammo stack is never an ingredient**, but it does count toward the 200. Test in Task 1.
3. **Full pack:** the server refuses a craft whose result needs a slot; with `packSlots().free === 0` no craft is attempted (VTank's split path already guards this way). Test in Task 2.
4. **Special launchers:** a Chorizite or Crystal launcher (AmmoType 64/128/256 or 8/16/32) only gets ammo of exactly that AmmoType; a plain bow never makes Chorizite Arrows. Test in Task 1.
5. **A failed craft** (skill roll lost, ingredients gone) does not loop faster than the existing 3 s craft gate. Covered by reusing the gate in Task 2; asserted there.

---

### Task 1: AmmoType table and the ammo planner

**Files:**
- Create: `packages/renderer/src/dreamweave/autoplay/ammoTypes.ts`
- Create: `packages/renderer/src/dreamweave/autoplay/ammoCraft.ts`
- Test: `tests/verify-dreamweave-autoplay-ammo.ts` (new)
- Read-only input: `tests/fixtures/dreamweave-ammo-types-eol.json` (already committed: 203 result names -> AmmoType, from `ace_world` PropertyInt 50; 0 = not launcher ammo)

**Interfaces:**
- Consumes: `CraftRow`, `CraftStep`, `FLETCHING_SKILL` from `packages/renderer/src/agent/macro/craftPlan.ts`; `PlanSkill` from `@ac/shared`.
- Produces:
  - `ammoTypes.ts`: `export const AMMO_TYPE_BY_NAME: ReadonlyMap<string, number>` (keys lower-cased) and `export function ammoTypeOfName(name: string): number` (0 when unknown).
  - `ammoCraft.ts`:
    - `export const AMMO_CHANCE_FLOOR = 0.75;` `export const AMMO_RESTOCK_BELOW = 200;`
    - `export function fletchChance(skill: number, difficulty: number): number`
    - `export interface AmmoCraftItem { guid: number; name: string; stack?: number; where: string; itemType?: number; ammoType?: number; fits?: string; slot?: string }`
    - `export function launcherAmmoType(items: AmmoCraftItem[]): number | undefined` - the equipped item with `itemType & 0x100` that is not ammo (ammo = `/(^|\+)MissileAmmo(\+|$)/` on `fits`, else `/ammo/i` on `slot`, the pattern `weaponLadder.ts:97` and `engage.ts:60` use); its `ammoType`, undefined if none or unexamined.
    - `export function carriedAmmo(items: AmmoCraftItem[], ammoType: number): number` - summed stacks (missing stack = 1) of ammo items, packed or equipped, whose `ammoType ?? ammoTypeOfName(name)` equals `ammoType`.
    - `export function planAmmoCraft(input: { recipes: Map<string, CraftRow[]>; items: AmmoCraftItem[]; skills: PlanSkill[] }): CraftStep | null` - `why` reads `fletching <result> (<first> on <second>), <pct>% chance` with pct rounded down to an integer; `for` = result.

- [ ] **Step 1: Write the failing tests** in `tests/verify-dreamweave-autoplay-ammo.ts`, `describe('planAmmoCraft (auto-play fletching, owner rules 2026-12-02)')`, using the real EOL table (`import EOL from '../packages/renderer/src/agent/macro/crafts/eol.ts'`, parsed as `verify-macro-craft-plan.ts` does, then `indexRecipes`). Helpers: `bow = { guid: 1, name: 'Yew Longbow', where: 'equipped', itemType: 0x100, ammoType: 1 }`, `crossbow` the same with `ammoType: 2`, packed `item(guid, name, stack?)` with `where: 'main pack'`, `fletcher(buffed, training='trained')`.
  - `table matches the world data`: `AMMO_TYPE_BY_NAME` equals the fixture (lower-cased keys); every EOL row with skill 37 has its result in the table.
  - `75% boundary`: `fletchChance(100, 63) >= 0.75` and `fletchChance(100, 64) < 0.75`.
  - `highest difficulty wins`: bow + `Bundle of Arrowheads`, `Bundle of Greater Arrowheads`, `Bundle of Arrowshafts`, skill 157 -> `result: 'Greater Arrow'`; skill 156 -> `result: 'Arrow'`.
  - `launcher filter`: crossbow + arrowheads + `Bundle of Arrowshafts` only -> `null`; add `Bundle of Quarrelshafts` -> `result: 'Quarrel'`.
  - `special launcher`: bow + `Bundle of Chorizite Arrowheads` + `Bundle of Arrowshafts` (skill 400) -> null when the Chorizite result's AmmoType is not 1 (assert via the table, whichever value it holds, that the planner returns a result only when it equals the launcher's).
  - `head upgrades never run`: bow + `Fire Oil` + `Bundle of Arrowheads`, no shafts, skill 400 -> `null`.
  - `untrained makes nothing`: skill 300 untrained -> `null`.
  - `restock threshold`: packed `Arrow` stack 199 (`fits: 'MissileAmmo'`, `ammoType: 1`) -> a step; 200 -> `null`; equipped `Arrow` 150 + packed 50 -> `null`.
  - `equipped ammo is not an ingredient`: the only `Bundle of Arrowheads` has `where: 'equipped'` -> `null`.
  - `no launcher / unexamined launcher`: no equipped launcher -> `null`; bow without `ammoType` -> `null`, no throw.

- [ ] **Step 2: Run, expect failure**

Run: `timeout -k 30 600 npx vitest run tests/verify-dreamweave-autoplay-ammo.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `ammoTypes.ts`** as a TS module holding the fixture's 203 entries as a literal (generated once from the fixture; header comment names the fixture and the query source `ace_world weenie_properties_int type 50`), and `ammoCraft.ts` per the Interfaces block and Global Constraints. `planAmmoCraft`: launcher AmmoType -> restock check -> Fletching trained and present -> over every row in `recipes.values()` with skill 37, `ammoTypeOfName(result) === launcher`, `fletchChance(buffed, difficulty) >= AMMO_CHANCE_FLOOR`, both ingredients found packed (not equipped, stack > 0, case-insensitive name) -> sort per Global Constraints -> first.

- [ ] **Step 4: Run, expect pass** (same command). Expected: all Task 1 tests PASS.

- [ ] **Step 5: Mutation check** - change the floor to `0.74`; the boundary test must fail. Revert.

- [ ] **Step 6: Commit**

```bash
git add packages/renderer/src/dreamweave/autoplay/ammoTypes.ts packages/renderer/src/dreamweave/autoplay/ammoCraft.ts tests/verify-dreamweave-autoplay-ammo.ts tests/fixtures/dreamweave-ammo-types-eol.json
git commit -m "Auto-play: ammo fletching planner (best recipe at 75%+ for the wielded launcher)"
```

### Task 2: Wire it into auto-play, and pin healing

**Files:**
- Modify: `packages/renderer/src/dreamweave/autoplay/profile.ts` (settings)
- Modify: `packages/renderer/src/agent/macro/vtMacro.ts` (`craftStep` at ~:250, step 8 at ~:1392)
- Test: `tests/verify-dreamweave-autoplay-ammo.ts` (second describe), `tests/verify-dreamweave-autoplay-fight.ts` (`buildAutoProfile` describe at ~:122)

**Interfaces:**
- Consumes: `planAmmoCraft`, `AmmoCraftItem` (Task 1).
- Produces: setting name `DreamWeaveAmmoCraft` (bool) on the auto profile; private `VtMacro.ammoCraftStep(settings, stance): VtStep | null`; the craft run body of `craftStep` (use-on, then answer the "Yes" success dialog, `craftAt` gate) extracted to a private `runCraft(step: CraftStep): VtStep` shared by both, behaviour unchanged.

- [ ] **Step 1: Write the failing tests.**
  - In `verify-dreamweave-autoplay-fight.ts` `buildAutoProfile`: `expect(p.settings?.AutoCraftItems).toBe(false)` and `expect(p.settings?.DreamWeaveAmmoCraft).toBe(true)`.
  - Heal pin (same file, new `it('heals through VTank recharge below 75% health')`): run the macro through `AgentApi` with `buildAutoProfile(loadout)` (consumables `['Healing Kit']`) and a carried Healing Kit; at 70% health the macro uses the kit on the character, at 80% it does not. Fake vitals and read the kit use the way `tests/verify-macro-recharge-plan.ts`'s macro-through-API tests do.
  - In `verify-dreamweave-autoplay-ammo.ts`, `describe('auto-play crafts ammo (vtMacro, through the agent API)')`, following `verify-macro-craft-plan.ts:99-140`'s FakeHost pattern (fake timers, `craftTable` -> real EOL rows, `skillList` -> Fletching 120): host inventory = equipped bow (`itemType 0x100`, `ammoType 1`), packed `Bundle of Arrowheads` 0x50000a10, `Bundle of Arrowshafts` 0x50000a11; start `buildAutoProfile` for a bow loadout.
    - `crafts between fights and answers the success dialog`: `host.sent` contains `usewith 50000a10 50000a11`; the pushed Yes/No dialog is answered.
    - `full pack: no craft`: `packSlots` free 0 -> no `usewith`.
    - `3 s gate`: after one `usewith` with the ingredients left in place, no second `usewith` within 2900 ms.
    - `other profiles unchanged`: the same inventory under the `vt()` profile from `verify-macro-craft-plan.ts` with empty consumables -> no `usewith`.

- [ ] **Step 2: Run both files, expect failure**

Run: `timeout -k 30 600 npx vitest run tests/verify-dreamweave-autoplay-ammo.ts tests/verify-dreamweave-autoplay-fight.ts`
Expected: FAIL on the new assertions only. If the heal pin already PASSES, keep it (it is a pin); prove it in Step 5 instead.

- [ ] **Step 3: Implement.** `profile.ts`: add `AutoCraftItems: false, DreamWeaveAmmoCraft: true` to `settings`, with a doc line. `vtMacro.ts`: extract `runCraft`; add `ammoCraftStep`, which reads `DreamWeaveAmmoCraft` straight from `settings` (case-insensitive key match) - NOT through `opt()`, which throws for a name `vtOption` does not know; returns null unless the recipes are loaded (same lazy `craftTable()` load as `craftStep`), the gate has passed, and `packSlots()?.free !== 0`; switches to peace mode first when not in peace, like `craftStep`; maps `api.inventory()` to `AmmoCraftItem`. Call it in step 8 right after `craftStep`.

- [ ] **Step 4: Run, expect pass** (same command), then the neighbours: `timeout -k 30 600 npx vitest run tests/verify-macro-craft-plan.ts tests/verify-vtank-macro.ts tests/verify-macro-recharge-plan.ts tests/verify-dreamweave-autoplay-patrol.ts tests/verify-dreamweave-autoplay-tour.ts`. Expected: all PASS.

- [ ] **Step 5: Mutation checks** - (a) set `vitals: false` in `buildAutoProfile`: the heal pin must fail; (b) remove the step-8 call: the auto-play craft test must fail. Revert both.

- [ ] **Step 6: Typecheck** `timeout -k 30 900 npx tsc -b` - expected: exit 0.

- [ ] **Step 7: Commit**

```bash
git add packages/renderer/src/dreamweave/autoplay/profile.ts packages/renderer/src/agent/macro/vtMacro.ts tests/verify-dreamweave-autoplay-ammo.ts tests/verify-dreamweave-autoplay-fight.ts
git commit -m "Auto-play: fletch ammo between fights; VTank AutoCraftItems off; heal pin"
```

# Auto-play: heal upkeep and ammo fletching - design

Date: 2026-12-02. Status: awaiting owner approval. Builds on `2026-12-01-autoplay-mvp-design.md`.

## Intent

Auto-play Patrol (and Fight, which runs the same profile) should keep a character going over a long run
without the player stepping in: heal itself when hurt, and keep its quiver stocked by fletching the best
ammunition it can make from what it carries.

## Goals

1. **Healing stays VirindiTank's**, and is guaranteed on in the auto profile (owner ruling 2026-12-02: "stick with
   the vtank approach"). No new heal logic.
2. **Ammo fletching:** between fights, craft the best ammunition for the wielded launcher from heads and
   shafts already in the pack, using only recipes the character succeeds at 75% or better.

## Non-goals

- Upgrading arrowheads with oils (Fire/Frost/Acid/Lightning/Bloodseeker Oil on heads). Only the final
  head + shaft step runs, so no material the player may be saving is spent.
- Choosing ammo by the current target's weakness.
- Restocking kits, food or anything else. Correction found while planning: VTank's `AutoCraftItems` defaults ON
  (`tests/verify-macro-craft-plan.ts:122`), so today's auto profile already restocks a listed kit or food it runs out
  of. The auto profile now sets `AutoCraftItems: false`, as this non-goal intended.
- Any new chat line for "nothing to craft" (the MVP ruled once-notices out).

## Approaches considered (owner picked A)

- **A. Rank by recipe difficulty (picked).** In the era's recipe table difficulty rises with tier (Deadly >
  Greater > plain, elemental > plain within a tier), so the hardest recipe the character passes is the best ammo.
  No new data, one small pure planner. Proxy only: it does not weigh one element against another.
- B. Rank by real damage, adding damage/element per ammo to the generated craft tables. More accurate, more
  generator and client work, still blind to the target.
- C. Pick by target weakness. A per-fight decision; a different feature.

## Design

### Healing (verify, no new logic)

- `dreamweave/autoplay/profile.ts` already runs `modules.vitals: true`, puts healing kits from the loadout in
  Consumables, and VTank's `Recharge-Norm-HitP` defaults to 75 (`shared/src/routines/vtankOptions.ts:76`), so the
  engine heals below 75% through `agent/macro/rechargePlan.ts`'s `RECHARGE_HANDLER_SET`, with kits held to
  `MinimumHealKitSuccessChance` 25 (set by the auto profile, owner ruling 2026-12-22; VTank's own default is 95).
- Add a test that pins this on the profile `buildAutoProfile` returns: vitals on, the effective heal threshold 75,
  and the loadout's kits present in Consumables. Prove it fails with `vitals: false`.

### Ammo fletching

**Planner** (new, pure): `dreamweave/autoplay/ammoCraft.ts`, `planAmmoCraft(input) -> CraftStep | null`.

Inputs: the era's recipe rows (`CraftRow[]`, the same table `craftPlan.ts` uses, via `api.craftTable()`), carried
non-equipped items (guid, name, stack), the character's Fletching skill (`PlanSkill` id 37: training and buffed
value), the wielded launcher's AmmoType, and how much matching ammo is carried.

Rules:
1. Nothing unless a launcher is wielded and carried ammo of its AmmoType is **below 200**.
2. Candidate rows: skill 37, result's AmmoType (from the table) equal to the launcher's (this excludes head-upgrade
   and bundle-wrapping rows, whose results have AmmoType 0), both ingredients carried (`first` and `second`, by name, stack > 0).
3. Fletching must be trained or specialized, and the success chance must be at least 0.75 with ACE's formula
   `1 - 1/(1 + exp(0.03 * (skill - difficulty)))` (`ACE.Server/WorldObjects/SkillCheck.cs:9`, used by
   `RecipeManager.cs:390`), i.e. buffed skill >= difficulty + 37. The lum-aug crafting bonus the server adds is
   ignored (the conservative side).
4. Pick the highest difficulty; ties broken by result name for a stable order. One craft per step.

**Matching result to launcher:** the recipe table carries names, not AmmoType, and a name pattern does not hold:
queried from the local `ace_world` (PropertyInt 50), the `Spike` results carry no AmmoType at all, and Chorizite
and Crystal-tip/Bloodletter/Fleshripper/Soulrender ammo use their own AmmoType bits (8-256) that only matching
launchers take. So the planner reads a committed name->AmmoType table taken from that query (203 result names, all
covered, each with one value; 0 = not launcher ammo). Fixture: `tests/fixtures/dreamweave-ammo-types-eol.json`.

**Wiring:** auto-play only. Called from the routine's idle path (no target), after healing, in peace mode,
with the same 3 s gate, `useOn` and success-chance "Yes" dialog answer as `vtMacro.craftStep`. The builder picks
the cleanest seam (a DreamWeave hook on the vtMacro idle step, or a profile-carried planner); it must not turn on
`AutoCraftItems` and must not change behaviour for non-auto-play routines.

**Using the ammo:** no change. `agent/macro/combatPlan.ts` already wields the highest-damage carried ammo
matching the launcher's AmmoType (`:869-892`), so freshly crafted ammo is picked up there.

**Failure:** nothing craftable (no heads, no shafts, skill too low) -> no step, no line; the routine goes on.
Out of ammo entirely keeps the MVP's existing behaviour.

## Constraints

- Automation rules in the fork `CLAUDE.md` hold: still refused and stopped inside Threads (unchanged).
- Wrapped bundles make 1000 and plain bundles 100; both are ammo-making rows and both qualify.

## Tests

- Planner: 75% boundary (skill = difficulty + 37 passes, + 36 does not); highest difficulty wins; launcher filter
  (crossbow never makes arrows); untrained Fletching makes nothing; head-upgrade rows never chosen; >= 200 carried
  makes nothing; a missing ingredient makes nothing (no recursive crafting).
- Wiring: the auto profile crafts between fights and never mid-fight; a non-auto-play VTank profile is unchanged.
- Healing pin as above.

## Left to the builder

The exact seam into the idle path; where the name->AmmoType mapping lives; HUD/route copy needs none.

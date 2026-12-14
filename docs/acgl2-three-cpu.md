# acgl2 threeOff: what the host still spends CPU on (M6 step 9 recon)

Under `?acgl2threeoff=1` (the acgl2 world draw hook, `dreamweave/acgl2/install.ts`; the `threeOffOn()` gate this note was written under is deleted) three draws nothing, and the census gate (`tools/acgl2-three-census.ts --expect-zero`) proves it. This note answers the follow-up question: of the CPU the host still spends per frame, how much exists only to serve three's draw? Short answer: very little of it, and none of the larger items can be dropped on the evidence available. No skip is shipped with this note; the tools that produced the numbers are.

## Sources

Sim jobs (run `sim artifacts <id>` for the pulled files; the numbers below are copied into `docs/acgl2-three-cpu-data/`, credential-scanned, the lab character's name redacted):
- clean profile, both scenarios: job `20261213212636-c3b45a` (label `m6-cpu-profile2`, machine midrange1) -> `profile-eastham-square.json`, `profile-inn-a9b4.json`; the CPU means (8.0 / 5.6 ms) come from the same job's `uncapped-live.json`;
- matrix-walk probe, both scenarios: job `20261213213100-cdf454` (label `m6-walk-probe`, machine main) -> `walk-probe-eastham-square.json`, `walk-probe-inn-a9b4.json` (top 40 children by cost; the totals are the file's `visibleTotals`, `hiddenTotals`, `sceneWalkMs`);
- the first profile, job `20261213212120-441748`, was contaminated by the tool's pixel proofs and is not used for any figure here.
Note the probe ran on a different machine than the profile (which is why the walk's 0.30 ms hot-loop figure and the profile's 1.5 ms in-frame figure are not the same measurement).

## Method

- Profile (historical: `tools/acgl2-ab-uncapped.ts` was removed in cutover C0): `tools/acgl2-ab-uncapped.ts --arms acgl2-threeoff --profile acgl2-threeoff --profile-chunks 8 --time live`, run as a sim job under `tools/acgl2-live-twin.sh`, scenarios `eastham-square` and `inn-a9b4` (both High). 960 profiled game frames per scenario, 100 us sampling.
- The profile arm now sets `ChunkOptions.timedOnly` (in `tools/lib/acgl2-ab-lib.ts`, now trimmed to the chunk task and its statistics): the chunk returns after the timed frames, so the stacks are game frames alone. Before this the profile was dominated by the tool's own pixel proofs (`readPixels`, `toDataURL`, `fnv`, extra `sm.render` shots), which made every per-frame figure read about twice too high.
- Profile output keeps 120 self and 300 inclusive rows (was 60 and 80).
- Per-child cost of the matrix walk: `tools/acgl2-threeoff-walk-probe.ts` (read-only; times `child.updateMatrixWorld()` per top-level scene child, 200 calls each).
- All figures are ms per game frame on one sim machine (arm CPU mean there: 8.0 ms eastham, 5.6 ms inn; the profile's animate total matches it, so the sampling overhead is small). They are not the 3.6 ms the earlier recall quotes, which came from a faster machine; use the ratios, not the absolutes.

## Where a threeOff frame goes (inclusive ms per frame)

| Item | eastham-square | inn-a9b4 | Serves three only? |
|---|---|---|---|
| whole `animate` (frameStep) | 8.19 | 5.60 | - |
| world draw hook (acgl2 frame, feeds) | 3.67 | 2.87 | no: acgl2's own |
| scene matrix walk (`updateMatrixWorldSkippingHidden`) | 1.52 | 1.22 | partly, see below |
| doorway rect cull (`applyDoorwayRectCull`) | 1.69 | 0.12 | no: output is read by acgl2 feeds |
| `ServerObjectManager.updateAnimations` | 0.58 | 0.79 | no: poses acgl2 reads |
| spell / particle update | 0.49 | 0.29 | no: acgl2 draws the particles |
| `DatLightBudget.update` | 0.08 | 0.05 | unproven |
| three leftovers (`WebGLRenderer.resetState`, `info.reset`, shadow carrier hooks, `ObjectLights` sync) | under 0.1 each | under 0.1 each | yes, but tiny |

## The candidates, and why none is shipped

**Scene matrix walk (1.5 ms, the largest).** Three's own walk is 0.70 / 0.43 ms of it, the owned creature walk 0.33 / 0.34 (needed: it computes the part poses), the top-level loop itself 0.35 / 0.28. Two facts block a skip:
- acgl2's object feed reads `mesh.position` and `mesh.quaternion` (`acgl2/objectFeed.ts:1190`), not `matrixWorld`, and `frameInput.ts` reads only the camera's `matrixWorld`. So acgl2 itself needs almost none of the walk.
- But the host reads `matrixWorld` of scene nodes in many other places (a `grep` over `packages/renderer/src` finds readers in `DegradeLod`, `offscreenObjects` (history: deleted by C2-ob, #648; the measurement predates it), `RaycastBroadPhase`, `doorwayRectCull`, `doorwayDoors`, `backdropClip`, `ParticleSystem`, `DungeonCollision`, `main.ts`, the water mirror and the shadow pass). Which of those still run under threeOff, and on which subtrees, is not established, so a class-by-class skip would be a guess.
- The probe says the walk is cheap when hot: 0.30 / 0.34 ms for the whole scene (visible nodes 0.16 / 0.18 ms; 1860 / 1518 top-level children, 3346 / 4052 nodes under hidden ones). The 1.5 ms in the frame is mostly cold-cache cost, which narrowing to a few subtrees would only partly recover. By class, the visible `envcell_*` groups are about a quarter of the visible walk (0.045 of 0.16 ms hot at eastham).
- A safe version needs a runtime read audit (count `matrixWorld` reads per top-level class over a play session) before any class is dropped. That is a separate piece of work and was not started.

**Doorway rect cull (1.7 ms at eastham).** It writes `mesh.visible = false` for walls, furniture and object parts behind a doorway. acgl2 reads those flags: `acgl2/cellFeed.ts:353` and `:366`, `acgl2/objectFeed.ts:668`, `acgl2/roots.ts:79` and `:102`. Skipping it changes what acgl2 submits, so it is a perf trade for acgl2, not a three-only cost. `wallDrawnOnce` already stands down for threeOff (`doorwayRectCull.ts:607`).

**Everything else** that is demonstrably three's (`WebGLRenderer.resetState` and `info.reset` in `drawAcgl2FrameThreeOff`, the shadow carrier hooks, `ObjectLights` sync) is under 0.1 ms per frame in both scenarios. `resetState` is also what hands GL state back and forth with acgl2 (`frame.ts` `resetTo`), so it is not droppable.

## What the frame is made of instead

Per frame at eastham, in the same units: acgl2 `beginFrame` 0.86, acgl2 `cull` 0.72, `updateAnimations` 0.58, doorway cull 1.69, spell and particle update 0.49, floor probes (`surfaceFloorZ`) 0.23, physics (`RemotePhysics.update`) 0.33. Those, not three, are where the remaining CPU is. The next gain is in the doorway cull's own cost and in acgl2's cull and `beginFrame`, not in skipping three-side work.

## Open items

- Matrix-walk read audit (above), then a per-class skip with a test that pins each consumer.
- `DatLightBudget` under threeOff: its outputs (the enabled-light lists and `census()`) have consumers outside three (the light census, `viewerLight`); not audited.
- The live A/B (`--verdict-gpu`, before and after) has no "after" because nothing was skipped.

# perf-lab

Inputs for the overnight perf lab (plan: `docs/superpowers/specs/2026-12-03-perf-lab-plan.md`).

- `scenarios/<name>.json` - one measured view each (schema v1: teleport, heading, pitch, camera boom, preset and tier rows, pins, population, measure window, source). The schema, validation and the page-side pin code live in `tools/lib/perf-scenario.ts`; every live perf tool calls its `applyPinsTask` and carries no pin code of its own.
- `sets.json` - named lists of scenarios (`smoke`, `town`, `nightly`; `"*"` means every scenario file).
- `ledger.d/` - experiment results; added by a later PR.

Units: `heading` is compass degrees (0 north, 90 east); `pitch` is degrees, + up, 0 = the retail default view; `cameraDistance` is the boom in metres (0 = the default boom, otherwise the first wheel notch at or past it).

```
npx tsx tools/perf-scenario.ts list
npx tsx tools/perf-scenario.ts check [name|--all]     # offline
npx tsx tools/perf-scenario.ts import dwscene-<name>.json
npx tsx tools/perf-scenario.ts goto <name>            # LIVE, claims the perf account; exit 3 if a pin did not hold
```

The `holtburg-town-view` position comes from the owner's map coordinates (43.1N 32.6E) through `goCoordsToCell` (`packages/shared/src/goarrow/coordinates.ts`), with z from the terrain height there; its notes say how. Its pitch and boom are placeholders until a captured view replaces them.

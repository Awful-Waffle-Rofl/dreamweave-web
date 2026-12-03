/**
 * DreamWeave fork: the diagnostics BUILD define (owner ruling 2026-12-03, layer 1 of the audit's mechanism).
 *
 * vite.config.ts defines `__DW_DIAG__`: true for the dev server and a local production-shaped build
 * (VITE_ACJS_URL_OVERRIDES=1, which every tools/ harness and probe drives), false for the deployed image's build.
 * Code that only debug tooling reads (the shader CompileTrace, the debug globals and acDebug, the creature
 * correction log, the warm census) sits behind `if (DW_DIAG_BUILD)`, a constant Rollup folds, so a deployed bundle
 * does not carry it at all. The runtime switch for the rest (the reporters) is diagnosticsOn() in diagnostics.ts.
 *
 * Anywhere the define is absent (vitest, tsx tools importing renderer modules) this is true: nothing changes there.
 */
declare const __DW_DIAG__: boolean | undefined;

/**
 * True when this bundle keeps its debug and diagnostics code (see the header). An inline constant expression, not a
 * function call: after the define it is `typeof false === 'undefined' ? true : false !== false`, which Rollup folds to
 * false, so every `if (DW_DIAG_BUILD)` branch leaves the deployed bundle (checked on a real build: see the PR).
 */
export const DW_DIAG_BUILD: boolean = typeof __DW_DIAG__ === 'undefined' ? true : __DW_DIAG__ !== false;

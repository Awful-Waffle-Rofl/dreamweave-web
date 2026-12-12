/**
 * DreamWeave fork: the agent TEST build define (owner ruling 2026-12-11).
 *
 * vite.config.ts defines `__DW_AGENT__` (tools/lib/agent-build.ts): true for an upstream build (unchanged),
 * and for a DreamWeave build made with ACJS_AGENT_TEST_BUILD=1, false for every other DreamWeave build, the player bundle
 * above all. The page agent API (`window.__acAgent`) is assigned only behind `if (DW_AGENT_BUILD && ...)` in main.ts, a constant
 * Rollup folds, so a DreamWeave player bundle does not carry it (tools/check-built-assets.mjs checks the built output).
 *
 * Anywhere the define is absent (vitest, tsx tools importing renderer modules) this is FALSE, unlike DW_DIAG_BUILD: the agent API fails closed, so
 * a test that wants the test-build behaviour passes it explicitly (`agentTestApiAllowed(true)`, `agentApiEnabled(search, true)`).
 */
declare const __DW_AGENT__: boolean | undefined;

/**
 * True when this bundle may expose the page agent API. An inline constant expression, not a function call, so that after the
 * define it is `typeof false === 'undefined' ? false : false === true`, which Rollup folds to false (same shape as DW_DIAG_BUILD).
 */
export const DW_AGENT_BUILD: boolean = typeof __DW_AGENT__ === 'undefined' ? false : __DW_AGENT__ === true;

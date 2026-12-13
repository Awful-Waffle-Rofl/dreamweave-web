/**
 * DreamWeave tutorial tips: the page-URL override that starts the tips OFF for one page load (owner request 2026-12-12:
 * the new-player card sat on every live-tool screenshot).
 *
 * `?tips=0` starts the tips engine disabled for this page load only. It writes nothing: the player's stored tips state
 * (`dreamweave.tips.v1`) is neither read into the override nor changed by it, so a browser profile that a tool shares
 * with a human keeps that human's tips state. Only the value `0` does anything; `?tips=1` and everything else leave
 * the tips as the stored state says.
 *
 * Same gate as the local-stream override (localDats/config.ts `localStreamEnabled`): honoured ONLY in a dev or agent
 * build, never in the player build, so a link cannot switch the tips off for a player. This module imports nothing, so
 * the gate's two facts are parameters and a test can exercise every combination.
 */

/** The query parameter. */
export const TIPS_PARAM = 'tips';

/** What kind of build this is, as far as the override needs to know. Both are false in the player build. */
export interface TipsBuildFlags {
  /** `urlOverridesEnabled()` (config/urlOverrides.ts): the Vite dev server, or a build made with VITE_ACJS_URL_OVERRIDES=1. */
  readonly urlOverrides: boolean;
  /** `DW_AGENT_BUILD` (dreamweave/agentBuild.ts): the agent test build. */
  readonly agentBuild: boolean;
}

/** Whether the page URL asks for the tips to start disabled AND this build honours it. */
export function tipsOffByUrl(urlSearch: string, flags: TipsBuildFlags): boolean {
  if (!flags.urlOverrides && !flags.agentBuild) return false;
  return new URLSearchParams(urlSearch).get(TIPS_PARAM) === '0';
}

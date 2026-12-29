/**
 * DreamWeave fork: the edition switch.
 *
 * One source tree builds both editions. The DreamWeave edition shows the DreamWeave world only, says
 * "DreamWeave" where upstream says "webAC", and sends no telemetry except the light world reporter's one first_minute
 * event, which only a `"telemetry": true` config (stage and prod) turns on (worldTelemetryAllowed). In-game automation is allowed here except
 * inside Threads (owner ruling 2026-12-01), but upstream's wider automation surface (agent/MCP, pairing,
 * relay automation, routine sync, the plugin windows and their chat commands) stays off until a scoped release
 * turns a piece on, with a code change, never with a config value. `automationAllowed()` is the switch behind
 * that upstream surface; the code stays in the tree behind it, so upstream merges stay easy.
 *
 * Where the edition comes from, strongest first:
 *   1. The BUILD define VITE_ACJS_EDITION (the DreamWeave image and release build set it to `dreamweave`).
 *      A DreamWeave build is DreamWeave whatever config.json says, or fails to say (a missing or
 *      unparseable config.json must not fall back to upstream with automation on).
 *   2. config.json's `edition`. Exactly `webac` or `dreamweave`; any other PRESENT value is a typo and
 *      fails closed (the DreamWeave edition, or upstream with automation off if the build says webac).
 *   3. Nothing set: upstream, byte for byte.
 *
 * The state is module-level: main.ts calls `setEdition` once, right after the runtime config loads.
 * Before that (and in tests that never call it) the build define alone decides.
 */

import { DW_AGENT_BUILD } from './agentBuild.js';

export type Edition = 'webac' | 'dreamweave';
export interface EditionFeatures { automation: boolean }

export interface EditionState { edition: Edition; features: EditionFeatures }

/**
 * The edition this bundle was built for (VITE_ACJS_EDITION), or null when unset (upstream behaviour).
 * A non-empty value that is not `webac` is read as `dreamweave`: an unknown build tag fails closed
 * (vite.config.ts also refuses to build with one).
 */
export function buildEdition(): Edition | null {
  const v: unknown = import.meta.env?.VITE_ACJS_EDITION;
  if (typeof v !== 'string' || v === '') return null;
  return v === 'webac' ? 'webac' : 'dreamweave';
}

/**
 * The edition and feature switches for a config.json (`file`, null when missing or unparseable) under the
 * build's edition define (`build`, default: this bundle's).
 */
export function resolveEdition(file: unknown, build: Edition | null = buildEdition()): EditionState {
  const f = file && typeof file === 'object' ? (file as Record<string, unknown>) : {};
  const feats = f.features && typeof f.features === 'object' ? (f.features as Record<string, unknown>) : {};
  let edition: Edition;
  let typo = false;
  if (build === 'dreamweave') edition = 'dreamweave';
  else if (f.edition === undefined) edition = build ?? 'webac';
  else if (f.edition === 'webac' || f.edition === 'dreamweave') edition = f.edition;
  else { typo = true; edition = build ?? 'dreamweave'; }
  // DreamWeave: never on. Upstream: on unless the file turns it off, and off after an unreadable `edition`.
  const automation = edition === 'dreamweave' ? false : !typo && feats.automation !== false;
  return { edition, features: { automation } };
}

let current: EditionState | null = null;
let shadowIndoorSkipOff = false;
let worldTelemetryOn = false;
let portalWorkerOff = false;
let earlyProgramsOff = false;
const state = (): EditionState => current ?? resolveEdition(null);

/**
 * Boot hook: main.ts passes the loaded runtime config. The DreamWeave edition cannot be given automation here.
 * The deployment kill switches (RuntimeConfig.ts: a key exists only when it is false, and only in the DreamWeave edition) ride this call so main.ts needs no second line
 * (a test cannot read main.ts, and a second call is one more thing to forget).
 */
export function setEdition(cfg: { edition: Edition; features: EditionFeatures; shadowIndoorSkip?: boolean; telemetry?: boolean; portalWorker?: boolean; earlyPrograms?: boolean }): void {
  current = { edition: cfg.edition, features: { automation: cfg.edition !== 'dreamweave' && cfg.features.automation } };
  shadowIndoorSkipOff = cfg.edition === 'dreamweave' && cfg.shadowIndoorSkip === false;
  worldTelemetryOn = cfg.edition === 'dreamweave' && cfg.telemetry === true;
  portalWorkerOff = cfg.edition === 'dreamweave' && cfg.portalWorker === false;
  earlyProgramsOff = cfg.edition === 'dreamweave' && cfg.earlyPrograms === false;
}

/** Test hook: back to what the build define alone says (and the doorway cull's config kill switch released). */
export function resetEdition(): void { current = null; shadowIndoorSkipOff = false; worldTelemetryOn = false; portalWorkerOff = false; earlyProgramsOff = false; }

/**
 * config.json `"shadowIndoorSkip": false` was handed to `setEdition` in the DreamWeave edition: the sun-shadow pass's indoor skip (dreamweave/acgl2/shadowHost.ts) stands down for
 * this deployment, with no rebuild and no URL: the pass then runs on every frame the preset asks for it, as before the skip existed. False before `setEdition` runs and for a config
 * without the key (the skip is on by default in DreamWeave).
 */
export function shadowIndoorSkipConfigOff(): boolean { return shadowIndoorSkipOff; }

/** config.json `"portalWorker": false` was handed to `setEdition` in the DreamWeave edition: no worker draws the portal tunnel in this deployment (dreamweave/perf/perfSwitch.ts). */
export function portalWorkerConfigOff(): boolean { return portalWorkerOff; }

/** config.json `"earlyPrograms": false` was handed to `setEdition` in the DreamWeave edition: no shader program is started at the front door (dreamweave/perf/perfSwitch.ts). */
export function earlyProgramsConfigOff(): boolean { return earlyProgramsOff; }

export function edition(): Edition { return state().edition; }
export function isDreamWeave(): boolean { return state().edition === 'dreamweave'; }

/** The tab title once in the world: the plain product name in place of index.html's long search title. Upstream's is left alone. */
export function showInWorldTitle(doc: { title: string }): void { if (isDreamWeave()) doc.title = 'DreamWeave'; }

/**
 * THE automation switch. False means: no agent API (`?agent`, window.__acAgent), no /ub, aliases,
 * /vt, /mt, /goarrow or /automation, no routine sync or relay link, no plugin windows (UB, VTank,
 * Mag-Tools, VCS5, Virindi Reporter, GoArrow, maps, Nametags).
 */
export function automationAllowed(): boolean { return state().features.automation; }

/**
 * The agent TEST build switch (owner ruling 2026-12-11, docs/agent-play.md): true only in a DreamWeave bundle built with
 * ACJS_AGENT_TEST_BUILD=1 (a CODE/BUILD constant, `DW_AGENT_BUILD`, never a config value or a URL), for automated live
 * playtests on local and sim shards. It lets `?agent` expose `window.__acAgent` and nothing else: `automationAllowed()` and
 * `pluginSurfacesAllowed()` stay false, so there is no UB, VTank, relay, routine sync or plugin window. `build` is a test seam.
 */
export function agentTestApiAllowed(build: boolean = DW_AGENT_BUILD): boolean { return build && isDreamWeave(); }

/**
 * The auto-play switch (Auto Fight and Patrol, docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md): on
 * exactly in the DreamWeave edition, off upstream (upstream has its own automation surface behind
 * `automationAllowed()`). Separate from that switch on purpose: turning auto-play on never turns on the agent API,
 * the relay or the plugin windows. A code constant per edition, never a config value.
 */
export function autoPlayAllowed(): boolean { return isDreamWeave(); }

/** RynthLink is released to players: its icon is in the status strip, and "Connect Rynth" is off until the player clicks it. */
const RYNTH_LINK_RELEASED: boolean = true;

/**
 * The RynthLink switch (docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md): the client copies the server's messages to the
 * player's own `rynth-host` and carries out what it asks. Its own switch, never `isDreamWeave()` alone and never `automationAllowed()`:
 * the DreamWeave edition only, in every build of it (with RYNTH_LINK_RELEASED false it would be the agent test build alone). On means the
 * feature exists; nothing connects until the player turns the setting on (rynthlink/connector.ts). The test peer `window.__acRynth`
 * stays in the agent test build only (rynthlink/runtime.ts). A code constant, never a config value. `build` is a test seam.
 */
export function rynthLinkAllowed(build: boolean = DW_AGENT_BUILD): boolean { return isDreamWeave() && (RYNTH_LINK_RELEASED || build); }

/**
 * Rynth's own windows are not released: a rynth-host from before RynthCore PR 7 can stop when a page that shows them
 * connects again, and no Rynth release has that fix yet (docs/superpowers/specs/2026-12-28-rynth-windows.md).
 */
const RYNTH_WINDOWS_RELEASED: boolean = false;

function rynthWindowsAsked(): boolean {
  return typeof location !== 'undefined' && new URLSearchParams(location.search).get('rynthwindows') === '1';
}

/**
 * The switch for Rynth's own windows over the game (dreamweave/rynthlink/windows). Until they are released: the agent
 * test build alone, and only where the address asks with `rynthwindows=1`, so the other live checks run what players
 * have. A code constant, never a config value. `asked` is a test seam.
 */
export function rynthWindowsAllowed(asked: boolean = DW_AGENT_BUILD && rynthWindowsAsked()): boolean {
  return rynthLinkAllowed() && (RYNTH_WINDOWS_RELEASED || asked);
}

/**
 * The sharp-text switch (owner ruling 2026-12-20): in-game UI text drawn from real fonts at devicePixelRatio
 * (dreamweave/ui/vectorText/) instead of the dat's bitmap fonts, which blur under browser zoom. On exactly in
 * the DreamWeave edition; upstream keeps the bitmap text byte for byte. A code constant per edition, never a config value.
 */
export function vectorUiTextAvailable(): boolean { return isDreamWeave(); }

/**
 * The zoom-aware art rule (owner ruling 2026-12-21): dat panel art is scaled `pixelated` at whole-number device pixel
 * ratios of 2 and up and smoothly at other ratios, governed by the same Text setting (dreamweave/ui/art/). On exactly
 * in the DreamWeave edition; upstream keeps each site's own image-rendering byte for byte. A code constant per edition.
 */
export function uiArtPolicyAvailable(): boolean { return isDreamWeave(); }

/**
 * The equip auto-replace switch (owner ruling 2026-12-07): wearing an item whose slot or coverage is taken takes the
 * conflicting pieces off first (one at a time, to the backpack) and then wears it, instead of refusing with
 * "You must remove your X to wear that". Jewelry that fits two slots goes to an empty slot first, and replaces the
 * slot drawn on the left of the inventory paperdoll (the RIGHT-hand mask: the figure is mirrored) when both are full.
 * On exactly in the DreamWeave edition; upstream keeps the retail refusals. A code constant, never a config value.
 */
export function equipAutoReplace(): boolean { return isDreamWeave(); }

/**
 * The inventory shows the Slots view only (owner ruling 2026-12-07): no rendered 3D figure and no view toggle, which
 * new players found confusing. On exactly in the DreamWeave edition, and only where the era's paperdoll has body
 * slots at all (GameUI keeps the portrait where it does not). A code constant, never a config value.
 */
export function inventorySlotsViewOnly(): boolean { return isDreamWeave(); }

/**
 * Whether the client may send telemetry (the error, pre-world, automation, portal, objsend, move-limiter and refusal
 * reporters, and the web-origin reports). Off in the DreamWeave edition. The WORLD reporter is not on this list: its
 * light mode has its own switch, `worldTelemetryAllowed()` below.
 */
export function telemetryAllowed(): boolean { return state().edition !== 'dreamweave'; }

/**
 * Whether the light world reporter may send. Upstream: always. DreamWeave: only when config.json `"telemetry": true` was handed to `setEdition`
 * (RuntimeConfig.ts); false before `setEdition` runs and after `resetEdition`. Separate from `telemetryAllowed()` on purpose: that one also gates the
 * error and web-origin reports and stays off in DreamWeave.
 */
export function worldTelemetryAllowed(): boolean { return state().edition !== 'dreamweave' || worldTelemetryOn; }

/** The product name the launcher shows: "webAC" upstream, "DreamWeave" in the DreamWeave edition. */
export function productName(): string { return isDreamWeave() ? 'DreamWeave' : 'webAC'; }

/** Player-visible upstream text with its product name swapped for the edition's ("webAC" -> "DreamWeave"). */
export function brandText(text: string): string {
  return isDreamWeave() ? text.replace(/\bwebAC\b/g, 'DreamWeave') : text;
}

/**
 * The bridge messages that belong to automation (the Claude relay, pairing, routine storage, the account's
 * automation allowlist). main.ts drops them when the switch is off; `previewAccess` is telemetry-only upstream.
 */
export const AUTOMATION_BRIDGE_EVENTS: ReadonlySet<string> = new Set([
  'agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess',
]);

/** False for an automation bridge message while the switch is off. */
export function bridgeEventAllowed(type: string): boolean {
  return automationAllowed() || !AUTOMATION_BRIDGE_EVENTS.has(type);
}

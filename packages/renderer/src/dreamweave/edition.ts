/**
 * DreamWeave fork: the edition switch.
 *
 * One built bundle serves every deployment, and config.json names the edition. The
 * DreamWeave edition shows the DreamWeave world only, says "DreamWeave" where upstream
 * says "webAC", and has NO automation in this foundation release. `features.automation`
 * is the ONE switch behind every automation entry point (see `automationAllowed`); the
 * code stays in the tree behind it, so upstream merges stay easy.
 *
 * The state is module-level: main.ts calls `setEdition` once, right after the runtime
 * config loads. Until then (and in tests that never call it) the upstream edition applies.
 */

export type Edition = 'webac' | 'dreamweave';
export interface EditionFeatures { automation: boolean }

export interface EditionState { edition: Edition; features: EditionFeatures }

/**
 * The edition and feature switches a config.json declares. Fail-safe: in the DreamWeave edition
 * automation is on only when the file says `features.automation: true` outright, and a
 * malformed or absent value reads as off. Upstream (no edition) keeps automation on unless
 * the file turns it off.
 */
export function resolveEdition(file: unknown): EditionState {
  const f = file && typeof file === 'object' ? (file as Record<string, unknown>) : {};
  const edition: Edition = f.edition === 'dreamweave' ? 'dreamweave' : 'webac';
  const feats = f.features && typeof f.features === 'object' ? (f.features as Record<string, unknown>) : {};
  const automation = edition === 'dreamweave' ? feats.automation === true : feats.automation !== false;
  return { edition, features: { automation } };
}

const UPSTREAM: EditionState = { edition: 'webac', features: { automation: true } };
let current: EditionState = UPSTREAM;

/** Boot hook: main.ts passes the loaded runtime config. */
export function setEdition(cfg: { edition: Edition; features: EditionFeatures }): void {
  current = { edition: cfg.edition, features: { automation: cfg.features.automation } };
}

/** Test hook: back to the upstream edition. */
export function resetEdition(): void { current = UPSTREAM; }

export function edition(): Edition { return current.edition; }
export function isDreamWeave(): boolean { return current.edition === 'dreamweave'; }

/**
 * THE automation switch. False means: no agent API (`?agent`, window.__acAgent), no /ub, aliases,
 * /vt, /mt, /goarrow or /automation, no routine sync or relay link, no plugin windows (UB, VTank,
 * Mag-Tools, VCS5, Virindi Reporter, GoArrow, maps, Nametags).
 */
export function automationAllowed(): boolean { return current.features.automation; }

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

/** False for an automation bridge message while the switch is off (main.ts's aceConnection listener returns on it). */
export function bridgeEventAllowed(type: string): boolean {
  return automationAllowed() || !AUTOMATION_BRIDGE_EVENTS.has(type);
}

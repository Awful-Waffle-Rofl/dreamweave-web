/** DreamWeave boot entry (plan r2 step 6): main.ts's one call before patch_check. */
import { runBootGate, type BootGateDeps } from './bootGate.js';
import { GameFilesClient } from './GameFilesClient.js';
import { showFirstRunScreen, type FirstRunOptions } from './firstRun.js';
import { damagedLocalFiles } from './localSource.js';
import type { RuntimeConfig } from '../../config/RuntimeConfig.js';
import type { Onboarding } from '../onboarding/entry.js';
import { mountFrontDoor, type FrontDoor, type MountOptions } from '../frontdoor/index.js';

export interface BootEntryDeps {
  makeClient?: () => Pick<GameFilesClient, 'sweep' | 'readState' | 'dispose'> & Partial<GameFilesClient>;
  verifyFiles?: BootGateDeps['verifyFiles'];
  showFirstRun?: (client: GameFilesClient, opts?: FirstRunOptions) => Promise<void>;
  /**
   * Step 8: the runtime config. With a `chargenCatalogUrl` the character creator is offered on the first-run
   * screen, and on its own once the files are ready when this browser holds no account.
   */
  runtimeConfig?: Pick<RuntimeConfig, 'bridgeUrl' | 'chargenCatalogUrl' | 'frontDoor'>;
  /** Test seam for step 8's onboarding (default: onboarding/entry.ts makeOnboarding over runtimeConfig). */
  onboarding?: Onboarding | null;
  /**
   * The front door (dreamweave/frontdoor) replaces the first-run screen and the creator offer. Used only when
   * runtimeConfig.frontDoor is true (config.json `"frontDoor": true`; default off) or this seam is given, and
   * `showFirstRun` is not overridden; `null` turns it off. A throw while mounting it falls back to the first-run screen.
   */
  frontDoor?: ((o: MountOptions) => FrontDoor) | null;
}

/** Resolves once the player's game files are ready in OPFS, showing the first-run screen when they are not. */
export async function dreamweaveBootGate(deps: BootEntryDeps = {}): Promise<{ firstRun: boolean }> {
  const useFrontDoor = deps.frontDoor !== null && deps.showFirstRun === undefined && (deps.frontDoor !== undefined || deps.runtimeConfig?.frontDoor === true);
  // The front door has its own account step; the old creator offer is not shown while it is active.
  const onboarding = useFrontDoor ? null : deps.onboarding !== undefined ? deps.onboarding
    : deps.runtimeConfig?.chargenCatalogUrl ? (await import('../onboarding/entry.js')).makeOnboarding(deps.runtimeConfig) : null;
  const client = (deps.makeClient ?? (() => new GameFilesClient()))();
  let door: FrontDoor | null = null;
  let doorFailed = false;
  /** The door, mounted once; null when it threw (logged), and the old first-run screen takes over. */
  const mount = (): FrontDoor | null => {
    if (door || doorFailed) return door;
    try {
      door = (deps.frontDoor ?? mountFrontDoor)({
        bridgeUrl: deps.runtimeConfig?.bridgeUrl ?? '',
        // The gate disposes this client when it resolves; the next call respawns its worker, so the door keeps using it.
        client: () => client as GameFilesClient,
      });
    } catch (e) {
      doorFailed = true;
      console.error('[DreamWeave] the front door failed to start; using the first-run screen', e);
    }
    return door;
  };
  let result: { firstRun: boolean };
  try {
    result = await runBootGate({
      sweep: () => client.sweep(),
      readState: () => client.readState(),
      verifyFiles: deps.verifyFiles ?? ((state) => damagedLocalFiles(state)),
      showFirstRun: async () => {
        if (useFrontDoor) {
          const d = mount();
          if (d) { d.needFiles(); await d.whenFilesReady(); return; }
        }
        const creator = onboarding && (await onboarding.needsCharacter().catch(() => false)) ? onboarding.firstRunEntry() : null;
        await (deps.showFirstRun ?? ((c, o) => showFirstRunScreen(c, o)))(client as GameFilesClient, { creator });
      },
    });
  } finally {
    client.dispose();
  }
  // Files ready at boot: no screen was needed, but the front door still stands in front of the game (it stays up
  // after the gate; the hand-off to the engine is a later step).
  if (useFrontDoor && !door) mount()?.markFilesReady();
  // Files ready and no account here yet: offer the creator on its own (Skip is remembered). Never blocks the boot on failure.
  if (onboarding) { try { await onboarding.offerStandalone(); } catch { /* the launcher still works without it */ } }
  return result;
}

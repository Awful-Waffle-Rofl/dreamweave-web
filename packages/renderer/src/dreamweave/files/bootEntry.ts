/** DreamWeave boot entry (plan r2 step 6): main.ts's one call before patch_check. */
import { runBootGate } from './bootGate.js';
import { GameFilesClient } from './GameFilesClient.js';
import { showFirstRunScreen } from './firstRun.js';

/** Resolves once the player's game files are ready in OPFS, showing the first-run screen when they are not. */
export async function dreamweaveBootGate(): Promise<{ firstRun: boolean }> {
  const client = new GameFilesClient();
  try {
    return await runBootGate({
      sweep: () => client.sweep(),
      readState: () => client.readState(),
      showFirstRun: () => showFirstRunScreen(client),
    });
  } finally {
    client.dispose();
  }
}

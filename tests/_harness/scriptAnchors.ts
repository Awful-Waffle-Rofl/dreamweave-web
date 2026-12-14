import type { PhysicsScriptPlayer } from '../../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { rebindScriptAnchor } from '../../packages/renderer/src/effects/ScriptAnchors.js';

/**
 * A test's stand-in for the host's mesh rebuild (ServerObjectManager re-links the object's record to the new mesh, main.ts `onMeshReplaced` then calls transferAnchor): the loose
 * record of `from` follows to `to`, and the player moves what is bound to the nodes. The scripts, hooks and emitters stay on the record, which is the point of the key.
 */
export function transferAnchorNodes(player: PhysicsScriptPlayer, from: object, to: object): void {
  const rec = rebindScriptAnchor(from, to);
  player.transferAnchor(rec, from as never, to as never);
}

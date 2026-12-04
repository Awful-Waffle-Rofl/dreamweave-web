/**
 * AgentHost.cast: the agent's cast, as main.ts's host and the tests' fake host both run it.
 *
 * It goes through the spell bar's own cast (component, target and compatibility checks included). Retail casts only in
 * magic mode (ClientCombatSystem::OnAction @ 0056d890), so a cast from outside it is refused here and nothing is sent:
 * AgentApi.castOnce enters magic mode first (enterMagicForCast) and waits for the server's stance.
 */
import type { CombatMode } from '@ac/shared';
import { isMagicMode } from '../controllers/CombatModeChange.js';

export interface AgentHostCastDeps {
  /** The spellbook knows the spell. */
  knownSpell(spellId: number): boolean;
  /** The client's combat mode now. */
  mode(): CombatMode;
  /** The player's own guid (a self cast's selection). */
  selfGuid(): number;
  /** Select an object (the one global selection). */
  select(guid: number): void;
  /** The selection now. */
  selectedId(): number;
  /** AgentApi's pre-send prime of the movement state. */
  prime(): void;
  /** The spell bar's cast of a spell by id (labelled an agent press). */
  press(spellId: number): void;
}

export function agentHostCast(deps: AgentHostCastDeps): (spellId: number, target: number | null) => boolean {
  return (spellId, target) => {
    if (!deps.knownSpell(spellId)) return false;
    if (!isMagicMode(deps.mode())) return false;
    deps.select(target ?? deps.selfGuid());
    // A target the client could not select (it is gone) is no cast: the spell bar would cast at whatever
    // is selected, yourself included ("You cannot cast this spell upon yourself", 2026-10-10).
    if (target !== null && (deps.selectedId() >>> 0) !== (target >>> 0)) return false;
    deps.prime();
    deps.press(spellId);
    return true;
  };
}

/**
 * Selections made for Rynth. The client's selection path first spends an armed "use item on..." (main.ts selectTarget:
 * consumePendingUseWithTarget), so a selection Rynth asked for would send that use on Rynth's choice, or cancel it. The
 * armed source is put aside around such a selection and waits for the player's own pick.
 */

export interface RynthSelectionDeps {
  /** main.ts pendingUseWithTargetGuid; 0: nothing armed. */
  armed(): number;
  setArmed(guid: number): void;
  /** The client's selectGuid. */
  select(guid: number): void;
  /** Rynth is linked: the agent host's and Auto Target's selections are then made for it. */
  linked(): boolean;
}

export function createRynthSelection(d: RynthSelectionDeps): {
  /** A selection Rynth asked for. */
  rynth(guid: number): void;
  /** The agent host's swing and cast selection: Rynth's while linked, otherwise Auto Fight's, unchanged. */
  host(guid: number): void;
  /** Any other selection the client makes by itself (Auto Target): put aside while linked, otherwise unchanged. */
  around(select: () => void): void;
} {
  const aside = (select: () => void): void => {
    const held = d.armed();
    d.setArmed(0);
    try { select(); } finally { d.setArmed(held); }
  };
  const rynth = (guid: number): void => aside(() => d.select(guid));
  return {
    rynth,
    host: (guid) => (d.linked() ? rynth(guid) : d.select(guid)),
    around: (select) => (d.linked() ? aside(select) : select()),
  };
}

/**
 * BUG.use-target-no-cancel - end of retail: any left or right mouse press ends an armed target mode
 * (Use 1, Examine 2, Use-with-target 3, the "Use the X on..." cursor a salvage bag, key or healing kit
 * arms), after the press itself has run.
 *
 * ClientUISystem::SetTargetMode @ 00564940 registers input map 0x1000000b at priority 2000 for modes
 * 1-3. In the portal KeyMap (gmDefaultMap 0x14000000) that map binds exactly two controls:
 * DIMOFS_BUTTON0 (left) to action 7 and DIMOFS_BUTTON1 (right) to action 8; no key. ClientUISystem::
 * OnAction @ 00564b90 cases 7 / 8, on the press (m_fStart) with a target mode armed, set
 * m_bLeaveTargetMode and still hand the press to the UIElementManager, so a press on an object or an
 * item cell runs the mode as usual. ClientUISystem::UseTime @ 005651f0 then ends any mode still armed
 * (SetTargetMode(NONE) inline). Arming a mode again clears the flag (SetTargetMode, modes 1-3), so a
 * mode the press itself armed survives.
 *
 * (OnAction's `this` is the IInputActionCallback base at +0x8, so Ghidra's `attemptOpenVendorID`
 * (+0x24) and `m_didCurrentCursor` (+0x30) there are really targetMode (+0x2c) and m_bLeaveTargetMode
 * (+0x38).)
 */

/** DOM MouseEvent.button values of the two bound presses: left (DIMOFS_BUTTON0) and right (DIMOFS_BUTTON1). */
export const TARGET_MODE_LEAVE_BUTTONS: ReadonlySet<number> = new Set([0, 2]);

export interface TargetModeLeaveDeps {
  /** Which target mode is armed, as a value that changes whenever a mode is armed again; null when none is. */
  armedKey(): string | null;
  /** SetTargetMode(TARGET_MODE_NONE): end whatever mode is armed, without acting. */
  leave(): void;
  /** Run after the press's own handlers (UseTime runs on the next frame). */
  defer(fn: () => void): void;
}

export class TargetModeLeave {
  constructor(private readonly d: TargetModeLeaveDeps) {}

  /** A mouse press (capture phase, before its handlers). */
  onPress(button: number): void {
    if (!TARGET_MODE_LEAVE_BUTTONS.has(button)) return;
    const key = this.d.armedKey();
    if (key === null) return;
    this.d.defer(() => {
      // The press ran the mode (now none) or re-armed one (a new key): nothing left to end.
      if (this.d.armedKey() === key) this.d.leave();
    });
  }
}

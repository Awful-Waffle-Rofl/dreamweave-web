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
 * (SetTargetMode(NONE) inline). Arming a different mode clears the flag (SetTargetMode, modes 1-3),
 * so a mode the press itself armed survives (here: any change of armedKey).
 *
 * Timing. Retail runs every consumer on the press, so "next frame" is after it. The web client binds a
 * few target consumers to the release instead (toolbar slots, the paperdoll, fellow rows and pack
 * column slots on 'click', the radar on 'mouseup'), so a LEFT press leaves only once its click has run
 * (mouseup, then click, then a 0 ms timer), or when the press ends some other way (dragend, blur). A
 * RIGHT press leaves on the next tick after the press, as retail does, so the right release's own
 * handlers (WorldRightClick selects on mouseup) find nothing armed and cannot use the item.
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
}

type Listenable = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/**
 * Install the leave on `doc` (capture-phase mousedown). `win` gets the blur fallback. Returns the
 * uninstaller.
 */
export function installTargetModeLeave(doc: Listenable, win: Listenable, d: TargetModeLeaveDeps): () => void {
  const finishIfUnchanged = (key: string): void => {
    // The press ran the mode (now none) or armed another (a new key): nothing left to end.
    if (d.armedKey() === key) d.leave();
  };
  const onDown = (ev: Event): void => {
    const button = (ev as MouseEvent).button;
    if (!TARGET_MODE_LEAVE_BUTTONS.has(button)) return;
    const key = d.armedKey();
    if (key === null) return;
    if (button === 2) { setTimeout(() => finishIfUnchanged(key), 0); return; }
    let done = false;
    const ends: Array<[Listenable, string]> = [[doc, 'mouseup'], [doc, 'dragend'], [win, 'blur']];
    const end = (ev: Event): void => {
      // A capture-phase blur on the window also sees every element's blur (the chat input losing focus
      // to this very press): only the window's own blur ends the press.
      if (ev.type === 'blur' && ev.target !== win) return;
      if (done) return;
      done = true;
      for (const [t, type] of ends) t.removeEventListener(type, end, true);
      // After the release's click (dispatched right after mouseup in the same task).
      setTimeout(() => finishIfUnchanged(key), 0);
    };
    for (const [t, type] of ends) t.addEventListener(type, end, true);
  };
  doc.addEventListener('mousedown', onDown, true);
  return () => doc.removeEventListener('mousedown', onDown, true);
}

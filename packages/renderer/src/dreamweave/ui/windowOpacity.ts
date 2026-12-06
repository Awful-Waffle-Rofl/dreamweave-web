/**
 * The shared window-opacity rule for DreamWeave's own windows (Quests & Pins, Quest List). It reuses the two chat
 * opacity options (0x10000080 inactive, 0x10000081 active) and chat's own resolution (FloatyChatModel.resolveChatOpacity),
 * but applies the value to the window's BACKGROUND colour only, so text, buttons and borders stay fully opaque.
 *
 * Absent options mean fully opaque: the window keeps its look until the player moves a slider (the main chat window
 * behaves the same way, MAIN_CHAT_CTOR_OPACITY). The inactive value shows while the pointer is off the window and
 * nothing inside it has focus; the active value shows on hover or focus.
 */
import { CHAT_OPACITY_FADE_MS, MAIN_CHAT_CTOR_OPACITY, chatOpacityFor, resolveChatOpacity, type ChatOpacityOptions } from '../../ui/FloatyChatModel.js';

/** The background alpha (0..1) for the given options and whether the window is engaged (hovered or focused). */
export function windowBackgroundAlpha(opts: ChatOpacityOptions, engaged: boolean): number {
  return chatOpacityFor(resolveChatOpacity(MAIN_CHAT_CTOR_OPACITY, opts), engaged);
}

/** The window background colour (the panels' shared dark olive) at the given alpha. */
export function windowBackground(alpha: number): string {
  return `rgba(22,20,10,${alpha})`;
}

/** Tracks hover and focus on one window root and keeps its background alpha in step. Its listeners die with the root. */
export class WindowOpacity {
  private hovered = false;
  private focused = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly alpha: (engaged: boolean) => number,
  ) {
    root.style.transition = `background-color ${CHAT_OPACITY_FADE_MS}ms linear`;
    root.addEventListener('pointerenter', () => { this.hovered = true; this.apply(); });
    root.addEventListener('pointerleave', () => { this.hovered = false; this.apply(); });
    root.addEventListener('focusin', () => { this.focused = true; this.apply(); });
    root.addEventListener('focusout', (e) => {
      const next = (e as FocusEvent).relatedTarget as Node | null;
      this.focused = !!next && root.contains(next);
      this.apply();
    });
    this.apply();
  }

  get engaged(): boolean { return this.hovered || this.focused; }

  /** Writes the background for the current state (call again after the options change). */
  apply(): void {
    this.root.style.background = windowBackground(this.alpha(this.engaged));
  }
}

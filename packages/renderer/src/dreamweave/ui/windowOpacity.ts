/**
 * The shared window-opacity rule for DreamWeave's own windows (Quests & Pins, Quest List). It reuses the two chat
 * opacity options (0x10000080 inactive, 0x10000081 active) and chat's own resolution (FloatyChatModel.resolveChatOpacity),
 * but applies the value to the window's BACKGROUND colour only, so text, buttons and borders stay fully opaque.
 *
 * Absent options mean the floaty chat windows' defaults (CHAT_INTERFACE_CTOR_OPACITY: 0.5 inactive, 1.0 active), which is what
 * the sliders show on a fresh character. The inactive value shows while the pointer is off the window and
 * nothing inside it has focus; the active value shows on hover or focus.
 */
// Keeps the sharp-text fallback faces in the build graph until the renderer imports faces.ts itself: Vite only emits a font a module
// in the graph references, and tools/check-built-assets.mjs fails the image build for a source font that is not emitted. Remove when used.
import './vectorText/faces.js';
import { CHAT_OPACITY_FADE_MS, CHAT_INTERFACE_CTOR_OPACITY, chatOpacityFor, resolveChatOpacity, type ChatOpacityOptions } from '../../ui/FloatyChatModel.js';

/** The background alpha (0..1) for the given options and whether the window is engaged (hovered or focused). */
export function windowBackgroundAlpha(opts: ChatOpacityOptions, engaged: boolean): number {
  return chatOpacityFor(resolveChatOpacity(CHAT_INTERFACE_CTOR_OPACITY, opts), engaged);
}

/** The window background colour (the panels' shared dark olive) at the given alpha. */
export function windowBackground(alpha: number): string {
  return `rgba(22,20,10,${alpha})`;
}

/** Tracks hover and focus on one window root and keeps its background alpha in step. Its listeners die with the root. */
export class WindowOpacity {
  private hovered = false;
  /** Set only for the moment of a focusout whose focus moves to another node inside the window. */
  private focusMovingInside = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly alpha: (engaged: boolean) => number,
  ) {
    root.style.transition = `background-color ${CHAT_OPACITY_FADE_MS}ms linear`;
    root.addEventListener('pointerenter', () => { this.hovered = true; this.apply(); });
    root.addEventListener('pointerleave', () => { this.hovered = false; this.apply(); });
    // Focus is derived from the document (apply reads activeElement), so a focused child removed by a redraw cannot leave
    // the window stuck at the active value; the events only say when to look again.
    root.addEventListener('focusin', () => this.apply());
    root.addEventListener('focusout', (e) => {
      const next = (e as FocusEvent).relatedTarget as Node | null;
      this.focusMovingInside = !!next && root.contains(next);
      this.apply();
      this.focusMovingInside = false;
    });
    this.apply();
  }

  get engaged(): boolean {
    const active = this.root.ownerDocument.activeElement;
    return this.hovered || this.focusMovingInside || (!!active && this.root.contains(active));
  }

  /** Writes the background for the current state (call again after the options change). */
  apply(): void {
    this.root.style.background = windowBackground(this.alpha(this.engaged));
  }
}

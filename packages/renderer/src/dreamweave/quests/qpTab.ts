/**
 * DreamWeave Quests window: what a tab that is not the tracked quest gives the window (QuestsPinsPanel) - its marks in the tab
 * row and its body. The window owns the frame, the tab row, the size and the scroll position; the tab only fills its body.
 */
export type QpTabId = 'quest' | 'killTasks' | 'stamps';

export interface QpTabBody {
  /** The tab is listed only while this is true. */
  readonly available: boolean;
  /** The number after the tab's name; 0 shows none. */
  readonly count: number;
  /** The gold dot: something here is ready to turn in. */
  readonly dot: boolean;
  /** The tab came on screen: fills this empty element (the window's scroll box, already in the page) before returning. */
  mount(body: HTMLElement): void;
  /** The tab left the screen (another tab, a fold, a close): it keeps no reference to the element. */
  unmount(): void;
  /** Every frame, on screen or not. True when the mounted body was redrawn, so the window places itself again. */
  update(nowMs: number): boolean;
}

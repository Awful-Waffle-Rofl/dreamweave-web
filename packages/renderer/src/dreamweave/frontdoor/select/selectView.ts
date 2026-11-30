/**
 * DreamWeave front door: the character select screen (the `character` view), from CharacterSelect.dc.html.
 *
 * Left: the account's characters as cards (name, level, detail, last played, offline bonus), highest level first, and
 * "Create a new character". Right: the selected character in a live paper doll (the preview kit's `createLookPreview`
 * fed the summary's `look`), its bonus, last played and Play. Play does not enter the world: it asks the door's
 * hand-off seam (`deps.play`), which fires `onPlay` now or when the game files are ready.
 *
 * The data is the session's CharacterList slots joined to the summaries (model.ts). No summaries = names-only cards
 * and the default body; the screen is fully usable that way.
 */
import { SELECT_COPY as C, TODO_COPY, fill } from '../copy.js';
import { h, ICONS } from '../kit.js';
import { fitCompact, fitMode } from '../creator/fit.js';
import type { FrontDoorState } from '../state.js';
import type { ViewHandle } from '../frontDoor.js';
import type { CharacterLook } from '../../select/summaries.js';
import type { LookOwner, PreviewStatus } from '../preview/index.js';
import { buildCards, pickSelection, slotsFull, type CardVm } from './model.js';
import { installSelectStyle } from './css.js';
import type { SelectionMemory } from './remember.js';

/** The slice of the preview kit's LookPreview the view drives (a test passes a fake). */
export interface LookPreviewLike {
  setLook(look: CharacterLook | null, owner: LookOwner): Promise<void>;
  rotate(deltaRad: number): void;
  onStatus(cb: (s: PreviewStatus) => void): () => void;
  dispose(): void;
}

export interface SelectViewDeps {
  doc: Document;
  /** The paper doll on `canvas`; null (or absent) = no preview. */
  createPreview?: (canvas: HTMLCanvasElement) => LookPreviewLike | null;
  /** Open the creator. Absent = the screen offers no "Create a new character". */
  onCreate?: () => void;
  /** Play pressed for this guid (the door's hand-off seam: now, or when the game files are ready). */
  play(guid: number): void;
  /** Cancel a Play that is waiting for the game files. */
  cancelPlay(): void;
  memory: SelectionMemory;
  now?: () => Date;
  /** The window whose size drives the fit rule (default: the document's). */
  win?: Window | null;
}

/** A character with no summary has no heritage or sex on the wire: the doll shows the default body (Aluvian, male). */
export const DEFAULT_OWNER: LookOwner = Object.freeze({ heritage: 1, gender: 1 });
const ROTATE_STEP = Math.PI / 8;
const SVG_NS = 'http://www.w3.org/2000/svg';
const TURN = {
  left: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path>',
  right: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"></path><path d="M21 3v5h-5"></path>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"></path>',
} as const;
function svgIcon(doc: Document, name: keyof typeof TURN, size: number): SVGElement {
  const s = doc.createElementNS(SVG_NS, 'svg');
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('width', String(size)); s.setAttribute('height', String(size));
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
  s.innerHTML = TURN[name];
  return s;
}

let seq = 0;

export function createSelectView(deps: SelectViewDeps): ViewHandle {
  installSelectStyle(deps.doc);
  const view = new SelectView(deps, ++seq);
  return { el: view.el, update: (s) => view.onState(s), dispose: () => view.dispose() };
}

class SelectView {
  readonly el: HTMLElement;
  private disposed = false;
  private cards: CardVm[] = [];
  private selected: number | null = null;
  private user: string | null = null;
  private slotsRef: unknown = null;
  private summariesRef: unknown = null;
  private state: Readonly<FrontDoorState> | null = null;
  private preview: LookPreviewLike | null = null;
  private previewOff: (() => void) | null = null;
  private previewKey = '';
  private status: PreviewStatus | null = null;
  private winCleanup: (() => void) | null = null;

  private cardsBox!: HTMLElement;
  private createBtn: HTMLButtonElement | null = null;
  private createNote!: HTMLElement;
  private titleName!: HTMLElement; private titleSub!: HTMLElement;
  private bonusBox!: HTMLElement; private bonusValue!: HTMLElement;
  private chipEl!: HTMLElement; private emptyEl!: HTMLElement;
  private lastEl!: HTMLElement; private playBtn!: HTMLButtonElement;
  private waitBox!: HTMLElement; private waitText!: HTMLElement;
  private cardEls = new Map<number, HTMLButtonElement>();

  constructor(private readonly deps: SelectViewDeps, n: number) {
    const d = deps.doc;
    const uid = `dwfs${n}`;
    this.el = h(d, 'div', 'dwfs');
    const h1 = h(d, 'h1', 'dwfs-h1', C.heading);

    // left: the list
    const listH = h(d, 'h2', 'dwfs-h2', C.listHeading);
    listH.id = `${uid}-chars`;
    this.cardsBox = h(d, 'div', 'dwfs-cards');
    this.createNote = h(d, 'p', 'dwfs-note');
    this.createNote.hidden = true;
    const list = h(d, 'section', 'dwfs-list', listH, this.cardsBox);
    list.setAttribute('aria-labelledby', listH.id);
    if (deps.onCreate) {
      const b = h(d, 'button', 'dwfs-create', ICONS.plus(d), TODO_COPY.createNew);
      b.type = 'button';
      b.addEventListener('click', () => { if (!b.disabled) deps.onCreate!(); });
      this.createBtn = b;
      list.append(b, this.createNote);
    }

    // right: the stage
    const canvas = h(d, 'canvas', 'dwfs-canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', C.previewLabel);
    this.titleName = h(d, 'div', 'dwfs-title-name');
    this.titleSub = h(d, 'div', 'dwfs-title-sub');
    const title = h(d, 'div', 'dwfs-title', this.titleName, this.titleSub);
    this.bonusValue = h(d, 'div', 'dwfs-bonus-value');
    this.bonusBox = h(d, 'div', 'dwfs-bonus', h(d, 'div', 'dwfs-bonus-head', svgIcon(d, 'moon', 16), C.bonusHeading), this.bonusValue, h(d, 'div', 'dwfs-bonus-sub', C.bonusSub));
    this.bonusBox.hidden = true;
    this.chipEl = h(d, 'div', 'dwfs-chip');
    this.chipEl.setAttribute('role', 'status');
    this.chipEl.hidden = true;
    this.emptyEl = h(d, 'div', 'dwfs-empty', C.nothingToPlay);
    this.emptyEl.hidden = true;
    const turn = (name: 'left' | 'right', label: string, dir: number): HTMLButtonElement => {
      const b = h(d, 'button', 'dwfs-step');
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.append(svgIcon(d, name, 18));
      b.addEventListener('click', () => this.preview?.rotate(dir * ROTATE_STEP));
      return b;
    };
    const tools = h(d, 'div', 'dwfs-tools', turn('left', C.turnLeft, -1), turn('right', C.turnRight, 1));
    const doll = h(d, 'div', 'dwfs-doll', canvas, title, this.bonusBox, this.chipEl, this.emptyEl, tools);

    this.lastEl = h(d, 'span', 'dwfs-last');
    this.playBtn = h(d, 'button', 'dwfs-play');
    this.playBtn.type = 'button';
    this.playBtn.addEventListener('click', () => this.onPlay());
    this.waitText = h(d, 'span', '', C.waitingForFiles);
    const cancel = h(d, 'button', 'dwfd-linkbtn', C.cancelWait);
    cancel.type = 'button';
    cancel.addEventListener('click', () => deps.cancelPlay());
    this.waitBox = h(d, 'div', 'dwfs-wait', this.waitText, cancel);
    this.waitBox.setAttribute('role', 'status');
    this.waitBox.hidden = true;
    const foot = h(d, 'div', 'dwfs-foot', this.lastEl, h(d, 'div', 'dwfs-playbox', this.playBtn, this.waitBox));
    const stage = h(d, 'section', 'dwfs-stage', doll, foot);
    stage.setAttribute('aria-label', C.stageLabel);

    this.el.append(h1, h(d, 'div', 'dwfs-cols', list, stage));
    this.attachPreview(canvas);
    const w = this.win();
    if (w) { const on = (): void => this.applyFit(); w.addEventListener('resize', on); this.winCleanup = () => w.removeEventListener('resize', on); }
  }

  // -- lifecycle ----------------------------------------------------------

  dispose(): void {
    this.disposed = true;
    this.winCleanup?.();
    this.winCleanup = null;
    this.previewOff?.();
    this.previewOff = null;
    try { this.preview?.dispose(); } catch { /* already gone */ }
    this.preview = null;
    const root = this.rootEl();
    if (root) { root.removeAttribute('data-fit'); root.removeAttribute('data-compact'); }
  }

  private rootEl(): HTMLElement | null { return this.el.closest<HTMLElement>('#dreamweave-front-door'); }
  private win(): Window | null { return this.deps.win === undefined ? this.deps.doc.defaultView : this.deps.win; }
  private applyFit(): void {
    const w = this.win();
    const root = this.rootEl();
    if (!w || !root) return;
    root.dataset.fit = fitMode(w.innerWidth, w.innerHeight);
    root.dataset.compact = fitCompact(w.innerWidth, w.innerHeight) ? '1' : '0';
  }

  // -- state --------------------------------------------------------------

  onState(s: Readonly<FrontDoorState>): void {
    if (this.disposed) return;
    this.state = s;
    this.applyFit();
    const session = s.session;
    const user = session?.username ?? null;
    if (user !== this.user || session?.characters !== this.slotsRef || session?.summaries !== this.summariesRef) {
      const userChanged = user !== this.user;
      this.user = user;
      this.slotsRef = session?.characters ?? null;
      this.summariesRef = session?.summaries ?? null;
      this.cards = session ? buildCards(session.characters, session.summaries, (this.deps.now ?? (() => new Date()))()) : [];
      const keep = !userChanged && this.selected !== null && this.cards.some((c) => c.guid === this.selected && !c.deleted);
      if (!keep) this.selected = pickSelection(this.cards, user ? this.deps.memory.get(user) : null);
      this.renderCards();
    }
    this.renderCreate();
    this.renderStage();
    this.renderPlay();
  }

  private current(): CardVm | null { return this.cards.find((c) => c.guid === this.selected) ?? null; }

  private locked(): boolean { return this.state?.play?.phase === 'handed'; }

  private renderCards(): void {
    const d = this.deps.doc;
    this.cardEls.clear();
    const els: HTMLElement[] = [];
    for (const c of this.cards) {
      const top = h(d, 'span', 'dwfs-card-top', h(d, 'span', 'dwfs-card-name', c.name), c.level !== null && h(d, 'span', 'dwfs-card-level', fill(C.level, { n: c.level })));
      const b = h(d, 'button', 'dwfs-card', top);
      b.type = 'button';
      b.dataset.guid = String(c.guid);
      if (c.deleted) {
        b.disabled = true;
        b.append(h(d, 'span', 'dwfs-card-gone', C.beingDeleted));
      } else {
        if (c.detail) b.append(h(d, 'span', 'dwfs-card-detail', c.detail));
        if (c.lastPlayed !== null || c.bonus !== null) {
          b.append(h(d, 'span', 'dwfs-card-meta',
            c.lastPlayed !== null && h(d, 'span', '', fill(C.lastPlayed, { when: c.lastPlayed })),
            c.bonus !== null && h(d, 'span', 'dwfs-card-bonus', c.bonus)));
        }
        b.addEventListener('click', () => this.pick(c.guid));
      }
      this.cardEls.set(c.guid, b);
      els.push(b);
    }
    this.cardsBox.replaceChildren(...els);
    this.syncPressed();
  }

  private syncPressed(): void {
    const lock = this.locked();
    for (const [guid, b] of this.cardEls) {
      b.setAttribute('aria-pressed', String(guid === this.selected));
      const gone = this.cards.find((c) => c.guid === guid)?.deleted ?? false;
      b.disabled = gone || lock;
    }
  }

  private pick(guid: number): void {
    if (this.locked() || guid === this.selected) return;
    const card = this.cards.find((c) => c.guid === guid);
    if (!card || card.deleted) return;
    // A Play that is still waiting for the files was for the previous character.
    if (this.state?.play?.phase === 'waiting') this.deps.cancelPlay();
    this.selected = guid;
    if (this.user) this.deps.memory.set(this.user, guid);
    this.syncPressed();
    this.renderStage();
    this.renderPlay();
  }

  private renderCreate(): void {
    const b = this.createBtn;
    if (!b) return;
    const session = this.state?.session;
    const full = !!session && slotsFull(session.slotCount, session.characters.length);
    b.disabled = full || this.locked();
    this.createNote.hidden = !full;
    this.createNote.textContent = full ? fill(C.slotsFull, { n: session!.slotCount }) : '';
  }

  private renderStage(): void {
    const c = this.current();
    this.emptyEl.hidden = c !== null;
    this.titleName.textContent = c?.name ?? '';
    this.titleSub.textContent = c?.headline ?? '';
    this.bonusBox.hidden = !c || c.bonus === null;
    this.bonusValue.textContent = c?.bonus ?? '';
    this.lastEl.textContent = c && c.lastPlayed !== null ? fill(C.lastPlayed, { when: c.lastPlayed }) : '';
    this.pushPreview(c);
    this.renderChip();
  }

  private renderPlay(): void {
    const c = this.current();
    const play = this.state?.play ?? null;
    const mine = !!c && play?.guid === c.guid;
    this.playBtn.hidden = !c;
    this.playBtn.disabled = !c || mine;
    this.playBtn.textContent = mine && play!.phase === 'handed' ? C.entering : fill(C.play, { name: c?.name ?? '' });
    this.waitBox.hidden = !(mine && play!.phase === 'waiting');
  }

  private onPlay(): void {
    const c = this.current();
    if (!c || c.deleted || this.locked()) return;
    if (this.user) this.deps.memory.set(this.user, c.guid);
    this.deps.play(c.guid);
  }

  // -- the preview --------------------------------------------------------

  private attachPreview(canvas: HTMLCanvasElement): void {
    if (!this.deps.createPreview) return;
    try { this.preview = this.deps.createPreview(canvas); } catch { this.preview = null; }
    this.previewOff = this.preview?.onStatus((s) => { this.status = s; this.renderChip(); }) ?? null;
  }

  /** Show the selected character's look (null look, or no summary at all, = the default body). */
  private pushPreview(c: CardVm | null): void {
    if (!this.preview || !c) return;
    const sum = c.summary;
    const owner = sum ? { heritage: sum.heritage, gender: sum.gender } : DEFAULT_OWNER;
    const key = JSON.stringify([c.guid, owner, sum?.look ?? null]);
    if (key === this.previewKey) return;
    this.previewKey = key;
    void this.preview.setLook(sum?.look ?? null, owner).catch(() => undefined);
  }

  private renderChip(): void {
    const s = this.status;
    if (s?.state === 'loading') { this.chipEl.textContent = C.previewLoading; this.chipEl.hidden = false; }
    else if (s?.state === 'unavailable') { this.chipEl.textContent = C.previewUnavailable; this.chipEl.hidden = false; }
    else { this.chipEl.textContent = ''; this.chipEl.hidden = true; }
  }
}


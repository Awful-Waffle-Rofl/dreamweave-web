/**
 * DreamWeave world pins: the pin list in the World Map window's sidebar (under "Find a town"). Rows come from the PinStore
 * entries; Clear sends PinOp.Clear (a quest pin is the server's, so it shows a lock instead); a click on a row centres the map.
 * Coordinates are the pin's floor cell (cellId + local x/y), as the HUD and the map-click label read them. Labels reach the DOM by textContent only.
 */
import { getOutsideLcoord, gidToLcoord, mapCoordinateText, mapCoordsOfCell } from '../../ui/MapMarkers.js';
import { houseToMapHouse } from '../map/mapCells.js';
import type { Cell } from '../map/mapViewModel.js';
import { PINS_OFF_TEXT, PIN_SLOTS } from './pinsPanelModel.js';
import { PIN_COLORS } from './pinPlacement.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from './pinWire.js';
import type { PinStore } from './pinStore.js';

export const PIN_LIST_EMPTY_TEXT = 'No pins yet. Click the map to add one.';

export interface PinMapRow {
  slot: number;
  colour: string;
  label: string;
  /** 'N.NN, E.EE' map text, 'inside <place>' or 'another realm'. */
  where: string;
  isQuest: boolean;
  hidden: boolean;
  /** The map cell a click centres on; null when the map does not draw this pin (hidden, another realm, no cell). */
  centre: Cell | null;
}

/** The pin's map coordinate text: its floor cell's coordinates, the same text the HUD and a map-click label give for that cell. */
export function pinMapCoordText(e: PinEntry): string {
  const l = getOutsideLcoord({ cell: e.cellId, x: e.x, y: e.y });
  return l ? mapCoordinateText(mapCoordsOfCell(l.x, l.y)) : '';
}

/** One row per occupied slot, slot order; nothing while the server has pins off. */
export function pinMapRows(entries: readonly PinEntry[], enabled: boolean): PinMapRow[] {
  if (!enabled) return [];
  const rows: PinMapRow[] = [];
  for (const e of [...entries].sort((a, b) => a.slot - b.slot)) {
    const l = gidToLcoord(e.cellId) ?? getOutsideLcoord({ cell: e.cellId, x: e.x, y: e.y });
    const drawn = !(e.flags & (PinFlag.Hidden | PinFlag.OtherRealm)) && l !== null;
    rows.push({
      slot: e.slot,
      colour: PIN_COLORS[e.slot - 1] ?? PIN_COLORS[0]!,
      label: e.label,
      where: (e.flags & PinFlag.OtherRealm ? 'another realm' : e.flags & PinFlag.Indoor ? `inside ${e.place || 'a dungeon'}` : pinMapCoordText(e))
        + (e.flags & PinFlag.Hidden ? ' (hidden)' : ''),
      isQuest: (e.flags & PinFlag.Quest) !== 0,
      hidden: (e.flags & PinFlag.Hidden) !== 0,
      centre: drawn && l ? houseToMapHouse(l.x, l.y) : null,
    });
  }
  return rows;
}

/** What the list reads and does; the host wires it to the pins session. */
export interface PinMapListSource {
  entries(): readonly PinEntry[];
  enabled(): boolean;
  /** Changes whenever entries or enabled change. */
  version(): number;
  clear(slot: number): void;
}

export interface PinMapListHooks { centreOn(cell: Cell): void; muted: string }

/** The sidebar section. `el` is appended by the window; `update()` rebuilds only when the source's version moved. */
export class PinMapList {
  readonly el: HTMLElement;
  private built = Number.NaN;
  private src: PinMapListSource | null = null;

  constructor(private readonly doc: Document, private readonly hooks: PinMapListHooks) {
    this.el = doc.createElement('div');
    this.el.dataset.worldMapPins = '';
    this.update();
  }

  setSource(src: PinMapListSource | null): void { this.src = src; this.built = Number.NaN; this.update(); }

  update(): void {
    const src = this.src;
    const v = src ? src.version() : -1;
    if (v === this.built) return;
    this.built = v;
    const d = this.doc;
    const enabled = !src || src.enabled();
    const rows = src ? pinMapRows(src.entries(), src.enabled()) : [];
    const head = d.createElement('div');
    head.style.cssText = `font-size:12px;color:${this.hooks.muted};`;
    head.dataset.worldMapPinsHead = '';
    head.textContent = enabled ? `Pins ${rows.length}/${PIN_SLOTS}` : 'Pins';
    const parts: HTMLElement[] = [head];
    if (!enabled || rows.length === 0) {
      const note = d.createElement('div');
      note.style.cssText = `font-size:12px;color:#8f7c55;margin-top:4px;`;
      note.dataset.worldMapPinsNote = '';
      note.textContent = enabled ? PIN_LIST_EMPTY_TEXT : PINS_OFF_TEXT;
      parts.push(note);
    }
    for (const r of rows) parts.push(this.buildRow(r));
    this.el.replaceChildren(...parts);
  }

  private buildRow(r: PinMapRow): HTMLElement {
    const d = this.doc;
    const row = d.createElement('div');
    row.dataset.worldMapPinRow = String(r.slot);
    row.style.cssText = `display:flex;align-items:center;gap:6px;min-height:26px;margin-top:3px;padding:0 4px;border-radius:3px;background:#2d2311;font:13px Tahoma,Verdana,sans-serif;${r.hidden ? 'opacity:.55;' : ''}${r.centre ? 'cursor:pointer;' : ''}`;
    const swatch = d.createElement('span');
    swatch.style.cssText = `flex:none;width:10px;height:10px;border-radius:50%;border:1px solid #2a1c08;background:${r.colour};`;
    const text = d.createElement('span');
    text.style.cssText = 'flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.2;';
    const label = d.createElement('span');
    label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    label.textContent = r.label;
    label.title = r.label;
    const where = d.createElement('span');
    where.style.cssText = `font-size:11px;color:${this.hooks.muted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;`;
    where.dataset.worldMapPinWhere = '';
    where.textContent = r.where;
    text.append(label, where);
    row.append(swatch, text);
    if (r.centre) {
      const c = r.centre;
      row.addEventListener('click', () => this.hooks.centreOn(c));
    }
    const btn = d.createElement(r.isQuest ? 'span' : 'button');
    if (r.isQuest) {
      btn.dataset.worldMapPinLock = '';
      btn.setAttribute('aria-label', 'Set by a quest');
      btn.title = 'Set by a quest';
      btn.textContent = '#';
      btn.style.cssText = 'flex:none;width:20px;text-align:center;color:#8f7c55;';
    } else {
      (btn as HTMLButtonElement).type = 'button';
      btn.setAttribute('aria-label', 'Clear pin');
      btn.dataset.worldMapPinClear = String(r.slot);
      btn.title = 'Clear pin';
      btn.textContent = 'x';
      btn.style.cssText = 'flex:none;width:20px;height:20px;line-height:20px;text-align:center;cursor:pointer;color:#f1e2b8;border:1px solid #6b5326;border-radius:3px;background:none;padding:0;font:inherit;';
      btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      btn.addEventListener('click', (e) => { e.stopPropagation(); this.src?.clear(r.slot); });
    }
    row.appendChild(btn);
    return row;
  }
}

/** The list's source over a pins session: Clear goes out as PinOp.Clear and the server answers with a fresh snapshot. */
export function worldMapPinListSource(
  store: Pick<PinStore, 'entries' | 'enabled' | 'version'>,
  feed: { request(req: PinRequestArgs): void },
): PinMapListSource {
  return {
    entries: () => store.entries(),
    enabled: () => store.enabled,
    version: () => store.version * 2 + (store.enabled ? 1 : 0),
    clear: (slot) => feed.request({ op: PinOp.Clear, slot }),
  };
}

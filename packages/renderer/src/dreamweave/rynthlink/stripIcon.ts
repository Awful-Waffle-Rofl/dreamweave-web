/**
 * DreamWeave fork, RynthLink: Rynth's icon in the status strip, in the slot retail's mini-game icon has
 * (GameUI.renderIndicatorsStrip). Its look and its words come from the connector; a click asks for what the look offers,
 * a right-click turns the setting off. It is the setting's only control (owner 2026-12-27: no Config row).
 * While linked, a click shows or hides Rynth's own windows where those are allowed, and else asks to disconnect.
 * The emblem is RynthCore's (MIT; NOTICE.md).
 */
import type { RynthConnector, RynthLight } from './connector.js';
import { RYNTH_COPY } from './copy.js';
import type { RynthWindows } from './windows/rynthWindows.js';

/** The player's show and hide of Rynth's own windows; null while their switch is off. */
type WindowsToggle = Pick<RynthWindows, 'wanted' | 'setWanted'> | null;

/** What the icon needs of the HUD. */
export interface RynthStripHost {
  /** The HUD's own tooltip (GameUI.tagHudTooltip): a changed text on the one shown takes it down. */
  tag(el: HTMLElement, text: string): void;
  /** Whether that tooltip is up for `el`. */
  shown(el: HTMLElement): boolean;
  /** Puts it up at once. */
  show(el: HTMLElement, x: number, y: number): void;
  /**
   * The two questions ask only while no other is open: null where not asked, else what takes this question down again,
   * and no other. `logOut` is the gold X's way out, with this question in place of its own.
   */
  logOut(question: string): (() => void) | null;
  confirm(question: string, answer: (yes: boolean) => void): (() => void) | null;
}

export const rynthEmblemUrl = (): string => new URL('./art/rynth-emblem-80.png', import.meta.url).href;

/** A thin dark rim, so that the gold reads on yellow and the gem on green. Each shadow also casts the one before. */
const RIM = 'drop-shadow(0 0 0.5px #000) drop-shadow(0 0 0.5px #000)';
const ground = (centre: string, edge: string): string => `radial-gradient(circle 13px at center, ${centre} 1px, ${edge} 13px)`;
const LOOKS: Readonly<Record<RynthLight, { ground: string; emblem: string }>> = {
  dull: { ground: ground('#1b1710', '#0b0906'), emblem: 'grayscale(0.5) brightness(0.5)' },
  ready: { ground: ground('#e2b62a', '#7a5a08'), emblem: RIM },
  connected: { ground: ground('#2fae3a', '#0c4a14'), emblem: RIM },
};

/** The status line, what a click does where it does anything, and what this is. */
export function rynthIconText(connector: RynthConnector, windows: WindowsToggle = null): string {
  const refusal = connector.refusal();
  if (!connector.enabled && refusal !== null) return [refusal, RYNTH_COPY.iconOnRefused, RYNTH_COPY.iconAbout].join('\n');
  const light = connector.light();
  const short = connector.shortStatus();
  const linked = !windows ? RYNTH_COPY.iconDisconnect : windows.wanted ? RYNTH_COPY.iconHideWindows : RYNTH_COPY.iconShowWindows;
  const click = !connector.enabled ? RYNTH_COPY.iconOn
    : light === 'connected' ? linked
    : light === 'ready' ? RYNTH_COPY.iconLogOut
    : !connector.canLook ? null
    : short === null ? RYNTH_COPY.iconLook : RYNTH_COPY.iconLookAgain;
  const off = !connector.enabled ? null : light !== 'connected' ? RYNTH_COPY.iconOff : windows ? RYNTH_COPY.iconDisconnectRight : null;
  return [short ?? connector.status().text, click, off, RYNTH_COPY.iconAbout].filter((line) => line !== null).join('\n');
}

/** The last icon mounted for a connector leaves when the next is: the strip is rebuilt without telling what it held. */
const leaving = new WeakMap<RynthConnector, () => void>();

/** The watch on each connector's open question, apart from the slot: a rebuilt strip leaves the question up. */
const watching = new WeakMap<RynthConnector, () => void>();

/** Takes the icon's question down once the look it was asked in is gone: its Yes would act on what is no longer so. */
function withdrawOnChange(connector: RynthConnector, withdraw: (() => void) | null): void {
  if (!withdraw) return;
  watching.get(connector)?.();
  const asked = connector.light();
  const stop = connector.onChange(() => {
    if (connector.light() === asked) return;
    stop();
    withdraw();
  });
  watching.set(connector, stop);
}

export function mountRynthStripIcon(slot: HTMLElement, connector: RynthConnector, host: RynthStripHost, windows: WindowsToggle = null): void {
  leaving.get(connector)?.();
  slot.replaceChildren();
  slot.id = 'hud-indicator-rynth';
  slot.setAttribute('role', 'button');
  slot.setAttribute('aria-label', RYNTH_COPY.iconLabel);
  // Clipped to the slot: the emblem's shadow must not paint over the strip's border lines.
  Object.assign(slot.style, { pointerEvents: 'auto', cursor: 'pointer', overflow: 'hidden' });
  // 17 in the 20 px slot, from an 80 px picture, so that it stays sharp at the larger UI scales.
  const emblem = slot.ownerDocument.createElement('div');
  Object.assign(emblem.style, {
    position: 'absolute', left: '1.5px', top: '1.5px', width: '17px', height: '17px', pointerEvents: 'none',
    backgroundImage: `url("${rynthEmblemUrl()}")`, backgroundSize: '17px 17px', backgroundRepeat: 'no-repeat',
  });
  slot.appendChild(emblem);

  let at = { x: 0, y: 0 };
  const paint = (): void => {
    const light = connector.light();
    slot.dataset.rynthLight = light;
    slot.style.backgroundImage = LOOKS[light].ground;
    emblem.style.filter = LOOKS[light].emblem;
    const up = host.shown(slot);
    host.tag(slot, rynthIconText(connector, windows));
    if (up && !host.shown(slot)) host.show(slot, at.x, at.y);
  };

  const keep = (e: MouseEvent): void => { at = { x: e.clientX, y: e.clientY }; };
  slot.addEventListener('mousemove', keep);
  // The press stays here: the world behind does not get it, and the focused field and any held key are left alone.
  let pressed = false;
  slot.addEventListener('pointerdown', (e) => { pressed = true; e.stopPropagation(); });
  slot.addEventListener('pointerleave', () => { pressed = false; });
  slot.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
  const show = (): void => {
    host.tag(slot, rynthIconText(connector, windows));
    host.show(slot, at.x, at.y);
  };
  const askDisconnect = (): void => {
    withdrawOnChange(connector, host.confirm(RYNTH_COPY.askDisconnect, (yes) => { if (yes) connector.setEnabled(false); }));
  };
  slot.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // Windows sends this on release, to whatever is under the pointer: a right drag of the camera let go here is no answer.
    if (!pressed || !connector.enabled) return;
    pressed = false;
    keep(e);
    // A link in use is asked about, as a click does.
    if (connector.light() === 'connected') { askDisconnect(); return; }
    connector.setEnabled(false);
    show();
  });
  slot.addEventListener('click', (e) => {
    e.stopPropagation();
    keep(e);
    const light = connector.light();
    if (!connector.enabled) connector.setEnabled(true);
    else if (light === 'connected') {
      if (!windows) {
        askDisconnect();
        return;
      }
      windows.setWanted(!windows.wanted);
    } else if (light === 'ready') {
      withdrawOnChange(connector, host.logOut(RYNTH_COPY.askLogOut));
      return;
    } else connector.lookAgain();
    show();
  });

  const leave = connector.onChange(() => {
    if (!slot.isConnected) { leave(); return; }
    paint();
  });
  leaving.set(connector, leave);
  paint();
}

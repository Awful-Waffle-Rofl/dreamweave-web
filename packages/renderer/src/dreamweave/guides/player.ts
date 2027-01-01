/**
 * Guides & news: the clip player, a small window over the right side of the game with our own <video>. The game keeps the
 * keyboard while it plays: nothing here can hold focus (Space and the arrows are game keys, and are also a focused video's
 * keys), and there are no native controls. Closing it releases the video's source. One at a time: the host owns it.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { CROSS_SVG, PLAYER_ROOT_ID, PLAY_SVG, ensureChromeStyle, gameButton, icon, keepKeyboard } from './chrome.js';
import { CLIP_BASE, videoLength, type Clip } from './contract.js';

export const PLAYER_VOLUME = 0.6;
export const PLAYER_FAILED = 'This clip could not be loaded.';
const TOP = 262;
const RIGHT = 8;
const WIDTH = 420;
const HEIGHT_GUESS = 318;

/** The whole video on YouTube, at the clip's second. */
/** The full video where the clip stands: `played` seconds into the clip. */
export function wholeUrl(clip: Clip, played = 0): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(clip.video)}&t=${Math.floor(clip.at) + Math.floor(played || 0)}s`;
}

/** The link's words: the guide's levels when known ("Whole guide: Level 1 to 10"). */
export function wholeLabel(clip: Clip, guideName: string | null): string {
  const what = clip.maxLevel !== undefined ? 'Whole guide' : 'Whole video';
  return guideName ? `${what}: ${guideName}` : what;
}

export interface ClipPlayer {
  close(): void;
  readonly clipId: string;
  /** The guide list arrived after the player opened: the link can say which guide. */
  setGuideName(name: string | null): void;
}

export function openClipPlayer(doc: Document, clip: Clip, o: { guideName?: string | null; onClose?(): void } = {}): ClipPlayer {
  ensureChromeStyle(doc);
  const win = doc.defaultView;
  const root = doc.createElement('section');
  root.id = PLAYER_ROOT_ID;
  root.setAttribute('aria-label', 'Guide clip');
  root.style.zIndex = zLayer(ZLayer.TUTORIAL);
  keepKeyboard(root);

  const head = doc.createElement('div');
  head.className = 'dwg-head';
  const title = doc.createElement('span');
  title.className = 'dwg-title';
  title.textContent = `${clip.lead}: ${clip.text}`;
  const shut = gameButton(doc, 'dwg-x', () => close());
  shut.setAttribute('aria-label', 'Close');
  shut.innerHTML = CROSS_SVG;
  head.append(title, shut);

  const screen = doc.createElement('div');
  screen.className = 'dwg-screen';
  const paused = icon(doc, PLAY_SVG(56), 'dwg-paused');
  paused.hidden = true;

  const progress = doc.createElement('div');
  progress.className = 'dwg-progress';
  progress.setAttribute('aria-hidden', 'true');
  const done = doc.createElement('div');
  done.className = 'dwg-done';
  progress.appendChild(done);

  const foot = doc.createElement('div');
  foot.className = 'dwg-foot';
  const time = doc.createElement('span');
  time.className = 'dwg-time';
  const link = doc.createElement('a');
  link.href = wholeUrl(clip);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = wholeLabel(clip, o.guideName ?? null);
  // The address is set as it is pressed (a middle click too), from where the clip stands then.
  const here = (): void => { link.href = wholeUrl(clip, video?.currentTime ?? 0); };
  link.addEventListener('auxclick', here);
  link.addEventListener('click', () => { here(); video?.pause(); link.blur(); });
  foot.append(time, link);

  let video: HTMLVideoElement | null = doc.createElement('video');
  const v = video;
  v.preload = 'auto';
  v.playsInline = true;
  v.disablePictureInPicture = true;
  v.setAttribute('poster', `${CLIP_BASE}${clip.poster}`);
  v.volume = PLAYER_VOLUME;

  const paint = (): void => {
    if (!video) return;
    const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : clip.seconds;
    const at = Math.min(total, video.currentTime || 0);
    time.textContent = `${videoLength(at)} of ${videoLength(total)}`;
    done.style.width = `${Math.round((at / total) * 100)}%`;
  };
  /** A refused play() leaves the picture to click; a file that will not load raises `error`. */
  const play = (): void => {
    try { void video?.play()?.catch(() => { if (video) paused.hidden = false; }); } catch { paused.hidden = false; }
  };
  const release = (): void => {
    const gone = video;
    if (!gone) return;
    video = null;
    try { gone.pause(); } catch { /* never started */ }
    gone.removeAttribute('src');
    gone.removeAttribute('poster');
    try { gone.load(); } catch { /* nothing to drop */ }
    gone.remove();
  };
  const fail = (): void => {
    if (!video) return;
    release();
    const line = doc.createElement('div');
    line.className = 'dwg-failed';
    line.textContent = PLAYER_FAILED;
    screen.replaceChildren(line);
    progress.hidden = true;
    time.textContent = '';
  };

  v.addEventListener('click', () => { if (v.paused) play(); else v.pause(); });
  v.addEventListener('play', () => { paused.hidden = true; });
  v.addEventListener('pause', () => { if (video) paused.hidden = false; });
  v.addEventListener('timeupdate', paint);
  v.addEventListener('loadedmetadata', paint);
  v.addEventListener('error', fail);
  v.addEventListener('focus', () => v.blur());
  screen.append(v, paused);
  root.append(head, screen, progress, foot);

  // Drag by the title bar, kept on screen.
  const size = (): { w: number; h: number; vw: number; vh: number } => ({
    w: root.offsetWidth || WIDTH, h: root.offsetHeight || HEIGHT_GUESS, vw: win?.innerWidth ?? 1024, vh: win?.innerHeight ?? 768,
  });
  const moveTo = (x: number, y: number): void => {
    const s = size();
    root.style.left = `${Math.round(Math.max(0, Math.min(x, s.vw - s.w)))}px`;
    root.style.top = `${Math.round(Math.max(0, Math.min(y, s.vh - s.h)))}px`;
  };
  let grab: { dx: number; dy: number } | null = null;
  const onMove = (e: Event): void => {
    if (!grab) return;
    const m = e as PointerEvent;
    // A release this page never heard of (outside the window) ends the drag here.
    if (m.buttons === 0) { grab = null; return; }
    moveTo(m.clientX - grab.dx, m.clientY - grab.dy);
  };
  const onUp = (): void => { grab = null; };
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const r = root.getBoundingClientRect();
    grab = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  });
  const onResize = (): void => moveTo(parseFloat(root.style.left) || 0, parseFloat(root.style.top) || 0);

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    doc.removeEventListener('pointermove', onMove, true);
    doc.removeEventListener('pointerup', onUp, true);
    doc.removeEventListener('pointercancel', onUp, true);
    win?.removeEventListener('resize', onResize);
    release();
    root.remove();
    o.onClose?.();
  }

  doc.addEventListener('pointermove', onMove, true);
  doc.addEventListener('pointerup', onUp, true);
  doc.addEventListener('pointercancel', onUp, true);
  win?.addEventListener('resize', onResize);
  doc.body.appendChild(root);
  const s = size();
  moveTo(s.vw - s.w - RIGHT, TOP);
  paint();
  v.src = `${CLIP_BASE}${clip.file}`;
  // Opened by the player's own click, so the browser allows sound.
  play();
  return { close, clipId: clip.id, setGuideName: (name) => { link.textContent = wholeLabel(clip, name); } };
}

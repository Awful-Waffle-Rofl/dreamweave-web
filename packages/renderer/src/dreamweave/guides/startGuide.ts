/**
 * Guides & news on the Start screen: the "Getting started" video inside the Game files card while the files download
 * (design: Main.html). The clip set's video plays in the page; with no set the list's Level 0 video opens on YouTube.
 * With neither there is no block. The files panel builds it once per download and disposes it, which stops the video.
 */
import { CLIP_BASE, START_CLIP_ID, videoLength, type Clip, type ClipSet, type GuideList, type GuideVideo } from './contract.js';
import { GUIDES_COPY as C } from './copy.js';
import { createThumbs, type GuideSource } from './guideList.js';

const VOLUME = 0.6;
const CROSS = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"></path></svg>';

export interface StartGuideDeps {
  doc: Document;
  source: GuideSource;
  clips(): Promise<ClipSet | null>;
  /** "All guides": the panel; `returnFocus` is the link. */
  openAll(returnFocus: HTMLElement): void;
  /** Character select: the poster beside the text, and a close button that calls `onClose`. */
  compact?: boolean;
  onClose?(): void;
}
export interface StartGuide {
  el: HTMLElement;
  /** The player started the video and it has neither ended nor been closed; also once it failed, for its link. */
  holding(): boolean;
  /** Called when a started video ends or is closed: the block is back to its small state. */
  onEnded?: () => void;
  /** No clip set and no Level 0 video: there is nothing to show. `onEmpty` is called when that turns out. */
  empty: boolean;
  onEmpty?: () => void;
  dispose(): void;
}

function levelZero(list: GuideList | null): GuideVideo | null {
  return list?.series.find((s) => s.id === 'levels')?.videos.find((v) => v.levelMin === 0 && v.levelMax === 0) ?? null;
}

const spoken = (seconds: number): string => {
  const [n, unit] = seconds < 60 ? [Math.round(seconds), 'second'] : [Math.round(seconds / 60), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};

export function createStartGuide(d: StartGuideDeps): StartGuide {
  const { doc } = d;
  const thumbs = createThumbs(d.source);
  let video: HTMLVideoElement | null = null;
  let failed = false;
  let gone = false;
  const el = doc.createElement('div');
  el.className = d.compact ? 'dwfd-guide dwfd-guide-compact' : 'dwfd-guide';
  el.hidden = true;

  /** Stop, and release the source: a detached video element keeps playing. */
  const release = (v: HTMLVideoElement): void => {
    video = null;
    v.pause();
    v.removeAttribute('src');
    v.load();
  };

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const label = (play: HTMLElement, seconds: number): void => {
    play.setAttribute('aria-label', C.playStart.replace('{length}', spoken(seconds)));
    play.innerHTML = '<svg aria-hidden="true" width="34" height="34" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>';
  };
  /** The play button as a link to the full video. */
  const youtube = (href: string, seconds: number): HTMLAnchorElement => {
    const a = make('a', 'dwfd-guide-play');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    label(a, seconds);
    return a;
  };

  function show(clip: Clip | null, full: GuideVideo | null): void {
    if (!clip && !full) { guide.empty = true; guide.onEmpty?.(); return; }
    const seconds = clip ? clip.seconds : full!.seconds;
    const frame = make('div', 'dwfd-guide-frame');
    const img = make('img', 'dwfd-guide-poster');
    img.alt = C.videoAlt;
    let play: HTMLElement;
    const length = make('span', 'dwfd-guide-len', videoLength(seconds));
    if (clip) {
      img.src = `${CLIP_BASE}${clip.poster}`;
      const button = make('button', 'dwfd-guide-play');
      button.type = 'button';
      button.addEventListener('click', () => {
        const v = make('video', 'dwfd-guide-video');
        v.controls = true;
        v.preload = 'none';
        v.setAttribute('playsinline', '');
        v.poster = `${CLIP_BASE}${clip.poster}`;
        v.src = `${CLIP_BASE}${clip.file}`;
        v.volume = VOLUME;
        /** Back to the poster: the video ended, or its close button. */
        const stop = (): void => {
          if (video !== v) return;
          const held = el.contains(doc.activeElement);
          release(v);
          delete el.dataset.started;
          frame.replaceChildren(img, play, length);
          if (held) play.focus();
          guide.onEnded?.();
        };
        v.addEventListener('ended', stop);
        const close = make('button', 'dwfd-guide-close');
        close.type = 'button';
        close.setAttribute('aria-label', C.close);
        close.innerHTML = CROSS;
        close.addEventListener('click', stop);
        // A file that does not load leaves the way to YouTube, never a dead player.
        v.addEventListener('error', () => {
          if (video !== v) return;
          video = null;
          failed = true;
          delete el.dataset.started;
          frame.replaceChildren(img, youtube(`https://www.youtube.com/watch?v=${encodeURIComponent(clip.video)}`, seconds));
        });
        el.dataset.started = '1';
        video = v;
        frame.replaceChildren(v, close);
        v.focus();
        // The player's own click: sound is allowed. A refusal leaves the controls.
        void Promise.resolve(v.play()).catch(() => undefined);
      });
      play = button;
    } else {
      thumbs.into(img, full!);
      play = youtube(full!.url, seconds);
    }
    if (clip) label(play, seconds);
    frame.append(img, play, length);
    const all = make('button', 'dwfd-linkbtn dwfd-guide-all', C.allGuides);
    all.type = 'button';
    all.addEventListener('click', () => d.openAll(all));
    const foot = make('div', 'dwfd-guide-foot');
    foot.append(make('span', 'dwfd-guide-name', C.startTitle), all);
    const heading = make('h3', 'dwfd-guide-h', C.startHeading);
    if (d.compact) {
      const x = make('button', 'dwfs-guides-x');
      x.type = 'button';
      x.setAttribute('aria-label', C.hideGuides);
      x.innerHTML = CROSS;
      x.addEventListener('click', () => d.onClose?.());
      const head = make('div', 'dwfd-guide-head');
      head.append(heading, x);
      const row = make('div', 'dwfd-guide-row');
      row.append(frame, foot);
      el.replaceChildren(head, row);
    } else el.replaceChildren(heading, frame, foot);
    el.hidden = false;
  }

  // The clip set first: the list is only the stand-in for a missing set.
  void d.clips().catch(() => null).then(async (set) => {
    if (gone) return;
    const clip = set?.clips.find((c) => c.id === START_CLIP_ID) ?? null;
    if (clip) { show(clip, null); return; }
    const full = levelZero(d.source.cached()) ?? levelZero(await d.source.load());
    if (!gone) show(null, full);
  });

  const guide: StartGuide = {
    el,
    empty: false,
    holding: () => failed || (video !== null && !video.ended),
    dispose() {
      gone = true;
      thumbs.dispose();
      if (video) release(video);
    },
  };
  return guide;
}

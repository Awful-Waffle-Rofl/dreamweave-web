/**
 * BUG.login-complete-late (acgl2 playtest, 2026-12-14). ACE holds a player Teleporting after a portal or login until the client's LoginComplete: while it
 * is set the player draws no monster aggro and trips no portal. The owner ran about in a visible world for a second or more with the server still
 * treating them as teleporting. Retail sends LoginComplete at the end of TAS_WORLD_FADE_IN (gmSmartBoxUI::UseTime @ 004d6e30), one second after
 * SmartBox::Show; this client sends it in the frame the world is shown (the start of WorldFadeIn), once, and the animation's end never sends it again.
 *
 * Pinned on the real GameUI teleport loop, driven the way main.ts drives it (rAF frames and the background beat's pump), with the clock under the
 * test's control: the LoginComplete callback must have fired by the first tick that reports the world shown, exactly once per arrival, and an
 * arrival that never reaches the end must not leave it unsent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';

describe('LoginComplete goes out when the arrival shows the world', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  let origRaf: typeof requestAnimationFrame;
  let origCancel: typeof cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { const id = nextId++; frames.set(id, cb); return id; }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => { frames.delete(id); }) as typeof cancelAnimationFrame;
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
  });
  afterAll(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    H?.teardown();
  });

  let t = 1000;
  let loginCompleteAt: number[] = [];
  let loginCompleteState: TeleportAnimState[] = [];
  beforeEach(() => {
    const ui = H.ui;
    ui.hidePortalSpace();
    frames.clear();
    t = 1000;
    loginCompleteAt = [];
    loginCompleteState = [];
    ui.portalClock = () => t;
    ui.callbacks.onTeleportAnimationFinished = () => { loginCompleteAt.push(t); loginCompleteState.push(ui.portalSpaceState); };
    ui.callbacks.onTeleportInProgressChanged = () => {};
  });

  /** One arrival: tunnel up, the server's position update ends it, then `stepS` ticks until it is off (or `maxS`). Returns when the world was first shown and when the animation ended. */
  function arrive(step: (s: number) => void, stepS = 0.05, maxS = 20): { shownAt: number | null; offAt: number | null } {
    const ui = H.ui;
    ui.showPortalSpace();
    ui.endPortalSpace();
    let shownAt: number | null = null, offAt: number | null = null;
    for (let s = 0; s <= maxS; s += stepS) {
      t = 1000 + s;
      step(s);
      if (shownAt === null && ui.portalSpaceState === TeleportAnimState.WorldFadeIn) shownAt = t;
      if (ui.portalSpaceState === TeleportAnimState.Off) { offAt = t; break; }
    }
    return { shownAt, offAt };
  }

  const rafStep = (): void => { const e = [...frames][0]; if (e) { frames.delete(e[0]); e[1](0); } };
  const pumpStep = (): void => { H.ui.pumpTeleportLoop(); };

  it('rAF-driven arrival: sent once, in the tick that shows the world, a full fade before the animation ends', () => {
    const { shownAt, offAt } = arrive(rafStep);
    expect(shownAt).not.toBeNull();
    expect(offAt).not.toBeNull();
    expect(loginCompleteAt).toHaveLength(1);
    expect(loginCompleteState[0]).toBe(TeleportAnimState.WorldFadeIn); // not at TAS_OFF
    expect(loginCompleteAt[0]! - shownAt!).toBeLessThanOrEqual(0.05 + 1e-9); // by the frame that returned control
    expect(offAt! - loginCompleteAt[0]!).toBeGreaterThanOrEqual(0.9); // the retail second it used to trail by
  });

  it('background-beat-driven arrival (hidden tab): the same, and never left unsent', () => {
    const { shownAt, offAt } = arrive(pumpStep);
    expect(shownAt).not.toBeNull();
    expect(offAt).not.toBeNull();
    expect(loginCompleteAt).toHaveLength(1);
    expect(loginCompleteAt[0]! - shownAt!).toBeLessThanOrEqual(0.05 + 1e-9);
  });

  it('a coarse frame (a 400 ms hitch) still sends it in the first tick that shows the world, once', () => {
    const { shownAt } = arrive(rafStep, 0.4);
    expect(loginCompleteAt).toHaveLength(1);
    expect(loginCompleteAt[0]! - shownAt!).toBeLessThanOrEqual(1e-9);
  });

  it('a second teleport begun while the first fades in reports its own arrival too', () => {
    const ui = H.ui;
    const first = arrive(rafStep, 0.05, 20);
    expect(first.offAt).not.toBeNull();
    expect(loginCompleteAt).toHaveLength(1);
    const base = t;
    ui.showPortalSpace();
    ui.endPortalSpace();
    for (let s = 0; s <= 20 && ui.portalSpaceState !== TeleportAnimState.Off; s += 0.05) { t = base + s; rafStep(); }
    expect(loginCompleteAt).toHaveLength(2);
  });

  it('a teleport restarted after the world was shown (before the fade-in ended) sends again for the new arrival', () => {
    const ui = H.ui;
    ui.showPortalSpace();
    ui.endPortalSpace();
    let s = 0;
    for (; s <= 20 && ui.portalSpaceState !== TeleportAnimState.WorldFadeIn; s += 0.05) { t = 1000 + s; rafStep(); }
    expect(loginCompleteAt).toHaveLength(1);
    ui.showPortalSpace(); // portaled again inside the fade-in
    ui.endPortalSpace();
    for (let k = 0; k <= 20 && ui.portalSpaceState !== TeleportAnimState.Off; k += 0.05) { t = 1000 + s + k; rafStep(); }
    expect(loginCompleteAt).toHaveLength(2);
  });
});

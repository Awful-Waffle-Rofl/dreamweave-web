// @vitest-environment happy-dom
/**
 * Pin indicator size and motion: the quest direction marker's bigger icons, label and CSS animations, and the radar pin ping maths.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  QUEST_ARROW_CLASS, QUEST_ARROW_NUDGE_MS, QUEST_ARROW_NUDGE_PX, QUEST_ARROW_PX, QUEST_DIAMOND_BOB_MS, QUEST_DIAMOND_BOB_PX,
  QUEST_DIAMOND_CLASS, QUEST_DIAMOND_PX, QUEST_DIRECTION_CSS, QUEST_LABEL_FONT_PX, QuestDirectionMarker,
} from '../packages/renderer/src/dreamweave/quests/QuestDirectionMarker.js';
import { questDirectionPlace, questDirectionTarget } from '../packages/renderer/src/dreamweave/quests/questDirectionFrame.js';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import {
  PIN_PING, PIN_SPRITE_RETAIL_PX, RadarBlipShape, blipPixels, pinPingAlpha, pinPingEnabled, pinPingPhase, pinPingScale,
  resetPinPingMotionQuery,
} from '../packages/renderer/src/ui/RadarBlips.js';

const W = 1000, H = 600;
const pin = { cellId: 0xa9b40001, x: 50, y: 50, z: 0, label: 'q', mode: 'direct' } as unknown as TrackerPin;

function show(yaw: number): QuestDirectionMarker {
  const m = new QuestDirectionMarker(document);
  const w = pinWorld(pin);
  const v = { x: w.x, y: w.y, z: w.z + 50 };
  const c = new THREE.PerspectiveCamera(90, W / H, 0.1, 2000);
  c.position.set(v.x, v.y + 1.5, v.z);
  c.rotation.y = yaw;
  c.updateMatrixWorld();
  questDirectionTarget(m, true, true, pin, v, false, 0xa9b40001);
  questDirectionPlace(m, c, W, H);
  return m;
}

describe('quest direction marker size and motion', () => {
  it('in view: a 30 px diamond that bobs, a 13 px label that stays put', () => {
    const m = show(0);
    const [diamond, arrow] = Array.from(m.element!.querySelectorAll('svg')) as unknown as SVGSVGElement[];
    expect(diamond!.getAttribute('width')).toBe('30');
    expect(diamond!.getAttribute('height')).toBe('30');
    expect(QUEST_DIAMOND_PX).toBe(30);
    expect(diamond!.getAttribute('class')).toBe(QUEST_DIAMOND_CLASS);
    expect(arrow!.getAttribute('class')).toBeNull();
    const label = Array.from(m.element!.children).find((e) => e.tagName === 'DIV') as HTMLElement;
    expect(label.style.font).toContain('13px');
    expect(QUEST_LABEL_FONT_PX).toBe(13);
    expect(label.className).toBe(''); // the label does not bob
    expect(parseFloat(label.style.top)).toBeGreaterThanOrEqual(QUEST_ARROW_PX / 2); // below the larger icon
  });

  it('edge: a 32 px arrow whose nudge is on the path INSIDE the rotated svg, so it follows the pointing direction', () => {
    const m = show(Math.PI);
    const [, arrow] = Array.from(m.element!.querySelectorAll('svg')) as unknown as SVGSVGElement[];
    expect(arrow!.getAttribute('width')).toBe('32');
    expect(arrow!.style.transform).toMatch(/^rotate\(/);
    const path = arrow!.querySelector('path')!;
    expect(path.getAttribute('class')).toBe(QUEST_ARROW_CLASS);
    expect(arrow!.getAttribute('class')).toBeNull(); // the rotated svg itself carries no animation
  });

  it('the CSS: nudge 5 px (in viewBox units) 1.2 s, bob 5 px 1.6 s, ease-in-out, reduced motion turns both off', () => {
    expect(QUEST_ARROW_NUDGE_PX).toBe(5);
    expect(QUEST_DIAMOND_BOB_PX).toBe(5);
    expect(QUEST_DIRECTION_CSS).toContain(`.${QUEST_ARROW_CLASS}{animation:dw-qd-nudge ${QUEST_ARROW_NUDGE_MS}ms ease-in-out infinite}`);
    expect(QUEST_DIRECTION_CSS).toContain(`.${QUEST_DIAMOND_CLASS}{animation:dw-qd-bob ${QUEST_DIAMOND_BOB_MS}ms ease-in-out infinite}`);
    expect(QUEST_ARROW_NUDGE_MS).toBe(1200);
    expect(QUEST_DIAMOND_BOB_MS).toBe(1600);
    expect(QUEST_DIRECTION_CSS).toContain('translateX(3.125px)'); // 5 screen px / (32 / 20)
    expect(QUEST_DIRECTION_CSS).toContain('translateY(-5px)');
    expect(QUEST_DIRECTION_CSS).toMatch(/@media \(prefers-reduced-motion: reduce\)\{[^}]*animation:none\}\}/);
  });

  it('the generated CSS is injected into the marker root', () => {
    const m = show(0);
    expect(m.element!.querySelector('style')!.textContent).toBe(QUEST_DIRECTION_CSS);
  });
});

describe('radar pin ping', () => {
  afterEach(() => { vi.unstubAllGlobals(); resetPinPingMotionQuery(); });

  it('the pin marker is far larger than an NPC dot: 11 px diamond fill, 13 px with outline, against 3', () => {
    const w = (px: ReadonlyArray<readonly [number, number]>) => Math.max(...px.map((p) => p[0])) - Math.min(...px.map((p) => p[0])) + 1;
    expect(w(blipPixels(RadarBlipShape.Pin, 6, 6))).toBe(11);
    expect(PIN_SPRITE_RETAIL_PX).toBe(13);
    expect(w(blipPixels(RadarBlipShape.Default, 6, 6))).toBe(3);
  });

  it('ping parameters: 2 s cycle, 1.5 px ring, 2.4x growth, 0.9 to 0 opacity, ease-out', () => {
    expect(PIN_PING.periodMs).toBe(2000);
    expect(PIN_PING.lineWidthCssPx).toBe(1.5);
    expect(PIN_PING.endScale).toBe(2.4);
    expect(pinPingPhase(500)).toBeCloseTo(0.25);
    expect(pinPingPhase(2500)).toBeCloseTo(0.25);
    expect(pinPingScale(0)).toBe(1);
    expect(pinPingScale(1)).toBeCloseTo(2.4);
    expect(pinPingScale(0.5)).toBeGreaterThan(1 + 1.4 * 0.5); // ease-out: past the linear midpoint
    expect(pinPingAlpha(0)).toBeCloseTo(0.9);
    expect(pinPingAlpha(1)).toBeCloseTo(0);
  });

  it('reduced motion disables the ping', () => {
    resetPinPingMotionQuery();
    expect(pinPingEnabled()).toBe(true);
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q }));
    resetPinPingMotionQuery();
    expect(pinPingEnabled()).toBe(false);
  });
});

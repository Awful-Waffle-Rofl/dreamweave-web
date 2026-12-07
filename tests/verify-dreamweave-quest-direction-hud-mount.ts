/**
 * The quest direction marker mounts INSIDE GameUI's HUD container (#game-hud), where floating panels stack, so open windows cover it;
 * and the container's own coordinate size (hudViewWidth/Height) follows the HUD scale so placement stays in viewport terms.
 */
import * as THREE from 'three';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { QuestDirectionMarker } from '../packages/renderer/src/dreamweave/quests/QuestDirectionMarker.js';
import { questDirectionTarget } from '../packages/renderer/src/dreamweave/quests/questDirectionFrame.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import type { TrackerPin } from '../packages/renderer/src/dreamweave/quests/questTracker.js';

describe('quest direction marker in the HUD container', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } }); });
  afterAll(() => { H.teardown(); });

  it('mountHudOverlay puts the marker root inside #game-hud', () => {
    const m = new QuestDirectionMarker(H.win.document, (el) => H.ui.mountHudOverlay(el));
    const pin: TrackerPin = {
      mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'x', place: '',
    };
    const cam = new THREE.PerspectiveCamera(90, 1024 / 768, 0.1, 2000);
    cam.updateMatrixWorld();
    questDirectionTarget(m, true, true, pin, { x: 0, y: 0, z: 0 }, false, 0xa9b40021);
    m.place(cam, H.ui.hudViewWidth, H.ui.hudViewHeight);
    const root = m.element!;
    expect(root).not.toBeNull();
    expect(root.closest('#game-hud')).not.toBeNull();
    expect(root.style.position).toBe('absolute');
  });
  it('survives GameUI clearing the HUD container (logout then login): re-mounts on the next place', () => {
    const m = new QuestDirectionMarker(H.win.document, (el) => H.ui.mountHudOverlay(el));
    const pin: TrackerPin = {
      mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'x', place: '',
    };
    const cam = new THREE.PerspectiveCamera(90, 1024 / 768, 0.1, 2000);
    cam.updateMatrixWorld();
    const run = (): void => {
      questDirectionTarget(m, true, true, pin, { x: 0, y: 0, z: 0 }, false, 0xa9b40021);
      m.place(cam, H.ui.hudViewWidth, H.ui.hudViewHeight);
    };
    run();
    const hud = H.win.document.getElementById('game-hud')!;
    expect(m.element!.closest('#game-hud')).toBe(hud);
    hud.innerHTML = ''; // what renderHUDSteps does on showGame
    expect(m.element!.isConnected).toBe(false);
    run();
    expect(m.element!.isConnected).toBe(true);
    expect(m.element!.closest('#game-hud')).toBe(hud);
  });
  it('hudView size is the viewport at scale 1 and larger than it below 800x600', () => {
    expect(H.ui.hudViewWidth).toBe(1024);
    expect(H.ui.hudViewHeight).toBe(768);
    expect(ZLayer.QUEST_DIRECTION).toBeLessThan(ZLayer.PANEL_BASE);
  });
});

describe('HUD view size below the 800x600 design minimum', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI({ size: { innerWidth: 640, innerHeight: 480 } }); });
  afterAll(() => { H.teardown(); });
  it('640x480 is scaled up to the 800x600 design space', () => {
    expect(H.ui.hudViewWidth).toBe(800);
    expect(H.ui.hudViewHeight).toBe(600);
  });
});

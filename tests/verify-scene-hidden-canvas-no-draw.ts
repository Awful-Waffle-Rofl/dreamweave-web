/**
 * BUG.hidden-canvas-gpu-backlog — the world canvas is `visibility: hidden`
 * through pre-play (char select / char create / the login gate). Drawing it
 * every frame there queued unpresented GPU work without backpressure; on
 * SwiftShader the backlog grew for as long as char select stayed up, and the
 * portal-space renderer's context creation at login waited it out on the main
 * thread (minutes with the streamed AC1999 world). SceneManager.render() must
 * not draw into a hidden canvas, and must draw once it is revealed.
 */
import { TestGeometry, TestMaterial, TestNode, Vec3 } from './_harness/testNode.js';
import { describe, it, expect } from 'vitest';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.js';

function fakeRenderer(visibility: string) {
  const calls: number[] = [];
  const r = {
    domElement: { style: { visibility } },
    render: () => { calls.push(1); },
  };
  return { r, calls };
}

describe('BUG.hidden-canvas-gpu-backlog — no world draw into a hidden canvas', () => {
  it('skips the draw while the canvas is hidden, but keeps world matrices current', () => {
    const sm = new SceneManager();
    const { r, calls } = fakeRenderer('hidden');
    sm.renderer = r as unknown as WorldCanvas;
    sm.worldDrawHook = (rr) => { (rr as unknown as { render(): void }).render(); }; // stands in for acgl2's hook: the only world draw
    const obj = new TestNode();
    sm.add(obj);
    obj.position.set(3, 4, 5);
    for (let i = 0; i < 10; i++) sm.render();
    expect(calls.length).toBe(0);
    // skipDraw's contract: matrices three.js would update in render() stay current.
    expect(new Vec3().setFromMatrixPosition(obj.matrixWorld).toArray()).toEqual([3, 4, 5]);
  });

  it('a drawn frame walks the scene and the camera matrices BEFORE the world hook runs, and a frame with no hook walks nothing (C13b: the walk moved out of the acgl2 frame function)', () => {
    const sm = new SceneManager();
    const { r } = fakeRenderer('visible');
    sm.renderer = r as unknown as WorldCanvas;
    const obj = new TestNode();
    sm.add(obj);
    obj.position.set(3, 4, 5);
    sm.publishCameraPose(7, 8, 9, { x: 0, y: 0, z: 0, w: 1 });
    sm.render(); // no hook installed: nothing runs
    expect(obj.matrixWorld.elements[12]).toBe(0);
    const seen: number[][] = [];
    sm.worldDrawHook = () => { seen.push([obj.matrixWorld.elements[12], sm.cameraRecord.world[12]]); };
    sm.render();
    expect(seen).toEqual([[3, 7]]);
    obj.position.set(6, 4, 5);
    sm.render();
    expect(seen[1][0]).toBe(6);
  });

  it('draws every frame once the canvas is revealed (in world)', () => {
    const sm = new SceneManager();
    const { r, calls } = fakeRenderer('hidden');
    sm.renderer = r as unknown as WorldCanvas;
    sm.worldDrawHook = (rr) => { (rr as unknown as { render(): void }).render(); }; // stands in for acgl2's hook: the only world draw
    sm.render();
    expect(calls.length).toBe(0);
    r.domElement.style.visibility = 'visible';
    sm.render();
    sm.render();
    expect(calls.length).toBe(2);
  });

  it('a canvas with no inline visibility (default) draws', () => {
    const sm = new SceneManager();
    const { r, calls } = fakeRenderer('');
    sm.renderer = r as unknown as WorldCanvas;
    sm.worldDrawHook = (rr) => { (rr as unknown as { render(): void }).render(); }; // stands in for acgl2's hook: the only world draw
    sm.render();
    expect(calls.length).toBe(1);
  });
});

describe('PERF.charselect-after-logout-renders-world — logout hides the world again', () => {
  it('enter world → draws; logout teardown → no draw behind char select; re-enter → draws', () => {
    const sm = new SceneManager();
    const { r, calls } = fakeRenderer('hidden');
    sm.renderer = r as unknown as WorldCanvas;
    sm.worldDrawHook = (rr) => { (rr as unknown as { render(): void }).render(); }; // stands in for acgl2's hook: the only world draw
    sm.add(new TestNode(new TestGeometry(), new TestMaterial()));
    sm.render();
    expect(calls.length).toBe(0); // pre-world char select

    sm.setWorldShown(true); // gameStarted
    sm.render();
    expect(calls.length).toBe(1);
    expect(r.domElement.style.visibility).toBe('visible');

    sm.setWorldShown(false); // teardownWorldState → char select, scene still populated
    for (let i = 0; i < 30; i++) sm.render();
    expect(calls.length).toBe(1);
    expect(r.domElement.style.visibility).toBe('hidden');

    sm.setWorldShown(true); // re-enter
    sm.render();
    expect(calls.length).toBe(2);
  });

  it('is a no-op without a renderer (Node / headless construction)', () => {
    const sm = new SceneManager();
    expect(() => sm.setWorldShown(false)).not.toThrow();
  });
});

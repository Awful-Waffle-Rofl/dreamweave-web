/**
 * tools/lib/furniture-clip-control.ts: the furniture clip's live positive control task. Run against a fake page:
 * one pixel outside the punch shows a shell (when shown) or the furniture (clip off) or nothing (clip on); one
 * pixel inside the punch shows the furniture either way. The task must hide only the named shells, split the
 * changed pixels by a punch-mark mask, and put every shell, layer, clear colour and scene setting back on every
 * exit path.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { CONTROL_SHELL_NAME_SOURCE, SPREAD_MAX_DELTA, SPREAD_MAX_DEPTH_PX, furnitureClipControlTask, inPunchVerdict, isControlShellName, type ClipToggle, type ControlCapture } from '../tools/lib/furniture-clip-control.js';
import { portalPunchMarkMaterial } from '../packages/renderer/src/world/PortalPunch.js';

const W = 8, H = 8;
const OUT_PX = 3, IN_PX = 5; // pixel indices (GL origin)
const DEEP_PX = 4 * W + 4; // (4, 4): the centre of the deep punch block x, y 2..6

function fakePage(opts: { throwOnGrab?: number; throwOnMask?: boolean; leakInPunch?: boolean; deep?: boolean } = {}) {
  const scene = new THREE.Scene();
  const bg = new THREE.Color(0x123456);
  scene.background = bg;
  const named = (n: string) => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); m.name = n; scene.add(m); return m; };
  const shell = named('bldginst_01000a2b');
  const shellLod = named('bldginst_01000bc3_lod1');
  const coverStatic = named('staticinst_01000f66_lod1');
  const otherStatic = named('staticinst_01000123');
  const punch = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), portalPunchMarkMaterial());
  punch.name = 'punch';
  const punchGroup = new THREE.Group();
  punchGroup.name = 'portal_punch'; // world/PortalPunch.ts
  punchGroup.add(punch);
  scene.add(punchGroup);
  // The mark material on a mesh outside a punch group is not a punch.
  const stray = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), portalPunchMarkMaterial());
  stray.name = 'stray';
  scene.add(stray);
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  let clip = true;
  let frame = new Uint8Array(W * H * 4);
  let grabs = 0;
  const clear = { color: new THREE.Color(0.1, 0.2, 0.3), alpha: 0.5 };
  const target = { name: 'gfx-target' };
  let currentTarget: unknown = target;
  const shellsShown = () => shell.visible && shellLod.visible && coverStatic.visible;
  const sm = {
    scene, camera, indoorView: null,
    render: () => {
      grabs++;
      if (opts.throwOnGrab !== undefined && grabs === opts.throwOnGrab) throw new Error('render failed');
      frame = new Uint8Array(W * H * 4);
      frame.set(shellsShown() ? [10, 10, 10, 255] : clip ? [0, 0, 0, 255] : [200, 100, 50, 255], OUT_PX * 4);
      frame.set(opts.leakInPunch && clip ? [0, 0, 0, 255] : [200, 100, 50, 255], IN_PX * 4);
      if (opts.deep) frame.set(clip ? [190, 100, 50, 255] : [200, 100, 50, 255], DEEP_PX * 4);
    },
    renderer: {
      getContext: () => ({
        drawingBufferWidth: W, drawingBufferHeight: H, RGBA: 1, UNSIGNED_BYTE: 2,
        readPixels: (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, px: Uint8Array) => { px.set(frame); },
      }),
      domElement: { toDataURL: () => 'data:image/png;base64,' },
      info: { render: { calls: 7 } },
      getClearColor: (c: THREE.Color) => c.copy(clear.color),
      getClearAlpha: () => clear.alpha,
      setClearColor: (c: THREE.Color | number, a: number) => { clear.color = new THREE.Color(c as THREE.Color); clear.alpha = a; },
      getRenderTarget: () => currentTarget,
      setRenderTarget: (t: unknown) => { currentTarget = t; },
      // The mask render: only the punch, on the spare layer, through the override material.
      render: (s: THREE.Scene, c: THREE.Camera) => {
        if (opts.throwOnMask) throw new Error('mask render failed');
        frame = new Uint8Array(W * H * 4);
        if (s.overrideMaterial && c.layers.mask === (1 << 31) && punch.layers.mask === (1 << 31) && s.background === null) {
          frame.set([255, 255, 255, 255], IN_PX * 4);
          if (opts.deep) for (let y = 2; y <= 6; y++) for (let x = 2; x <= 6; x++) frame.set([255, 255, 255, 255], (y * W + x) * 4);
        }
      },
    },
  };
  const window = {
    __ac: { sceneManager: sm },
    acDebug: { setFurnitureClip: (on: boolean) => { clip = !!on; return { on: clip }; } },
    performance: { t: 0, now(): number { return ++this.t; } },
  };
  return { window, scene, shell, shellLod, coverStatic, otherStatic, punch, camera, clear, target, isClip: () => clip, currentTarget: () => currentTarget, bg };
}

function run(page: ReturnType<typeof fakePage>, hideShells: boolean, toggle?: ClipToggle): ControlCapture {
  const math = Object.create(Math) as Math;
  const date = { now: () => 1000 };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function('window', 'Date', 'Math', `return ${furnitureClipControlTask({ hideShells, toggle })}`)(page.window, date, math);
}

function expectRestored(p: ReturnType<typeof fakePage>): void {
  expect([p.shell.visible, p.shellLod.visible, p.coverStatic.visible, p.otherStatic.visible]).toEqual([true, true, true, true]);
  expect(p.isClip()).toBe(true);
  expect(p.camera.layers.mask).toBe(1);
  expect(p.punch.layers.mask).toBe(1);
  expect(p.scene.overrideMaterial).toBeNull();
  expect(p.scene.background).toBe(p.bg);
  expect(p.clear.color.getHex()).toBe(new THREE.Color(0.1, 0.2, 0.3).getHex());
  expect(p.clear.alpha).toBe(0.5);
  expect(p.currentTarget()).toBe(p.target);
}

describe('furniture clip positive control', () => {
  it('the shell names: building shell pools at any LOD and the three covering statics, nothing else', () => {
    expect(isControlShellName('bldginst_01000a2b')).toBe(true);
    expect(isControlShellName('bldginst_01000f69_lod1')).toBe(true);
    expect(isControlShellName('staticinst_010005ea_lod2')).toBe(true);
    expect(isControlShellName('staticinst_01000123')).toBe(false);
    expect(isControlShellName('envfurninst_01000c13')).toBe(false);
    expect(isControlShellName('terrainpool')).toBe(false);
    expect(new RegExp(CONTROL_SHELL_NAME_SOURCE).test('bldginst_01000a2b_extra')).toBe(false);
  });

  it('HIDE_SHELLS: exposed furniture changes pixels only outside the punch; everything is put back', () => {
    const p = fakePage();
    const r = run(p, true);
    expect(r.shellsHidden).toBe(3);
    expect([r.diff, r.diffOutPunch, r.diffInPunch]).toEqual([1, 1, 0]);
    expect([r.punchMarks, r.punchMaskPixels]).toEqual([1, 1]);
    expect(r.inPunch).toEqual([]);
    expect(r.sameModeRepeatDiff).toBe(0);
    expectRestored(p);
  });

  it('a clip that also removed furniture inside the punch is counted there (the check the live run reports)', () => {
    const p = fakePage({ leakInPunch: true });
    const r = run(p, true);
    expect([r.diff, r.diffOutPunch, r.diffInPunch]).toEqual([2, 1, 1]);
    // The in-punch pixel (5, 0): on the mask edge (depth 1), 2 px from the changed outside pixel (3, 0).
    expect(r.inPunch).toEqual([{ x: 5, y: 0, d: 200, edge: 1, near: 2 }]);
    expect(r.inPunchBeyondEdge).toEqual({ 1: 0, 2: 0, 4: 0, 8: 0, 16: 0, 32: 0 });
    expectRestored(p);
  });

  it('a change deep inside the punch reports its depth in the mask and its distance to the outside change', () => {
    const p = fakePage({ deep: true });
    const r = run(p, true);
    expect(r.diffInPunch).toBe(1);
    // (4, 4): 3 px from the nearest unmasked pixel (x or y = 1), 4 px from the outside change at (3, 0).
    expect(r.inPunch).toEqual([{ x: 4, y: 4, d: 10, edge: 3, near: 4 }]);
    expect(r.inPunchMax).toEqual({ d: 10, edge: 3, near: 4, noNear: 0 });
    expect(inPunchVerdict(r).ok).toBe(false); // delta 10 > 2
    expect(r.inPunchBeyondEdge).toEqual({ 1: 1, 2: 1, 4: 0, 8: 0, 16: 0, 32: 0 });
    expectRestored(p);
  });

  it('an in-punch change with nothing changed outside: near none (-1), and the verdict fails it', () => {
    const p = fakePage({ leakInPunch: true });
    const r = run(p, false); // the shell covers the outside pixel: only the in-punch pixel changes
    expect([r.diffOutPunch, r.diffInPunch]).toEqual([0, 1]);
    expect(r.inPunch).toEqual([{ x: 5, y: 0, d: 200, edge: 1, near: -1 }]);
    expect(r.inPunchMax).toEqual({ d: 200, edge: 1, near: 0, noNear: 1 });
    expect(inPunchVerdict(r).why.join(' ')).toMatch(/no outside change/);
    expectRestored(p);
  });

  it('the verdict: shallow small in-punch changes next to an outside change pass as spread; deep, large or orphan ones fail', () => {
    const none = { 1: 0, 2: 0, 4: 0, 8: 0, 16: 0, 32: 0 };
    const spread = { diffInPunch: 55, inPunchBeyondEdge: { ...none, 1: 40, 2: 20, 4: 6 }, inPunchMax: { d: SPREAD_MAX_DELTA, edge: SPREAD_MAX_DEPTH_PX, near: 6, noNear: 0 } };
    expect(inPunchVerdict(spread)).toEqual({ ok: true, why: [] });
    expect(inPunchVerdict({ ...spread, diffInPunch: 0 }).ok).toBe(true);
    expect(inPunchVerdict({ ...spread, inPunchBeyondEdge: { ...spread.inPunchBeyondEdge, 8: 1 } }).ok).toBe(false);
    expect(inPunchVerdict({ ...spread, inPunchMax: { ...spread.inPunchMax, d: SPREAD_MAX_DELTA + 1 } }).ok).toBe(false);
    expect(inPunchVerdict({ ...spread, inPunchMax: { ...spread.inPunchMax, noNear: 1 } }).ok).toBe(false);
  });

  it('toggle setObjectClip (CLIP=object): flips the server-object clip, never the furniture clip, and puts it back on', () => {
    const p = fakePage();
    const flip = p.window.acDebug.setFurnitureClip;
    let furnitureCalls = 0;
    (p.window.acDebug as Record<string, unknown>) = { setObjectClip: flip, setFurnitureClip: () => { furnitureCalls++; return { on: true }; } };
    const r = run(p, true, 'setObjectClip');
    expect([r.diff, r.diffOutPunch, r.diffInPunch]).toEqual([1, 1, 0]);
    expect(furnitureCalls).toBe(0);
    expectRestored(p);
    expect(() => furnitureClipControlTask({ hideShells: true, toggle: 'setNothing' as ClipToggle })).toThrow();
  });

  it('shells kept: the shell covers the furniture and the clip changes nothing', () => {
    const p = fakePage();
    const r = run(p, false);
    expect([r.shellsHidden, r.diff]).toEqual([0, 0]);
    expectRestored(p);
  });

  it('a render that throws mid-capture: the shells are shown again and the clip is back on', () => {
    const p = fakePage({ throwOnGrab: 4 });
    expect(() => run(p, true)).toThrow('render failed');
    expectRestored(p);
  });

  it('a mask render that throws: layers, override, background, clear colour, target and shells are all put back', () => {
    const p = fakePage({ throwOnMask: true });
    expect(() => run(p, true)).toThrow('mask render failed');
    expectRestored(p);
  });
});

/**
 * The portal tunnel's cover and the frame-skip it drives, plus CompileTrace (re-homed from verify-perf4-renderer-warmup and
 * verify-perf-firefox-cover-compile-stall when the three warm was deleted in C0w; their subjects are GameUI / SceneManager / CompileTrace, not the warm).
 * `GameUI.portalSpaceCovering` and `worldHiddenByPortalSpace` also govern the arrival gate's tick, and the tunnel covers from BeginTeleportAnimation,
 * not from the overlay's mount (the 2.9 s frame in the GameUI comment).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { createStubRenderer } from './_harness/stubGl.js';

/** One program link on the reporter's GPU, roughly: 2722 ms / 17 programs. */
const LINK_MS = 160;
const FRAME_MS = 16;
const POINT_LIGHTS = 6;

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

/**
 * A small world: pinned point lights + sun + ambient + fog, and many meshes
 * over a dozen material kinds (shared materials, material arrays, an
 * instanced mesh, points, a sprite, a transparent double-sided material, a
 * hidden degrade level), so several distinct programs and many repeats.
 */
function buildWorld() {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x808080, 10, 500);
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(10, 2, 10);
  camera.updateMatrixWorld(true);
  for (let i = 0; i < POINT_LIGHTS; i++) {
    const l = new THREE.PointLight(0xffffff, i === 0 ? 1 : 0, 10, 1);
    l.position.set(i, 1, 0);
    scene.add(l);
  }
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const shared = {
    lambertMap: new THREE.MeshLambertMaterial({ map: tex() }),
    lambert: new THREE.MeshLambertMaterial({ color: 0x884422 }),
    basicMap: new THREE.MeshBasicMaterial({ map: tex() }),
    basic: new THREE.MeshBasicMaterial({ color: 0x00ff00 }),
    phong: new THREE.MeshPhongMaterial({ map: tex() }),
    standard: new THREE.MeshStandardMaterial({ roughness: 0.5 }),
    alphaTest: new THREE.MeshLambertMaterial({ map: tex(), alphaTest: 0.5 }),
    glass: new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.5, side: THREE.DoubleSide }),
    shader: new THREE.ShaderMaterial({
      uniforms: { u: { value: tex() } },
      vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'uniform sampler2D u; void main() { gl_FragColor = texture2D(u, vec2(0.5)); }',
    }),
  };
  const box = new THREE.BoxGeometry();
  const block = new THREE.Group();
  scene.add(block);
  const kinds = Object.values(shared);
  for (let i = 0; i < 300; i++) {
    // Each material repeats many times, as a landblock's objects share a few hundred materials.
    const m = new THREE.Mesh(box, kinds[i % kinds.length]);
    m.position.set(i % 20, 0, Math.floor(i / 20));
    block.add(m);
  }
  // Equal parameters, different material objects: three shares their program.
  for (let i = 0; i < 20; i++) block.add(new THREE.Mesh(box, new THREE.MeshLambertMaterial({ map: tex() })));
  block.add(new THREE.Mesh(box, [shared.lambert, shared.basicMap]));
  const inst = new THREE.InstancedMesh(box, shared.lambertMap, 4);
  block.add(inst);
  block.add(new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3)),
    new THREE.PointsMaterial({ size: 2 })));
  block.add(new THREE.Sprite(new THREE.SpriteMaterial({ map: tex() })));
  const degraded = new THREE.Mesh(box, new THREE.MeshLambertMaterial({ emissive: 0x111111 }));
  degraded.visible = false; // a degrade level not drawn yet: its program is still warmed
  block.add(degraded);
  scene.updateMatrixWorld(true);
  return { scene, camera, block };
}

/**
 * The live programs' cache keys. A ShaderMaterial's key starts with its two
 * shader-stage ids, numbered per renderer in first-seen order, so those are
 * normalised; everything else (light counts, fog, instancing, side, maps) is
 * compared as three.js keys it.
 */

describe('PERF.4 GameUI.portalSpaceCovering tracks the opaque portal-space overlay (happy-dom, real GameUI)', () => {
  const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any;
  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    installDomGlobals(domWindow, DOM_GLOBALS, {});
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });

  it('true while the tunnel covers the world: from the first teleport tick until teardown', () => {
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    expect(ui.portalSpaceCovering).toBe(false);
    ui.playUISound = () => {};
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000); // UseTime: the tunnel appears
    expect(ui.portalSpaceCovering).toBe(true);
    ui.hidePortalSpace();
    expect(ui.portalSpaceCovering).toBe(false);
  });

  it('worldHiddenByPortalSpace is retail SmartBox::hidden: from the tunnel showing until its fade-out, which draws again under the cover', async () => {
    const { TeleportAnimState } = await import('../packages/renderer/src/effects/PortalSpaceModel.js');
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    ui.playUISound = () => {};
    let t = 100;
    ui.portalClock = () => t;
    expect(ui.worldHiddenByPortalSpace).toBe(false); // character select / in world: drawn
    ui.showPortalSpace();
    ui.teleportTick(t);
    expect(ui.worldHiddenByPortalSpace).toBe(true); // SmartBox::Hide — the gate holds in here
    t += 5; ui.teleportTick(t);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(ui.worldHiddenByPortalSpace).toBe(true);
    ui.endPortalSpace();
    const seen: Array<[number, boolean, boolean]> = [];
    for (let i = 0; i < 400 && ui.portalSpaceState !== TeleportAnimState.Off; i++) {
      t += 0.02;
      ui.teleportTick(t);
      seen.push([ui.portalSpaceState, ui.portalSpaceCovering, ui.worldHiddenByPortalSpace]);
    }
    // The tunnel's fade-out draws the world under the still-opaque cover (a current frame at unmount)...
    expect(seen.some(([st, cov, hid]) => st === TeleportAnimState.TunnelFadeOut && cov && !hid)).toBe(true);
    // ...hidden through the rest of the tunnel, and drawn once the world fades back in.
    for (const [st, cov, hid] of seen) {
      if (st === TeleportAnimState.Tunnel || st === TeleportAnimState.TunnelContinue) expect(hid).toBe(true);
      if (!cov) expect(hid).toBe(false);
    }
    expect(seen.some(([st]) => st === TeleportAnimState.WorldFadeIn)).toBe(true);
    ui.hidePortalSpace();
    expect(ui.worldHiddenByPortalSpace).toBe(false);
  });
});

describe('SceneManager.skipDraw — a hidden-world frame keeps world matrices current without drawing', () => {
  it('updates the scene graph\'s world matrices (what render() would) and needs no renderer', async () => {
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = Object.create(SceneManager.prototype) as InstanceType<typeof SceneManager>;
    Object.assign(sm, { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), renderer: null });
    const parent = new THREE.Group();
    parent.position.set(10, 0, 0);
    const child = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    child.position.set(0, 5, 0);
    parent.add(child);
    sm.scene.add(parent);
    sm.camera.position.set(1, 2, 3);
    sm.skipDraw();
    expect(new THREE.Vector3().setFromMatrixPosition(child.matrixWorld).toArray()).toEqual([10, 5, 0]);
    expect(new THREE.Vector3().setFromMatrixPosition(sm.camera.matrixWorld).toArray()).toEqual([1, 2, 3]);
  });
});

/**
 * The root cause the live probe found (measure-perf --gpu --program-keys, M3
 * Max, Holtburg): three.js keys every lit program on numPointLights, and the
 * DatLightBudget total followed cell visibility, so a camera turn cycled the
 * scene through 0/8/9/16/17/24/32/33/40/41 point lights and recompiled every
 * visible material at each count (156 new programs, 4 frames over 100 ms),
 * prewarmed or not. fixedLightCount pins the total three.js sees.
 */

describe('CompileTrace (window.__ac.compileTrace) names the frame that linked which programs', () => {
  it('keeps long frames and frames that created programs, with the programs (shader name + key hash) and the cover state', async () => {
    const { CompileTrace } = await import('../packages/renderer/src/telemetry/MainThreadCost.js');
    const trace = new CompileTrace(250, 3);
    // C13b deleted ProgramCreationCounter (nothing counts three's program list on the world canvas any more): this test counts the renderer's new programs itself.
    const counter = { created: 0 };
    const { renderer } = createStubRenderer(64, 64);
    const seen = new Set<unknown>();
    const countNew = () => { for (const p of renderer.info.programs ?? []) if (!seen.has(p)) { seen.add(p); counter.created++; trace.noteProgram(p); } };
    const w = buildWorld();
    const frame = (draw: boolean, workMs: number) => {
      trace.frameBegin();
      if (draw) { renderer.render(w.scene, w.camera); countNew(); }
      trace.frameEnd({ at: 0, workMs, warmupMs: 0, renderMs: workMs, covered: true, worldHidden: false, tunnelState: 5, warm: 'idle' });
    };
    frame(false, 5); // short, no programs: not kept
    expect(trace.frames).toEqual([]);
    frame(true, 3300); // the fade-out's first world draw
    expect(trace.frames.length).toBe(1);
    const f = trace.frames[0];
    expect(f.programs.length).toBe(counter.created);
    expect(f.programs.length).toBeGreaterThanOrEqual(8);
    for (const p of f.programs) expect(p).toMatch(/^[A-Za-z]+:[0-9a-f]{8}$/);
    // Named by material class (three's shaderType), not the usually empty material name.
    expect(f.programs.some(p => p.startsWith('MeshLambertMaterial:'))).toBe(true);
    expect(f.programs.some(p => p.startsWith('ShaderMaterial:'))).toBe(true);
    expect(f.tunnelState).toBe(5);
    // A program created outside frameStep is marked, and lands in the next kept frame.
    trace.noteProgram({ name: 'MeshLambertMaterial', cacheKey: 'k' });
    frame(false, 1);
    expect(trace.frames.at(-1)!.programs).toEqual([expect.stringMatching(/^~MeshLambertMaterial:/)]);
    for (let i = 0; i < 5; i++) frame(false, 400 + i);
    expect(trace.frames.length).toBe(3); // bounded
    expect(trace.longest(1)[0].workMs).toBe(404);
  });
});

describe('the tunnel covers from BeginTeleportAnimation, not from the overlay\'s mount (happy-dom, real GameUI)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());

  it('show + end back to back (startGame\'s own tunnel): covered and the world hidden before the teleport loop has run once', () => {
    const ui = H.ui;
    expect(ui.portalSpaceCovering).toBe(false);
    expect(ui.worldHiddenByPortalSpace).toBe(false);
    ui.showPortalSpace();
    expect(ui.portalSpaceCovering).toBe(true); // TAS_TUNNEL: SmartBox::Hide at Begin
    expect(ui.worldHiddenByPortalSpace).toBe(true);
    ui.endPortalSpace();
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelContinue);
    expect(ui.portalSpaceCovering).toBe(true);
    expect(ui.worldHiddenByPortalSpace).toBe(true);
    // The loop's pass mounts the overlay; nothing changes for the world.
    const t0 = performance.now() / 1000;
    ui.teleportTick(t0);
    expect(ui.portalSpaceCovering).toBe(true);
    // ...and the usual exit: drawn in the fade-out under the cover, uncovered once torn down.
    ui.teleportTick(t0 + 6);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeOut);
    expect(ui.worldHiddenByPortalSpace).toBe(false);
    expect(ui.portalSpaceCovering).toBe(true);
    ui.teleportTick(t0 + 7.1);
    expect(ui.portalSpaceCovering).toBe(false);
    ui.hidePortalSpace();
    expect(ui.portalSpaceCovering).toBe(false);
  });

  it('a logoff\'s world fade-out still shows the world until the tunnel fades in', () => {
    const ui = H.ui;
    ui.noteLogOffRequested(false);
    expect(ui.pollLogOffRequest(performance.now() / 1000 + 10)).toBe(true);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.WorldFadeOut);
    expect(ui.portalSpaceCovering).toBe(false);
    expect(ui.worldHiddenByPortalSpace).toBe(false);
    ui.hidePortalSpace();
  });
});

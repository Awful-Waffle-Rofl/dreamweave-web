/**
 * DreamWeave perf (renderer warm-up split, step W0): a debug-only census of what the covered warm actually does, so the
 * later steps (W1 sliced cover warm, W2 pre-world warm) are scoped from measurements instead of estimates.
 *
 * It is OFF unless `?warmcensus=1` (a dev server or URL-overrides build; `warmCensusOn` in perfSwitch.ts), installs from ONE guarded line in
 * main.ts, and changes no pixel and no program: it only wraps `renderer.initTexture`, `compile`, `compileAsync` and `render`
 * on the one renderer instance to time and count, then calls the original. `window.__ac.warmCensus` holds the readings.
 *
 * What it records
 *  - Texture uploads (a real upload: `texture.version > 0 && properties.__version !== version`, three's own test), timed around
 *    `initTexture`, with a byte estimate (`textureBytes`). Each is bucketed by WHEN it happened - `pre` (before the world was
 *    ever covered), `covered` (the tunnel on screen), `visible` (after the first uncover) - and, for the covered bucket, by
 *    whether the texture EXISTED BEFORE the tunnel (`preexisting`: region and terrain textures built at world init) or is
 *    `new` (made after it began). Existence is by `Texture.id`, which three hands out in creation order. Two probes are taken:
 *    at the first frame the portal covers the world (`textureIdAtCover`, 28-170 ms after startGame in the first live runs) and at
 *    the first observation of the world having started (`textureIdAtWorld`, `deps.worldStarted`). main.ts passes `worldStarted` as
 *    "the enter-world request was made (frontDoorHandoff enterAt) or gameStarted": door path: probe at onEnterWorld; URL path (no Play,
 *    so no enterAt): after startGame's synchronous work, so startGame's own textures count as pre-existing there. The world-time split
 *    is the one a pre-world warm can address; the cover-time split counts what startGame's own synchronous work made as pre-existing.
 *  - Programs created, bucketed pre / covered / visible by the covered state when the call began, and by ORIGIN of the object
 *    that owns the material (`originOf`): terrain, sky, marker, landblock, server, other. A program no scene material points at
 *    (a faded variant, a paper-doll draw) is `other`.
 *  - R1 (design section 11): sky and quest-marker programs compiled before Enhanced Graphics installed and compiled AGAIN after
 *    it (same material, a different program key). `r1.confirmed` is that, per material.
 *
 * Programs are found per wrapped call and attributed by walking the scene AND the call's root (a warm batch root holds objects the
 * scene does not): a program no walked material points at is `other`.
 *
 * Cost: a program scan per wrapped call (a few hundred entries) and one scene walk when new programs appear. It runs only with the
 * switch on, so no default run pays it.
 */
import * as THREE from 'three';
export type ProgramOrigin = 'terrain' | 'sky' | 'marker' | 'landblock' | 'server' | 'other';
export const PROGRAM_ORIGINS: readonly ProgramOrigin[] = ['terrain', 'sky', 'marker', 'landblock', 'server', 'other'];
export type CensusPhase = 'pre' | 'covered' | 'visible';

/** userData key a server object's root carries (ObjectTranslucency PHYSICS_STATE_KEY); the same literal WarmupTimeline.ts uses. */
const SERVER_OBJECT_KEY = 'acPhysicsState';
/** Names the terrain pools give their meshes (BaseTerrainPool.ts BASE_TERRAIN_POOL_NAME, OverlayMergePool.ts). */
const TERRAIN_NAMES = new Set(['terrainpool', 'blendmerge', 'roadmerge']);

export interface OriginRoots { sky: THREE.Object3D | null; marker: THREE.Object3D | null }

/**
 * Which part of the game owns this object (pure; the tests call it). Walks up the parents: the sky root and the marker root
 * (or a name starting `quest-marker`) first, a server object's root, the terrain pools and per-block terrain meshes
 * (`userData.terrainLod`), else `landblock` for anything else that hangs in the scene.
 */
export function originOf(obj: THREE.Object3D, roots: OriginRoots): ProgramOrigin {
  for (let q: THREE.Object3D | null = obj; q; q = q.parent) {
    if (roots.sky && q === roots.sky) return 'sky';
    if (roots.marker && q === roots.marker) return 'marker';
    if (typeof q.name === 'string' && q.name.startsWith('quest-marker')) return 'marker';
    if (q.userData?.[SERVER_OBJECT_KEY] !== undefined) return 'server';
    if (TERRAIN_NAMES.has(q.name) || q.userData?.terrainLod !== undefined) return 'terrain';
  }
  const mat = (obj as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
  const first = Array.isArray(mat) ? mat[0] : mat;
  if (first?.userData?.sharedOverlayMaterial) return 'terrain';
  return 'landblock';
}

/**
 * A texture's uploaded size estimate in bytes: the mip levels of a compressed or data texture (their own byte lengths), else
 * width x height x 4 (an image the browser decodes to RGBA), with a third more when three builds the mip chain.
 */
export function textureBytes(t: THREE.Texture): number {
  const mips = (t as THREE.Texture & { mipmaps?: Array<{ data?: { byteLength?: number }; width?: number; height?: number }> }).mipmaps;
  if (Array.isArray(mips) && mips.length > 0) {
    let n = 0;
    for (const m of mips) n += m.data?.byteLength ?? (m.width ?? 0) * (m.height ?? 0) * 4;
    return n;
  }
  const img = t.image as { data?: { byteLength?: number }; width?: number; height?: number } | null | undefined;
  if (!img) return 0;
  const base = img.data?.byteLength ?? (img.width ?? 0) * (img.height ?? 0) * 4;
  return t.generateMipmaps ? Math.round(base * 4 / 3) : base;
}

export interface CensusProgram { id?: number; name?: string; cacheKey?: string }

/** The slice of WebGLRenderer the census wraps (a test passes a fake that is shaped like it). */
export interface CensusRenderer {
  initTexture(texture: THREE.Texture): void;
  compile(...args: unknown[]): unknown;
  compileAsync(...args: unknown[]): unknown;
  render(...args: unknown[]): unknown;
  readonly info: { programs: ReadonlyArray<CensusProgram> | null };
  readonly properties: { get(object: unknown): { __version?: number; currentProgram?: unknown } };
}

export interface WarmCensusDeps {
  renderer: CensusRenderer;
  scene: THREE.Object3D;
  /** gameUI.portalSpaceCovering: the same cover signal the renderer warm-up uses. */
  covered: () => boolean;
  /** True once startGame has run (main.ts gameStarted): the world-time texture probe is taken at its first observation. Absent = no world probe. */
  worldStarted?: () => boolean;
  skyRoot: () => THREE.Object3D | null;
  markerRoot: () => THREE.Object3D | null;
  /** True once Enhanced Graphics is installed (window.__ac.gfxDebug is set at the end of installEnhancedGraphics). */
  gfxInstalled: () => boolean;
  /**
   * Where `warmCensus` is published: debugBag. main.ts replaces window.__ac with a fresh object after login, so the property
   * is published again on every frame it is found missing.
   */
  bag?: () => Record<string, unknown>;
  now?: () => number;
  /** A frame poll for the cover edge (default requestAnimationFrame); a test passes its own or none. */
  frames?: { request(cb: () => void): unknown } | null;
}

interface UploadBucket { n: number; ms: number; bytes: number }
const newUpload = (): UploadBucket => ({ n: 0, ms: 0, bytes: 0 });
const round = (n: number): number => Math.round(n * 100) / 100;
const originCounts = (): Record<ProgramOrigin, number> => ({ terrain: 0, sky: 0, marker: 0, landblock: 0, server: 0, other: 0 });

export interface WarmCensusReadings {
  /** performance.now() when the world was first seen covered / first seen uncovered after that; null until then. */
  coverStartedAt: number | null;
  uncoverAt: number | null;
  /** The texture id probe taken at the first covered observation: ids at or below it existed before the tunnel. */
  textureIdAtCover: number | null;
  /** The same probe taken when the world was first seen started (deps.worldStarted); null until then or without the dep. */
  textureIdAtWorld: number | null;
  /** coveredPreexisting / coveredNew split at the cover-time probe; the ...AtWorld pair splits the same uploads at the world-time probe. */
  uploads: { pre: UploadBucket; coveredPreexisting: UploadBucket; coveredNew: UploadBucket; coveredPreexistingAtWorld: UploadBucket; coveredNewAtWorld: UploadBucket; visible: UploadBucket };
  programs: { pre: number; covered: number; visible: number; byOriginCovered: Record<ProgramOrigin, number>; byOriginVisible: Record<ProgramOrigin, number>; byOriginPre: Record<ProgramOrigin, number> };
  r1: { skyMarkerBeforeGfx: number; skyMarkerAfterGfx: number; materialsCompiledTwice: number; confirmed: boolean; gfxInstalledAt: number | null };
  /** Programs created, with their owning origin (the last 200: the audit trail behind the counts). */
  trail: Array<{ t: number; phase: CensusPhase; origin: ProgramOrigin; name: string; gfx: boolean; via: string }>;
}

export interface WarmCensus { readonly readings: WarmCensusReadings; uninstall(): void }

/** Install the census (call once, before the first frame). Idempotent per renderer: a second call returns the first. */
export function installWarmCensus(deps: WarmCensusDeps): WarmCensus {
  const r = deps.renderer;
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const reading: WarmCensusReadings = {
    coverStartedAt: null, uncoverAt: null, textureIdAtCover: null, textureIdAtWorld: null,
    uploads: { pre: newUpload(), coveredPreexisting: newUpload(), coveredNew: newUpload(), coveredPreexistingAtWorld: newUpload(), coveredNewAtWorld: newUpload(), visible: newUpload() },
    programs: { pre: 0, covered: 0, visible: 0, byOriginCovered: originCounts(), byOriginVisible: originCounts(), byOriginPre: originCounts() },
    r1: { skyMarkerBeforeGfx: 0, skyMarkerAfterGfx: 0, materialsCompiledTwice: 0, confirmed: false, gfxInstalledAt: null },
    trail: [],
  };
  const known = new Set<CensusProgram>();
  for (const p of r.info.programs ?? []) known.add(p);
  /** material uuid -> program keys seen for it while it belonged to the sky or the marker, with the gfx flag at the time. */
  const skyMarkerSeen = new Map<string, Array<{ key: string; gfx: boolean }>>();
  const bytesCounted = new WeakMap<object, number>(); // Source -> the Source.version whose bytes were counted
  let everCovered = false;
  let phaseNow: CensusPhase = 'pre';

  const refreshPhase = (): CensusPhase => {
    if (reading.textureIdAtWorld === null && deps.worldStarted?.()) reading.textureIdAtWorld = new THREE.Texture().id;
    const c = deps.covered();
    if (c) {
      if (!everCovered) {
        everCovered = true;
        reading.coverStartedAt = now();
        reading.textureIdAtCover = new THREE.Texture().id;
      }
      phaseNow = 'covered';
    } else if (everCovered) {
      if (reading.uncoverAt === null) reading.uncoverAt = now();
      phaseNow = 'visible';
    } else phaseNow = 'pre';
    if (reading.r1.gfxInstalledAt === null && deps.gfxInstalled()) reading.r1.gfxInstalledAt = now();
    return phaseNow;
  };

  /** New programs since the last scan, each with the first scene material that points at it. */
  const scanNew = (via: string, phase: CensusPhase, root: THREE.Object3D | null): void => {
    const programs = r.info.programs;
    if (!programs) return;
    let fresh: CensusProgram[] | null = null;
    for (const p of programs) if (!known.has(p)) { (fresh ??= []).push(p); known.add(p); }
    if (!fresh) return;
    const roots: OriginRoots = { sky: deps.skyRoot(), marker: deps.markerRoot() };
    const byProgram = new Map<unknown, { origin: ProgramOrigin; uuid: string }>();
    const walk = (o: THREE.Object3D): void => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        const cp = r.properties.get(m).currentProgram;
        if (cp && !byProgram.has(cp)) byProgram.set(cp, { origin: originOf(o, roots), uuid: m.uuid });
      }
    };
    deps.scene.traverse(walk);
    if (root && root !== deps.scene) root.traverse(walk); // a warm batch root lists objects the scene walk may not reach

    const gfx = deps.gfxInstalled();
    for (const p of fresh) {
      const hit = byProgram.get(p);
      const origin: ProgramOrigin = hit ? hit.origin : 'other';
      if (phase === 'pre') { reading.programs.pre++; reading.programs.byOriginPre[origin]++; }
      else if (phase === 'covered') { reading.programs.covered++; reading.programs.byOriginCovered[origin]++; }
      else { reading.programs.visible++; reading.programs.byOriginVisible[origin]++; }
      if (hit && (origin === 'sky' || origin === 'marker')) {
        if (gfx) reading.r1.skyMarkerAfterGfx++; else reading.r1.skyMarkerBeforeGfx++;
        const list = skyMarkerSeen.get(hit.uuid) ?? [];
        list.push({ key: String(p.cacheKey ?? p.id ?? ''), gfx });
        skyMarkerSeen.set(hit.uuid, list);
      }
      reading.trail.push({ t: round(now()), phase, origin, name: String(p.name ?? ''), gfx, via });
      if (reading.trail.length > 200) reading.trail.shift();
    }
    let twice = 0;
    for (const list of skyMarkerSeen.values()) {
      if (list.some((e) => !e.gfx) && list.some((e) => e.gfx && list.some((x) => !x.gfx && x.key !== e.key))) twice++;
    }
    reading.r1.materialsCompiledTwice = twice;
    reading.r1.confirmed = twice > 0;
  };

  const wrapped: Array<[keyof CensusRenderer, unknown]> = [];
  const wrap = (name: 'compile' | 'compileAsync' | 'render'): void => {
    const orig = r[name] as (...a: unknown[]) => unknown;
    wrapped.push([name, orig]);
    (r as unknown as Record<string, unknown>)[name] = function (this: unknown, ...a: unknown[]): unknown {
      const phase = refreshPhase();
      const root = a[0] instanceof THREE.Object3D ? a[0] : null;
      try { return orig.apply(this === undefined ? r : this, a); } finally { scanNew(name, phase, root); }
    };
  };
  wrap('compile'); wrap('compileAsync'); wrap('render');

  const origInit = r.initTexture;
  wrapped.push(['initTexture', origInit]);
  r.initTexture = function (this: unknown, texture: THREE.Texture): void {
    const phase = refreshPhase();
    const props = r.properties.get(texture);
    const image = texture.image as { complete?: boolean } | null | undefined;
    // three uploads only a texture with data, a finished image and a version it has not uploaded (WebGLTextures.setTexture2D).
    const uploads = texture.version > 0 && props.__version !== texture.version && texture.image != null && image?.complete !== false;
    const t0 = now();
    try { origInit.call(this === undefined ? r : this, texture); } finally {
      if (uploads) {
        const ms = now() - t0;
        // A Source shared by several textures is one image in memory: its bytes count once (n and ms still count each upload).
        const src = (texture as THREE.Texture & { source?: object }).source;
        const srcVersion = (src as { version?: number } | undefined)?.version ?? 0;
        const firstOfSource = !src || bytesCounted.get(src) !== srcVersion; // replaced data (a new Source.version) counts again
        if (src) bytesCounted.set(src, srcVersion);
        const bytes = firstOfSource ? textureBytes(texture) : 0;
        const add = (b: UploadBucket): void => { b.n++; b.ms = round(b.ms + ms); b.bytes += bytes; };
        if (phase === 'pre') add(reading.uploads.pre);
        else if (phase === 'visible') add(reading.uploads.visible);
        else {
          add(texture.id <= (reading.textureIdAtCover ?? -1) ? reading.uploads.coveredPreexisting : reading.uploads.coveredNew);
          if (reading.textureIdAtWorld !== null) add(texture.id <= reading.textureIdAtWorld ? reading.uploads.coveredPreexistingAtWorld : reading.uploads.coveredNewAtWorld);
        }
      }
    }
  };

  // The cover edge is polled once a frame, so the texture-id probe is taken at the tunnel's first frame rather than at the first
  // wrapped call (the warm starts a QUIET_MS later, and textures made in between would read as pre-existing).
  const frames = deps.frames === undefined ? (typeof requestAnimationFrame === 'function' ? { request: (cb: () => void) => requestAnimationFrame(cb) } : null) : deps.frames;
  let stopped = false;
  const census: WarmCensus = {
    get readings() { refreshPhase(); return reading; },
    uninstall() {
      stopped = true;
      for (const [name, orig] of wrapped) (r as unknown as Record<string, unknown>)[name] = orig;
    },
  };
  const publish = (): void => {
    const bag = deps.bag?.();
    if (bag && !Object.hasOwn(bag, 'warmCensus')) {
      Object.defineProperty(bag, 'warmCensus', { get: () => JSON.parse(JSON.stringify(census.readings)), configurable: true, enumerable: true });
    }
  };
  const poll = (): void => { if (stopped) return; refreshPhase(); publish(); frames?.request(poll); };
  publish();
  frames?.request(poll);
  return census;
}

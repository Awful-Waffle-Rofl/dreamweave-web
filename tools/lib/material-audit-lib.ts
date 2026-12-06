/**
 * Material audit: which of the materials a frame draws are duplicates that could be one material.
 *
 * Why: three.js refreshes a material's uniforms whenever `material.id` differs from the previous draw's (WebGLRenderer.setProgram, the
 * `_currentMaterialId` test), so two distinct materials that would set identical program state and identical uniforms cost a full
 * uniform upload each time the draw order alternates between them. The census counter build (branch perf/three-overhead-census, not on main when this was written) counted
 * ~597 distinct materials and ~685 per-draw material refreshes in the town. This library says how many of those materials are the same
 * thing twice, which code made them, and how many refreshes sharing would remove.
 *
 * Two halves, like tools/lib/scene-census.ts:
 *  - page-side JavaScript kept as SOURCE STRINGS (SHARE_KEY_SRC, AUDIT_CAPTURE_SRC), so the game page runs exactly the code the tests
 *    run against a real three.js scene (tests/verify-material-audit.ts evaluates them with `new Function`);
 *  - Node-side pure analysis (analyzeAudit, formatAuditSummary) over the record the page returns.
 *
 * The share key is everything three uses to pick the program and to fill the uniforms: every own field of the material (type, side,
 * transparent, blending, depth flags, alphaTest, colour, opacity, defines, polygonOffset ...), its customProgramCacheKey() string,
 * whether it carries onBeforeCompile, every texture slot, and the uniform values three actually holds for it
 * (`renderer.properties.get(material).uniforms`, which includes the uniforms a patch adds, such as the retail-lighting ones).
 * Excluded: id, uuid, name, userData, version (identity and bookkeeping), and the scene-wide light and fog uniforms (the same object for
 * every material in a frame). Textures are keyed three ways, each a superset-merge of the one before:
 *   strict - the Texture object (uuid): what three compares today;
 *   share  - the Texture's Source plus its sampler and transform state: two Texture objects wrapping one Source (Texture.clone shares
 *            the Source) count as one. This is the key the report is about;
 *   loose  - the Source alone, ignoring sampler and transform state (an upper bound, never a recommendation);
 *   state  - no texture identity at all: two materials that differ ONLY in which texture they sample (the key of "what the uniforms are
 *            apart from the sampler binding"; an upper bound for a three.js patch that skips the uniform upload when only a sampler differs).
 */

// ---------------------------------------------------------------------------------------------------------------------------------
// Page side

/**
 * `function (props)` -> `{ keyOf(material) }`. `props` is `renderer.properties` (or null: the uniform half of the key is then absent).
 * keyOf answers { strict, share, loose, program, textures: [{ slot, uuid, sourceId, name, w, h }], uniformNames }.
 * Page-side source: no imports, no TypeScript, no `${` (it lives in a template string).
 */
export const SHARE_KEY_SRC = String.raw`function makeShareKeyer(props) {
  const ids = new WeakMap();
  let nextId = 1;
  const idOf = (o) => { let v = ids.get(o); if (v === undefined) { v = nextId++; ids.set(o, v); } return v; };
  // Scene-wide uniforms: one object for every material in a frame, so they never tell two materials apart.
  const SCENE_UNIFORM = /^(ambientLightColor|lightProbe|directionalLights|directionalLightShadows|directionalShadow|spotLights|spotLightShadows|spotShadow|spotLightMap|spotLightMatrix|pointLights|pointLightShadows|pointShadow|hemisphereLights|rectAreaLights|ltc_1|ltc_2|fog)/;
  const SKIP_FIELD = { id: 1, uuid: 1, name: 1, userData: 1, version: 1, _version: 1, _listeners: 1 };
  const num = (n) => (typeof n === 'number' ? (Number.isInteger(n) ? String(n) : String(Math.round(n * 1e6) / 1e6)) : String(n));
  const round = (arr) => { const out = []; for (let i = 0; i < arr.length; i++) out.push(num(arr[i])); return out.join(','); };

  /** One texture's key text in a mode ('strict' | 'share' | 'loose'). */
  function textureKey(t, mode) {
    if (mode === 'state') return 'tex';
    if (mode === 'strict') return 'T' + t.uuid;
    const src = t.source || null;
    const sid = src ? 'S' + idOf(src) : 'I' + idOf(t.image || t);
    if (mode === 'loose') return sid;
    const mip = t.mipmaps && t.mipmaps.length ? t.mipmaps.length + ':' + idOf(t.mipmaps[0].data || t.mipmaps[0]) : '0';
    const xf = t.matrixAutoUpdate === false && t.matrix ? 'M' + round(t.matrix.elements)
      : 'o' + round([t.offset.x, t.offset.y, t.repeat.x, t.repeat.y, t.rotation, t.center.x, t.center.y]);
    return sid + '|' + [t.wrapS, t.wrapT, t.magFilter, t.minFilter, t.anisotropy, t.colorSpace, t.format, t.type, t.internalFormat, t.generateMipmaps,
      t.flipY, t.premultiplyAlpha, t.unpackAlignment, t.channel, t.mapping].join(',') + '|' + xf + '|m' + mip;
  }

  /** A value's key text. Depth-limited: an object past the limit is its identity. */
  function ser(v, mode, depth) {
    if (v === null || v === undefined) return '~';
    const t = typeof v;
    if (t === 'number') return num(v);
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(v);
    if (t === 'function') return 'fn';
    if (v.isTexture) return textureKey(v, mode);
    if (v.isColor) return 'c' + round([v.r, v.g, v.b]);
    if (v.isVector2 || v.isVector3 || v.isVector4 || v.isQuaternion || v.isEuler) return 'v' + round(v.toArray());
    if (v.isMatrix3 || v.isMatrix4) return 'x' + round(v.elements);
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
      if (v.length > 64) return 'a#' + idOf(v) + 'x' + v.length;
      const out = [];
      for (let i = 0; i < v.length; i++) out.push(ser(v[i], mode, depth + 1));
      return '[' + out.join(';') + ']';
    }
    if (depth >= 4) return 'o#' + idOf(v);
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const keys = Object.keys(v).sort();
      const out = [];
      for (let i = 0; i < keys.length; i++) out.push(keys[i] + ':' + ser(v[keys[i]], mode, depth + 1));
      return '{' + out.join(',') + '}';
    }
    return 'o#' + idOf(v);
  }

  /** The textures a value holds, one level into plain objects and arrays (a material slot, a uniform, a ShaderMaterial uniform entry). */
  function collectTextures(slot, v, out, seen) {
    if (!v || typeof v !== 'object') return;
    if (v.isTexture) {
      if (seen.has(v)) return;
      seen.add(v);
      const img = v.image || (v.source && v.source.data) || null;
      out.push({ slot: slot, uuid: v.uuid, sourceId: v.source ? v.source.uuid : 'img' + idOf(img || v), name: v.name || '', w: img && img.width ? img.width : 0, h: img && img.height ? img.height : 0 });
      return;
    }
    if (Array.isArray(v)) { for (let i = 0; i < v.length && i < 16; i++) collectTextures(slot, v[i], out, seen); return; }
    if (Object.getPrototypeOf(v) === Object.prototype && 'value' in v) collectTextures(slot, v.value, out, seen);
  }

  function keyOf(m) {
    const mp = props ? props.get(m) : null;
    const uniforms = mp && mp.uniforms ? mp.uniforms : null;
    const modes = ['strict', 'share', 'loose', 'state'];
    const keys = {};
    const textures = [];
    const seen = new Set();
    const fields = Object.keys(m).sort();
    const uniformNames = [];
    for (const mode of modes) {
      const parts = [m.type || m.constructor.name];
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (SKIP_FIELD[f] === 1) continue;
        const v = m[f];
        if (mode === 'strict' && v && v.isTexture) collectTextures(f, v, textures, seen);
        parts.push(f + '=' + (f === 'uniforms' ? 'U' : ser(v, mode, 0)));
      }
      let cpk = '';
      try { cpk = typeof m.customProgramCacheKey === 'function' ? String(m.customProgramCacheKey()) : ''; } catch (e) { cpk = 'throws'; }
      parts.push('cpk=' + cpk);
      parts.push('obc=' + (Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile') && typeof m.onBeforeCompile === 'function' ? 'yes' : 'no'));
      if (uniforms) {
        const names = Object.keys(uniforms).sort();
        for (let i = 0; i < names.length; i++) {
          if (SCENE_UNIFORM.test(names[i])) continue;
          const u = uniforms[names[i]];
          if (mode === 'strict') { uniformNames.push(names[i]); collectTextures('u:' + names[i], u, textures, seen); }
          parts.push('u.' + names[i] + '=' + ser(u && typeof u === 'object' && 'value' in u ? u.value : u, mode, 0));
        }
      }
      keys[mode] = parts.join('|');
    }
    const prog = mp && mp.currentProgram ? mp.currentProgram.cacheKey : '';
    let cpk2 = '';
    try { cpk2 = typeof m.customProgramCacheKey === 'function' ? String(m.customProgramCacheKey()) : ''; } catch (e) { cpk2 = 'throws'; }
    return { strict: keys.strict, share: keys.share, loose: keys.loose, state: keys.state, program: String(prog), cpk: cpk2, textures: textures, uniformNames: uniformNames };
  }
  return { keyOf: keyOf, idOf: idOf };
}`;

/**
 * `function (obj)` -> subsystem name, by the nearest recognisable name up the object's parent chain. The names are the ones the renderer
 * gives its roots (grep `.name =` in packages/renderer/src): see SUBSYSTEMS for the list and what each one is.
 */
export const SUBSYSTEM_SRC = String.raw`function subsystemOf(o) {
  if (o && (o.isBatchedMesh || o.name === 'dw-objbatch')) return 'objbatch-proxy';
  for (let n = o; n; n = n.parent) {
    const nm = n.name || '';
    if (!nm) continue;
    if (nm.indexOf('server_') === 0) return 'server-object';
    if (nm.indexOf('player_') === 0) return 'player';
    if (nm.indexOf('sceneryinst_') === 0) return 'scenery';
    if (nm.indexOf('staticinst_') === 0) return 'statics';
    if (nm.indexOf('bldginst_') === 0) return 'buildings';
    if (nm === 'terrainpool') return 'terrain-base';
    if (nm === 'blendmerge' || nm === 'roadmerge') return 'terrain-overlay';
    if (nm.indexOf('envcell_') === 0 || nm.indexOf('physcoll_') === 0) return 'env-cell';
    if (nm.indexOf('dungeon') === 0) return 'dungeon';
    if (nm === 'dw-horizon-sector') return 'horizon';
    if (nm.indexOf('sky_') === 0 || nm.indexOf('dw_veil') === 0 || nm.indexOf('dw-sky') === 0) return 'sky';
    if (nm.indexOf('particle') === 0) return 'particles';
    if (nm === 'portal_punch') return 'portal-punch';
    if (nm === 'ub-nametags') return 'nametags';
    if (nm === 'vtank-nav-lines') return 'nav-lines';
    if (nm.indexOf('wielded_') === 0) return 'wielded';
    if (nm.indexOf('dwWaMirror') === 0 || nm.indexOf('dw_water') === 0) return 'water';
  }
  let top = o; while (top && top.parent && top.parent.parent) top = top.parent;
  return 'other:' + ((top && top.name) || (top && top.type) || '?');
}`;

/** The subsystem names subsystemOf answers, with the code that builds each one's meshes (file:line verified against origin/main 61d8db21). */
export const SUBSYSTEMS: Record<string, string> = {
  'terrain-base': 'terrain base pool (BaseTerrainPool.ts:149); one material per terrain type, TerrainRenderer.ts:267 (fine) and :760 (coarse)',
  'terrain-overlay': 'terrain blend and road overlay pools (OverlayMergePool.ts:135); one material per terrain type and alpha map, TerrainRenderer.ts:571 (blend), :696 / :706 (road), coarse twins :779 and :805 / :815',
  'scenery': 'scenery InstancedMesh pool (main.ts:2621 -> SceneryInstancePool.ts:370); materials from ModelRenderer.createMesh -> MaterialFactory.getMaterial',
  'statics': 'static-object InstancedMesh pool (main.ts:2622 -> SceneryInstancePool.ts:370); same material path as scenery',
  'buildings': 'building InstancedMesh pool (main.ts:2652 -> SceneryInstancePool.ts:370); materials pass through detailTexturing.variantOf (DetailTexturing.ts:597)',
  'server-object': 'server objects and monsters (ServerObjectManager.ts:1530); MaterialFactory.getMaterial with palette / texture overrides (MaterialFactory.ts:466-469) and per-object copies (MaterialOwnership.ts:84-87)',
  'objbatch-proxy': 'the objbatch BatchedMesh (ObjectBatchRegistry.ts:182); one clone per class from batchShader.ts:85',
  'player': 'the local player model (LocalPlayerObject.ts:62, CharacterModelBuilder.ts:224); per-part override materials as for server objects (MaterialFactory.ts:466-469)',
  'env-cell': 'building / dungeon cell geometry; EnvCellRenderer.ts:406 clones a material per cell surface',
  'dungeon': 'dungeon streaming groups (DungeonRenderer.ts:123)',
  'horizon': 'far-horizon ring sectors (dreamweave/gfx/horizon/index.ts:129, :392)',
  'sky': 'retail sky meshes and the Veil (SkyboxRenderer.ts:490, :817; dreamweave/gfx/sky/veil.ts:250, :268)',
  'particles': 'particle systems (ParticleSystem.ts:206, :418)',
  'portal-punch': 'portal punch mark and erase meshes (PortalPunch.ts:127, :209)',
  'nametags': 'nametag sprites (Nametags.ts:360)',
  'nav-lines': 'nav lines (NavLines.ts:112)',
  'wielded': 'wielded item meshes (WieldedItemVisual.ts:225)',
  'water': 'water mirror / probe helpers (dreamweave/gfx/water)',
};

/**
 * `async function (renderer, scene, frames, nextFrame, keyerSrc, subsystemSrc)` -> the raw record (see AuditRecord). Wraps
 * renderer.renderBufferDirect for `frames` frames after one warm frame (`nextFrame()` resolves at the next animation frame), records every
 * draw (material, list, render order, object kind, subsystem, pass), then computes each distinct material's share keys AFTER the last
 * frame, when three holds its uniforms. Restores the renderer's own method. No special build is needed: it only wraps a public method.
 */
export const AUDIT_CAPTURE_SRC = String.raw`async function auditCapture(renderer, worldScene, frames, nextFrame, makeShareKeyerSrc, subsystemSrc) {
  const makeShareKeyer = (new Function('return (' + makeShareKeyerSrc + ')'))();
  const subsystemOf = (new Function('return (' + subsystemSrc + ')'))();
  const matIndex = new Map();
  const mats = [];
  const subIndex = new Map();
  const subs = [];
  const subOfObj = new WeakMap();
  const objSample = new Map();
  const draws = [];
  const passes = [];
  const errors = [];
  const geomSigs = [];
  const geomSigIndex = new Map();
  const sigOfGeom = new WeakMap();
  let frame = -1;
  let passKey = null;
  let pass = -1;
  let renderNo = 0;
  const sceneIds = new WeakMap();
  let sceneN = 0;
  const idOf = (o) => { if (!o) return 0; let v = sceneIds.get(o); if (v === undefined) { v = ++sceneN; sceneIds.set(o, v); } return v; };
  const groupOrderOf = (o) => { for (let n = o.parent; n; n = n.parent) if (n.isGroup) return n.renderOrder; return 0; };
  const kindOf = (o) => (o.isBatchedMesh ? 3 : o.isInstancedMesh ? 2 : o.isSkinnedMesh ? 1 : 0);
  /** The geometry- and object-level inputs of three's program key (WebGLPrograms.getParameters) that the material does not carry. */
  const geomSigOf = (geometry, object) => {
    const a = geometry && geometry.attributes ? geometry.attributes : {};
    const names = Object.keys(a);
    const uvs = names.filter((n) => /^uv\d*$/.test(n)).sort().join('+');
    const morph = geometry && geometry.morphAttributes ? Object.keys(geometry.morphAttributes).sort().join('+') : '';
    const color = a.color ? a.color.itemSize : 0;
    return 'n' + (a.normal ? 1 : 0) + 't' + (a.tangent ? 1 : 0) + 'c' + color + 'u' + uvs + 'k' + (a.skinIndex ? 1 : 0) + 'm' + morph + 'i' + (object.instanceColor ? 1 : 0) + (object.morphTexture ? 'M' : '') + 'o' + kindOf(object);
  };
  const own = Object.prototype.hasOwnProperty.call(renderer, 'renderBufferDirect');
  const orig = renderer.renderBufferDirect;
  const ownRender = Object.prototype.hasOwnProperty.call(renderer, 'render');
  const origRender = renderer.render;
  let recording = false;
  // Each render() call is its own pass: three resets _currentMaterialId at the end of every render().
  renderer.render = function () { renderNo++; return origRender.apply(this, arguments); };
  renderer.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (recording) {
      // The bookkeeping must never reach the game's own render call: a throw here is recorded, recording stops, the draw goes on.
      try {
        const target = renderer.getRenderTarget();
        const k = renderNo + '/' + idOf(scene) + '/' + idOf(camera) + '/' + (target ? idOf(target) : 0);
        if (k !== passKey) {
          passKey = k; pass++;
          passes.push({ frame: frame, pass: pass, world: scene === worldScene, shadow: scene === null, target: !!target, renderNo: renderNo });
        }
        let mi = matIndex.get(material);
        if (mi === undefined) { mi = mats.length; matIndex.set(material, mi); mats.push(material); }
        let si = subOfObj.get(object);
        if (si === undefined) {
          const s = subsystemOf(object);
          si = subIndex.get(s);
          if (si === undefined) { si = subs.length; subIndex.set(s, si); subs.push(s); }
          subOfObj.set(object, si);
        }
        const list = material.transmission > 0 ? 1 : material.transparent === true ? 2 : 0;
        const key = mi + ':' + si;
        if (!objSample.has(key)) objSample.set(key, object.name || (object.parent && object.parent.name) || object.type);
        let per = sigOfGeom.get(geometry);
        if (!per) { per = {}; sigOfGeom.set(geometry, per); }
        const kind = kindOf(object);
        let gi = per[kind + ':' + (object.instanceColor ? 1 : 0)];
        if (gi === undefined) {
          const sig = geomSigOf(geometry, object);
          gi = geomSigIndex.get(sig);
          if (gi === undefined) { gi = geomSigs.length; geomSigIndex.set(sig, gi); geomSigs.push(sig); }
          per[kind + ':' + (object.instanceColor ? 1 : 0)] = gi;
        }
        draws.push([mi, list, groupOrderOf(object), object.renderOrder, si, pass, frame, kind, gi]);
      } catch (e) {
        recording = false;
        errors.push(String(e && e.message ? e.message : e).slice(0, 200));
      }
    }
    return orig.call(this, camera, scene, geometry, material, object, group);
  };
  try {
    await nextFrame();
    recording = true;
    for (let i = 0; i < frames; i++) { frame = i; passKey = null; await nextFrame(); }
    recording = false;
  } finally {
    recording = false;
    if (own) renderer.renderBufferDirect = orig; else delete renderer.renderBufferDirect;
    if (ownRender) renderer.render = origRender; else delete renderer.render;
  }
  if (errors.length) throw new Error('CAPTURE_FAILED: ' + errors[0]);
  const keyer = makeShareKeyer(renderer.properties);
  // The record keeps the share key whole (it says what two near-identical materials differ in) and the other three as 64-bit hashes (two FNV-1a lanes): equality is all the analysis needs of them.
  const h64 = (str) => { let a = 0x811c9dc5, b = 0x01000193 ^ str.length; for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ (c + i), 0x5bd1e995); b ^= b >>> 13; } return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36); };
  const textures = {};
  const materials = mats.map((m, i) => {
    const k = keyer.keyOf(m);
    for (const t of k.textures) textures[t.uuid] = { sourceId: t.sourceId, name: t.name, w: t.w, h: t.h };
    let ud = '';
    try { ud = JSON.stringify(m.userData, (kk, v) => (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length > 6 ? '[obj]' : v)).slice(0, 240); } catch (e) { ud = '[unserializable]'; }
    return {
      i: i, id: m.id, type: m.type, name: m.name || '', userData: ud, strict: h64(k.strict), share: k.share, loose: h64(k.loose), state: h64(k.state), program: k.program, cpk: k.cpk,
      textures: k.textures, uniformNames: k.uniformNames, color: m.color && m.color.isColor ? m.color.getHexString() : '', opacity: m.opacity,
      side: m.side, transparent: m.transparent === true, blending: m.blending, alphaTest: m.alphaTest, depthWrite: m.depthWrite, forceSinglePass: m.forceSinglePass === true,
    };
  });
  const objects = {};
  for (const [key, name] of objSample) objects[key] = String(name).slice(0, 80);
  return { frames: frames, passes: passes, draws: draws, subsystems: subs, materials: materials, textures: textures, objects: objects, geomSigs: geomSigs };
}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Node side

/**
 * One draw: [material index, list (0 opaque, 1 transmissive, 2 transparent), groupOrder, renderOrder, subsystem index, pass, frame,
 * object kind (0 plain, 1 skinned, 2 instanced, 3 batched), geometry-signature index (AuditRecord.geomSigs; absent in records made before it existed)].
 */
export type DrawRow = [number, number, number, number, number, number, number, number, number?];

export interface TextureRef { slot: string; uuid: string; sourceId: string; name: string; w: number; h: number }

export interface AuditMaterial {
  i: number; id: number; type: string; name: string; userData: string;
  /** strict, loose and state are 64-bit hashes of their keys (equality is all that is used); share is the whole key. */
  strict: string; share: string; loose: string; state: string; program: string; cpk: string;
  textures: TextureRef[]; uniformNames: string[]; color: string; opacity: number; side: number; transparent: boolean; blending: number; alphaTest: number; depthWrite: boolean;
  /** Absent in records made before it was captured: read through forceSinglePassOf. */
  forceSinglePass?: boolean;
}

export interface AuditPass { frame: number; pass: number; world: boolean; shadow: boolean; target: boolean; renderNo?: number }

/** What AUDIT_CAPTURE_SRC answers. */
export interface AuditRecord {
  frames: number;
  passes: AuditPass[];
  draws: DrawRow[];
  subsystems: string[];
  materials: AuditMaterial[];
  textures: Record<string, { sourceId: string; name: string; w: number; h: number }>;
  /** "<material index>:<subsystem index>" -> a sample object name. */
  objects: Record<string, string>;
  /** The geometry- and object-level program inputs each draw had (attributes present, instance colour, morph, object kind): DrawRow[8] indexes it. */
  geomSigs?: string[];
}

export type KeyMode = 'strict' | 'share' | 'loose' | 'state';
export const KEY_MODES: readonly KeyMode[] = ['strict', 'share', 'loose', 'state'];

/**
 * Subsystems whose materials are handed out PER OBJECT on purpose: MaterialOwnership.ts (header, copyForMutation) gives each object its own
 * copy so a death fade, a hit flash or a PhysicsScript tween never bleeds onto another object, and the objbatch refuses them
 * (eligibility.ts REFUSED('unshared-material')). Two of them with equal keys are equal AT THE SNAPSHOT, not mergeable. Particle systems each own
 * their materials for the same reason (ParticleSystem.ts:206). Every other subsystem's materials come from a cache or a pool.
 */
export const OWNED_SUBSYSTEMS: ReadonlySet<string> = new Set(['server-object', 'player', 'wielded', 'particles']);

/** forceSinglePass of a material; records made before the field was captured carry it in the share key. */
export function forceSinglePassOf(m: AuditMaterial): boolean {
  if (typeof m.forceSinglePass === 'boolean') return m.forceSinglePass;
  return /\|forceSinglePass=true\|/.test(m.share);
}

/** True for a material three draws in two passes (back faces, then front faces, each with its own program): transparent, DoubleSide, no forceSinglePass (three.module.js renderObject). */
export function isTwoPass(m: AuditMaterial): boolean {
  return m.transparent && m.side === 2 && !forceSinglePassOf(m);
}

/** Counts of the draws one frame's world passes make, with the material and key tallies and the modelled refresh counts. */
export interface FrameStats {
  frame: number;
  worldDraws: number;
  otherDraws: number;
  distinctMaterials: number;
  distinct: Record<KeyMode, number>;
  /**
   * Draws where material.id differs from the previous draw's in the same pass (three's `materialId` trigger, setProgram), plus the program switch
   * of each row of a two-pass transparent DoubleSide material.
   */
  refreshNow: number;
  /** The same count for the real material ids but with the opaque list re-sorted by the model below: it must equal refreshNow, or the model is wrong. */
  refreshNowModel: number;
  /** The same count if every material with an equal key were ONE material and the opaque lists were re-sorted by three's painterSortStable. */
  refreshAfter: Record<KeyMode, number>;
  /** The same if ONLY the safely mergeable groups (cacheable materials, equal programs and geometry inputs) were merged; owned copies stay as they are. */
  refreshAfterSafe: number;
  /** Changes of program (the material's current program key, and the object kind) between neighbouring world draws: the model of state.useProgram switches. */
  programSwitchesNow: number;
  /** The same if the opaque list were sorted by program inside each (groupOrder, renderOrder) block (renderer.setOpaqueSort), materials unchanged. */
  programSwitchesSorted: number;
  /** Draw rows of materials three draws in two passes (a pair of rows per draw). */
  twoPassRows: number;
  /** Raw share collapse split: safe (mergeable), flagged (cacheable but differing program or geometry inputs), owned (per-object copies). Sums to distinct materials - distinct share keys. */
  collapseSplit: CollapseSplit;
}

export interface CollapseSplit { safe: number; flagged: number; owned: number }

export interface DuplicateGroup {
  keyHash: string;
  materials: number;
  draws: number;
  /** Draws per subsystem. */
  subsystems: Record<string, number>;
  type: string;
  names: string[];
  userData: string[];
  cpk: string;
  textures: Array<{ slot: string; sourceId: string; textures: number; name: string; w: number; h: number }>;
  color: string;
  opacity: number;
  transparent: boolean;
  side: number;
  alphaTest: number;
  /** Material ids in the group (first 12). */
  ids: number[];
  /** Object names that drew a member (first 4). */
  objects: string[];
  /** Where the top subsystem's materials are built (SUBSYSTEMS). */
  creator: string;
  /** Whether the members are distinct only by texture objects (same Sources): true when the strict group count exceeds the share one here. */
  distinctByTextureObjectOnly: boolean;
  /** Members drawn only in cacheable subsystems / members with a draw in an owned-by-design subsystem. */
  cacheable: number;
  owned: number;
  /** Cacheable members whose recorded programs differ. */
  programsDiffer: boolean;
  /** Cacheable members whose draws carry different geometry or object program inputs (normals, tangents, vertex alphas, instance colour, morph, kind). */
  geometryDiffers: boolean;
  /** Two or more cacheable members, equal programs and geometry inputs: merging them is expected to be safe. */
  safe: boolean;
}

export interface TextureSourceGroup { sourceId: string; textureObjects: number; name: string; w: number; h: number }

export interface SubsystemRow { subsystem: string; owned: boolean; draws: number; materials: number; distinctShare: number; collapseShare: number; refreshNow: number; refreshAfterShare: number }

export interface AuditAnalysis {
  /** The frame whose group tables are reported (the last recorded one). */
  reportFrame: number;
  perFrame: FrameStats[];
  mean: {
    worldDraws: number; distinctMaterials: number; distinct: Record<KeyMode, number>; refreshNow: number; refreshNowModel: number;
    refreshAfter: Record<KeyMode, number>; refreshAfterSafe: number; programSwitchesNow: number; programSwitchesSorted: number; twoPassRows: number;
  };
  /** distinctMaterials - distinct[mode], per mode, on the report frame. */
  collapse: Record<KeyMode, number>;
  /** The raw share collapse (`collapse.share`) split into safe / flagged / owned, report frame. */
  collapseSplit: CollapseSplit;
  /** Draws in share-key groups of two or more materials / all world draws, report frame. */
  drawsInDuplicateGroups: number;
  duplicateGroups: number;
  /** Groups with two or more cacheable members whose programs or geometry inputs differ (merging them would alternate programs on one material). */
  flaggedGroups: Array<{ keyHash: string; materials: number; programsDiffer: boolean; geometryDiffers: boolean }>;
  /** The record has per-draw geometry signatures (false for a record made before they were captured: geometryDiffers is then never set). */
  hasGeometrySignatures: boolean;
  top: DuplicateGroup[];
  bySubsystem: SubsystemRow[];
  /** Sources wrapped by two or more Texture objects among the report frame's rendered materials, most objects first (first 15). */
  textureSources: TextureSourceGroup[];
  distinctPrograms: number;
  /** Program-cache-key strings seen across rendered materials with a program (the number of programs the frame can switch between). */
  programSwitchRisk: number;
}

/** A stable short hash of a key string (FNV-1a, 32 bit, base 36): enough to name a group in a report. */
export function keyHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/** The draws of one frame in call order, world passes only (a shadow or render-target pass of another scene is not the world's draw). */
function worldPasses(rec: AuditRecord, frame: number): Map<number, DrawRow[]> {
  const worldPass = new Set(rec.passes.filter((p) => p.frame === frame && p.world).map((p) => p.pass));
  const out = new Map<number, DrawRow[]>();
  for (const d of rec.draws) {
    if (d[6] !== frame || !worldPass.has(d[5])) continue;
    let l = out.get(d[5]);
    if (!l) { l = []; out.set(d[5], l); }
    l.push(d);
  }
  return out;
}

export interface RefreshOptions {
  /** Numeric sort order of a draw's identity: the material id three sorts by (for a merged class, its lowest member id). Default: the draw's material index. */
  orderOf?: (d: DrawRow) => number;
  /** A row that always costs a refresh: one row of a two-pass transparent DoubleSide material (each pass sets another program). */
  twoPass?: (d: DrawRow) => boolean;
}

/**
 * Refreshes in one pass's draw sequence. `idOf(draw)` is the material identity the sequence is judged by. `resortOpaque` re-sorts the
 * opaque list as three's painterSortStable does with that identity as the material id: by (groupOrder, renderOrder, NUMERIC id, materialVariant),
 * the variant being 2 for an instanced mesh, 1 for a skinned one and 0 for anything else (a BatchedMesh included), then the call order for ties (z, id).
 * Transparent and transmissive lists keep their order (reversePainterSortStable sorts by z and never by material).
 * A change of identity or of object kind (a program switch between an instanced and a plain draw of one material) between two neighbours is one
 * refresh, the first draw of a pass is one, and so is each row `twoPass` names.
 */
export function countRefreshes(pass: DrawRow[], idOf: (d: DrawRow) => string, resortOpaque: boolean, opts: RefreshOptions = {}): number {
  const orderOf = opts.orderOf ?? ((d: DrawRow) => d[0]);
  const twoPass = opts.twoPass;
  let seq = pass;
  if (resortOpaque) {
    // The frame's order is opaque list, then transmissive, then transparent (WebGLRenderer.renderScene), each already in call order.
    const byList = [0, 1, 2].map((l) => pass.filter((d) => d[1] === l));
    const variant = (d: DrawRow): number => (d[7] === 3 ? 0 : d[7]);
    const opaque = byList[0].map((d, n) => ({ d, n }));
    opaque.sort((a, b) => (a.d[2] - b.d[2]) || (a.d[3] - b.d[3]) || (orderOf(a.d) - orderOf(b.d)) || (variant(a.d) - variant(b.d)) || (a.n - b.n));
    seq = [...opaque.map((o) => o.d), ...byList[1], ...byList[2]];
  }
  let n = 0;
  let prev = '';
  let prevKind = -1;
  for (const d of seq) {
    const id = idOf(d);
    if (id !== prev || d[7] !== prevKind || twoPass?.(d)) n++;
    prev = id; prevKind = d[7];
  }
  return n;
}

/** The lowest material id of each identity class among a set of draws: the id three sorts a merged class by. */
function minIdByClass(draws: Iterable<DrawRow>, mats: AuditMaterial[], classOf: (d: DrawRow) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of draws) {
    const c = classOf(d);
    const id = mats[d[0]].id;
    const cur = out.get(c);
    if (cur === undefined || id < cur) out.set(c, id);
  }
  return out;
}

interface GroupInfo {
  key: string;
  members: number[];
  cacheable: number[];
  owned: number[];
  programsDiffer: boolean;
  geometryDiffers: boolean;
  safe: boolean;
}

interface FrameGroups {
  groups: GroupInfo[];
  /** Material index -> its safe class (`S:<share key>` when merged with its safe peers, `M:<id>` when kept apart). */
  safeClass: Map<number, string>;
  split: CollapseSplit;
  hasGeometrySignatures: boolean;
}

/** Share-key groups of one frame's world draws, with the ownership, program and geometry checks that decide what is safe to merge. */
function frameGroups(rec: AuditRecord, frame: number): FrameGroups {
  const mats = rec.materials;
  const draws: DrawRow[] = [];
  for (const l of worldPasses(rec, frame).values()) draws.push(...l);
  const ownedMat = new Set<number>();
  const sigs = new Map<number, Set<number>>();
  let hasSigs = false;
  for (const d of draws) {
    if (OWNED_SUBSYSTEMS.has(rec.subsystems[d[4]])) ownedMat.add(d[0]);
    let st = sigs.get(d[0]);
    if (!st) { st = new Set(); sigs.set(d[0], st); }
    if (d[8] !== undefined) { st.add(d[8]); hasSigs = true; }
  }
  const byKey = new Map<string, number[]>();
  for (const i of sigs.keys()) {
    const k = mats[i].share;
    let g = byKey.get(k);
    if (!g) { g = []; byKey.set(k, g); }
    g.push(i);
  }
  const groups: GroupInfo[] = [];
  const safeClass = new Map<number, string>();
  const split: CollapseSplit = { safe: 0, flagged: 0, owned: 0 };
  for (const [key, members] of byKey) {
    const cacheable = members.filter((i) => !ownedMat.has(i));
    const owned = members.filter((i) => ownedMat.has(i));
    const programs = new Set(cacheable.map((i) => mats[i].program).filter((p) => p));
    const programsDiffer = programs.size > 1;
    const sigSets = new Set(cacheable.map((i) => [...(sigs.get(i) ?? [])].sort((a, b) => a - b).join(',')));
    const geometryDiffers = hasSigs && sigSets.size > 1;
    const safe = cacheable.length >= 2 && !programsDiffer && !geometryDiffers;
    for (const i of members) safeClass.set(i, safe && !ownedMat.has(i) ? `S:${key}` : `M:${mats[i].id}`);
    groups.push({ key, members, cacheable, owned, programsDiffer, geometryDiffers, safe });
    if (members.length > 1) {
      const cacheableRaw = cacheable.length >= 1 ? cacheable.length - 1 : 0;
      if (safe) split.safe += cacheableRaw; else split.flagged += cacheableRaw;
      split.owned += members.length - 1 - cacheableRaw;
    }
  }
  return { groups, safeClass, split, hasGeometrySignatures: hasSigs };
}

/** Stats for one frame. */
function frameStats(rec: AuditRecord, frame: number): FrameStats {
  const mats = rec.materials;
  const passes = worldPasses(rec, frame);
  const fg = frameGroups(rec, frame);
  const all: DrawRow[] = [];
  for (const l of passes.values()) all.push(...l);
  const twoPass = (d: DrawRow): boolean => isTwoPass(mats[d[0]]);
  const idKey = (d: DrawRow): string => String(mats[d[0]].id);
  const orderReal = (d: DrawRow): number => mats[d[0]].id;
  const progKey = (d: DrawRow): string => mats[d[0]].program || `?${mats[d[0]].id}`;
  const progOrder = minIdByClass(all, mats, progKey);
  const safeKey = (d: DrawRow): string => fg.safeClass.get(d[0]) ?? `M:${mats[d[0]].id}`;
  const safeOrder = minIdByClass(all, mats, safeKey);
  const keyOrder: Record<KeyMode, Map<string, number>> = {
    strict: minIdByClass(all, mats, (d) => mats[d[0]].strict), share: minIdByClass(all, mats, (d) => mats[d[0]].share),
    loose: minIdByClass(all, mats, (d) => mats[d[0]].loose), state: minIdByClass(all, mats, (d) => mats[d[0]].state),
  };
  let worldDraws = 0;
  let twoPassRows = 0;
  const seenMat = new Set<number>();
  const seenKey: Record<KeyMode, Set<string>> = { strict: new Set(), share: new Set(), loose: new Set(), state: new Set() };
  let refreshNow = 0;
  let refreshNowModel = 0;
  let refreshAfterSafe = 0;
  let programSwitchesNow = 0;
  let programSwitchesSorted = 0;
  const refreshAfter: Record<KeyMode, number> = { strict: 0, share: 0, loose: 0, state: 0 };
  for (const list of passes.values()) {
    worldDraws += list.length;
    for (const d of list) {
      seenMat.add(d[0]);
      if (twoPass(d)) twoPassRows++;
      for (const m of KEY_MODES) seenKey[m].add(mats[d[0]][m]);
    }
    // "Now" is judged on the real material id, in the observed call order (the order three drew in), not re-sorted.
    refreshNow += countRefreshes(list, idKey, false, { twoPass });
    refreshNowModel += countRefreshes(list, idKey, true, { twoPass, orderOf: orderReal });
    programSwitchesNow += countRefreshes(list, progKey, false, { twoPass });
    programSwitchesSorted += countRefreshes(list, progKey, true, { twoPass, orderOf: (d) => progOrder.get(progKey(d))! });
    refreshAfterSafe += countRefreshes(list, safeKey, true, { twoPass, orderOf: (d) => safeOrder.get(safeKey(d))! });
    for (const m of KEY_MODES) refreshAfter[m] += countRefreshes(list, (d) => mats[d[0]][m], true, { twoPass, orderOf: (d) => keyOrder[m].get(mats[d[0]][m])! });
  }
  const frameDraws = rec.draws.filter((d) => d[6] === frame).length;
  return {
    frame, worldDraws, otherDraws: frameDraws - worldDraws, distinctMaterials: seenMat.size,
    distinct: { strict: seenKey.strict.size, share: seenKey.share.size, loose: seenKey.loose.size, state: seenKey.state.size },
    refreshNow, refreshNowModel, refreshAfter, refreshAfterSafe, programSwitchesNow, programSwitchesSorted, twoPassRows, collapseSplit: fg.split,
  };
}

const mean = (xs: number[]): number => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : 0);

/** Analyse a captured record. Group tables use the last recorded frame; counts are also given per frame and as a mean. */
export function analyzeAudit(rec: AuditRecord, opts: { top?: number } = {}): AuditAnalysis {
  const frameNos = [...new Set(rec.draws.map((d) => d[6]))].sort((a, b) => a - b);
  const perFrame = frameNos.map((f) => frameStats(rec, f));
  const reportFrame = frameNos.length ? frameNos[frameNos.length - 1] : 0;
  const rep = perFrame.find((f) => f.frame === reportFrame);
  const passes = worldPasses(rec, reportFrame);
  const draws: DrawRow[] = [];
  for (const l of passes.values()) draws.push(...l);
  const fg = frameGroups(rec, reportFrame);
  const info = new Map(fg.groups.map((g) => [g.key, g]));

  // Per material on the report frame: draws and subsystems.
  const matDraws = new Map<number, { draws: number; subs: Map<number, number> }>();
  for (const d of draws) {
    let e = matDraws.get(d[0]);
    if (!e) { e = { draws: 0, subs: new Map() }; matDraws.set(d[0], e); }
    e.draws++;
    e.subs.set(d[4], (e.subs.get(d[4]) ?? 0) + 1);
  }
  const matIdx = [...matDraws.keys()];

  const groups = new Map<string, number[]>();
  for (const g of fg.groups) groups.set(g.key, g.members);
  const strictByShare = new Map<string, Set<string>>();
  for (const i of matIdx) {
    const m = rec.materials[i];
    let s = strictByShare.get(m.share);
    if (!s) { s = new Set(); strictByShare.set(m.share, s); }
    s.add(m.strict);
  }
  const dupes = [...groups.entries()].filter(([, g]) => g.length > 1);
  const toGroup = (key: string, g: number[]): DuplicateGroup => {
    const rep0 = rec.materials[g[0]];
    const gi = info.get(key)!;
    const subs: Record<string, number> = {};
    let n = 0;
    for (const i of g) {
      const e = matDraws.get(i)!;
      n += e.draws;
      for (const [s, c] of e.subs) subs[rec.subsystems[s]] = (subs[rec.subsystems[s]] ?? 0) + c;
    }
    const names = [...new Set(g.map((i) => rec.materials[i].name).filter((x) => x))].slice(0, 4);
    const uds = [...new Set(g.map((i) => rec.materials[i].userData).filter((x) => x && x !== '{}'))].slice(0, 3);
    const texBySlot = new Map<string, { sourceId: string; uuids: Set<string>; name: string; w: number; h: number }>();
    for (const i of g) for (const t of rec.materials[i].textures) {
      const k = `${t.slot}|${t.sourceId}`;
      let e = texBySlot.get(k);
      if (!e) { e = { sourceId: t.sourceId, uuids: new Set(), name: t.name, w: t.w, h: t.h }; texBySlot.set(k, e); }
      e.uuids.add(t.uuid);
    }
    const objs: string[] = [];
    for (const i of g) for (const [k, nm] of Object.entries(rec.objects)) if (k.startsWith(`${i}:`) && objs.length < 4 && !objs.includes(nm)) objs.push(nm);
    return {
      keyHash: keyHash(key), materials: g.length, draws: n, subsystems: Object.fromEntries(Object.entries(subs).sort((a, b) => b[1] - a[1])),
      type: rep0.type, names, userData: uds, cpk: rep0.cpk.slice(0, 120),
      textures: [...texBySlot.entries()].map(([k, e]) => ({ slot: k.split('|')[0], sourceId: e.sourceId, textures: e.uuids.size, name: e.name, w: e.w, h: e.h })),
      color: rep0.color, opacity: rep0.opacity, transparent: rep0.transparent, side: rep0.side, alphaTest: rep0.alphaTest,
      ids: g.map((i) => rec.materials[i].id).slice(0, 12), objects: objs, creator: SUBSYSTEMS[Object.keys(subs).sort((a, b) => subs[b] - subs[a])[0]] ?? '',
      distinctByTextureObjectOnly: (strictByShare.get(key)?.size ?? 0) > 1 && g.every((i) => rec.materials[i].share === key),
      cacheable: gi.cacheable.length, owned: gi.owned.length, programsDiffer: gi.programsDiffer, geometryDiffers: gi.geometryDiffers, safe: gi.safe,
    };
  };
  const top = dupes.map(([k, g]) => toGroup(k, g)).sort((a, b) => (b.materials - a.materials) || (b.draws - a.draws)).slice(0, opts.top ?? 30);
  const flaggedGroups = fg.groups.filter((g) => g.programsDiffer || g.geometryDiffers)
    .map((g) => ({ keyHash: keyHash(g.key), materials: g.cacheable.length, programsDiffer: g.programsDiffer, geometryDiffers: g.geometryDiffers }));

  // Subsystem table.
  const subRows: SubsystemRow[] = rec.subsystems.map((name, si) => {
    const ds = draws.filter((d) => d[4] === si);
    const mset = new Set(ds.map((d) => d[0]));
    const kset = new Set([...mset].map((i) => rec.materials[i].share));
    // Refreshes of just this subsystem's draws, judged in isolation (an approximation: the real sequence interleaves subsystems).
    const byPass = new Map<number, DrawRow[]>();
    for (const d of ds) { let l = byPass.get(d[5]); if (!l) { l = []; byPass.set(d[5], l); } l.push(d); }
    const twoPass = (d: DrawRow): boolean => isTwoPass(rec.materials[d[0]]);
    const order = minIdByClass(ds, rec.materials, (d) => rec.materials[d[0]].share);
    let now = 0, after = 0;
    for (const l of byPass.values()) {
      now += countRefreshes(l, (d) => String(rec.materials[d[0]].id), false, { twoPass });
      after += countRefreshes(l, (d) => rec.materials[d[0]].share, true, { twoPass, orderOf: (d) => order.get(rec.materials[d[0]].share)! });
    }
    return { subsystem: name, owned: OWNED_SUBSYSTEMS.has(name), draws: ds.length, materials: mset.size, distinctShare: kset.size, collapseShare: mset.size - kset.size, refreshNow: now, refreshAfterShare: after };
  }).filter((r) => r.draws > 0).sort((a, b) => b.draws - a.draws);

  // Texture objects per Source among the report frame's materials.
  const bySource = new Map<string, { uuids: Set<string>; name: string; w: number; h: number }>();
  for (const i of matIdx) for (const t of rec.materials[i].textures) {
    let e = bySource.get(t.sourceId);
    if (!e) { e = { uuids: new Set(), name: t.name, w: t.w, h: t.h }; bySource.set(t.sourceId, e); }
    e.uuids.add(t.uuid);
  }
  const textureSources = [...bySource.entries()].filter(([, e]) => e.uuids.size > 1)
    .map(([sourceId, e]) => ({ sourceId, textureObjects: e.uuids.size, name: e.name, w: e.w, h: e.h })).sort((a, b) => b.textureObjects - a.textureObjects).slice(0, 15);

  const distinctMaterials = rep?.distinctMaterials ?? 0;
  const collapse = {
    strict: distinctMaterials - (rep?.distinct.strict ?? 0),
    share: distinctMaterials - (rep?.distinct.share ?? 0),
    loose: distinctMaterials - (rep?.distinct.loose ?? 0),
    state: distinctMaterials - (rep?.distinct.state ?? 0),
  };
  const programs = new Set(matIdx.map((i) => rec.materials[i].program).filter((p) => p));
  const dupDraws = dupes.reduce((n, [, g]) => n + g.reduce((m, i) => m + matDraws.get(i)!.draws, 0), 0);
  return {
    reportFrame, perFrame,
    mean: {
      worldDraws: mean(perFrame.map((f) => f.worldDraws)), distinctMaterials: mean(perFrame.map((f) => f.distinctMaterials)),
      distinct: { strict: mean(perFrame.map((f) => f.distinct.strict)), share: mean(perFrame.map((f) => f.distinct.share)), loose: mean(perFrame.map((f) => f.distinct.loose)), state: mean(perFrame.map((f) => f.distinct.state)) },
      programSwitchesNow: mean(perFrame.map((f) => f.programSwitchesNow)), programSwitchesSorted: mean(perFrame.map((f) => f.programSwitchesSorted)),
      refreshNow: mean(perFrame.map((f) => f.refreshNow)), refreshNowModel: mean(perFrame.map((f) => f.refreshNowModel)),
      refreshAfter: { strict: mean(perFrame.map((f) => f.refreshAfter.strict)), share: mean(perFrame.map((f) => f.refreshAfter.share)), loose: mean(perFrame.map((f) => f.refreshAfter.loose)), state: mean(perFrame.map((f) => f.refreshAfter.state)) },
      refreshAfterSafe: mean(perFrame.map((f) => f.refreshAfterSafe)), twoPassRows: mean(perFrame.map((f) => f.twoPassRows)),
    },
    collapse, collapseSplit: fg.split, drawsInDuplicateGroups: dupDraws, duplicateGroups: dupes.length, flaggedGroups, hasGeometrySignatures: fg.hasGeometrySignatures,
    top, bySubsystem: subRows, textureSources, distinctPrograms: programs.size, programSwitchRisk: programs.size,
  };
}

/**
 * The census counter log's mean uniform entries uploaded per material refresh: 21033.9 / 684.9 (night-20261206-three-census-on1.log, town-40fps,
 * batching on). It is a whole-frame mean; the refreshes sharing removes are particular draws, so an upload count built from it is an order of magnitude only.
 */
export const UPLOADED_PER_REFRESH = 30.7;

const pad = (s: string | number, n: number): string => String(s).padEnd(n);
const padL = (s: string | number, n: number): string => String(s).padStart(n);

/** The printed summary. */
export function formatAuditSummary(a: AuditAnalysis): string[] {
  const L: string[] = [];
  const m = a.mean;
  const sp = a.collapseSplit;
  L.push(`frames ${a.perFrame.length} (group tables from frame ${a.reportFrame}); world draws/frame ${m.worldDraws}; rendered materials/frame ${m.distinctMaterials}`);
  L.push(`distinct by key (mean per frame): strict ${m.distinct.strict} (Texture objects) | share ${m.distinct.share} (Sources + sampler state) | loose ${m.distinct.loose} (Source only)`);
  if (m.distinct.strict === m.distinct.share && m.distinct.share === m.distinct.loose) L.push('  strict = share = loose here: merging Texture Sources would collapse nothing; every duplicate is field-identical.');
  L.push(`duplicates on the report frame (share key): ${a.collapse.share} materials in ${a.duplicateGroups} groups holding ${a.drawsInDuplicateGroups} draws`);
  L.push(`  safely mergeable ${sp.safe} | cacheable but program or geometry inputs differ ${sp.flagged} | owned by design (per-object copies, MaterialOwnership.ts) ${sp.owned}`);
  L.push('  duplicate = equal at the snapshot. An owned copy is cloned per object on purpose so a fade, flash or tween cannot bleed onto its twins: merging it is not safe.');
  if (!a.hasGeometrySignatures) L.push('  (this record has no per-draw geometry signatures: only the program check ran)');
  if (a.flaggedGroups.length) L.push(`  flagged groups: ${a.flaggedGroups.map((g) => `${g.keyHash} x${g.materials}${g.programsDiffer ? ' programs' : ''}${g.geometryDiffers ? ' geometry' : ''}`).join(', ')}`);
  L.push(`refreshes/frame (material.id changes${m.twoPassRows ? ', two-pass rows included' : ''}): now ${m.refreshNow} (model re-sort check ${m.refreshNowModel})`);
  L.push(`  after merging the SAFE groups ${m.refreshAfterSafe}; after merging every equal-key group (not all safe) strict ${m.refreshAfter.strict}, share ${m.refreshAfter.share}, loose ${m.refreshAfter.loose}`);
  L.push(`  LOWER BOUND ${m.refreshAfter.state} (key 'state', ${m.distinct.state} distinct, textures ignored): sharing materials cannot reach it. three binds textures inside the uniform refresh,`);
  L.push('    so a draw that skips the refresh also skips the bind; it needs a split refresh/bind path (a three.js patch) or texture arrays / an atlas.');
  if (m.twoPassRows > 0) L.push(`  WARNING: ${m.twoPassRows} rows/frame are two-pass transparent DoubleSide draws without forceSinglePass: each row switches program, so sharing does not help them.`);
  L.push(`program switches/frame (model, the material's current program + object kind): now ${m.programSwitchesNow}; opaque list sorted by program ${m.programSwitchesSorted}`);
  const saved = Math.round((m.refreshNow - m.refreshAfterSafe) * 10) / 10;
  L.push(`  safe merge saves ${saved} refreshes/frame (order of magnitude ~${Math.round(saved * UPLOADED_PER_REFRESH)} uniform uploads/frame at the census log's whole-frame mean of ${UPLOADED_PER_REFRESH} per refresh); programs among rendered materials: ${a.distinctPrograms}`);
  L.push('');
  L.push(`${pad('subsystem', 17)} ${pad('', 6)}${padL('draws', 6)} ${padL('mats', 5)} ${padL('keys', 5)} ${padL('dupes', 6)} ${padL('refNow', 7)} ${padL('refShare', 9)}`);
  for (const r of a.bySubsystem) L.push(`${pad(r.subsystem, 17)} ${pad(r.owned ? 'owned' : '', 6)}${padL(r.draws, 6)} ${padL(r.materials, 5)} ${padL(r.distinctShare, 5)} ${padL(r.collapseShare, 6)} ${padL(r.refreshNow, 7)} ${padL(r.refreshAfterShare, 9)}`);
  L.push('');
  L.push(`top ${a.top.length} duplicate groups (materials, draws, subsystems, type, texture sources):`);
  a.top.forEach((g, i) => {
    const subs = Object.entries(g.subsystems).map(([k, v]) => `${k}:${v}`).join(' ');
    const tex = g.textures.map((t) => `${t.slot}=${t.sourceId.slice(0, 8)}${t.textures > 1 ? `x${t.textures}` : ''}${t.name ? `(${t.name})` : ''} ${t.w}x${t.h}`).join('; ') || 'no texture';
    const verdict = g.safe ? 'safe' : g.programsDiffer || g.geometryDiffers ? `FLAGGED${g.programsDiffer ? ' programs' : ''}${g.geometryDiffers ? ' geometry' : ''}` : g.cacheable < 2 ? 'owned' : 'owned+cacheable';
    L.push(`${padL(i + 1, 2)}. ${g.keyHash} x${g.materials} mats (${verdict}), ${g.draws} draws [${subs}] ${g.type} #${g.color || '-'} op${g.opacity}${g.transparent ? ' transp' : ''} | ${tex}`);
    if (g.creator) L.push(`      made by: ${g.creator}`);
    if (g.objects.length || g.names.length || g.userData.length) L.push(`      e.g. ${[...g.names.map((n) => `name=${n}`), ...g.objects.map((o) => `obj=${o}`), ...g.userData.slice(0, 1).map((u) => `ud=${u}`)].join(' ')}`);
  });
  if (a.textureSources.length) {
    L.push('');
    L.push('Texture Sources wrapped by 2+ Texture objects (rendered materials only):');
    for (const t of a.textureSources) L.push(`  ${t.sourceId.slice(0, 8)} x${t.textureObjects} ${t.w}x${t.h} ${t.name}`);
  }
  return L;
}

export const LIST_NAMES = ['opaque', 'transmissive', 'transparent'];

/* three-counters runtime: appended to node_modules/three/build/three.module.js by tools/lib/three-counters.ts, ONLY in a build made with
 * ACJS_THREE_COUNTERS=1. It is never part of a shipped bundle. Plain script text, no imports or exports: it is injected verbatim and also
 * evaluated by tests/verify-three-counters.ts. Every name starts with __tc so it cannot collide with three's own top-level names.
 *
 * Counters are COUNTS, never costs (docs/perf-lab.md section 1): each hook adds work of its own, so a counter build's frame times mean nothing.
 *
 * A "frame" is the span between two requestAnimationFrame callbacks of this module (the callback registers first, so it runs ahead of the game's
 * own and closes the previous frame before the game draws the next one). It holds one game frame only when the game draws once per rAF; each
 * record carries `renders` (top-level WebGLRenderer.render calls) so the reader can drop frames that drew nothing.
 *
 * window.__threeCounters: { schema, ringSize, frameNo, snapshot(n), reset(), cur() }. snapshot(n) answers the last n CLOSED frames, oldest first.
 */
var __TC_RING = 120;
var __TC_LIGHT_IDS = {
  ambientLightColor: 1, lightProbe: 1, sunLights: 1, sunLightShadows: 1, sunShadowMatrix: 1, sunShadowCascade: 1,
  directionalLights: 1, directionalLightShadows: 1, directionalShadowMatrix: 1, spotLights: 1, spotLightShadows: 1, spotLightMap: 1,
  spotLightMatrix: 1, pointLights: 1, pointLightShadows: 1, pointShadowMatrix: 1, hemisphereLights: 1, rectAreaLights: 1, ltc_1: 1, ltc_2: 1,
};
var __TC_OBJECT_NAMES = {
  modelViewMatrix: 1, normalMatrix: 1, modelMatrix: 1, projectionMatrix: 1, viewMatrix: 1, cameraPosition: 1, isOrthographic: 1,
  receiveShadow: 1, toneMappingExposure: 1, center: 1, bindMatrix: 1, bindMatrixInverse: 1, boneTexture: 1,
  batchingTexture: 1, batchingIdTexture: 1, batchingColorTexture: 1, logDepthBufFC: 1,
};
var __TC_BIT = { program: 1, camera: 2, materialId: 4, probeGrid: 8 };

function __tcFresh() {
  return {
    renders: 0,
    draws: 0, drawsMain: 0, drawsTarget: 0, drawsShadow: 0,
    batched: 0, instanced: 0, skinned: 0, transparent: 0, twoPass: 0, materials: 0,
    setProgram: 0, needsProgramChange: 0, why: {},
    getProgram: 0, getProgramEarlyOut: 0, getProgramAcquire: 0,
    refreshProgram: 0, refreshMaterial: 0, refreshLights: 0, refreshMaterialOnly: 0,
    trig: { program: 0, camera: 0, materialId: 0, probeGrid: 0 },
    refreshBy: { program: 0, camera: 0, materialId: 0, probeGrid: 0 },
    uploadCalls: 0, uploadCallsFlagged: 0, seq: 0, uploaded: 0, uploadedLights: 0, uploadedArrays: 0,
    markTrue: 0, markFalse: 0,
    pset: 0, psetHit: 0, psetObject: 0, psetMaterial: 0, psetBy: {},
    bindSwitch: 0, attrSetup: 0, morph: 0, clip: 0,
  };
}

var __tcG = typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : globalThis);
var __tcCur = __tcFresh();
var __tcRing = [];
var __tcHead = 0;
var __tcFrameNo = 0;
var __tcMats = new Set();
var __tcRf = 0;
var __tcStarted = false;
var __tcT0 = 0;

function __tcNow() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

function __tcFlush() {
  var c = __tcCur;
  c.materials = __tcMats.size;
  var now = __tcNow();
  c.ms = Math.round((now - __tcT0) * 100) / 100;
  __tcT0 = now;
  if (__tcRing.length < __TC_RING) __tcRing.push(c); else { __tcRing[__tcHead] = c; __tcHead = (__tcHead + 1) % __TC_RING; }
  __tcFrameNo++;
  __tcCur = __tcFresh();
  __tcMats = new Set();
}

function __tcSnapshot(n) {
  var all = [];
  for (var i = 0; i < __tcRing.length; i++) all.push(__tcRing[(__tcHead + i) % __tcRing.length]);
  var k = n === undefined ? all.length : Math.max(0, Math.min(all.length, Math.floor(n)));
  return all.slice(all.length - k);
}

function __tcReset() { __tcRing = []; __tcHead = 0; __tcFrameNo = 0; __tcCur = __tcFresh(); __tcMats = new Set(); }

function __tcTick() {
  __tcFlush();
  __tcRaf(__tcTick);
}

function __tcRaf(fn) {
  if (typeof __tcG.requestAnimationFrame === 'function') __tcG.requestAnimationFrame(fn); else setTimeout(fn, 16);
}

function __tcStart() {
  if (__tcStarted) return;
  __tcStarted = true;
  __tcT0 = __tcNow();
  __tcG.__threeCounters = {
    schema: 1, ringSize: __TC_RING,
    get frameNo() { return __tcFrameNo; },
    snapshot: __tcSnapshot, reset: __tcReset, cur: function () { return __tcCur; },
  };
  __tcRaf(__tcTick);
}

function __tcInc(map, key) { map[key] = (map[key] || 0) + 1; }

// ---- hooks (each is called from one injected site in three.module.js)

/** WebGLRenderer.render (top level; a nested render from an onBeforeRender hook counts too). */
function __tcRender() { __tcStart(); __tcCur.renders++; }

/** renderBufferDirect entry. `scene === null` is how three's own shadow map calls it (WebGLShadowMap.renderObject). */
function __tcDraw(scene, renderTarget, object, material) {
  __tcStart();
  var c = __tcCur;
  c.draws++;
  if (scene === null) c.drawsShadow++; else if (renderTarget !== null) c.drawsTarget++; else c.drawsMain++;
  if (object.isBatchedMesh) c.batched++;
  if (object.isInstancedMesh) c.instanced++;
  if (object.isSkinnedMesh) c.skinned++;
  if (material.transparent === true) c.transparent++;
  __tcMats.add(material.id);
}

/** renderObject, just before renderBufferDirect: a transparent double-sided material is drawn twice, bumping material.version each time. */
function __tcTwoPass(material) {
  if (material.transparent === true && material.side === 2 && material.forceSinglePass === false) __tcCur.twoPass++;
}

function __tcSetProgram() { __tcCur.setProgram++; __tcRf = 0; }

/**
 * After the needsProgramChange chain: why it came out true. This re-evaluates the chain in three's own order (it only reads), so the first
 * matching reason is the one three's else-if chain took. `vm` = material.version differed from the cached one before the chain ran.
 */
function __tcWhy(vm, mp, material, object, lights, colorSpace, envMap, fog, vertexAlphas, vertexTangents, morphTargets, morphNormals, morphColors, toneMapping, morphTargetsCount, clipping, probeGridCount) {
  var c = __tcCur;
  c.needsProgramChange++;
  var r;
  if (vm) r = 'materialVersion';
  else if (mp.needsLights && (mp.lightsStateVersion !== lights.state.version)) r = 'lightsVersion';
  else if (mp.outputColorSpace !== colorSpace) r = 'outputColorSpace';
  else if (object.isBatchedMesh && mp.batching === false) r = 'batching';
  else if (!object.isBatchedMesh && mp.batching === true) r = 'batching';
  else if (object.isBatchedMesh && mp.batchingColor === true && object._colorsTexture === null) r = 'batchingColor';
  else if (object.isBatchedMesh && mp.batchingColor === false && object._colorsTexture !== null) r = 'batchingColor';
  else if (object.isInstancedMesh && mp.instancing === false) r = 'instancing';
  else if (!object.isInstancedMesh && mp.instancing === true) r = 'instancing';
  else if (object.isSkinnedMesh && mp.skinning === false) r = 'skinning';
  else if (!object.isSkinnedMesh && mp.skinning === true) r = 'skinning';
  else if (object.isInstancedMesh && mp.instancingColor === true && object.instanceColor === null) r = 'instancingColor';
  else if (object.isInstancedMesh && mp.instancingColor === false && object.instanceColor !== null) r = 'instancingColor';
  else if (object.isInstancedMesh && mp.instancingMorph === true && object.morphTexture === null) r = 'instancingMorph';
  else if (object.isInstancedMesh && mp.instancingMorph === false && object.morphTexture !== null) r = 'instancingMorph';
  else if (mp.envMap !== envMap) r = 'envMap';
  else if (material.fog === true && mp.fog !== fog) r = 'fog';
  else if (mp.numClippingPlanes !== undefined && (mp.numClippingPlanes !== clipping.numPlanes || mp.numIntersection !== clipping.numIntersection)) r = 'clippingPlanes';
  else if (mp.vertexAlphas !== vertexAlphas) r = 'vertexAlphas';
  else if (mp.vertexTangents !== vertexTangents) r = 'vertexTangents';
  else if (mp.morphTargets !== morphTargets) r = 'morphTargets';
  else if (mp.morphNormals !== morphNormals) r = 'morphNormals';
  else if (mp.morphColors !== morphColors) r = 'morphColors';
  else if (mp.toneMapping !== toneMapping) r = 'toneMapping';
  else if (mp.morphTargetsCount !== morphTargetsCount) r = 'morphTargetsCount';
  else if (!!mp.lightProbeGrid !== (probeGridCount > 0)) r = 'lightProbeGrid';
  else r = 'unknown';
  __tcInc(c.why, r);
}

/** getProgram: kind 0 = called, 1 = early out (same program and light state), 2 = a program was acquired from the program cache. */
function __tcGp(kind) {
  var c = __tcCur;
  if (kind === 0) c.getProgram++; else if (kind === 1) c.getProgramEarlyOut++; else c.getProgramAcquire++;
}

/** A trigger that sets refreshMaterial (non-exclusive): 'program' (useProgram switched), 'camera', 'materialId', 'probeGrid'. */
function __tcRefresh(why) { __tcCur.trig[why]++; __tcRf |= __TC_BIT[why]; }

/** The final refresh flags of a setProgram call, read just before `if ( refreshMaterial )`. */
function __tcFinal(refreshProgram, refreshMaterial, refreshLights) {
  var c = __tcCur;
  if (refreshProgram) c.refreshProgram++;
  if (refreshMaterial) {
    c.refreshMaterial++;
    if (!refreshProgram) c.refreshMaterialOnly++;
    var b = __tcRf;
    c.refreshBy[(b & 1) ? 'program' : (b & 2) ? 'camera' : (b & 4) ? 'materialId' : 'probeGrid']++;
  }
  if (refreshLights) c.refreshLights++;
}

/**
 * The uniform sequence about to be passed to WebGLUniforms.upload; answered unchanged. `flagged` = the `uniformsNeedUpdate` ShaderMaterial path
 * (the second call site), otherwise the refreshMaterial path. `uploaded` counts entries whose `needsUpdate !== false` (the ones upload() sets);
 * a top-level entry for a struct array (sunLights ...) counts once. `uploadedArrays` = pure arrays (`size` set), which three never caches.
 */
function __tcSeq(seq, values, flagged) {
  var c = __tcCur;
  if (flagged) c.uploadCallsFlagged++; else c.uploadCalls++;
  c.seq += seq.length;
  for (var i = 0, n = seq.length; i !== n; ++i) {
    var u = seq[i], v = values[u.id];
    if (v.needsUpdate !== false) {
      c.uploaded++;
      if (__TC_LIGHT_IDS[u.id] === 1) c.uploadedLights++;
      if (u.size !== undefined) c.uploadedArrays++;
    }
  }
  return seq;
}

/** markUniformsLightsNeedsUpdate( uniforms, value ). */
function __tcMark(value) { if (value) __tcCur.markTrue++; else __tcCur.markFalse++; }

/** WebGLUniforms.setValue( gl, name, ... ): `hit` = the program has that uniform (a miss does nothing). */
function __tcPSet(hit, name) {
  var c = __tcCur;
  c.pset++;
  if (!hit) return;
  c.psetHit++;
  if (__TC_OBJECT_NAMES[name] === 1) { c.psetObject++; __tcInc(c.psetBy, name); } else c.psetMaterial++;
}

/** WebGLBindingStates.setup: kind 0 = the bound VAO changed, 1 = the attribute bindings were rebuilt. */
function __tcBind(kind) { if (kind === 0) __tcCur.bindSwitch++; else __tcCur.attrSetup++; }

function __tcMorph() { __tcCur.morph++; }
function __tcClip() { __tcCur.clip++; }

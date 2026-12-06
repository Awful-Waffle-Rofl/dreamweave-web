/*
 * three-texonly runtime: appended to the end of three.module.js by tools/lib/three-texonly.ts. It runs in the module scope of three.module.js (so it
 * reads ShaderLib and UniformsLib directly) and is called from the hooks that transform adds to WebGLRenderer.setProgram.
 *
 * WHAT IT DOES. three r186 refreshes and re-uploads ALL of a material's uniforms whenever material.id differs from the previous draw's. For a run of
 * materials that share a program and differ only in their textures, that is a JS walk that changes no uniform except the sampler bindings. With
 * `renderer.textureOnlySwitch = true`, a draw whose only refresh trigger is that id switch SKIPS the walk when a digest of the incoming material equals
 * the digest taken at the last full upload, and does only what the walk would have changed: it copies the map and alphaMap slots (value and transform)
 * into the material's uniforms, syncs receiveShadow, and uploads EVERY sampler uniform of the program's list, in the same sequence order and from the
 * incoming material's own uniform value, so texture units and bindings come out exactly as the full path leaves them (the units three allocates before the
 * hook, for shadow maps and the like, are already taken: the hook runs after resetTextureUnits and that block). Every other draw takes three's own path unchanged.
 *
 * WHEN IT APPLIES (all must hold; anything else is a full refresh):
 *  - the flag is on, the draw refreshes ONLY because the material id changed (no program switch, no camera change, no needsProgramChange, no light-probe
 *    grid, no clipping), and a snapshot of the last full upload is valid (it is dropped wherever three sets _currentMaterialId = -1);
 *  - the material is a MeshLambertMaterial or MeshBasicMaterial, and every uniform its program uploads is one of: the digested material fields (opacity,
 *    diffuse, emissive, alphaTest, the map and alphaMap transforms, the fog uniforms), the 12 light uniforms three itself skips while refreshLights is
 *    false, a sampler (map and alphaMap, or a custom sampler added by onBeforeCompile: every sampler is replayed, see below), or a custom uniform added by
 *    onBeforeCompile (compared by value); any other uniform, or a three library sampler (envMap, aoMap, bumpMap, ...), makes the material's list ineligible;
 *  - the digest of the incoming material (read live, after every onBeforeRender hook has run) equals the snapshot taken at the last full upload.
 *
 * VERIFY MODE (`renderer.textureOnlyVerify = true` with the switch on): nothing is skipped. Each draw that WOULD have been texture-only runs three's full
 * path, and every non-sampler uniform it uploads is checked against the contract: a setter cache miss (a gl.uniform call was issued) or a changed
 * flattened array value is a violation, logged with the material names and counted in renderer.textureOnlyStats.violations.
 */

const __TO_SAMPLER_TYPES = new Set( [ 0x8b5e, 0x8d66, 0x8dca, 0x8dd2, 0x8b62, 0x8b5f, 0x8dcb, 0x8dd3, 0x8b60, 0x8dcc, 0x8dd4, 0x8dc5, 0x8dc1, 0x8dcf, 0x8dd7, 0x8dc4 ] );
/** Uniforms whose value the digest covers (their material fields are read live and compared with the snapshot). */
const __TO_DIGESTED = new Set( [ 'opacity', 'diffuse', 'emissive', 'alphaTest', 'mapTransform', 'alphaMapTransform', 'fogColor', 'fogNear', 'fogFar', 'fogDensity' ] );
/** The light uniforms markUniformsLightsNeedsUpdate flags; with refreshLights false three skips every one of them (needsUpdate === false). */
const __TO_LIGHT_FLAGGED = new Set( [ 'ambientLightColor', 'lightProbe', 'sunLights', 'sunLightShadows', 'directionalLights', 'directionalLightShadows', 'pointLights', 'pointLightShadows', 'spotLights', 'spotLightShadows', 'rectAreaLights', 'hemisphereLights' ] );

/** Class of a uniform list per list array (a new array is made whenever three rebuilds the list, which drops the entry with it). */
const __toInfos = new WeakMap();
/** The last flattened value of each array uniform three uploaded, for verify mode (array setters keep no cache). */
const __toShadows = new WeakMap();

const __TO_VIOLATION_CAP = 200;

function __toName( material ) {

	return material.name || ( material.type + '#' + material.id );

}

/** Per-renderer state; defines the renderer's switches and stats. */
function __toInit( renderer ) {

	const st = {
		on: false, verifyFlag: false, vp: false, valid: false,
		snap: [], live: [], snapSig: '', snapMat: null,
		vNow: false, vPrev: '', vBefore: [], vMat: null,
		stats: { skipped: 0, full: 0, eligibleVerified: 0, violations: 0, reasons: {}, log: [] },
	};

	const sync = () => { st.valid = false; st.vp = st.on && st.verifyFlag; st.vNow = false; };

	Object.defineProperty( renderer, 'textureOnlySwitch', {
		get: () => st.on,
		set: ( v ) => { st.on = !! v; sync(); },
		enumerable: true, configurable: true,
	} );
	Object.defineProperty( renderer, 'textureOnlyVerify', {
		get: () => st.verifyFlag,
		set: ( v ) => { st.verifyFlag = !! v; sync(); },
		enumerable: true, configurable: true,
	} );
	Object.defineProperty( renderer, 'textureOnlyStats', { get: () => st.stats, enumerable: true, configurable: true } );
	renderer.resetTextureOnlyStats = () => { st.stats = { skipped: 0, full: 0, eligibleVerified: 0, violations: 0, reasons: {}, log: [] }; };

	return st;

}

function __toReason( st, why ) {

	const r = st.stats.reasons;
	r[ why ] = ( r[ why ] || 0 ) + 1;

}

/**
 * Append the numbers `v` uploads as (a uniform's .value) to `out` from index `n`; answers the new length, or -1 for a value of a kind this module does not
 * model (a texture, null, an unknown object), which makes the whole material ineligible.
 */
function __toFlat( v, out, n ) {

	if ( typeof v === 'number' ) { out[ n ++ ] = v; return n; }
	if ( typeof v === 'boolean' ) { out[ n ++ ] = v ? 1 : 0; return n; }
	if ( v === null || typeof v !== 'object' || v.isTexture === true ) return - 1;

	if ( Array.isArray( v ) || ArrayBuffer.isView( v ) ) {

		out[ n ++ ] = v.length;
		for ( let i = 0; i < v.length; i ++ ) {

			n = __toFlat( v[ i ], out, n );
			if ( n < 0 ) return - 1;

		}

		return n;

	}

	if ( v.isColor === true ) { out[ n ++ ] = v.r; out[ n ++ ] = v.g; out[ n ++ ] = v.b; return n; }

	if ( v.elements !== undefined ) {

		const e = v.elements;
		for ( let i = 0; i < e.length; i ++ ) out[ n ++ ] = e[ i ];
		return n;

	}

	if ( typeof v.x === 'number' && typeof v.y === 'number' ) {

		out[ n ++ ] = v.x; out[ n ++ ] = v.y;
		if ( v.z !== undefined ) out[ n ++ ] = v.z;
		if ( v.w !== undefined ) out[ n ++ ] = v.w;
		return n;

	}

	return - 1;

}

/** Classify a program's uniform list for a material (cached per list array). `ok` false means: never texture-only. */
function __toInfo( list, material ) {

	let info = __toInfos.get( list );
	if ( info !== undefined ) return info;

	const lib = ( material.isMeshLambertMaterial ? ShaderLib.lambert : ShaderLib.basic ).uniforms;
	const samplers = [], customs = [];
	let ok = true, sig = '', bad = '', hasMT = false, hasAMT = false, hasFog = false;

	for ( let i = 0; i < list.length; i ++ ) {

		const u = list[ i ];
		const id = u.id;
		sig += id + ',';

		if ( u.seq !== undefined ) {

			// A StructuredUniform (a GLSL struct): only the light uniforms three skips are allowed; a custom struct is not flattened here.
			if ( ! __TO_LIGHT_FLAGGED.has( id ) ) { if ( ok ) bad = 'struct:' + id; ok = false; }

		} else if ( __TO_SAMPLER_TYPES.has( u.type ) ) {

			if ( id === 'map' || id === 'alphaMap' ) {

				samplers.push( u );

			} else if ( id in lib || id in UniformsLib.lights ) {

				// a three sampler with companion uniforms nothing here models (envMap, aoMap, bumpMap, ...)
				if ( ok ) bad = 'sampler:' + id;
				ok = false;

			} else {

				// A custom sampler (a shader patch's detail map, a sun shadow map of its own, a noise texture): it needs no digest, because the skip replays every
				// sampler of the list, in list order, from the incoming material's OWN uniform value, exactly as the full upload does. Whatever the uniform holds
				// now (a shared object another material or a frame hook changed, a per-material texture) is what gets bound, so identity never has to be compared.
				samplers.push( u );

			}

		} else if ( __TO_DIGESTED.has( id ) || __TO_LIGHT_FLAGGED.has( id ) ) {

			// covered by the digest, or skipped by three itself while refreshLights is false
			// Three writes these three only under a guard (material.map, material.alphaMap, fog && material.fog); with the guard false the program still holds the
			// material's STALE value, which the digest does not see, so __toDigest refuses such a material (see there).
			if ( id === 'mapTransform' ) hasMT = true;
			else if ( id === 'alphaMapTransform' ) hasAMT = true;
			else if ( id === 'fogColor' ) hasFog = true;

		} else if ( id in lib || id in UniformsLib.lights ) {

			if ( ok ) bad = 'lib:' + id;
			ok = false; // a three uniform nothing here models (envMap, bumpMap, the shadow matrices of a shadow-receiving material, ...)

		} else {

			customs.push( id );

		}

	}

	info = { ok, samplers, customs, sig, bad, hasMT, hasAMT, hasFog };
	__toInfos.set( list, info );
	return info;

}

/**
 * Write the digest of `material` as it would be uploaded now into `out`; answers its length, or -1 when something in it cannot be modelled.
 * Reads the live fields (after every onBeforeRender hook), applying refreshUniformsCommon's own arithmetic.
 */
function __toDigest( material, mu, info, fog, exposure, out ) {

	let n = 0;

	// A guarded uniform that is in the program's list while its guard is false is uploaded from the material's own stale value, which no digest field holds.
	if ( ( info.hasMT && ! material.map ) || ( info.hasAMT && ! material.alphaMap ) || ( info.hasFog && ! ( fog && material.fog === true ) ) ) return - 1;

	out[ n ++ ] = material.opacity;
	const c = material.color;
	out[ n ++ ] = c.r; out[ n ++ ] = c.g; out[ n ++ ] = c.b;

	const e = material.emissive;

	if ( e ) {

		const k = material.emissiveIntensity;
		out[ n ++ ] = e.r * k; out[ n ++ ] = e.g * k; out[ n ++ ] = e.b * k;

	} else {

		out[ n ++ ] = 0; out[ n ++ ] = 0; out[ n ++ ] = 0;

	}

	out[ n ++ ] = material.alphaTest > 0 ? material.alphaTest : 0;
	out[ n ++ ] = exposure;

	if ( fog && material.fog === true ) {

		const fc = fog.color;
		out[ n ++ ] = fog.isFog ? 2 : ( fog.isFogExp2 ? 3 : 1 );
		out[ n ++ ] = fc.r; out[ n ++ ] = fc.g; out[ n ++ ] = fc.b;
		out[ n ++ ] = fog.isFog ? fog.near : ( fog.isFogExp2 ? fog.density : 0 );
		out[ n ++ ] = fog.isFog ? fog.far : 0;

	} else {

		out[ n ++ ] = 0;

	}

	const map = material.map;

	if ( map ) {

		if ( map.matrixAutoUpdate === true ) map.updateMatrix();
		const el = map.matrix.elements;
		out[ n ++ ] = 1;
		for ( let i = 0; i < 9; i ++ ) out[ n ++ ] = el[ i ];

	} else {

		out[ n ++ ] = 0;

	}

	const am = material.alphaMap;

	if ( am ) {

		if ( am.matrixAutoUpdate === true ) am.updateMatrix();
		const el = am.matrix.elements;
		out[ n ++ ] = 1;
		for ( let i = 0; i < 9; i ++ ) out[ n ++ ] = el[ i ];

	} else {

		out[ n ++ ] = 0;

	}

	const customs = info.customs;

	for ( let i = 0; i < customs.length; i ++ ) {

		const u = mu[ customs[ i ] ];
		if ( u === undefined || u.needsUpdate === false ) return - 1;
		n = __toFlat( u.value, out, n );
		if ( n < 0 ) return - 1;

	}

	out.length = n;
	return n;

}

function __toSame( a, b ) {

	const n = a.length;
	if ( b.length !== n ) return false;
	for ( let i = 0; i < n; i ++ ) if ( a[ i ] !== b[ i ] ) return false;
	return true;

}

/**
 * Called from setProgram once per draw (when the switch is on), right before three decides whether to refresh the material's uniforms.
 * Answers true when it already did the texture-only update, which makes the caller set refreshMaterial = false.
 */
function __toTry( st, renderer, material, props, mu, pu, object, gl, textures, fog, needsProgramChange, refreshProgram, refreshMaterial, refreshLights, probeGrids, clipping, getList ) {

	if ( refreshMaterial !== true ) return false; // same material as the last draw: three uploads nothing, and neither do we

	const lambert = material.isMeshLambertMaterial === true;
	let info = null, n = - 1;

	if ( lambert || material.isMeshBasicMaterial === true ) {

		const list = getList( props );
		info = __toInfo( list, material );
		if ( info.ok ) n = __toDigest( material, mu, info, fog, renderer.toneMappingExposure, st.live );

	}

	let why = 'class';
	if ( info !== null ) why = ! info.ok ? 'list' : ( n < 0 ? 'digest' : '' );

	// Which uniform (or material class) made a refresh ineligible: counted beside the plain reason, as 'list:<kind>:<uniform>' and 'class:<material type>'.
	if ( why === 'list' ) __toReason( st, 'list:' + info.bad ); else if ( why === 'class' ) __toReason( st, 'class:' + material.type );

	if ( why === '' ) {

		if ( refreshProgram || refreshLights ) why = 'programOrCamera';
		else if ( needsProgramChange ) why = 'programChange';
		else if ( probeGrids > 0 ) why = 'probeGrid';
		else if ( clipping ) why = 'clipping';
		else if ( ! st.valid ) why = 'noSnapshot';
		else if ( info.sig !== st.snapSig ) why = 'uniformSet';
		else if ( ! __toSame( st.live, st.snap ) ) why = 'digestChanged';

	}

	if ( why === '' ) {

		if ( st.vp ) {

			// verify: the full path runs; Pre and Post check what it uploads
			st.vNow = true;
			st.vPrev = st.snapMat !== null ? __toName( st.snapMat ) : '?';
			st.vMat = material;
			st.stats.eligibleVerified ++;
			st.snapMat = material;
			return false;

		}

		// The texture-only update: what refreshUniformsCommon does for the two slots, then the sampler uploads in sequence order.
		const map = material.map, am = material.alphaMap;

		if ( map ) { mu.map.value = map; mu.mapTransform.value.copy( map.matrix ); }
		if ( am ) { mu.alphaMap.value = am; mu.alphaMapTransform.value.copy( am.matrix ); }
		if ( material.alphaTest > 0 ) mu.alphaTest.value = material.alphaTest;

		props.receiveShadow = object.receiveShadow;
		pu.setValue( gl, 'receiveShadow', object.receiveShadow );

		const samplers = info.samplers;

		for ( let i = 0; i < samplers.length; i ++ ) {

			const u = samplers[ i ];
			const v = mu[ u.id ];
			if ( v.needsUpdate !== false ) u.setValue( gl, v.value, textures );

		}

		st.snapMat = material;
		st.stats.skipped ++;
		return true;

	}

	// A full refresh follows: it becomes the snapshot when the material is one this module models.
	__toReason( st, why );
	st.stats.full ++;

	if ( info !== null && info.ok && n >= 0 && ! clipping && probeGrids === 0 ) {

		const t = st.snap; st.snap = st.live; st.live = t;
		st.snapSig = info.sig;
		st.snapMat = material;
		st.valid = true;

	} else {

		st.valid = false;

	}

	return false;

}

/** Verify mode, before three's upload: remember the setter caches (singles), and check the array uniforms against their last uploaded value. */
function __toPre( st, gl, list, mu, material ) {

	if ( material.isMeshLambertMaterial !== true && material.isMeshBasicMaterial !== true ) return;

	const before = st.vBefore;
	before.length = 0;

	for ( let i = 0; i < list.length; i ++ ) {

		const u = list[ i ];
		const v = mu[ u.id ];
		if ( __TO_SAMPLER_TYPES.has( u.type ) || v === undefined || v.needsUpdate === false || u.cache === undefined ) { before.push( null ); continue; }

		if ( u.size !== undefined ) {

			// A PureArrayUniform keeps no cache: compare the flattened value with the one it was last given.
			const flat = [];
			const len = __toFlat( v.value, flat, 0 );
			const prev = __toShadows.get( u );
			if ( st.vNow && prev !== undefined && ( len < 0 || ! __toSame( flat, prev ) ) ) __toViolation( st, u.id, 'array value changed' );
			__toShadows.set( u, len < 0 ? [] : flat );
			before.push( null );

		} else {

			before.push( Array.prototype.slice.call( u.cache ) );

		}

	}

}

/** Verify mode, after three's upload: a single uniform whose setter cache moved issued a gl.uniform call. */
function __toPost( st, list ) {

	if ( ! st.vNow ) return;

	const before = st.vBefore;

	for ( let i = 0; i < list.length; i ++ ) {

		const b = before[ i ];
		if ( b === null || b === undefined ) continue;
		const u = list[ i ];
		const after = u.cache;
		let miss = after.length !== b.length;
		for ( let k = 0; ! miss && k < b.length; k ++ ) if ( after[ k ] !== b[ k ] ) miss = true;
		if ( miss ) __toViolation( st, u.id, 'setter cache miss' );

	}

	st.vNow = false;

}

function __toViolation( st, uniform, kind ) {

	st.stats.violations ++;
	const rec = { uniform, kind, material: __toName( st.vMat ), previous: st.vPrev };
	if ( st.stats.log.length < __TO_VIOLATION_CAP ) st.stats.log.push( rec );
	if ( st.stats.violations <= 20 ) console.warn( '[three-texonly] contract violation: uniform ' + uniform + ' (' + kind + ') uploading ' + rec.material + ' after ' + rec.previous );

}

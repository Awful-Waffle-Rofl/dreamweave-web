/**
 * Records the part-translucency ramp of the three.js `PhysicsScriptPlayer` (a TransparentPart hook, `TransparentPartHook::Execute @ 00526cc0`): the value a part holds `elapsed`
 * seconds after the hook fired, for a table of (start, end, time) ramps. The expected values of tests/verify-acgl2-static-anim.ts (C3-z: acgl2's StaticAnimations ramps the
 * translucency of a held static's part) are THIS output, taken from origin/acgl2 f4c56d02, where a static's TransparentPart hook ran through this player on the static's three
 * mesh. The ramp functions this reads (`addRamp`, `processHooks`) are unchanged by C3-z, so the same output comes from any later commit; the file written was recorded at f4c56d02.
 *
 *   npx tsx tools/record-part-translucency-golden.ts > tests/fixtures/acgl2-part-translucency-ramp-golden.json
 *
 * Per sample: a fresh player and a fresh anchor with `part_<n>`, the script's one step at t = 0, then ONE `update(elapsed)`; the part's translucency is the value (1 when the part is marked hidden).
 */
import { Mesh, BufferGeometry, MeshBasicMaterial, Object3D } from 'three';
import { AnimationHookType } from '@ac/dat-parser';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { DEFAULT_TRANSLUCENCY, PART_HIDDEN_KEY, PART_TRANSLUCENCY_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';

/** (start, end, time): the pulses of the shipped statics (0x03000a91: 0 -> 1 then 1 -> 0 over 2 s; the others over 0.33 to 1.33 s), a ramp shorter than F_EPSILON, and a partial one. */
const RAMPS: Array<[number, number, number]> = [[0, 1, 2], [1, 0, 2], [0, 1, 0.33], [1, 0, 1.33], [0.25, 0.75, 1], [0, 1, 0.0001]];
/** Seconds after the hook fired: before the end, at it and past it. */
const ELAPSED = [0, 0.05, 0.1, 0.33, 0.5, 1, 1.33, 1.5, 2, 3];
const PART = 0;

function sample(from: number, to: number, time: number, elapsed: number): number {
  const player = new PhysicsScriptPlayer({
    spellEffects: {} as never, soundPlayer: {} as never, loadEmitterInfo: () => null, getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
  } as never);
  const root = new Object3D();
  const part = new Object3D();
  part.name = `part_${PART}`;
  part.add(new Mesh(new BufferGeometry(), new MeshBasicMaterial()));
  root.add(part);
  const script = { id: 0x33000097, steps: [{ startTime: 0, hook: { hookType: AnimationHookType.TransparentPart, direction: 0, part: PART, start: from, end: to, time } }] } as never;
  player.play(script, scriptAnchor(root));
  if (elapsed > 0) player.update(elapsed);
  // CPhysicsPart::SetTranslucency @ 0050e670: 1 = the part is not drawn (the hidden mark, no value written); 0 is the default (no value written unless it replaced another).
  if (part.userData[PART_HIDDEN_KEY]) return 1;
  return (part.userData[PART_TRANSLUCENCY_KEY] as number | undefined) ?? DEFAULT_TRANSLUCENCY;
}

const out = { elapsed: ELAPSED, ramps: RAMPS.map(([from, to, time]) => ({ from, to, time, values: ELAPSED.map((e) => sample(from, to, time, e)) })) };
process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);

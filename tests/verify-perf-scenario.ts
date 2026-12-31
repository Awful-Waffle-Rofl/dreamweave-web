/**
 * perf-lab PR1: the scenario library (tools/lib/perf-scenario.ts, tools/perf-scenario.ts, perf-lab/). No browser:
 * the page tasks run against a fake page, and applyPinsJs runs in a vm with a fake window (acDebug + __ac) that records its calls.
 */
import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { goCoordsToCell, goCoordsToGlobal, goCoordsFromGlobal } from '../packages/shared/src/goarrow/coordinates.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { acHeadingFromQuaternion } from '../packages/renderer/src/scene/AcHeading.ts';
import {
  SCENARIO_DIR, SETS_FILE, BOOM_RETRY_ATTEMPTS, BOOM_RETRY_INTERVAL_MS, applyPinsJs, boomShort, rezoomJs, applyPinsTask, gotoFailureText, gotoScenarioTask, waitForRealmArrival, REALM_ARRIVE_TIMEOUT_MS, judgePins, parseTeleport, readPinsJs, readPinsTask, listScenarioNames, loadScenario, loadSet, needsLocalOnly, parseScenario, readSets, quatForCompass,
  serializeScenario, telelocFor, validateScenario, yawForCompass, type PerfScenario, type PinState,
} from '../tools/lib/perf-scenario.ts';
import { crowdScenarioFiles } from '../tools/gen-crowd-scenarios.ts';
import { COMBAT_NAME, COMBAT_SETTLE_MS, CREATURES, FAR_BAND_M, FRONT_M, LAYOUT_X2, NEAR_BAND_M, NEAR_COUNT, REPLAY_NAME, X2_COMBAT_NAME, X2_CROWD_ID, X2_NAME, mlFightReplayCombatFile, mlFightReplayFile, placeAll } from '../tools/gen-ml-fight-replay.ts';
import { COMBAT_ENGAGE_M, COMBAT_MIN_ENGAGED, COMBAT_PREP, COMBAT_RESTORE, COMBAT_START } from '../tools/lib/combat-gate.ts';
import { dropUnrestorable, nothingToRestore, parseRestoreArgs, restorable, restoreGameUrl, restoreSession } from '../tools/perf-crowd-restore.ts';
import { gameUrl, ownFilesPageUrl } from '../tools/lib/game-session.ts';
import { perfLoginUrl } from '../tools/lib/perf-login-url.ts';
import { cmdCheck, cmdImport, cmdList } from '../tools/perf-scenario.ts';
import { CrowdTargetError, SPAWN_FRONT_M, assertLocalCrowdTarget, godOwedPath, planSpawns, restoreOwedPath, scenarioOrigin, worldToCell } from '../tools/lib/crowd-spawn.ts';
import { cameraZoomToJs } from '../tools/lib/camera-pins.ts';
import { readPopulationJs, type PopObject } from '../tools/lib/population.ts';
import { snapshotCrowdTask, resetFixedCrowdMemory } from '../tools/lib/crowd-spawn.ts';
import { judgeCombat } from '../tools/lib/combat-gate.ts';
import { farLimitBoom } from '../packages/renderer/src/dreamweave/perf/cameraFarLimit.ts';
import { RealmError, parseRealmLine, restoreRealmTask } from '../tools/lib/perf-realm.ts';
import { sweepNames } from '../tools/gen-particle-sweep.ts';

const SEEDS = ['a9b4-census', 'a9b4-census-classic', 'a9b4-census-low', 'a9b4-census-medium', 'autoplay-fight', 'crowd-ml-n40-day-classic', 'crowd-ml-n40-day-low', 'crowd-ml-n40-day-medium', 'crowd-npcs', 'drift-hub-east', 'drift-hub-wall', 'dungeon-1', 'dungeon-1-east', 'dungeon-1-medium', 'eastham-square', 'eastham-square-classic', 'eastham-square-low', 'eastham-square-medium', 'far-interior-hill-classic', 'holtburg-away', 'holtburg-town-view', 'inn-a9b4', 'inn-a9b4-classic', 'inn-a9b4-low', 'inn-a9b4-medium', 'ml-fight', 'ml-fight-replay', 'ml-fight-replay-combat', 'ml-fight-replay-x2', 'ml-fight-replay-x2-combat', 'tent-a1a4', 'tent-a1a4-h120', 'tent-a1a4-h195', 'tent-a1a4-h345', 'tent-a1a4-h96', 'tower-5950', 'town-40fps', 'town-hub-west', 'town-hub-west-rain', 'town-noon'];
/** The nine scenarios tools/gen-crowd-scenarios.ts writes (the crowd perf matrix); every per-scenario check below runs over them too. */
const CROWD_MATRIX = ['crowd-ml-n0-day', 'crowd-ml-n0-night', 'crowd-ml-n20-day', 'crowd-ml-n20-night', 'crowd-ml-n40-day', 'crowd-ml-n40-night', 'crowd-exc-n0', 'crowd-exc-n20', 'crowd-exc-n40'];
/** The eleven density-realm (control 0 and ten steps) scenarios tools/gen-ml-fight-replay.ts writes (tests/verify-perf-density.ts pins them). */
const DENSITY = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120].map((n) => `ml-density-${n}`);
const DENSITY_COMBAT = [50, 100, 120].map((n) => `ml-density-${n}-combat`);
const DENSITY_DUP_COMBAT = [113, 114, 115].map((r) => `ml-density-100-combat-r${r}`);
/** The eighteen particle-sweep scenarios tools/gen-particle-sweep.ts writes (tests/verify-perf-particle-sweep.ts pins them). */
const PARTICLE_SWEEP = sweepNames();
/** The twelve realm-baked twins tools/gen-realm-scenes.ts writes, and the prep-only scenario that makes the server read their realms (tests/verify-perf-realm-scenes.ts pins them). */
const REALM_SCENES_FILES = ['crowd-npcs', 'autoplay-fight', 'crowd-exc-n20', 'crowd-exc-n40', 'crowd-ml-n20-day', 'crowd-ml-n20-night', 'crowd-ml-n40-day', 'crowd-ml-n40-night', 'ml-fight-replay', 'ml-fight-replay-combat', 'ml-fight-replay-x2', 'ml-fight-replay-x2-combat'].map((n) => `${n}-realm`).concat('realm-reload');
/** The two night twins of the High sky scenes (the Veil stands in at night only; the acgl2 sky A/B and frozen twin use them). */
const SKY_NIGHT = ['eastham-square-night', 'inn-a9b4-night'];
/** The two owner-reported acgl2 bug spots (2026-12-13): a doorway and an archway seen from outdoors. */
const OWNER_BUGS = ['door-hill-a9b4', 'door-th-0', 'door-th-0-back', 'door-th-in15', 'door-th-out15', 'owner-bug-cottage-doorway', 'owner-bug-seethrough'];
/** The rain twin of the eastham sky scene (Rainy day group inside the storm window, sky emitters shown): the live sky particle check's scenario. */
const SKY_RAIN = ['eastham-square-rain'];
const SKY_SUN = ['eastham-square-sun'];
/** W4: the god rays cost scene (the sun in the picture over the tree line, Clear day group, tod 0.78). */
const GOD_RAYS = ['eastham-square-godrays'];
// The Multiple Pass Alpha live check's forest views (tools/acgl2-multipass-alpha-live.ts): landblock 0x34DA, facing north, east and west.
const FOREST = ['forest-34da-e', 'forest-34da-n', 'forest-34da-w'];
/** The seven milestone A/B scenes (tools/acgl2-milestone-shots.ts; docs/acgl2-milestone.md): one per watch-list item that has no scenario of its own. */
const MILESTONE = ['ms-drift-hub', 'ms-drift-021e', 'ms-drift-026e', 'ms-hand-cast', 'ms-magma-006e', 'ms-pulse-statics', 'ms-sky-particles-night'];
/** The Enhanced water scenes: the Holtburg river bank and the sea coast on Low (level 1, E11: the water on/off A/B) and on Medium (level 2, E12: the level 2 on/off A/B), and their screenshots. */
const WATER = ['water-river', 'water-coast', 'water-river-medium', 'water-coast-medium'];
/** The acgl2 grass PoC scenes (W4): three on the 0xA9B3 grassland south of Holtburg (field, building edge, road), one flat open field on 0xA6B3 and the placement investigation poses (rock, portal platforms, Eastham west lawn, the owner's saved and exact spots); tests/verify-grass-scenes.ts pins them. */
const GRASS = ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road', 'grass-open-flat', 'grass-holtburg-rock', 'grass-holtburg-portal-net', 'grass-holtburg-portal-spire', 'grass-eastham-west', 'grass-holtburg-saved', 'grass-holtburg-owner', 'grass-holtburg-owner-n'];
/** The Holtburg census spot turned to face closed doors (W3, 2026-12-19): the A/B of doorway.doorclose.off needs closed doors in view (eastham-square has none that shut anything). */
const DOOR_CLOSE = ['a9b4-census-doorsview'];
/** The grass sun-shadow cost scene: Eastham grass in the shade of two buildings at timeOfDay 0.78 (the receiver's A/B, tools/gfx-ab.ts --effects grassShadowRecv). */
const GRASS_SHADE = ['grass-eastham-shade'];
const SHADOW_DIST = ['shadow-dist-eastham', 'shadow-dist-holtburg'];
/** The owner's Holtburg pose for the distant-mountain flicker probe (tools/acgl2-mountain-live.ts): High, draw distance 15, Adaptive Degrade off and on, plus the night and rain twins (short fog) of the far-plane cost A/B. */
const MOUNTAIN_OWNER = ['mountain-owner', 'mountain-owner-adapt', 'mountain-owner-night', 'mountain-owner-rain'];
const ALL = [...SEEDS, ...SKY_NIGHT, ...WATER, ...GRASS, ...GRASS_SHADE, ...SHADOW_DIST, ...MOUNTAIN_OWNER, ...SKY_RAIN, ...SKY_SUN, ...GOD_RAYS, ...FOREST, ...OWNER_BUGS, ...DOOR_CLOSE, ...MILESTONE, ...CROWD_MATRIX, ...DENSITY, ...DENSITY_COMBAT, ...DENSITY_DUP_COMBAT, ...REALM_SCENES_FILES, ...PARTICLE_SWEEP].sort();
const seed = (): PerfScenario => JSON.parse(readFileSync(join(SCENARIO_DIR, 'holtburg-town-view.json'), 'utf8')) as PerfScenario;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const bad = (mut: (s: Record<string, any>) => void): string[] => { const s = clone(seed()) as unknown as Record<string, any>; mut(s); return validateScenario(s); };

describe('seeds', () => {
  it('ship exactly the seed scenarios (the four built here, the spawned-crowd scenario crowd-npcs, the auto-play fight pack autoplay-fight, the owner stage capture town-40fps, and the tent tent-a1a4 for the visibility sweep) and each validates and is in canonical form', () => {
    expect(listScenarioNames()).toEqual(ALL);
    for (const n of ALL) {
      const s = loadScenario(n);
      expect(serializeScenario(s)).toBe(readFileSync(join(SCENARIO_DIR, `${n}.json`), 'utf8'));
    }
  });
  it('sets: smoke has 2, town is the two holtburg views plus town-40fps and its noon twin town-noon, nightly is an explicit list WITHOUT the spawned crowd, crowd is its own set', () => {
    expect(loadSet('smoke')).toHaveLength(2);
    expect(loadSet('town')).toEqual(['holtburg-town-view', 'holtburg-away', 'town-40fps', 'town-noon']);
    expect(loadSet('crowd')).toEqual(['crowd-npcs']);
    // nightly is a plain list: a scenario that spawns server objects (and so needs the local server, a Developer account and a cleanup) is never in it by accident
    expect(readSets().sets.nightly).toEqual(['holtburg-town-view', 'holtburg-away', 'town-40fps', 'town-noon', 'a9b4-census', 'dungeon-1']);
    expect(loadSet('nightly')).not.toContain('crowd-npcs');
    // tent-a1a4 (the owner's tent, a pinned location of the visibility sweep) is in no nightly set: it is the sweep's own and is run by name
    expect(loadSet('pinned')).toEqual(['tent-a1a4']);
    // far-interior-hill-classic is the far-interior A/B's Classic-tier spot (a slope below Holtburg's hill, where the rule closes every doorway in view): run by name, in no nightly set
    // inn-a9b4-classic (the Holtburg inn on the Classic tier, the acgl2 object-feed A/B's indoor spot) rides in the same set: run by name, in no nightly set
    expect(loadSet('classic')).toEqual(['far-interior-hill-classic', 'inn-a9b4-classic']);
    expect(loadSet('nightly')).not.toContain('inn-a9b4-classic');
    expect(loadSet('nightly')).not.toContain('far-interior-hill-classic');
    // the Drift hub pair (indoor hidden-object investigation 2026-12-10): wall = facing the NPC niches, east = facing the empty wall; in no nightly set (realm 1 on the local server, restored after)
    expect(loadSet('drift-hub')).toEqual(['drift-hub-wall', 'drift-hub-east', 'tower-5950']);
    // the Town Network hub pair (acgl2 indoor lights and haze investigation 2026-12-13): west = the repro spot at noon, rain = facing south under the Rainy day group at dusk; run by name, in no nightly set
    expect(loadSet('town-hub')).toEqual(['town-hub-west', 'town-hub-west-rain']);
    expect(loadSet('nightly')).not.toContain('town-hub-west');
    // the four tent headings the indoor backdrop work prices (2026-12-10): same cell and position as tent-a1a4, run by name, in no nightly set
    expect(loadSet('tent-poses')).toEqual(['tent-a1a4-h96', 'tent-a1a4-h120', 'tent-a1a4-h195', 'tent-a1a4-h345', 'inn-a9b4']);
    expect(loadSet('nightly')).not.toContain('tent-a1a4');
    expect(loadSet('crowd-matrix')).toEqual(CROWD_MATRIX);
    // ml-fight (the owner's stage capture of a 49-creature fight at Marae Lassel) is in `captures` only: the pack was a passing fight on stage that no local server holds, so it is run by name where that pack stands
    // ml-fight-replay is its twin: the same pack stood on the LOCAL server by a spawn plan (tools/gen-ml-fight-replay.ts), so it spawns objects and is run by name too
    // ml-fight-replay-combat is the same pack FIGHTING the character (population.combat), so it also needs the local server, a Developer account and the restore (@ungod)
    // ml-fight-replay-x2 and -x2-combat are the synthetic doubling (98 creatures) of the two replays, also by name only
    expect(loadSet('captures')).toEqual(['ml-fight', 'ml-fight-replay', 'ml-fight-replay-combat', 'ml-fight-replay-x2', 'ml-fight-replay-x2-combat']);
    // autoplay-fight spawns a hostile pack for the auto-play hitch probe: its own set, never in nightly
    expect(loadSet('autoplay')).toEqual(['autoplay-fight']);
    expect(loadSet('nightly')).not.toContain('autoplay-fight');
    expect(loadSet('nightly')).not.toContain('ml-fight');
    expect(loadSet('nightly')).not.toContain('ml-fight-replay');
    expect(loadSet('nightly')).not.toContain('ml-fight-replay-combat');
    expect(loadSet('nightly')).not.toContain('ml-fight-replay-x2');
    expect(loadSet('nightly')).not.toContain('ml-fight-replay-x2-combat');
    expect([...loadSet('nightly'), ...loadSet('crowd'), ...loadSet('pinned'), ...loadSet('classic'), ...loadSet('drift-hub'), ...loadSet('town-hub'), ...loadSet('tent-poses'), ...loadSet('captures'), ...loadSet('autoplay'), ...loadSet('crowd-matrix'), ...loadSet('density'), ...loadSet('density-combat'), ...loadSet('density-100-combat-rotation'), ...loadSet('realm-scenes'), ...loadSet('realm-scenes-setup'), ...loadSet('particle-sweep'), ...loadSet('eastham'), ...loadSet('a9b4-presets'), ...loadSet('inn-presets'), ...loadSet('sky-night'), ...loadSet('sky-rain'), ...loadSet('sky-sun'), ...loadSet('god-rays'), ...loadSet('water'), ...loadSet('crowd-presets'), ...loadSet('owner-bugs'), ...loadSet('door-close'), ...loadSet('dungeon-east'), ...loadSet('milestone'), ...loadSet('grass'), ...loadSet('grass-shadow'), ...loadSet('shadow-dist'), ...loadSet('mountain'), ...loadSet('forest')].sort()).toEqual(ALL);
    expect(loadSet('density-combat')).toEqual(DENSITY_COMBAT);
    expect(loadSet('density')).toEqual(DENSITY);
    for (const n of DENSITY) expect(loadSet('nightly')).not.toContain(n);
    for (const n of loadSet('nightly')) expect(loadScenario(n).population.spawn, n).toBeUndefined();
    expect(() => loadSet('nope')).toThrow(/no set/);
  });
  it('holtburg-town-view teleports to the cell the owner\'s map coordinates (43.1N 32.6E) give, facing the Holtburg POI', () => {
    const c = goCoordsToCell({ ns: 43.1, ew: 32.6 })!;
    const s = loadScenario('holtburg-town-view');
    expect(s.teleport).toBe(telelocFor(c.cell, c.x, c.y, 28, 135));
    expect(s.teleport.startsWith('@teleloc 0xA8B5000B [36 60 28]')).toBe(true);
    expect(loadScenario('holtburg-away').teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, '')).toBe(s.teleport.replace(/ [-\d.]+ 0 0 [-\d.]+$/, ''));
    expect(loadScenario('holtburg-away').heading).toBe(315);
    expect(s.teleport).toBe('@teleloc 0xA8B5000B [36 60 28] 0.3827 0 0 -0.9239');
    expect(loadScenario('holtburg-away').teleport).toBe('@teleloc 0xA8B5000B [36 60 28] -0.9239 0 0 -0.3827');
  });
  /** Compass bearing (deg) from a scenario's position to a global (x, north) point. */
  const bearingTo = (teleport: string, poi: { x: number; y: number }): number => {
    const tp = parseTeleport(teleport);
    const gx = (tp.cell >>> 24) * 192 + tp.x, gy = ((tp.cell >>> 16) & 0xff) * 192 + tp.y;
    return ((Math.atan2(poi.x - gx, poi.y - gy) * 180) / Math.PI + 360) % 360;
  };
  const circ = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);
  // The Holtburg POI (@telepoi holtburg) = the draw-census park spot, global x 32532, north 34567 (tools/draw-census.ts PARK_A9B4).
  const HOLTBURG_POI = { x: 32532, y: 34567 };
  it('the town view faces the Holtburg POI (within 10 degrees) and the away view faces away from it', () => {
    const g = goCoordsToGlobal({ ns: 43.1, ew: 32.6 });
    expect(g.x).toBeCloseTo(32292, 3);
    const town = loadScenario('holtburg-town-view'), away = loadScenario('holtburg-away');
    const b = bearingTo(town.teleport, HOLTBURG_POI);
    expect(b).toBeCloseTo(135.59, 1);
    expect(circ(town.heading, b)).toBeLessThanOrEqual(10);
    expect(circ(away.heading, (b + 180) % 360)).toBeLessThanOrEqual(10);
    expect(goCoordsFromGlobal(HOLTBURG_POI.x, HOLTBURG_POI.y).ns).toBeLessThan(43.1);
  });
  it('every seed\'s quaternion is unit length and faces its heading', () => {
    for (const n of ALL) {
      const s = loadScenario(n);
      const q = parseTeleport(s.teleport).q;
      expect(Math.hypot(q.w, q.x, q.y, q.z)).toBeCloseTo(1, 3);
      const compass = (((-acHeadingFromQuaternion(q.w, q.x, q.y, q.z) * 180) / Math.PI) + 720) % 360;
      expect(circ(compass, s.heading), n).toBeLessThanOrEqual(0.5);
    }
  });
  it('town-noon is town-40fps except for its name, notes and the two time pins', () => {
    const strip = (n: string): Record<string, any> => {
      const s = JSON.parse(JSON.stringify(loadScenario(n))) as Record<string, any>;
      delete s.name; delete s.notes; delete s.pins.timeOfDay; delete s.pins.dayGroup;
      return s;
    };
    expect(strip('town-noon')).toEqual(strip('town-40fps'));
    expect(loadScenario('town-noon').pins.timeOfDay).toBe(0.5);
  });
  it('the a9b4 seed sits on the census park spot (global x 32532, north 34567)', () => {
    const m = /^@teleloc 0x([0-9A-F]{4})([0-9A-F]{4}) \[(\S+) (\S+) (\S+)\]/.exec(loadScenario('a9b4-census').teleport)!;
    const lb = parseInt(m[1], 16);
    expect([(lb >> 8) * 192 + Number(m[3]), (lb & 0xff) * 192 + Number(m[4])]).toEqual([32532, 34567]);
  });
  it('the tier rows of each seed are the high tier\'s, except the *-classic seeds (the classic tier\'s) and the *-low seeds (the low tier\'s)', () => {
    const rowOf = (r: typeof TIER_ROWS.high) => ({ landscapeDrawDistance: r.landscapeDrawDistance, degradeDistance: r.degradeDistance, adaptiveDegrade: r.adaptiveDegrade, adaptiveDegradeBias: r.adaptiveDegradeBias });
    for (const n of ALL) {
      const s = loadScenario(n);
      if (n === 'far-interior-hill-classic' || n.endsWith('-classic')) { expect(s.preset).toBe('classic'); expect(s.tier).toEqual(rowOf(TIER_ROWS.classic)); }
      else if (n.endsWith('-low')) { expect(s.preset).toBe('low'); expect(s.tier).toEqual(rowOf(TIER_ROWS.low)); }
      else if (n.endsWith('-medium')) { expect(s.preset).toBe('medium'); expect(s.tier).toEqual(rowOf(TIER_ROWS.medium)); }
      else expect(s.tier).toEqual(rowOf(TIER_ROWS.high));
    }
  });
});

describe('acgl2 grid copies (docs/performance-budgets.md, "acgl2 measurement grid")', () => {
  it('every scene x preset copy equals its High parent except name, preset, tier, notes and source.at, and carries the same tier keys', () => {
    const strip = (s: PerfScenario): Record<string, any> => { const c = clone(s) as unknown as Record<string, any>; delete c.name; delete c.preset; delete c.tier; delete c.notes; delete c.source.at; /* the older eastham copies carry a later capture date */ return c; };
    for (const parent of ['a9b4-census', 'eastham-square', 'inn-a9b4', 'crowd-ml-n40-day']) {
      const p = loadScenario(parent);
      expect(p.preset, parent).toBe('high');
      for (const preset of ['classic', 'low', 'medium']) {
        const c = loadScenario(`${parent}-${preset}`);
        expect(c.preset, c.name).toBe(preset);
        expect(strip(c), c.name).toEqual(strip(p));
        expect(Object.keys(c.tier).sort(), c.name).toEqual(Object.keys(p.tier).sort());
        expect(c.notes, c.name).not.toContain('do not edit by hand');
      }
    }
  });
});

describe('validateScenario rejects malformed files', () => {
  it('accepts the seed', () => { expect(validateScenario(seed())).toEqual([]); });
  it('not an object', () => { expect(validateScenario([])).toHaveLength(1); });
  it('missing top-level fields', () => {
    for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'population', 'measure', 'source', 'name', 'schema']) {
      expect(bad((s) => { delete s[k]; }).length, k).toBeGreaterThan(0);
    }
  });
  it('missing nested fields', () => {
    expect(bad((s) => { delete s.tier.degradeDistance; })).toEqual(['tier.degradeDistance: must be a number']);
    expect(bad((s) => { delete s.pins.timeOfDay; })).toEqual(['pins.timeOfDay: must be a number']);
    expect(bad((s) => { delete s.measure.secs; })).toEqual(['measure.secs: must be a number']);
    expect(bad((s) => { delete s.source.at; })).toEqual(['source.at: must be an ISO time']);
  });
  it('bad enums', () => {
    expect(bad((s) => { s.preset = 'extreme'; })[0]).toMatch(/^preset:/);
    expect(bad((s) => { s.pins.skyEmitters = 'maybe'; })[0]).toMatch(/^pins.skyEmitters:/);
    expect(bad((s) => { s.population.mode = 'frozen'; })[0]).toMatch(/^population.mode:/);
    expect(bad((s) => { s.measure.motion = 'spin'; })[0]).toMatch(/^measure.motion:/);
    expect(bad((s) => { s.source.capturedFrom = 'dev'; })[0]).toMatch(/^source.capturedFrom:/);
  });
  it('adaptiveDegradeBias outside -1..1', () => {
    expect(bad((s) => { s.tier.adaptiveDegradeBias = 1.5; })[0]).toMatch(/^tier.adaptiveDegradeBias: must be in -1\.\.1/);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = -1.01; })[0]).toMatch(/^tier.adaptiveDegradeBias/);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = -1; })).toEqual([]);
    expect(bad((s) => { s.tier.adaptiveDegradeBias = 1; })).toEqual([]);
  });
  it('other range and shape rules', () => {
    expect(bad((s) => { s.schema = 2; })[0]).toMatch(/^schema:/);
    expect(bad((s) => { s.name = 'Bad Name'; })[0]).toMatch(/^name:/);
    expect(bad((s) => { s.teleport = '@telepoi holtburg'; })[0]).toMatch(/^teleport:/);
    expect(bad((s) => { s.heading = 360; }).some((l) => /^heading:/.test(l))).toBe(true);
    expect(bad((s) => { s.pitch = 91; })[0]).toMatch(/^pitch:/);
    expect(bad((s) => { s.pins.timeOfDay = 1; })[0]).toMatch(/^pins.timeOfDay:/);
    expect(bad((s) => { s.pins.degmul = 2; })[0]).toMatch(/^pins.degmul:/);
    expect(bad((s) => { s.pins.dayGroup = -1; })[0]).toMatch(/^pins.dayGroup:/);
    expect(bad((s) => { s.pins.dayGroup = 'Sunny'; })).toEqual([]);
    expect(bad((s) => { s.tier.landscapeDrawDistance = 7.5; })[0]).toMatch(/must be an integer/);
    expect(bad((s) => { s.tier.adaptiveDegrade = 1; })[0]).toMatch(/^tier.adaptiveDegrade:/);
    expect(bad((s) => { s.population.expect = { radiusM: 60, byWcid: { x: 1 }, tolerancePct: 10 }; })[0]).toMatch(/key must be a decimal wcid/);
    expect(bad((s) => { s.population.expect = { radiusM: 60, byWcid: { 1234: 3 }, tolerancePct: 10 }; })).toEqual([]);
  });
  it('cameraDistance beyond the far-limit-reachable boom at the scenario\'s pitch is refused (the first live run pinned 12 at pitch -8 and got 10.036)', () => {
    const reach = farLimitBoom((-8 * Math.PI) / 180);
    expect(reach).toBeCloseTo(11.007, 3); // the limit; the live zoom stopped a notch short of it, at 10.036
    const refused = bad((s) => { s.cameraDistance = 12; });
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatch(/^cameraDistance: 12 is past the far-limit-reachable boom at pitch -8 \(11\.007 m/);
    expect(bad((s) => { s.cameraDistance = reach + 0.001; })[0]).toMatch(/^cameraDistance:/);
    expect(bad((s) => { s.cameraDistance = reach; })).toEqual([]); // exactly the limit is not refused (the pin tolerates 1e-6)
    expect(bad((s) => { s.cameraDistance = 10; })).toEqual([]);
    expect(bad((s) => { s.cameraDistance = 0; })).toEqual([]); // 0 = the default boom
    // the reach moves with the pitch, and the rule reads the scenario's own pitch: 12 m is past the limit at -8 (11.007) but within it at -20 (12.472) and past it at 0 (10.440)
    expect(bad((s) => { s.pitch = -20; s.cameraDistance = 12; })).toEqual([]);
    expect(bad((s) => { s.pitch = 0; s.cameraDistance = 12; })[0]).toMatch(/^cameraDistance: 12 is past the far-limit-reachable boom at pitch 0 \(10\.440 m/);
  });
  it('a boom the rule accepts is a boom the pin judge accepts when the zoom reaches the limit, and one it refuses fails the pin as far-limit', () => {
    const reach = farLimitBoom((seed().pitch * Math.PI) / 180);
    const base = runApply(seed(), fakeWindow());
    const boomCheck = (boom: number, got: number) => judgePins({ ...seed(), cameraDistance: boom }, { ...base, boom: got }).checks.find((c) => c.pin === 'cameraDistance')!;
    expect(validateScenario({ ...seed(), cameraDistance: 10 })).toEqual([]);
    expect(boomCheck(10, 10).ok).toBe(true); // the exact zoom lands on it
    expect(boomCheck(10, 10.036250030825835).ok).toBe(false); // the old whole-notch landing overshot: a different cull and draw set, now refused
    expect(validateScenario({ ...seed(), cameraDistance: 12 })).toHaveLength(1);
    const c = boomCheck(12, reach); // the live run: want 12, the zoom stopped at the far limit
    expect(c.ok).toBe(false);
    expect(c.reason).toBe('far-limit');
  });
  it('every shipped scenario holds a boom the zoom can reach at its own pitch', () => {
    for (const n of ALL) {
      const sc = loadScenario(n);
      expect(sc.cameraDistance, n).toBeLessThanOrEqual(farLimitBoom((sc.pitch * Math.PI) / 180) + 1e-6);
    }
    expect(loadScenario('holtburg-town-view').cameraDistance).toBe(10);
    expect(loadScenario('holtburg-away').cameraDistance).toBe(10);
  });
  it('quaternion must be unit length and agree with the heading', () => {
    expect(bad((s) => { s.teleport = '@teleloc 0xA8B5000B [36 60 28] 0.5 0 0 -0.5'; })[0]).toMatch(/unit length/);
    expect(bad((s) => { s.heading = 112.5; })[0]).toMatch(/faces compass 135\.00, but heading is 112\.5/);
    expect(bad((s) => { s.heading = 135.4; })).toEqual([]);
    expect(bad((s) => { s.heading = 135.6; })[0]).toMatch(/must agree within 0\.5/);
  });
  it('unknown fields are refused (a typo must not pass silently)', () => {
    expect(bad((s) => { s.pins.timeofday = 0.5; })).toEqual(['pins.timeofday: unknown field']);
    expect(bad((s) => { s.extra = 1; })).toEqual(['extra: unknown field']);
  });
  it('parseScenario names the file and lists every problem', () => {
    const s = clone(seed()) as any; delete s.teleport; s.preset = 'x';
    expect(() => parseScenario(JSON.stringify(s), 'f.json')).toThrow(/f\.json: 2 problem/);
    expect(() => parseScenario('{', 'f.json')).toThrow(/not JSON/);
  });
  it('a scenario file whose name differs from its file name is refused on load', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = seed(); s.name = 'other-name';
    writeFileSync(join(dir, 'holtburg-town-view.json'), serializeScenario(s));
    expect(() => loadScenario('holtburg-town-view', dir)).toThrow(/must equal the file name/);
  });
});

describe('import and canonical form', () => {
  it('import round-trip is byte-stable, whatever key order the capture used', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = seed();
    const shuffled = JSON.stringify({ source: s.source, measure: s.measure, notes: s.notes, population: s.population, pins: s.pins, tier: s.tier, preset: s.preset, cameraDistance: s.cameraDistance, pitch: s.pitch, heading: s.heading, teleport: s.teleport, name: s.name, schema: 1 });
    const cap = join(dir, 'dwscene-holtburg-town-view.json');
    writeFileSync(cap, shuffled);
    const dest = cmdImport(cap, join(dir, 'scenarios'));
    const first = readFileSync(dest, 'utf8');
    expect(first).toBe(readFileSync(join(SCENARIO_DIR, 'holtburg-town-view.json'), 'utf8'));
    cmdImport(dest, join(dir, 'scenarios'));
    expect(readFileSync(dest, 'utf8')).toBe(first);
    expect(readdirSync(join(dir, 'scenarios'))).toEqual(['holtburg-town-view.json']);
  });
  it('import refuses an invalid capture and writes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = clone(seed()) as any; s.tier.adaptiveDegradeBias = 3;
    const cap = join(dir, 'dwscene-x.json');
    writeFileSync(cap, JSON.stringify(s));
    expect(() => cmdImport(cap, join(dir, 'out'))).toThrow(/adaptiveDegradeBias/);
    expect(() => readdirSync(join(dir, 'out'))).toThrow();
  });
  it('check passes on the shipped library and fails on a broken file; list prints scenarios and sets', () => {
    expect(cmdCheck('all')).toEqual([]);
    // eighteen sets (thirty-five in all; the mountain set and the shadow-dist set were added after them; the milestone, grass, grass-shadow, door-close, sky-sun and god-rays sets were added last; the forest set, the Multiple Pass Alpha live views, after them): smoke, town, crowd, pinned, classic, drift-hub, town-hub, tent-poses, captures, autoplay, nightly, crowd-matrix, density, density-combat, density-100-combat-rotation, realm-scenes, realm-scenes-setup, particle-sweep (and, after them, eastham, a9b4-presets, inn-presets, sky-night, sky-rain, sky-sun, god-rays, water, crowd-presets, owner-bugs, door-close and dungeon-east)
    expect(cmdList().filter((l) => l.startsWith('set '))).toHaveLength(36);
    const dir = mkdtempSync(join(tmpdir(), 'perf-scn-'));
    const s = clone(seed()) as any; s.pins.degmul = 9;
    writeFileSync(join(dir, 'holtburg-town-view.json'), JSON.stringify(s));
    expect(cmdCheck('all', dir, SETS_FILE).join('\n')).toMatch(/pins\.degmul/);
  });
});

describe('heading and teleport helpers', () => {
  it('compass 0 faces north: quaternion identity, camera yaw pi (renderer yaw 0 faces south)', () => {
    expect(quatForCompass(0)).toEqual({ qw: 1, qx: 0, qy: 0, qz: 0 });
    expect(yawForCompass(0)).toBeCloseTo(Math.PI, 9);
    expect(yawForCompass(180)).toBeCloseTo(0, 9);
  });
  it('compass 90 (east): AC heading turns counter-clockwise, so qz is negative; yaw agrees with the radar sense (yaw - pi)', () => {
    const q = quatForCompass(90);
    expect(q.qz).toBeLessThan(0);
    expect(q.qz).toBeCloseTo(-Math.SQRT1_2, 4);
    expect(yawForCompass(90)).toBeCloseTo(-Math.PI / 2, 9);
  });
});

/** A fake window recording every write applyPinsJs makes. */
interface FakeOpts { sky?: boolean; dayGroupOk?: boolean; urlQuery?: string; highRes?: boolean; stubbornOverride?: boolean; noopSetters?: boolean; cell?: number; x?: number; y?: number; /** The bridge URL the page's session connection holds (default local; null = no connection object). */ bridge?: string | null }
function fakeWindow(over: FakeOpts = {}) {
  const calls: string[] = [];
  const emitters = [{ handle: { visible: true } }, { handle: { visible: true } }];
  const cameraController = {
    minPitch: -1.4, maxPitch: 1.4, pitch: 0, playerYaw: 0, cameraDistance: 5, viewPitch: 0,
    resetZoom() { calls.push('resetZoom'); this.cameraDistance = 2.871; },
    // retail's tick: boom *= 1 + k * n (k = 0.2 * 40 / fps), refused past the far limit at pitch 0 (10.44 m)
    zoomBy(n: number) { calls.push('zoomBy'); const next = this.cameraDistance * (1 + (8 / 60) * n); if (next <= 10.44) this.cameraDistance = next; },
  };
  const prefs = { degradeDistance: 0, adaptiveDegradeBias: 0, adaptiveDegrade: false };
  const values = { textureFiltering: 0, landscapeTextureDetail: 3, environmentTextureDetail: 2 };
  const detail = { isEnabled: false, isLandscapeEnabled: false };
  let ldd = 5;
  const gfxState = { active: 'classic', chosen: 'classic', chosenEffects: { ...presetEffects('classic') } as Record<string, boolean>, override: over.stubbornOverride ? { ...presetEffects('classic'), fakeEffect: true } : null as Record<string, boolean> | null };
  const sync = () => { gfxState.chosenEffects = { ...presetEffects(gfxState.chosen as 'high'), ...(gfxState.override ?? {}) }; };
  sync();
  const setters = (f: () => void) => { if (!over.noopSetters) f(); };
  const ac: any = {
    gfx: {
      setPreset: (p: string, o: any) => { calls.push(`setPreset ${p} ${JSON.stringify(o)}`); gfxState.active = p; gfxState.chosen = p; if (o && o.clearOverrides && !over.stubbornOverride) gfxState.override = null; sync(); },
      get: () => ({ active: gfxState.active, chosen: gfxState.chosen, chosenEffects: gfxState.chosenEffects }),
    },
    textureSamplerPrefs: { values, highResMounted: over.highRes !== false },
    detailTexturing: detail,
    setTexturePrefs: (v: any) => { calls.push(`setTexturePrefs ${JSON.stringify(v)}`); setters(() => Object.assign(values, v)); },
    setDetailTexturing: (v: boolean) => { calls.push(`setDetailTexturing ${v}`); setters(() => { detail.isEnabled = v; }); },
    setLandscapeDetailTexturing: (v: boolean) => { calls.push(`setLandscapeDetailTexturing ${v}`); setters(() => { detail.isLandscapeEnabled = v; }); },
    setDegradePrefs: (v: any) => { calls.push(`setDegradePrefs ${JSON.stringify(v)}`); setters(() => Object.assign(prefs, v)); },
    setLandscapeDrawDistance: (v: number) => { calls.push(`setLandscapeDrawDistance ${v}`); setters(() => { ldd = v; }); },
    get landscapeDrawDistance() { return ldd; },
    degradeLod: { prefs, controller: { pinned: 1 } },
    cameraController,
    skybox: { isTimeOfDayFrozen: false, currentTimeOfDay: 0.1 },
    gameUI: { addSystemMessage: (_t: string) => undefined },
    physicsScriptPlayer: over.sky === false ? null : { skyEmitters: new Set(emitters) },
  };
  let pinnedGroup = false;
  const acDebug = {
    pinDayGroup: (g: unknown) => { calls.push(`pinDayGroup ${JSON.stringify(g)}`); pinnedGroup = over.dayGroupOk !== false; return { ok: pinnedGroup }; },
    dayGroup: () => ({ name: 'Sunny', index: 0, pinned: pinnedGroup }),
    freezeTimeOfDay: (t: number) => { calls.push(`freezeTimeOfDay ${t}`); ac.skybox.isTimeOfDayFrozen = true; ac.skybox.currentTimeOfDay = t; return {}; },
    setPlayerYaw: (y: number) => { calls.push(`setPlayerYaw ${y.toFixed(6)}`); cameraController.playerYaw = y; return y; },
    // A character in retail realm 0: `@realm` is answered (goto asks it of a scenario without a realm); realmWorld replaces both with a stateful server.
    sendChat: (t: string) => { calls.push(`sendChat ${t}`); if (t === '@realm') (ac.gameUI as any).addSystemMessage('[REALM] id=0 inst=0 eph=0 name=Retail'); },
    collisionState: () => ({ loginComplete: true, cellId: over.cell ?? 0xA8B5000B, serverFrame: { cellId: over.cell ?? 0xA8B5000B, x: over.x ?? 36.5, y: over.y ?? 60.5, z: 28 } }),
  };
  const win = { __ac: ac, acDebug, ...(over.bridge === null ? {} : { __aceConnection: { bridgeUrl: over.bridge ?? 'ws://localhost:9090' } }), location: { search: over.urlQuery ?? '?diag=1&degmul=1&renderAdapt=0' } };
  return { win, calls, emitters, gfxState, ac };
}
type Fake = ReturnType<typeof fakeWindow>;
const ctx = (w: Fake) => ({ window: w.win, location: w.win.location, URLSearchParams, Math });
const pageFor = (w: Fake, onWait?: (ms: number) => void) => ({
  evaluate: async (js: string) => runInNewContext(js, ctx(w)),
  waitForTimeout: async (ms: number) => { onWait?.(ms); },
});
const runApply = (s: PerfScenario, w: Fake): PinState => runInNewContext(applyPinsJs(s), ctx(w)) as PinState;
const failed = (r: { checks: { pin: string; ok: boolean }[] }): string[] => r.checks.filter((c) => !c.ok).map((c) => c.pin).sort();

describe('the short-boom retry (the cameraDistance pin read 9.3366 and 8.8616 for 9.36 under load)', () => {
  /** A camera whose boom is short until `shortFor` resets have happened (each apply and each re-zoom resets once): the transient the live runs saw. */
  const shortBoomWindow = (want: number, shortFor: number, fps = 18.5) => {
    const w = fakeWindow();
    const cc = w.ac.cameraController as any;
    let resets = 0;
    cc.frameRate = { fps };
    cc.resetZoom = () => { resets++; cc.cameraDistance = resets > shortFor ? want : want - 0.5; };
    cc.zoomBy = () => { /* the fake zoom never moves it: the reset decides */ };
    return { w, resets: () => resets };
  };
  const scenario = (): PerfScenario => { const s = clone(seed()); s.cameraDistance = 9.36; return s; };
  it('a boom short for the first 3 applications holds after re-zooms: passes, the tolerance untouched', async () => {
    const s = scenario();
    const { w, resets } = shortBoomWindow(9.36, 3);
    const waits: number[] = [];
    const r = await gotoScenarioTask(pageFor(w, (ms) => waits.push(ms)), s, { boomRetry: { attempts: BOOM_RETRY_ATTEMPTS, intervalMs: 777 } });
    expect(r.report?.held, JSON.stringify(r.report?.checks.filter((c) => !c.ok))).toBe(true);
    expect(resets()).toBe(4); // the first apply and 3 re-zooms; the 4th reset holds
    expect(waits.filter((ms) => ms === 777)).toHaveLength(3); // an interval no other wait uses: 3 retry waits
    expect(r.report!.checks.find((c) => c.pin === 'cameraDistance')).toMatchObject({ want: 9.36, got: 9.36, ok: true });
  });
  it('the same window FAILS without the retry (attempts: 0): the pin reads short and the run is untrusted', async () => {
    const { w } = shortBoomWindow(9.36, 3);
    const r = await gotoScenarioTask(pageFor(w), scenario(), { boomRetry: { attempts: 0, intervalMs: 500 } });
    expect(r.report?.held).toBe(false);
    expect(failed(r.report!)).toEqual(['cameraDistance']);
    expect(r.report!.checks.find((c) => c.pin === 'cameraDistance')!.got).toBeCloseTo(8.86, 9);
  });
  it('a boom that never holds fails after BOOM_RETRY_ATTEMPTS re-zooms (16 x 500 ms = 8 s) with a reason that names the commanded zoom, not an obstruction, and the fps', async () => {
    const { w, resets } = shortBoomWindow(9.36, 1000);
    const waits: number[] = [];
    const r = await gotoScenarioTask(pageFor(w, (ms) => waits.push(ms)), scenario());
    expect(BOOM_RETRY_ATTEMPTS * BOOM_RETRY_INTERVAL_MS).toBe(8000);
    expect(r.report?.held).toBe(false);
    expect(resets()).toBe(1 + BOOM_RETRY_ATTEMPTS);
    const c = r.report!.checks.find((x) => x.pin === 'cameraDistance')!;
    expect(c.ok).toBe(false);
    expect(c.reason).toMatch(/^boom-short: still 8\.86 m after 16 re-zoom\(s\) over 8 s/);
    expect(c.reason).toMatch(/not an obstruction/);
    expect(c.reason).toMatch(/18\.5 fps/);
  });
  it('a boom past retail\'s far limit is never retried (it can not hold): one apply, the far-limit reason, no extra waits', async () => {
    const s = scenario(); s.pitch = 0; s.cameraDistance = 12; // past the far limit at pitch 0 (about 10.44 m); validateScenario would refuse it, the page tasks do not
    const { w, resets } = shortBoomWindow(12, 1000);
    const r = await gotoScenarioTask(pageFor(w), s);
    expect(resets()).toBe(1);
    expect(r.report!.checks.find((c) => c.pin === 'cameraDistance')!.reason).toBe('far-limit');
  });
  it('the retry really re-zooms: a camera whose zoom is refused during the first apply (a transient) lands on the boom after a re-zoom, through zoomBy and not through the reset', async () => {
    const w = fakeWindow();
    const cc = w.ac.cameraController as any;
    let refuse = true; let zooms = 0;
    cc.frameRate = { fps: 30 };
    cc.zoomBy = (n: number) => { zooms++; if (refuse) return; const next = cc.cameraDistance * (1 + (8 / 30) * n); if (next <= 10.44) cc.cameraDistance = next; };
    const reset = cc.resetZoom;
    let resets = 0;
    cc.resetZoom = () => { reset.call(cc); if (++resets >= 2) refuse = false; }; // the transient ends before the first re-zoom
    const r = await gotoScenarioTask(pageFor(w), scenario(), { boomRetry: { attempts: 4, intervalMs: 777 } });
    expect(resets).toBe(2); // one apply, ONE re-zoom
    expect(zooms).toBeGreaterThan(1);
    expect(r.report?.held, JSON.stringify(r.report?.checks.filter((c) => !c.ok))).toBe(true);
    expect(Math.abs(r.report!.checks.find((c) => c.pin === 'cameraDistance')!.got as number - 9.36)).toBeLessThan(1e-6);
  });
  it('boomShort: short and reachable only', () => {
    const s = scenario();
    expect(boomShort(s, { boom: 9.3366 })).toBe(true);
    expect(boomShort(s, { boom: 9.36 })).toBe(false);
    expect(boomShort(s, { boom: 9.5 })).toBe(false);
    expect(boomShort(s, { boom: null })).toBe(false);
  });
  it('rezoomJs re-applies the camera script (reset first, then the zoom and pitch) and never touches yaw or the other pins (the live re-zoom is the test above)', () => {
    const w = fakeWindow();
    const s = scenario();
    expect(runInNewContext(rezoomJs(s), ctx(w))).toBeNull();
    expect(w.calls.filter((c) => /setPreset|setPlayerYaw|freezeTimeOfDay|pinDayGroup/.test(c))).toEqual([]);
    expect(w.calls[0]).toBe('resetZoom');
  });
  describe('exact zoom lands ON the boom at any frame rate (F4)', () => {
    /** retail's tick: boom *= 1 + k * n with k = 0.2 * 40 / fps; a tick past the far limit (10.44 m at pitch 0) is refused. The frame meter does not move inside one synchronous page script (no frame is drawn between the ticks), so the fps is constant across a landing. */
    const camera = (fps: number, drift = 0): any => { // drift stays 0: see above
      let calls = 0;
      return { cameraDistance: 2.871, minPitch: -1.4, maxPitch: 1.4, pitch: 0, resetZoom() { this.cameraDistance = 2.871; },
        zoomBy(n: number) {
          const f = fps * (1 + drift * Math.sin(calls++));
          if (!(Math.abs(n) / f >= 0.0002)) return; // retail refuses a tick under F_EPSILON
          const k = (8 / f) * Math.abs(n);
          const next = this.cameraDistance * (n >= 0 ? 1 + k : 1 - k);
          if (n >= 0 ? next <= 10.44 : next >= 0.5) this.cameraDistance = next;
        } };
    };
    const land = (cc: any, want: number, exact: boolean): number => runInNewContext(cameraZoomToJs(want, 0, { exact }), { window: { __ac: { cameraController: cc } }, Math, isFinite }) as number;
    for (const fps of [10, 15, 18.5, 25, 30, 40, 60]) {
      it(`${fps} fps: the boom equals 9.36 within 1e-6 (not short, not overshooting)`, () => {
        expect(Math.abs(land(camera(fps), 9.36, true) - 9.36), `${fps} fps`).toBeLessThan(1e-6);
      });
    }
    it('mutation guard: the old whole-notch loop misses 9.36 at 18.5 fps by far more than the tolerance', () => {
      expect(Math.abs(land(camera(18.5), 9.36, false) - 9.36)).toBeGreaterThan(0.05);
    });
    it('a boom past the far limit stays short (the controller refuses it) and a boom at or below the default boom is left alone', () => {
      expect(land(camera(30), 12, true)).toBeLessThan(10.44 + 1e-9);
      expect(land(camera(30), 2.87, true)).toBe(2.871);
    });
  });
});

describe('density combat: goto starts the fight after the arrival, restore undoes it', () => {
  const dc = (): PerfScenario => loadScenario('ml-density-50-combat');
  const t = (): { cell: number; x: number; y: number } => { const p = parseTeleport(dc().teleport); return { cell: p.cell, x: p.x, y: p.y }; };
  async function withMarker<T>(fn: (marker: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'god-owed-'));
    const marker = join(dir, 'GOD-OWED');
    const prev = process.env.PERF_GOD_OWED_FILE;
    process.env.PERF_GOD_OWED_FILE = marker;
    try { return await fn(marker); } finally { if (prev === undefined) delete process.env.PERF_GOD_OWED_FILE; else process.env.PERF_GOD_OWED_FILE = prev; }
  }
  const out = (calls: string[]): string[] => sends(calls).filter((c) => c !== '@realm');
  const spotsOf = (s: PerfScenario) => planSpawns({ teleport: s.teleport, heading: s.heading, population: { ...s.population, spawn: s.population.fixed } });
  /** A density world: the page answers the population read from `objects`; the pack on its spots until `@attackable on`, then 10 members displaced (4 of them near the character) and a natural creature of the same wcid walks onto a vacated spot. */
  function fightWorld(s: PerfScenario) {
    const spots = spotsOf(s);
    const onSpot: PopObject[] = spots.map((sp, i) => ({ guid: 0x715b3000 + i, wcid: sp.wcid, x: sp.wx, z: sp.wz }));
    const org = scenarioOrigin(s);
    const state = { objects: onSpot.map((o) => ({ ...o })), fightStarted: false };
    const r = realmWorld({ start: 0, ...t() });
    const send = r.w.win.acDebug.sendChat;
    r.w.win.acDebug.sendChat = (m: string) => {
      send(m);
      if (m === '@attackable on') {
        state.fightStarted = true;
        state.objects = onSpot.map((o, i) => (i < 10 ? { ...o, x: org.wx + 1 + (i % 4), z: org.wz + 1 } : { ...o }));
        state.objects.push({ guid: 0x80000001, wcid: onSpot[0].wcid, x: onSpot[0].x, z: onSpot[0].z }); // a natural creature of the same wcid on the vacated spot
      }
    };
    const evaluate = r.page.evaluate;
    r.page.evaluate = async (js: string) => (js === readPopulationJs() ? { center: null, objects: state.objects } : evaluate(js));
    return { r, state, onSpot };
  }
  it('goto sends @god, @reload-realms, @attackable off, the realm switch, the teleport, and ONLY THEN @attackable on (no spawn step); the GOD-OWED marker is written', async () => {
    await withMarker(async (marker) => {
      const { r } = fightWorld(dc());
      const g = await gotoScenarioTask(r.page, dc(), { log: () => undefined });
      expect(g.arrived).toBe(true);
      const o = out(r.calls);
      expect(o.slice(0, 3)).toEqual(['@god', '@reload-realms', '@attackable off']);
      expect(o.indexOf('@god')).toBeLessThan(o.indexOf('@attackable on'));
      expect(o[3]).toBe('@telerealm 105');
      expect(o[4]).toBe(dc().teleport);
      expect(o.filter((c) => c === '@attackable on')).toEqual(['@attackable on']);
      expect(o.indexOf('@attackable on')).toBeGreaterThan(o.indexOf(dc().teleport));
      expect(o).not.toContain('@createliveops');
      expect(existsSync(marker)).toBe(true);
    });
  });
  describe('F1: the member set is fixed before the fight starts (the real call order)', () => {
    it('goto seeds the guids BEFORE @attackable on: after the pack has moved, the start snapshot is the 50 seeded guids, the natural same-wcid creature on a vacated spot is NOT counted, and the combat gate passes', async () => {
      await withMarker(async () => {
      const s = dc();
      const { r, state, onSpot } = fightWorld(s);
      const g = await gotoScenarioTask(r.page, s, { log: () => undefined });
      expect(g.arrived).toBe(true);
      expect(state.fightStarted).toBe(true);
      const snap = (await snapshotCrowdTask(r.page as any, s))!;
      expect(snap.members).toHaveLength(50);
      expect(snap.members.map((m) => m.guid).sort()).toEqual(onSpot.map((o) => o.guid).sort());
      expect(snap.members.some((m) => m.guid === 0x80000001)).toBe(false);
      const rec = (engaged: number) => ({ step: { kind: 'base', ablation: null }, probe: { members: 50, engaged, nearestM: 1 }, meters: { 'chat-append': { lines: 9 } } }) as any;
      expect(judgeCombat([rec(8)], { startCount: snap.members.length, endCount: 50, missing: [], maxMoveM: 9 }, 4, 50).ok).toBe(true);
      });
    });
    it('mutation guard: WITHOUT the pre-fight seeding (memory reset after goto) the first read happens after the pack moved and finds only the 40 that stayed on their spots', async () => {
      await withMarker(async () => {
      const s = dc();
      const { r } = fightWorld(s);
      await gotoScenarioTask(r.page, s, { log: () => undefined });
      resetFixedCrowdMemory(s); // what perf-ablate used to do between goto and its first read
      const snap = (await snapshotCrowdTask(r.page as any, s))!;
      expect(snap.members.length).toBeLessThan(50);
      });
    });
    const dropFirst = (r: ReturnType<typeof fightWorld>['r'], drop: number): void => {
      const evaluate = r.page.evaluate;
      r.page.evaluate = async (js: string) => { const v = await evaluate(js); return js === readPopulationJs() ? { center: null, objects: (v as any).objects.slice(drop) } : v; };
    };
    it('the seed wait stops one settled read after a tolerated shortfall (3 of 100 missing costs 1 wait, not 10), waits the full time for a shortfall beyond the tolerance, and does not wait when nothing is missing', async () => {
      await withMarker(async () => {
        const count = async (n: number, drop: number): Promise<number> => {
          const s = loadScenario(`ml-density-${n}-combat`);
          const { r } = fightWorld(s);
          dropFirst(r, drop);
          let seedWaits = 0; let started = false;
          const wait = r.page.waitForTimeout;
          r.page.waitForTimeout = async (ms: number) => { if (!started && ms === 1000) seedWaits++; return wait(ms); };
          const send = r.w.win.acDebug.sendChat;
          r.w.win.acDebug.sendChat = (m: string) => { if (m === '@attackable on') started = true; send(m); };
          await gotoScenarioTask(r.page, s, { log: () => undefined });
          return seedWaits;
        };
        const arrivalWaits = await count(100, 0); // the 1 s waits that are NOT the seed wait (the arrival poll)
        expect((await count(100, 3)) - arrivalWaits).toBe(1);
        expect((await count(100, 4)) - arrivalWaits).toBe(10);
      });
    });
    it('the tolerated shortfall at the boundary (100 planned: 3 missing proceeds with the empty spots logged, 4 refuses with its own text; 50 planned: 1 proceeds, 2 refuses)', async () => {
      await withMarker(async () => {
        expect(loadScenario('ml-density-100-combat').teleport).toBe(dc().teleport);
        const run = async (n: number, drop: number) => {
          const s = loadScenario(`ml-density-${n}-combat`);
          const { r } = fightWorld(s);
          dropFirst(r, drop);
          const logs: string[] = [];
          const g = await gotoScenarioTask(r.page, s, { log: (m) => logs.push(m) });
          return { g, logs, calls: out(r.calls) };
        };
        const ok3 = await run(100, 3);
        expect(ok3.g.arrived).toBe(true);
        expect(ok3.calls).toContain('@attackable on');
        expect(ok3.logs.join('\n')).toMatch(/97 of the 100 planned creatures found, 3 missing \(tolerated, at most 3\).*#0 wcid \d+ at \(.*#1 .*#2 /);
        const bad4 = await run(100, 4);
        expect(bad4.g.arrived).toBe(false);
        expect(bad4.g.refusal).toMatch(/only 96 of the 100 planned creatures stand on their spots \(4 missing, at most 3 are tolerated\).*empty: #0 /);
        expect(bad4.g.realmError).toBeUndefined();
        expect(bad4.calls).not.toContain('@attackable on');
        expect((await run(50, 1)).g.arrived).toBe(true);
        expect((await run(50, 2)).g.arrived).toBe(false);
      });
    });
    it('a pre-fight read that finds fewer than the planned creatures refuses the run BEFORE the fight starts (no @attackable on)', async () => {
      await withMarker(async () => {
      const s = dc();
      const { r } = fightWorld(s);
      const evaluate = r.page.evaluate;
      r.page.evaluate = async (js: string) => { const v = await evaluate(js); return js === readPopulationJs() ? { center: null, objects: (v as any).objects.slice(5) } : v; };
      const g = await gotoScenarioTask(r.page, s, { log: () => undefined });
      expect(g.arrived).toBe(false);
      expect(g.refusal).toMatch(/pre-fight crowd read: only 45 of the 50 planned/);
      expect(g.realmError).toBeUndefined();
      expect(out(r.calls)).not.toContain('@attackable on');
      });
    });
  });
  it('a marker-only --restore (no --crowd, nothing in the scenario list) after a density combat run leaves the realm FIRST: @telerealm 0, @ungod, @attackable on', async () => {
    await withMarker(async (marker) => {
      writeFileSync(marker, 'GOD OWED since test\n');
      const r = realmWorld({ start: 105, lagWaits: 1 });
      const deps = { goto: async () => ({ arrived: true }), cleanup: async () => ({ remaining: 0 }), sweep: async () => ({ remaining: 0 }), log: () => undefined, err: () => undefined };
      expect(await restoreSession(r.page, { crowds: [], sweep: false, restore: true, home: 'town-noon' }, [], null, deps)).toBe(0);
      expect(out(r.calls)).toEqual(['@telerealm 0', '@ungod', '@attackable on']);
      expect(existsSync(marker)).toBe(false);
    });
  });
  it('the standing density scenario never sends @attackable on or @god (only the reload prep and the realm)', async () => {
    const r = realmWorld({ start: 0, ...t() });
    await gotoScenarioTask(r.page, loadScenario('ml-density-50'), { log: () => undefined });
    expect(out(r.calls).slice(0, 3)).toEqual(['@reload-realms', '@attackable off', '@telerealm 105']);
    expect(out(r.calls)).not.toContain('@god');
    expect(out(r.calls)).not.toContain('@attackable on');
  });
  it('perf-crowd-restore of a combat density scenario leaves the realm FIRST (still god), then @ungod, then @attackable on; enters nothing and deletes nothing', async () => {
    await withMarker(async () => {
      const r = realmWorld({ start: 105, lagWaits: 1 });
      const calls: string[] = [];
      const deps = { goto: async () => { calls.push('goto'); return { arrived: true }; }, cleanup: async () => { calls.push('cleanup'); return { remaining: 0 }; }, sweep: async () => { calls.push('sweep'); return { remaining: 0 }; }, log: () => undefined, err: () => undefined };
      expect(restorable(dc())).toBe(true);
      expect(await restoreSession(r.page, { crowds: ['ml-density-50-combat'], sweep: false, restore: true, home: 'town-noon' }, [dc()], null, deps)).toBe(0);
      expect(calls).toEqual([]);
      expect(out(r.calls)).toEqual(['@telerealm 0', '@ungod', '@attackable on']);
    });
  });
});

describe('applyPinsTask', () => {
  it('applies every pin in the planned order and reports all held', async () => {
    const s = seed();
    const w = fakeWindow();
    const rep = await applyPinsTask(pageFor(w), s);
    expect(rep.held, JSON.stringify(rep.checks.filter((c) => !c.ok))).toBe(true);
    expect(rep.checks.map((c) => c.pin)).toEqual(['errors', 'position', 'preset', 'chosenEffects', 'degradeDistance', 'adaptiveDegradeBias', 'adaptiveDegrade', 'landscapeDrawDistance', 'textureFiltering', 'landscapeTextureDetail', 'environmentTextureDetail', 'buildingDetailTextures', 'landscapeDetailTextures', 'highResMounted', 'degmul', 'renderAdapt', 'timeOfDay', 'dayGroup', 'skyEmitters', 'cameraDistance', 'heading', 'pitch']);
    const order = w.calls.map((c) => c.split(' ')[0]);
    expect(order.indexOf('setPreset')).toBeLessThan(order.indexOf('setDegradePrefs'));
    expect(order.indexOf('pinDayGroup')).toBeLessThan(order.indexOf('freezeTimeOfDay'));
    expect(order.indexOf('freezeTimeOfDay')).toBeLessThan(order.indexOf('resetZoom'));
    expect(order.indexOf('resetZoom')).toBeLessThan(order.indexOf('setPlayerYaw'));
    expect(w.calls).toContain('setPreset high {"persist":false,"clearOverrides":true}');
    expect(w.calls).toContain('setLandscapeDrawDistance 15');
    expect(w.calls).toContain('setDegradePrefs {"adaptiveDegrade":true,"adaptiveDegradeBias":1,"degradeDistance":100}');
    expect(w.calls).toContain('pinDayGroup 0');
    expect(w.calls).toContain('freezeTimeOfDay 0.5');
    expect(w.calls).toContain(`setPlayerYaw ${yawForCompass(135).toFixed(6)}`);
    expect(w.emitters.every((e) => !e.handle.visible)).toBe(true);
    expect(w.ac.cameraController.pitch).toBeCloseTo((-8 * Math.PI) / 180, 9);
  });
  it('skyEmitters "shown" makes every emitter visible and verifies the count', () => {
    const s = seed(); s.pins.skyEmitters = 'shown';
    const w = fakeWindow();
    for (const e of w.emitters) e.handle.visible = false;
    const st = runApply(s, w);
    expect(st.sky).toEqual({ visible: 2, total: 2 });
    expect(judgePins(s, st).checks.find((c) => c.pin === 'skyEmitters')!.ok).toBe(true);
    for (const e of w.emitters) e.handle.visible = false;
    expect(judgePins(s, { ...st, sky: { visible: 0, total: 2 } }).checks.find((c) => c.pin === 'skyEmitters')!.ok).toBe(false);
  });
  it('reports which pins do not hold: URL switches missing, day group refused', () => {
    const s = seed();
    const rep = judgePins(s, runApply(s, fakeWindow({ dayGroupOk: false, urlQuery: '?diag=1' })));
    expect(failed(rep)).toEqual(['dayGroup', 'degmul', 'renderAdapt']);
  });
  it('a page with no sky emitter list yields held:false with a recorded error, not a throw', async () => {
    const s = seed();
    const rep = await applyPinsTask(pageFor(fakeWindow({ sky: false })), s);
    expect(rep.held).toBe(false);
    expect(rep.state.errors.join(' ')).toMatch(/skyEmitters: .*skyEmitters is missing/);
    expect(failed(rep)).toEqual(['errors', 'skyEmitters']);
  });
  it('setters that do nothing do not read as held (the prefs are read back, not assumed)', () => {
    const s = seed();
    const rep = judgePins(s, runApply(s, fakeWindow({ noopSetters: true })));
    expect(failed(rep)).toEqual(['adaptiveDegrade', 'adaptiveDegradeBias', 'buildingDetailTextures', 'degradeDistance', 'environmentTextureDetail', 'landscapeDetailTextures', 'landscapeDrawDistance', 'landscapeTextureDetail', 'textureFiltering']);
  });
  it('highResMounted:false fails a Very High environment-texture pin', () => {
    const s = seed();
    expect(TIER_ROWS.high.environmentTextureDetail).toBe(0);
    expect(failed(judgePins(s, runApply(s, fakeWindow({ highRes: false }))))).toEqual(['highResMounted']);
  });
  it('a preset override that survives clearOverrides fails chosenEffects', () => {
    const s = seed();
    const w = fakeWindow({ stubbornOverride: true });
    expect(failed(judgePins(s, runApply(s, w)))).toEqual(['chosenEffects']);
  });
  it('a preset override IS cleared by the pin when the page honours clearOverrides', () => {
    const s = seed();
    const w = fakeWindow();
    w.gfxState.override = { fakeEffect: true };
    expect(failed(judgePins(s, runApply(s, w)))).toEqual([]);
  });
  it('judgePins fails a camera that stopped short (far limit), a drifted heading, and a wrong pitch', () => {
    const s = seed();
    const st = runApply(s, fakeWindow());
    expect(failed(judgePins(s, { ...st, boom: 3 }))).toEqual(['cameraDistance']);
    expect(failed(judgePins(s, { ...st, yaw: (st.yaw ?? 0) + 0.1 }))).toEqual(['heading']);
    expect(failed(judgePins(s, { ...st, pitch: 0.5 }))).toEqual(['pitch']);
  });
});

describe('readPinsTask', () => {
  it('writes nothing', async () => {
    const s = seed();
    const w = fakeWindow();
    const rep = await readPinsTask(pageFor(w), s);
    expect(w.calls).toEqual([]);
    expect(rep.held).toBe(false); // an unpinned page
    expect(readPinsJs()).not.toMatch(/setPreset|pinDayGroup|freezeTimeOfDay|setPlayerYaw|zoomBy|resetZoom|sendChat/);
  });
  it('a read after apply reports held', async () => {
    const s = seed();
    const w = fakeWindow();
    runApply(s, w);
    expect((await readPinsTask(pageFor(w), s)).held).toBe(true);
  });
});

describe('gotoScenarioTask', () => {
  const crowdSeed = (): PerfScenario => loadScenario('crowd-npcs');
  it('a scenario with population.spawn runs the spawn step after the arrival and BEFORE the pins; one without never calls it', async () => {
    const events: string[] = [];
    const w = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 });
    const page = { evaluate: async (js: string) => { events.push(/^window\.acDebug\.sendChat/.test(js) ? 'sendChat' : /setPreset|gfxabTierOptions/.test(js) ? 'pins' : 'read'); return runInNewContext(js, ctx(w)); }, waitForTimeout: async () => {} };
    const s = crowdSeed();
    const r = await gotoScenarioTask(page, s, { spawn: async (p, sc) => { events.push(`spawn ${sc.name} samePage=${p === page}`); } });
    expect(r.arrived).toBe(true);
    expect(events.filter((e) => e.startsWith('spawn'))).toEqual(['spawn crowd-npcs samePage=true']);
    expect(events.indexOf('spawn crowd-npcs samePage=true')).toBeGreaterThan(events.indexOf('sendChat'));
    expect(events.indexOf('spawn crowd-npcs samePage=true')).toBeLessThan(events.indexOf('pins'));
    const none: string[] = [];
    await gotoScenarioTask(pageFor(fakeWindow()), seed(), { spawn: async () => { none.push('called'); } });
    expect(none).toEqual([]);
  });
  it('a scenario with population.spawn is refused BEFORE its own @teleloc when the page\'s session connection is not local (also with spawn:false, which goes on to @delete); a local one proceeds; a scenario with no spawn never asks', async () => {
    const remote = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30, bridge: 'wss://stage.example.com/ws' });
    await expect(gotoScenarioTask(pageFor(remote), crowdSeed(), { spawn: async () => undefined })).rejects.toThrow(CrowdTargetError);
    await expect(gotoScenarioTask(pageFor(remote), crowdSeed(), { spawn: false })).rejects.toThrow(CrowdTargetError);
    expect(remote.calls).toEqual([]); // not one sendChat, not one pin
    const local = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30, bridge: 'ws://127.0.0.1:9090' });
    expect((await gotoScenarioTask(pageFor(local), crowdSeed(), { spawn: async () => undefined })).arrived).toBe(true);
    // a scenario with no spawn is not judged, whatever its page connects to
    const plainRemote = fakeWindow({ bridge: 'wss://stage.example.com/ws' });
    await expect(gotoScenarioTask(pageFor(plainRemote), seed(), {})).resolves.toBeDefined();
  });
  it('spawn:false skips the step (perf-world-reset removes the crowd instead of making it), and a spawn that throws propagates', async () => {
    const w = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 });
    await gotoScenarioTask(pageFor(w), crowdSeed(), { spawn: false });
    expect(w.calls.filter((c) => c.startsWith('sendChat') && c !== 'sendChat @realm')).toEqual([`sendChat ${crowdSeed().teleport}`]); // the teleport only: no @teleloc to a stand point, no @createliveops
    await expect(gotoScenarioTask(pageFor(fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 })), crowdSeed(), { spawn: async () => { throw new Error('crowd short'); } })).rejects.toThrow('crowd short');
  });
  it('sends the teleport, waits for the cell and position, then judges a pure read taken after frames', async () => {
    const s = seed();
    const w = fakeWindow();
    const waits: number[] = [];
    const page = pageFor(w, (ms) => waits.push(ms));
    const r = await gotoScenarioTask(page, s);
    expect(r.arrived).toBe(true);
    expect(r.report?.held, JSON.stringify(r.report?.checks.filter((c) => !c.ok))).toBe(true);
    expect(w.calls.filter((c) => c !== 'sendChat @realm')[0]).toBe(`sendChat ${s.teleport}`);
    expect(w.calls.filter((c) => c.startsWith('setPreset'))).toHaveLength(1);
    expect(waits).toContain(s.measure.settleMs);
    expect(waits[waits.length - 1]).toBe(500);
    expect(r.report!.checks.at(-1)).toEqual({ pin: 'tierSettled', want: true, got: true, ok: true });
  });
  it('a tier that flips to medium after a frame is held:false (the verdict is a read, not the setters\' echo)', async () => {
    const s = seed();
    const w = fakeWindow();
    const page = pageFor(w, (ms) => { if (ms === 500) { w.gfxState.active = 'medium'; } });
    const r = await gotoScenarioTask(page, s);
    expect(r.report?.held).toBe(false);
    expect(failed(r.report!)).toEqual(['preset']);
  });
  it('late-spawned sky emitters are re-hidden after the settle', async () => {
    const s = seed();
    const w = fakeWindow();
    const page = pageFor(w, (ms) => { if (ms === s.measure.settleMs) for (const e of w.emitters) e.handle.visible = true; });
    const r = await gotoScenarioTask(page, s);
    expect(r.report?.held).toBe(true);
    expect(w.emitters.every((e) => !e.handle.visible)).toBe(true);
  });
  it('same landblock but the wrong cell is not arrived', async () => {
    const s = seed();
    const w = fakeWindow({ cell: 0xA8B50011 });
    const r = await gotoScenarioTask({ evaluate: async (js) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 5)); } }, s, { arriveTimeoutMs: 30 });
    expect(r).toEqual({ arrived: false, report: null });
    expect(w.calls.some((c) => c.startsWith('setPreset'))).toBe(false);
  });
  it('the right cell but 10 m away is not arrived; 1.5 m away is', async () => {
    const s = seed();
    const far = fakeWindow({ x: 46, y: 60 });
    const slow = (w: Fake) => ({ evaluate: async (js: string) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 5)); } });
    expect((await gotoScenarioTask(slow(far), s, { arriveTimeoutMs: 30 })).arrived).toBe(false);
    const close = fakeWindow({ x: 37.5, y: 61 });
    const r = await gotoScenarioTask(pageFor(close), s);
    expect(r.arrived).toBe(true);
    expect(r.report?.held).toBe(true);
  });
  it('judgePins fails a player who is somewhere else', () => {
    const s = seed();
    const st = runApply(s, fakeWindow({ cell: 0xA8B50011 }));
    expect(failed(judgePins(s, st))).toEqual(['position']);
  });
  it('a tier that never settles (HiFi DAT not mounted) is held:false with a tierSettled failure', async () => {
    const s = seed();
    const w = fakeWindow({ highRes: false });
    const page = { evaluate: async (js: string) => runInNewContext(js, ctx(w)), waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 2)); } };
    const r = await gotoScenarioTask(page, s, { settleTimeoutMs: 20 });
    expect(r.arrived).toBe(true);
    expect(failed(r.report!)).toEqual(['highResMounted', 'tierSettled']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Realm and prep (build item 1 of the crowd matrix)

/** A fake server realm on top of fakeWindow: `@telerealm N` takes effect after `lagWaits` waits, `@realm` answers the `[REALM]` system line through gameUI.addSystemMessage. */
function realmWorld(opts: { start?: number; lagWaits?: number; ignoreTelerealm?: boolean; silentRealm?: boolean; teleportDropsRealm?: boolean; cell?: number; x?: number; y?: number; bridge?: string } = {}) {
  const w = fakeWindow({ ...(opts.bridge === undefined ? {} : { bridge: opts.bridge }), ...(opts.cell === undefined ? {} : { cell: opts.cell }), ...(opts.x === undefined ? {} : { x: opts.x }), ...(opts.y === undefined ? {} : { y: opts.y }) });
  const saw: string[] = [];
  const state = { realm: opts.start ?? 0, pending: null as { to: number; left: number } | null };
  const ui = { addSystemMessage(t: string) { saw.push(t); } };
  const origSys = ui.addSystemMessage;
  (w.win.__ac as any).gameUI = ui;
  const calls = w.calls;
  w.win.acDebug.sendChat = (t: string) => {
    calls.push(`sendChat ${t}`);
    if (t === '@realm' && !opts.silentRealm) ui.addSystemMessage(`[REALM] id=${state.realm} inst=0 eph=0 name=Realm${state.realm}`);
    else if (t.startsWith('@telerealm ') && !opts.ignoreTelerealm) state.pending = { to: Number(t.split(' ')[1]), left: opts.lagWaits ?? 2 };
    else if (t.startsWith('@teleloc ') && opts.teleportDropsRealm) state.realm = 0;
  };
  const page = {
    evaluate: async (js: string) => runInNewContext(js, ctx(w)),
    waitForTimeout: async (_ms: number) => { const p = state.pending; if (p && --p.left <= 0) { state.realm = p.to; state.pending = null; } },
  };
  return { w, page, state, saw, calls, ui, origSys };
}
const sends = (calls: string[]): string[] => calls.filter((c) => c.startsWith('sendChat ')).map((c) => c.slice('sendChat '.length));
const realmScenario = (extra: Partial<PerfScenario> = {}): PerfScenario => ({ ...clone(seed()), ...extra });

describe('realm and prep (schema)', () => {
  it('realm is an integer 0..65535 and prep a list of 1..8 single-line admin commands the tools do not own; both are optional', () => {
    expect(bad((s) => { s.realm = 1; s.prep = ['@attackable off']; })).toEqual([]);
    expect(bad((s) => { s.realm = 0; })).toEqual([]);
    expect(bad((s) => { s.realm = -1; }).join()).toMatch(/realm: must be in 0\.\.65535/);
    expect(bad((s) => { s.realm = 1.5; }).join()).toMatch(/realm: must be an integer/);
    expect(bad((s) => { s.realm = 65536; }).join()).toMatch(/realm: must be in/);
    expect(bad((s) => { s.prep = []; }).join()).toMatch(/prep: must be a list of 1 to 8/);
    expect(bad((s) => { s.prep = 'x'; }).join()).toMatch(/prep: must be a list/);
    expect(bad((s) => { s.prep = Array.from({ length: 9 }, () => '@attackable off'); }).join()).toMatch(/prep: must be a list/);
    expect(bad((s) => { s.prep = ['attackable off']; }).join()).toMatch(/prep\[0\]: must be one admin command/);
    expect(bad((s) => { s.prep = ['@attackable off\n@teleloc 1']; }).join()).toMatch(/prep\[0\]: must be one admin command/);
    expect(bad((s) => { s.prep = [5]; }).join()).toMatch(/prep\[0\]/);
    for (const c of ['@teleloc 0x1', '@telerealm 1', '@createliveops 1 1 1', '@delete', '@TELELOC x']) expect(bad((s) => { s.prep = [c]; }).join(), c).toMatch(/owned by the tools/);
  });
  it('realm and prep survive the canonical form, in a fixed place, and a scenario without them serializes exactly as before', () => {
    const s = clone(seed()) as PerfScenario;
    const plain = serializeScenario(s);
    expect(plain).not.toMatch(/realm|prep/);
    s.realm = 1; s.prep = ['@attackable off'];
    const text = serializeScenario(s);
    expect(text.indexOf('"teleport"')).toBeLessThan(text.indexOf('"realm"'));
    expect(text.indexOf('"realm"')).toBeLessThan(text.indexOf('"prep"'));
    expect(text.indexOf('"prep"')).toBeLessThan(text.indexOf('"heading"'));
    expect(serializeScenario(parseScenario(text))).toBe(text);
  });
});

describe('gotoScenarioTask: realm and prep', () => {
  it('prep commands go first, in order, then @telerealm, then the scenario teleport; the realm is read back from the server after the switch and again after the arrival', async () => {
    const r = realmWorld({ start: 0 });
    const s = realmScenario({ realm: 1, prep: ['@attackable off', '@clearsomething 1'] });
    const g = await gotoScenarioTask(r.page, s);
    expect(g.arrived).toBe(true);
    const out = sends(r.calls);
    expect(out.slice(0, 2)).toEqual(['@attackable off', '@clearsomething 1']);
    expect(out.indexOf('@telerealm 1')).toBeGreaterThan(1);
    expect(out.indexOf(s.teleport)).toBeGreaterThan(out.indexOf('@telerealm 1'));
    expect(out.filter((c) => c === '@telerealm 1')).toHaveLength(1);
    // the reply was read before the teleport (the confirm) and after the arrival (the pin)
    expect(out.slice(out.indexOf(s.teleport)).includes('@realm')).toBe(true);
    const realmChecks = g.report!.checks.filter((c) => c.pin === 'realm');
    expect(realmChecks).toEqual([{ pin: 'realm', want: 1, got: 1, ok: true }]);
    expect(failed(g.report!)).toEqual([]);
    // the chat tap is gone and the real method is back exactly as it was
    expect((r.w.win as any).__perfChatTap).toBeUndefined();
    expect((r.w.win.__ac as any).gameUI.addSystemMessage).toBe(r.origSys);
  });
  it('a character already in the scenario realm is not sent @telerealm', async () => {
    const r = realmWorld({ start: 1 });
    const g = await gotoScenarioTask(r.page, realmScenario({ realm: 1 }));
    expect(g.arrived).toBe(true);
    expect(sends(r.calls).some((c) => c.startsWith('@telerealm'))).toBe(false);
  });
  it('realm 0 is explicit too: a character left in realm 1 is sent back and confirmed', async () => {
    const r = realmWorld({ start: 1 });
    const g = await gotoScenarioTask(r.page, realmScenario({ realm: 0 }));
    expect(g.arrived).toBe(true);
    expect(sends(r.calls)).toContain('@telerealm 0');
    expect(g.report!.checks.find((c) => c.pin === 'realm')).toEqual({ pin: 'realm', want: 0, got: 0, ok: true });
  });
  it('a scenario with no realm and no prep, with the account already in realm 0, reads @realm once, sends no @telerealm and leaves no tap', async () => {
    const r = realmWorld({ start: 0 });
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: () => undefined });
    expect(g.arrived).toBe(true);
    expect(sends(r.calls)).toEqual(['@realm', realmScenario().teleport]);
    expect(g.report!.checks.some((c) => c.pin === 'realm')).toBe(false);
    expect((r.w.win as any).__perfChatTap).toBeUndefined();
  });
  it('a scenario with no realm and the account left in a scene realm (121) returns it to realm 0, verified, BEFORE the teleport', async () => {
    const r = realmWorld({ start: 121 });
    const logs: string[] = [];
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: (m) => logs.push(m) });
    expect(g.arrived).toBe(true);
    const out = sends(r.calls);
    expect(out.filter((c) => c.startsWith('@telerealm'))).toEqual(['@telerealm 0']);
    expect(out.indexOf(realmScenario().teleport)).toBeGreaterThan(out.indexOf('@telerealm 0'));
    expect(r.state.realm).toBe(0);
    expect(logs.join('\n')).toMatch(/realm 121/);
    expect((r.w.win as any).__perfChatTap).toBeUndefined();
  });
  it('a scenario with no realm and a restore the server never confirms stops BEFORE the teleport', async () => {
    const r = realmWorld({ start: 121, ignoreTelerealm: true });
    let t = 0;
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: () => undefined, realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } });
    expect(g.arrived).toBe(false);
    expect(g.realmError).toMatch(/realm 0 never confirmed/);
    expect(sends(r.calls).some((c) => c.startsWith('@teleloc'))).toBe(false);
  });
  it('a scenario with no realm on a server that never answers @realm is left alone: no @telerealm, the teleport still goes', async () => {
    const r = realmWorld({ start: 121, silentRealm: true });
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: () => undefined });
    expect(g.arrived).toBe(true);
    expect(sends(r.calls).some((c) => c.startsWith('@telerealm'))).toBe(false);
  });
  it('a realm switch the server never makes stops goto BEFORE the teleport, with the server\'s last answer in realmError', async () => {
    const r = realmWorld({ start: 0, ignoreTelerealm: true });
    let t = 0;
    const g = await gotoScenarioTask(r.page, realmScenario({ realm: 1 }), { realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } });
    expect(g.arrived).toBe(false);
    expect(g.report).toBeNull();
    expect(g.realmError).toMatch(/realm 1 never confirmed after @telerealm 1/);
    expect(g.realmError).toMatch(/\[REALM\] id=0/);
    expect(sends(r.calls).some((c) => c.startsWith('@teleloc'))).toBe(false); // nothing was teleported inside the wrong realm
  });
  it('a server that never answers @realm is refused as unverified, not read as realm 0', async () => {
    const r = realmWorld({ start: 0, silentRealm: true });
    let t = 0;
    const g = await gotoScenarioTask(r.page, realmScenario({ realm: 0 }), { realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } });
    expect(g.arrived).toBe(false);
    expect(g.realmError).toMatch(/no \[REALM\] reply/);
    expect(sends(r.calls).some((c) => c.startsWith('@teleloc'))).toBe(false);
  });
  it('a teleport that drops the realm again is caught by the read after the arrival: the realm pin fails and held is false', async () => {
    const r = realmWorld({ start: 0, teleportDropsRealm: true });
    const g = await gotoScenarioTask(r.page, realmScenario({ realm: 1 }));
    expect(g.arrived).toBe(true);
    expect(failed(g.report!)).toEqual(['realm']);
    expect(g.report!.held).toBe(false);
    expect(g.report!.checks.find((c) => c.pin === 'realm')).toEqual({ pin: 'realm', want: 1, got: 0, ok: false });
  });
  it('the chat tap passes every line through to the real addSystemMessage and is idempotent', async () => {
    const r = realmWorld({ start: 1 });
    await gotoScenarioTask(r.page, realmScenario({ realm: 1 }));
    expect(r.saw.filter((l) => l.startsWith('[REALM]')).length).toBeGreaterThanOrEqual(2); // the real sink saw both replies, so the tap swallows nothing
  });
  it('waitForRealmArrival polls the server position until it is back at the spot (same cell, within the arrival tolerance), and gives up at the deadline', async () => {
    const spot = { cellId: 0xA8B5000B, x: 36.5, y: 60.5 };
    const seq: any[] = [null, { cellId: 0x00010001, x: 1, y: 1 }, { cellId: 0xA8B5000B, x: 36.5, y: 60.5 }];
    let reads = 0, waits = 0;
    const page = { evaluate: async () => ({ position: seq[Math.min(reads++, seq.length - 1)] }), waitForTimeout: async () => { waits++; } };
    expect(await waitForRealmArrival(page as any, spot, 60_000)).toBe(true);
    expect(reads).toBe(3); expect(waits).toBe(3);
    let t = 0;
    const never = { evaluate: async () => ({ position: null }), waitForTimeout: async () => undefined };
    expect(await waitForRealmArrival(never as any, spot, 5000, () => (t += 2000))).toBe(false);
  });
  it('a no-realm scenario returning from realm 121 waits for the server to report the character back at its spot before the teleport', async () => {
    const r = realmWorld({ start: 121 });
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: () => undefined });
    expect(g.arrived).toBe(true);
    const out = sends(r.calls);
    expect(out.indexOf(realmScenario().teleport)).toBeGreaterThan(out.indexOf('@telerealm 0'));
  });
  it('a no-realm scenario on a page without gameUI (the chat tap cannot install) is left alone: no answer, no @telerealm, the teleport still goes', async () => {
    const r = realmWorld({ start: 121 });
    delete (r.w.win.__ac as any).gameUI;
    const logs: string[] = [];
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: (m) => logs.push(m) });
    expect(g.arrived).toBe(true);
    expect(sends(r.calls)).toEqual([realmScenario().teleport]);
    expect(logs.join('\n')).toMatch(/cannot read @realm/);
  });
  it('a no-realm scenario on a non-local page sends no @realm and no @telerealm (never a command to a stage or prod page)', async () => {
    const r = realmWorld({ start: 121, bridge: 'wss://stage.example.com/ws' });
    const g = await gotoScenarioTask(r.page, realmScenario(), { log: () => undefined });
    expect(g.arrived).toBe(true);
    expect(sends(r.calls)).toEqual([realmScenario().teleport]);
  });
  it('a realm return whose position never reads back logs the miss and teleports anyway; the wait is capped at REALM_ARRIVE_TIMEOUT_MS', async () => {
    expect(REALM_ARRIVE_TIMEOUT_MS).toBe(15_000);
    const r = realmWorld({ start: 121 });
    const logs: string[] = [];
    let reads = 0;
    // the 15 s wait runs on a fake Date that each waitForTimeout advances (no real time passes)
    vi.useFakeTimers({ toFake: ['Date'] });
    const page = { evaluate: r.page.evaluate, waitForTimeout: async (ms: number) => { await r.page.waitForTimeout(ms); vi.setSystemTime(Date.now() + ms); } };
    // the first position read (before the switch) is real; every later one reads null (loginComplete false)
    const inner = page.evaluate;
    page.evaluate = async (js: string) => { const out = await inner(js); if (js.includes('collisionState') && reads++ > 0 && out && typeof out === 'object') return { ...(out as object), position: null }; return out; };
    let g;
    try { g = await gotoScenarioTask(page, realmScenario(), { log: (m) => logs.push(m) }); } finally { vi.useRealTimers(); }
    expect(logs.join('\n')).toMatch(/back in realm 0 but position did not read back; teleporting anyway/);
    expect(sends(r.calls)).toContain(realmScenario().teleport);
    expect(g.arrived).toBe(false); // the arrival check reads the same dead position, so the run is refused after the teleport
  });
  it('parseRealmLine reads ACE\'s RealmLine.Format and nothing else', () => {
    expect(parseRealmLine('[REALM] id=1 inst=0 eph=0 name=Weave')).toEqual({ id: 1, inst: 0, eph: false, name: 'Weave', line: '[REALM] id=1 inst=0 eph=0 name=Weave' });
    expect(parseRealmLine('[REALM] id=12 inst=3 eph=1 name=unregistered')?.eph).toBe(true);
    expect(parseRealmLine('Teleporting to realm 1...')).toBeNull();
    expect(parseRealmLine('[REALM] id=x')).toBeNull();
  });
});

describe('restoreRealmTask and perf-crowd-restore (the EXIT trap of the crowd matrix)', () => {
  it('sends @attackable on, then @telerealm 0, verifies realm 0 from the @realm reply, then (best effort) the home teleport; the chat tap is removed', async () => {
    const r = realmWorld({ start: 1, lagWaits: 2 });
    const reading = await restoreRealmTask(r.page, { homeTeleport: '@teleloc 0xA9B30010 [34.67 169.39 93.77] 0.8823 0 0 -0.4708' });
    expect(reading.id).toBe(0);
    expect(r.state.realm).toBe(0);
    const out = sends(r.calls);
    expect(out.filter((c) => c !== '@realm')).toEqual(['@attackable on', '@telerealm 0', '@teleloc 0xA9B30010 [34.67 169.39 93.77] 0.8823 0 0 -0.4708']);
    expect(out.indexOf('@attackable on')).toBeLessThan(out.indexOf('@telerealm 0'));
    expect(r.ui.addSystemMessage).toBe(r.origSys); // the sink is the game's own again
  });
  it('a server that never answers realm 0 throws RealmError naming the last answer (the trap reports it, exit 3) and still removes the tap', async () => {
    const r = realmWorld({ start: 1, ignoreTelerealm: true });
    let t = 0;
    await expect(restoreRealmTask(r.page, { switchTimeoutMs: 6000, now: () => (t += 3000) })).rejects.toBeInstanceOf(RealmError);
    expect(r.ui.addSystemMessage).toBe(r.origSys);
    expect(sends(r.calls)).toContain('@attackable on'); // attackable is restored even when the realm is not
  });
  it('already in realm 0: @attackable on is still sent and no @telerealm is', async () => {
    const r = realmWorld({ start: 0 });
    await restoreRealmTask(r.page);
    expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on']);
  });
  it('a scenario that changed nothing (no realm, spawn, fixed population or prep) is always dropped, one with a prep or a realm is kept, and the login is skipped only when nothing is left (--skip-unrestorable is the same thing, spelled out)', () => {
    expect(parseRestoreArgs(['--crowd', 'holtburg-town-view', '--restore', '--skip-unrestorable']).skipUnrestorable).toBe(true);
    expect(parseRestoreArgs(['--crowd', 'holtburg-town-view', '--restore']).skipUnrestorable).toBeUndefined();
    const tent = loadScenario('holtburg-town-view'); // outdoors: an indoor plain scenario is kept for its teleport home (verify-perf-queue-ready.ts)
    expect(restorable(tent)).toBe(false);
    expect(nothingToRestore(tent)).toBe(true);
    // a plain scenario with a prep is kept: its `@attackable off` would stay behind
    const withPrep = { ...tent, prep: ['@attackable off'] } as PerfScenario;
    expect(nothingToRestore(withPrep)).toBe(false);
    // a scenario with a realm (a density scenario) is restorable and kept
    const drift = loadScenario('drift-hub-wall');
    expect(nothingToRestore(drift)).toBe(false);
    const load = (n: string): PerfScenario => (n === 'holtburg-town-view' ? tent : n === 'prepped' ? withPrep : loadScenario(n));
    for (const flag of [['--skip-unrestorable'], []]) {
      const none = dropUnrestorable(parseRestoreArgs(['--crowd', 'holtburg-town-view', '--restore', ...flag]), load);
      expect(none.skipped).toEqual(['holtburg-town-view']);
      expect(none.options.crowds).toEqual([]);
      expect(none.skipLogin).toBe(true);
      const mixed = dropUnrestorable(parseRestoreArgs(['--crowd', 'holtburg-town-view', '--crowd', 'drift-hub-wall', '--restore', ...flag]), load);
      expect(mixed.skipped).toEqual(['holtburg-town-view']);
      expect(mixed.options.crowds).toEqual(['drift-hub-wall']);
      expect(mixed.skipLogin).toBe(false);
      const prepped = dropUnrestorable(parseRestoreArgs(['--crowd', 'prepped', '--restore', ...flag]), load);
      expect(prepped.skipped).toEqual([]);
      expect(prepped.skipLogin).toBe(false);
    }
    // a GOD-OWED marker keeps the login: only a login can @ungod the character
    expect(dropUnrestorable(parseRestoreArgs(['--crowd', 'holtburg-town-view', '--restore']), load, true).skipLogin).toBe(false);
  });
  it('parseRestoreArgs: needs something to do, takes several --crowd names, refuses unknown flags and a repeated crowd', () => {
    expect(parseRestoreArgs(['--crowd', 'crowd-ml-n40-day', '--crowd', 'crowd-exc-n40', '--restore'])).toEqual({ crowds: ['crowd-ml-n40-day', 'crowd-exc-n40'], sweep: false, restore: true, home: 'town-noon' });
    expect(parseRestoreArgs(['--restore', '--home', 'town-40fps']).home).toBe('town-40fps');
    expect(() => parseRestoreArgs([])).toThrow(/nothing to do/);
    expect(() => parseRestoreArgs(['--bogus'])).toThrow(/unknown argument/);
    expect(() => parseRestoreArgs(['--crowd'])).toThrow(/needs a scenario name/);
    expect(() => parseRestoreArgs(['--crowd', 'a', '--crowd', 'a'])).toThrow(/twice/);
  });
});

describe('review fixes F2, F6, F10 (restore always runs, loopback guard for realm/prep/crowdId, the chat tap comes off)', () => {
  const REMOTE = 'wss://stage.example.com/ws';
  const noRestore = { crowds: [] as string[], sweep: false, restore: true, home: 'town-noon' };
  const dep = (over: Partial<Parameters<typeof restoreSession>[4]> = {}) => ({
    goto: async () => ({ arrived: true }), cleanup: async () => ({ remaining: 0 }), sweep: async () => ({ remaining: 0 }), log: () => undefined, err: () => undefined, ...over,
  });
  it('F2: a crowd removal that throws does not stop the restore: @attackable on and @telerealm 0 are still sent, the next crowd still runs, the exit is non-zero', async () => {
    const r = realmWorld({ start: 1, lagWaits: 1 });
    const a = realmScenario({ name: 'crowd-a' }), b = realmScenario({ name: 'crowd-b' });
    const seen: string[] = [];
    const code = await restoreSession(r.page, { ...noRestore, crowds: ['crowd-a', 'crowd-b'] }, [a, b], null, dep({
      cleanup: async (s) => { seen.push(s.name); if (s.name === 'crowd-a') throw new Error('population read failed'); return { remaining: 0 }; },
    }));
    expect(code).toBe(3);
    expect(seen).toEqual(['crowd-a', 'crowd-b']);
    expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on', '@telerealm 0']);
    expect(r.state.realm).toBe(0);
  });
  it('F2: a crowd that is not reached or still lists members is a non-zero exit, and the restore runs after it', async () => {
    const r = realmWorld({ start: 1, lagWaits: 1 });
    const code = await restoreSession(r.page, { ...noRestore, crowds: ['x'] }, [realmScenario({ name: 'x' })], null, dep({ cleanup: async () => ({ remaining: 2 }) }));
    expect(code).toBe(3);
    expect(sends(r.calls)).toContain('@attackable on');
    const r2 = realmWorld({ start: 1, lagWaits: 1 });
    expect(await restoreSession(r2.page, { ...noRestore, crowds: ['x'] }, [realmScenario({ name: 'x' })], null, dep({ goto: async () => ({ arrived: false }) }))).toBe(3);
    expect(sends(r2.calls)).toContain('@telerealm 0');
  });
  it('F2: with nothing to remove the restore alone exits 0; a restore that cannot read realm 0 back exits 3', async () => {
    const r = realmWorld({ start: 1, lagWaits: 1 });
    expect(await restoreSession(r.page, noRestore, [], null, dep())).toBe(0);
    const bad = realmWorld({ start: 1, ignoreTelerealm: true });
    let t = 0; const errs: string[] = [];
    expect(await restoreSession(bad.page, noRestore, [], null, dep({ err: (m) => errs.push(m), realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } }))).toBe(3);
    expect(errs.join()).toMatch(/realm 0 did not read back/);
    expect(sends(bad.calls)).toContain('@attackable on');
  });
  it('F6: realm, prep or a crowdId alone (no spawn) make goto refuse a remote page before one command', async () => {
    for (const extra of [{ realm: 1 }, { prep: ['@attackable off'] }, { population: { ...seed().population, crowdId: 'crowd-x' } }] as Array<Partial<PerfScenario>>) {
      const r = realmWorld({ start: 0, bridge: REMOTE });
      await expect(gotoScenarioTask(r.page, realmScenario(extra))).rejects.toThrow(CrowdTargetError);
      expect(r.calls.filter((c) => c.startsWith('sendChat ')), JSON.stringify(Object.keys(extra))).toEqual([]);
    }
    const plain = realmWorld({ start: 0, bridge: REMOTE });
    await expect(gotoScenarioTask(plain.page, realmScenario())).resolves.toBeDefined(); // nothing of the crowd family: not judged
  });
  it('F6: the restore alone (no crowd) refuses a remote page and sends nothing', async () => {
    const r = realmWorld({ start: 1, bridge: REMOTE });
    await expect(restoreSession(r.page, noRestore, [], null, dep())).rejects.toThrow(CrowdTargetError);
    expect(sends(r.calls)).toEqual([]);
  });
  it('F10: the chat tap is off the sink when the realm never confirms and when the teleport never arrives', async () => {
    const a = realmWorld({ start: 0, ignoreTelerealm: true });
    let t = 0;
    const g1 = await gotoScenarioTask(a.page, realmScenario({ realm: 1 }), { realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } });
    expect(g1.arrived).toBe(false);
    expect(a.ui.addSystemMessage).toBe(a.origSys);
    const b = realmWorld({ start: 1, cell: 0x12340001, x: 5, y: 5 });
    const slow = { evaluate: b.page.evaluate, waitForTimeout: async () => { await new Promise((x) => setTimeout(x, 5)); await b.page.waitForTimeout(0); } };
    const g2 = await gotoScenarioTask(slow, realmScenario({ realm: 1 }), { arriveTimeoutMs: 30 });
    expect(g2.arrived).toBe(false);
    expect(b.ui.addSystemMessage).toBe(b.origSys);
  });
});

describe('review round 2: R1 (RESTORE-OWED repaired by goto), N4 (no restore after a mid-loop CrowdTargetError)', () => {
  const REMOTE = 'wss://stage.example.com/ws';
  /** Run `fn` with a RESTORE-OWED marker file and PERF_RESTORE_OWED_FILE pointing at it (vitest points the variable at a path that never exists otherwise). */
  async function withMarker<T>(fn: (marker: string) => Promise<T>, write = true): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'owed-'));
    const marker = join(dir, 'RESTORE-OWED');
    if (write) writeFileSync(marker, 'RESTORE OWED since test\nARGS=--restore\n');
    const prev = process.env.PERF_RESTORE_OWED_FILE;
    process.env.PERF_RESTORE_OWED_FILE = marker;
    try { return await fn(marker); } finally { if (prev === undefined) delete process.env.PERF_RESTORE_OWED_FILE; else process.env.PERF_RESTORE_OWED_FILE = prev; }
  }
  it('R1: with the marker present, ANY scenario (no realm, no prep) first sends @attackable on and @telerealm 0, verified from @realm, then its own teleport; the marker is deleted', async () => {
    await withMarker(async (marker) => {
      const r = realmWorld({ start: 1, lagWaits: 1 });
      const s = realmScenario();
      expect(s.realm).toBeUndefined(); expect(s.prep).toBeUndefined();
      const logs: string[] = [];
      const g = await gotoScenarioTask(r.page, s, { log: (m) => logs.push(m) });
      expect(g.arrived).toBe(true);
      expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on', '@telerealm 0', s.teleport]);
      expect(r.state.realm).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(logs.join('\n')).toMatch(/RESTORE-OWED repaired/);
      expect(r.ui.addSystemMessage).toBe(r.origSys); // the tap is off
    });
  });
  it('R1: a scenario with its own realm is repaired to realm 0 first, then enters its realm', async () => {
    await withMarker(async (marker) => {
      const r = realmWorld({ start: 1, lagWaits: 1 });
      const g = await gotoScenarioTask(r.page, realmScenario({ realm: 1, prep: ['@attackable off'] }), { log: () => undefined });
      expect(g.arrived).toBe(true);
      const out = sends(r.calls).filter((c) => c !== '@realm');
      expect(out.slice(0, 4)).toEqual(['@attackable on', '@telerealm 0', '@attackable off', '@telerealm 1']);
      expect(existsSync(marker)).toBe(false);
    });
  });
  it('R1 control: without a marker goto sends no @attackable on (the realm return of a scenario without a realm is only @telerealm 0)', async () => {
    await withMarker(async () => {
      const r = realmWorld({ start: 1, lagWaits: 1 });
      const s = realmScenario();
      expect((await gotoScenarioTask(r.page, s)).arrived).toBe(true);
      expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@telerealm 0', s.teleport]);
      expect(r.state.realm).toBe(0);
    }, false);
  });
  it('R1: a repair whose realm 0 never reads back keeps the marker, returns arrived:false with a RESTORE-OWED error and sends no teleport', async () => {
    await withMarker(async (marker) => {
      const r = realmWorld({ start: 1, ignoreTelerealm: true });
      let t = 0;
      const s = realmScenario();
      const g = await gotoScenarioTask(r.page, s, { log: () => undefined, realm: { switchTimeoutMs: 20_000, now: () => (t += 5000) } });
      expect(g.arrived).toBe(false);
      expect(g.realmError).toMatch(/RESTORE-OWED repair: realm 0 never confirmed/);
      expect(existsSync(marker)).toBe(true);
      expect(sends(r.calls)).not.toContain(s.teleport);
      expect(r.ui.addSystemMessage).toBe(r.origSys);
    });
  });
  it('R1: a page on a non-local server is left alone: no command, the marker stays, the scenario still runs', async () => {
    await withMarker(async (marker) => {
      const r = realmWorld({ start: 1, bridge: REMOTE });
      const s = realmScenario();
      const g = await gotoScenarioTask(r.page, s, { log: () => undefined });
      expect(g.arrived).toBe(true);
      expect(sends(r.calls)).toEqual([s.teleport]);
      expect(existsSync(marker)).toBe(true);
    });
  });
  it('R1: under vitest the marker variable points at a path that never exists, so a real RESTORE-OWED marker can never reach a goto test (vitest.config.ts test.env)', () => {
    expect(process.env.PERF_RESTORE_OWED_FILE).toBe('/nonexistent-dir/dw-restore-owed-vitest');
    expect(existsSync(restoreOwedPath())).toBe(false);
  });
  it('smoke fix: the restore login URL carries debug=1 (a production-shaped build installs window.__ac only then), diag=1, the perf account and the local server, like perf-ablate\'s', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3233/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacjs' } as NodeJS.ProcessEnv;
    const url = new URL(await restoreGameUrl(env));
    expect(url.origin).toBe('http://127.0.0.1:3233');
    expect(url.searchParams.get('debug')).toBe('1');
    expect(url.searchParams.get('diag')).toBe('1');
    expect(url.searchParams.get('account')).toBe('perfacjs');
    expect(url.searchParams.get('bridge')).toBe('ws://127.0.0.1:9090');
    expect(url.searchParams.get('cb')).toBe('perf-crowd-restore');
    expect(() => assertLocalCrowdTarget(url.toString())).not.toThrow();
  });
  it('smoke fix: the restore tool logs in with restoreGameUrl (debug=1), not the bare gameUrl', () => {
    const src = readFileSync(join(__dirname, '..', 'tools', 'perf-crowd-restore.ts'), 'utf8');
    expect(src).toMatch(/const url = await restoreGameUrl\(\);/);
    expect(src).toMatch(/perfLoginUrl\('perf-crowd-restore', env\)/);
    expect(src).not.toMatch(/gameUrl\(\{ role: 'perf', cb: 'perf-crowd-restore' \}\)/);
  });
  it('perfLoginUrl (shared by the restore, the world reset and the probe): debug=1 and diag=1, the perf account, the local server, and the tool\'s own cb', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3233/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacjs' } as NodeJS.ProcessEnv;
    for (const cb of ['perf-world-reset', 'perf-crowd-restore', 'perf-drawcall-probe']) {
      const url = new URL(await perfLoginUrl(cb, env));
      expect(url.origin, cb).toBe('http://127.0.0.1:3233');
      expect(url.searchParams.get('debug'), cb).toBe('1');
      expect(url.searchParams.get('diag'), cb).toBe('1');
      expect(url.searchParams.get('account'), cb).toBe('perfacjs');
      expect(url.searchParams.get('cb'), cb).toBe(cb);
      expect(() => assertLocalCrowdTarget(url.toString()), cb).not.toThrow();
    }
  });
  it('perf-world-reset logs in with perfLoginUrl at BOTH its sites (reset and crowdReset), never the bare gameUrl', () => {
    const src = readFileSync(join(__dirname, '..', 'tools', 'perf-world-reset.ts'), 'utf8');
    expect(src.match(/const url = await perfLoginUrl\('perf-world-reset'\)/g)?.length).toBe(2);
    expect(src).not.toMatch(/gameUrl\(\{ role: 'perf', cb: 'perf-world-reset' \}\)/);
  });
  it('R4-2: perfLoginUrl keeps a tool\'s extra params and adds debug=1 (unless the extras set debug)', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3233/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacjs' } as NodeJS.ProcessEnv;
    const u = new URL(await perfLoginUrl('perf-scenario', env, [['degmul', '2'], ['renderAdapt', '0']]));
    expect(u.searchParams.get('degmul')).toBe('2');
    expect(u.searchParams.get('renderAdapt')).toBe('0');
    expect(u.searchParams.get('debug')).toBe('1');
    expect(u.searchParams.get('diag')).toBe('1');
    const own = new URL(await perfLoginUrl('perf-scenario', env, [['debug', '0']]));
    expect(own.searchParams.getAll('debug')).toEqual(['0']);
  });
  it('perfLoginUrl: fastboot=0 only when the tool imports its own game files (AC_DW_FILES_DIR), and a caller\'s fastboot=1 wins', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3233/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacjs' } as NodeJS.ProcessEnv;
    const own = { ...env, AC_DW_FILES_DIR: '/dw-files' } as NodeJS.ProcessEnv;
    expect(new URL(await perfLoginUrl('perf-scenario', own)).searchParams.getAll('fastboot')).toEqual(['0']);
    expect(new URL(await perfLoginUrl('perf-scenario', env)).searchParams.has('fastboot')).toBe(false);
    expect(new URL(await perfLoginUrl('perf-scenario', { ...env, AC_DW_FILES_DIR: '' })).searchParams.has('fastboot')).toBe(false);
    expect(new URL(await perfLoginUrl('perf-scenario', own, [['fastboot', '1']])).searchParams.getAll('fastboot')).toEqual(['1']);
  });
  it('ownFilesPageUrl (the login helpers): fastboot=0 with own game files unless the URL names it; gameUrl alone never adds it', () => {
    const env = { AC_BASE: 'http://127.0.0.1:3233/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacjs' } as NodeJS.ProcessEnv;
    const own = { ...env, AC_DW_FILES_DIR: '/dw-files' } as NodeJS.ProcessEnv;
    const boot = (url: string): string[] => new URL(url).searchParams.getAll('fastboot');
    const url = gameUrl({ env: own, params: [['debug', '1']] });
    expect(boot(url)).toEqual([]); // a tool that opens this itself and never imports keeps the fast boot
    expect(boot(ownFilesPageUrl(url, own))).toEqual(['0']);
    expect(boot(ownFilesPageUrl(`${url}&fastboot=1`, own))).toEqual(['1']);
    expect(boot(ownFilesPageUrl(url, env))).toEqual([]);
    expect(boot(ownFilesPageUrl(url, { ...env, AC_DW_FILES_DIR: '' }))).toEqual([]);
    const hashed = new URL(ownFilesPageUrl(`${url}#a#b`, own));
    expect([hashed.searchParams.get('fastboot'), hashed.hash]).toEqual(['0', '#a#b']);
    expect(ownFilesPageUrl('http://127.0.0.1:3233/launcher', own)).toBe('http://127.0.0.1:3233/launcher');
  });
  it('N4: a CrowdTargetError thrown mid-loop propagates and the restore commands are NOT sent to that page', async () => {
    const noRestore = { crowds: ['x'], sweep: false, restore: true, home: 'town-noon' };
    const r = realmWorld({ start: 1, lagWaits: 1 });
    await expect(restoreSession(r.page, noRestore, [realmScenario({ name: 'x' })], null, {
      goto: async () => { throw new CrowdTargetError('the page is no longer local'); },
      cleanup: async () => ({ remaining: 0 }), sweep: async () => ({ remaining: 0 }), log: () => undefined, err: () => undefined,
    })).rejects.toThrow(CrowdTargetError);
    expect(sends(r.calls)).toEqual([]);
    expect(r.state.realm).toBe(1);
  });
});

describe('review round 2: N5 (each exported function keeps its own doc comment)', () => {
  it('the doc comment directly above gotoScenarioTask is its own (the teleport and pins), and the one above needsLocalOnly is its own', () => {
    const src = readFileSync(join(__dirname, '..', 'tools', 'lib', 'perf-scenario.ts'), 'utf8');
    const docAbove = (decl: string): string => {
      const at = src.indexOf(decl);
      expect(at, decl).toBeGreaterThan(0);
      const end = src.lastIndexOf('*/', at);
      expect(src.slice(end + 2, at).trim(), `nothing but the doc comment sits between it and ${decl}`).toBe('');
      return src.slice(src.lastIndexOf('/**', end), end + 2);
    };
    expect(docAbove('export async function gotoScenarioTask(')).toMatch(/Teleport to the scenario and wait until the server has the player/);
    expect(docAbove('export function needsLocalOnly(')).toMatch(/Whether a scenario's commands are crowd-matrix commands/);
  });
});

describe('crowd matrix scenarios (tools/gen-crowd-scenarios.ts)', () => {
  const load = (n: string): PerfScenario => loadScenario(n);
  const ML = CROWD_MATRIX.filter((n) => n.startsWith('crowd-ml-')), EXC = CROWD_MATRIX.filter((n) => n.startsWith('crowd-exc-'));
  /** What the matrix compares across variants of one location; each must be IDENTICAL. */
  const shared = (s: PerfScenario) => ({ teleport: s.teleport, heading: s.heading, pitch: s.pitch, cameraDistance: s.cameraDistance, preset: s.preset, tier: s.tier, measure: s.measure, realm: s.realm, prep: s.prep, crowdId: s.population.crowdId });
  it('the committed files are exactly what the generator makes (one script, so the variants cannot drift; regenerate with tools/gen-crowd-scenarios.ts)', () => {
    const made = crowdScenarioFiles();
    expect([...made.keys()].sort()).toEqual([...CROWD_MATRIX].sort());
    for (const [n, text] of made) expect(readFileSync(join(SCENARIO_DIR, `${n}.json`), 'utf8'), n).toBe(text);
  });
  it('the 6 ML scenarios share teleport, heading, pitch, cameraDistance, preset, tier, measure, realm 1, prep and crowdId; the 3 excavation ones likewise', () => {
    for (const group of [ML, EXC]) {
      const first = shared(load(group[0]));
      for (const n of group) expect(shared(load(n)), n).toEqual(first);
    }
    expect(shared(load(ML[0])).realm).toBe(1);
    expect(shared(load(ML[0])).prep).toEqual(['@attackable off']);
    expect(shared(load(ML[0])).crowdId).toBe('crowd-ml');
    expect(shared(load(EXC[0])).crowdId).toBe('crowd-exc');
    expect(shared(load(ML[0])).crowdId).not.toBe(shared(load(EXC[0])).crowdId);
  });
  it('the ML pins are town-noon\'s for day and town-40fps\'s for night: the day and night variants differ in nothing but name, notes, pins.timeOfDay and pins.dayGroup', () => {
    for (const n of [0, 20, 40]) {
      const d = load(`crowd-ml-n${n}-day`), g = load(`crowd-ml-n${n}-night`);
      expect(d.pins).toEqual(load('town-noon').pins);
      expect(g.pins).toEqual(load('town-40fps').pins);
      const strip = (s: PerfScenario): Record<string, any> => { const c = clone(s) as unknown as Record<string, any>; delete c.name; delete c.notes; delete c.pins.timeOfDay; delete c.pins.dayGroup; return c; };
      expect(strip(d)).toEqual(strip(g));
      expect(d.pins.timeOfDay).not.toBe(g.pins.timeOfDay);
    }
    for (const n of EXC) expect(load(n).pins).toEqual(load('town-noon').pins);
  });
  it('the spawn lists are nested (N=40 starts with the N=20 list entry for entry) and the expectation is natural + N', () => {
    for (const [a, b] of [['crowd-ml-n20-day', 'crowd-ml-n40-day'], ['crowd-ml-n20-night', 'crowd-ml-n40-night'], ['crowd-exc-n20', 'crowd-exc-n40']]) {
      const s20 = load(a).population.spawn![0], s40 = load(b).population.spawn![0];
      expect(s20.wcid).toBe(1008454); expect(s40.wcid).toBe(s20.wcid);
      expect(s20.stands).toHaveLength(20); expect(s40.stands).toHaveLength(40);
      expect(s40.stands!.slice(0, 20)).toEqual(s20.stands);
    }
    for (const n of [0, 20, 40]) {
      for (const v of ['day', 'night']) expect(load(`crowd-ml-n${n}-${v}`).population.expect).toEqual({ radiusM: 60, byWcid: { '1008454': n }, tolerancePct: 10 });
      expect(load(`crowd-exc-n${n}`).population.expect).toEqual({ radiusM: 40, byWcid: { '1008454': 4 + n, '1008455': 2 }, tolerancePct: 10 });
    }
    for (const n of ['crowd-ml-n0-day', 'crowd-ml-n0-night', 'crowd-exc-n0']) expect(load(n).population.spawn, n).toBeUndefined();
  });
  it('none of them is in the nightly set (they spawn objects: local server, Developer account, cleanup)', () => {
    for (const n of CROWD_MATRIX) expect(loadSet('nightly')).not.toContain(n);
  });
});

describe('ml-fight-replay (tools/gen-ml-fight-replay.ts: the 49-creature fight of the ml-fight capture, stood on the local server)', () => {
  const load = (n: string): PerfScenario => loadScenario(n);
  const cap = (): PerfScenario => load('ml-fight');
  const replay = (): PerfScenario => load('ml-fight-replay');
  const SPAWNCHECK = join(SCENARIO_DIR, '..', 'ml-fight-replay-spawncheck.json');
  /** The capture's sha256 (LF bytes). Recapturing ml-fight is a deliberate act: update this, regenerate the replay (tools/gen-ml-fight-replay.ts) and redo the spawncheck evidence. */
  const CAPTURE_SHA256 = 'f64940b77f0a921c64c11e13a4d96165a334fc5f1e77a3ff46b19396aa29480b';
  /** The wcid counts of the owner's capture, written out here independently of the file. */
  const CAPTURE_COUNTS = { '1002840': 6, '1002842': 7, '1002843': 4, '1002845': 1, '1002846': 13, '1003650': 8, '1003652': 10 };
  /** The spawned count of each wcid in a scenario, from the spawn plan itself (one spot per planned creature). */
  const spawnedCounts = (s: PerfScenario): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of planSpawns(s)) out[String(p.wcid)] = (out[String(p.wcid)] ?? 0) + 1;
    return out;
  };
  /** Throws when the spawned counts are not the capture's expectation, naming each wcid that is off. */
  const assertSpawnsMatchCapture = (s: PerfScenario, c: PerfScenario): void => {
    const want = c.population.expect!.byWcid, got = spawnedCounts(s);
    const off = [...new Set([...Object.keys(want), ...Object.keys(got)])].sort().filter((w) => (want[w] ?? 0) !== (got[w] ?? 0)).map((w) => `${w}: capture ${want[w] ?? 0}, spawned ${got[w] ?? 0}`);
    if (off.length) throw new Error(`spawned counts differ from the capture: ${off.join('; ')}`);
  };
  /** The plan's creatures with the body radius the layout rules use. */
  const bodies = (s: PerfScenario) => {
    const o = parseTeleport(s.teleport);
    return planSpawns(s).map((p) => {
      const st = parseTeleport(p.stand!.teleloc);
      return { wcid: p.wcid, r: CREATURES[p.wcid].bodyRadiusM, spot: { x: p.wx, y: p.wz }, stand: { x: (st.cell >>> 24) * 192 + st.x, y: ((st.cell >>> 16) & 0xff) * 192 + st.y }, dist: Math.hypot(p.eastM, p.northM), player: { x: (o.cell >>> 24) * 192 + o.x, y: ((o.cell >>> 16) & 0xff) * 192 + o.y } };
    });
  };
  const EPS = 0.02; // positions are rounded to 0.01 m, and the generator checks the rounded values; a spot derived again from the file differs by well under this

  it('the committed plan is byte-identical to what the generator makes (regenerate with tools/gen-ml-fight-replay.ts)', () => {
    expect(REPLAY_NAME).toBe('ml-fight-replay');
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay.json'), 'utf8')).toBe(mlFightReplayFile());
  });
  it('the capture itself is pinned by sha256, so ml-fight cannot be edited silently (the replay copies from it)', () => {
    expect(createHash('sha256').update(readFileSync(join(SCENARIO_DIR, 'ml-fight.json'))).digest('hex')).toBe(CAPTURE_SHA256);
    expect(cap().population.expect!.byWcid).toEqual(CAPTURE_COUNTS);
  });
  it('everything the capture knows is COPIED: teleport, heading, pitch, cameraDistance, preset, tier, pins, measure and population.expect equal the capture\'s', () => {
    const c = cap(), r = replay();
    for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'measure'] as const) expect(r[k], k).toEqual(c[k]);
    expect(r.population.expect).toEqual(c.population.expect);
    expect(r.population.mode).toBe(c.population.mode);
    // what the replay ADDS is the crowd matrix's own realm, prep and an own ledger
    expect([r.realm, r.prep, r.population.crowdId]).toEqual([1, ['@attackable off'], 'ml-fight-replay']);
    expect([c.realm, c.prep, c.population.crowdId, c.population.spawn]).toEqual([undefined, undefined, undefined, undefined]);
    expect(r.source.capturedFrom).toBe('local');
  });
  it('it spawns exactly the capture\'s creatures: 49 in total and per wcid the capture\'s count; the assertion fails when one count is off', () => {
    const c = cap(), r = replay();
    expect(planSpawns(r)).toHaveLength(49);
    expect(spawnedCounts(r)).toEqual(CAPTURE_COUNTS);
    expect(() => assertSpawnsMatchCapture(r, c)).not.toThrow();
    // negative controls: one creature too few, one too many, one of the wrong kind
    const fewer = clone(r); fewer.population.spawn!.find((e) => e.wcid === 1002846)!.stands!.pop();
    expect(() => assertSpawnsMatchCapture(fewer, c)).toThrow(/1002846: capture 13, spawned 12/);
    const more = clone(r); const e = more.population.spawn!.find((x) => x.wcid === 1002845)!; e.stands!.push(e.stands![0]);
    expect(() => assertSpawnsMatchCapture(more, c)).toThrow(/1002845: capture 1, spawned 2/);
    const swapped = clone(r); swapped.population.spawn!.find((x) => x.wcid === 1003650)!.wcid = 1003652;
    expect(() => assertSpawnsMatchCapture(swapped, c)).toThrow(/1003650: capture 8, spawned 0.*1003652: capture 10, spawned 18/);
    const capOff = clone(c); capOff.population.expect!.byWcid['1002840'] = 7;
    expect(() => assertSpawnsMatchCapture(r, capOff)).toThrow(/1002840: capture 7, spawned 6/);
  });
  it('every creature of the plan has a stand (no ring or offsets), the entries are one per wcid in ascending order, and the plan validates', () => {
    const r = replay();
    expect(validateScenario(r)).toEqual([]);
    expect(r.population.spawn!.map((e) => e.wcid)).toEqual(Object.keys(CAPTURE_COUNTS).map(Number));
    for (const e of r.population.spawn!) { expect(e.stands, String(e.wcid)).toHaveLength((CAPTURE_COUNTS as Record<string, number>)[String(e.wcid)]); expect(e.ring).toBeUndefined(); expect(e.offsets).toBeUndefined(); }
  });
  it('layout bands: 34 spots 3.5-15 m from the player and 15 at 20-55 m, none in between or beyond', () => {
    expect(NEAR_COUNT).toBe(34);
    expect(NEAR_BAND_M).toEqual([3.5, 15]);
    expect(FAR_BAND_M).toEqual([20, 55]);
    const b = bodies(replay());
    const near = b.filter((x) => x.dist >= 3.5 - EPS && x.dist <= 15 + EPS), far = b.filter((x) => x.dist >= 20 - EPS && x.dist <= 55 + EPS);
    expect(near).toHaveLength(34);
    expect(far).toHaveLength(15);
    expect(near.length + far.length).toBe(b.length);
    // the capture's 60 m expectation radius holds for every spot, the stand points included
    for (const x of b) expect(Math.hypot(x.stand.x - x.player.x, x.stand.y - x.player.y), `wcid ${x.wcid}`).toBeLessThanOrEqual(60);
  });
  /** Every clearance rule the generator keeps, re-checked on a plan; empty when it holds. */
  const clearanceProblems = (s: PerfScenario): string[] => {
    const b = bodies(s), out: string[] = [];
    b.forEach((x, i) => { if (Math.hypot(x.spot.x - x.player.x, x.spot.y - x.player.y) < x.r + 1.5 - EPS) out.push(`spot ${i} inside the player's body`); });
    for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) {
      const a = b[i], c = b[j];
      if (Math.hypot(a.spot.x - c.spot.x, a.spot.y - c.spot.y) < a.r + c.r + 1 - EPS) out.push(`spots ${i},${j} touch`);
      // a character standing on one's stand point must not land inside the other's body, either way round
      if (Math.hypot(a.stand.x - c.spot.x, a.stand.y - c.spot.y) < c.r + 1 - EPS) out.push(`stand ${i} inside spot ${j}`);
      if (Math.hypot(c.stand.x - a.spot.x, c.stand.y - a.spot.y) < a.r + 1 - EPS) out.push(`stand ${j} inside spot ${i}`);
    }
    return out;
  };
  it('body clearance: no spot inside the player\'s body, no two bodies touching, and no stand point inside a body already standing (the generator\'s rules, re-checked on the committed file); the check fails on a collapsed plan', () => {
    expect(clearanceProblems(replay())).toEqual([]);
    // negative control: a creature given another's stand lands on the same spot
    const crushed = clone(replay());
    const [a, b] = [crushed.population.spawn![4].stands!, crushed.population.spawn![5].stands!];
    b[0] = { ...a[0] };
    expect(clearanceProblems(crushed).join('\n')).toMatch(/spots \d+,\d+ touch/);
    // and a spot on the player
    const onPlayer = clone(replay());
    onPlayer.population.spawn![0].stands![0] = { teleloc: telelocFor(0x15b3002e, 131.68, 135.6, 20.28, 0), heading: 0 };
    expect(clearanceProblems(onPlayer).join('\n')).toMatch(/inside the player's body/);
  });
  it('the generator\'s FRONT_M is the spawn step\'s SPAWN_FRONT_M, and every stand and spot is in the capture\'s landblock (0x15B3)', () => {
    expect(FRONT_M).toBe(SPAWN_FRONT_M);
    for (const p of planSpawns(replay())) {
      const t = parseTeleport(p.stand!.teleloc);
      expect(t.cell >>> 16).toBe(0x15b3);
      expect(worldToCell(p.wx, p.wz).cell >>> 16).toBe(0x15b3);
    }
  });

  describe('the spawncheck evidence (perf-lab/ml-fight-replay-spawncheck.json) matches the plan one to one', () => {
    interface Rec { order: number; wcid?: number; setup: string; scale: number; state: number; cell: string; x: number; y: number; z: number; verdict: string; finalCell: string }
    const evidence = () => JSON.parse(readFileSync(SPAWNCHECK, 'utf8')) as { scenario: string; landblock: string; spots: Rec[]; stands: Rec[] };
    const hex = (v: number): string => `0x${v.toString(16).toUpperCase().padStart(8, '0')}`;
    /** Problems between a spawncheck record set and the plan the generator makes; empty when the evidence covers exactly this plan. */
    const evidenceProblems = (ev: ReturnType<typeof evidence>, s: PerfScenario): string[] => {
      const out: string[] = [];
      const plan = placeAll(s.population.expect!.byWcid, { x: parseTeleport(s.teleport).x, y: parseTeleport(s.teleport).y });
      if (ev.scenario !== s.name) out.push(`scenario ${ev.scenario}`);
      if (ev.spots.length !== plan.length || ev.stands.length !== plan.length) out.push(`counts: ${ev.spots.length} spots, ${ev.stands.length} stands, plan ${plan.length}`);
      plan.forEach((p, i) => {
        const e = ev.spots[i], st = ev.stands[i];
        const c = CREATURES[p.wcid];
        if (!e || !st) { out.push(`order ${i}: no record`); return; }
        if (e.order !== i || st.order !== i) out.push(`order ${i}: records are ${e.order}/${st.order}`);
        if (e.wcid !== p.wcid) out.push(`order ${i}: wcid ${e.wcid}, plan ${p.wcid}`);
        if (e.setup !== hex(c.setup) || e.scale !== c.scale || e.state !== c.state) out.push(`order ${i}: body ${e.setup}/${e.scale}/${e.state} is not the creature's ${hex(c.setup)}/${c.scale}/${c.state}`);
        if (e.cell !== hex(p.spot.cell) || Math.abs(e.x - p.spot.x) > 1e-9 || Math.abs(e.y - p.spot.y) > 1e-9 || Math.abs(e.z - p.spot.z) > 1e-9) out.push(`order ${i}: spot ${e.cell} ${e.x},${e.y},${e.z} is not the plan's ${hex(p.spot.cell)} ${p.spot.x},${p.spot.y},${p.spot.z}`);
        if (st.cell !== hex(p.stand.cell) || Math.abs(st.x - p.stand.x) > 1e-9 || Math.abs(st.y - p.stand.y) > 1e-9 || Math.abs(st.z - p.stand.z) > 1e-9) out.push(`order ${i}: stand ${st.cell} ${st.x},${st.y},${st.z} is not the plan's ${hex(p.stand.cell)} ${p.stand.x},${p.stand.y},${p.stand.z}`);
        if (e.verdict !== 'SPAWNS' || st.verdict !== 'SPAWNS') out.push(`order ${i}: verdict ${e.verdict}/${st.verdict}`);
        if (e.finalCell !== e.cell || st.finalCell !== st.cell) out.push(`order ${i}: the physics moved it to another cell`);
      });
      // and the committed FILE: every spot and stand of its spawn list has exactly one record (matched on wcid and position, not on order)
      const used = new Set<number>();
      for (const p of planSpawns(s)) {
        const t = parseTeleport(p.stand!.teleloc);
        const k = ev.stands.findIndex((r, i) => !used.has(i) && Math.abs(r.x - t.x) < 0.011 && Math.abs(r.y - t.y) < 0.011 && r.cell === hex(t.cell));
        if (k < 0) out.push(`file: stand ${p.stand!.teleloc} has no record`); else used.add(k);
      }
      const usedS = new Set<number>();
      for (const p of planSpawns(s)) {
        const k = ev.spots.findIndex((r, i) => !usedS.has(i) && r.wcid === p.wcid && Math.abs(worldOf(r).wx - p.wx) < 0.011 && Math.abs(worldOf(r).wz - p.wz) < 0.011);
        if (k < 0) out.push(`file: spot of wcid ${p.wcid} at ${p.wx.toFixed(2)},${p.wz.toFixed(2)} has no record`); else usedS.add(k);
      }
      if (used.size !== plan.length || usedS.size !== plan.length) out.push('not one to one');
      return out;
    };
    const worldOf = (r: Rec): { wx: number; wz: number } => { const c = parseInt(r.cell, 16) >>> 0; return { wx: (c >>> 24) * 192 + r.x, wz: ((c >>> 16) & 0xff) * 192 + r.y }; };

    it('49 spots and 49 stands, every one SPAWNS in its own cell, with the creature\'s own Setup, scale and state, at the positions of the plan', () => {
      const ev = evidence();
      expect(ev.scenario).toBe('ml-fight-replay');
      expect(ev.landblock).toBe('0x15B3');
      expect(ev.spots).toHaveLength(49);
      expect(ev.stands).toHaveLength(49);
      expect(evidenceProblems(ev, replay())).toEqual([]);
    });
    it('a changed layout cannot keep stale evidence: a moved spot, a moved stand, a dropped record, a wrong body and a failing verdict are each reported', () => {
      const base = evidence(), r = replay();
      expect(evidenceProblems(base, r)).toEqual([]);
      const movedSpot = clone(base); movedSpot.spots[3].x += 0.5;
      expect(evidenceProblems(movedSpot, r).join('\n')).toMatch(/order 3: spot .* is not the plan's/);
      const movedStand = clone(base); movedStand.stands[10].y -= 0.25;
      expect(evidenceProblems(movedStand, r).join('\n')).toMatch(/order 10: stand .* is not the plan's/);
      const dropped = clone(base); dropped.spots.pop();
      expect(evidenceProblems(dropped, r).join('\n')).toMatch(/counts: 48 spots/);
      const body = clone(base); body.spots[0].scale = 6;
      expect(evidenceProblems(body, r).join('\n')).toMatch(/order 0: body .* is not the creature's/);
      const verdict = clone(base); verdict.stands[7].verdict = 'BLOCKED';
      expect(evidenceProblems(verdict, r).join('\n')).toMatch(/order 7: verdict SPAWNS\/BLOCKED/);
      // a plan whose spawn list was edited (one stand moved in the file) no longer matches the unchanged evidence
      const edited = clone(r); const st = edited.population.spawn![0].stands![0]; const t = parseTeleport(st.teleloc);
      st.teleloc = telelocFor(t.cell, t.x + 1, t.y, t.z, st.heading);
      expect(evidenceProblems(base, edited).join('\n')).toMatch(/file: stand .* has no record/);
    });
  });
});

describe('ml-fight-replay-combat (the same pack, fighting: population.combat, tools/lib/combat-gate.ts)', () => {
  const combat = (): PerfScenario => loadScenario('ml-fight-replay-combat');
  const replay = (): PerfScenario => loadScenario('ml-fight-replay');
  it('the committed file is byte-identical to what the generator makes, and the generator\'s --check covers BOTH files', () => {
    expect(COMBAT_NAME).toBe('ml-fight-replay-combat');
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay-combat.json'), 'utf8')).toBe(mlFightReplayCombatFile());
    const src = readFileSync(join(SCENARIO_DIR, '..', '..', 'tools', 'gen-ml-fight-replay.ts'), 'utf8');
    expect(src).toMatch(/\{ name: REPLAY_NAME, text: mlFightReplayFile\(\) \}/);
    expect(src).toMatch(/\{ name: COMBAT_NAME, text: mlFightReplayCombatFile\(\) \}/);
  });
  it('it differs from the replay in EXACTLY name, prep, population.combat, measure.settleMs and notes: same places, wcids, pins, camera, realm and crowd ledger', () => {
    const r = replay(), c = combat();
    const strip = (s: PerfScenario) => { const o = clone(s) as any; delete o.name; delete o.prep; delete o.notes; delete o.population.combat; delete o.measure.settleMs; return o; };
    expect(strip(c)).toEqual(strip(r));
    expect(c.population.crowdId).toBe('ml-fight-replay'); // one ledger: the two cannot both be standing at once, and a restore of either removes the pack
    expect(planSpawns(c)).toEqual(planSpawns(r));
    expect(planSpawns(c)).toHaveLength(49);
    expect(c.population.combat).toBe(true);
    expect(r.population.combat).toBeUndefined();
  });
  it('prep is the pinned command list (attackable off for the spawn, god for survival); the fight starts with @attackable on; the restore is @ungod; all validate as prep commands', () => {
    expect(COMBAT_PREP).toEqual(['@attackable off', '@god']);
    expect(COMBAT_START).toEqual(['@attackable on']);
    expect(COMBAT_RESTORE).toEqual(['@ungod']);
    expect(combat().prep).toEqual(['@attackable off', '@god']);
    expect(validateScenario(JSON.parse(serializeScenario(combat())))).toEqual([]);
  });
  it('settleMs is the documented upper bound for the far band (55 m at a 2 m/s run is 27.5 s) and never below the replay\'s', () => {
    expect(COMBAT_SETTLE_MS).toBe(30_000);
    expect(combat().measure.settleMs).toBe(30_000);
    expect(combat().measure.settleMs).toBeGreaterThanOrEqual(replay().measure.settleMs);
    expect(FAR_BAND_M[1] / 2 * 1000).toBeLessThan(COMBAT_SETTLE_MS);
  });
  it('population.combat validates: true only, and only with a spawn plan; it round-trips; a scenario without it serializes byte-identically', () => {
    const c = clone(combat()) as any;
    expect(validateScenario(c)).toEqual([]);
    c.population.combat = false; expect(validateScenario(c).join()).toMatch(/population\.combat: must be true/);
    c.population.combat = 'yes'; expect(validateScenario(c).join()).toMatch(/population\.combat: must be true/);
    const noSpawn = clone(seed()) as any; noSpawn.population.combat = true;
    expect(validateScenario(noSpawn).join()).toMatch(/population\.combat: needs population\.spawn/);
    expect(serializeScenario(parseScenario(serializeScenario(combat())))).toBe(serializeScenario(combat()));
    expect(serializeScenario(replay())).not.toMatch(/combat/);
    expect(serializeScenario(seed())).not.toMatch(/combat/);
  });
  it('goto sends @attackable on AFTER the spawn step and BEFORE the pins; a standing scenario never sends it', async () => {
    const events: string[] = [];
    const w = fakeWindow({ cell: 0xA9B30012, x: 48, y: 30 });
    const page = { evaluate: async (js: string) => { events.push(js.includes('@attackable on') ? 'attackable-on' : /setPreset|gfxabTierOptions/.test(js) ? 'pins' : 'other'); return runInNewContext(js, ctx(w)); }, waitForTimeout: async () => {} };
    const s = clone(loadScenario('crowd-npcs')) as PerfScenario;
    s.population.combat = true;
    await gotoScenarioTask(page, s, { spawn: async () => { events.push('spawn'); } });
    expect(events.filter((e) => e === 'attackable-on')).toHaveLength(1);
    expect(events.indexOf('attackable-on')).toBeGreaterThan(events.indexOf('spawn'));
    expect(events.indexOf('attackable-on')).toBeLessThan(events.indexOf('pins'));
    const plain: string[] = [];
    const page2 = { evaluate: async (js: string) => { plain.push(js); return runInNewContext(js, ctx(w)); }, waitForTimeout: async () => {} };
    await gotoScenarioTask(page2, loadScenario('crowd-npcs'), { spawn: async () => undefined });
    expect(plain.some((j) => j.includes('@attackable on'))).toBe(false);
  });
  it('perf-crowd-restore --restore leaves the realm, then sends @ungod and @attackable on when a combat scenario is in the list, and exactly the old commands when none is', async () => {
    const r = realmWorld({ start: 1, lagWaits: 1 });
    const noRestoreDeps = { goto: async () => ({ arrived: true }), cleanup: async () => ({ remaining: 0 }), sweep: async () => ({ remaining: 0 }), log: () => undefined, err: () => undefined };
    const o = { crowds: ['ml-fight-replay-combat'], sweep: false, restore: true, home: 'town-noon' };
    expect(await restoreSession(r.page, o, [combat()], null, noRestoreDeps)).toBe(0);
    expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@telerealm 0', '@ungod', '@attackable on']);
    const r2 = realmWorld({ start: 1, lagWaits: 1 });
    expect(await restoreSession(r2.page, { ...o, crowds: ['ml-fight-replay'] }, [replay()], null, noRestoreDeps)).toBe(0);
    expect(sends(r2.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on', '@telerealm 0']);
  });
  it('perf-crowd-restore accepts the density scenarios (population.fixed and the control): nothing is entered or deleted, the restore alone runs (@attackable on, @telerealm 0)', async () => {
    for (const n of ['ml-density-0', 'ml-density-50', 'ml-density-100']) expect(restorable(loadScenario(n)), n).toBe(true);
    expect(restorable(loadScenario('holtburg-town-view'))).toBe(false);
    const r = realmWorld({ start: 105, lagWaits: 1 });
    const calls: string[] = [];
    const deps = { goto: async () => { calls.push('goto'); return { arrived: true }; }, cleanup: async () => { calls.push('cleanup'); return { remaining: 0 }; }, sweep: async () => { calls.push('sweep'); return { remaining: 0 }; }, log: () => undefined, err: () => undefined };
    expect(await restoreSession(r.page, { crowds: ['ml-density-50', 'ml-density-0'], sweep: true, restore: true, home: 'town-noon' }, [loadScenario('ml-density-50'), loadScenario('ml-density-0')], null, deps)).toBe(0);
    expect(calls).toEqual([]);
    expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on', '@telerealm 0']);
  });
  it('restoreRealmTask: an `afterRealm` list goes after the realm is confirmed and before @attackable on; an unset list changes nothing', async () => {
    const r = realmWorld({ start: 1, lagWaits: 1 });
    await restoreRealmTask(r.page, { afterRealm: ['@ungod'] });
    expect(sends(r.calls).filter((c) => c !== '@realm')).toEqual(['@telerealm 0', '@ungod', '@attackable on']);
    const r2 = realmWorld({ start: 0 });
    await restoreRealmTask(r2.page);
    expect(sends(r2.calls).filter((c) => c !== '@realm')).toEqual(['@attackable on']);
  });
  it('gotoFailureText: a refusal prints its own text and never "the realm could not be entered"; a realm error and a missed teleport keep theirs', () => {
    expect(gotoFailureText({ refusal: 'pre-fight crowd read: only 96 of 100' })).toBe('pre-fight crowd read: only 96 of 100');
    expect(gotoFailureText({ realmError: 'x' })).toBe('the realm could not be entered: x');
    expect(gotoFailureText({})).toMatch(/never reached its target/);
  });
  it('the combat scenario needs the local server like every spawning scenario (needsLocalOnly)', () => {
    expect(needsLocalOnly(combat())).toBe(true);
  });
  it('the engagement threshold sits above anything the STANDING layout can show: 2 planned spots within the engage range of the character, the gate wants COMBAT_MIN_ENGAGED', () => {
    const c = combat(); const o = scenarioOrigin(c);
    const within = planSpawns(c).filter((p) => Math.hypot(p.wx - o.wx, p.wz - o.wz) <= COMBAT_ENGAGE_M).length;
    expect(within).toBe(2);
    expect(COMBAT_MIN_ENGAGED).toBeGreaterThan(within);
  });

  // GOD-OWED: `@god` outlives the run, so the debt is recorded before it is sent and repaid by whichever restore comes next.
  describe('GOD-OWED marker', () => {
    async function withGodMarker<T>(fn: (marker: string) => Promise<T>, write = true): Promise<T> {
      const dir = mkdtempSync(join(tmpdir(), 'god-owed-'));
      const marker = join(dir, 'GOD-OWED');
      if (write) writeFileSync(marker, 'GOD OWED since test\n');
      const prev = process.env.PERF_GOD_OWED_FILE;
      process.env.PERF_GOD_OWED_FILE = marker;
      try { return await fn(marker); } finally { if (prev === undefined) delete process.env.PERF_GOD_OWED_FILE; else process.env.PERF_GOD_OWED_FILE = prev; }
    }
    const noRestoreDeps = { goto: async () => ({ arrived: true }), cleanup: async () => ({ remaining: 0 }), sweep: async () => ({ remaining: 0 }), log: () => undefined, err: () => undefined };
    const restoreOpts = (crowd: string) => ({ crowds: [crowd], sweep: false, restore: true, home: 'town-noon' });
    const out = (calls: string[]) => sends(calls).filter((c) => c !== '@realm');

    it('under vitest the marker variable points at a path that never exists, so a real GOD-OWED marker cannot reach a test (vitest.config.ts test.env)', () => {
      expect(process.env.PERF_GOD_OWED_FILE).toBe('/nonexistent-dir/dw-god-owed-vitest');
      expect(existsSync(godOwedPath())).toBe(false);
    });
    it('goto of a scenario whose prep sends @god writes the marker BEFORE @god goes out; a scenario without it writes none', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 0 });
        const seenAtGod: boolean[] = [];
        const send = r.w.win.acDebug.sendChat;
        r.w.win.acDebug.sendChat = (t: string) => { if (t === '@god') seenAtGod.push(existsSync(marker)); send(t); };
        const g = await gotoScenarioTask(r.page, realmScenario({ prep: ['@attackable off', '@god'] }), { log: () => undefined });
        expect(g.arrived).toBe(true);
        expect(sends(r.calls)).toContain('@god');
        expect(seenAtGod).toEqual([true]);
        expect(readFileSync(marker, 'utf8')).toMatch(/GOD OWED since .*\nscenario=/);
      }, false);
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 0 });
        await gotoScenarioTask(r.page, realmScenario({ prep: ['@attackable off'] }), { log: () => undefined });
        expect(existsSync(marker)).toBe(false);
      }, false);
    });
    it('a marker that cannot be written refuses the scenario BEFORE @god is sent', async () => {
      const r = realmWorld({ start: 0 });
      await expect(gotoScenarioTask(r.page, realmScenario({ prep: ['@god'] }), { log: () => undefined })).rejects.toThrow();
      expect(sends(r.calls)).not.toContain('@god');
    });
    it('restoreSession with the marker present sends @ungod first WHATEVER --crowd name was given (the standing replay shares the ledger), then removes the marker', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 1, lagWaits: 1 });
        expect(await restoreSession(r.page, restoreOpts('ml-fight-replay'), [replay()], null, noRestoreDeps)).toBe(0);
        expect(out(r.calls)).toEqual(['@telerealm 0', '@ungod', '@attackable on']);
        expect(existsSync(marker)).toBe(false);
      });
    });
    it('restoreSession keeps the marker when the restore itself fails (realm never confirmed), so the debt is not forgotten', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 1, ignoreTelerealm: true });
        let t = 0;
        expect(await restoreSession(r.page, restoreOpts('ml-fight-replay'), [replay()], null, { ...noRestoreDeps, realm: { switchTimeoutMs: 6000, now: () => (t += 3000) } })).toBe(3);
        expect(out(r.calls)).not.toContain('@ungod'); // the realm never confirmed, so the character stays god (never mortal amid the pack) and the debt stays
        expect(existsSync(marker)).toBe(true);
      });
    });
    it('a NON-combat run with no marker never sends @ungod (the old commands exactly), and creates no marker', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 1, lagWaits: 1 });
        expect(await restoreSession(r.page, restoreOpts('ml-fight-replay'), [replay()], null, noRestoreDeps)).toBe(0);
        expect(out(r.calls)).toEqual(['@attackable on', '@telerealm 0']);
        expect(existsSync(marker)).toBe(false);
      }, false);
    });
    it('a goto of a scenario that does NOT send @god repairs the debt first (leave the realm, then @ungod, then @attackable on), then runs its own commands and removes the marker', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 1, lagWaits: 1 });
        const s = realmScenario();
        const g = await gotoScenarioTask(r.page, s, { log: () => undefined });
        expect(g.arrived).toBe(true);
        expect(out(r.calls)).toEqual(['@telerealm 0', '@ungod', '@attackable on', s.teleport]);
        expect(existsSync(marker)).toBe(false);
      });
    });
    it('a goto of a scenario that sends @god itself does NOT cycle the character through @ungod (a perf-ab session enters the combat scenario once per session); the marker stays', async () => {
      await withGodMarker(async (marker) => {
        const r = realmWorld({ start: 0 });
        const g = await gotoScenarioTask(r.page, realmScenario({ prep: ['@attackable off', '@god'] }), { log: () => undefined });
        expect(g.arrived).toBe(true);
        expect(sends(r.calls)).not.toContain('@ungod');
        expect(existsSync(marker)).toBe(true);
      });
    });
    it('both markers owed and the scenario wants @god: the repair only leaves the realm (no @ungod, and NO @attackable on before the prep\'s @god), removes RESTORE-OWED; the scenario\'s own @god writes GOD-OWED again', async () => {
      await withGodMarker(async (godMarker) => {
        const dir = mkdtempSync(join(tmpdir(), 'owed-'));
        const owed = join(dir, 'RESTORE-OWED'); writeFileSync(owed, 'RESTORE OWED since test\n');
        const prev = process.env.PERF_RESTORE_OWED_FILE; process.env.PERF_RESTORE_OWED_FILE = owed;
        try {
          const r = realmWorld({ start: 1, lagWaits: 1 });
          await gotoScenarioTask(r.page, realmScenario({ prep: ['@god'] }), { log: () => undefined });
          const o = out(r.calls);
          expect(o.slice(0, 2)).toEqual(['@telerealm 0', '@god']);
          expect(o).not.toContain('@ungod');
          expect(o.indexOf('@god')).toBeLessThan(o.indexOf('@attackable on') === -1 ? Infinity : o.indexOf('@attackable on'));
          expect(existsSync(owed)).toBe(false);
          expect(existsSync(godMarker)).toBe(true);
        } finally { if (prev === undefined) delete process.env.PERF_RESTORE_OWED_FILE; else process.env.PERF_RESTORE_OWED_FILE = prev; }
      });
    });
  });
});

describe('ml-fight-replay-x2 and -x2-combat (the synthetic doubling: 98 creatures, tools/gen-ml-fight-replay.ts LAYOUT_X2)', () => {
  const cap = (): PerfScenario => loadScenario('ml-fight');
  const x1 = (): PerfScenario => loadScenario('ml-fight-replay');
  const x2 = (): PerfScenario => loadScenario('ml-fight-replay-x2');
  const x2c = (): PerfScenario => loadScenario('ml-fight-replay-x2-combat');
  const DOUBLED = { '1002840': 12, '1002842': 14, '1002843': 8, '1002845': 2, '1002846': 26, '1003650': 16, '1003652': 20 };
  const EPS = 0.02;
  const bodies = (s: PerfScenario) => {
    const o = parseTeleport(s.teleport);
    return planSpawns(s).map((p) => {
      const st = parseTeleport(p.stand!.teleloc);
      return { wcid: p.wcid, r: CREATURES[p.wcid].bodyRadiusM, spot: { x: p.wx, y: p.wz }, stand: { x: (st.cell >>> 24) * 192 + st.x, y: ((st.cell >>> 16) & 0xff) * 192 + st.y }, dist: Math.hypot(p.eastM, p.northM), player: { x: (o.cell >>> 24) * 192 + o.x, y: ((o.cell >>> 16) & 0xff) * 192 + o.y } };
    });
  };
  it('the committed files are byte-identical to what the generator makes, the generator\'s --check covers all four files, and the x1 files still match', () => {
    expect([X2_NAME, X2_COMBAT_NAME, X2_CROWD_ID]).toEqual(['ml-fight-replay-x2', 'ml-fight-replay-x2-combat', 'ml-fight-replay-x2']);
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay-x2.json'), 'utf8')).toBe(mlFightReplayFile(SCENARIO_DIR, LAYOUT_X2));
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay-x2-combat.json'), 'utf8')).toBe(mlFightReplayCombatFile(SCENARIO_DIR, LAYOUT_X2));
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay.json'), 'utf8')).toBe(mlFightReplayFile());
    expect(readFileSync(join(SCENARIO_DIR, 'ml-fight-replay-combat.json'), 'utf8')).toBe(mlFightReplayCombatFile());
    const src = readFileSync(join(SCENARIO_DIR, '..', '..', 'tools', 'gen-ml-fight-replay.ts'), 'utf8');
    expect(src).toMatch(/\{ name: X2_NAME, text: mlFightReplayFile\(SCENARIO_DIR, LAYOUT_X2\) \}/);
    expect(src).toMatch(/\{ name: X2_COMBAT_NAME, text: mlFightReplayCombatFile\(SCENARIO_DIR, LAYOUT_X2\) \}/);
  });
  it('98 stands, per wcid exactly 2x the capture\'s count, and population.expect is the doubled counts with the capture\'s radius and tolerance', () => {
    const s = x2(), c = cap();
    expect(validateScenario(s)).toEqual([]);
    expect(planSpawns(s)).toHaveLength(98);
    const got: Record<string, number> = {};
    for (const p of planSpawns(s)) got[String(p.wcid)] = (got[String(p.wcid)] ?? 0) + 1;
    expect(got).toEqual(DOUBLED);
    for (const [w, n] of Object.entries(c.population.expect!.byWcid)) expect(got[w], w).toBe(2 * n);
    expect(s.population.expect).toEqual({ radiusM: c.population.expect!.radiusM, byWcid: DOUBLED, tolerancePct: c.population.expect!.tolerancePct });
    for (const e of s.population.spawn!) { expect(e.stands, String(e.wcid)).toHaveLength((DOUBLED as Record<string, number>)[String(e.wcid)]); expect(e.ring).toBeUndefined(); expect(e.offsets).toBeUndefined(); }
  });
  it('everything but the crowd is the x1 replay\'s: teleport, heading, camera, preset, tier, pins, measure, realm, prep; the notes say synthetic and not spawnchecked', () => {
    const a = x1(), b = x2();
    for (const k of ['teleport', 'heading', 'pitch', 'cameraDistance', 'preset', 'tier', 'pins', 'measure', 'realm', 'prep'] as const) expect(b[k], k).toEqual(a[k]);
    expect(b.population.crowdId).toBe('ml-fight-replay-x2');
    expect(b.population.crowdId).not.toBe(a.population.crowdId);
    expect(b.notes).toMatch(/SYNTHETIC DOUBLING/);
    expect(b.notes).toMatch(/not a capture/i);
    expect(b.notes).toMatch(/NOT spawnchecked/);
    expect(b.notes).toMatch(/SEPARATE ledgers/);
  });
  it('layout bands: 68 near (3.5-17 m) and 30 far (20-55 m), every stand within the capture\'s 60 m, every stand and spot in landblock 0x15B3', () => {
    expect(LAYOUT_X2.nearCount).toBe(2 * NEAR_COUNT);
    expect(LAYOUT_X2.nearBand).toEqual([3.5, 17]);
    expect(LAYOUT_X2.farBand).toEqual(FAR_BAND_M);
    const b = bodies(x2());
    const near = b.filter((x) => x.dist >= 3.5 - EPS && x.dist <= 17 + EPS), far = b.filter((x) => x.dist >= 20 - EPS && x.dist <= 55 + EPS);
    expect(near).toHaveLength(68);
    expect(far).toHaveLength(30);
    expect(near.length + far.length).toBe(b.length);
    for (const x of b) expect(Math.hypot(x.stand.x - x.player.x, x.stand.y - x.player.y), `wcid ${x.wcid}`).toBeLessThanOrEqual(60);
    for (const p of planSpawns(x2())) {
      expect(parseTeleport(p.stand!.teleloc).cell >>> 16).toBe(0x15b3);
      expect(worldToCell(p.wx, p.wz).cell >>> 16).toBe(0x15b3);
    }
  });
  it('body clearance: the generator\'s own spacing rules hold on all 98 (no spot in the player, no two bodies touching, no stand inside a standing body)', () => {
    const b = bodies(x2()), out: string[] = [];
    b.forEach((x, i) => { if (Math.hypot(x.spot.x - x.player.x, x.spot.y - x.player.y) < x.r + 1.5 - EPS) out.push(`spot ${i} inside the player`); });
    for (let i = 0; i < b.length; i++) for (let j = i + 1; j < b.length; j++) {
      const a = b[i], c = b[j];
      if (Math.hypot(a.spot.x - c.spot.x, a.spot.y - c.spot.y) < a.r + c.r + 1 - EPS) out.push(`spots ${i},${j} touch`);
      if (Math.hypot(a.stand.x - c.spot.x, a.stand.y - c.spot.y) < c.r + 1 - EPS) out.push(`stand ${i} inside spot ${j}`);
      if (Math.hypot(c.stand.x - a.spot.x, c.stand.y - a.spot.y) < a.r + 1 - EPS) out.push(`stand ${j} inside spot ${i}`);
    }
    expect(out).toEqual([]);
  });
  it('placement is deterministic: two builds give the same bytes', () => {
    const t = parseTeleport(cap().teleport);
    const by = Object.fromEntries(Object.entries(cap().population.expect!.byWcid).map(([w, n]) => [w, 2 * n]));
    expect(placeAll(by, { x: t.x, y: t.y }, LAYOUT_X2)).toEqual(placeAll(by, { x: t.x, y: t.y }, LAYOUT_X2));
    expect(mlFightReplayFile(SCENARIO_DIR, LAYOUT_X2)).toBe(mlFightReplayFile(SCENARIO_DIR, LAYOUT_X2));
  });
  it('the combat variant shares the standing x2 plan and crowdId and differs in exactly name, prep, population.combat, measure.settleMs and notes', () => {
    const r = x2(), c = x2c();
    const strip = (s: PerfScenario) => { const o = clone(s) as any; delete o.name; delete o.prep; delete o.notes; delete o.population.combat; delete o.measure.settleMs; return o; };
    expect(strip(c)).toEqual(strip(r));
    expect(c.name).toBe('ml-fight-replay-x2-combat');
    expect(c.population.crowdId).toBe('ml-fight-replay-x2');
    expect(planSpawns(c)).toEqual(planSpawns(r));
    expect(planSpawns(c)).toHaveLength(98);
    expect(c.population.combat).toBe(true);
    expect(r.population.combat).toBeUndefined();
    expect(c.prep).toEqual(['@attackable off', '@god']);
    expect(c.measure.settleMs).toBe(COMBAT_SETTLE_MS);
    expect(c.notes).toMatch(/SYNTHETIC DOUBLING/);
    expect(c.notes).toMatch(/SEPARATE ledgers/);
    expect(validateScenario(JSON.parse(serializeScenario(c)))).toEqual([]);
  });
});

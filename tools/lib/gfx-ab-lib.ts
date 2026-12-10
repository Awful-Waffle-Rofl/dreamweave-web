/**
 * gfx-ab-lib - the pure parts of tools/gfx-ab.ts (Enhanced Graphics measurement): argument parsing, capture variants, expectation rows
 * and their verdicts, pixel-diff statistics, percentiles, report shaping and the markdown table. No browser, no I/O:
 * tools/gfx-ab-lib.selftest.ts covers it.
 */
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { TIER_ROWS } from '../../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { EXPECT_TABLES, resolveExpect, type GfxCapture, type GfxExpectation, type GfxExpectRow, type GfxSceneSel } from './gfx-ab-expect/index.ts';

export const ALL_PRESETS: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface SceneDef {
  name: string;
  /** Full admin command, sent through acDebug.sendChat. */
  teleport: string;
  /** Fraction of the day the clock is frozen at (0.5 noon, 0.02 night). */
  timeOfDay: number;
  /**
   * Optional fixed view for the pixel A/B (the frame-cost phase keeps the game's own camera): the camera looks along azimuth `az`
   * (degrees clockwise from north) and altitude `alt` (degrees above the horizon) with a horizontal field of view `hfov` (degrees),
   * set inside the capture task and put back after it.
   */
  look?: SceneLook;
  /**
   * The day group pinned for the scene (acDebug.pinDayGroup): a DAT index (the region's day groups, 0-based) or a DAT name
   * (the first group with that name, in DAT order). Unset pins the first group named Sunny (index 0). The EoL region carries
   * several Sunny groups with different skies: groups 4 and 5 have a sky bright enough to bloom by itself at noon (the
   * owner's washout), group 0 does not.
   */
  dayGroup?: number | string;
  /**
   * 'hidden': the sky-cell particle emitters (PhysicsScriptPlayer.skyEmitters; at Holtburg the Sunny group's always-on sky
   * particle spawner, Setup 0x2000714) are hidden for the scene's captures and shown again after them. They emit on real time
   * with random spawns even while the clock is frozen, so they are the one part of a frozen sky that differs between runs:
   * measured 2026-12-02 at holtburg-noon-clouds (Classic, the same view), the sky's mean colour differed by up to 40 levels
   * between two logins and drifted within each, and was identical in both with the emitters hidden (HIDE_SKY_EMITTERS_JS).
   */
  skyEmitters?: 'hidden';
  /**
   * The graphics tier whose option rows (qualityTiers.ts TIER_ROWS: texture detail, filtering, draw distance, detail
   * textures, degrade) the scene is captured under, so its frames match what a player on that tier sees. Applied once
   * after the teleport, before any warm (pinSceneTier), with the restream and the HiFi DAT mount waited out; the
   * profile's own options come back at the end of the run (END_OF_RUN_JS). Unset: the profile's options, as before.
   */
  textureTier?: GfxPreset;
}

export interface SceneLook { az: number; alt: number; hfov: number }

/** What acDebug.pinDayGroup returns. */
export interface DayGroupPin { ok: boolean; name?: string; index?: number; pinned?: boolean }

/**
 * Checks the day-group pin a scene asked for (SceneDef.dayGroup, else the first group named Sunny) and throws, naming the scene,
 * when it did not take: an unpinned sky is whatever group the server clock hashed to, so the scene would differ between runs. Note
 * that a dat set without the pinned group (a region with fewer groups, or none named Sunny) now fails the scene instead of
 * capturing it under another sky.
 */
export function assertDayGroupPin(pin: DayGroupPin | null | undefined, scene: Pick<SceneDef, 'name' | 'dayGroup'>): asserts pin is DayGroupPin {
  if (!pin || !pin.ok) throw new Error(`scene ${scene.name}: day group ${JSON.stringify(scene.dayGroup ?? 'Sunny')} did not pin`);
}

/**
 * Page code for a capture task: `hideSkyEmitters(hide)` hides every live sky-cell emitter when `hide` is true and returns the
 * function that shows them again (a no-op when `hide` is false). With `hide` true and no emitter list in the page it throws. The captures render inside one task, so no new emitter
 * appears between them.
 */
export const HIDE_SKY_EMITTERS_JS = `const hideSkyEmitters = (hide) => {
  if (!hide) return () => {};
  const p = window.__ac.physicsScriptPlayer;
  // A build without the player would leave the emitters drawn, and the scene's sky differing between runs: refuse instead.
  if (!p || !p.skyEmitters) throw new Error('skyEmitters hidden: window.__ac.physicsScriptPlayer.skyEmitters is missing');
  const shown = [...p.skyEmitters].filter((s) => s.object3D && s.object3D.visible);
  for (const s of shown) s.object3D.visible = false;
  return () => { for (const s of shown) s.object3D.visible = true; };
};`;

const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
const DUNGEON = '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0';
export const SCENES: readonly SceneDef[] = [
  { name: 'holtburg-noon', teleport: HOLTBURG, timeOfDay: 0.5 },
  { name: 'holtburg-midnight', teleport: HOLTBURG, timeOfDay: 0.02 },
  { name: 'dungeon', teleport: DUNGEON, timeOfDay: 0.5 },
];

/** Every name `--expect` takes: the committed tables, plus the built-in `identical`. */
export const EXPECT_NAMES: readonly string[] = [...Object.keys(EXPECT_TABLES), 'identical'];

export interface Options {
  label: string;
  frames: number;
  rounds: number;
  presets: GfxPreset[];
  /** Captures the frame-cost phase measures (presets or fx: variants); null = `presets`. Classic always first. */
  costVariants: string[] | null;
  scenes: string[];
  /** Expectation table name ('base', 'waveb', 'identical'), or null: informational, nothing is judged. */
  expect: string | null;
  /** Write the A and B frame of every row as PNG files next to the report. */
  png: boolean;
  /** Largest tolerated per-pixel channel difference (0-255). */
  identicalMaxDiff: number;
  /** Percent of pixels that must be within identicalMaxDiff. */
  identicalPct: number;
  throttle: number | null;
  scale: number | null;
  viewport: { width: number; height: number } | null;
  settleMs: number;
  keepHud: boolean;
  skipAb: boolean;
  skipCost: boolean;
  gpu: boolean;
  /** --own-browser: launch the tool's own headless Chromium instead of attaching (software rendering, in-memory profile). */
  ownBrowser: boolean;
  help: boolean;
}

export const USAGE = `gfx-ab - Enhanced Graphics A/B: same-frame pixel diff against Classic, and frame cost, per scene and preset.

Usage: npx tsx tools/gfx-ab.ts [options]
Env:   AC_URL (full game URL) or AC_BASE + AC_BRIDGE (+ AC_ACCOUNT / AC_PASSWORD), as tools/lib/game-session.ts.
       The account must be an admin (the scenes use @teleloc). Needs window.__ac.gfx (the GfxController).

Options:
  --label <name>            report name: verification/gfx-ab/<name>.json (default gfx-ab-<utc>)
  --expect <table>          judge the run against an expectation table and exit 3 when a row fails: ${EXPECT_NAMES.join(' | ')}
                            (base = the rows every scene gets; waveb = base plus every Wave B phase's rows and scenes;
                            identical = every preset in --presets must match Classic). Without it the run is informational.
  --expect-identical        alias for --expect identical (the Phase 0 acceptance)
  --png                     write the A and B frame of every row as PNG (verification/gfx-ab/<label>/)
  --identical-max-diff <n>  per-pixel channel tolerance, 0-255 (default 2)
  --identical-pct <p>       percent of pixels that must be within the tolerance (default 99.9)
  --frames <n>              frames measured per scene and preset, pooled over the rounds (default 300)
  --rounds <n>              interleaved rounds per scene (default 3)
  --presets <a,b,...>       subset of classic,low,medium,high for the frame-cost phase and the informational / identical rows
                            (classic is always included; default all)
  --scenes <a,b,...>        subset of the scenes (default all): ${SCENES.map((s) => s.name).join(',')} plus any the --expect table adds
  --cost-variants <a,b,...> captures the frame-cost phase measures instead of --presets: presets, fx:<effect>, fx:none, fx:raw, fx:direct,
                            fx:lights-static, fx:shadows-opaque, fx:sky-probe, fx:sky-probe-stars, fx:clouds-probe, fx:skydetail-probe, fx:water-probe, fx:high-shed,
                            fx:watermirror-fullrate, fx:watermirror-all-levers, fx:low-nowater, fx:haze-probe, fx:horizon-probe; any may add +<switch>=0|1
                            (a debug switch, e.g. high+bloomInputCap=0)
                            (classic always included), e.g. classic,low,fx:grade,fx:aniso to bisect a preset's cost
  --throttle <n>            CDP CPU throttle rate for the frame-cost phase (e.g. 4)
  --scale <r>               pin the render pixel ratio to <r> x devicePixelRatio (0.25-1) for the frame-cost phase
  --viewport <WxH>          browser viewport (default the repo's 1568x775)
  --settle <ms>             wait after a teleport before measuring (default 8000)
  --keep-hud                do not hide the HUD (default: only the world canvas is visible)
  --skip-ab | --skip-cost   run only one of the two phases
  --no-gpu                  SwiftShader instead of the real GPU (no GPU timer, frame times are not comparable)
  --attach [endpoint]       attach to a running Chrome over CDP (game-session); on the DreamWeave edition AC_DW_FILES_DIR (+ AC_DW_FILES_DIR_BROWSER)
                            feeds the first-run screen over raw CDP
  --own-browser             let the tool launch its own headless Chromium (usually software rendering, SwiftShader or llvmpipe, and a
                            temporary profile unless AC_BROWSER_PROFILE_DIR is set: the game-file import can run out of space and the
                            numbers are not real-GPU). Without it, an attach endpoint
                            (--attach or AC_ATTACH) is required.
  -h, --help                this text

Exit: 0 ok; 1 error; 2 usage; 3 --expect failed; 75 / 78 account held / account not staff (tools/lib/account-lock.ts).`;

export class UsageError extends Error {}

/**
 * gfx-ab exists for real-GPU A/B captures, so it refuses to start without an attach endpoint (`--attach` or `AC_ATTACH`, resolved by
 * game-session's sessionArgs and passed in as `attach`) unless `--own-browser` asks for a self-launched browser. Called before any browser
 * launch or account claim. A self-launched headless Chromium usually renders in software and, without AC_BROWSER_PROFILE_DIR, uses a temporary profile on which the
 * 1.3 GB game-file import died with "not enough storage space" (cost a live-check agent about 25 minutes).
 */
export function requireAttachEndpoint(opts: Pick<Options, 'ownBrowser'>, attach: string | undefined): void {
  if (attach || opts.ownBrowser) return;
  throw new UsageError('no attach endpoint: gfx-ab needs a real-GPU browser to attach to. Pass `--attach http://127.0.0.1:<port>` or set AC_ATTACH '
    + '(see CLAUDE.md, "Live gfx-ab against a local stack", steps 3-4: Windows Edge headless on the real GPU). '
    + 'Without one the tool would launch its own headless Chromium, which usually renders in SOFTWARE (SwiftShader or llvmpipe on WSL) '
    + 'and, without AC_BROWSER_PROFILE_DIR, uses a temporary profile (the game-file import can die with "not enough storage space"). '
    + 'Pass --own-browser only if you really want that.');
}

const num = (flag: string, v: string | undefined, min: number, max: number, int = false): number => {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new UsageError(`${flag} needs ${int ? 'an integer' : 'a number'} in ${min}..${max}, got '${v ?? ''}'`);
  }
  return n;
};

export function parseArgs(argv: string[], nowIso: string = new Date().toISOString()): Options {
  const o: Options = {
    label: `gfx-ab-${nowIso.replace(/[:.]/g, '-').replace(/Z$/, 'Z')}`,
    frames: 300, rounds: 3, presets: [...ALL_PRESETS], costVariants: null, scenes: SCENES.map((s) => s.name),
    expect: null, png: false, identicalMaxDiff: 2, identicalPct: 99.9,
    throttle: null, scale: null, viewport: null, settleMs: 8000,
    keepHud: false, skipAb: false, skipCost: false, gpu: true, ownBrowser: false, help: false,
  };
  let sceneList: string[] | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`); return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--label': {
        o.label = val();
        if (!/^[A-Za-z0-9._-]+$/.test(o.label)) throw new UsageError(`--label may hold only letters, digits, . _ - (got '${o.label}')`);
        break;
      }
      case '--expect': {
        const name = val();
        if (!EXPECT_NAMES.includes(name)) throw new UsageError(`--expect: unknown table '${name}' (known: ${EXPECT_NAMES.join(', ')})`);
        if (o.expect !== null && o.expect !== name) throw new UsageError(`--expect ${name} conflicts with --expect ${o.expect}`);
        o.expect = name;
        break;
      }
      case '--expect-identical':
        if (o.expect !== null && o.expect !== 'identical') throw new UsageError(`--expect-identical conflicts with --expect ${o.expect}`);
        o.expect = 'identical';
        break;
      case '--png': o.png = true; break;
      case '--identical-max-diff': o.identicalMaxDiff = num(a, val(), 0, 255); break;
      case '--identical-pct': o.identicalPct = num(a, val(), 0, 100); break;
      case '--frames': o.frames = num(a, val(), 10, 100000, true); break;
      case '--rounds': o.rounds = num(a, val(), 1, 20, true); break;
      case '--throttle': o.throttle = num(a, val(), 1, 50); break;
      case '--scale': o.scale = num(a, val(), 0.25, 1); break;
      case '--settle': o.settleMs = num(a, val(), 0, 120000, true); break;
      case '--viewport': {
        const m = /^(\d+)x(\d+)$/.exec(val());
        if (!m) throw new UsageError('--viewport needs WIDTHxHEIGHT, e.g. 1600x900');
        o.viewport = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      case '--presets': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        const bad = list.filter((p) => !(ALL_PRESETS as readonly string[]).includes(p));
        if (bad.length || !list.length) throw new UsageError(`--presets: unknown preset '${bad.join(',')}' (known: ${ALL_PRESETS.join(',')})`);
        o.presets = ALL_PRESETS.filter((p) => p === 'classic' || list.includes(p));
        break;
      }
      case '--cost-variants': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw new UsageError('--cost-variants needs at least one capture');
        for (const c of list) {
          if (c === 'classic@end') throw new UsageError('--cost-variants: classic@end is an A/B capture only');
          try { variantSpec(c); } catch (e) { throw new UsageError(`--cost-variants: ${(e as Error).message}`); }
        }
        o.costVariants = ['classic', ...list.filter((c) => c !== 'classic')];
        break;
      }
      case '--scenes': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw new UsageError('--scenes needs at least one scene name');
        sceneList = list;
        break;
      }
      case '--keep-hud': o.keepHud = true; break;
      case '--skip-ab': o.skipAb = true; break;
      case '--skip-cost': o.skipCost = true; break;
      case '--no-gpu': o.gpu = false; break;
      case '--gpu': break;
      case '--own-browser': o.ownBrowser = true; break;
      case '--attach': if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; break; // read by game-session's sessionArgs
      default: throw new UsageError(`unknown option '${a}'`);
    }
  }
  if (o.skipAb && o.skipCost) throw new UsageError('--skip-ab and --skip-cost together leave nothing to run');
  if (o.expect && o.skipAb) throw new UsageError(`--expect ${o.expect} needs the pixel A/B (drop --skip-ab)`);
  if (o.png && o.skipAb) throw new UsageError('--png writes the A/B frames (drop --skip-ab)');
  // The scene list is known only now: the --expect table may add scenes of its own.
  const known = runScenes(o.expect).map((s) => s.name);
  if (sceneList) {
    const bad = sceneList.filter((n) => !known.includes(n));
    if (bad.length) throw new UsageError(`--scenes: unknown scene '${bad.join(',')}' (known${o.expect ? ` for --expect ${o.expect}` : ''}: ${known.join(',')})`);
    o.scenes = known.filter((n) => sceneList!.includes(n));
  } else o.scenes = known;
  return o;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Capture variants and expectation rows

/**
 * What one capture sets: the preset, the FULL effect vector (an override cannot be cleared, so every variant restates all of it),
 * and the debug switches (`__ac.gfxDebug.set(name, on)`; the names are the keys of DEBUG_DEFAULTS). A variant lists only the switches it
 * moves; the page puts every switch it touched back to its default when the next variant (or the end of the run) comes.
 */
export interface VariantSpec {
  preset: GfxPreset; effects: GfxEffects;
  debug: Record<string, boolean | number>;
  /**
   * Set only by a shed variant (`fx:high-shed`): the CHOSEN preset. The page chooses it with every override cleared, then sheds one
   * step at a time until `preset` is the active one, so `chosenEffects` stay the chosen preset's (its programs compile) while `effects`
   * are the lower active preset's. No full effect vector is applied: an override would change `chosenEffects` too.
   */
  chosen?: GfxPreset;
  /** With `chosen`: the effects the chosen preset compiles (the page checks `chosenEffects` equals them, so a leftover override cannot hide). */
  chosenEffects?: GfxEffects;
}

/**
 * The value each known debug switch has when no variant touches it. A switch a variant sets must be listed here (it is what a reset restores).
 * A numeric default marks a numeric debug value (`+<name>=<number>`): the water night look's tunables, at their shipped values.
 */
export const DEBUG_DEFAULTS: Readonly<Record<string, boolean | number>> = Object.freeze({
  forceRawLight: false, weaponLights: true, setupLights: true, fillerSkip: true, forceDirect: false, shadowAlphaCasters: true, veilProbe: false, veilProbeStars: false, cloudsProbe: false, skydetailProbe: false, waterProbe: false, hazeProbe: false, horizonProbe: false,
  luminousClassicCeiling: true, bloomInputCap: true, bloomSkyMask: true, bloomSkyCeiling: true, bloomReach: true, clearNights: true, foliageAA: true, foliageAABlend: false,
  foliageAACentered: true, foliageAAMips: true,
  waterMirrorQuarterRes: false, waterMirrorFullRate: false, waterMirrorTerrainOnly: false, waterFieldSync: false, foliageMipsSync: false,
  waterMoonGlint: true, waterSkyCapture: true, waterSkyProbe: false, waterSkyFullRate: false, waterSkyWallClock: false,
  waterSkySyncCompile: false, waterNightBody: 0.35, waterReflCap: 0.3, waterNightReflBoost: 0.35,
});

/**
 * Switches the harness sets for every CAPTURE variant (the pixel A/B), under the variant's own `debug` (a variant may
 * still move one with `+<switch>=0`). The cost phase sets COST_HARNESS_DEBUG instead. They change load timing, never a frame's content once loaded, so they are kept out of
 * VariantSpec and the mirror key, and a reset puts them back to DEBUG_DEFAULTS (the shipped value).
 * - waterFieldSync: the water field ingests every loaded block when it is (re)made (on a switch, outside any frame)
 *   instead of 1 ms per frame. Classic frees the field and every capture task ends in Classic, so without it a task's
 *   water captures saw a field still filling in between captures (live water-live3/-live4).
 * - foliageMipsSync: cut-out coverage-mip builds are never put off by their wall-clock window (the too-big rule stays),
 *   so whether a tree texture draws its coverage chain or the box chain no longer depends on machine speed. Suspected
 *   (not proven) cause of the intermittent river-noon `medium` vs `fx:high-shed` failure in water-live4, whose differing
 *   pixels were all in one tree crown. Captures only: it would move pending builds into the cost phase's timed warm
 *   render (warmMs, a measured metric), which shipped play caps at 4 ms of builds.
 * - waterSkySyncCompile: the water sky capture draws without its compile gate (three links a new program inside the
 *   draw). The capture task is one synchronous page call where no compile can finish, so a variant whose capture needs a
 *   program the warm did not leave linked showed the gradient (live water-live10: night `medium` read `compiling` in
 *   both night scenes). Captures only: the cost phase measures the shipped gate.
 */
export const HARNESS_DEBUG: Readonly<Record<string, boolean>> = Object.freeze({ waterFieldSync: true, foliageMipsSync: true, waterSkySyncCompile: true });
/**
 * The cost phase's harness switches (warmVariantJs). waterFieldSync loads on the preset switch, before warmMs's timer
 * starts. foliageMipsSync is left out, and because applyVariant resets every switch the new variant does not want, a
 * cost warm after a capture turns it back off before anything is timed.
 */
export const COST_HARNESS_DEBUG: Readonly<Record<string, boolean>> = Object.freeze({ waterFieldSync: true });

/**
 * The High water mirror's render-CPU levers (water/index.ts WATER_MIRROR_SWITCHES), each OFF in shipped High (which re-renders the
 * mirror every 2nd frame; waterMirrorFullRate on renders every frame). They change the mirror's target size, re-render rate
 * and proxy set, never a compiled program, so they are left out of a capture's mirror key (captureTasks).
 */
export const WATER_MIRROR_LEVER_SWITCHES: readonly string[] = Object.freeze(['waterMirrorQuarterRes', 'waterMirrorFullRate', 'waterMirrorTerrainOnly']);

const EFFECT_NAMES = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/**
 * 'classic' and 'classic@end': Classic, every effect off. A preset ('low' | 'medium' | 'high'): the preset and exactly its effects.
 * 'fx:<effect>': the 'high' preset with only that effect on; 'fx:none': 'high' with every effect off; and the debug variants, each on
 * 'high':
 *   fx:raw             no effects, debug forceRawLight (the scaffold's raw-light branch; it must still equal Classic)
 *   fx:direct          no effects, debug forceDirect (the direct-light share compiled and on, no step contributing; must equal Classic)
 *   fx:lights-static   fx:lights with debug weaponLights off (the outdoor statics alone)
 *   fx:shadows-opaque  only shadows, debug shadowAlphaCasters off (alpha-tested casters render opaque)
 *   fx:sky-probe       only sky, debug veilProbe on (the Veil's sky sphere draws flat magenta: its output reaches the frame or not)
 *   fx:sky-probe-stars only sky, debug veilProbeStars on (every star fragment draws flat magenta: the stars reach the frame or not)
 *   fx:clouds-probe    only clouds, debug cloudsProbe on (every patched cloud fragment draws flat magenta: the patch reaches the frame or not)
 *   fx:skydetail-probe only skydetail, debug skydetailProbe on (every patched dome and moon-disc fragment draws flat magenta)
 *   fx:water-probe     only water, debug waterProbe on (every patched water fragment draws flat magenta: the patch reaches the frame or not)
 *   fx:high-shed       High chosen, then one shed: active Medium (its effects), chosen High (its programs compiled); no debug switch.
 *                      Its row against `medium` proves a shed High frame equals Medium (no mirror is drawn while shed)
 *   fx:watermirror-fullrate    fx:watermirror with the full-rate switch on (the mirror re-renders every frame). Plain fx:watermirror
 *                              is shipped High, which re-renders every 2nd frame: compare MEANS for it, a median of alternating
 *                              cheap and full frames reads one or the other
 *   fx:watermirror-all-levers  fx:watermirror with every cost lever: quarter resolution and terrain only, on the shipped half rate
 *   fx:low-nowater     the Low preset with water off (Low's effects minus water): `low` against it is Low's own water cost
 *   fx:haze-probe      only haze, debug hazeProbe on (the haze fog colour draws flat magenta where the colour path is live)
 *   fx:horizon-probe   only horizon, debug horizonProbe on (the horizon ring draws flat magenta, unfogged)
 * Any of these may carry `+<switch>=0|1` modifiers (a DEBUG_DEFAULTS key each): `high+bloomInputCap=0`; a numeric DEBUG_DEFAULTS key
 * takes a number instead: `medium+waterNightBody=0.3+waterNightReflBoost=0.4`.
 * Throws on anything else.
 */
export function variantSpec(c: GfxCapture | string): VariantSpec {
  // '<capture>+<switch>=<0|1>[+...]': the capture with debug switches moved (each must be a DEBUG_DEFAULTS key).
  // e.g. 'high+luminousClassicCeiling=0+bloomInputCap=0' is High as it looked before the portal-glow fix.
  if (typeof c === 'string' && c.includes('+')) {
    const [base, ...mods] = c.split('+');
    const spec = variantSpec(base);
    for (const m of mods) {
      const mm = /^([a-z][A-Za-z0-9]*)=(-?[0-9]+(?:\.[0-9]+)?)$/.exec(m);
      const numeric = !!mm && typeof DEBUG_DEFAULTS[mm[1]] === 'number';
      if (!mm || !(mm[1] in DEBUG_DEFAULTS) || (!numeric && mm[2] !== '0' && mm[2] !== '1')) {
        throw new Error(`unknown capture modifier '${m}' in '${c}' (+<switch>=0|1 or +<value>=<number>, switches: ${Object.keys(DEBUG_DEFAULTS).join(', ')})`);
      }
      spec.debug[mm[1]] = numeric ? Number(mm[2]) : mm[2] === '1';
    }
    return spec;
  }
  const none = (): GfxEffects => ({ ...NO_EFFECTS });
  if (c === 'classic' || c === 'classic@end') return { preset: 'classic', effects: none(), debug: {} };
  if (c === 'low' || c === 'medium' || c === 'high') return { preset: c, effects: { ...presetEffects(c) }, debug: {} };
  if (c === 'fx:none') return { preset: 'high', effects: none(), debug: {} };
  if (c === 'fx:raw') return { preset: 'high', effects: none(), debug: { forceRawLight: true } };
  if (c === 'fx:direct') return { preset: 'high', effects: none(), debug: { forceDirect: true } };
  if (c === 'fx:lights-static') return { preset: 'high', effects: { ...NO_EFFECTS, lights: true }, debug: { weaponLights: false } };
  if (c === 'fx:shadows-opaque') return { preset: 'high', effects: { ...NO_EFFECTS, shadows: true }, debug: { shadowAlphaCasters: false } };
  if (c === 'fx:sky-probe') return { preset: 'high', effects: { ...NO_EFFECTS, sky: true }, debug: { veilProbe: true } };
  if (c === 'fx:sky-probe-stars') return { preset: 'high', effects: { ...NO_EFFECTS, sky: true }, debug: { veilProbeStars: true } };
  if (c === 'fx:clouds-probe') return { preset: 'high', effects: { ...NO_EFFECTS, clouds: true }, debug: { cloudsProbe: true } };
  if (c === 'fx:skydetail-probe') return { preset: 'high', effects: { ...NO_EFFECTS, skydetail: true }, debug: { skydetailProbe: true } };
  if (c === 'fx:water-probe') return { preset: 'high', effects: { ...NO_EFFECTS, water: true }, debug: { waterProbe: true } };
  if (c === 'fx:high-shed') return { preset: 'medium', effects: { ...presetEffects('medium') }, debug: {}, chosen: 'high', chosenEffects: { ...presetEffects('high') } };
  if (c === 'fx:watermirror-fullrate') return { preset: 'high', effects: { ...NO_EFFECTS, watermirror: true }, debug: { waterMirrorFullRate: true } };
  if (c === 'fx:watermirror-all-levers') {
    return { preset: 'high', effects: { ...NO_EFFECTS, watermirror: true }, debug: { waterMirrorQuarterRes: true, waterMirrorTerrainOnly: true } };
  }
  if (c === 'fx:low-nowater') return { preset: 'low', effects: { ...presetEffects('low'), water: false }, debug: {} };
  if (c === 'fx:haze-probe') return { preset: 'high', effects: { ...NO_EFFECTS, haze: true }, debug: { hazeProbe: true } };
  if (c === 'fx:horizon-probe') return { preset: 'high', effects: { ...NO_EFFECTS, horizon: true }, debug: { horizonProbe: true } };
  if (typeof c === 'string' && c.startsWith('fx:')) {
    const e = c.slice(3) as keyof GfxEffects;
    if (!EFFECT_NAMES.includes(e)) throw new Error(`unknown capture '${c}' (effects: ${EFFECT_NAMES.join(', ')})`);
    return { preset: 'high', effects: { ...NO_EFFECTS, [e]: true }, debug: {} };
  }
  throw new Error(`unknown capture '${String(c)}' (a preset, fx:<effect>, fx:none, fx:raw, fx:direct, fx:lights-static, fx:shadows-opaque, fx:sky-probe, fx:sky-probe-stars, fx:clouds-probe, fx:skydetail-probe, fx:water-probe, fx:high-shed, fx:watermirror-fullrate, fx:watermirror-all-levers, fx:low-nowater, fx:haze-probe, fx:horizon-probe or classic@end)`);
}

/**
 * Page-side: set one variant (preset plus the full effect vector, never persisted, plus the debug switches) and fail loudly when it did
 * not take. Shipped into the page as source, so it names nothing from this module (the defaults come in as an argument). A debug switch
 * the page cannot set is an ERROR, never a silent skip: the variant would measure something else. A switch goes through
 * `gfxDebug.set(name, on)`; only when `set` is absent (a build older than the Wave C seam) does it fall back to the old named function
 * of the same name (forceRawLight, weaponLights), and any other name then throws. A `set` that answers false refused the name.
 * Switches an earlier variant set and this one does not mention go back to their default first.
 */
export const APPLY_VARIANT_JS = `const setSwitch = (name, on) => {
    const dbg = window.__ac && window.__ac.gfxDebug;
    if (dbg && typeof dbg.set === 'function') {
      if (dbg.set(name, on) !== true) throw new Error('gfxDebug.set refused the debug switch ' + name + ' (it must answer true; this build does not know it)');
    } else if (dbg && (name === 'forceRawLight' || name === 'weaponLights') && typeof dbg[name] === 'function') dbg[name](on);
    else throw new Error('the variant needs the debug switch ' + name + ': window.__ac.gfxDebug.set is missing' + (dbg ? '' : ' (no window.__ac.gfxDebug at all)') + ', and ' + name + ' has no older named function');
};
/* Puts every switch a variant set back to its default. Tries them all; rethrows the first failure after the last attempt. */
const resetDebug = (defaults) => {
  const touched = window.__gfxabDebug || (window.__gfxabDebug = {});
  let first = null;
  for (const name of Object.keys(touched)) {
    try { if (!(name in defaults)) throw new Error('no default known for debug switch ' + name); setSwitch(name, defaults[name]); delete touched[name]; }
    catch (e) { if (!first) first = e; }
  }
  if (first) throw first;
};
const applyVariant = (gfx, spec, defaults, harness) => {
  const touched = window.__gfxabDebug || (window.__gfxabDebug = {});
  // The harness switches (the capture set unless the caller names one) need the debug tools (a build without them has
  // nothing to switch: it is skipped, not failed).
  const hasDebug = !!(window.__ac && window.__ac.gfxDebug && typeof window.__ac.gfxDebug.set === 'function');
  const want = Object.assign({}, hasDebug ? (harness || ${JSON.stringify(HARNESS_DEBUG)}) : {}, spec.debug || {});
  for (const name of Object.keys(touched)) {
    if (name in want) continue;
    if (!(name in defaults)) throw new Error('no default known for debug switch ' + name);
    setSwitch(name, defaults[name]);
    delete touched[name];
  }
  for (const name of Object.keys(want)) {
    if (!(name in defaults)) throw new Error('no default known for debug switch ' + name);
    setSwitch(name, want[name]);
    touched[name] = true;
  }
  if (spec.chosen) {
    // A shed variant: choose with the overrides cleared, then shed down to the wanted active preset (no effect vector: see VariantSpec.chosen).
    gfx.setPreset(spec.chosen, { persist: false, clearOverrides: true });
    for (let i = 0; i < 4 && gfx.get().active !== spec.preset; i++) if (!gfx.shed()) break;
    const sh = gfx.get();
    if (sh.chosen !== spec.chosen) throw new Error('chosen preset ' + spec.chosen + ' did not take: ' + JSON.stringify(sh));
    for (const k of Object.keys(sh.chosenEffects)) if (!!sh.chosenEffects[k] !== !!spec.chosenEffects[k]) throw new Error('chosen effect ' + k + ' is ' + sh.chosenEffects[k]);
  } else {
    gfx.setPreset(spec.preset, { persist: false });
    gfx.setEffects(spec.effects, { persist: false });
  }
  const st = gfx.get();
  if (st.active !== spec.preset) throw new Error('preset ' + spec.preset + ' did not become active: ' + JSON.stringify(st));
  for (const k of Object.keys(spec.effects)) if (!!st.effects[k] !== spec.effects[k]) throw new Error('effect ' + k + ' is ' + st.effects[k] + ', wanted ' + spec.effects[k] + ' (preset ' + spec.preset + ')');
};`;

/**
 * Page-side, the end of a capture task (`gfx` and `defaults` in scope, APPLY_VARIANT_JS spliced before it): the switch reset and the
 * return to Classic are SEPARATE attempts, so a switch that fails to reset cannot leave the page on High.
 */
export const RESTORE_CLASSIC_JS = `try { resetDebug(defaults); } catch (_) {}
  try { gfx.setPreset('classic', { persist: false }); gfx.setEffects(${JSON.stringify(NO_EFFECTS)}, { persist: false }); } catch (_) {}`;

/** Page expression: apply one variant and answer the active preset. */
export const variantJs = (spec: VariantSpec): string => `(() => { ${APPLY_VARIANT_JS} applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)}); return window.__ac.gfx.get().active; })()`;

/**
 * Page expression for the cost phase: apply one variant, then time the FIRST sm.render() after the switch (CPU ms, no GPU wait: it
 * stands in for the compile time of whatever programs the variant needs). Answers { active, warmMs }.
 */
export const warmVariantJs = (spec: VariantSpec): string => `(() => { ${APPLY_VARIANT_JS}
  ${WARM_RESET_JS}; // a cost warm starts over too: the last warm's terrain reading must not pass this one's first poll
  applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)}, ${JSON.stringify(COST_HARNESS_DEBUG)});
  const t0 = performance.now(); window.__ac.sceneManager.render(); const warmMs = performance.now() - t0;
  return { active: window.__ac.gfx.get().active, warmMs };
})()`;

/** Page expression: gfxDebug.info().shadows, or null when this build has no info(). Read after the variant has rendered for a while. */
export const SHADOW_INFO_JS = `(() => { const d = window.__ac && window.__ac.gfxDebug; if (!d || typeof d.info !== 'function') return null; const i = d.info(); return i && i.shadows !== undefined ? i.shadows : null; })()`;

/**
 * Page-side, spliced into the capture task: `aimCamera(look)` points the world camera along a SceneLook (AC frame x east, y north, z up
 * -> three x, z, y) with that horizontal field of view and returns the restore function. `look` null aims nothing.
 */
export const AIM_CAMERA_JS = `const aimCamera = (cam, look, w, h) => {
  if (!look) return () => {};
  const q = cam.quaternion.clone(), fov = cam.fov, up = cam.up.clone();
  const restore = () => { cam.quaternion.copy(q); cam.up.copy(up); cam.fov = fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true); };
  try {
    const D = Math.PI / 180, a = look.az * D, b = look.alt * D;
    cam.fov = 2 * Math.atan(Math.tan(look.hfov * D / 2) * h / w) / D;
    cam.updateProjectionMatrix();
    cam.up.set(0, 1, 0);
    cam.lookAt(cam.position.x + Math.sin(a) * Math.cos(b), cam.position.y + Math.sin(b), cam.position.z + Math.cos(a) * Math.cos(b));
    cam.updateMatrixWorld(true);
  } catch (e) { restore(); throw e; } // a half-aimed camera is put back before the error leaves
  return restore;
};`;

/**
 * Page expression for the warm-until-ready step: render one frame (aimed along the scene's `look` when it has one, and
 * put back in the same task: the water mirror's visibility gate compiles nothing for a view without water, so a warm
 * from the default chase view would leave the capture task, which aims, still compiling), then true when no `gfxDebug.info()` report says `pending: true`
 * (a feature building asynchronously, e.g. the Veil's bake), the water field has ingested every loaded block
 * (`info().water.field.idle`: live water-live3 and -live4 captured the mirror on a half-built field), and the water mirror has no program compile in flight
 * (`info().water.mirror.pendingCompiles > 0`: its proxies stay hidden until `compileAsync` resolves, which can only happen between
 * frames, never inside the one-task capture). A build without the debug tools has nothing pending.
 */
export const warmPendingJs = (look: SceneLook | null): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac; const sm = ac.sceneManager; const look = ${JSON.stringify(look)};
  let unaim = () => {};
  try {
    if (look) { const gl = sm.renderer.getContext(); unaim = aimCamera(sm.camera, look, gl.drawingBufferWidth, gl.drawingBufferHeight); }
    sm.render();
  } finally { unaim(); }
  const d = ac.gfxDebug; if (!d || typeof d.info !== 'function') return true;
  const i = d.info();
  if (Object.keys(i).some((k) => i[k] !== null && typeof i[k] === 'object' && i[k].pending === true)) return false;
  const wa = i.water && typeof i.water === 'object' ? i.water : null;
  // Terrain still streaming in: the loaded block count must read the same on two consecutive polls.
  if (wa && typeof wa.terrainBlocks === 'number') {
    const prev = window.__gfxabTerrainBlocks;
    window.__gfxabTerrainBlocks = wa.terrainBlocks;
    if (prev !== wa.terrainBlocks) return false;
  }
  // The water field ingests the loaded blocks a budgeted slice per frame (1 ms), from scratch whenever water is turned on
  // (Classic frees it, and every capture task ends in Classic). The mirror's gate and H read the field: on a half-built
  // field the gate sees a fraction of the water, and the shore and flow textures go on changing inside the capture task.
  if (wa && wa.field && typeof wa.field === 'object' && wa.field.idle === false) return false;
  // The water sky capture compiles its programs asynchronously before its first full refresh (water/skyCapture.ts): until
  // they are ready the reflection is the gradient, so a capture now would compare gradient against gradient.
  const sk = wa ? wa.sky : null;
  if (sk && typeof sk === 'object' && (sk.pendingCompiles > 0 || sk.reason === 'compiling')) return false;
  const m = wa ? wa.mirror : null;
  if (!m || typeof m !== 'object') return true;
  // Settled: nothing in flight, and the last frame's outcome is a steady one (rendered, reused, or a gate skip). A
  // 'compiling' or 'error' frame is not, even with the count at 0; a warm that never settles fails at the timeout.
  return !(m.pendingCompiles > 0) && m.reason !== 'compiling' && m.reason !== 'error';
})()`;
/**
 * The last page action of a run (gfx-ab.ts cleanup, best effort, before the page closes): every debug switch the run
 * set, the harness switches included, back to DEBUG_DEFAULTS (the shipped values). Answers the switches still set.
 */
/**
 * Page-side, spliced in: the option rows a tier pins, through the page's own setters (the ones GameUI's Config rows call;
 * nothing is saved to the profile). `save` reads the live values so the run can put them back.
 */
export const TIER_OPTIONS_JS = `const gfxabTierOptions = {
  save: (ac) => {
    const v = ac.textureSamplerPrefs.values;
    return {
      tex: { textureFiltering: v.textureFiltering, landscapeTextureDetail: v.landscapeTextureDetail, environmentTextureDetail: v.environmentTextureDetail },
      building: ac.detailTexturing.isEnabled, landscape: ac.detailTexturing.isLandscapeEnabled,
      degrade: { ...ac.degradeLod.prefs }, draw: ac.landscapeDrawDistance,
      farTerrain: ac.farTerrainDetail,
    };
  },
  apply: (ac, r) => {
    ac.setTexturePrefs({ textureFiltering: r.textureFiltering, landscapeTextureDetail: r.landscapeTextureDetail, environmentTextureDetail: r.environmentTextureDetail });
    ac.setDetailTexturing(r.buildingDetailTextures);
    ac.setLandscapeDetailTexturing(r.landscapeDetailTextures);
    ac.setDegradePrefs({ adaptiveDegrade: r.adaptiveDegrade, adaptiveDegradeBias: r.adaptiveDegradeBias, degradeDistance: r.degradeDistance });
    ac.setLandscapeDrawDistance(r.landscapeDrawDistance);
    if (ac.setFarTerrainDetail && r.farTerrainDetail !== undefined) ac.setFarTerrainDetail(r.farTerrainDetail);
  },
  restore: (ac, p) => {
    ac.setTexturePrefs(p.tex);
    ac.setDetailTexturing(p.building);
    ac.setLandscapeDetailTexturing(p.landscape);
    ac.setDegradePrefs(p.degrade);
    ac.setLandscapeDrawDistance(p.draw);
    if (ac.setFarTerrainDetail && p.farTerrain !== undefined) ac.setFarTerrainDetail(p.farTerrain);
  },
};`;

/** The rows a tier pins, as the page setters take them (TIER_ROWS: every row, whether or not the era's menu shows it). */
export function tierRows(tier: GfxPreset): Readonly<Record<string, number | boolean>> {
  return TIER_ROWS[tier];
}

/**
 * Page expression: pin `tier`'s option rows. The first pin of a run saves the profile's live options in
 * window.__gfxabTierPrior (a later scene's pin keeps that first save); the settled wait starts over.
 */
export const applyTextureTierJs = (tier: GfxPreset): string => `(() => { ${TIER_OPTIONS_JS}
  const ac = window.__ac;
  if (!window.__gfxabTierPrior) window.__gfxabTierPrior = gfxabTierOptions.save(ac);
  gfxabTierOptions.apply(ac, ${JSON.stringify(tierRows(tier))});
  delete window.__gfxabTierBlocks;
  return true;
})()`;

/**
 * Page expression, polled: the pinned tier has settled. Very High environment textures need the HiFi DAT mounted (the
 * setter starts the mount), and the draw distance restreams terrain: the loaded terrain block count must read the same on
 * two polls in a row (polled a second apart), as WARM_PENDING_JS's rule does.
 */
export const textureTierSettledJs = (tier: GfxPreset): string => `(() => {
  const ac = window.__ac;
  if (${tierRows(tier).environmentTextureDetail === 0 ? 'true' : 'false'} && !ac.textureSamplerPrefs.highResMounted) return false;
  const d = ac.gfxDebug; const w = d && typeof d.info === 'function' ? d.info().water : null;
  const n = w && typeof w.terrainBlocks === 'number' ? w.terrainBlocks : null;
  if (n === null) return true;
  const last = window.__gfxabTierBlocks; window.__gfxabTierBlocks = n;
  return last === n && n > 0;
})()`;

/**
 * Page expression: put the profile's options back if a pin replaced them (and forget the save), so a later pin saves
 * afresh. Answers whether anything was restored.
 */
export const RESTORE_TEXTURE_TIER_JS = `(() => { ${TIER_OPTIONS_JS}
  const p = window.__gfxabTierPrior;
  if (!p) return false;
  delete window.__gfxabTierPrior;
  gfxabTierOptions.restore(window.__ac, p);
  return true;
})()`;

/**
 * Pin a scene's textureTier (SceneDef.textureTier) and wait for it to settle. A scene without one gets the profile's
 * options back when an earlier scene pinned (RESTORE_TEXTURE_TIER_JS), else is left exactly as before. False when the
 * wait timed out.
 */
export async function pinSceneTier(page: WarmPage, sc: Pick<SceneDef, 'textureTier'>): Promise<boolean> {
  // No tier: a pin left by an earlier scene must not leak in, so the profile's options come back (no-op without one).
  if (!sc.textureTier) { await page.evaluate(RESTORE_TEXTURE_TIER_JS); return true; }
  await page.evaluate(applyTextureTierJs(sc.textureTier));
  return page.waitFor(textureTierSettledJs(sc.textureTier));
}

/**
 * End of run: every debug switch back at its default, then (best effort) the options a textureTier pin replaced back
 * to the profile's own. Returns the switches left set.
 */
export const END_OF_RUN_JS = `(() => { ${APPLY_VARIANT_JS} ${TIER_OPTIONS_JS}
  try { resetDebug(${JSON.stringify(DEBUG_DEFAULTS)}); } catch (_) {}
  try { const p = window.__gfxabTierPrior; if (p) { delete window.__gfxabTierPrior; gfxabTierOptions.restore(window.__ac, p); } } catch (_) {}
  return Object.keys(window.__gfxabDebug || {});
})()`;

/** The warm step for a scene without a fixed view (and the cost phase, which measures the live view). */
export const WARM_PENDING_JS = warmPendingJs(null);

/** What warmCaptureTask needs of the page (gfx-ab.ts binds these to Playwright; the selftest to fakes). */
export interface WarmPage {
  evaluate(js: string): Promise<unknown>;
  /** Poll the expression until it is true; false on the timeout. */
  waitFor(js: string): Promise<boolean>;
}

/**
 * Warm one capture task until ready: each capture in `order` (warmOrder: the lead last) is switched to, then warmed
 * until nothing is pending, every warm frame aimed along the scene's `look` exactly as the capture task aims. The
 * aim is load-bearing: the water mirror's visibility gate compiles nothing for a view without water in sight, so a warm
 * from the default chase view left the aimed capture task compiling (live water-live3: river-noon, coast-noon and
 * coast-dusk read `compiling` with 89-90 pending, and the river mirror row failed at 0.000%).
 */
/** Page expression: forget the terrain block count the last warm read (WARM_PENDING_JS's two-reading rule starts over). */
export const WARM_RESET_JS = 'delete window.__gfxabTerrainBlocks';

export async function warmCaptureTask(page: WarmPage, order: readonly GfxCapture[], look: SceneLook | null, scene: string): Promise<void> {
  const warmJs = warmPendingJs(look);
  // A reading left by the previous warm (another scene, another variant) must not count as this warm's first.
  await page.evaluate(WARM_RESET_JS);
  for (const name of order) {
    await page.evaluate(variantJs(variantSpec(name)));
    if (!(await page.waitFor(warmJs))) throw new Error(`${scene}: ${name} still pending after 60 s`);
  }
}

/**
 * Page-side, spliced into the capture task: `captureOne(render, grab, info)` takes one capture's frame. One frame, then
 * the grab (a frame of its own), then the mirror report. At half rate (the shipped default) the grab frame may reuse
 * the mirror image instead of rendering one; that is only a picture of THIS view if the image was rendered inside the
 * task, i.e. the frame just before was 'rendered'. A reuse of an image from before the task (another view: the warm's
 * live frames) is grabbed again, until the mirror renders or 3 retries are spent. Returns { px, mirror }.
 */
export const CAPTURE_ONE_JS = `const captureOne = (render, grab, info) => {
  render();
  let prev = info(); let px = grab(); let m = info();
  for (let i = 0; i < 3 && m && m.reason === 'reused' && !(prev && prev.reason === 'rendered'); i++) { prev = m; px = grab(); m = info(); }
  return { px, mirror: m };
};`;

/**
 * Page expression: the water sky capture's compile and refresh costs (`gfxDebug.info().water.sky`, water/skyCapture.ts),
 * or null (no debug tools, no water, no capture built: below Medium).
 */
export const SKY_INFO_JS = `(() => { const d = window.__ac && window.__ac.gfxDebug; if (!d || typeof d.info !== 'function') return null; const w = d.info().water; if (!w || !w.sky) return null; const k = w.sky; return { reason: k.reason, pendingCompiles: k.pendingCompiles, compiles: k.compiles, compileMs: k.compileMs, compileTimeouts: k.compileTimeouts, fullMs: k.fullMs, lastFullMs: k.lastFullMs }; })()`;

/** The water sky capture's state after a capture (SKY_INFO_JS). */
export interface CaptureSkyState { reason: string; pendingCompiles: number; compiles: number; compileMs: number; compileTimeouts: number; fullMs: number; lastFullMs: number }

/**
 * Page expression: the water mirror's report (`gfxDebug.info().water.mirror`), or null (no debug tools, no water, mirror not built).
 * A build with the visibility gate also gives the water's screen share at H (projected, and visible over the terrain; 0..1).
 */
export const MIRROR_INFO_JS = `(() => { const d = window.__ac && window.__ac.gfxDebug; if (!d || typeof d.info !== 'function') return null; const w = d.info().water; if (!w || !w.mirror) return null; const m = w.mirror; const r = { reason: m.reason, rendered: m.rendered, pendingCompiles: m.pendingCompiles }; if (typeof m.visibleFraction === 'number') { r.projectedFraction = m.projectedFraction; r.visibleFraction = m.visibleFraction; } return r; })()`;

/** A table row with its defaults applied. */
export interface PlanRow { table: string; scene: GfxSceneSel; a: GfxCapture; b: GfxCapture; expect: GfxExpectation; minPctOver?: number; note?: string }

const CONTROL_ROW: PlanRow = { table: 'control', scene: '*', a: 'classic', b: 'classic', expect: 'identical', note: 'the capture itself is stable' };

/** The rows and extra scenes one `--expect` value (or none) asks for. */
export function planFor(expect: string | null, presets: readonly GfxPreset[]): { rows: PlanRow[]; scenes: SceneDef[] } {
  const others = presets.filter((p) => p !== 'classic');
  if (expect === null) return { rows: [CONTROL_ROW, ...others.map((p): PlanRow => ({ table: 'presets', scene: '*', a: 'classic', b: p, expect: 'any' }))], scenes: [] };
  if (expect === 'identical') return { rows: [CONTROL_ROW, ...others.map((p): PlanRow => ({ table: 'identical', scene: '*', a: 'classic', b: p, expect: 'identical', note: 'no effect may change the picture' }))], scenes: [] };
  if (!(expect in EXPECT_TABLES)) throw new UsageError(`unknown expectation table '${expect}'`);
  const r = resolveExpect(expect as keyof typeof EXPECT_TABLES);
  return { rows: r.rows.map((x): PlanRow => ({ ...x, a: x.a ?? 'classic' })), scenes: r.scenes };
}

/** SCENES plus the scenes the table adds, in that order. */
export function runScenes(expect: string | null): SceneDef[] {
  return [...SCENES, ...planFor(expect, ALL_PRESETS).scenes];
}

/** The rows that apply to one scene. */
export function rowsForScene(rows: readonly PlanRow[], scene: string): PlanRow[] {
  return rows.filter((r) => r.scene === '*' || r.scene === scene);
}

/**
 * The distinct captures a scene needs, in the order to take them: 'classic' first, 'classic@end' last (it must come after every other
 * variant ran, which is the point of it), the rest in first-appearance order. Throws on an unknown capture. Pure.
 */
export function captureOrder(rows: readonly PlanRow[]): GfxCapture[] {
  const seen: GfxCapture[] = [];
  for (const r of rows) for (const c of [r.a, r.b]) { variantSpec(c); if (!seen.includes(c)) seen.push(c); }
  const mid = seen.filter((c) => c !== 'classic' && c !== 'classic@end');
  return [...(seen.includes('classic') ? ['classic' as const] : []), ...mid, ...(seen.includes('classic@end') ? ['classic@end' as const] : [])];
}

/**
 * The key a capture's water mirror needs to be live under, or null when the capture draws no mirror (watermirror not active). The mirror
 * gates each material on a resolved `compileAsync` and re-arms the gate whenever the material's `version` moves (water/mirror.ts
 * `ready`); a variant with another compiled step set re-installs the retail extension, which bumps every retail-lit material (install.ts
 * `rekey`, RetailLighting.ts setRetailShaderExtension), and Classic destroys the mirror outright (water/index.ts). So a mirror capture
 * shows the mirror only when nothing between its live warm and its capture changed this key: the chosen effects plus every debug switch
 * except MIRROR_KEY_EXEMPT (the levers, the moon glint switch and the sky reflection switches, which compile nothing).
 */
/**
 * Debug switches that compile nothing, so they never split a mirror key: the levers, the water moon glint, the water sky
 * reflection's four switches (uniforms, the capture's own render, and its schedule's clock) and the night look's three
 * values (uniforms).
 */
export const MIRROR_KEY_EXEMPT: readonly string[] = Object.freeze([
  ...WATER_MIRROR_LEVER_SWITCHES, 'waterMoonGlint', 'waterSkyCapture', 'waterSkyProbe', 'waterSkyFullRate', 'waterSkyWallClock', 'waterSkySyncCompile',
  'waterNightBody', 'waterReflCap', 'waterNightReflBoost',
]);

export function mirrorKey(c: GfxCapture | string): string | null {
  const spec = variantSpec(c);
  if (!spec.effects.watermirror) return null;
  const debug = Object.fromEntries(Object.keys(spec.debug).filter((k) => !MIRROR_KEY_EXEMPT.includes(k)).sort().map((k) => [k, spec.debug[k]]));
  return JSON.stringify({ chosen: spec.chosenEffects ?? spec.effects, debug });
}

/** One synchronous capture task of a scene: the rows it answers (indices into the scene's rows), its captures in order, and its lead. */
export interface CaptureTask {
  rows: number[];
  /** Captured in this order inside ONE task. The lead comes first. */
  order: GfxCapture[];
  /** The mirror captures sharing one mirror key: warmed LAST over live frames, and the page goes straight from them into the task. */
  lead: GfxCapture[];
}

/**
 * Splits a scene's rows into capture tasks. Rows with no mirror capture form the first task, ordered exactly as captureOrder (classic
 * first, classic@end last). Every distinct mirror key gets its own task holding the rows whose first mirror capture has that key: its lead
 * (those captures, first-appearance order) comes first, then the rest as captureOrder would place them. With no mirror capture at all
 * this is one task, the same as before. A row naming two mirror captures with different keys stays with the first; the other's mirror
 * then reports `compiling` inside the task, and the verdict says so. Pure.
 */
export function captureTasks(rows: readonly PlanRow[]): CaptureTask[] {
  const plain: number[] = [];
  const byKey = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const k = [r.a, r.b].map((c) => mirrorKey(c)).find((x) => x !== null) ?? null;
    if (k === null) { plain.push(i); return; }
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(i);
  });
  const tasks: CaptureTask[] = [];
  if (plain.length > 0) tasks.push({ rows: plain, order: captureOrder(plain.map((i) => rows[i])), lead: [] });
  for (const [k, idx] of byKey) {
    const lead: GfxCapture[] = [];
    for (const i of idx) for (const c of [rows[i].a, rows[i].b]) if (mirrorKey(c) === k && !lead.includes(c)) lead.push(c);
    const rest = captureOrder(idx.map((i) => rows[i])).filter((c) => !lead.includes(c));
    tasks.push({ rows: idx, order: [...lead, ...rest], lead });
  }
  return tasks;
}

/** The warm order of a task: every capture but Classic, the lead LAST (the page then goes into the task from the lead's live state). */
export function warmOrder(t: CaptureTask): GfxCapture[] {
  return [...t.order.filter((c) => c !== 'classic' && c !== 'classic@end' && !t.lead.includes(c)), ...t.lead];
}

/** File-name stem for a capture ('fx:ao' -> 'fx-ao', 'classic@end' -> 'classic-end'). */
export const captureFileStem = (c: string): string => c.replace(/[^A-Za-z0-9._-]+/g, '-');

export interface RowResult {
  table: string;
  a: GfxCapture;
  b: GfxCapture;
  expect: GfxExpectation;
  minPctOver?: number;
  note?: string;
  maxDiff: number;
  meanAbsDiff: number;
  /** Percent of pixels differing by more than `tol`. */
  pctOver: number;
  tol: number;
  pixels: number;
  pass: boolean;
  reason: string;
  /** Under --png: the A and B frames, relative to the report directory. */
  aFile?: string;
  bFile?: string;
}

/**
 * One row's verdict. identical: at least `pctWithin` percent of pixels within the tolerance. differs: at least `minPctOver` percent of
 * pixels over the tolerance (a missing or non-positive minPctOver means any pixel over it). any: always passes; the numbers are the report.
 */
export function rowVerdict(row: PlanRow, s: PixelDiffStats, c: IdenticalCriteria): RowResult {
  const base = { table: row.table, a: row.a, b: row.b, expect: row.expect, ...(row.minPctOver !== undefined ? { minPctOver: row.minPctOver } : {}), ...(row.note ? { note: row.note } : {}) };
  const stats = { maxDiff: s.maxDiff, meanAbsDiff: s.meanAbsDiff, tol: c.maxDiff, pixels: s.pixels };
  const over = pctOver(s, c.maxDiff);
  if (row.expect === 'identical') {
    const v = identicalVerdict(s, c);
    return { ...base, ...stats, pctOver: over, pass: v.pass, reason: v.reason };
  }
  if (row.expect === 'differs') {
    const need = row.minPctOver !== undefined && row.minPctOver > 0 ? row.minPctOver : null;
    const pass = s.pixels > 0 && (need === null ? over > 0 : over + 1e-9 >= need);
    const want = need === null ? 'any pixel over' : `at least ${need}% over`;
    return { ...base, ...stats, pctOver: over, pass, reason: s.pixels === 0 ? 'no pixels compared' : `${over.toFixed(3)}% of pixels over ${c.maxDiff}/255 (need ${want}), max diff ${s.maxDiff}/255` };
  }
  return { ...base, ...stats, pctOver: over, pass: true, reason: `informational: ${over.toFixed(3)}% over ${c.maxDiff}/255, max diff ${s.maxDiff}/255` };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pixel diff

export interface PixelDiffStats {
  /** Pixels compared. */
  pixels: number;
  /** Largest per-channel absolute difference (RGB), 0-255. */
  maxDiff: number;
  /** Mean absolute difference over all RGB channel values, in 0-255 units. */
  meanAbsDiff: number;
  /** hist[d] = number of pixels whose largest RGB channel difference is d. Length 256. */
  hist: number[];
}

/**
 * RGBA byte buffers of the same size -> difference statistics (alpha ignored). SELF-CONTAINED ON PURPOSE: tools/gfx-ab.ts ships this
 * function's source into the page (so the two 5 MB buffers never cross the CDP pipe), which means it may touch no import and no outer
 * name. The selftest runs it in a bare vm context to hold that line.
 */
export function pixelDiffStats(a: ArrayLike<number>, b: ArrayLike<number>): PixelDiffStats {
  if (a.length !== b.length) throw new Error('pixel buffers differ in length: ' + a.length + ' vs ' + b.length);
  const hist = new Array(256).fill(0);
  let maxDiff = 0;
  let sum = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
      let c = a[i + k] - b[i + k];
      if (c < 0) c = -c;
      sum += c;
      if (c > d) d = c;
    }
    hist[d]++;
    if (d > maxDiff) maxDiff = d;
  }
  const pixels = Math.floor(a.length / 4);
  return { pixels, maxDiff, meanAbsDiff: pixels ? sum / (pixels * 3) : 0, hist };
}

/** Percent of pixels whose largest channel difference is MORE than `tol`. */
export function pctOver(s: PixelDiffStats, tol: number): number {
  if (!s.pixels) return 0;
  let over = 0;
  for (let d = Math.floor(tol) + 1; d < s.hist.length; d++) over += s.hist[d];
  return (over / s.pixels) * 100;
}

export interface IdenticalCriteria { maxDiff: number; pctWithin: number }

export interface Verdict { pass: boolean; pctOver: number; reason: string }

/** "Identical to Classic": at least `pctWithin` percent of pixels within `maxDiff` per channel. */
export function identicalVerdict(s: PixelDiffStats, c: IdenticalCriteria): Verdict {
  const over = pctOver(s, c.maxDiff);
  const within = 100 - over;
  // Compare with a tiny epsilon: 100 - 0.1 is 99.9 only up to float noise.
  const pass = s.pixels > 0 && within + 1e-9 >= c.pctWithin;
  return {
    pass,
    pctOver: over,
    reason: s.pixels === 0
      ? 'no pixels compared'
      : `${within.toFixed(3)}% of pixels within ${c.maxDiff}/255 (need ${c.pctWithin}%), max diff ${s.maxDiff}/255`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Frame-cost statistics

/** Nearest-rank percentile (p in 0..100) of unsorted values; null for none. Same rank rule as perf-measure-lib's p95. */
export function percentile(values: readonly number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[Math.min(v.length, rank) - 1];
}

/** Median that averages the middle pair (what a reader means by "median"), null for none. */
export function median(values: readonly number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export interface Summary { n: number; median: number; p95: number; mean: number }

export function summarize(values: readonly number[]): Summary | null {
  const v = values.filter((x) => Number.isFinite(x));
  if (!v.length) return null;
  return { n: v.length, median: median(v)!, p95: percentile(v, 95)!, mean: v.reduce((s, x) => s + x, 0) / v.length };
}

export interface CostSample {
  /** requestAnimationFrame interval, ms (vsync-bound: a floor, not the cost). */
  frameMs: number[];
  /** Sum of the SceneManager.render() CPU time (world draw plus every pipeline pass) in each frame, ms. */
  renderCpuMs: number[];
  /** GPU time of the world renders per frame, ms (empty when the timer extension is missing). */
  gpuMs: number[];
  /**
   * Saturated GPU time per render, ms: a batch of back-to-back renders (no vsync wait) under one timer query, divided by the batch
   * size. The GPU stays busy, so its clock stays up: in a light scene the per-frame `gpuMs` mostly measures the clock the GPU idled
   * down to, and swings 3x between runs for the same work. Absent in older reports.
   */
  busyGpuMs?: number[];
  /** CPU ms of the first render after the variant switch (compile time stand-in; one value per round). Absent in older reports. */
  warmMs?: number;
  /** `gfxDebug.info().shadows` read after the run (draw calls and triangles per cascade); absent when the build has no info(). */
  shadowInfo?: unknown;
}

export interface CostSummary {
  frames: number;
  gpuTimer: boolean;
  frameMs: Summary | null;
  renderCpuMs: Summary | null;
  gpuMs: Summary | null;
  /** See CostSample.busyGpuMs; null when not measured. */
  busyGpuMs?: Summary | null;
  /** See CostSample.warmMs, over the rounds. Round 1 is the cold one (later rounds find the programs cached); null when not measured. */
  warmMs?: Summary | null;
  /**
   * The warm render of ROUND 1 alone, ms: the only one that compiles (later rounds find the programs cached, so the `warmMs` median is a
   * cached-program render). The plan's "at most 1.3x Medium" warm budget applies to THIS, not to `warmMs`. Null when not measured.
   */
  warmColdMs?: number | null;
  /** The last shadowInfo any round read; absent when none did. */
  shadowInfo?: unknown;
}

export function costSummary(rounds: readonly CostSample[]): CostSummary {
  const cat = (pick: (r: CostSample) => number[]) => rounds.flatMap(pick);
  const frameMs = cat((r) => r.frameMs);
  const gpu = cat((r) => r.gpuMs);
  const shadowInfo = [...rounds].reverse().find((r) => r.shadowInfo !== undefined && r.shadowInfo !== null)?.shadowInfo;
  return {
    frames: frameMs.length,
    gpuTimer: gpu.length > 0,
    frameMs: summarize(frameMs),
    renderCpuMs: summarize(cat((r) => r.renderCpuMs)),
    gpuMs: summarize(gpu),
    busyGpuMs: summarize(cat((r) => r.busyGpuMs ?? [])),
    warmMs: summarize(rounds.flatMap((r) => (r.warmMs === undefined ? [] : [r.warmMs]))),
    warmColdMs: rounds[0]?.warmMs ?? null,
    ...(shadowInfo !== undefined ? { shadowInfo } : {}),
  };
}

/**
 * The cost pairs worth a difference column, when a run measured both sides (--cost-variants). Each reads B minus A.
 *   water Low alone      fx:water vs fx:none: Low water by itself (both on preset high, nothing else on)
 *   water in Low         low vs fx:low-nowater: what water adds to the Low preset, everything else equal
 *   mirror               fx:watermirror vs fx:waterdetail: shipped High's mirror over Medium water (read the MEAN: it re-renders
 *                        every 2nd frame, so frames alternate)
 *   mirror full-rate     fx:watermirror-fullrate vs fx:waterdetail: the mirror re-rendered every frame
 *   mirror all levers    fx:watermirror-all-levers vs fx:waterdetail (half rate too: read the MEAN)
 */
export const COST_DELTAS: ReadonlyArray<{ label: string; a: string; b: string }> = Object.freeze([
  { label: 'water Low alone', a: 'fx:none', b: 'fx:water' },
  { label: 'water in Low', a: 'fx:low-nowater', b: 'low' },
  { label: 'mirror', a: 'fx:waterdetail', b: 'fx:watermirror' },
  { label: 'mirror full-rate', a: 'fx:waterdetail', b: 'fx:watermirror-fullrate' },
  { label: 'mirror all levers', a: 'fx:waterdetail', b: 'fx:watermirror-all-levers' },
]);

export interface CostDeltaRow {
  scene: string; label: string; a: string; b: string;
  renderCpuMs: { mean: number; median: number } | null;
  busyGpuMs: { mean: number; median: number } | null;
  gpuMs: { mean: number; median: number } | null;
}

/** COST_DELTAS rows for every scene that measured both sides. Pure. */
export function costDeltaRows(scenes: readonly SceneReport[]): CostDeltaRow[] {
  const out: CostDeltaRow[] = [];
  const diff = (a: Summary | null | undefined, b: Summary | null | undefined) => (a && b ? { mean: b.mean - a.mean, median: b.median - a.median } : null);
  for (const s of scenes) {
    for (const d of COST_DELTAS) {
      const A = s.cost[d.a], B = s.cost[d.b];
      if (!A || !B) continue;
      out.push({ scene: s.name, ...d, renderCpuMs: diff(A.renderCpuMs, B.renderCpuMs), busyGpuMs: diff(A.busyGpuMs, B.busyGpuMs), gpuMs: diff(A.gpuMs, B.gpuMs) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Report

export interface SceneReport {
  name: string;
  teleport: string;
  timeOfDay: number;
  /** The day group the sky actually had pinned for the captures (acDebug.pinDayGroup's `name`); absent if it reported none. */
  dayGroup?: string;
  /** One result per expectation row that applies to the scene. Empty with --skip-ab. */
  rows: RowResult[];
  /**
   * The water mirror's state read inside the capture task, right after each capture (task index per captureTasks; mirror null when no
   * mirror was built). Absent in older reports.
   */
  captures?: CaptureMirrorState[];
  cost: Record<string, CostSummary>;
}

export interface CaptureMirrorState {
  task: number;
  name: GfxCapture;
  mirror: { reason: string; rendered: boolean; pendingCompiles: number; projectedFraction?: number; visibleFraction?: number } | null;
  /** The water sky capture's state read with it (null: no capture built). Absent in older reports. */
  sky?: CaptureSkyState | null;
}

/** A scene's report before any row or cost: its place, its time, and the day group the pin reported (`pin.name`). */
export function newSceneReport(sc: SceneDef, pin: { name?: string | null } | null): SceneReport {
  const rep: SceneReport = { name: sc.name, teleport: sc.teleport, timeOfDay: sc.timeOfDay, rows: [], cost: {} };
  if (pin && typeof pin.name === 'string' && pin.name.length > 0) rep.dayGroup = pin.name;
  return rep;
}

export interface Report {
  tool: 'gfx-ab';
  /** Bump when the shape changes. */
  schema: 2;
  label: string;
  utc: string;
  /** Page origin only: AC_URL carries the account password, which never goes into a report. */
  origin: string;
  renderer: string;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  options: {
    frames: number; rounds: number; presets: string[]; throttle: number | null; scale: number | null;
    expect: string | null; identicalMaxDiff: number; identicalPct: number; hudHidden: boolean; png: boolean;
  };
  /** Pixel ratio actually in force during the frame-cost phase (null when not pinned). */
  pinnedPixelRatio: number | null;
  scenes: SceneReport[];
  verdict: { expect: string | null; pass: boolean; failures: string[] };
}

/**
 * The overall verdict: every failed row is a failure. A failed control (classic vs classic) is worded as the harness being unstable: the
 * tolerance then cannot discriminate, so a "pass" on any other row would mean nothing.
 */
export function overallVerdict(scenes: readonly SceneReport[], expect: string | null): Report['verdict'] {
  const failures: string[] = [];
  for (const s of scenes) {
    // A mirror capture whose mirror was still compiling inside the task did not show the mirror at all: any row on it measured
    // something else. The harness's fault (the warm did not leave the mirror live), never the renderer's.
    for (const c of s.captures ?? []) {
      if (c.mirror?.reason === 'compiling') failures.push(`${s.name}: ${c.name} (capture task ${c.task}) drew no mirror: its programs were still compiling inside the capture task, so every row on it is void`);
    }
    for (const r of s.rows) {
      if (r.pass) continue;
      if (r.a === 'classic' && r.b === 'classic') failures.push(`${s.name}: control (classic vs classic) differs: ${r.reason}; the harness is not stable enough to judge anything else`);
      else failures.push(`${s.name}: ${r.a} vs ${r.b} expected ${r.expect} (${r.table}${r.note ? `: ${r.note}` : ''}): ${r.reason}`);
    }
  }
  return { expect, pass: failures.length === 0, failures };
}

const f = (v: number | null | undefined, d = 2): string => (v === null || v === undefined ? '-' : v.toFixed(d));

export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`# gfx-ab ${r.label}`, '');
  out.push(`- renderer: ${r.renderer}; viewport ${r.viewport.width}x${r.viewport.height} @ dpr ${r.devicePixelRatio}`);
  out.push(`- frames ${r.options.frames} over ${r.options.rounds} rounds; throttle ${r.options.throttle ?? 'none'}; scale ${r.options.scale ?? 'none'}${r.pinnedPixelRatio !== null ? ` (pixel ratio ${f(r.pinnedPixelRatio, 3)})` : ''}`);
  const ab = r.scenes.some((s) => s.rows.length > 0);
  if (ab) {
    out.push('', `## Pixel A/B (tolerance ${r.options.identicalMaxDiff}/255; identical needs ${r.options.identicalPct}% of pixels within)`, '');
    out.push('| scene | table | A | B | expect | max diff | mean abs diff | % over tol | verdict |', '|---|---|---|---|---|---:|---:|---:|---|');
    for (const s of r.scenes) {
      for (const x of s.rows) {
        const want = x.expect === 'differs' && x.minPctOver ? `differs (>= ${x.minPctOver}%)` : x.expect;
        out.push(`| ${s.name} | ${x.table} | ${x.a} | ${x.b} | ${want} | ${x.maxDiff} | ${f(x.meanAbsDiff, 4)} | ${f(x.pctOver, 4)} | ${x.expect === 'any' ? 'info' : x.pass ? 'ok' : 'FAIL'} |`);
      }
    }
  }
  const cost = r.scenes.some((s) => Object.keys(s.cost).length > 0);
  if (cost) {
    out.push('', '## Frame cost (median / mean / p95, ms)', '');
    // warmMs and shadowInfo are columns only when some capture measured them (an older build, or a run without shadows, has neither).
    const all = r.scenes.flatMap((s) => Object.values(s.cost));
    const showWarm = all.some((c) => c.warmMs);
    const showCold = all.some((c) => c.warmColdMs !== undefined && c.warmColdMs !== null);
    const showShadow = all.some((c) => c.shadowInfo !== undefined && c.shadowInfo !== null);
    out.push(`| scene | preset | frames | GPU | GPU busy | render CPU | frame interval |${showWarm ? ' warm render CPU |' : ''}${showCold ? ' warm cold (round 1) |' : ''}${showShadow ? ' shadow info |' : ''}`, `|---|---|---:|---:|---:|---:|---:|${showWarm ? '---:|' : ''}${showCold ? '---:|' : ''}${showShadow ? '---|' : ''}`);
    // Mean as well as median: a lever that re-renders every 2nd frame alternates cheap and full frames, and a median reads one of them.
    const pair = (s: Summary | null | undefined) => (s ? `${f(s.median)} / ${f(s.mean)} / ${f(s.p95)}` : '-');
    const shadowCell = (x: unknown) => (x === undefined || x === null ? '-' : `\`${JSON.stringify(x).replace(/\|/g, '/')}\``);
    for (const s of r.scenes) {
      for (const [p, c] of Object.entries(s.cost)) {
        out.push(`| ${s.name} | ${p} | ${c.frames} | ${c.gpuTimer ? pair(c.gpuMs) : 'n/a'} | ${pair(c.busyGpuMs)} | ${pair(c.renderCpuMs)} | ${pair(c.frameMs)} |${showWarm ? ` ${pair(c.warmMs)} |` : ''}${showCold ? ` ${f(c.warmColdMs)} |` : ''}${showShadow ? ` ${shadowCell(c.shadowInfo)} |` : ''}`);
      }
    }
  }
  const deltas = costDeltaRows(r.scenes);
  if (deltas.length > 0) {
    out.push('', '## Cost deltas (B minus A, ms; mean / median)', '');
    out.push('| scene | delta | A | B | render CPU | GPU busy | GPU |', '|---|---|---|---|---:|---:|---:|');
    const d = (x: { mean: number; median: number } | null) => (x ? `${f(x.mean, 3)} / ${f(x.median, 3)}` : '-');
    for (const x of deltas) out.push(`| ${x.scene} | ${x.label} | ${x.a} | ${x.b} | ${d(x.renderCpuMs)} | ${d(x.busyGpuMs)} | ${d(x.gpuMs)} |`);
  }
  const mirrors = r.scenes.flatMap((s) => (s.captures ?? []).filter((c) => c.mirror !== null).map((c) => ({ scene: s.name, ...c })));
  if (mirrors.length > 0) {
    out.push('', '## Water mirror inside the capture task', '');
    out.push('| scene | task | capture | reason | rendered | pending compiles | water on screen % (projected / visible) |', '|---|---:|---|---|---|---:|---|');
    const pct = (x: number | undefined) => (x === undefined ? '-' : f(100 * x, 2));
    for (const m of mirrors) {
      // The shares are the gate's last estimate: only a row the gate decided (or let through) is about this view.
      const gated = ['rendered', 'reused', 'compiling', 'occluded', 'too-little', 'nothing-to-draw'].includes(m.mirror!.reason);
      const share = m.mirror!.visibleFraction === undefined || !gated ? '-' : `${pct(m.mirror!.projectedFraction)} / ${pct(m.mirror!.visibleFraction)}`;
      out.push(`| ${m.scene} | ${m.task} | ${m.name} | ${m.mirror!.reason} | ${m.mirror!.rendered} | ${m.mirror!.pendingCompiles} | ${share} |`);
    }
  }
  const skies = r.scenes.flatMap((s) => (s.captures ?? []).filter((c) => c.sky != null).map((c) => ({ scene: s.name, task: c.task, name: c.name, sky: c.sky! })));
  if (skies.length > 0) {
    out.push('', '## Water sky capture inside the capture task (ms: slowest so far, except last full)', '');
    out.push('| scene | task | capture | reason | pending compiles | compiles | compile ms | compile timeouts | full ms | last full ms |', '|---|---:|---|---|---:|---:|---:|---:|---:|---:|');
    for (const k of skies) out.push(`| ${k.scene} | ${k.task} | ${k.name} | ${k.sky.reason} | ${k.sky.pendingCompiles} | ${k.sky.compiles} | ${f(k.sky.compileMs, 3)} | ${k.sky.compileTimeouts} | ${f(k.sky.fullMs, 3)} | ${f(k.sky.lastFullMs, 3)} |`);
  }
  out.push('', `Verdict: ${r.verdict.pass ? 'PASS' : 'FAIL'}${r.verdict.expect ? ` (--expect ${r.verdict.expect})` : ' (informational: --expect not set)'}`);
  for (const x of r.verdict.failures) out.push(`- ${x}`);
  return out.join('\n');
}

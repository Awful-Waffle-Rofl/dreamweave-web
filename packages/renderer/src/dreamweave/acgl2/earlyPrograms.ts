/**
 * The world's shader programs, started while the front door is up: linked into the game context's program bank (acgl2 gl/ProgramBank.ts), where the `Acgl2` built after Play
 * claims them. A browser without parallel compile (Firefox) links one program at a time: longest first while the door is up, shortest first while the character preview waits
 * for its figure, and after Play only the tunnel's own until the tunnel has a picture (frontdoor/doorLinks.ts). A browser with it gets every link at once. Nothing here is waited for: a program that is not ready, or was guessed wrong, is compiled as it always was.
 * `?earlyprograms=0` and config.json `"earlyPrograms": false` turn it off (perfSwitch.ts `earlyProgramsOn`).
 */
import type { LinkQueue, ProgramBank, ProgramPlanInput } from '@ac/acgl2';
import { farSceneryRowOn } from '../gfx/farTerrain.js';
import { createGfxSettings, type GfxSettingsDeps } from '../gfx/GfxSettings.js';
import { rainDropsOn } from '../gfx/rain.js';
import { doorLinks, type DoorLinks } from '../frontdoor/doorLinks.js';
import type { FrontDoorHandoff } from '../frontdoor/handoff.js';
import { earlyProgramsOn, linkQueueOn, oneCopyOn } from '../perf/perfSwitch.js';
import { gpuParticlesInit } from '../perf/gpuParticles.js';
import { initGradeLook } from './gradeHost.js';
import { programPlan as featurePlan } from './programPlan.js';
import { acgl2ExecFromSearch, acgl2FilterSpace, createAcgl2Handle } from './switch.js';

type Core = typeof import('@ac/acgl2');

/** The most one task of this spends before it hands the page back (the door's typing and character preview run in between). */
export const EARLY_PROGRAMS_SLICE_MS = 8;

export interface EarlyProgramsDeps {
  /** The game's renderer: its context gets the programs, its canvas says when the context is lost. */
  renderer: { getContext(): unknown; domElement: EventTarget } | null | undefined;
  door: Pick<FrontDoorHandoff, 'inCharge' | 'state'>;
  /** The search the acgl2 knobs are read from (`acgl2SearchFor`). */
  search: string;
  /** Software rendering pins Classic and is not worth a head start. */
  softwareGpu: boolean;
  /** The saved Distant Trees row (gfx/farTerrain.ts): its programs link early with the rest. */
  farSceneryRow: unknown;
  noRender: boolean;
  urlLogin: boolean;
  fastBoot: boolean;
  /** A 1999-era world: acgl2 cannot draw it. */
  ac1999World: boolean;
  /** Test seams. */
  switchOn?: () => boolean;
  linkQueueOn?: () => boolean;
  oneCopyOn?: () => boolean;
  particleRecords?: () => boolean;
  load?: () => Promise<Core>;
  storage?: GfxSettingsDeps['storage'];
  links?: DoorLinks;
  timers?: { now(): number; set(fn: () => void, ms: number): unknown };
}

/** Why the programs are not started early on this page, or null to start them. */
export function earlyProgramsRefusal(d: EarlyProgramsDeps): string | null {
  if (!(d.switchOn ?? earlyProgramsOn)()) return 'switched off';
  if (!(d.linkQueueOn ?? linkQueueOn)()) return 'no link queue';
  if (d.urlLogin || d.fastBoot) return 'URL login';
  if (!d.door.inCharge()) return 'no front door';
  if (d.noRender) return 'no-draw mode';
  if (d.softwareGpu) return 'software renderer';
  if (d.ac1999World) return '1999-era world';
  if (!d.renderer) return 'no renderer';
  return null;
}

/** What the instance built after Play will be asked for, from the saved graphics choice (read, never written), the page's switches and the context's limits. */
export function earlyProgramsInput(d: EarlyProgramsDeps, m: Pick<Core, 'shaderParamsFor' | 'particleStoreGate'>, gl: WebGL2RenderingContext, caps: ReturnType<Core['readCapabilities']>): ProgramPlanInput {
  const { active, effects } = createGfxSettings({ isSoftware: () => d.softwareGpu, ...(d.storage !== undefined ? { storage: d.storage } : {}) }).get();
  return {
    features: featurePlan(effects, createAcgl2Handle(d.search).knobs, farSceneryRowOn(active, d.farSceneryRow), rainDropsOn(active)),
    look: initGradeLook(effects),
    oneCopy: (d.oneCopyOn ?? oneCopyOn)(),
    params: m.shaderParamsFor(caps, acgl2FilterSpace(d.search), (d.particleRecords ?? (() => gpuParticlesInit().particleRecords === true))() && m.particleStoreGate(gl) === null),
    multiDraw: acgl2ExecFromSearch(d.search).multidraw && !!caps.multiDraw,
    queued: !caps.parallelShaderCompile,
  };
}

export class EarlyPrograms {
  private generation = 0;
  private queue: LinkQueue | null = null;
  private bank: ProgramBank | null = null;
  private readonly timers: NonNullable<EarlyProgramsDeps['timers']>;
  /** Settles when the run under way has handed every program to the bank (or given up). */
  done: Promise<void> = Promise.resolve();

  constructor(private readonly deps: EarlyProgramsDeps, private readonly renderer: NonNullable<EarlyProgramsDeps['renderer']>) {
    this.timers = deps.timers ?? { now: () => performance.now(), set: (fn, ms) => setTimeout(fn, ms) };
    renderer.domElement.addEventListener('webglcontextlost', this.onLost);
    renderer.domElement.addEventListener('webglcontextrestored', this.onRestored);
  }

  start(): void {
    const generation = ++this.generation;
    this.done = this.run(generation).catch((err) => { console.warn('[acgl2] starting the programs early failed; they compile after Play', err); });
  }

  /** The instance has drawn (the bank is closed): nothing more to listen for. */
  private retired(): boolean {
    if (this.bank?.closed !== true) return false;
    this.renderer.domElement.removeEventListener('webglcontextlost', this.onLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.onRestored);
    return true;
  }

  private get links(): DoorLinks { return this.deps.links ?? doorLinks; }

  private readonly onLost = (): void => {
    if (this.retired()) return;
    this.generation++;
    this.queue?.reset();
    this.bank?.clear();
    this.links.lost();
  };

  private readonly onRestored = (): void => {
    if (!this.retired() && this.deps.door.inCharge() && this.deps.door.state() === 'door') this.start();
  };

  private yieldTask(): Promise<void> { return new Promise((resolve) => { this.timers.set(resolve, 0); }); }

  /** Another run took over, or the world is in: nothing is left to start early. Play alone ends nothing, the rest goes on under the tunnel. */
  private stale(generation: number): boolean {
    return generation !== this.generation || this.bank?.closed === true || this.deps.door.state() === 'world';
  }

  private async run(generation: number): Promise<void> {
    const d = this.deps;
    const m = await (d.load ?? (() => import('@ac/acgl2')))();
    await this.yieldTask();
    if (this.stale(generation)) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (gl.isContextLost()) return; // the restore starts again
    const caps = m.readCapabilities(gl); // asked now, with nothing in flight
    this.queue = m.linkQueueFor(gl, { parallel: caps.parallelShaderCompile });
    this.bank = m.programBankFor(gl);
    if (this.bank.closed) return;
    // Without parallel compile the door's preview takes turns with these links (frontdoor/doorLinks.ts).
    if (!caps.parallelShaderCompile) this.links.open(this.queue, () => d.door.state() === 'door');
    try { await this.fill(generation, m, gl, caps); } finally { if (generation === this.generation) this.links.planned(); }
  }

  private async fill(generation: number, m: Core, gl: WebGL2RenderingContext, caps: ReturnType<Core['readCapabilities']>): Promise<void> {
    const d = this.deps, queue = this.queue!, bank = this.bank!;
    const steps = m.programPlanSteps(earlyProgramsInput(d, m, gl, caps));
    const specs: ReturnType<(typeof steps)[number]> = [];
    let from = this.timers.now();
    /** Hand the page back when this task has had its slice; false when the run is over. */
    const breathe = async (): Promise<boolean> => {
      if (this.timers.now() - from < EARLY_PROGRAMS_SLICE_MS) return true;
      await this.yieldTask();
      from = this.timers.now();
      return !this.stale(generation);
    };
    for (const step of steps) {
      specs.push(...step());
      if (!(await breathe())) return;
    }
    m.byLinkCost(specs);
    queue.longestFirst = () => d.door.state() === 'door';
    for (const spec of specs) {
      bank.add(spec); // with the queue this links nothing yet; with parallel compile it issues the link
      // Play pressed: the rest goes out at once, as the instance would have issued it anyway.
      if (queue.parallel && d.door.state() === 'door' && !(await breathe())) return;
    }
  }
}

/** main.ts's one call, when the game's context exists and before it waits for Play. Null: not started on this page. Never throws, never waits. */
export function startEarlyPrograms(d: EarlyProgramsDeps): EarlyPrograms | null {
  if (earlyProgramsRefusal(d) !== null) return null;
  const run = new EarlyPrograms(d, d.renderer!);
  run.start();
  return run;
}

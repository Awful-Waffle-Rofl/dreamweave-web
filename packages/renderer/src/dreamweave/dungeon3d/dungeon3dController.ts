/**
 * Dungeon 3D View controller: the one object main.ts talks to. It owns the floaty window, the mesh builder and the radar's
 * "3D" button, and is fed once a frame with the radar's dungeon map and the player.
 *
 * Lifetime rules: the window closes ONLY on the tracker's drop (onDropped), a session end, or the player (button, key, X). A
 * frame whose map is null does not close it: RadarDungeonInput.update returns null while a cell's flags load. The mesh builder
 * starts on first open for the current map, runs in idle slices through the scheduler (never in the frame), and is cancelled
 * on a drop, a map change or a close. While closed, frame() does a null check and the button sync only.
 */
import { collectDungeonPins, type DungeonPin, type PinRadarFeed } from '../pins/pinRadar';
import { createSliceScheduler } from '../../ui/radar/radarDungeonTracker.js';
import type { DungeonMap } from '../../ui/maps/dungeonMapModel';
import { Dungeon3DWindow, type Dungeon3DWindowDeps } from './Dungeon3DWindow';
import { floorOf } from './dungeonFrame';
import { createDungeonMeshBuilder, type DungeonMeshSet } from './dungeonMesh';
import { mountDungeon3dButton, type Dungeon3dButton } from './radarButton';

export interface Dungeon3DControllerInput { map: DungeonMap | null; px: number; py: number; pz: number; headingRad: number; pins: PinRadarFeed }
type MeshBuilder = { step(timeRemaining: () => number): DungeonMeshSet | 'pending'; cancel(): void };
export type Dungeon3DControllerDeps = Dungeon3DWindowDeps & {
  schedule?: (run: (timeRemaining: () => number) => void) => void;
  createMeshBuilder?: (map: DungeonMap) => MeshBuilder;
};

export class Dungeon3DController {
  private readonly win: Dungeon3DWindow;
  private readonly schedule: (run: (timeRemaining: () => number) => void) => void;
  private readonly makeBuilder: (map: DungeonMap) => MeshBuilder;
  private button: Dungeon3dButton | null = null;
  private map: DungeonMap | null = null;
  private mesh: DungeonMeshSet | null = null;
  private builder: MeshBuilder | null = null;
  private pumping = false;
  private gen = 0;
  private visible = false;
  private pressed = false;
  // The last input, for an open from the button or the key (their handlers get no frame).
  private px = 0; private py = 0; private pz = 0; private heading = 0;
  private readonly pinOut: DungeonPin[] = [];

  constructor(deps: Dungeon3DControllerDeps) {
    this.win = new Dungeon3DWindow(deps);
    this.schedule = deps.schedule ?? createSliceScheduler();
    this.makeBuilder = deps.createMeshBuilder ?? createDungeonMeshBuilder;
    this.win.onClose = () => { this.stopBuild(); this.sync(); };
  }

  /** The radar was (re)built: mount a fresh button on its root, in the current state. */
  attachRadar(root: HTMLElement): void {
    this.button?.dispose();
    this.button = mountDungeon3dButton(root, () => this.toggle());
    this.visible = !this.visible; this.pressed = !this.pressed; // force the state onto the new button
    this.sync();
  }

  toggle(): void {
    if (this.win.isOpen) { this.win.close(); this.stopBuild(); this.sync(); return; }
    if (!this.map) return;
    try {
      this.win.open(this.heading, { x: this.px, y: this.py, z: this.pz });
    } catch (err) {
      console.warn('Dungeon 3D view: could not create a renderer', err); // once per attempt; frames never retry
      this.sync();
      return;
    }
    if (!this.mesh && !this.builder) this.startBuild(this.map);
    this.sync();
  }

  frame(i: Dungeon3DControllerInput, _nowMs: number): void {
    if (i.map !== null && i.map !== this.map) {
      this.map = i.map;
      this.stopBuild();
      this.mesh = null;
      if (this.win.isOpen) this.startBuild(i.map);
    }
    this.px = i.px; this.py = i.py; this.pz = i.pz; this.heading = i.headingRad;
    this.sync();
    if (!this.win.isOpen) return;
    const r = collectDungeonPins(this.pinOut, i.pins);
    const layers = this.mesh ? this.mesh.layers : [];
    this.win.frame({
      mesh: this.mesh, px: i.px, py: i.py, pz: i.pz, headingRad: i.headingRad,
      pins: this.pinOut, pinCount: r.count, questOutside: r.questOutside, floor: floorOf(layers, i.pz),
    });
  }

  /** The tracker released the landblock (outdoors, other landblock, session reset). */
  onDropped(): void {
    this.stopBuild();
    this.map = null;
    this.mesh = null;
    if (this.win.isOpen) this.win.close();
    this.sync();
  }

  sessionEnd(): void { this.onDropped(); }

  private sync(): void {
    const visible = this.map !== null || this.win.isOpen;
    const pressed = this.win.isOpen;
    if (visible !== this.visible) { this.visible = visible; this.button?.setVisible(visible); }
    if (pressed !== this.pressed) { this.pressed = pressed; this.button?.setPressed(pressed); }
  }

  private startBuild(map: DungeonMap): void {
    this.builder = this.makeBuilder(map);
    this.pumping = false;
    this.pump();
  }

  private stopBuild(): void {
    this.gen++;
    this.pumping = false;
    this.builder?.cancel();
    this.builder = null;
  }

  private pump(): void {
    if (this.pumping || !this.builder) return;
    this.pumping = true;
    const gen = this.gen;
    this.schedule((timeRemaining) => {
      if (gen !== this.gen || !this.builder) return;
      this.pumping = false;
      const r = this.builder.step(timeRemaining);
      if (r === 'pending') { this.pump(); return; }
      this.mesh = r;
      this.builder = null;
    });
  }
}

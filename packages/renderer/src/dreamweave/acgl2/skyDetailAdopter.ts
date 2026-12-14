/**
 * acgl2 sky detail (M6, three-free since C4-sd): DreamWeave's `skydetail` effect (dreamweave/gfx/skydetail), drawn by acgl2 on the sky objects while acgl2 draws the sky objects.
 *
 * The gfx feature decides and bakes: it writes the three-free record `@ac/world-geom/records/skyDetail` each frame (the effect on, the dome's B-spline sampling on, the moons found and
 * their scale, the finished bakes of each moon's and the sun's disc), and patches nothing in three. Once per acgl2 frame this adopter copies the record into acgl2's `SkyPass`:
 * `dome.active` while the dome sampling is on, the baked image of a disc (`setDisc`: the target keeps one copy per bake id), the moon scale (`setScale`, sent when it changes) and
 * `detail.active`. A disc whose bake is still pending has no entry in the record and draws retail. There is no second bake and no second copy of the rules.
 *
 * Verdicts, per frame: `off` (the effect is not on, or no target: acgl2 draws the retail objects), `taken`, `refused` (a baked image does not fit acgl2's texture arrays: the target is
 * released for that frame). Hand-back is per frame and total.
 */
import { skyDetail as sharedRecord, type SkyDetailDisc, type SkyDetailRecord } from '@ac/world-geom/records/skyDetail.js';

/** The slice of acgl2's `SkyPass` this reads (checked by shape: the instance comes from a dynamic import). */
export interface SkyDetailTarget {
  readonly dome: { active: boolean };
  readonly detail: { active: boolean };
  setDisc(gfxId: number, spec: { kind: 'moon' | 'sun'; bakeId: string; image: { data: Uint8Array; width: number; height: number } }): boolean;
  setScale(gfxId: number, k: number): void;
}

export type SkyDetailVerdict = 'off' | 'taken' | 'refused';

interface DiscSpec { kind: 'moon' | 'sun'; bakeId: string; image: { data: Uint8Array; width: number; height: number } }
/** One bake's spec object, made once per record entry, so a frame allocates nothing. */
const specOf = new WeakMap<SkyDetailDisc, DiscSpec>();

export class SkyDetailAdopter {
  private target: SkyDetailTarget | null = null;
  /** The scale last handed to `sentTo` per moon: a frame whose scale is unchanged calls nothing (a double passed to a call is boxed, so the call would allocate). */
  private readonly scaleSent = new Map<number, number>();
  private sentTo: SkyDetailTarget | null = null;
  /** Debug: frames taken, cumulative. */
  taken = 0;

  constructor(private readonly record: SkyDetailRecord = sharedRecord) {}

  /** One acgl2 frame. `target` null = the knob is off / acgl2 does not draw the sky: release. Allocation-free once every bake is mirrored. */
  frame(target: SkyDetailTarget | null): SkyDetailVerdict {
    const r = this.record;
    if (!target || !r.on) { this.release(); return 'off'; }
    if (this.sentTo !== target) { this.scaleSent.clear(); this.sentTo = target; }
    for (let i = 0; i < r.moonCount; i++) {
      const id = r.moons[i];
      if (this.scaleSent.get(id) !== r.moonScale) { this.scaleSent.set(id, r.moonScale); target.setScale(id, r.moonScale); }
    }
    for (let i = 0; i < r.discCount; i++) {
      const d = r.discs[i];
      let spec = specOf.get(d);
      if (!spec) { spec = { kind: d.kind, bakeId: d.bakeId, image: { data: d.data, width: d.width, height: d.height } }; specOf.set(d, spec); }
      if (!target.setDisc(d.gfxId, spec)) { this.release(); return 'refused'; }
    }
    target.dome.active = r.domeOn;
    target.detail.active = true;
    this.target = target;
    this.taken++;
    return 'taken';
  }

  /** Hand the detail back (a frame acgl2 does not draw the sky, or the knob is off). Keeps the discs: resuming into the same target re-copies nothing. */
  release(): void {
    if (this.target) { this.target.dome.active = false; this.target.detail.active = false; }
    this.target = null;
  }
}

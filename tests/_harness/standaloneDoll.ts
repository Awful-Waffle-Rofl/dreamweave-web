/**
 * The front door doll's own path over a fake GL context: the real standalone acgl2 instance (preview/stage.ts `wrapInstance`) on a resident DAT, one creature view, a
 * figure set and drawn. For tests that need to know what acgl2 READS to draw a figure (the coverage walk, the close-range mesh check). No three import.
 */
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../../packages/acgl2/src/index.js';
import { wrapInstance } from '../../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import type { CreatureFigure, CreatureView } from '../../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import type { ResidentMiss } from '../../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { createFakeGl } from './acgl2FakeGl.ts';

/** The doll's own path over a fake GL: the real standalone acgl2 instance on the resident DAT, one creature view, a figure set and drawn. */
export function standaloneDoll(dats: { getFileData(id: number): ArrayBuffer | null; hasFile(id: number): boolean }) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  if (a.finishPrograms() !== null) throw new Error('acgl2 programs did not link on the fake GL');
  a.attachDats({ portal: dats, cell: { getFileData: () => null }, region: { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null } } as never);
  const events = new EventTarget();
  const stage = wrapInstance(a as never, fake.gl, events, { onLost() {}, onRestored() {} });
  const view = stage.open() as CreatureView;
  if (!view) throw new Error('the standalone stage has no view');
  const canvas = { width: 64, height: 64, puts: 0, getContext: () => ({ putImageData() { canvas.puts++; }, createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) }) };
  const draw = (): void => { try { view.draw(canvas as never); } catch { /* the fake canvas cannot take pixels: the reads happened before */ } };
  return {
    /** Show `figure` and draw once; the files the instance asked for that were not resident. */
    show(figure: CreatureFigure | null, takeMisses: () => ResidentMiss[]): ResidentMiss[] {
      takeMisses();
      if (figure) {
        view.setFigure(figure);
        view.setCamera([0, -4, 1.2]);
        view.setLight([-0.5, 0.5, -0.7], 2);
        view.setPose(null, 180);
        draw();
      }
      return takeMisses();
    },
    view,
    /** The fake context and the event target the stage listens on (a test fires context loss and restore on it); the 2D canvas the view draws into counts its `puts`. */
    context: { fake, events },
    canvas,
    draw,
    dispose: () => stage.dispose(),
  };
}


/**
 * DreamWeave front door preview: a creator appearance is drawn on the Setup the world gives the character.
 *
 * ACE's PlayerFactory.Create sets PropertyDataId.Setup to the sex's setup, then, `if (hairstyle.AlternateSetup > 0)`,
 * to the chosen hair style's AlternateSetup. The client builds the player on that setup and plays its DefaultScript
 * (the local player's default script: world/LocalPlayerObject LocalPlayerDefaults). Every Undead hair style has one (male 0x02001A9C for styles 0-25,
 * 0x02001A9D for 26-50; female 0x02001AA0 / 0x02001AA1), each with its own body parts and its own DefaultScript,
 * while the preview built every appearance on the sex's base setup (0x02001A0E / 0x02001A0C) and played that one's
 * script. The select screen's null-look figure goes through the same appearance path.
 *
 * The no-DAT block pins appearanceSetupId and the controller's hand-off. The DAT block takes each Undead style
 * the world's way (ACE's rule written out here, independently of the preview) and through the preview's own
 * PreviewFigures.buildAppearance + PreviewController, and compares the setup, the part changes the figure
 * carries and the emitters the DefaultScript starts.
 */
import { describe, expect, it, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { PreviewController, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { appearanceSetupId, PreviewFigures, type CharacterLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

const env = { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false };

describe('front door preview: the appearance setup (no DATs)', () => {
  const sex = { setupId: 0x0200aaaa, hairStyleList: [{ alternateSetup: 0 }, { alternateSetup: 0x0200bbbb }] } as never;

  it('appearanceSetupId: the hair style\'s alternate setup when it has one, else the sex\'s (none chosen: the sex\'s)', () => {
    expect(appearanceSetupId(sex, { hairStyle: 0 })).toBe(0x0200aaaa);
    expect(appearanceSetupId(sex, { hairStyle: 1 })).toBe(0x0200bbbb);
    expect(appearanceSetupId(sex, { hairStyle: -1 })).toBe(0x0200aaaa);
    expect(appearanceSetupId(sex, { hairStyle: 7 })).toBe(0x0200aaaa);
  });

  it('the controller shows an appearance with that setup (the effects play its script); a summary look keeps the look\'s own setup', async () => {
    const shown: ShownFigure[] = [];
    const figures = {
      fetcher: { pack: async () => ({}), ensure: async () => ({ fetched: [], unknownRoots: [] }) },
      sex: () => ({ ...(sex as object), scale: 100 }),
      appearanceRoots: () => [], optionRoots: () => [], prepareAppearance: async () => [],
      buildAppearance: () => ({ figure: { setupId: 1 }, misses: [], unknownReads: [] }),
      prepareLook: async (look: CharacterLook) => ({ look, dropped: 0, fetched: [] }),
      buildLook: () => ({ figure: { setupId: 1 }, misses: [], unknownReads: [] }),
    };
    const c = new PreviewController(figures as unknown as PreviewFigures, (f) => { shown.push(f); }, env);
    await c.setAppearance(11, 1, { hairStyle: 1 } as never);
    await c.setAppearance(11, 1, { hairStyle: 0 } as never);
    await c.setLook({ setup: 0x0200cccc, motion: 0, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] }, { heritage: 11, gender: 1 });
    await c.setLook(null, { heritage: 11, gender: 1 }); // the select screen's default figure: the default appearance's setup
    expect(shown.map((f) => f.setupId)).toEqual([0x0200bbbb, 0x0200aaaa, 0x0200cccc, 0x0200aaaa]);
    c.dispose();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

describe.skipIf(!datPresent)('front door preview: Undead appearances on the world\'s setup (needs DAT files)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dat: any;

  beforeAll(async () => {
    const { DatSetupModels, defaultAppearanceFor } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/figure.js');
    const { ClothingTables } = await import('../packages/renderer/src/models/ClothingTables.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const { createPreviewEffects } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/effects.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { PhysicsScript } = await import('../packages/dat-parser/src/file-types/PhysicsScript.js');
    const db = openDat(DAT_PATHS.portal);
    const setups = new DatSetupModels(db);
    const builder = new CharacterModelBuilder(db, setups, new ClothingTables(db), new AppearanceManager(db));
    const setupDefaultScript = (id: number) => setups.loadSetupModel(id)?.defaultScript;
    const loadScript = (id: number) => { const b = db.getFileData(id); return b ? PhysicsScript.read(new DatReader(b)) : null; };
    dat = { db, setups, builder, defaultAppearanceFor, createPreviewEffects, setupDefaultScript, loadScript };
  }, 120_000);

  for (const [gender, styles] of [[1, [0, 25, 26, 50]], [2, [0, 23, 24, 46]]] as const) {
    it(`Undead ${gender === 1 ? 'male' : 'female'}: styles ${styles.join(', ')} draw the world's setup and play its DefaultScript`, async () => {
      const sex = dat.builder.getSexCG(11, gender);
      for (const style of styles) {
        const app = { ...dat.defaultAppearanceFor(sex), hairStyle: style };
        // The world: ACE's rule (PlayerFactory.Create), then the client builds that setup (the look's part changes) and runs InitDefaults on it.
        const alt = sex.hairStyleList[style].alternateSetup >>> 0;
        const worldSetup = alt > 0 ? alt : sex.setupId >>> 0;
        expect(worldSetup, `style ${style}`).not.toBe(sex.setupId >>> 0); // every Undead style has its own
        const worldLook = dat.builder.buildCharacterLook(11, gender, app);
        const worldScript = dat.setupDefaultScript(worldSetup) as number;
        expect(worldScript, `style ${style} script`).toBeGreaterThan(0);
        const worldEmitters = (dat.loadScript(worldScript).steps as Array<{ startTime: number; hook: { hookType: number; emitterInfoId?: number } | null }>)
          .filter((st) => st.hook?.hookType === 13 && st.startTime === 0).map((st) => st.hook!.emitterInfoId!).sort();
        expect(worldEmitters.length, `style ${style}`).toBeGreaterThan(0);

        // The preview: PreviewFigures.buildAppearance's own code over the whole DAT (the figure path reads builder + sex only), the controller, then the
        // effects the kit attaches with the shown figure's setup.
        const figuresThis = { fetcher: { resident: { takeMisses: () => [] } }, sex: (h: number, g: number) => dat.builder.getSexCG(h, g), builder: dat.builder };
        const figures = {
          fetcher: { pack: async () => ({}), ensure: async () => ({ fetched: [], unknownRoots: [] }) },
          sex: figuresThis.sex, appearanceRoots: () => [], optionRoots: () => [], prepareAppearance: async () => [],
          buildAppearance: (h: number, g: number, a: never) => PreviewFigures.prototype.buildAppearance.call(figuresThis as never, h, g, a),
        };
        let shown: ShownFigure | null = null;
        const c = new PreviewController(figures as unknown as PreviewFigures, (f) => { shown = f; }, env);
        await c.setAppearance(11, gender, app);
        c.dispose();
        expect(shown, `style ${style}`).not.toBeNull();
        const f = shown as unknown as ShownFigure;
        expect(f.setupId, `style ${style} setup`).toBe(worldSetup);
        expect(f.figure.setupId >>> 0, `style ${style} figure setup`).toBe(worldSetup);
        // The same parts: the figure's part changes are the look's.
        expect([...(f.figure.desc!.animPartChanges ?? [])].map((p) => [p.partIndex, p.partId]).sort((x, y) => x[0] - y[0]))
          .toEqual([...worldLook.partChanges].sort((x: number[], y: number[]) => x[0] - y[0]));
        const starts: number[] = [];
        const view = { startEmitter: (id: number) => { starts.push(id); return starts.length; }, stopEmitter: () => true, destroyEmitter: () => true, emitterLive: () => true };
        const fx = dat.createPreviewEffects({ db: dat.db, setupDefaultScript: dat.setupDefaultScript });
        expect(fx.attach(view, f.setupId)).toBe(true);
        fx.dispose();
        expect(starts.sort(), `style ${style} script`).toEqual(worldEmitters);
      }
    });
  }
});

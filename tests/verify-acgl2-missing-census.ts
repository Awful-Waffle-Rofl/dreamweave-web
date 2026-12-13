/**
 * The missing-content census lib (tools/lib/acgl2-missing-census-lib.ts): the page strings parse and are backtick-free, and the join of the arms behaves as the
 * report relies on. Fakes only, no browser. Positive control: an item that three draws and the three-off frame does not must come out absent, and an item the
 * three-off frame does draw must come out drawn (a join that marks everything one way fails one of the two).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CensusRow } from '../tools/lib/acgl2-three-census-lib.ts';
import {
  MISSING_ARMS, acgl2Evidence, isSavedRun, buildSceneReport, expandRun, reportOfRun, trimRun, type SavedRun, type SceneReport, describeItem, examplesOf, formatSceneReport, inventoryJs, itemOfRow, knobsJs, objectItems, rulingOf, scenarioAtPreset, summarizeScene, threeItems,
  type Inventory, type MissingArmData, type ObjectInv,
} from '../tools/lib/acgl2-missing-census-lib.ts';

function row(p: Partial<CensusRow>): CensusRow {
  return {
    frame: 0, pass: 'main', type: 'Mesh', name: 'm', chain: ['m'], rootName: 'root', rootType: 'Group', guid: null, wcid: null, player: false, wielded: false,
    material: 'MeshBasicMaterial', materialName: '', program: 'basic', blending: 1, transparent: false, alphaTest: 0, depthWrite: true, layers: 1, cameraLayers: 1,
    renderOrder: 0, triangles: 10, calls: 1, rt: false, instances: 1, acgl2Drew: null, diag: null, batch: null, ...p,
  };
}

function obj(p: Partial<ObjectInv>): ObjectInv {
  return { guid: 1, wcid: 100, name: 'Thing', setupId: 0x02000010, kind: 'item', wielderId: 0, drawn: true, why: 'drawn', hasMesh: true, rootVisible: true, inBatch: false, ...p };
}

function inv(objects: ObjectInv[], p: Partial<Inventory> = {}): Inventory {
  return {
    objects, objectsTotal: objects.length, player: { present: true, drawn: true, visible: true }, scene: [], special: {},
    feed: { tracked: objects.length, held: objects.length, drawn: objects.length, refused: 0, copies: 0, copiesRefused: 0, faults: 0, declined: {} },
    acgl2: { stats: { draws: 50, partsDrawn: 40 }, worldParticles: 5, knobs: { sky: false, skyClouds: false, shadow: false, particles: true, threeOff: false }, worldStats: null, instanceKeys: [], worldKeys: [] }, gfx: null, ...p,
  };
}

function arm(name: string, rows: CensusRow[], iv: Inventory | null, p: Partial<MissingArmData['census']> = {}, knobs: Record<string, unknown> = {}): MissingArmData {
  const spec = MISSING_ARMS.find((a) => a.name === name)!;
  const i2 = iv ? { ...iv, acgl2: iv.acgl2 ? { ...iv.acgl2, knobs: { ...(iv.acgl2.knobs ?? {}), ...knobs } } : null } : null;
  return { arm: name, on: spec.on, threeOff: spec.threeOff, takeover: spec.takeover, census: { ok: true, rows, probeSeen: true, enabledSeen: spec.on, stats: { draws: 50, partsDrawn: 40 }, frames: 1, ...p }, inventory: i2 };
}

const STATIC = row({ rootName: 'landblock_#', name: 'landblock_ground', chain: ['landblock_ground', 'landblock_#'] });
const SKYDOME = row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '', name: '', chain: [''] });
const SHADOW = row({ pass: 'shadow', guid: 7, rootName: 'server_#_Gigas', chain: ['part_0', 'server_#_Gigas'], name: 'part_0' });
const POST = row({ pass: 'other:Mesh', rootName: '', name: '' });
const OBJ = (guid: number): CensusRow => row({ guid, rootName: `server_#_O${guid}`, chain: ['part_0', `server_#_O${guid}`], name: 'part_0' });

/** A full fake scene: statics, a sky dome, a shadow draw, a post draw, three server objects (one drawn by acgl2, two not). */
function scene(over: { threeoffObjects?: ObjectInv[]; residue?: CensusRow[]; probeSeen?: boolean } = {}): Record<string, MissingArmData> {
  const threeRows = [STATIC, SKYDOME, SHADOW, POST, OBJ(7), OBJ(8), OBJ(9)];
  const objs3 = [obj({ guid: 7, wcid: 1, name: 'Gigas', kind: 'creature' }), obj({ guid: 8, wcid: 2, name: 'Sign', kind: 'item' }), obj({ guid: 9, wcid: 3, name: 'Cat', kind: 'creature' })];
  const objsOff = over.threeoffObjects ?? [obj({ guid: 7, drawn: true }), obj({ guid: 8, drawn: false, why: 'part-state' }), obj({ guid: 9, drawn: false, why: 'recolour' })];
  const a: Record<string, MissingArmData> = {};
  a['three'] = arm('three', threeRows, inv(objs3));
  a['acgl2'] = arm('acgl2', over.residue ?? [SKYDOME, POST], inv(objsOff));
  a['threeoff'] = arm('threeoff', [], inv(objsOff), { probeSeen: over.probeSeen ?? true });
  a['acgl2-knobs'] = arm('acgl2-knobs', [], inv(objsOff), {}, { sky: true, shadow: true });
  a['threeoff-knobs'] = arm('threeoff-knobs', [], inv(objsOff), {}, { sky: true, shadow: true });
  a['threeoff-last'] = arm('threeoff-last', [], inv(objsOff));
  return a;
}

describe('page strings', () => {
  it('are backtick-free well-formed expressions', () => {
    for (const js of [knobsJs({ threeOff: true, takeover: true }), knobsJs('restore'), inventoryJs({ itemTypeCreature: 16, descFlagPlayer: 8 })]) {
      expect(js.includes('`')).toBe(false);
      expect(() => new Function(`return ${js}`)).not.toThrow();
    }
  });
  it('the knob task carries the mode it was asked for', () => {
    expect(knobsJs({ threeOff: true, takeover: false })).toContain('"threeOff":true');
    expect(knobsJs('restore')).toContain('"restore"');
  });
  it('the inventory task embeds the shared enum values it was given', () => {
    const js = inventoryJs({ itemTypeCreature: 16, descFlagPlayer: 8 });
    expect(js).toContain('& 8) !== 0');
    expect(js).toContain('& 16) !== 0');
  });
});

describe('scenarioAtPreset', () => {
  it('returns the same scenario at its own preset, and swaps preset and tier rows otherwise', () => {
    const base = { name: 'dungeon-1', preset: 'high', tier: { landscapeDrawDistance: 15, degradeDistance: 100, adaptiveDegrade: true, adaptiveDegradeBias: 1 } };
    expect(scenarioAtPreset(base, 'high')).toBe(base);
    const c = scenarioAtPreset(base, 'classic');
    expect(c.preset).toBe('classic');
    expect(c.tier).toEqual({ landscapeDrawDistance: 5, degradeDistance: 25, adaptiveDegrade: true, adaptiveDegradeBias: -0.5 });
    expect(base.preset).toBe('high');
  });
});

describe('itemOfRow', () => {
  it('files a shadow draw, a post draw, the sky pre-pass and a static in their categories', () => {
    expect(itemOfRow(SHADOW).category).toBe('shadows');
    expect(itemOfRow(POST)).toMatchObject({ category: 'other', sub: 'post-composite' });
    expect(itemOfRow(SKYDOME).category).toBe('sky');
    expect(itemOfRow(STATIC).category).toBe('statics');
    expect(itemOfRow(OBJ(5)).category).toBe('server-objects');
  });
  it('splits overlay labels from overlay markers', () => {
    expect(itemOfRow(row({ rootName: 'pin-label', chain: ['pin-label'] })).category).toBe('nameplates');
    expect(itemOfRow(row({ rootName: 'quest-marker', chain: ['quest-marker'] })).category).toBe('markers');
  });
  it('files a water mirror hook render under water', () => {
    expect(itemOfRow(row({ pass: 'other:dwWaMirror.carrier' }))).toMatchObject({ category: 'water', sub: 'water mirror render' });
  });
});

describe('threeItems / objectItems', () => {
  it('folds rows by key and leaves objects to the inventory join', () => {
    const items = threeItems([STATIC, STATIC, OBJ(1)], 0);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ category: 'statics', count: 2 });
  });
  it('lists drawn roots, batch members and a held item with its holder, and skips an object three did not show', () => {
    const iv = inv([obj({ guid: 1 }), obj({ guid: 2, inBatch: true }), obj({ guid: 3, wielderId: 1, hasMesh: false, rootVisible: false }), obj({ guid: 4, hasMesh: false, rootVisible: false })]);
    const items = objectItems([OBJ(1)], 0, iv);
    expect(items.map((i) => i.key).sort()).toEqual(['guid:1', 'guid:2', 'guid:3', 'player-model'].sort());
    expect(items.find((i) => i.key === 'guid:3')?.sub).toBe('held item');
    expect(items.find((i) => i.key === 'guid:4')).toBeUndefined();
  });
  it('ignores shadow and offscreen-hook rows when deciding what three showed', () => {
    const iv = inv([obj({ guid: 7, hasMesh: false, rootVisible: false })]);
    expect(objectItems([SHADOW], 0, iv).map((i) => i.key)).toEqual(['player-model']);
  });
});

describe('buildSceneReport', () => {
  it('positive control: an object the feed did not draw is absent-unexpected, one it drew is drawn', () => {
    const r = buildSceneReport('s', 'high', scene());
    const byKey = new Map(r.verdicts['server-objects'].map((v) => [v.key, v] as const));
    expect(byKey.get('guid:7')?.status).toBe('drawn');
    expect(byKey.get('guid:8')?.status).toBe('absent-unexpected');
    expect(byKey.get('guid:8')?.reason).toContain('part-state');
    expect(byKey.get('guid:9')?.reason).toContain('recolour');
    expect(byKey.get('guid:8')).toMatchObject({ wcid: 2, label: 'Sign' });
  });
  it('control: with every object drawn, no server object is missing', () => {
    const r = buildSceneReport('s', 'high', scene({ threeoffObjects: [obj({ guid: 7 }), obj({ guid: 8 }), obj({ guid: 9 })] }));
    expect(r.verdicts['server-objects'].every((v) => v.status === 'drawn')).toBe(true);
    expect(summarizeScene(r).find((s) => s.category === 'server-objects')?.unexpected).toBe(0);
  });
  it('a post-chain draw is absent by ruling, and a draw three keeps with acgl2 on is unexpected', () => {
    const r = buildSceneReport('s', 'high', scene());
    expect(r.verdicts['other'][0]).toMatchObject({ sub: 'post-composite', status: 'absent-by-ruling' });
    expect(r.verdicts['other'][0].reason).toContain('section 1-3');
    expect(r.verdicts['sky'][0].status).toBe('absent-unexpected');
    expect(r.verdicts['sky'][0].reason).toContain('declines');
  });
  it('a static three stops drawing with acgl2 on, with acgl2 stats above zero, is drawn', () => {
    const r = buildSceneReport('s', 'high', scene());
    expect(r.verdicts['statics'][0].status).toBe('drawn');
  });
  it('the same static is NOT drawn when acgl2 reports no draws (no evidence is not a pass)', () => {
    const a = scene();
    a['threeoff'] = arm('threeoff', [], inv([obj({ guid: 7 })]), { stats: { draws: 0, partsDrawn: 0 } });
    a['threeoff'].inventory!.acgl2!.stats = { draws: 0, partsDrawn: 0 };
    const r = buildSceneReport('s', 'high', a);
    expect(r.verdicts['statics'][0].status).toBe('absent-unexpected');
  });
  it('shadows are not measurable without a counter (not-verified, never drawn), and drawn when the world reports a shadow count', () => {
    const r = buildSceneReport('s', 'high', scene({ residue: [] }));
    const sh = r.verdicts['shadows'][0];
    expect(sh.status).toBe('not-verified');
    expect(sh.statusKnobs).toBe('not-verified');
    expect(sh.reason).toContain('unmeasurable by this tool');
    expect(sh.reason).not.toContain('declines');
    const a = scene({ residue: [] });
    a['threeoff-knobs'].inventory!.acgl2!.worldStats = { partsDrawn: 40, shadowCasters: 12 };
    const r2 = buildSceneReport('s', 'high', a);
    expect(r2.verdicts['shadows'][0].status).toBe('not-verified');
    expect(r2.verdicts['shadows'][0].statusKnobs).toBe('drawn');
    expect(r2.verdicts['shadows'][0].reasonKnobs).toContain('shadowCasters 12');
  });
  it('a missing arm fails closed: the controls fail and nothing is marked drawn through it', () => {
    const a = scene();
    delete a['acgl2'];
    const r = buildSceneReport('s', 'high', a);
    expect(r.controls.ok).toBe(false);
    expect(r.controls.failures.join(' ')).toContain('arm acgl2 is missing');
    expect(r.verdicts['statics'][0].status).toBe('absent-unexpected');
  });
  it('a self-test draw that was not seen fails the controls', () => {
    const r = buildSceneReport('s', 'high', scene({ probeSeen: false }));
    expect(r.controls.ok).toBe(false);
    expect(r.controls.failures.join(' ')).toContain('self-test');
  });
  it('counts three draws left in a three-off arm (a leak) and a held item behind a refused copy is not drawn', () => {
    const a = scene();
    a['threeoff'] = arm('threeoff', [STATIC], inv([obj({ guid: 7 }), obj({ guid: 3, wielderId: 7 })], { feed: { tracked: 2, held: 2, drawn: 2, refused: 0, copies: 1, copiesRefused: 1, faults: 0, declined: {} } }));
    a['three'].inventory!.objects.push(obj({ guid: 3, wielderId: 7, hasMesh: false, rootVisible: false, name: 'Sword' }));
    const r = buildSceneReport('s', 'high', a);
    expect(r.threeOffDraws.threeoff).toBe(1);
    const held = r.verdicts['server-objects'].find((v) => v.key === 'guid:3');
    expect(held).toMatchObject({ sub: 'held item', status: 'absent-unexpected' });
  });
});

describe('formatting', () => {
  it('rulingOf maps the post chain and water mirror, and leaves shadows and sky without one', () => {
    expect(rulingOf({ category: 'other', sub: 'post-composite', key: 'post-composite' })?.section).toBe('1-3');
    expect(rulingOf({ category: 'water', sub: 'water mirror render', key: 'hook:dwWaMirror.carrier' })?.section).toBe('13');
    expect(rulingOf({ category: 'shadows', sub: 'shadow depth draw', key: 'shadow:static' })).toBeNull();
    expect(rulingOf({ category: 'sky', sub: 'sky pre-pass', key: 'sky-prepass' })).toBeNull();
  });
  it('describeItem names wcid and setup id, examplesOf caps at ten and lists unexpected first', () => {
    expect(describeItem({ wcid: 5, setupId: 0x2000001, label: 'A|B', key: 'k' })).toBe('A/B (wcid 5, setup 0x02000001)');
    const many = Array.from({ length: 14 }, (_, i) => ({ category: 'server-objects' as const, sub: 'item', key: `guid:${i}`, label: `o${i}`, wcid: i, setupId: null, count: 1, status: (i % 2 ? 'absent-by-ruling' : 'absent-unexpected') as 'absent-by-ruling' | 'absent-unexpected', reason: 'r', statusKnobs: 'drawn' as const, reasonKnobs: 'r' }));
    const text = examplesOf(many, 10);
    expect(text.split('; ')).toHaveLength(10);
    expect(text.split('; ')[0]).toContain('[unexpected');
  });
  it('the scene table has a row for every category and the control line', () => {
    const md = formatSceneReport(buildSceneReport('eastham-square', 'high', scene()));
    for (const t of ['statics and landblock objects', 'server objects', 'particles', 'sky layers', 'water', 'world markers', 'nameplates', 'shadows', 'other three-side']) expect(md).toContain(t);
    expect(md).toContain('Controls: ok');
    expect(md).toContain('| three draws |');
    expect(md).toContain('drawn, e.g.');
  });
});

describe('landblock names and the sky gradient', () => {
  const GRAD_MAIN = row({ pass: 'main', material: 'ShaderMaterial', rootName: '', name: '', chain: ['<Mesh>'], renderOrder: -100 });
  const GRAD_PRE = row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '', name: '', chain: ['<Mesh>'], renderOrder: -100 });
  it('files landblock roots as statics whatever the owner rules say, and keeps server roots out of them', () => {
    for (const n of ['bldginst_#_lod2', 'sceneryinst_#', 'staticinst_#_lod1', 'blendmerge', 'roadmerge', 'terrainpool', 'setup_#', 'envcell_#', 'portal_punch']) {
      expect(itemOfRow(row({ rootName: n, chain: [n] })).category, n).toBe('statics');
    }
    expect(itemOfRow(row({ rootName: 'server_#_Chest', guid: 5, chain: ['server_#_Chest'] })).category).toBe('server-objects');
  });
  it('the gradient dome is ONE item whether three drew it in the main scene (acgl2 off) or the sky pre-pass (acgl2 on)', () => {
    expect(itemOfRow(GRAD_MAIN).key).toBe('sky-gradient');
    expect(itemOfRow(GRAD_PRE).key).toBe('sky-gradient');
  });
  it('under threeoff the gradient is unexpected-absent while knobs.sky is off and not verified (never drawn) with the takeover knobs on', () => {
    const a = scene({ residue: [GRAD_PRE] });
    a['three'] = arm('three', [GRAD_MAIN, STATIC, OBJ(7)], inv([obj({ guid: 7, kind: 'creature' })]));
    const r = buildSceneReport('s', 'high', a);
    const g = r.verdicts['sky'].find((v) => v.key === 'sky-gradient')!;
    expect(g.status).toBe('absent-unexpected');
    expect(g.reason).toContain('knobs.sky');
    // The takeover residue arm drew no gradient, but a knob the tool forced on is not evidence and no gradient counter exists: not verified, never drawn.
    expect(g.statusKnobs).toBe('not-verified');
    expect(g.reasonKnobs).toContain('no world skyGradientDrawn counter');
  });
  it('other sky items are drawn when acgl2 reports draws and three drops them with acgl2 on', () => {
    const SKYOBJ = row({ rootName: 'sky_objects', chain: ['sky_objects'] });
    const a = scene({ residue: [] });
    a['three'] = arm('three', [SKYOBJ], inv([]));
    const r = buildSceneReport('s', 'high', a);
    expect(r.verdicts['sky'][0]).toMatchObject({ key: 'sky_objects', status: 'drawn' });
  });
  it('the notes carry the per-category three counts and flag a visible scene child that drew nothing', () => {
    const a = scene();
    a['three'].inventory!.scene = [{ name: 'quest-marker-warmup', type: 'Group', roots: 1, visibleRoots: 1, drawables: 2, visibleDrawables: 2, examples: [] }, { name: 'landblock_#', type: 'Group', roots: 1, visibleRoots: 1, drawables: 1, visibleDrawables: 1, examples: [] }];
    const r = buildSceneReport('s', 'high', a);
    const text = r.notes.join('\n');
    expect(text).toContain('three draws by category');
    expect(text).toContain('quest-marker-warmup x1');
    expect(text).not.toContain('landblock_# x1');
  });
  it('cautions whenever statics are drawn on the aggregate while blocksDrawn + cellsWalked is 0 (dungeon-1)', () => {
    const a = scene();
    a['threeoff'].inventory!.acgl2!.worldStats = { cellsWalked: 0, blocksDrawn: 0, partsDrawn: 40 };
    const r = buildSceneReport('s', 'high', a);
    expect(r.verdicts['statics'][0].status).toBe('drawn');
    expect(r.notes.join('\n')).toContain('blocksDrawn + cellsWalked = 0');
    a['threeoff'].inventory!.acgl2!.worldStats = { cellsWalked: 12, blocksDrawn: 0, partsDrawn: 40 };
    expect(buildSceneReport('s', 'high', a).notes.join('\n')).not.toContain('blocksDrawn + cellsWalked = 0');
  });
});

describe('evidence that is not hollow', () => {
  it('water has no acgl2 counter: terrain draws do not make water drawn', () => {
    const WATER = row({ rootName: 'water_#', chain: ['water_#'], name: 'water' });
    const a = scene({ residue: [] });
    a['three'] = arm('three', [WATER, STATIC], inv([]));
    const r = buildSceneReport('s', 'high', a);
    expect(r.verdicts['water'][0]).toMatchObject({ status: 'not-verified' });
    expect(r.verdicts['water'][0].reason).toContain('no world waterCellsDrawn counter');
    expect(r.verdicts['statics'][0].status).toBe('drawn');
    expect(acgl2Evidence({ category: 'water', key: 'k' }, a['threeoff']).state).toBe('unknown');
  });
  it('particles need acgl2.worldParticles() above 0: 0 is absent-unexpected, a missing accessor is not-verified, 5 is drawn', () => {
    const PART = row({ rootName: 'particles_#', chain: ['particles_#'], name: 'particle_gfx0' });
    const mk = (wp: number | null): SceneReport => {
      const a = scene({ residue: [] });
      a['three'] = arm('three', [PART], inv([]));
      a['threeoff'].inventory!.acgl2!.worldParticles = wp;
      return buildSceneReport('s', 'high', a);
    };
    expect(mk(0).verdicts['particles'][0]).toMatchObject({ status: 'absent-unexpected' });
    expect(mk(0).verdicts['particles'][0].reason).toContain('worldParticles() is 0');
    expect(mk(null).verdicts['particles'][0].status).toBe('not-verified');
    expect(mk(5).verdicts['particles'][0].status).toBe('drawn');
  });
  it('a category with no three item prints not exercised, in the table and the bullets', () => {
    const md = formatSceneReport(buildSceneReport('s', 'high', scene()));
    expect(md).toContain('| water | 0 (not exercised) |');
    expect(md).toContain('- water: not exercised');
  });
  it('the night indicator follows the pinned time of day and the star layer', () => {
    const a = scene();
    a['three'].inventory!.special = { Points: { count: 1, visible: 1, examples: [] } };
    const noon = buildSceneReport('s', 'high', a, 0, 0.5), night = buildSceneReport('s', 'high', a, 0, 0.02);
    expect(noon.night.label).toBe('day');
    expect(night.night).toMatchObject({ label: 'night', starsVisible: 1 });
    expect(formatSceneReport(noon)).toContain('night sky layers are not exercised');
    expect(formatSceneReport(night)).not.toContain('night sky layers are not exercised');
    expect(buildSceneReport('s', 'high', a).night.label).toBe('unknown');
  });
  it('controls fail when objectsTotal differs across arms, and when the repeated three-off arm draws another set', () => {
    const a = scene();
    a['acgl2-knobs'].inventory!.objectsTotal += 1;
    expect(buildSceneReport('s', 'high', a).controls.failures.join(' ')).toContain('objectsTotal differs across arms');
    const b = scene();
    b['threeoff-last'].inventory!.objects = b['threeoff-last'].inventory!.objects.map((o, i) => (i === 0 ? { ...o, drawn: false, why: 'part-state' } : o)); // the fake arms share one array: replace, never mutate
    expect(buildSceneReport('s', 'high', b).controls.failures.join(' ')).toContain('threeoff-last');
    expect(buildSceneReport('s', 'high', scene()).controls.ok).toBe(true);
    // An object that went not-live between the arms is the world moving: a note, not a failure. guid 30 has no three draw row and is in no batch.
    const c = scene();
    const add = (m: Record<string, MissingArmData>, per: Record<string, ObjectInv>): void => {
      for (const n of Object.keys(m)) m[n].inventory = { ...m[n].inventory!, objects: [...m[n].inventory!.objects, per[n] ?? per['*']], objectsTotal: m[n].inventory!.objectsTotal + 1 };
    };
    add(c, { '*': obj({ guid: 30, drawn: true, why: 'drawn' }), threeoff: obj({ guid: 30, drawn: false, why: 'not-live' }) });
    const rc = buildSceneReport('s', 'high', c);
    expect(rc.controls.ok).toBe(true);
    expect(rc.notes.join('\n')).toContain('went live or not-live');
  });
  const withStats = (a: Record<string, MissingArmData>, name: string, stats: Record<string, number>, wp?: number): void => {
    const m = a[name].inventory!;
    a[name].inventory = { ...m, acgl2: { ...m.acgl2!, stats, worldParticles: wp ?? m.acgl2!.worldParticles } };
  };
  it('the repeat arm must match on draws and partsDrawn within 5%: +15% partsDrawn fails (the Eastham Classic warm-up), +3% passes', () => {
    const bad = scene();
    withStats(bad, 'threeoff-last', { draws: 50, partsDrawn: 46 });
    const rb = buildSceneReport('s', 'high', bad);
    expect(rb.controls.ok).toBe(false);
    expect(rb.controls.failures.join(' ')).toContain('partsDrawn 40 vs 46');
    const ok = scene();
    withStats(ok, 'threeoff-last', { draws: 51, partsDrawn: 41 });
    expect(buildSceneReport('s', 'high', ok).controls.ok).toBe(true);
  });
  it('the repeat arm must match on worldParticles exactly, and the per-item evidence must agree', () => {
    const a = scene();
    withStats(a, 'threeoff-last', { draws: 50, partsDrawn: 40 }, 6);
    expect(buildSceneReport('s', 'high', a).controls.failures.join(' ')).toContain('worldParticles 5 vs 6');
    const b = scene();
    withStats(b, 'threeoff-last', { draws: 0, partsDrawn: 0 });
    const f = buildSceneReport('s', 'high', b).controls.failures.join(' ');
    expect(f).toContain('the evidence for');
    expect(f).toContain('draws 50 vs 0');
  });
  it('a not-live flip on an object three showed fails the controls; more than 3 flips on other objects fail too', () => {
    const shown = scene();
    shown['threeoff'].inventory!.objects = shown['threeoff'].inventory!.objects.map((o) => (o.guid === 8 ? { ...o, drawn: false, why: 'not-live' } : o));
    shown['threeoff-last'].inventory!.objects = shown['threeoff-last'].inventory!.objects.map((o) => (o.guid === 8 ? { ...o, drawn: true, why: 'drawn' } : o));
    const rs = buildSceneReport('s', 'high', shown);
    expect(rs.controls.ok).toBe(false);
    expect(rs.controls.failures.join(' ')).toContain('flipped for object(s) three showed');
    const many = scene();
    const ids = [20, 21, 22, 23];
    const mk = (live: boolean): ObjectInv[] => ids.map((g) => obj({ guid: g, drawn: live, why: live ? 'drawn' : 'not-live' }));
    many['threeoff'].inventory = { ...many['threeoff'].inventory!, objects: [...many['threeoff'].inventory!.objects, ...mk(false)], objectsTotal: 7 };
    many['threeoff-last'].inventory = { ...many['threeoff-last'].inventory!, objects: [...many['threeoff-last'].inventory!.objects, ...mk(true)], objectsTotal: 7 };
    for (const n of ['three', 'acgl2', 'acgl2-knobs', 'threeoff-knobs']) many[n].inventory = { ...many[n].inventory!, objectsTotal: 7 };
    expect(buildSceneReport('s', 'high', many).controls.failures.join(' ')).toContain('4 objects went live or not-live');
  });
  it('the three-shown set comes from the draw rows, not the three arm drawn stamp (NEW-D)', () => {
    const flip = (m: Record<string, MissingArmData>, guid: number): void => {
      m['threeoff'].inventory!.objects = m['threeoff'].inventory!.objects.map((o) => (o.guid === guid ? { ...o, drawn: false, why: 'not-live' } : o));
      m['threeoff-last'].inventory!.objects = m['threeoff-last'].inventory!.objects.map((o) => (o.guid === guid ? { ...o, drawn: true, why: 'drawn' } : o));
    };
    // 1: the three arm's drawn stamp for guid 8 is false (a stale prebuild stamp) but three drew it (a row): the flip fails the controls.
    const a = scene();
    a['three'].inventory!.objects = a['three'].inventory!.objects.map((o) => (o.guid === 8 ? { ...o, drawn: false } : o));
    flip(a, 8);
    expect(buildSceneReport('s', 'high', a).controls.failures.join(' ')).toContain('flipped for object(s) three showed');
    // 2: a stale drawn: true stamp with no draw row and no batch is not a three-shown object: the flip is only a counted live change.
    const b = scene();
    const add = (m: Record<string, MissingArmData>, o: ObjectInv): void => { for (const n of Object.keys(m)) m[n].inventory = { ...m[n].inventory!, objects: [...m[n].inventory!.objects, o], objectsTotal: m[n].inventory!.objectsTotal + 1 }; };
    add(b, obj({ guid: 31, drawn: true, why: 'drawn', inBatch: false }));
    flip(b, 31);
    const rb = buildSceneReport('s', 'high', b);
    expect(rb.controls.failures.join(' ')).not.toContain('three showed');
    expect(rb.controls.ok).toBe(true);
  });
  it('the first three-off arm gets extra warm-up frames', () => {
    expect(MISSING_ARMS.find((m) => m.name === 'threeoff')!.warmFactor).toBeGreaterThan(1);
    expect(MISSING_ARMS.find((m) => m.name === 'threeoff-last')!.warmFactor ?? 1).toBe(1);
  });
});

describe('objects held offscreen', () => {
  const STATS = { on: true, unreached: 0, skipped: 3, tested: 60 };
  /** Every arm gets `offObjs` except the three arm, which gets `threeObjs`; `stats` is the offscreen counters of the two three-off arms. */
  const build = (offObjs: ObjectInv[], threeObjs: ObjectInv[] | null, stats: typeof STATS | null = STATS, rows?: CensusRow[]): SceneReport => {
    const a = scene();
    if (threeObjs) a['three'].inventory = { ...a['three'].inventory!, objects: threeObjs, objectsTotal: threeObjs.length };
    if (rows) a['three'] = { ...a['three'], census: { ...a['three'].census, rows } };
    for (const n of ['threeoff', 'threeoff-last', 'acgl2', 'acgl2-knobs', 'threeoff-knobs']) a[n].inventory = { ...a[n].inventory!, objects: offObjs, objectsTotal: offObjs.length, offscreenStats: stats };
    for (const n of ['three']) a[n].inventory = { ...a[n].inventory!, objectsTotal: offObjs.length };
    return buildSceneReport('s', 'high', a);
  };
  const base = (over: Partial<ObjectInv>): ObjectInv[] => [obj({ guid: 7, drawn: false, why: 'not-live', kind: 'creature', ...over }), obj({ guid: 8, drawn: true }), obj({ guid: 9, drawn: true })];
  const three3 = (): ObjectInv[] => [obj({ guid: 7, kind: 'creature' }), obj({ guid: 8 }), obj({ guid: 9 })];
  const v7 = (r: SceneReport) => r.verdicts['server-objects'].find((x) => x.key === 'guid:7')!;
  it('a not-live decline of an offscreen-suppressed root, with no in-frustum unreached suppression in the arm, is offscreen-held', () => {
    const v = v7(build(base({ offscreen: true }), three3()));
    expect(v.status).toBe('offscreen-held');
    expect(v.reason).toContain('outside the frustum');
  });
  it('offscreen plus unreached > 0 in an interior cell stays absent, unexpected; in a land cell the flood cannot have judged it, so it is held', () => {
    const unr = { ...STATS, unreached: 2 };
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), unr)).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: true }), three3(), unr)).status).toBe('absent-unexpected'); // cell unknown: treated as interior
    expect(v7(build(base({ offscreen: true, cell: 0x0020 }), three3(), unr)).status).toBe('offscreen-held');
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), null)).status).toBe('absent-unexpected'); // no counters at all
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), STATS)).status).toBe('offscreen-held');
  });
  it('the same guid carrying the mark on the three arm keeps it unexpected (a root three itself holds is not an excuse)', () => {
    const t = [obj({ guid: 7, kind: 'creature', offscreen: true }), obj({ guid: 8 }), obj({ guid: 9 })];
    expect(v7(build(base({ offscreen: true }), t)).status).toBe('absent-unexpected');
  });
  it('an interior root needs the decision to have run: on and tested above 0 (a decision that tested nothing proves nothing)', () => {
    const dead = { on: true, unreached: 0, skipped: 0, tested: 0 };
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), dead)).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: true }), three3(), dead)).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), { ...STATS, on: false })).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: true, cell: 0x0105 }), three3(), STATS)).status).toBe('offscreen-held');
    expect(v7(build(base({ offscreen: true, cell: 0x0020 }), three3(), dead)).status).toBe('offscreen-held'); // a land cell does not depend on the counters
  });
  it('without the offscreen flag (old data), with another decline reason, or flagged false it stays unexpected', () => {
    expect(v7(build(base({}), three3())).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: true, why: 'part-state' }), three3())).status).toBe('absent-unexpected');
    expect(v7(build(base({ offscreen: false }), three3())).status).toBe('absent-unexpected');
  });
  it('a held item of an offscreen-held holder inherits the status; of an unexpected holder it stays unexpected', () => {
    const held = obj({ guid: 10, kind: 'item', wielderId: 7, drawn: false, why: 'not-live' });
    const off = (mark: boolean): ObjectInv[] => [...base({ offscreen: mark }), held];
    const three = [...three3(), obj({ guid: 10, kind: 'item', wielderId: 7 })];
    const v10 = (r: SceneReport) => r.verdicts['server-objects'].find((x) => x.key === 'guid:10')!;
    const yes = v10(build(off(true), three));
    expect(yes.status).toBe('offscreen-held');
    expect(yes.reason).toContain('holder held offscreen');
    expect(v10(build(off(false), three)).status).toBe('absent-unexpected');
  });
  it('the table has a held offscreen column', () => {
    const md = formatSceneReport(build(base({ offscreen: true }), three3()));
    expect(md).toContain('| held offscreen |');
    expect(md).toContain('[held offscreen:');
  });
  it('the inventory page task reads the offscreen mark, the cell, the decision counters and the own guids', () => {
    const js = inventoryJs({ itemTypeCreature: 16, descFlagPlayer: 8 });
    for (const needle of ['dwOffscreenSuppressed', 'objCellId', 'setOffscreenObjects', 'ownGuids']) expect(js).toContain(needle);
  });
  it('the repeat-arm flip check counts only the LOCAL player (by guid) as three-shown, not every player', () => {
    const mk2 = (guids: number[]): SceneReport => {
      const a = scene();
      const players = [obj({ guid: 40, kind: 'player', drawn: true }), obj({ guid: 41, kind: 'player', drawn: true })];
      for (const n of Object.keys(a)) a[n].inventory = { ...a[n].inventory!, objects: [...a[n].inventory!.objects, ...players], objectsTotal: a[n].inventory!.objectsTotal + 2, player: { present: true, drawn: true, visible: true, guids } };
      a['three'] = { ...a['three'], census: { ...a['three'].census, rows: [...a['three'].census.rows!, row({ player: true, rootName: 'player_+X', chain: ['part_0', 'player_+X'] })] } };
      const flip = (guid: number): void => {
        a['threeoff'].inventory!.objects = a['threeoff'].inventory!.objects.map((o) => (o.guid === guid ? { ...o, drawn: false, why: 'not-live' } : o));
      };
      flip(41);
      return buildSceneReport('s', 'high', a);
    };
    // 41 is the local player: its flip is a flip of an object three showed. 41 not local (40 is): it is an ordinary object.
    expect(mk2([41]).controls.failures.join(' ')).toContain('flipped for object(s) three showed');
    expect(mk2([40]).controls.failures.join(' ')).not.toContain('three showed');
  });
});

describe('saved-run detection (the report script skips stray JSON)', () => {
  it('a saved run is accepted; a probe dump, an empty object, arms that are not an array and a non-object are not', () => {
    const run: SavedRun = { scenario: 's', preset: 'high', arms: [] };
    expect(isSavedRun(run)).toBe(true);
    expect(isSavedRun({ scenario: 'eastham-square', preset: 'high', hooked: { ok: true }, threeoff: {} })).toBe(false);
    expect(isSavedRun({})).toBe(false);
    expect(isSavedRun({ scenario: 's', arms: 'x' })).toBe(false);
    expect(isSavedRun({ arms: [] })).toBe(false);
    expect(isSavedRun(null)).toBe(false);
    expect(isSavedRun([run])).toBe(false);
  });
  it('every committed trimmed run is a saved run', () => {
    const dataDir = new URL('../docs/acgl2-missing-census-data/', import.meta.url);
    for (const f of readdirSync(dataDir).filter((n) => n.endsWith('.json'))) expect(isSavedRun(JSON.parse(readFileSync(new URL(f, dataDir), 'utf8'))), f).toBe(true);
  });
});

describe('the committed trimmed runs', () => {
  const rows = [STATIC, STATIC, SKYDOME, row({ rootName: 'player_+Some Name', chain: ['part', 'player_+Some Name'], player: true, name: 'player_+Some Name' }), OBJ(7)];
  const run = (): SavedRun => ({ scenario: 's', preset: 'high', timeOfDay: 0.5, arms: Object.values(scene()).map((a) => ({ ...a, census: { ...a.census, rows: a.arm === 'three' ? rows : a.census.rows } })) });
  it('trimming folds identical rows and redacts the player name, and the report is unchanged by a trim and expand round trip', () => {
    const t = trimRun(run());
    const three = t.arms.find((a) => a.arm === 'three')!;
    expect(three.census.rows?.length).toBe(4);
    expect(JSON.stringify(t)).not.toContain('Some Name');
    // A persistent player guid never reaches the trimmed copy, and the placeholder is the same wherever it appears.
    const pg = run();
    pg.arms = pg.arms.map((a) => ({ ...a, inventory: a.inventory ? { ...a.inventory, objects: [...a.inventory.objects, obj({ guid: 1342177300, kind: 'player', name: '+Real' })], objectsTotal: a.inventory.objectsTotal + 1, player: { present: true, drawn: true, visible: true, guids: [1342177300] } } : null, census: { ...a.census, rows: [...(a.census.rows ?? []), row({ guid: 1342177300, player: true, rootName: 'player_+Real' })] } }));
    const tp = trimRun(pg), txt = JSON.stringify(tp);
    expect(txt).not.toContain('1342177300');
    const threeArm = tp.arms.find((a) => a.arm === 'three')!;
    const al = threeArm.inventory!.player!.guids![0];
    expect(threeArm.inventory!.objects.some((o) => o.guid === al && o.kind === 'player')).toBe(true);
    expect(threeArm.census.rows!.some((r) => r.guid === al)).toBe(true);
    // A player object's name never reaches an item label or the trimmed copy either.
    const withPlayer = run();
    withPlayer.arms.find((a) => a.arm === 'three')!.inventory!.objects.push(obj({ guid: 99, name: '+Handle', kind: 'player' }));
    withPlayer.arms.find((a) => a.arm === 'three')!.census.rows = [...rows, row({ guid: 99, rootName: 'server_#_+Handle', chain: ['part_0', 'server_#_+Handle'], name: 'part_0' })];
    expect(JSON.stringify(trimRun(withPlayer))).not.toContain('Handle');
    expect(formatSceneReport(reportOfRun(withPlayer))).not.toContain('Handle');
    expect(expandRun(t).arms.find((a) => a.arm === 'three')!.census.rows?.length).toBe(5);
    expect(formatSceneReport(reportOfRun(t))).toBe(formatSceneReport(reportOfRun(run())));
  });
  it('the tables of docs/acgl2-missing-census.md are the output of the committed runs under the current rules', () => {
    const dataDir = new URL('../docs/acgl2-missing-census-data/', import.meta.url);
    const doc = readFileSync(new URL('../docs/acgl2-missing-census.md', import.meta.url), 'utf8');
    const files = readdirSync(dataDir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBe(6);
    for (const f of files) {
      const saved = JSON.parse(readFileSync(new URL(f, dataDir), 'utf8')) as SavedRun;
      const r = reportOfRun(saved);
      expect(r.controls.ok, `${f}: ${r.controls.failures.join('; ')}`).toBe(true);
      expect(doc, f).toContain(formatSceneReport(r));
    }
    expect(doc).not.toMatch(/\/home\/|\\Users\\/);
  });
});

describe('the world counters: water, the sky gradient, env cells and statics', () => {
  const WATER = row({ rootName: 'water_#', chain: ['water_#'], name: 'water' });
  const GRAD_MAIN = row({ pass: 'main', material: 'ShaderMaterial', rootName: '', name: '', chain: ['<Mesh>'], renderOrder: -100 });
  const GRAD_PRE = row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '', name: '', chain: ['<Mesh>'], renderOrder: -100 });
  const setWs = (a: Record<string, MissingArmData>, ws: Record<string, number> | null): void => { for (const k of ['threeoff', 'threeoff-knobs', 'threeoff-last']) a[k].inventory!.acgl2!.worldStats = ws; };

  it('water: waterCellsDrawn above 0 is drawn, 0 is absent-unexpected, a missing key is not-verified', () => {
    const mk = (ws: Record<string, number> | null): SceneReport => {
      const a = scene({ residue: [] });
      a['three'] = arm('three', [WATER, STATIC], inv([]));
      setWs(a, ws);
      return buildSceneReport('s', 'high', a);
    };
    expect(mk({ waterCellsDrawn: 37 }).verdicts['water'][0]).toMatchObject({ status: 'drawn' });
    expect(mk({ waterCellsDrawn: 37 }).verdicts['water'][0].reason).toContain('37 water-typed terrain cells');
    expect(mk({ waterCellsDrawn: 0 }).verdicts['water'][0]).toMatchObject({ status: 'absent-unexpected' });
    expect(mk({ partsDrawn: 40 }).verdicts['water'][0].status).toBe('not-verified');
    expect(mk(null).verdicts['water'][0].status).toBe('not-verified');
  });
  it('water: a dropped Enhanced water effect stays absent-by-ruling whatever the counter says (the expected absence)', () => {
    const MIRROR = row({ rootName: 'water_mirror', chain: ['water_mirror'], name: 'water mirror' });
    const a = scene({ residue: [] });
    a['three'] = arm('three', [MIRROR], inv([]));
    setWs(a, { waterCellsDrawn: 0 });
    const v = buildSceneReport('s', 'high', a).verdicts['water'][0];
    expect(v.status).toBe('absent-by-ruling');
  });
  it('sky gradient: with the knob on, skyGradientDrawn 1 is drawn, 0 is absent-unexpected, a missing key is not-verified; a knob alone is never evidence', () => {
    const mk = (ws: Record<string, number> | null): SceneReport['verdicts']['sky'][number] => {
      const a = scene({ residue: [GRAD_PRE] });
      a['three'] = arm('three', [GRAD_MAIN, STATIC, OBJ(7)], inv([obj({ guid: 7, kind: 'creature' })]));
      for (const k of ['threeoff', 'threeoff-knobs', 'threeoff-last']) a[k] = { ...a[k], inventory: { ...a[k].inventory!, acgl2: { ...a[k].inventory!.acgl2!, knobs: { ...(a[k].inventory!.acgl2!.knobs ?? {}), sky: true }, worldStats: ws } } };
      a['acgl2-knobs'] = { ...a['acgl2-knobs'], census: { ...a['acgl2-knobs'].census, rows: [] } };
      return buildSceneReport('s', 'high', a).verdicts['sky'].find((v) => v.key === 'sky-gradient')!;
    };
    expect(mk({ skyGradientDrawn: 1 }).statusKnobs).toBe('drawn');
    expect(mk({ skyGradientDrawn: 0 }).statusKnobs).toBe('absent-unexpected');
    expect(mk({ skyGradientDrawn: 0 }).reasonKnobs).toContain('skyGradientDrawn 0');
    expect(mk(null).statusKnobs).toBe('not-verified');
  });
  it('acgl2Evidence reads each counter and ignores a non-numeric one', () => {
    const a = scene({ residue: [] });
    const ev = (cat: 'water' | 'sky', key: string, ws: unknown, sky = true): string => {
      a['threeoff'].inventory!.acgl2!.worldStats = ws;
      a['threeoff'].inventory!.acgl2!.knobs = { sky };
      return acgl2Evidence({ category: cat, key }, a['threeoff']).state;
    };
    expect(ev('water', 'k', { waterCellsDrawn: 1 })).toBe('yes');
    expect(ev('water', 'k', { waterCellsDrawn: 0 })).toBe('no');
    expect(ev('water', 'k', { waterCellsDrawn: 'many' })).toBe('unknown');
    expect(ev('sky', 'sky-gradient', { skyGradientDrawn: 1 })).toBe('yes');
    expect(ev('sky', 'sky-gradient', { skyGradientDrawn: 0 })).toBe('no');
    expect(ev('sky', 'sky-gradient', { skyGradientDrawn: 1 }, false)).toBe('no'); // knobs.sky off: nothing draws it whatever a stale counter says
  });
  it('dungeon statics: env cells and statics replace the aggregate-only caution; with none of them the caution stays', () => {
    const a = scene();
    setWs(a, { cellsWalked: 0, blocksDrawn: 0, partsDrawn: 40, envCellsDrawn: 5, envStaticsDrawn: 9 });
    const r = buildSceneReport('s', 'high', a);
    expect(r.verdicts['statics'][0].status).toBe('drawn');
    const text = r.notes.join('\n');
    expect(text).toContain('walked 5 env cells and found 9 statics');
    expect(text).not.toContain('caution: statics are marked drawn on the aggregate');
    setWs(a, { cellsWalked: 0, blocksDrawn: 0, partsDrawn: 40, envCellsDrawn: 0, envStaticsDrawn: 0 });
    expect(buildSceneReport('s', 'high', a).notes.join('\n')).toContain('caution: statics are marked drawn on the aggregate');
  });
});

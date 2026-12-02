/**
 * PERF.inventory-equip-rebuild - when the inventory's paperdoll portrait needs drawing again.
 *
 * ACE sends the player's ObjDescEvent on EVERY wield and unwield, a weapon's included
 * (Creature_Equipment.cs TryEquipObjectWithBroadcasting), and each one redrew the portrait. Owner ruling
 * (2026-12-01): the portrait redraws for a change of the ARMOR or CLOTHING worn (EquipMask HeadWear ..
 * LowerLegArmor, 0x7FFF) and for a look change that is not an equip at all (the barber, Show Helm, a dye or a
 * tailor, a new appearance from the server). Jewelry, the cloak, sigils, weapons, the shield, ammunition and held
 * items never redraw it. Streamed files landing, a context restore and the part-selection blink redraw it as
 * before: those callers bypass this gate.
 */
import { EquipMask } from '@ac/shared';

/** HeadWear (0x1) through LowerLegArmor (0x4000), = 0x7FFF: the slots whose items the portrait shows. */
export const PAPERDOLL_ARMOR_MASK = (EquipMask.LowerLegArmor << 1) - EquipMask.HeadWear;

/** The worn-item fields the gate reads. */
export interface WornItemLike {
  id: number;
  slot: number;
}

/** The look the portrait was last drawn with, or the look an ObjDescEvent brings. */
export interface PaperdollLookState {
  /** Worn armor and clothing (slots in PAPERDOLL_ARMOR_MASK): id and slot, sorted. */
  armorSig: string;
  /** Every other worn item (jewelry, cloak, weapons, ...). */
  otherSig: string;
  /** The ObjDesc content (palettes, texture and part changes), or null when not known. */
  lookKey: string | null;
}

function wornSig(items: readonly WornItemLike[]): string {
  return items.map((e) => `${e.id >>> 0}@${e.slot >>> 0}`).sort().join(',');
}

/** The armor / other split of the worn items. */
export function wornLookSigs(equipped: readonly WornItemLike[]): { armorSig: string; otherSig: string } {
  const armor = equipped.filter((e) => (e.slot & PAPERDOLL_ARMOR_MASK) !== 0);
  const other = equipped.filter((e) => (e.slot & PAPERDOLL_ARMOR_MASK) === 0);
  return { armorSig: wornSig(armor), otherSig: wornSig(other) };
}

/** The ObjDesc content that decides the figure's look; its sequence numbers are left out. */
export interface AppearanceLike {
  basePalette: number;
  subPalettes: ReadonlyArray<{ paletteId: number; offset: number; length: number }>;
  textureChanges: ReadonlyArray<{ partIndex: number; oldTexture: number; newTexture: number }>;
  animPartChanges: ReadonlyArray<{ partIndex: number; partId: number }>;
}

export function appearanceLookKey(a: AppearanceLike): string {
  return JSON.stringify([
    a.basePalette,
    a.subPalettes.map((p) => [p.paletteId, p.offset, p.length]),
    a.textureChanges.map((t) => [t.partIndex, t.oldTexture, t.newTexture]),
    a.animPartChanges.map((p) => [p.partIndex, p.partId]),
  ]);
}

/** What an own ObjDescEvent means for the portrait (paperdollRedrawVerdict). */
export type PaperdollVerdict = 'redraw' | 'skip' | 'unsettled';

/**
 * How long a look change with no worn change waits for the inventory update that may explain it before it is
 * taken for a non-equip look change and redrawn (GameUI.onPlayerObjDescChanged). ACE broadcasts the ObjDescEvent
 * before the wield's own messages (Creature_Equipment.cs TryEquipObjectWithBroadcasting, then Player_Inventory.cs
 * TryEquipObjectWithNetworking), and a wield the client did not predict (a ground wield, a server-side equip)
 * reaches the equipment model only with them, then GameUI on the next frame's inventory sync: normally the same
 * frame or the next. 400 ms covers several frames even at a 4x-throttled frame rate (about 100 ms a frame);
 * the barber or Show Helm redraw lands at most that late.
 */
export const PAPERDOLL_LOOK_SETTLE_MS = 400;

/**
 * What an ObjDescEvent bringing `now` means for the portrait last drawn with `drawn` (null = never drawn or
 * invalidated):
 *  - same ObjDesc content: the figure looks the same (a weapon, a ring, a sigil): skip.
 *  - the worn armor / clothing changed: redraw.
 *  - only other worn items changed (the cloak): skip, by the owner's ruling.
 *  - no worn item changed: unsettled. Either a look change that is not an equip (barber, Show Helm, dye), which
 *    redraws, or an equip whose inventory update has not reached the worn list yet (a cloak or a ring the client
 *    did not predict), which must not. The caller waits for that update (PAPERDOLL_LOOK_SETTLE_MS at most).
 */
export function paperdollRedrawVerdict(drawn: PaperdollLookState | null, now: PaperdollLookState): PaperdollVerdict {
  if (!drawn) return 'redraw';
  if (now.lookKey !== null && drawn.lookKey !== null && now.lookKey === drawn.lookKey) return 'skip';
  if (now.armorSig !== drawn.armorSig) return 'redraw';
  if (now.otherSig !== drawn.otherSig) return 'skip';
  return 'unsettled';
}

/**
 * paperdollRedrawVerdict, plus the state to keep: a skipped event's look is absorbed (the portrait stands for it,
 * by the ruling), so a later non-equip look change is judged against it. Without that, the barber after a cloak
 * went on would read as "only other worn items changed" and be skipped.
 */
export function gatePaperdollRedraw(drawn: PaperdollLookState | null, now: PaperdollLookState): { verdict: PaperdollVerdict; drawn: PaperdollLookState | null } {
  const verdict = paperdollRedrawVerdict(drawn, now);
  if (verdict !== 'skip') return { verdict, drawn };
  return { verdict, drawn: drawn && { armorSig: drawn.armorSig, otherSig: now.otherSig, lookKey: now.lookKey ?? drawn.lookKey } };
}

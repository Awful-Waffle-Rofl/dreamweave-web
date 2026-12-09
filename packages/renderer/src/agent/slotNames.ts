import { EquipMask } from '@ac/shared';

/**
 * The single-bit EquipMask members, in enum order, as the host's inventory() lists a slot: built once. inventory() names the slots
 * of every row on every call (the macro asks several times per decide), and rebuilding `Object.entries(EquipMask)` per row cost
 * about 8.6 us a call, 10-17 ms in the first auto-play tick at 4x CPU throttle. The enum's reverse-mapped entries (a number to its
 * name) carry a string value and are dropped here, as are zero and the composite members (Clothing, All).
 */
const SINGLE_BITS = Object.entries(EquipMask).filter(([, v]) => typeof v === 'number' && v && (v & (v - 1)) === 0) as Array<[string, number]>;

/** The names of the EquipMask slots a mask covers, in enum order, joined with "+" ("" when none; bits that are no member are ignored). */
export function slotNames(mask: number): string {
  let out = '';
  for (const [name, bit] of SINGLE_BITS) if (mask & bit) out += out ? `+${name}` : name;
  return out;
}

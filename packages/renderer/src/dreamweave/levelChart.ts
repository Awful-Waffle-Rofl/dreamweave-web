/**
 * DreamWeave levels run past the dat's level 275: the server extends the portal.dat level chart to its own ceiling
 * (level 1445 with the end-of-retail dat) and levels, prices and shares XP by that chart (ACE
 * ACE.Server/Entity/EnlightenmentXpCurve.cs, Extend and GetSkillCreditsForLevel). This is the same arithmetic on the
 * client's parsed XpTable, so "XP for next level", its meter and the fellowship split read the server's numbers and
 * "Infinity!" appears only at the real ceiling. Change it only together with the server's.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { XpTable } from '@ac/dat-parser/file-types/XpTable.js';
import { isDreamWeave } from './edition.js';

/** EnlightenmentXpCurve.TotalCap: long.MaxValue / 2. */
const TOTAL_CAP = (2n ** 63n - 1n) / 2n;

/** Past the dat's chart the server grants 1 skill credit every this many levels. */
const CREDIT_EVERY = 25;

export interface LevelChart {
  /** Cumulative XP by level. */
  characterLevelXpList: bigint[];
  /** Skill credits granted on reaching each level. */
  characterLevelSkillCreditList: number[];
}

/** portal.dat's XpTable (0x0E000018), with DreamWeave's levels past its last one in the DreamWeave edition. */
export function readXpTable(data: ConstructorParameters<typeof DatReader>[0]): XpTable {
  const table = new XpTable(new DatReader(data));
  if (isDreamWeave()) extendLevelChart(table);
  return table;
}

/** Append the server's levels past the dat's last one to both lists, in place. */
export function extendLevelChart(chart: LevelChart): void {
  const xp = chart.characterLevelXpList;
  const datMax = xp.length - 1;
  if (datMax < 2) return;

  // The growth ratio of the last two steps, kept as an exact fraction. A flat or shrinking tail grows linearly.
  let delta = xp[datMax] - xp[datMax - 1];
  let num = delta;
  let den = xp[datMax - 1] - xp[datMax - 2];
  if (den === 0n || num <= den) { num = 1n; den = 1n; }
  if (delta === 0n) return;

  const credits = chart.characterLevelSkillCreditList;
  let total = xp[datMax];
  for (;;) {
    const next = (delta * num) / den;
    if (next > delta) delta = next;
    if (delta > TOTAL_CAP - total) return;
    total += delta;
    xp.push(total);
    const level = xp.length - 1;
    if (level >= credits.length) credits.push((level - datMax) % CREDIT_EVERY === 0 ? 1 : 0);
  }
}

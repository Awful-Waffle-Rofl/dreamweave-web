/** The seven wcids of the ml-fight replay pack and their ObjDesc rows (shared by bench-creature-walk and cutout-census). */
export const SUBPALETTES: Record<number, [number, number, number][]> = {
  1002840: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]],
  1003650: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]],
  1002842: [[67115279, 72, 128], [67115279, 200, 56]],
  1002843: [[67115387, 72, 128], [67115387, 200, 56]],
  1002845: [[67111922, 96, 19]],
  1002846: [[67116470, 0, 8], [67114021, 8, 4], [67116470, 12, 128], [67116470, 140, 116]],
  1003652: [[67116470, 0, 8], [67114021, 8, 4], [67116470, 12, 128], [67116470, 140, 116]],
};
export const WEENIES: Record<number, { setup: number; mtable: number; stable: number; pe: number; palette: number; scale: number; state: number }> = {
  1002840: { setup: 0x02000a43, mtable: 150995131, stable: 536871034, pe: 872415376, palette: 67113247, scale: 1.1, state: 1032 },
  1003650: { setup: 0x02000a43, mtable: 150995131, stable: 536871034, pe: 872415376, palette: 67113247, scale: 0.77, state: 1032 },
  1002842: { setup: 0x02000a95, mtable: 150995133, stable: 536871035, pe: 872415377, palette: 67113270, scale: 7, state: 1032 },
  1002843: { setup: 0x02000a95, mtable: 150995133, stable: 536871035, pe: 872415377, palette: 67113270, scale: 6, state: 1032 },
  1002845: { setup: 0x020008f9, mtable: 150995096, stable: 536871001, pe: 872415348, palette: 67111919, scale: 1.65, state: 3080 },
  1002846: { setup: 0x02000037, mtable: 150994971, stable: 536870921, pe: 872415260, palette: 67109307, scale: 1.1, state: 1032 },
  1003652: { setup: 0x02000037, mtable: 150994971, stable: 536870921, pe: 872415260, palette: 67109307, scale: 0.77, state: 1032 },
};

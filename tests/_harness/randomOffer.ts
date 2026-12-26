/** Shared builders for the Random offer tests: made-up quests only. */
export interface OfferBytes {
  version?: number; count?: number; flags?: number; recommended?: number; recommendedMax?: number; questId?: string; title?: string;
  levelMin?: number; levelMax?: number; kind?: number; status?: number; rewardFlags?: number; lines?: string[]; extra?: number[];
}
const u16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number): number[] => [...u16(n & 0xffff), ...u16(n >>> 16)];
const str = (s: string): number[] => { const b = [...new TextEncoder().encode(s)]; return [...u16(b.length), ...b]; };

/** One whole kind 9 message (v9 contract layout). */
export function offerBytes(o: OfferBytes = {}): Uint8Array {
  const lines = o.lines ?? ['Sample reward'];
  const block = [
    o.flags ?? 0, ...u16(o.recommended ?? 80), ...u16(o.recommendedMax ?? 0), ...str(o.questId ?? 'SampleQuest'), ...str(o.title ?? 'Sample Quest'),
    ...u16(o.levelMin ?? 60), ...u16(o.levelMax ?? 0), o.kind ?? 1, o.status ?? 1, o.rewardFlags ?? 0, lines.length, ...lines.flatMap(str),
    ...(o.extra ?? []),
  ];
  return Uint8Array.from([...u32(o.version ?? 9), 9, 0, ...u16(o.count ?? 1), ...u32(1795000000), ...u16(block.length), ...block]);
}

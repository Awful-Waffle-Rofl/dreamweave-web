/** Pure: the portal-hop probe's sampler rows and the milestones read from them (tools/acgl2-portal-hop-probe.ts; tests/verify-acgl2-world-ready.ts pins it). */
export interface HopRow { t: number; state: unknown; cover: boolean | null; hidden: boolean | null; armed: boolean | null; ready: { p: boolean; d: number; w: number } | null }

/** Pure: the hop's milestones out of the sampler rows (the self-test pins it). */
export function milestones(rows: readonly HopRow[]): { upAt: number | null; downAt: number | null; armedAt: number | null; readyAt: number | null; heldAfterArmMs: number | null } {
  const upAt = rows.find((r) => r.cover === true)?.t ?? null;
  const downAt = upAt === null ? null : rows.find((r) => r.t > upAt && r.cover === false)?.t ?? null;
  const armedAt = rows.find((r) => r.armed === true)?.t ?? null;
  const readyAt = armedAt === null ? null : rows.find((r) => r.t >= armedAt && r.ready && r.ready.p && r.ready.d === 0 && r.ready.w === 0)?.t ?? null;
  const heldAfterArmMs = armedAt !== null && downAt !== null ? Math.max(0, downAt - armedAt) : null;
  return { upAt, downAt, armedAt, readyAt, heldAfterArmMs };
}

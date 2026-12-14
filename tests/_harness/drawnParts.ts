/** The slice of a scene node `drawnParts` reads (structural, so this helper imports nothing from three). */
interface PartLeaf { visible: boolean; name: string }

/**
 * Append the `part_N` children (visible ones) of every object the feed drew on its last `update` to `out`. The feed used to answer this itself (`drawables`, removed in
 * C1a-0: no production code read it); a test asks `isDrawn` per object it knows instead. `objs` is the world the feed walks, `self` the local player's model root and guid.
 */
export function drawnParts<N extends PartLeaf>(
  feed: { isDrawn(guid: number): boolean },
  objs: Iterable<{ readonly guid: number; readonly mesh?: { readonly children: readonly N[] } | null }>,
  out: N[] = [],
  self?: { readonly guid: number; readonly mesh?: { readonly children: readonly N[] } | null } | null,
): N[] {
  const take = (o: { readonly guid: number; readonly mesh?: { readonly children: readonly N[] } | null }): void => {
    if (!o.mesh || !feed.isDrawn(o.guid)) return;
    for (const c of o.mesh.children) if (c.visible && c.name.startsWith('part_')) out.push(c);
  };
  for (const o of objs) take(o);
  if (self) take(self);
  return out;
}

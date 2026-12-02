import type { BlockData } from "@hatchmark/render/compiler/dashboard-data.js";

type BlockPick = NonNullable<BlockData["pick"]>;

/**
 * Whether a view has rows for a pick, from the pick metadata of its blocks: true when a block that
 * picks the column shows the value or leaves it out with rows (BlockCommon.pick more), false when
 * every such block lacks it, including a block with no rows or only empty categories. undefined
 * when no block of the view picks the column.
 */
export function pickHasRows(
  picks: readonly BlockPick[],
  pick: { id: string; key: string },
): boolean | undefined {
  const own = picks.filter((p) => p.id === pick.id);
  if (own.length === 0) return undefined;
  return own.some(
    (p) => p.keys.includes(pick.key) || p.more?.some((v) => String(v) === pick.key) === true,
  );
}

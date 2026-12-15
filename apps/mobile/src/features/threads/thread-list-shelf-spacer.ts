export const THREAD_LIST_SHELF_SPACER_KEY = "v2-shelf-spacer";

export interface ThreadListV2ShelfSpacerItem {
  readonly type: "v2-shelf-spacer";
  readonly key: typeof THREAD_LIST_SHELF_SPACER_KEY;
}

const SHELF_SPACER_ITEM: ThreadListV2ShelfSpacerItem = {
  type: "v2-shelf-spacer",
  key: THREAD_LIST_SHELF_SPACER_KEY,
};

function isShelfHeaderItem(item: { readonly type: string }): boolean {
  return (
    item.type === "v2-working-shelf" ||
    item.type === "v2-snoozed-shelf" ||
    item.type === "v2-settled-shelf"
  );
}

function isCollapsedActiveHeader(item: { readonly type: string }): boolean {
  return item.type === "v2-active-header" && "expanded" in item && item.expanded === false;
}

/**
 * Places a single anchor spacer right before the first shelf header so shelves sit at the bottom
 * when content is short. A collapsed Active section keeps its shelves right below its header
 * instead of opening a screen-tall gap.
 */
export function insertThreadListShelfSpacer<T extends { readonly type: string }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T | ThreadListV2ShelfSpacerItem> {
  if (items.some(isCollapsedActiveHeader)) return items;
  const firstShelfIndex = items.findIndex(isShelfHeaderItem);
  if (firstShelfIndex < 0) return items;
  return [...items.slice(0, firstShelfIndex), SHELF_SPACER_ITEM, ...items.slice(firstShelfIndex)];
}

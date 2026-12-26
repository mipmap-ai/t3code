import {
  defaultThreadTagColor,
  threadTagKey,
  type ThreadTagColor,
  type ThreadTagColors,
} from "@t3tools/contracts/threadTags";

export type SidebarStatusSection =
  | "pinned"
  | "active"
  | "active-bots"
  | "working"
  | "snoozed"
  | "settled";

export interface TaggableSidebarThread {
  readonly key: string;
  readonly tags?: ReadonlyArray<string> | undefined;
}

export interface SidebarStatusGroup<Thread extends TaggableSidebarThread> {
  readonly section: SidebarStatusSection;
  readonly threads: ReadonlyArray<Thread>;
}

export interface SidebarTagSectionRow<Thread extends TaggableSidebarThread> {
  readonly thread: Thread;
  /** The status section the thread sits in, which sets its row size in Normal mode. */
  readonly section: SidebarStatusSection;
}

export interface SidebarTagSection<Thread extends TaggableSidebarThread> {
  readonly key: string;
  readonly label: string;
  readonly color: ThreadTagColor;
  readonly rows: ReadonlyArray<SidebarTagSectionRow<Thread>>;
}

export interface SidebarTagLayout<Thread extends TaggableSidebarThread> {
  readonly status: ReadonlyArray<SidebarStatusGroup<Thread> & { readonly count: number }>;
  readonly tags: ReadonlyArray<SidebarTagSection<Thread>>;
}

/** Card rows in status sections; Settled and Snoozed rows are one line. */
function statusSectionUsesCards(section: SidebarStatusSection): boolean {
  return (
    section === "pinned" ||
    section === "active" ||
    section === "active-bots" ||
    section === "working"
  );
}

export type SidebarTagRowSize = "card" | "slim";

/** Normal mode keeps the status section's size; Compact makes every row one line until expanded. */
export function tagSectionRowSize(input: {
  readonly mode: "normal" | "compact";
  readonly section: SidebarStatusSection;
  readonly expanded: boolean;
}): SidebarTagRowSize {
  if (input.mode === "compact") return input.expanded ? "card" : "slim";
  return statusSectionUsesCards(input.section) ? "card" : "slim";
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The spelling most threads use; ties go to the first in code point order. */
function sectionLabel(spellings: ReadonlyMap<string, number>): string {
  let best = "";
  let bestCount = 0;
  for (const [spelling, count] of spellings) {
    if (count > bestCount || (count === bestCount && compareCodePoints(spelling, best) < 0)) {
      best = spelling;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Status sections stay as given; tag sections follow, one per tag key across every thread, sorted
 * by key. A thread sits in its status section and in each of its tags' sections, in status order.
 * A tag's color comes from the first registry that names it, so callers order registries by
 * precedence; without one it takes the color hashed from its name.
 */
export function buildSidebarTagLayout<Thread extends TaggableSidebarThread>(input: {
  readonly statusGroups: ReadonlyArray<SidebarStatusGroup<Thread>>;
  readonly colorRegistries: ReadonlyArray<ThreadTagColors>;
}): SidebarTagLayout<Thread> {
  const sections = new Map<
    string,
    { spellings: Map<string, number>; rows: SidebarTagSectionRow<Thread>[] }
  >();
  const placed = new Set<string>();
  for (const group of input.statusGroups) {
    for (const thread of group.threads) {
      if (placed.has(thread.key)) continue;
      placed.add(thread.key);
      const seenKeys = new Set<string>();
      for (const tag of thread.tags ?? []) {
        const key = threadTagKey(tag);
        if (key === "" || seenKeys.has(key)) continue;
        seenKeys.add(key);
        const entry = sections.get(key) ?? { spellings: new Map<string, number>(), rows: [] };
        const spelling = tag.trim();
        entry.spellings.set(spelling, (entry.spellings.get(spelling) ?? 0) + 1);
        entry.rows.push({ thread, section: group.section });
        sections.set(key, entry);
      }
    }
  }
  return {
    status: input.statusGroups.map((group) => ({ ...group, count: group.threads.length })),
    tags: [...sections.entries()]
      .toSorted(([left], [right]) => compareCodePoints(left, right))
      .map(([key, entry]) => ({
        key,
        label: sectionLabel(entry.spellings),
        color:
          input.colorRegistries.find((registry) => Object.hasOwn(registry, key))?.[key] ??
          defaultThreadTagColor(key),
        rows: entry.rows,
      })),
  };
}

/**
 * Registries in color precedence: the local environment's first, then the rest in the order the
 * client lists environments.
 */
export function orderTagColorRegistries<EnvironmentId extends string>(input: {
  readonly localEnvironmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly colorsByEnvironment: ReadonlyMap<EnvironmentId, ThreadTagColors>;
}): ReadonlyArray<ThreadTagColors> {
  const ordered =
    input.localEnvironmentId !== null && input.environmentIds.includes(input.localEnvironmentId)
      ? [
          input.localEnvironmentId,
          ...input.environmentIds.filter((id) => id !== input.localEnvironmentId),
        ]
      : input.environmentIds;
  return ordered.flatMap((id) => {
    const colors = input.colorsByEnvironment.get(id);
    return colors === undefined ? [] : [colors];
  });
}

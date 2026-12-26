import {
  defaultThreadTagColor,
  THREAD_TAG_NAME_MAX_LENGTH,
  threadTagKey,
  type ThreadTagColor,
  type ThreadTagColors,
} from "@t3tools/contracts/threadTags";

export interface MobileTagChipPalette {
  readonly dot: string;
  readonly background: string;
  readonly border: string;
  readonly text: string;
}

export const MOBILE_TAG_CHIP_PALETTES: Readonly<
  Record<"light" | "dark", Readonly<Record<ThreadTagColor, MobileTagChipPalette>>>
> = {
  dark: {
    blue: {
      dot: "#74e4ff",
      background: "rgba(116, 228, 255, 0.14)",
      border: "rgba(116, 228, 255, 0.32)",
      text: "#a8efff",
    },
    violet: {
      dot: "#c4a7ff",
      background: "rgba(196, 167, 255, 0.15)",
      border: "rgba(196, 167, 255, 0.34)",
      text: "#dcc8ff",
    },
    orange: {
      dot: "#ffae89",
      background: "rgba(255, 174, 137, 0.15)",
      border: "rgba(255, 174, 137, 0.34)",
      text: "#ffcdb6",
    },
    mint: {
      dot: "#80d8ae",
      background: "rgba(128, 216, 174, 0.14)",
      border: "rgba(128, 216, 174, 0.32)",
      text: "#b2edd0",
    },
    pink: {
      dot: "#ec92bf",
      background: "rgba(236, 146, 191, 0.15)",
      border: "rgba(236, 146, 191, 0.34)",
      text: "#f6bdd9",
    },
    yellow: {
      dot: "#ffca78",
      background: "rgba(255, 202, 120, 0.15)",
      border: "rgba(255, 202, 120, 0.34)",
      text: "#ffdfa8",
    },
  },
  light: {
    blue: {
      dot: "#006687",
      background: "rgba(0, 102, 135, 0.10)",
      border: "rgba(0, 102, 135, 0.28)",
      text: "#004e68",
    },
    violet: {
      dot: "#6844b6",
      background: "rgba(104, 68, 182, 0.10)",
      border: "rgba(104, 68, 182, 0.28)",
      text: "#4e318f",
    },
    orange: {
      dot: "#9a461f",
      background: "rgba(154, 70, 31, 0.10)",
      border: "rgba(154, 70, 31, 0.28)",
      text: "#7b3617",
    },
    mint: {
      dot: "#187453",
      background: "rgba(24, 116, 83, 0.10)",
      border: "rgba(24, 116, 83, 0.28)",
      text: "#11583f",
    },
    pink: {
      dot: "#a6366d",
      background: "rgba(166, 54, 109, 0.10)",
      border: "rgba(166, 54, 109, 0.28)",
      text: "#822754",
    },
    yellow: {
      dot: "#965a04",
      background: "rgba(150, 90, 4, 0.11)",
      border: "rgba(150, 90, 4, 0.30)",
      text: "#724402",
    },
  },
};

export interface MobileThreadTagEntry {
  readonly key: string;
  readonly label: string;
  readonly color: ThreadTagColor;
  readonly count: number;
}

export function resolveMobileTagColor(
  tagName: string,
  colorRegistries: ReadonlyArray<ThreadTagColors>,
): ThreadTagColor {
  const key = threadTagKey(tagName);
  for (const registry of colorRegistries) {
    const color = registry[key];
    if (color !== undefined) return color;
  }
  return defaultThreadTagColor(tagName);
}

export function collectMobileThreadTags(
  threads: ReadonlyArray<{ readonly tags?: ReadonlyArray<string> | undefined }>,
  colorRegistries: ReadonlyArray<ThreadTagColors>,
): ReadonlyArray<MobileThreadTagEntry> {
  const byKey = new Map<string, { label: string; count: number }>();
  for (const thread of threads) {
    const seenOnThread = new Set<string>();
    for (const rawTag of thread.tags ?? []) {
      const trimmed = rawTag.trim();
      const key = threadTagKey(trimmed);
      if (key.length === 0 || seenOnThread.has(key)) continue;
      seenOnThread.add(key);
      const existing = byKey.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        byKey.set(key, { label: trimmed, count: 1 });
      }
    }
  }
  return [...byKey.entries()]
    .map(([key, entry]) => ({
      key,
      label: entry.label,
      color: resolveMobileTagColor(entry.label, colorRegistries),
      count: entry.count,
    }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

export function normalizeMobileTagInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > THREAD_TAG_NAME_MAX_LENGTH) return null;
  if (/[\p{Cc}]/u.test(trimmed)) return null;
  return trimmed;
}

export function threadHasTag(tags: ReadonlyArray<string> | undefined, tag: string): boolean {
  const key = threadTagKey(tag);
  return (tags ?? []).some((existing) => threadTagKey(existing) === key);
}

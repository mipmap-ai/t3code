import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  defaultThreadTagColor,
  THREAD_TAG_COLORS,
  threadTagKey,
  type ThreadTagColor,
  type ThreadTagColors,
} from "@t3tools/contracts/threadTags";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  type PendingScopedWrite,
  settlePendingScopedWrites,
  withPendingScopedWrites,
} from "../settings/scopedSettings";
import {
  buildSidebarTagLayout,
  orderTagColorRegistries,
  tagSectionRowSize,
  type SidebarStatusSection,
} from "./threadTagSections.logic";

interface Row {
  readonly key: string;
  readonly environmentId: string;
  readonly tags?: ReadonlyArray<string>;
}

const row = (key: string, environmentId: string, tags?: ReadonlyArray<string>): Row =>
  tags === undefined ? { key, environmentId } : { key, environmentId, tags };

describe("buildSidebarTagLayout", () => {
  it("puts tag sections after status sections, keeps each thread in both, and merges environments", () => {
    const working = row("local:w", "local", ["Release"]);
    const active = row("local:a", "local", ["Sidebar", "release"]);
    const remote = row("remote:a", "remote", ["RELEASE"]);
    const settled = row("remote:s", "remote", ["sidebar"]);
    const untagged = row("local:u", "local");

    const layout = buildSidebarTagLayout({
      statusGroups: [
        { section: "active", threads: [active, remote, untagged] },
        { section: "working", threads: [working] },
        { section: "settled", threads: [settled] },
      ],
      colorRegistries: [{ release: "pink" }, { release: "mint", sidebar: "yellow" }],
    });

    expect(layout).toEqual({
      status: [
        { section: "active", threads: [active, remote, untagged], count: 3 },
        { section: "working", threads: [working], count: 1 },
        { section: "settled", threads: [settled], count: 1 },
      ],
      tags: [
        {
          key: "release",
          label: "RELEASE",
          color: "pink",
          rows: [
            { thread: active, section: "active" },
            { thread: remote, section: "active" },
            { thread: working, section: "working" },
          ],
        },
        {
          key: "sidebar",
          label: "Sidebar",
          color: "yellow",
          rows: [
            { thread: active, section: "active" },
            { thread: settled, section: "settled" },
          ],
        },
      ],
    });
  });

  it("has no tag sections when no thread carries a tag", () => {
    const thread = row("local:a", "local", []);
    expect(
      buildSidebarTagLayout({
        statusGroups: [{ section: "active", threads: [thread] }],
        colorRegistries: [],
      }),
    ).toEqual({ status: [{ section: "active", threads: [thread], count: 1 }], tags: [] });
  });

  it("hashes a color for a tag no registry names", () => {
    const thread = row("local:a", "local", ["Perf"]);
    expect(
      buildSidebarTagLayout({
        statusGroups: [{ section: "snoozed", threads: [thread] }],
        colorRegistries: [{ other: "blue" }],
      }).tags,
    ).toEqual([
      {
        key: "perf",
        label: "Perf",
        color: defaultThreadTagColor("perf"),
        rows: [{ thread, section: "snoozed" }],
      },
    ]);
  });
});

describe("orderTagColorRegistries", () => {
  it("puts the local environment first, then the client's environment order", () => {
    const colors = new Map<string, ThreadTagColors>([
      ["a", { x: "blue" }],
      ["b", { x: "pink" }],
      ["c", { x: "mint" }],
    ]);
    expect(
      orderTagColorRegistries({
        localEnvironmentId: "b",
        environmentIds: ["a", "b", "c", "missing"],
        colorsByEnvironment: colors,
      }),
    ).toEqual([{ x: "pink" }, { x: "blue" }, { x: "mint" }]);
    expect(
      orderTagColorRegistries({
        localEnvironmentId: null,
        environmentIds: ["c", "a"],
        colorsByEnvironment: colors,
      }),
    ).toEqual([{ x: "mint" }, { x: "blue" }]);
  });
});

describe("a new tag's color before its environment pushes it back", () => {
  it("colors the section as chosen while saving and until the push, and drops it on failure", () => {
    const local = EnvironmentId.make("local");
    const patch = { threadTagColors: { perf: "mint" as const } };
    const perf = row("local:a", "local", ["Perf"]);
    let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
    let writes: ReadonlyArray<PendingScopedWrite> = [];
    const perfColor = () =>
      buildSidebarTagLayout({
        statusGroups: [{ section: "active", threads: [perf] }],
        colorRegistries: orderTagColorRegistries({
          localEnvironmentId: local,
          environmentIds: [local],
          colorsByEnvironment: new Map([
            [local, withPendingScopedWrites(local, settings, writes).threadTagColors],
          ]),
        }),
      }).tags.map(({ key, color }) => ({ key, color }));
    const settle = (save: object, saved?: ServerSettings) => {
      writes = settlePendingScopedWrites(
        writes,
        { save, environmentId: local },
        () => settings,
        saved,
      );
    };

    const saved = {};
    writes = [...writes, { save: saved, environmentId: local, patch }];
    const inFlight = perfColor();
    settle(saved, applyServerSettingsPatch(settings, patch));
    const savedBeforePush = perfColor();
    settings = applyServerSettingsPatch(settings, patch);
    const pushed = perfColor();

    settings = DEFAULT_SERVER_SETTINGS;
    const failed = {};
    writes = [{ save: failed, environmentId: local, patch }];
    settle(failed);
    const afterFailure = perfColor();

    expect({ inFlight, savedBeforePush, pushed, afterFailure, writes }).toEqual({
      inFlight: [{ key: "perf", color: "mint" }],
      savedBeforePush: [{ key: "perf", color: "mint" }],
      pushed: [{ key: "perf", color: "mint" }],
      afterFailure: [{ key: "perf", color: defaultThreadTagColor("Perf") }],
      writes: [],
    });
  });
});

describe("tagSectionRowSize", () => {
  it("follows the status section in Normal mode and the expansion in Compact mode", () => {
    const sections: ReadonlyArray<SidebarStatusSection> = [
      "pinned",
      "active",
      "working",
      "snoozed",
      "settled",
    ];
    expect(
      sections.flatMap((section) =>
        [false, true].flatMap((expanded) =>
          (["normal", "compact"] as const).map((mode) =>
            tagSectionRowSize({ mode, section, expanded }),
          ),
        ),
      ),
    ).toEqual([
      "card",
      "slim",
      "card",
      "card",
      "card",
      "slim",
      "card",
      "card",
      "card",
      "slim",
      "card",
      "card",
      "slim",
      "slim",
      "slim",
      "card",
      "slim",
      "slim",
      "slim",
      "card",
    ]);
  });
});

// Property test: random sidebars across environments, checked against a direct model of the spec.
function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPELLINGS = [
  "Release",
  "release",
  "RELEASE",
  "Sidebar",
  "sidebar",
  "Perf",
  "perf",
  "UI",
] as const;
const SECTIONS: ReadonlyArray<SidebarStatusSection> = [
  "pinned",
  "active",
  "working",
  "snoozed",
  "settled",
];
const ENVIRONMENTS = ["local", "remote-1", "remote-2"] as const;

function modelLayout(
  groups: ReadonlyArray<{ section: SidebarStatusSection; threads: ReadonlyArray<Row> }>,
  registries: ReadonlyArray<ThreadTagColors>,
) {
  const keys = [
    ...new Set(groups.flatMap((group) => group.threads.flatMap((t) => t.tags ?? []))),
  ].map(threadTagKey);
  const uniqueKeys = [...new Set(keys)].toSorted();
  return uniqueKeys.map((key) => {
    const rows = groups.flatMap((group) =>
      group.threads
        .filter((thread) => (thread.tags ?? []).some((tag) => threadTagKey(tag) === key))
        .map((thread) => ({ thread, section: group.section })),
    );
    const counts = new Map<string, number>();
    for (const { thread } of rows) {
      for (const spelling of new Set(
        (thread.tags ?? []).filter((tag) => threadTagKey(tag) === key).slice(0, 1),
      )) {
        counts.set(spelling, (counts.get(spelling) ?? 0) + 1);
      }
    }
    const top = Math.max(...counts.values());
    const label = [...counts.entries()]
      .filter(([, count]) => count === top)
      .map(([spelling]) => spelling)
      .toSorted()[0];
    const named = registries.filter((registry) => key in registry);
    const color: ThreadTagColor = named[0]?.[key] ?? defaultThreadTagColor(key);
    return { key, label, color, rows };
  });
}

describe("buildSidebarTagLayout property", () => {
  it("matches the model for random multi-environment sidebars", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seededRandom(seed);
      const pick = <T>(items: readonly [T, ...T[]]): T =>
        items[Math.floor(random() * items.length)] ?? items[0];
      let next = 0;
      const groups = SECTIONS.filter(() => random() < 0.8).map((section) => ({
        section,
        threads: Array.from({ length: Math.floor(random() * 5) }, () => {
          next += 1;
          const environmentId = pick(ENVIRONMENTS);
          const tags = [
            ...new Set(Array.from({ length: Math.floor(random() * 3) }, () => pick(SPELLINGS))),
          ];
          // One spelling per key on a thread, as the server keeps it.
          const perKey = tags.filter(
            (tag, index) =>
              tags.findIndex((other) => threadTagKey(other) === threadTagKey(tag)) === index,
          );
          return row(`${environmentId}:${next}`, environmentId, perKey);
        }),
      }));
      const registries: ReadonlyArray<ThreadTagColors> = ENVIRONMENTS.filter(
        () => random() < 0.6,
      ).map(() =>
        Object.fromEntries(
          SPELLINGS.filter(() => random() < 0.3).map((tag) => [
            threadTagKey(tag),
            pick(THREAD_TAG_COLORS),
          ]),
        ),
      );

      const layout = buildSidebarTagLayout({ statusGroups: groups, colorRegistries: registries });

      expect({ seed, layout }).toEqual({
        seed,
        layout: {
          status: groups.map((group) => ({ ...group, count: group.threads.length })),
          tags: modelLayout(groups, registries),
        },
      });
    }
  });
});

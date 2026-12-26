import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { statusMapConnection, type ThreadStatusMap } from "@t3tools/contracts/statusMap";
import { hostedThreadLink, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { AppBar } from "../../components/ui/AppBar";
import { SheetPane } from "../../components/ui/SheetPane";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useThreadRibbonInset } from "../supernova/SupernovaThreadRibbon";
import { useAppActive } from "../../lib/appState";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useOpenThreadLink } from "./useOpenThreadLink";

type Entry = ThreadStatusMap["nodes"][number];
const states = ["you", "move", "held", "done", "snz"] as const;
const colors = {
  you: "bg-warning-foreground",
  move: "bg-primary",
  held: "bg-danger-foreground",
  done: "bg-adaptive-emerald-600-400",
  snz: "bg-foreground-muted",
};
const snapshots = Atom.family((_id: EnvironmentId) =>
  Atom.make<{ map: ThreadStatusMap | null; stale: boolean }>({ map: null, stale: false }),
);
function useEnabled(id: EnvironmentId) {
  const allowed = useAtomValue(serverEnvironment.threadStatusMap.permissionAtom(id));
  const config = useAtomValue(serverEnvironment.configValueAtom(id));
  return allowed && config && statusMapConnection(config.settings);
}
function useLabels() {
  const gt = useGT();
  return {
    you: gt`Needs you`,
    move: gt`Moving`,
    held: gt`Held up`,
    done: gt`Finished`,
    snz: gt`Snoozed`,
  };
}
function Tiles({
  nodes,
  current,
  compact = false,
}: {
  nodes: readonly Entry[];
  current: string;
  compact?: boolean;
}) {
  const limit = compact ? 12 : 48;
  const tiles = nodes.slice(0, limit);
  const here = nodes.find((n) => n.link === current);
  if (here && !tiles.includes(here)) tiles[tiles.length - 1] = here;
  if (!tiles.length) return null;
  const cols = compact ? 6 : 12;
  return (
    <View className={compact ? "w-20 gap-0.5" : "gap-1"}>
      {Array.from({ length: Math.ceil(tiles.length / cols) }, (_, row) => (
        <View key={row} className="flex-row gap-0.5">
          {tiles.slice(row * cols, (row + 1) * cols).map((n) => (
            <View
              key={n.id}
              className={`flex-1 rounded-sm ${compact ? "h-2" : "h-7"} ${colors[n.state]} ${n === here ? "border-2 border-foreground" : "opacity-75"}`}
            />
          ))}
        </View>
      ))}
    </View>
  );
}
export function ThreadStatusShortcut({
  thread,
  onPress,
}: {
  thread: ScopedThreadRef;
  onPress: () => void;
}) {
  const gt = useGT();
  const id = thread.environmentId;
  const enabled = useEnabled(id);
  const top = useBarOverlap() + useThreadRibbonInset();
  const focused = useIsFocused();
  const active = useAppActive();
  const { map, stale } = useAtomValue(snapshots(id));
  const save = useAtomSet(snapshots(id));
  const read = useAtomCommand(serverEnvironment.threadStatusMap, { reportFailure: false });
  const refresh = useEffectEvent((environmentId: EnvironmentId, signal: AbortSignal) =>
    read({ environmentId, input: {} }, { signal }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep one refresh timer for the foreground route and cancel its request when focus moves.
  useEffect(() => {
    if (!enabled || !active || !focused) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function update() {
      const result = await refresh(id, controller.signal);
      if (controller.signal.aborted) return;
      const snapshot = result._tag === "Success" ? result.value : null;
      save((prev) => ({ map: snapshot ?? prev.map, stale: !snapshot }));
      timer = setTimeout(update, snapshot ? 10000 : 30000);
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, enabled, focused, id, save]);
  if (!enabled) return null;
  const nodes = map?.nodes ?? [];
  const count = nodes.filter((n) => n.state === "you").length;
  const status = stale
    ? gt`Status unavailable`
    : !map
      ? gt`Loading…`
      : map.macs.some((m) => !m.reachable || m.partial)
        ? gt`Partial`
        : gt`Needs you` + " · " + count;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open status map` + ", " + status}
      style={{ marginTop: top }}
      onPress={onPress}
      className="min-h-[48px] flex-row items-center justify-between gap-2 border-b border-border bg-header px-4 py-1"
    >
      <Text className="text-sm font-semibold">{gt`All threads`}</Text>
      <Tiles compact nodes={nodes} current={hostedThreadLink(thread)} />
      <Text numberOfLines={1} className="shrink text-xs text-warning-foreground">
        {status} ↗
      </Text>
    </Pressable>
  );
}
export function ThreadStatusInspector({
  thread,
  close,
}: {
  thread: ScopedThreadRef;
  close: () => void;
}) {
  const gt = useGT();
  const labels = useLabels();
  const sheet = use(InspectorSheetContext);
  const open = useOpenThreadLink(thread.environmentId, "screen");
  const enabled = useEnabled(thread.environmentId);
  const { map, stale } = useAtomValue(snapshots(thread.environmentId));
  const [group, setGroup] = useState<"state" | "project" | "mac">("state");
  const [selection, select] = useState<string | null>(null);
  const current = hostedThreadLink(thread);
  const nodes = enabled ? (map?.nodes ?? []) : [];
  const sorted = [...nodes].sort((a, b) =>
    group === "state"
      ? states.indexOf(a.state) - states.indexOf(b.state)
      : a[group].localeCompare(b[group]),
  );
  const selected = nodes.find((n) => n.id === selection);
  const target = selected ? parseThreadLinkHref(selected.link) : null;
  const missing = map?.macs.filter((m) => !m.reachable || m.partial).map((m) => m.name) ?? [];
  const groups = { state: gt`By status`, project: gt`By project`, mac: gt`By Mac` };
  return (
    <SheetPane surface="screen">
      <AppBar
        title={gt`Status map`}
        subtitle={enabled && map ? new Date(map.at).toLocaleTimeString() : undefined}
      />
      <ScreenContent insetHorizontal>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          key={selected?.id ?? "list"}
          contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 48 }}
        >
          {!enabled || !map ? (
            <Text>{!enabled || stale ? gt`Status unavailable` : gt`Loading…`}</Text>
          ) : (
            <>
              {stale ? (
                <Text className="text-warning-foreground">{gt`Last known status`}</Text>
              ) : null}
              {missing.length ? (
                <Text className="text-warning-foreground">{gt`Incomplete data for ${{ machines: missing.join(", ") }}`}</Text>
              ) : null}
              {selected ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    className="min-h-[48px] justify-center"
                    onPress={() => select(null)}
                  >
                    <Text className="text-primary-text">‹ {gt`All threads`}</Text>
                  </Pressable>
                  <Text className="text-xl font-semibold">{selected.title}</Text>
                  <Text className="text-foreground-secondary">
                    {selected.project} · {selected.mac} · {labels[selected.state]}
                  </Text>
                  {[...new Set([selected.line, selected.now, selected.waiting, selected.next])]
                    .filter(Boolean)
                    .map((line) => (
                      <Text key={line}>{line}</Text>
                    ))}
                  {target?.environmentId ? (
                    <Pressable
                      accessibilityRole="button"
                      className="min-h-[48px] items-center justify-center rounded-xl bg-primary"
                      onPress={() => {
                        if (!target.environmentId) return;
                        const ref = {
                          environmentId: target.environmentId,
                          threadId: target.threadId,
                        };
                        const navigate = () => open(ref, selected.title);
                        if (sheet) sheet(navigate);
                        else {
                          close();
                          navigate();
                        }
                      }}
                    >
                      <Text className="font-semibold text-primary-foreground">{gt`Open thread`}</Text>
                    </Pressable>
                  ) : null}
                </>
              ) : nodes.length ? (
                <>
                  <Tiles nodes={sorted} current={current} />
                  <View className="flex-row flex-wrap gap-x-3 gap-y-1">
                    {states.map((k) => {
                      const count = nodes.filter((n) => n.state === k).length;
                      return count ? (
                        <Text key={k} className="text-xs">
                          {count} {labels[k]}
                        </Text>
                      ) : null;
                    })}
                  </View>
                  <View className="flex-row gap-1">
                    {(["state", "project", "mac"] as const).map((k) => (
                      <Pressable
                        key={k}
                        accessibilityRole="button"
                        accessibilityState={{ selected: k === group }}
                        className={`min-h-[48px] flex-1 items-center justify-center rounded-lg ${k === group ? "bg-subtle-strong" : ""}`}
                        onPress={() => setGroup(k)}
                      >
                        <Text
                          className={
                            k === group ? "text-sm font-semibold text-primary-text" : "text-sm"
                          }
                        >
                          {groups[k]}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                  {sorted.map((n) => (
                    <Pressable
                      key={n.id}
                      accessibilityRole="button"
                      onPress={() => select(n.id)}
                      className={`flex-row items-center gap-3 rounded-xl border bg-grouped-card p-3 ${n.link === current ? "border-primary" : "border-border"}`}
                    >
                      <View className={`h-8 w-1 rounded-full ${colors[n.state]}`} />
                      <View className="flex-1 gap-1">
                        <Text className="font-semibold">{n.title}</Text>
                        <Text className="text-xs text-foreground-secondary">
                          {labels[n.state]} · {n.project} · {n.mac}
                        </Text>
                      </View>
                      <Text>›</Text>
                    </Pressable>
                  ))}
                </>
              ) : (
                <Text>{gt`No open threads`}</Text>
              )}
            </>
          )}
        </ScrollView>
      </ScreenContent>
    </SheetPane>
  );
}

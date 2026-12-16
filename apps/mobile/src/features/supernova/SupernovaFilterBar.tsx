import { useGT } from "gt-react-native";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { IconButton } from "../../components/ui/IconButton";
import { useTagWatch } from "../../state/thread-tags";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { MobileThreadTagEntry } from "./mobileThreadTags.logic";
import {
  deriveSupernovaFilterBarLayout,
  type SupernovaFilterCounts,
  type SupernovaThreadFilter,
} from "./supernovaWorkspace.logic";

export function SupernovaFilterBar(props: {
  readonly filter: SupernovaThreadFilter;
  readonly counts: SupernovaFilterCounts;
  readonly onFilterChange: (filter: SupernovaThreadFilter) => void;
  readonly tags: ReadonlyArray<MobileThreadTagEntry>;
  readonly selectedTagKey: string | null;
  readonly onTagChange: (tagKey: string | null) => void;
  readonly sidebarSurface?: boolean;
  readonly gutter?: number;
}) {
  const gt = useGT();
  const watch = useTagWatch(props.selectedTagKey);
  const { themeId, themeAppearance } = useAppearancePreferences();
  const isDark = themeAppearance === "dark";
  const isSupernova = themeId === "supernova";
  const selectedTag = props.tags.find((tag) => tag.key === props.selectedTagKey) ?? null;
  const layout = deriveSupernovaFilterBarLayout({
    filter: props.filter,
    tagCount: props.tags.length,
    selectedTagKey: props.selectedTagKey,
    hasMatchedSelectedTag: selectedTag !== null,
    hasWatch: watch !== null,
    sidebarSurface: props.sidebarSurface,
    gutter: props.gutter,
    platformOS: Platform.OS,
  });

  const activeBarColor = isSupernova
    ? isDark
      ? "#c4a7ff"
      : "#5440bd"
    : isDark
      ? "#8b9cff"
      : "#1b4ed8";
  const needsYouCountColor = isDark ? "#ffca78" : "#965a04";
  const runningCountColor = isDark ? "#74e4ff" : "#006687";
  const borderBottomColor = isDark ? "rgba(168, 184, 237, 0.16)" : "rgba(82, 97, 124, 0.18)";

  const tabs: ReadonlyArray<{
    readonly id: SupernovaThreadFilter;
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly count: number;
    readonly countColor?: string;
  }> = [
    {
      id: "all",
      label: gt`All`,
      accessibilityLabel: gt`Show all threads`,
      count: props.counts.all,
    },
    {
      id: "needs-you",
      label: gt`Needs you`,
      accessibilityLabel: gt`Show threads needing attention`,
      count: props.counts.needsYou,
      countColor: props.counts.needsYou > 0 ? needsYouCountColor : undefined,
    },
    {
      id: "running",
      label: gt`Running`,
      accessibilityLabel: gt`Show running threads`,
      count: props.counts.running,
      countColor: props.counts.running > 0 ? runningCountColor : undefined,
    },
    {
      id: "favorites",
      label: gt`Favorites`,
      accessibilityLabel: gt`Favorites`,
      count: props.counts.favorites,
      countColor: props.counts.favorites > 0 ? needsYouCountColor : undefined,
    },
  ];

  const tagMenu = layout.showTagMenu ? (
    <ListFilterMenu
      label={selectedTag ? `#${selectedTag.label}` : gt`All tags`}
      accessibilityLabel={gt`Filter threads by tag`}
      active={selectedTag !== null}
      actions={[
        {
          id: "__supernova_all_tags__",
          title: gt`All tags`,
          state: selectedTag === null ? "on" : "off",
        },
        ...props.tags.map((tag) => ({
          id: tag.key,
          title: `${tag.label} (${tag.count})`,
          state: tag.key === props.selectedTagKey ? ("on" as const) : ("off" as const),
        })),
      ]}
      onSelect={(id) => {
        props.onTagChange(id === "__supernova_all_tags__" ? null : id);
      }}
    />
  ) : null;

  const resetButton = layout.showResetButton ? (
    <Pressable
      accessibilityLabel={gt`Reset workspace filters`}
      accessibilityRole="button"
      hitSlop={6}
      className="h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70"
      onPress={() => {
        props.onFilterChange("all");
        props.onTagChange(null);
      }}
    >
      <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-secondary" />
    </Pressable>
  ) : null;

  const inlineControls = layout.showInlineControls ? (
    <View className="flex-row items-center gap-2">
      {tagMenu}
      {resetButton}
    </View>
  ) : null;

  return (
    <View className="shrink-0">
      <View
        style={{
          borderBottomWidth: 1,
          borderBottomColor,
          paddingTop: layout.row1PaddingTop,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{
            paddingHorizontal: layout.horizontalPadding,
            gap: 12,
            alignItems: "center",
          }}
        >
          {tabs.map((tab) => {
            const active = props.filter === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityLabel={tab.accessibilityLabel}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                className="relative min-h-[44px] flex-row items-center gap-1 py-2.5"
                onPress={() => props.onFilterChange(tab.id)}
              >
                <Text
                  className={
                    active
                      ? "text-sm font-t3-semibold text-foreground"
                      : "text-sm font-t3-medium text-foreground-muted"
                  }
                >
                  {tab.label}
                </Text>
                <Text
                  className="text-xs font-t3-semibold tabular-nums text-foreground-muted"
                  style={tab.countColor ? { color: tab.countColor } : undefined}
                >
                  {tab.count}
                </Text>
                {active ? (
                  <View
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 0,
                      height: 2,
                      backgroundColor: activeBarColor,
                    }}
                  />
                ) : null}
              </Pressable>
            );
          })}
          {inlineControls}
        </ScrollView>
      </View>
      {layout.showSecondaryTagRow && selectedTag ? (
        <View
          className="flex-row items-center justify-between gap-2 py-1.5"
          style={{
            paddingHorizontal: layout.horizontalPadding,
            borderBottomWidth: 1,
            borderBottomColor,
          }}
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            {tagMenu}
            {layout.showWatchButton && watch ? (
              <IconButton
                icon="eye"
                accessibilityLabel={
                  (watch.watching ? gt`Stop watching` : gt`Watch for changes`) +
                  " #" +
                  selectedTag.label
                }
                variant={watch.watching ? "primary" : "standard"}
                selected={watch.watching}
                disabled={watch.pending}
                onPress={() => void watch.toggle()}
              />
            ) : null}
          </View>
          {resetButton}
        </View>
      ) : null}
    </View>
  );
}

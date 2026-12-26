import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  botRunLiveState,
  botRunStatusLabel,
  botRunShellOf,
  botRunThreadsKey,
  isBotRunProblem,
} from "@t3tools/client-runtime/bot-run-live";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotRun } from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useFocusEffect, useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RowPressable } from "../../../components/ui/RowPressable";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { useNowMinuteMs } from "../../../lib/clock";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { botRunShellsAtom } from "../../../state/bot-fleet";
import { useEnvironments } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { BotHostName } from "./BotFleetVisuals";

export type SettingsBotHistoryParams = {
  readonly environmentId: string;
  readonly botId: string;
};

const PAGE = 50;

/** One installation's run history on its own host, read when opened and paged on request. */
export function BotHistoryScreen(props: StaticScreenProps<SettingsBotHistoryParams>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const environmentId = props.route.params.environmentId as EnvironmentId;
  const botId = props.route.params.botId;
  const { presentationById } = useEnvironments();
  const presentation = presentationById.get(environmentId);
  const hostLabel = presentation?.entry.target.label ?? gt`Unknown environment`;
  const allowed = useAtomValue(serverEnvironment.botCommand.permissionAtom(environmentId));
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const selectDetail = useSelectWorkspaceDetail();
  const [runs, setRuns] = useState<readonly BotRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requested = useRef(false);
  const now = useNowMinuteMs(useIsFocused());
  // History is a snapshot; each run's thread is live, so a started run never stays "Preparing".
  const shells = useAtomValue(
    botRunShellsAtom(
      botRunThreadsKey((runs ?? []).map((run) => ({ environmentId, threadId: run.threadId }))),
    ),
  );

  const load = async (offset: number) => {
    setBusy(true);
    setError(null);
    const result = await command({ environmentId, input: { type: "history", id: botId, offset } });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) setError(String(squashAtomCommandFailure(result)));
      return;
    }
    setRuns((current) =>
      offset > 0 && current ? [...current, ...result.value.runs] : result.value.runs,
    );
  };

  useFocusEffect(() => {
    if (requested.current || !allowed) return;
    requested.current = true;
    void load(0);
  });

  const catalog = useEnvironmentQuery(
    presentation?.connection.phase === "connected"
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
  );
  const bot = catalog.data?.bots?.find((entry) => entry.id === botId)?.name ?? null;

  return (
    <SettingsScreen title={gt`Run history`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={bot ?? undefined}
          trailing={
            <BotHostName
              kind={resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)}
              label={hostLabel}
            />
          }
        >
          {!allowed ? (
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {gt`You do not have permission to view this Bot's runs on ${{ host: hostLabel }}.`}
            </Text>
          ) : error !== null ? (
            <View className="gap-3 px-4 py-4">
              <Text className="text-base text-danger-foreground">{error}</Text>
              <Button
                tone="secondary"
                size="compact"
                label={gt`Try again`}
                disabled={busy}
                onPress={() => void load(runs?.length ?? 0)}
              />
            </View>
          ) : runs === null ? (
            <Text className="px-4 py-4 text-base text-foreground-muted">{gt`Loading runs…`}</Text>
          ) : runs.length === 0 ? (
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {gt`No runs yet on ${{ host: hostLabel }}.`}
            </Text>
          ) : (
            runs.map((run, index) => {
              const state = botRunLiveState(
                run,
                botRunShellOf(shells, { environmentId, threadId: run.threadId }),
              );
              const status = m(botRunStatusLabel(state));
              const when = formatCompactRelativeTime(run.requestedAt, m, now);
              const trigger = run.triggerName ?? gt`Manual`;
              const hint =
                state.phase === "needs_input"
                  ? gt`Open the thread to approve or answer, and the run continues.`
                  : isBotRunProblem(state.phase)
                    ? (state.error ??
                      gt`Open the thread to see what went wrong, then use Run once to try again.`)
                    : null;
              return (
                <RowPressable
                  key={run.messageId}
                  accessibilityRole="button"
                  accessibilityLabel={`${new Date(run.requestedAt).toLocaleString()}, ${status}, ${trigger}`}
                  accessibilityHint={hint ?? undefined}
                  onPress={() => {
                    requestThreadMessageJump(
                      scopedThreadKey(environmentId, run.threadId),
                      run.messageId,
                    );
                    selectDetail({
                      name: "Thread",
                      params: {
                        environmentId: String(environmentId),
                        threadId: String(run.threadId),
                      },
                    });
                  }}
                  className={
                    index === 0
                      ? "bg-grouped-card"
                      : "border-t border-border-subtle bg-grouped-card"
                  }
                >
                  <View className="min-h-14 flex-row items-center gap-3 px-4 py-2.5">
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text textRole="body" className="text-foreground" numberOfLines={1}>
                        {run.assignment.trim().length > 0 ? run.assignment : trigger}
                      </Text>
                      <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                        {[
                          status,
                          when,
                          ...(run.assignment.trim().length > 0 ? [trigger] : []),
                          ...(run.mode === "fresh_session"
                            ? [gt`Replies go to the current session.`]
                            : []),
                        ].join(" · ")}
                      </Text>
                      {hint ? (
                        <Text
                          textRole="footnote"
                          className={
                            state.phase === "needs_input"
                              ? "text-warning-foreground"
                              : "text-danger-foreground"
                          }
                          numberOfLines={3}
                        >
                          {hint}
                        </Text>
                      ) : null}
                    </View>
                    <SymbolView
                      name="chevron.right"
                      size={15}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                      weight="semibold"
                    />
                  </View>
                </RowPressable>
              );
            })
          )}
        </SettingsSection>
        {runs !== null && runs.length > 0 && runs.length % PAGE === 0 ? (
          <Button
            tone="secondary"
            label={gt`Load more`}
            loading={busy}
            disabled={busy}
            onPress={() => void load(runs.length)}
          />
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

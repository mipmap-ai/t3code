import { useAtomValue } from "@effect/atom-react";
import {
  botCloudModeLabels,
  botColor,
  botHostWarning,
  botRunLabels,
  groupBotTasks,
  groupScopedBots,
  needsBotHostUpdate,
  readBotCloudMode,
  readBotSkills,
  type BotSaveTarget,
  type GroupedBot,
  type ScopedBotEntry,
} from "@t3tools/client-runtime/bot-editor";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  BotCommand,
  BotRun,
  EnvironmentId,
  ScheduledTask,
  ThreadId,
  UltraBot,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  BotIcon,
  CloudIcon,
  HistoryIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useProjects, useQuietThreadShell } from "../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQueryList } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { requestTurnBookmarkReveal } from "../../turnBookmarkStore";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export const botDirectoryPermissionsAtom = environmentAtomList(
  "web-bot-directory-permissions",
  serverEnvironment.botCommand.permissionAtom,
);

const botDirectoryTasksAtom = environmentAtomList("web-bot-directory-tasks", (environmentId) =>
  serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

export function BotDirectory({
  renderTrigger,
  onEditBot,
  onAddTrigger,
}: {
  readonly renderTrigger: (
    environmentId: EnvironmentId,
    task: ScheduledTask,
    owner: UltraBot,
    timeZone: string | undefined,
  ) => ReactNode;
  readonly onEditBot: (
    environmentId: EnvironmentId,
    bot: UltraBot,
    triggers: ReadonlyArray<ScheduledTask>,
    targets: ReadonlyArray<BotSaveTarget>,
  ) => void;
  readonly onAddTrigger: (environmentId: EnvironmentId, bot: UltraBot) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const {
    scope,
    environments,
    connectedEnvironments,
    environment: primaryEnvironment,
  } = useSettingsScope();
  const connectedIds = connectedEnvironments.map((entry) => entry.environmentId);
  const idsKey = environmentIdsKey(connectedIds);
  const taskAtoms = connectedIds.map((environmentId) =>
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const taskQueries = useEnvironmentQueryList(botDirectoryTasksAtom(idsKey), taskAtoms, messages);
  const permissions = useAtomValue(botDirectoryPermissionsAtom(idsKey));
  const allProjects = useProjects();

  if (scope.kind === "unavailable" || environments.length === 0) return null;

  if (connectedEnvironments.length === 0) {
    const label = environments.map((entry) => entry.label).join(", ");
    return (
      <SettingsGroup>
        <SettingsRow
          title={gt`Environment disconnected`}
          description={gt`Reconnect ${{ label }} to view its Bots.`}
        />
      </SettingsGroup>
    );
  }

  let hasLoaded = false;
  const loadErrors: Array<{
    readonly label: string;
    readonly error: string;
    readonly refresh: () => void;
  }> = [];
  const entries: ScopedBotEntry<EnvironmentPresentation>[] = [];
  for (let index = 0; index < connectedEnvironments.length; index += 1) {
    const environment = connectedEnvironments[index]!;
    const query = taskQueries[index];
    if (!query) continue;
    if (query.error) {
      loadErrors.push({
        label: environment.label,
        error: query.error,
        refresh: query.refresh,
      });
      continue;
    }
    const { data } = query;
    if (!data) continue;
    hasLoaded = true;
    const { triggers } = groupBotTasks(data.tasks);
    const allowed = permissions[index] === true;
    for (const bot of data.bots ?? []) {
      if (!matchesScheduledTaskScope(scope, environment.environmentId, bot.projectId)) continue;
      entries.push({
        environmentId: environment.environmentId,
        environment,
        bot,
        triggers: triggers.get(bot.id) ?? [],
        timeZone: data.timeZone,
        allowed,
      });
    }
  }

  const allOutdated = connectedEnvironments.every((entry) =>
    needsBotHostUpdate(entry.serverConfig?.environment.databaseMigration),
  );
  const anyOutdated = connectedEnvironments.some((entry) =>
    needsBotHostUpdate(entry.serverConfig?.environment.databaseMigration),
  );

  const retryLoadErrors = () => {
    for (const entry of loadErrors) entry.refresh();
  };

  if (!hasLoaded) {
    return (
      <SettingsGroup>
        {loadErrors.length > 0 ? (
          <SettingsRow
            role="alert"
            title={gt`Could not load Bots`}
            description={loadErrors.map((entry) => entry.error).join(" · ")}
            control={
              <Button size="xs" variant="outline" onClick={retryLoadErrors}>
                <T>Try again</T>
              </Button>
            }
          />
        ) : (
          <SettingsRow role="status" title={gt`Loading Bots…`} />
        )}
      </SettingsGroup>
    );
  }

  const grouped = groupScopedBots(entries, primaryEnvironment?.environmentId);
  const projectLabelFor = (environmentId: EnvironmentId, projectId: UltraBot["projectId"]) => {
    const project = allProjects.find(
      (entry) => entry.environmentId === environmentId && entry.id === projectId,
    );
    if (!project) return undefined;
    return project.isScratch ? gt`No project` : project.title;
  };
  const disconnectedLabels = environments
    .filter((entry) => !(entry.connection.phase === "connected" && entry.serverConfig !== null))
    .map((entry) => entry.label);

  return (
    <SettingsGroup>
      {anyOutdated ? (
        <div className="px-4 py-3">
          <Alert variant="warning" size="compact">
            <AlertDescription>{messages(botHostWarning)}</AlertDescription>
          </Alert>
        </div>
      ) : null}
      {loadErrors.length > 0 ? (
        <SettingsRow
          role="alert"
          title={gt`Could not load Bots`}
          description={loadErrors.map((entry) => `${entry.label}: ${entry.error}`).join(" · ")}
          control={
            <Button size="xs" variant="outline" onClick={retryLoadErrors}>
              <T>Try again</T>
            </Button>
          }
        />
      ) : null}
      {!allOutdated && grouped.length === 0 && loadErrors.length === 0 ? (
        <div className="px-4 py-4 text-sm text-muted-foreground">
          <T>
            No Bots yet. Create a Bot with standing instructions, run it on demand from the
            composer, or attach triggers to wake it automatically.
          </T>
        </div>
      ) : null}
      {grouped.map((group) => {
        const allTriggers = group.entries.flatMap((entry) =>
          entry.triggers.map((task) => ({
            environmentId: entry.environmentId,
            bot: entry.bot,
            task,
            timeZone: entry.timeZone,
          })),
        );
        const permittedTargets: BotSaveTarget[] = group.entries
          .filter((entry) => entry.allowed)
          .map((entry) => ({ environmentId: entry.environmentId, bot: entry.bot }));
        return (
          <div key={group.key} className="min-w-0">
            <BotRow
              group={group}
              totalEnvironments={connectedEnvironments.length}
              projectLabel={projectLabelFor(
                group.representative.environmentId,
                group.representative.bot.projectId,
              )}
              triggerCount={allTriggers.length}
              onEdit={() =>
                onEditBot(
                  group.representative.environmentId,
                  group.representative.bot,
                  group.representative.triggers,
                  permittedTargets,
                )
              }
              onAddTrigger={() =>
                onAddTrigger(group.representative.environmentId, group.representative.bot)
              }
            />
            {allTriggers.length > 0 ? (
              <div
                className="ms-5 divide-y divide-border/50 border-s-2"
                style={{ borderColor: botColor(group.representative.bot.id) }}
              >
                {allTriggers.map(({ environmentId, bot, task, timeZone }) => (
                  <div key={`${environmentId}:${task.id}`}>
                    {renderTrigger(environmentId, task, bot, timeZone)}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
      {disconnectedLabels.length > 0 ? (
        <p className="truncate px-3 py-2.5 text-xs text-muted-foreground sm:px-4" role="status">
          {gt`Reconnect ${{ label: disconnectedLabels.join(", ") }} to view its Bots.`}
        </p>
      ) : null}
    </SettingsGroup>
  );
}

type ScopedBotRun = BotRun & { readonly environmentId: EnvironmentId };

function BotRow({
  group,
  totalEnvironments,
  projectLabel,
  triggerCount,
  onEdit,
  onAddTrigger,
}: {
  readonly group: GroupedBot<EnvironmentPresentation>;
  readonly totalEnvironments: number;
  readonly projectLabel: string | undefined;
  readonly triggerCount: number;
  readonly onEdit: () => void;
  readonly onAddTrigger: () => void;
}) {
  const { representative, entries } = group;
  const { bot, environmentId } = representative;
  const permittedEntries = entries.filter((entry) => entry.allowed);
  const allowed = permittedEntries.length > 0;
  const enabledCount = entries.filter((entry) => entry.bot.enabled).length;
  const allEnabled = enabledCount === entries.length;
  const allPaused = enabledCount === 0;
  const gt = useGT();
  const messages = useMessages();
  const command = useAtomCommand(serverEnvironment.botCommand);
  const [assignment, setAssignment] = useState("");
  const [runs, setRuns] = useState<readonly ScopedBotRun[] | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const skills = readBotSkills(bot);
  const cloudMode = readBotCloudMode(bot);

  const reportError = (result: { readonly _tag: "Failure"; readonly cause: unknown }) => {
    if (!isAtomCommandInterrupted(result as never))
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: String(squashAtomCommandFailure(result as never)),
        }),
      );
  };

  const act = async (input: BotCommand) => {
    setBusy(true);
    if (input.type === "setEnabled" || input.type === "delete") {
      const results = await Promise.all(
        permittedEntries.map((entry) =>
          command({
            environmentId: entry.environmentId,
            input: { ...input, id: entry.bot.id },
          }),
        ),
      );
      setBusy(false);
      for (const result of results) {
        if (result._tag === "Failure") {
          reportError(result);
          break;
        }
      }
      return;
    }
    if (input.type === "history") {
      const targets = input.offset ? [representative] : entries;
      const results = await Promise.all(
        targets.map(async (entry) => ({
          environmentId: entry.environmentId,
          result: await command({
            environmentId: entry.environmentId,
            input: { ...input, id: entry.bot.id },
          }),
        })),
      );
      setBusy(false);
      const nextRuns: ScopedBotRun[] = [];
      let failed = false;
      for (const { environmentId: targetId, result } of results) {
        if (result._tag === "Failure") {
          if (!failed) {
            failed = true;
            reportError(result);
          }
          continue;
        }
        for (const run of result.value.runs) {
          nextRuns.push({ ...run, environmentId: targetId });
        }
      }
      nextRuns.sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
      setRuns(input.offset && runs ? [...runs, ...nextRuns] : nextRuns);
      return;
    }
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      reportError(result);
      return;
    }
    if (input.type === "run") {
      setAssignment("");
      setHistoryOpen(true);
      await act({ type: "history", id: bot.id, offset: 0 });
    }
  };

  const toggleHistory = () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next && runs === null) {
      void act({ type: "history", id: bot.id, offset: 0 });
    }
  };

  const triggerSummary =
    triggerCount > 0
      ? gt`${plural(
          { count: triggerCount },
          {
            one: part`${{ count: triggerCount }} trigger`,
            other: part`${{ count: triggerCount }} triggers`,
          },
        )}`
      : gt`On demand only`;

  const environmentSubset =
    totalEnvironments > 1 && entries.length < totalEnvironments
      ? entries.map((entry) => entry.environment.label).join(", ")
      : undefined;

  const metaLine = [projectLabel, bot.modelSelection.model, triggerSummary, environmentSubset]
    .filter(Boolean)
    .join(" · ");

  const statusLabel = allEnabled
    ? gt`Enabled`
    : allPaused
      ? gt`Paused`
      : `${enabledCount}/${entries.length} ${gt`Enabled`}`;

  return (
    <div className="min-w-0 space-y-2.5 px-4 py-3.5 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="flex size-9 shrink-0 items-center justify-center rounded-xl text-white"
            style={{ backgroundColor: botColor(bot.id) }}
          >
            <BotIcon className="size-5" />
          </span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="break-words font-semibold text-foreground">{bot.name}</p>
              <Badge variant={allEnabled ? "success" : "outline"}>{statusLabel}</Badge>
              {cloudMode ? (
                <Badge variant="info">
                  <CloudIcon className="size-3" />
                  {messages(botCloudModeLabels[cloudMode])}
                </Badge>
              ) : null}
            </div>
            <p className="truncate text-xs text-muted-foreground">{metaLine}</p>
          </div>
        </div>
      </div>

      {skills.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {skills.map((skill) => (
            <Badge key={skill} variant="secondary">
              <BookOpenIcon className="size-3" />
              {skill}
            </Badge>
          ))}
        </div>
      ) : null}

      <fieldset className="min-w-0 space-y-3" disabled={busy || !allowed}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="xs" variant="outline" onClick={onEdit}>
            <PencilIcon className="size-3" />
            <T>Edit</T>
          </Button>
          <Button size="xs" variant="outline" onClick={onAddTrigger}>
            <PlusIcon className="size-3" />
            <T>Add trigger</T>
          </Button>
          <Button
            size="xs"
            variant={runOpen ? "secondary" : "outline"}
            onClick={() => setRunOpen((open) => !open)}
          >
            <PlayIcon className="size-3" />
            <T>Run now</T>
          </Button>
          <Button size="xs" variant={historyOpen ? "secondary" : "outline"} onClick={toggleHistory}>
            <HistoryIcon className="size-3" />
            <T>History</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void act({ type: "setEnabled", id: bot.id, enabled: !allEnabled })}
          >
            {allEnabled ? gt`Pause` : gt`Enable`}
          </Button>
          <Button
            size="xs"
            variant={confirm ? "destructive" : "ghost"}
            onClick={() => (confirm ? void act({ type: "delete", id: bot.id }) : setConfirm(true))}
          >
            {confirm ? gt`Remove Bot and triggers` : gt`Remove`}
          </Button>
          {confirm ? (
            <Button size="xs" variant="outline" onClick={() => setConfirm(false)}>
              <T>Cancel</T>
            </Button>
          ) : null}
        </div>

        {runOpen ? (
          <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
            <Textarea
              value={assignment}
              placeholder={gt`Optional assignment and context`}
              onChange={(e) => setAssignment(e.target.value)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="xs" onClick={() => void act({ type: "run", id: bot.id, assignment })}>
                <PlayIcon className="size-3" />
                <T>Run Bot</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setRunOpen(false)}>
                <T>Close</T>
              </Button>
            </div>
          </div>
        ) : null}

        {historyOpen ? (
          <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                <T>Run history</T>
              </p>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void act({ type: "history", id: bot.id, offset: 0 })}
              >
                <T>Refresh</T>
              </Button>
            </div>
            {runs === null ? (
              <p className="text-xs text-muted-foreground" role="status">
                <T>Loading run history…</T>
              </p>
            ) : runs.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No runs yet.</T>
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {runs.map((run) => (
                  <div
                    className="space-y-1 py-2 text-xs first:pt-0 last:pb-0"
                    key={`${run.environmentId}:${run.messageId}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-muted-foreground">
                        {new Date(run.requestedAt).toLocaleString()} ·{" "}
                        {run.triggerName ?? gt`Manual`} ·{" "}
                        {run.timedOut
                          ? gt`Timed out`
                          : run.status
                            ? messages(botRunLabels[run.status])
                            : gt`Unavailable`}
                      </p>
                      <ScheduledTaskThreadLink
                        environmentId={run.environmentId}
                        threadId={run.threadId}
                        messageId={run.messageId}
                      />
                    </div>
                    {run.assignment ? (
                      <p className="line-clamp-3 break-words text-foreground">{run.assignment}</p>
                    ) : null}
                    {run.mode === "fresh_session" ? (
                      <p className="text-muted-foreground">
                        <T>Replies go to the current session.</T>
                      </p>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
            {runs && runs.length > 0 && runs.length % 50 === 0 ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void act({ type: "history", id: bot.id, offset: runs.length })}
              >
                <T>Load more</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </fieldset>
    </div>
  );
}

export function ScheduledTaskThreadLink({
  messageId,
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId?: BotRun["messageId"];
}) {
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, threadId);
  const title = useQuietThreadShell(ref)?.title.trim();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(ref)}
      onClick={() => {
        if (messageId)
          requestTurnBookmarkReveal({ threadKey: scopedThreadKey(ref), messageId, source: "bot" });
      }}
      className="max-w-64 truncate underline underline-offset-2 hover:text-foreground"
    >
      {title || gt`Open thread`}
    </Link>
  );
}

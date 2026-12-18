import { useAtomValue } from "@effect/atom-react";
import {
  botCloudModeLabels,
  botColor,
  botHostWarning,
  botRunLabels,
  groupBotTasks,
  needsBotHostUpdate,
  readBotCloudMode,
  readBotSkills,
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
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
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
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function BotDirectory({
  environment,
  renderTrigger,
  onNewBot,
  onEditBot,
  onAddTrigger,
}: {
  readonly environment: EnvironmentPresentation;
  readonly renderTrigger: (
    task: ScheduledTask,
    owner: UltraBot,
    timeZone: string | undefined,
  ) => ReactNode;
  readonly onNewBot: () => void;
  readonly onEditBot: (bot: UltraBot, triggers: ReadonlyArray<ScheduledTask>) => void;
  readonly onAddTrigger: (bot: UltraBot) => void;
}) {
  const { environmentId } = environment;
  const gt = useGT();
  const messages = useMessages();
  const outdated = needsBotHostUpdate(environment.serverConfig?.environment.databaseMigration);
  const { scope } = useSettingsScope();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    messages,
  );
  const allowed = useAtomValue(serverEnvironment.botCommand.permissionAtom(environmentId));
  const allProjects = useProjects();
  if (!data || error) {
    return (
      <SettingsSection title={gt`Bots` + " · " + environment.label}>
        {error ? (
          <SettingsRow
            role="alert"
            title={gt`Could not load Bots`}
            description={error}
            control={
              <Button size="xs" variant="outline" onClick={() => refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        ) : (
          <SettingsRow role="status" title={gt`Loading Bots…`} />
        )}
      </SettingsSection>
    );
  }
  const { triggers } = groupBotTasks(data.tasks);
  const visibleBots = (data.bots ?? []).filter((bot) =>
    matchesScheduledTaskScope(scope, environmentId, bot.projectId),
  );
  const projectLabelFor = (projectId: UltraBot["projectId"]) => {
    const project = allProjects.find(
      (entry) => entry.environmentId === environmentId && entry.id === projectId,
    );
    if (!project) return undefined;
    return project.isScratch ? gt`No project` : project.title;
  };
  return (
    <SettingsSection
      title={gt`Bots` + " · " + environment.label}
      headerAction={
        <Button size="xs" variant="default" disabled={!allowed || outdated} onClick={onNewBot}>
          <PlusIcon className="size-3" />
          <T>New Bot</T>
        </Button>
      }
    >
      {outdated ? (
        <div className="px-4 py-3">
          <Alert variant="warning" size="compact">
            <AlertDescription>{messages(botHostWarning)}</AlertDescription>
          </Alert>
        </div>
      ) : null}
      {!outdated && visibleBots.length === 0 ? (
        <div className="px-4 py-4 text-sm text-muted-foreground">
          <T>
            No Bots yet. Create a Bot with standing instructions, run it on demand from the
            composer, or attach triggers to wake it automatically.
          </T>
        </div>
      ) : null}
      {visibleBots.map((bot) => {
        const botTriggers = triggers.get(bot.id) ?? [];
        return (
          <div key={bot.id} className="min-w-0">
            <BotRow
              bot={bot}
              environmentId={environmentId}
              projectLabel={projectLabelFor(bot.projectId)}
              triggerCount={botTriggers.length}
              allowed={allowed}
              onEdit={() => onEditBot(bot, botTriggers)}
              onAddTrigger={() => onAddTrigger(bot)}
            />
            {botTriggers.length > 0 ? (
              <div
                className="ms-5 divide-y divide-border/50 border-s-2"
                style={{ borderColor: botColor(bot.id) }}
              >
                {botTriggers.map((task) => renderTrigger(task, bot, data.timeZone))}
              </div>
            ) : null}
          </div>
        );
      })}
    </SettingsSection>
  );
}

function BotRow({
  environmentId,
  bot,
  projectLabel,
  triggerCount,
  allowed,
  onEdit,
  onAddTrigger,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly projectLabel: string | undefined;
  readonly triggerCount: number;
  readonly allowed: boolean;
  readonly onEdit: () => void;
  readonly onAddTrigger: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const command = useAtomCommand(serverEnvironment.botCommand);
  const [assignment, setAssignment] = useState("");
  const [runs, setRuns] = useState<readonly BotRun[] | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const skills = readBotSkills(bot);
  const cloudMode = readBotCloudMode(bot);

  const act = async (input: BotCommand) => {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Bots`,
            description: String(squashAtomCommandFailure(result)),
          }),
        );
      return;
    }
    if (input.type === "history") {
      setRuns(input.offset && runs ? [...runs, ...result.value.runs] : result.value.runs);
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

  const metaLine = [projectLabel, bot.modelSelection.model, triggerSummary]
    .filter(Boolean)
    .join(" · ");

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
              <Badge variant={bot.enabled ? "success" : "outline"}>
                {bot.enabled ? gt`Enabled` : gt`Paused`}
              </Badge>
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
            onClick={() => void act({ type: "setEnabled", id: bot.id, enabled: !bot.enabled })}
          >
            {bot.enabled ? gt`Pause` : gt`Enable`}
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
                  <div className="space-y-1 py-2 text-xs first:pt-0 last:pb-0" key={run.messageId}>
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
                        environmentId={environmentId}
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

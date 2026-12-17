import { botRunLabels } from "@t3tools/client-runtime/bot-editor";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { PlusIcon } from "lucide-react";
import { useGT, useMessages, T } from "gt-react";
import type { BotCommand, BotRun, UltraBot, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useQuietThreadShell } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { requestTurnBookmarkReveal } from "../../turnBookmarkStore";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { matchesScheduledTaskScope, type DraftState } from "./scheduledTasksSettings.logic";
import { SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function BotDirectory({
  environment,
  edit,
}: {
  environment: EnvironmentPresentation;
  edit: (draft: Partial<DraftState>) => void;
}) {
  const { environmentId } = environment;
  const gt = useGT();
  const { scope } = useSettingsScope();
  const data = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    useMessages(),
  ).data;
  const allowed = useAtomValue(serverEnvironment.botCommand.permissionAtom(environmentId));
  if (!data) return null;
  return (
    <SettingsSection
      title={gt`Bots` + " · " + environment.label}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!allowed}
          onClick={() =>
            edit({ bot: null, workspaceMode: "root", runtimeMode: "approval-required" })
          }
        >
          <PlusIcon className="size-3" />
          <T>New Bot</T>
        </Button>
      }
    >
      {data.bots
        ?.filter((bot) => matchesScheduledTaskScope(scope, environmentId, bot.projectId))
        .map((bot) => (
          <BotRow
            key={bot.id}
            bot={bot}
            environmentId={environmentId}
            allowed={allowed}
            edit={edit}
          />
        ))}
    </SettingsSection>
  );
}

function BotRow({
  environmentId,
  bot,
  allowed,
  edit,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  allowed: boolean;
  edit: (draft: Partial<DraftState>) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const command = useAtomCommand(serverEnvironment.botCommand);
  const [assignment, setAssignment] = useState("");
  const [runs, setRuns] = useState<readonly BotRun[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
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
    if (input.type === "history")
      setRuns(input.offset ? [...runs, ...result.value.runs] : result.value.runs);
    if (input.type === "run") {
      setAssignment("");
      await act({ type: "history", id: bot.id, offset: 0 });
    }
  };
  const common = {
    projectId: bot.projectId,
    modelSelection: bot.modelSelection,
    runtimeMode: bot.runtimeMode,
    interactionMode: bot.interactionMode,
    workspaceMode: "root" as const,
  };
  return (
    <details className="px-4 py-3 text-sm">
      <summary className="cursor-pointer break-words font-medium">
        {bot.name} · {bot.modelSelection.model} · {bot.enabled ? gt`Enabled` : gt`Paused`}
      </summary>
      <fieldset className="mt-3 min-w-0 space-y-3" disabled={busy || !allowed}>
        <p className="text-muted-foreground">{bot.description}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              edit({
                ...common,
                bot,
                title: bot.name,
                prompt: bot.instructions,
                description: bot.description,
                limit: String(bot.limitMinutes ?? ""),
                scheduling: bot.scheduling,
                threadMode: bot.threadMode,
                enabled: bot.enabled,
              })
            }
          >
            <T>Edit</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void act({ type: "setEnabled", id: bot.id, enabled: !bot.enabled })}
          >
            {bot.enabled ? gt`Pause` : gt`Enable`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => edit({ ...common, triggerBotId: bot.id, title: bot.name })}
          >
            <T>Add trigger</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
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
        <Textarea
          value={assignment}
          placeholder={gt`Optional assignment and context`}
          onChange={(e) => setAssignment(e.target.value)}
        />
        <div className="flex gap-2">
          <Button size="xs" onClick={() => void act({ type: "run", id: bot.id, assignment })}>
            <T>Run now</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void act({ type: "history", id: bot.id, offset: 0 })}
          >
            <T>Run history</T>
          </Button>
        </div>
        {runs.map((run) => (
          <div className="space-y-1 border-t pt-2 text-xs" key={run.messageId}>
            <p>
              {new Date(run.requestedAt).toLocaleString()} · {run.triggerName ?? gt`Manual`} ·{" "}
              {run.timedOut
                ? gt`Timed out`
                : run.status
                  ? messages(botRunLabels[run.status])
                  : gt`Unavailable`}
            </p>
            <p className="line-clamp-3 break-words">{run.assignment}</p>
            <ScheduledTaskThreadLink
              environmentId={environmentId}
              threadId={run.threadId}
              messageId={run.messageId}
            />
            {run.mode === "fresh_session" ? (
              <p>
                <T>Replies go to the current session.</T>
              </p>
            ) : null}
          </div>
        ))}
        {runs.length > 0 && runs.length % 50 === 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void act({ type: "history", id: bot.id, offset: runs.length })}
          >
            <T>Load more</T>
          </Button>
        ) : null}
      </fieldset>
    </details>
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

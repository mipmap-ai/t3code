import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotRun } from "@t3tools/contracts/scheduledTask";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { useQuietThreadShell } from "../../state/entities";
import { environmentAtomList } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { requestTurnBookmarkReveal } from "../../turnBookmarkStore";

export const botDirectoryPermissionsAtom = environmentAtomList(
  "web-bot-directory-permissions",
  serverEnvironment.botCommand.permissionAtom,
);

export const botDirectoryTasksAtom = environmentAtomList(
  "web-bot-directory-tasks",
  (environmentId) => serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
);

/** Opens a Bot run's thread, scrolled to the message that started the run when one is given. */
export function useOpenBotThread() {
  const navigate = useNavigate();
  return (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId?: BotRun["messageId"];
  }) => {
    const ref = scopeThreadRef(target.environmentId, target.threadId);
    if (target.messageId)
      requestTurnBookmarkReveal({
        threadKey: scopedThreadKey(ref),
        messageId: target.messageId,
        source: "bot",
      });
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
}

export function ScheduledTaskThreadLink({
  messageId,
  environmentId,
  threadId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId?: BotRun["messageId"];
  /** Says what the link does in place of the thread's title. */
  readonly label?: string;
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
      {label ?? (title || gt`Open thread`)}
    </Link>
  );
}

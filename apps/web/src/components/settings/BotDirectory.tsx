import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotRun, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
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

import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useSelectWorkspaceDetail } from "../../layout/workspace/useSelectWorkspaceDetail";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";

/** Opens a Bot run's thread at the message that started the run. */
export function useOpenBotRunThread() {
  const selectDetail = useSelectWorkspaceDetail();
  return (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
  }) => {
    requestThreadMessageJump(
      scopedThreadKey(target.environmentId, target.threadId),
      target.messageId,
    );
    selectDetail({
      name: "Thread",
      params: { environmentId: String(target.environmentId), threadId: String(target.threadId) },
    });
  };
}

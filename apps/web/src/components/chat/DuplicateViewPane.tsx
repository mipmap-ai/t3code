import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "./backgroundThread";

/**
 * A second live view of the current thread rendered inside its right panel so the user can
 * view two parts of the same conversation side by side.
 */
export default function DuplicateViewPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly parentPanel: SideChatParentPanel;
}) {
  const { threadRef, parentPanel } = props;
  const embedded: SideChatParentPanel = {
    ...parentPanel,
    duplicateView: true,
  };
  return (
    <div
      data-side-chat-pane={`duplicate:${threadRef.threadId}`}
      data-duplicate-view-pane={threadRef.threadId}
      data-testid="duplicate-view-pane"
      className="flex h-full min-h-0 flex-col"
    >
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            embedded={embedded}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}

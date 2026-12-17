import type { ChatComposerHandle } from "../chat/ChatComposer";

// The provider and model belong to the thread. All message content belongs to the unsent draft.
export function quickSendContext(
  context: ReturnType<ChatComposerHandle["getSendContext"]>,
  phrase: string,
) {
  return {
    ...context,
    prompt: phrase,
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
  };
}

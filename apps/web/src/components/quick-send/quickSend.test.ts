import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";
import { quickSendContext } from "./quickSend";

it("sends only the saved phrase with the current model and keeps the draft intact", () => {
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "custom" };
  const draft = {
    prompt: "Unfinished work",
    files: [
      {
        type: "file" as const,
        id: "draft",
        name: "private.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    images: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    selectedPromptEffort: "high",
    selectedModelSelection: model,
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedModel: model.model,
    selectedProviderModels: [],
    shownPendingApprovalIds: [],
    answeringPendingUserInput: false,
  };
  const message = quickSendContext(draft, "Keep going");
  expect(message).toMatchObject({
    prompt: "Keep going",
    files: [],
    selectedModelSelection: model,
    selectedPromptEffort: "high",
  });
  expect(draft.prompt).toBe("Unfinished work");
  expect(draft.files[0]?.name).toBe("private.pdf");
});

import {
  receiveBotSettingsRequest,
  recordBotSettingsNavigationMessage,
  subscribeBotSettingsRequests,
  type BotSettingsNavigationTarget,
} from "@t3tools/client-runtime/bot-settings-navigation";
import { taskToBotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-react-native";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  botSettingsStatusNotice,
  botTargetEditorNavigation,
  buildBotEditEditorState,
  isBotSettingsTargetSettled,
  openBotEditorFromChat,
  parseBotSettingsTarget,
  resolveBotSettingsTarget,
  shouldOpenBotSettingsTarget,
  shouldSubscribeBotSettingsInThread,
  takeBotSettingsLink,
  type BotSettingsTargetSettlement,
} from "./botSettingsNavigation";
import {
  scheduledTaskEditorHasChanges,
  scheduledTaskEditorSessionAtom,
  startScheduledTaskEditor,
  updateScheduledTaskEditor,
} from "./scheduled-task-editor-state";
import { createDraft } from "./scheduledTaskDraft";

describe("native bot settings navigation", () => {
  it("resolves cross-host Bot targets strictly by environmentId+botId, gates foreground subscriptions, preserves dirty/legacy state, and reports unavailable/denied outcomes", () => {
    const sourceEnv = EnvironmentId.make("env-source");
    const targetEnv = EnvironmentId.make("env-target");
    const sourceThread = ThreadId.make("thread-source");

    const targetBot: UltraBot = {
      id: "bot-joker",
      name: "Joker",
      instructions: "Audit releases carefully.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("proj-target"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      threadMode: "new_thread",
      scheduling: "disabled",
      limitMinutes: null,
    };
    const ownedTrigger: ScheduledTask = {
      id: ScheduledTaskId.make("trig-joker-1"),
      botId: targetBot.id,
      title: "Hourly check",
      prompt: "Run checks",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: targetBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: targetBot.modelSelection,
      runtimeMode: targetBot.runtimeMode,
      interactionMode: targetBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const otherBotTrigger: ScheduledTask = {
      ...ownedTrigger,
      id: ScheduledTaskId.make("trig-other"),
      botId: "bot-other",
      title: "Other Bot trigger",
    };

    // 1. Focused foreground live-thread gating (excludes background, blurred, and draft routes).
    expect(
      shouldSubscribeBotSettingsInThread({
        isDraft: false,
        isFocused: true,
        isAppActive: true,
        environmentId: sourceEnv,
        threadId: sourceThread,
      }),
    ).toBe(true);
    expect(
      shouldSubscribeBotSettingsInThread({
        isDraft: false,
        isFocused: true,
        isAppActive: false,
        environmentId: sourceEnv,
        threadId: sourceThread,
      }),
    ).toBe(false);
    expect(
      shouldSubscribeBotSettingsInThread({
        isDraft: false,
        isFocused: false,
        isAppActive: true,
        environmentId: sourceEnv,
        threadId: sourceThread,
      }),
    ).toBe(false);
    expect(
      shouldSubscribeBotSettingsInThread({
        isDraft: true,
        isFocused: true,
        isAppActive: true,
        environmentId: sourceEnv,
        threadId: sourceThread,
      }),
    ).toBe(false);

    // 2. Runtime subscription delivers live cross-host target once, and does not replay after unsubscribe.
    const received: BotSettingsNavigationTarget[] = [];
    const unsubscribe = subscribeBotSettingsRequests(sourceEnv, sourceThread, (target) => {
      received.push(target);
    });
    const liveMsg = MessageId.make("msg-live-1");
    recordBotSettingsNavigationMessage(sourceEnv, sourceThread, liveMsg, 1_000);
    expect(
      receiveBotSettingsRequest(
        sourceEnv,
        sourceThread,
        {
          kind: "bot-settings-request",
          messageId: liveMsg,
          environmentId: targetEnv,
          botId: targetBot.id,
        },
        1_100,
      ),
    ).toBe(true);
    expect(received).toEqual([{ environmentId: targetEnv, botId: targetBot.id }]);

    unsubscribe();
    const blurredMsg = MessageId.make("msg-blurred-2");
    recordBotSettingsNavigationMessage(sourceEnv, sourceThread, blurredMsg, 2_000);
    expect(
      receiveBotSettingsRequest(
        sourceEnv,
        sourceThread,
        {
          kind: "bot-settings-request",
          messageId: blurredMsg,
          environmentId: targetEnv,
          botId: targetBot.id,
        },
        2_100,
      ),
    ).toBe(false);
    expect(received).toHaveLength(1);

    // 3. Deep link stamping produces unique requestIds for reopen, preserves legacy taskId links,
    // and never wipes an open dirty editor session before its discard guard runs.
    const existingEditor = {
      environmentId: sourceEnv,
      environmentLabel: "Source",
      draft: createDraft(null, null),
    };
    startScheduledTaskEditor(existingEditor);
    updateScheduledTaskEditor(
      (current) => (current ? { ...current, draft: { ...current.draft, title: "Unsaved" } } : null),
      null,
    );
    const botDeepLink = {
      routes: [
        { name: "Settings" },
        {
          name: "SettingsBots",
          params: { environmentId: targetEnv, botId: targetBot.id },
        },
      ],
    };
    const stampedFirst = takeBotSettingsLink(botDeepLink);
    const stampedSecond = takeBotSettingsLink(botDeepLink);
    const firstParams = stampedFirst?.routes[1]?.params as Record<string, unknown>;
    const secondParams = stampedSecond?.routes[1]?.params as Record<string, unknown>;
    const targetParams = { environmentId: targetEnv, botId: targetBot.id };
    expect(firstParams).toStrictEqual({
      ...targetParams,
      requestId: expect.stringMatching(/^bot-settings:[1-9]\d*$/u),
    });
    const sequence = Number(String(firstParams.requestId).split(":")[1]);
    expect(secondParams).toStrictEqual({
      ...targetParams,
      requestId: `bot-settings:${sequence + 1}`,
    });
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft.title).toBe(
      "Unsaved",
    );
    appAtomRegistry.set(scheduledTaskEditorSessionAtom, null);

    const legacyTaskLink = {
      routes: [
        { name: "Settings" },
        {
          name: "SettingsBots",
          params: { environmentId: targetEnv, taskId: ownedTrigger.id, botId: targetBot.id },
        },
      ],
    };
    expect(takeBotSettingsLink(legacyTaskLink)).toBe(legacyTaskLink);
    expect(
      parseBotSettingsTarget({ environmentId: targetEnv, taskId: ownedTrigger.id }),
    ).toBeNull();

    // 4. Exact environmentId+botId resolution with all owned triggers and zero initial dirtiness;
    // rejects missing environmentId, wrong Bot name/id, disconnected host, and denied permission.
    const missingEnvTarget = parseBotSettingsTarget({ botId: targetBot.id }, "route-1");
    expect(
      resolveBotSettingsTarget({
        target: missingEnvTarget,
        environmentsReady: true,
        targetEnvironment: null,
        canOperateBot: true,
        accessDenied: false,
        queryData: { bots: [targetBot], tasks: [ownedTrigger] },
        queryError: null,
      }),
    ).toMatchObject({ kind: "unavailable", reason: "environment-missing" });

    const connectedTargetEnv = {
      environmentId: targetEnv,
      label: "Remote Mini",
      enabled: true,
      phase: "connected" as const,
      serverConfig: {
        environment: { databaseMigration: 136, capabilities: { threadTags: true } },
      } as NonNullable<
        Parameters<typeof resolveBotSettingsTarget>[0]["targetEnvironment"]
      >["serverConfig"],
    };
    const exactTarget = parseBotSettingsTarget(
      { environmentId: targetEnv, botId: targetBot.id, requestId: "req-1" },
      "route-1",
    );
    const ready = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: true,
      accessDenied: false,
      queryData: { bots: [targetBot], tasks: [ownedTrigger, otherBotTrigger] },
      queryError: null,
    });
    expect(ready).toEqual({
      kind: "ready",
      requestKey: "req-1",
      environmentId: targetEnv,
      environmentLabel: "Remote Mini",
      bot: targetBot,
      triggers: [ownedTrigger],
    });
    const firstTarget = parseBotSettingsTarget(firstParams);
    const secondTarget = parseBotSettingsTarget(secondParams);
    const previousOpen = { requestKey: String(firstParams.requestId), outcome: "opened" } as const;
    expect(isBotSettingsTargetSettled(firstTarget, previousOpen)).toBe(true);
    expect(isBotSettingsTargetSettled(secondTarget, previousOpen)).toBe(false);
    const reopened = resolveBotSettingsTarget({
      target: secondTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: true,
      accessDenied: false,
      queryData: { bots: [targetBot], tasks: [ownedTrigger, otherBotTrigger] },
      queryError: null,
    });
    expect(reopened).toEqual({ ...ready, requestKey: secondParams.requestId });
    expect(
      shouldOpenBotSettingsTarget({ resolution: reopened, settled: previousOpen, isFocused: true }),
    ).toBe(true);

    if (ready.kind === "ready") {
      const baseDraft = createDraft(null, null);
      const editorState = buildBotEditEditorState({
        environmentId: ready.environmentId,
        environmentLabel: ready.environmentLabel,
        baseDraft,
        bot: ready.bot,
        triggers: ready.triggers,
      });
      expect(editorState.environmentId).toBe(targetEnv);
      expect(editorState.draft.bot?.id).toBe(targetBot.id);
      expect(editorState.draft.botTriggers?.map((trigger) => trigger.id)).toEqual([
        ownedTrigger.id,
      ]);
      // Reconstruct the ordinary manual edit baseline from the saved rows, independently of the navigation helper.
      const savedTrigger = taskToBotTriggerDraft(ownedTrigger);
      const expected = {
        environmentId: targetEnv,
        environmentLabel: "Remote Mini",
        draft: {
          ...baseDraft,
          threadId: null,
          workspace: "root" as const,
          gateScript: "",
          bot: targetBot,
          triggerBotId: undefined,
          title: "Joker",
          prompt: "Audit releases carefully.",
          projectId: targetBot.projectId,
          modelSelection: targetBot.modelSelection,
          modelSelectionIsExplicit: true,
          notifications: "attention" as const,
          runtimeMode: targetBot.runtimeMode,
          threadMode: targetBot.threadMode,
          autoSettle: true,
          enabled: true,
          limit: "",
          scheduling: "disabled" as const,
          skills: [],
          cloudMode: undefined,
          mcpToolEnabled: false,
          mcpToolName: "",
          mcpToolDescription: "",
          fallbackModelSelection: null,
          botDraftId: targetBot.id,
          botBaseline: targetBot,
          botTriggers: [savedTrigger],
          botTriggerBaselines: { [ownedTrigger.id]: savedTrigger },
          removedBotTriggerIds: [],
          botSaveFailure: null,
          botTriggerErrors: undefined,
        },
      };
      expect(editorState).toStrictEqual(expected);
      expect(scheduledTaskEditorHasChanges(expected, editorState)).toBe(false);
      expect(
        scheduledTaskEditorHasChanges(expected, {
          ...editorState,
          draft: { ...editorState.draft, prompt: "A local edit." },
        }),
      ).toBe(true);
    }

    // Wrong match by name ("Joker" instead of bot ID) must never match.
    expect(
      resolveBotSettingsTarget({
        target: parseBotSettingsTarget(
          { environmentId: targetEnv, botId: "Joker", requestId: "req-name" },
          "route-1",
        ),
        environmentsReady: true,
        targetEnvironment: connectedTargetEnv,
        canOperateBot: true,
        accessDenied: false,
        queryData: { bots: [targetBot], tasks: [ownedTrigger] },
        queryError: null,
      }),
    ).toMatchObject({ kind: "unavailable", reason: "bot-missing" });

    // Disconnected and access-denied states resolve deterministically with danger notices.
    const disconnected = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: { ...connectedTargetEnv, phase: "reconnecting" },
      canOperateBot: true,
      accessDenied: false,
      queryData: null,
      queryError: null,
    });
    expect(disconnected).toMatchObject({
      kind: "unavailable",
      reason: "environment-disconnected",
      environmentLabel: "Remote Mini",
    });
    expect(botSettingsStatusNotice(disconnected, mSource)).toEqual({
      title: "Bot unavailable",
      description: "Reconnect Remote Mini to view its Bots.",
      tone: "danger",
    });

    const denied = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: false,
      accessDenied: true,
      queryData: null,
      queryError: null,
    });
    expect(denied).toMatchObject({
      kind: "unavailable",
      reason: "access-denied",
      environmentLabel: "Remote Mini",
    });
    expect(botSettingsStatusNotice(denied, mSource)).toEqual({
      title: "Bot unavailable",
      description: "You do not have permission to edit Bots on Remote Mini.",
      tone: "danger",
    });

    // 5. Pending permission when list data arrives first must stay loading (never false denial),
    // and later grant, reconnect, or Try Again recovery opens once while still relevant.
    const permissionPending = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: false,
      accessDenied: false,
      queryData: { bots: [targetBot], tasks: [ownedTrigger] },
      queryError: null,
    });
    expect(permissionPending).toEqual({ kind: "loading", requestKey: "req-1" });
    expect(botSettingsStatusNotice(permissionPending, mSource)).toEqual({
      title: "Loading Bots…",
      tone: "muted",
    });
    expect(
      shouldOpenBotSettingsTarget({
        resolution: permissionPending,
        settled: null,
        isFocused: true,
      }),
    ).toBe(false);

    // Later explicit denial resolves cleanly to access-denied; later valid grant resolves to ready.
    const deniedAfterList = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: false,
      accessDenied: true,
      queryData: { bots: [targetBot], tasks: [ownedTrigger] },
      queryError: null,
    });
    expect(deniedAfterList).toMatchObject({ kind: "unavailable", reason: "access-denied" });

    // Load error stays retryable (unsettled) until Try Again succeeds, and reconnect recovers too.
    const loadFailed = resolveBotSettingsTarget({
      target: exactTarget,
      environmentsReady: true,
      targetEnvironment: connectedTargetEnv,
      canOperateBot: true,
      accessDenied: false,
      queryData: null,
      queryError: "Could not load Bots",
    });
    expect(loadFailed).toMatchObject({ kind: "unavailable", reason: "load-error" });
    expect(
      shouldOpenBotSettingsTarget({
        resolution: loadFailed,
        settled: null,
        isFocused: true,
      }),
    ).toBe(false);

    // Recovery to ready opens once while focused and unprotected, never while blurred or with a
    // protected draft, and never reopens after opening or dismissal (Back / another editor).
    expect(
      shouldOpenBotSettingsTarget({
        resolution: ready,
        settled: null,
        isFocused: true,
        hasProtectedDraft: true,
      }),
    ).toBe(false);
    expect(
      shouldOpenBotSettingsTarget({
        resolution: ready,
        settled: null,
        isFocused: false,
      }),
    ).toBe(false);
    expect(
      shouldOpenBotSettingsTarget({
        resolution: ready,
        settled: null,
        isFocused: true,
      }),
    ).toBe(true);

    const openedSettlement: BotSettingsTargetSettlement = {
      requestKey: "req-1",
      outcome: "opened",
    };
    expect(isBotSettingsTargetSettled(exactTarget, openedSettlement)).toBe(true);
    expect(
      shouldOpenBotSettingsTarget({
        resolution: ready,
        settled: openedSettlement,
        isFocused: true,
      }),
    ).toBe(false);

    const dismissedSettlement: BotSettingsTargetSettlement = {
      requestKey: "req-1",
      outcome: "dismissed",
    };
    expect(isBotSettingsTargetSettled(exactTarget, dismissedSettlement)).toBe(true);
    expect(
      shouldOpenBotSettingsTarget({
        resolution: ready,
        settled: dismissedSettlement,
        isFocused: true,
      }),
    ).toBe(false);
  });

  it("opens Edit Bot from a chat above that chat, so Back and Save return to it", () => {
    const actions: unknown[] = [];
    const environmentId = EnvironmentId.make("env-chat");
    openBotEditorFromChat(
      { dispatch: (action) => actions.push(action) },
      {
        environmentId,
        botId: "bot-snow",
      },
    );
    expect(actions).toStrictEqual([
      {
        type: "PUSH",
        payload: {
          name: "SettingsBots",
          params: {
            environmentId,
            botId: "bot-snow",
            requestId: expect.stringMatching(/^bot-settings:\d+$/u),
            origin: "chat",
          },
        },
      },
    ]);
    const params = (actions[0] as { payload: { params: { origin?: "chat" } } }).payload.params;
    expect(botTargetEditorNavigation(params)).toBe("replace");
    expect(botTargetEditorNavigation({ environmentId, botId: "bot-snow" })).toBe("navigate");
    expect(botTargetEditorNavigation(undefined)).toBe("navigate");
  });
});

import { useAtomValue } from "@effect/atom-react";
import { botCloudModeLabels } from "@t3tools/client-runtime/bot-editor";
import {
  botMutationView,
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import {
  createEmptyBotTriggerDraft,
  formatBotTriggerForecastSlot,
  resolveBotTriggerTitle,
  validateDirtyBotTriggerDrafts,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  computeBotTriggerDraftPreview,
  type BotTriggerPreview,
} from "@t3tools/client-runtime/bot-trigger-preview";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  ScheduledTaskId,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { useClientSettings, useEnvironmentSettings } from "../../../hooks/useSettings";
import { randomUUID } from "../../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../../modelSelection";
import { providerInstanceEntriesFor } from "../../../providerInstances";
import { browserBotMutationStore, useBotMutationEntries } from "../../../state/botMutationStore";
import { useProjects, useServerConfigs } from "../../../state/entities";
import { environmentAtomList, environmentIdsKey } from "../../../state/environmentAtomList";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../../state/server";
import { ProviderModelPicker } from "../../chat/ProviderModelPicker";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { Button, InlineButton } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Dialog, DialogPopup } from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { BotTriggerDraftEditor } from "../BotTriggerDraftEditor";
import { matchesScheduledTaskScope } from "../scheduledTasksSettings.logic";
import { SettingResetButton, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settingsLayout";
import { useSettingsScope } from "../SettingsScopeContext";
import { RUNTIME_MODE_LABELS } from "./botConfigure.logic";
import { BotMutationProgress } from "./BotMutationProgress";
import {
  applyTriggerEdit,
  buildCreateRequest,
  copyTriggerTo,
  createCorrectionSession,
  createHostReadiness,
  createPlanId,
  emptyCreateHost,
  enableTargetsAfterCreate,
  hasUnresolved,
  linkPlanToDrafts,
  mirrorKeyOf,
  mirrorPeers,
  mirrorZoneDifferences,
  planFullyApplied,
  triggerCopyKind,
  type BotCreateCloudMode,
  type BotEnableTarget,
  type BotCreateContext,
  type BotCreateDraft,
  type BotCreateHost,
  type BotCreateHostContext,
  type BotCreateIssue,
  type CreateHostReadiness,
} from "./botMutations.logic";
import type { BotsHost } from "./botsFleet.logic";
import { BotsPane } from "./BotsParts";
import { useBotMutationRunner } from "./useBotMutations";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

/** One New Bot setup, kept by the Bots page while the user moves around Settings. */
export interface BotCreateSession {
  readonly draft: BotCreateDraft;
  readonly stage: "edit" | "review";
  /** The reviewed plan this setup sent; its progress lives in the mutation store. */
  readonly planId: string | null;
  /** The settled plan this correction replaces. It is removed only once the new plan is stored. */
  readonly supersedes?: string | undefined;
  /** "Create and enable": these installations are enabled once every step of the setup applied. */
  readonly enable?: readonly BotEnableTarget[] | undefined;
}

const CLOUD_MODES: readonly BotCreateCloudMode[] = ["local", "pinned", "any"];

const createProvidersAtom = environmentAtomList(
  "web-bot-create-providers",
  serverEnvironment.providersValueAtom,
);
const createSettingsAtom = environmentAtomList(
  "web-bot-create-settings",
  serverEnvironment.settingsValueAtom,
);

export function BotCreate({
  session,
  onSessionChange,
  hosts,
  catalogs,
  destinations,
  environmentLabel,
  onUseSingleHostEditor,
  onCancel,
  onFinished,
}: {
  readonly session: BotCreateSession;
  readonly onSessionChange: (session: BotCreateSession | null) => void;
  /** Hosts in the current Settings scope. */
  readonly hosts: readonly BotsHost[];
  readonly catalogs: ReadonlyMap<EnvironmentId, ScheduledTaskListResult>;
  readonly destinations: readonly BotMutationDestination[];
  readonly environmentLabel: (environmentId: EnvironmentId) => string;
  /** The older single-host editor, for hosts that predate multi-host setup. */
  readonly onUseSingleHostEditor: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onCancel: () => void;
  readonly onFinished: (logicalBotId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { scope } = useSettingsScope();
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();
  const entries = useBotMutationEntries();
  const run = useBotMutationRunner();
  const botCommand = useAtomCommand(serverEnvironment.botCommand);
  const [sending, setSending] = useState(false);
  const [editing, setEditing] = useState<{
    readonly environmentId: EnvironmentId;
    readonly draft: BotTriggerDraft;
    readonly isNew: boolean;
  } | null>(null);

  const { draft } = session;
  const hostIds = hosts.map((host) => host.environmentId);
  const providerLists = useAtomValue(createProvidersAtom(environmentIdsKey(hostIds)));
  const settingsLists = useAtomValue(createSettingsAtom(environmentIdsKey(hostIds)));
  const destinationOf = (environmentId: EnvironmentId) =>
    destinations.find((destination) => destination.environmentId === environmentId);
  const hostOf = (environmentId: EnvironmentId) =>
    hosts.find((host) => host.environmentId === environmentId);
  const readinessOf = (environmentId: EnvironmentId): CreateHostReadiness => {
    const host = hostOf(environmentId);
    return host ? createHostReadiness(host, destinationOf(environmentId)) : "offline";
  };

  const projectsOn = (environmentId: EnvironmentId) =>
    allProjects
      .filter(
        (project) =>
          project.environmentId === environmentId &&
          project.archivedAt == null &&
          matchesScheduledTaskScope(scope, environmentId, project.id),
      )
      .toSorted((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const defaultProjectId = (environmentId: EnvironmentId): ProjectId | "" =>
    projectsOn(environmentId)[0]?.id ?? "";

  const hostFacts = (environmentId: EnvironmentId) => {
    const index = hostIds.indexOf(environmentId);
    const providers = (index >= 0 ? providerLists[index] : null) ?? EMPTY_SERVER_PROVIDERS;
    const settings = (index >= 0 ? settingsLists[index] : null) ?? DEFAULT_SERVER_SETTINGS;
    const config = serverConfigs.get(environmentId);
    const policy = config?.managedPolicy;
    return {
      providers,
      settings,
      cloud: catalogs.get(environmentId)?.botFeatures?.cloud === true,
      fallbackModel: catalogs.get(environmentId)?.botFeatures?.fallbackModel === true,
      timeZone: catalogs.get(environmentId)?.timeZone,
      offersOnce: config?.environment.capabilities.oneTimeSchedules === true,
      webhookDenial: managedCapabilityDenial(policy, "webhookTasks", messages),
      runtimeDenial: managedRuntimeModeDenial(policy, draft.runtimeMode),
    };
  };
  const defaultModelFor = (host: BotCreateHost): ModelSelection | null => {
    const facts = hostFacts(host.environmentId);
    const project =
      projectsOn(host.environmentId).find((entry) => entry.id === host.projectId) ?? null;
    return scheduledTaskDefaultModel(
      {
        settings: facts.settings,
        providers: facts.providers,
        managedPolicy: serverConfigs.get(host.environmentId)?.managedPolicy,
      },
      project,
    );
  };
  const ownTitle = (host: BotCreateHost, trigger: BotTriggerDraft) =>
    resolveBotTriggerTitle(trigger, host.triggers, {
      nowMs,
      timeZone: hostFacts(host.environmentId).timeZone,
      locale,
      timestampFormat,
      resolve: messages,
    });
  // Mirrors are sent under their first copy's title, so every view shows that one.
  const titleOf = (host: BotCreateHost, trigger: BotTriggerDraft) => {
    const key = trigger.mode === "event" ? undefined : mirrorKeyOf(routed, host, trigger);
    if (key !== undefined)
      for (const lead of routed.hosts) {
        const leadTrigger = lead.triggers.find(
          (entry) => entry.mode !== "event" && mirrorKeyOf(routed, lead, entry) === key,
        );
        if (leadTrigger) return ownTitle(lead, leadTrigger);
      }
    return ownTitle(host, trigger);
  };
  // A correction of existing installations follows the cloud mode the first one really has.
  const liveBot = draft.hosts.every((host) => host.created)
    ? draft.hosts
        .map((host) =>
          catalogs.get(host.environmentId)?.bots?.find((bot) => bot.id === draft.logicalBotId),
        )
        .find((bot) => bot !== undefined)
    : undefined;
  // A host without a chosen project uses its first project in scope; Review names it.
  const effectiveDraft: BotCreateDraft = {
    ...draft,
    cloudMode: liveBot ? (liveBot.cloudMode ?? "local") : draft.cloudMode,
    hosts: draft.hosts.map((host) =>
      host.projectId ? host : { ...host, projectId: defaultProjectId(host.environmentId) },
    ),
  };
  // The user's draft, routed by the cloud mode that will really be sent.
  const routed: BotCreateDraft = { ...draft, cloudMode: effectiveDraft.cloudMode };
  const previewBot = {
    enabled: true,
    ...(effectiveDraft.cloudMode === "local" ? {} : { cloudMode: effectiveDraft.cloudMode }),
  };
  const contextFor = (environmentId: EnvironmentId): BotCreateHostContext | undefined => {
    const host = effectiveDraft.hosts.find((entry) => entry.environmentId === environmentId);
    if (!host || !hostOf(environmentId)) return undefined;
    const facts = hostFacts(environmentId);
    return {
      projectIds: new Set(projectsOn(environmentId).map((project) => project.id)),
      defaultModel: defaultModelFor(host),
      runtimeDenial: host.created ? undefined : facts.runtimeDenial,
      triggerError:
        validateDirtyBotTriggerDrafts(host.triggers, {
          offersOnce: facts.offersOnce,
          webhookDenial: facts.webhookDenial,
          requiresSignature: draft.runtimeMode === "full-access",
          nowMs,
          resolve: messages,
        }) ?? undefined,
      cloud: facts.cloud,
    };
  };
  const built = buildCreateRequest(effectiveDraft, {
    planId: "review",
    context: contextFor,
    titleOf,
  });

  const update = (change: Partial<BotCreateDraft>) =>
    onSessionChange({ ...session, draft: { ...draft, ...change } });
  const updateHost = (environmentId: EnvironmentId, change: Partial<BotCreateHost>) =>
    update({
      hosts: draft.hosts.map((host) =>
        host.environmentId === environmentId ? { ...host, ...change } : host,
      ),
    });
  const toggleHost = (environmentId: EnvironmentId) =>
    update({
      hosts: draft.hosts.some((host) => host.environmentId === environmentId)
        ? draft.hosts.filter((host) => host.environmentId !== environmentId)
        : [...draft.hosts, emptyCreateHost(environmentId, defaultProjectId(environmentId))],
    });

  const issueText = (issue: BotCreateIssue): string => {
    switch (issue.kind) {
      case "name":
        return gt`Add a name.`;
      case "instructions":
        return gt`Add standing instructions.`;
      case "hosts":
        return gt`Choose at least one environment.`;
      case "unknown":
        return gt`${{ host: environmentLabel(issue.environmentId) }} is no longer in the current filter.`;
      case "project":
        return gt`Choose a project on ${{ host: environmentLabel(issue.environmentId) }}.`;
      case "model":
        return gt`Choose a model on ${{ host: environmentLabel(issue.environmentId) }}.`;
      case "cloud":
        return gt`Cloudflare dispatch is not configured on ${{ host: environmentLabel(issue.environmentId) }}. Choose Local or leave it out.`;
      case "mirror":
        return gt`“${{ title: issue.title }}” differs between ${{ hosts: issue.environmentIds.map(environmentLabel).join(", ") }}. Mirrored triggers must match exactly.`;
      case "mirror_secret":
        return gt`The signing secrets for “${{ title: issue.title }}” differ between ${{ hosts: issue.environmentIds.map(environmentLabel).join(", ") }}. Enter the same secret on each.`;
      case "runtime":
        return `${environmentLabel(issue.environmentId)}: ${issue.message}`;
      case "trigger":
        return issue.message
          ? `${environmentLabel(issue.environmentId)}: ${issue.message}`
          : gt`Fix the triggers on ${{ host: environmentLabel(issue.environmentId) }}.`;
    }
  };

  const correction = draft.hosts.some((host) => host.created);
  // Approval mode is sent only with a Bot's creation, so it stays editable while any host lacks one.
  const createdHosts = draft.hosts.filter((host) => host.created);
  const runtimeLocked = correction && createdHosts.length === draft.hosts.length;
  const enableAfterCreate = async (targets: readonly BotEnableTarget[]) => {
    const results = await Promise.all(
      targets.map(async (target) => ({
        target,
        result: await botCommand({
          environmentId: target.environmentId,
          input: { type: "setEnabled", id: target.botId, enabled: true },
        }),
      })),
    );
    const failed = results.filter(
      (entry) => entry.result._tag === "Failure" && !isAtomCommandInterrupted(entry.result),
    );
    if (failed.length > 0)
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bot created, but not enabled everywhere`,
          description: `${gt`Still paused on ${{ hosts: failed.map((entry) => environmentLabel(entry.target.environmentId)).join(", ") }}. Enable it from the Bot's page.`} ${failed
            .map((entry) =>
              entry.result._tag === "Failure" ? String(squashAtomCommandFailure(entry.result)) : "",
            )
            .join(" · ")}`,
        }),
      );
    return failed.length === 0;
  };
  const landResult = async (
    progress: Awaited<ReturnType<typeof run>>,
    enable?: readonly BotEnableTarget[],
  ) => {
    if (progress === null || !planFullyApplied(progress)) return;
    const targets = enableTargetsAfterCreate(progress, enable ?? session.enable);
    const enabled = targets.length > 0 && (await enableAfterCreate(targets));
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Bot set up`,
        description: enabled
          ? progress.plan.hosts.length === 1 && targets.length === 1
            ? gt`Bot created and enabled.`
            : gt`Created and enabled on ${{ count: targets.length }} environments.`
          : correction
            ? gt`The remaining steps saved.`
            : progress.plan.hosts.length === 1
              ? gt`Bot created. It starts paused.`
              : gt`Created on ${{ count: progress.plan.hosts.length }} environments. It starts paused.`,
      }),
    );
    onFinished(draft.logicalBotId);
  };

  const entry = session.planId === null ? undefined : entries.get(session.planId);

  // A finished plan leaves the store; the setup is done.
  if (session.planId !== null && entry === undefined && !sending) {
    return (
      <BotsPane>
        <p role="status" className="text-sm text-foreground">
          <T>Bot set up.</T>
        </p>
        <div className="mt-3 flex gap-2">
          <Button size="xs" onClick={() => onFinished(draft.logicalBotId)}>
            <T>Open Bot</T>
          </Button>
        </div>
      </BotsPane>
    );
  }

  if (entry !== undefined) {
    const correctionSession = createCorrectionSession(entry);
    return (
      <BotMutationProgress
        entry={entry}
        title={gt`Setting up “${{ name: draft.name.trim() || gt`New Bot` }}”`}
        destinations={destinations}
        environmentLabel={environmentLabel}
        onRetry={() =>
          void run(entry.progress.plan.planId, destinations).then((progress) =>
            landResult(progress),
          )
        }
        onCorrect={
          correctionSession
            ? () => onSessionChange({ ...correctionSession, enable: session.enable })
            : undefined
        }
        onDiscarded={onCancel}
      />
    );
  }

  const send = async (enableWhenDone: boolean) => {
    if (!built.ok || sending) return;
    const planId = createPlanId(randomUUID());
    const request = { ...built.request, planId };
    const planned = planBotMutation(request, {
      newOperationId: randomUUID,
      newTriggerId: () => ScheduledTaskId.make(randomUUID()),
    });
    if (!planned.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: gt`This setup can't be sent as reviewed. Go back and check it.`,
        }),
      );
      return;
    }
    const context: BotCreateContext = {
      kind: "create",
      draft: effectiveDraft,
      links: linkPlanToDrafts(planned.plan, built.triggerOrder),
    };
    const store = browserBotMutationStore();
    setSending(true);
    try {
      await store.begin(startBotMutationProgress(planned.plan), planned.credentials, context);
    } catch {
      setSending(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Bots`,
          description: gt`Progress could not be saved on this device, so nothing was sent.`,
        }),
      );
      return;
    }
    // The replaced plan stays until this one is stored, and while any step there is unresolved.
    const replaced = session.supersedes === undefined ? undefined : entries.get(session.supersedes);
    if (replaced && !hasUnresolved(botMutationView(replaced.progress, [])))
      await store.discard(replaced.progress.plan.planId).catch(() => undefined);
    // A correction keeps the original choice and every host the first setup named.
    const enable = correction
      ? session.enable
      : enableWhenDone
        ? planned.plan.hosts.map((host) => ({
            environmentId: host.environmentId,
            botId: host.botId,
          }))
        : undefined;
    onSessionChange({ draft: session.draft, stage: session.stage, planId, enable });
    const progress = await run(planId, destinations);
    setSending(false);
    await landResult(progress, enable);
  };

  const selected = new Set(draft.hosts.map((host) => host.environmentId));
  const zoneDifferences = mirrorZoneDifferences(
    effectiveDraft,
    (environmentId) => hostFacts(environmentId).timeZone,
  );
  const unknownZone = gt`zone unknown`;
  const withZone = (environmentId: EnvironmentId) =>
    `${environmentLabel(environmentId)} (${
      scheduleTimeZoneLabel(hostFacts(environmentId).timeZone) ?? unknownZone
    })`;
  // Most environments have no Cloudflare dispatch; the choice appears only where it can apply.
  const offersCloud =
    effectiveDraft.cloudMode !== "local" ||
    hosts.some((host) => hostFacts(host.environmentId).cloud);
  const cloudModeHint: Record<BotCreateCloudMode, string> = {
    local: gt`Each environment runs its own triggers while it is online. Copies run independently.`,
    pinned: gt`Each environment's timed triggers are scheduled in the cloud and dispatched only to that environment.`,
    any: gt`Timed triggers are scheduled in the cloud and run once on any eligible environment holding a mirror. Event triggers still start from each environment's own events.`,
  };
  const mirrorText = (host: BotCreateHost, trigger: BotTriggerDraft): string | null => {
    if (effectiveDraft.cloudMode === "local") return null;
    if (trigger.mode === "event") return gt`Starts from this environment's own events`;
    if (effectiveDraft.cloudMode !== "any") return null;
    const peers = mirrorPeers(effectiveDraft, host.environmentId, trigger);
    return peers.length > 0
      ? gt`Mirrored on ${{ hosts: peers.map(environmentLabel).join(", ") }}`
      : gt`Only this environment can run it`;
  };
  const needsSecret = (trigger: BotTriggerDraft) =>
    trigger.mode === "webhook" &&
    trigger.signatureEnabled &&
    !trigger.signatureSecret.trim() &&
    !trigger.hasStoredSecret;
  const readinessText: Record<Exclude<CreateHostReadiness, "ready">, string> = {
    offline: gt`Offline`,
    outdated: gt`Needs update`,
    denied: gt`View only`,
    unsupported: gt`Needs an update for multi-environment setup`,
  };

  if (session.stage === "review" && built.ok) {
    return (
      <div className="space-y-3">
        <BotsPane>
          <h3 className="text-sm font-semibold text-foreground">
            {correction ? <T>Review remaining steps</T> : <T>Review new Bot</T>}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {correction ? (
              <T>Only what did not save is sent. Steps that already saved are not repeated.</T>
            ) : (
              <T>
                Each environment gets its own paused installation, project, model and triggers.
                Nothing is copied between environments.
              </T>
            )}
          </p>
          {offersCloud ? (
            <p className="mt-1 text-xs text-foreground">
              {`${messages(botCloudModeLabels[effectiveDraft.cloudMode])} · ${cloudModeHint[effectiveDraft.cloudMode]}`}
            </p>
          ) : null}
          {zoneDifferences.length > 0 ? (
            <ul role="status" className="mt-2 space-y-0.5 text-xs text-warning-foreground">
              {zoneDifferences.map((difference) => (
                <li key={difference.triggerId}>
                  {gt`${{ hosts: difference.environmentIds.map(withZone).join(", ") }} keep different time zones. A mirrored fixed-time trigger runs once in the cloud, so its time cannot match every environment's clock.`}
                </li>
              ))}
            </ul>
          ) : null}
          <ul className="mt-3 space-y-3">
            {effectiveDraft.hosts.map((host) => {
              const readiness = readinessOf(host.environmentId);
              const project = projectsOn(host.environmentId).find(
                (entry) => entry.id === host.projectId,
              );
              const model = host.modelSelection ?? defaultModelFor(host);
              const facts = hostFacts(host.environmentId);
              return (
                <li key={host.environmentId} className="min-w-0 space-y-1">
                  <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <EnvironmentMachineIcon
                      kind={hostOf(host.environmentId)?.machine ?? "server"}
                      aria-hidden
                      className="size-4"
                    />
                    {environmentLabel(host.environmentId)}
                    {readiness !== "ready" ? (
                      <span className="text-xs font-normal text-warning-foreground">
                        {` · ${readinessText[readiness]} · ${gt`waits until it can be sent`}`}
                      </span>
                    ) : null}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {host.created
                      ? runtimeLocked
                        ? gt`Bot already created here`
                        : gt`Bot already created here · keeps its current approval mode`
                      : gt`Create “${{ name: draft.name.trim() }}” paused · ${{ project: project?.title ?? "" }} · ${{ model: model?.model ?? "" }}`}
                  </p>
                  {!host.created && host.fallbackModelSelection ? (
                    <p className="text-xs text-muted-foreground">
                      {gt`Fallback model: ${{ model: host.fallbackModelSelection.model }}`}
                    </p>
                  ) : null}
                  {host.triggers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>On demand only</T>
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {host.triggers.map((trigger) => {
                        const mirror = mirrorText(host, trigger);
                        return (
                          <li key={trigger.id} className="text-xs text-foreground">
                            {gt`Add trigger “${{ title: titleOf(host, trigger) }}”`}
                            <span className="text-muted-foreground">
                              {` · ${gt`after you resume the Bot:`} ${previewText(
                                gt,
                                computeBotTriggerDraftPreview(trigger, {
                                  nowMs,
                                  bot: previewBot,
                                  hostTimeZone: facts.timeZone,
                                  webhookPolicyBlock: facts.webhookDenial,
                                }),
                                { nowMs, locale, timestampFormat, resolve: messages },
                              )}`}
                              {mirror ? ` · ${mirror}` : ""}
                              {trigger.signatureEnabled && trigger.mode === "webhook"
                                ? ` · ${gt`signing secret entered for this environment only`}`
                                : ""}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </BotsPane>
        <div className="flex flex-wrap items-center justify-end gap-2 px-3 sm:px-4">
          <Button
            size="xs"
            variant="outline"
            disabled={sending}
            onClick={() => onSessionChange({ ...session, stage: "edit" })}
          >
            <T>Back to edit</T>
          </Button>
          {correction ? null : (
            <Button size="xs" variant="outline" disabled={sending} onClick={() => void send(true)}>
              {draft.hosts.length === 1
                ? gt`Create and enable`
                : gt`Create and enable on ${{ count: draft.hosts.length }} environments`}
            </Button>
          )}
          <Button size="xs" disabled={sending} onClick={() => void send(false)}>
            {correction
              ? session.enable
                ? gt`Send remaining steps and enable`
                : gt`Send remaining steps`
              : draft.hosts.length === 1
                ? gt`Create paused`
                : gt`Create paused on ${{ count: draft.hosts.length }} environments`}
          </Button>
        </div>
      </div>
    );
  }

  const editingHost =
    editing === null
      ? undefined
      : draft.hosts.find((host) => host.environmentId === editing.environmentId);

  return (
    <div className="space-y-3">
      <BotsPane>
        <div className="space-y-3">
          {correction ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Fix what was refused, then review again. Environments where everything saved are not
                shown.
              </T>
            </p>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="bot-create-name">
              <T>Name</T>
            </Label>
            <Input
              id="bot-create-name"
              value={draft.name}
              disabled={correction}
              onChange={(event) => update({ name: event.target.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-create-instructions">
              <T>Standing instructions</T>
            </Label>
            <Textarea
              id="bot-create-instructions"
              value={draft.instructions}
              disabled={correction}
              onChange={(event) => update({ instructions: event.target.value })}
            />
          </div>
          <div className="space-y-1.5">
            <Label>
              <T>Approval mode</T>
            </Label>
            <Select<RuntimeMode>
              value={draft.runtimeMode}
              disabled={runtimeLocked}
              onValueChange={(value) => {
                if (value) update({ runtimeMode: value });
              }}
            >
              <SelectTrigger size="sm" className="w-auto min-w-44" aria-label={gt`Approval mode`}>
                <SelectValue>{messages(RUNTIME_MODE_LABELS[draft.runtimeMode])}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {(Object.keys(RUNTIME_MODE_LABELS) as RuntimeMode[]).map((mode) => (
                  <SelectItem key={mode} value={mode} label={messages(RUNTIME_MODE_LABELS[mode])}>
                    {messages(RUNTIME_MODE_LABELS[mode])}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {correction && !runtimeLocked ? (
              <p className="text-xs text-muted-foreground">
                {gt`Applies only where the Bot is not created yet. Already created, with their current approval mode: ${{ hosts: createdHosts.map((host) => environmentLabel(host.environmentId)).join(", ") }}.`}
              </p>
            ) : null}
          </div>
          {offersCloud ? (
            <div className="space-y-1.5">
              <Label>
                <T>Cloudflare execution</T>
              </Label>
              <Select<BotCreateCloudMode>
                value={effectiveDraft.cloudMode}
                disabled={correction}
                onValueChange={(value) => {
                  if (value) update({ cloudMode: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto min-w-44"
                  aria-label={gt`Cloudflare execution`}
                >
                  <SelectValue>
                    {messages(botCloudModeLabels[effectiveDraft.cloudMode])}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {CLOUD_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode} label={messages(botCloudModeLabels[mode])}>
                      {messages(botCloudModeLabels[mode])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <p className="text-xs text-muted-foreground">
                {cloudModeHint[effectiveDraft.cloudMode]}
              </p>
            </div>
          ) : null}
        </div>
      </BotsPane>

      {correction ? null : (
        <BotsPane aria-label={gt`Install on`}>
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-foreground">
              <T>Install on</T>
            </h3>
            <InlineButton
              tone="muted"
              onClick={() =>
                update({
                  hosts: [
                    ...draft.hosts,
                    ...hosts
                      .filter(
                        (host) =>
                          !selected.has(host.environmentId) &&
                          readinessOf(host.environmentId) === "ready",
                      )
                      .map((host) =>
                        emptyCreateHost(host.environmentId, defaultProjectId(host.environmentId)),
                      ),
                  ],
                })
              }
            >
              <T>All available</T>
            </InlineButton>
          </div>
          <ul className="mt-2 divide-y divide-border/50">
            {hosts.map((host) => {
              const readiness = readinessOf(host.environmentId);
              const checked = selected.has(host.environmentId);
              return (
                <li key={host.environmentId} className="flex min-w-0 items-center gap-3 py-2">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 has-disabled:cursor-default">
                    <Checkbox
                      checked={checked}
                      disabled={!checked && readiness !== "ready"}
                      onCheckedChange={() => toggleHost(host.environmentId)}
                    />
                    <EnvironmentMachineIcon
                      kind={host.machine}
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="min-w-0 truncate text-sm text-foreground">{host.label}</span>
                  </label>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {readiness !== "ready"
                      ? readinessText[readiness]
                      : effectiveDraft.cloudMode !== "local" && !hostFacts(host.environmentId).cloud
                        ? gt`Cloudflare not configured`
                        : `${gt`Starts paused`}${
                            hostFacts(host.environmentId).timeZone
                              ? ` · ${scheduleTimeZoneLabel(hostFacts(host.environmentId).timeZone)}`
                              : ""
                          }`}
                  </span>
                  {readiness === "unsupported" && onUseSingleHostEditor ? (
                    <InlineButton
                      tone="muted"
                      onClick={() => onUseSingleHostEditor(host.environmentId)}
                    >
                      <T>Set up here only</T>
                    </InlineButton>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">
            <T>
              Creates one Bot with a paused installation on each chosen environment. Choose each
              environment's project, model and triggers below. Triggers are copied only when you
              ask, and secrets never are.
            </T>
          </p>
        </BotsPane>
      )}

      {effectiveDraft.hosts.map((host) => {
        const facts = hostFacts(host.environmentId);
        const projects = projectsOn(host.environmentId);
        const zone = scheduleTimeZoneLabel(facts.timeZone);
        const others = draft.hosts.filter((entry) => entry.environmentId !== host.environmentId);
        return (
          <BotsPane
            key={host.environmentId}
            aria-label={gt`Settings for ${{ host: environmentLabel(host.environmentId) }}`}
          >
            <div className="flex items-center gap-1.5">
              <EnvironmentMachineIcon
                kind={hostOf(host.environmentId)?.machine ?? "server"}
                aria-hidden
                className="size-4 text-muted-foreground"
              />
              <h3 className="min-w-0 truncate text-sm font-semibold text-foreground">
                {environmentLabel(host.environmentId)}
              </h3>
              {correction ? (
                <InlineButton
                  tone="muted"
                  className="ms-auto"
                  onClick={() => toggleHost(host.environmentId)}
                >
                  <T>Leave out</T>
                </InlineButton>
              ) : null}
              {readinessOf(host.environmentId) !== "ready" ? (
                <span className="text-xs text-warning-foreground">
                  {
                    readinessText[
                      readinessOf(host.environmentId) as Exclude<CreateHostReadiness, "ready">
                    ]
                  }
                </span>
              ) : null}
            </div>
            {host.created ? (
              <p className="mt-1 text-xs text-muted-foreground">
                <T>The Bot already exists here. Only its remaining triggers are sent.</T>
              </p>
            ) : (
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>
                    <T>Project</T>
                  </Label>
                  <Select<string>
                    value={host.projectId || null}
                    onValueChange={(value) => {
                      if (value) updateHost(host.environmentId, { projectId: value as ProjectId });
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full min-w-0"
                      aria-label={gt`Project on ${{ host: environmentLabel(host.environmentId) }}`}
                    >
                      <SelectValue>
                        {projects.find((project) => project.id === host.projectId)?.title ??
                          gt`Choose project`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id} label={project.title}>
                          {project.isScratch ? gt`No project` : project.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>
                    <T>Model</T>
                  </Label>
                  <HostModelField
                    environmentId={host.environmentId}
                    projectId={host.projectId || null}
                    value={host.modelSelection ?? defaultModelFor(host)}
                    onChange={(modelSelection) =>
                      updateHost(host.environmentId, { modelSelection })
                    }
                  />
                </div>
                {facts.fallbackModel ? (
                  <div className="space-y-1.5">
                    <Label>
                      <T>Fallback model</T>
                    </Label>
                    <div className="flex items-center gap-1.5">
                      <HostModelField
                        environmentId={host.environmentId}
                        projectId={host.projectId || null}
                        value={
                          host.fallbackModelSelection ??
                          host.modelSelection ??
                          defaultModelFor(host)
                        }
                        ariaLabel={gt`Fallback model`}
                        valueLabel={
                          host.fallbackModelSelection
                            ? undefined
                            : gt({ context: "no fallback model" })`None`
                        }
                        onChange={(fallbackModelSelection) =>
                          updateHost(host.environmentId, { fallbackModelSelection })
                        }
                      />
                      {host.fallbackModelSelection ? (
                        <SettingResetButton
                          ariaLabel={gt`Clear fallback model`}
                          tooltip={gt`Clear fallback model`}
                          onClick={() =>
                            updateHost(host.environmentId, { fallbackModelSelection: undefined })
                          }
                        />
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {facts.runtimeDenial ? (
                  <p className="text-xs text-warning-foreground sm:col-span-2">
                    {facts.runtimeDenial}
                  </p>
                ) : null}
              </div>
            )}
            <div className="mt-3 flex items-center justify-between gap-3">
              <h4 className="text-xs font-medium text-muted-foreground">
                <T>Automatic runs</T>
                {zone ? ` · ${gt`times in ${{ zone }}`}` : ""}
              </h4>
              <InlineButton
                onClick={() =>
                  setEditing({
                    environmentId: host.environmentId,
                    draft: createEmptyBotTriggerDraft(randomUUID, { mode: "interval", nowMs }),
                    isNew: true,
                  })
                }
              >
                <PlusIcon aria-hidden className="size-3" />
                <T>Add trigger</T>
              </InlineButton>
            </div>
            {host.triggers.length === 0 ? (
              <p className="mt-1 text-xs text-muted-foreground">
                <T>On demand only</T>
              </p>
            ) : (
              <ul className="mt-1 divide-y divide-border/50">
                {host.triggers.map((trigger) => {
                  const preview = computeBotTriggerDraftPreview(trigger, {
                    nowMs,
                    bot: previewBot,
                    hostTimeZone: facts.timeZone,
                    webhookPolicyBlock: facts.webhookDenial,
                  });
                  const mirror = mirrorText(host, trigger);
                  const targets = others.flatMap((other) => {
                    const kind = triggerCopyKind(
                      routed,
                      host.environmentId,
                      trigger,
                      other.environmentId,
                    );
                    return kind === "present" ? [] : [{ environmentId: other.environmentId, kind }];
                  });
                  return (
                    <li
                      key={trigger.id}
                      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-foreground">
                          {titleOf(host, trigger)}
                          {trigger.enabled ? "" : ` · ${gt`Off`}`}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {gt`After you resume the Bot: ${{
                            preview: previewText(gt, preview, {
                              nowMs,
                              locale,
                              timestampFormat,
                              resolve: messages,
                            }),
                          }}`}
                        </span>
                        {mirror ? (
                          <span className="block text-xs text-muted-foreground">{mirror}</span>
                        ) : null}
                        {needsSecret(trigger) ? (
                          <span className="block text-xs text-warning-foreground">
                            <T>Enter this environment's signing secret. It is never copied.</T>
                          </span>
                        ) : null}
                      </span>
                      <InlineButton
                        tone="muted"
                        onClick={() =>
                          setEditing({
                            environmentId: host.environmentId,
                            draft: trigger,
                            isNew: false,
                          })
                        }
                      >
                        <T>Edit</T>
                      </InlineButton>
                      {targets.length > 0 ? (
                        <Select<EnvironmentId>
                          value={null}
                          onValueChange={(target) => {
                            if (!target) return;
                            update({
                              hosts: copyTriggerTo(
                                routed,
                                host.environmentId,
                                trigger,
                                target,
                                ScheduledTaskId.make(randomUUID()),
                              ).hosts,
                            });
                          }}
                        >
                          <SelectTrigger
                            size="xs"
                            className="w-auto min-w-0"
                            aria-label={gt`Copy trigger to`}
                          >
                            <SelectValue>{gt`Copy to…`}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {targets.map((target) => {
                              const label =
                                target.kind === "mirror"
                                  ? gt`Mirror on ${{ host: environmentLabel(target.environmentId) }}`
                                  : gt`Copy to ${{ host: environmentLabel(target.environmentId) }}`;
                              return (
                                <SelectItem
                                  key={target.environmentId}
                                  value={target.environmentId}
                                  label={label}
                                >
                                  {label}
                                </SelectItem>
                              );
                            })}
                          </SelectPopup>
                        </Select>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {others.length > 0 && host.triggers.some((trigger) => trigger.signatureEnabled) ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {effectiveDraft.cloudMode === "any" ? (
                  <T>
                    Copies never include a signing secret. Enter it on each environment; mirrors
                    need the same secret on every copy.
                  </T>
                ) : (
                  <T>Copies never include a signing secret. Enter it on each environment.</T>
                )}
              </p>
            ) : null}
          </BotsPane>
        );
      })}

      <div className="space-y-2 px-3 sm:px-4">
        {!built.ok && (draft.name.trim() || draft.hosts.length > 0) ? (
          <ul role="status" className="space-y-0.5 text-xs text-warning-foreground">
            {built.issues.map((issue) => (
              <li key={JSON.stringify(issue)}>{issueText(issue)}</li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="me-auto text-xs text-muted-foreground">
            {draft.hosts.length === 1
              ? gt`1 environment · starts paused`
              : draft.hosts.length > 0
                ? gt`${{ count: draft.hosts.length }} environments · starts paused`
                : gt`No environments chosen`}
          </span>
          <Button size="xs" variant="ghost" onClick={onCancel}>
            <T>Discard</T>
          </Button>
          <Button
            size="xs"
            disabled={!built.ok}
            onClick={() => onSessionChange({ ...session, stage: "review" })}
          >
            <T>Review</T>
          </Button>
        </div>
      </div>

      {editing !== null && editingHost ? (
        <Dialog
          open
          disablePointerDismissal
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        >
          <DialogPopup className="max-w-xl">
            {!editing.isNew &&
            mirrorPeers(routed, editing.environmentId, editing.draft).length > 0 ? (
              <p className="px-6 pt-4 text-xs text-muted-foreground">
                {gt`Changes also apply to the mirrors on ${{
                  hosts: mirrorPeers(routed, editing.environmentId, editing.draft)
                    .map(environmentLabel)
                    .join(", "),
                }}. Each keeps its own signing secret.`}
              </p>
            ) : null}
            <BotTriggerDraftEditor
              environmentId={editing.environmentId}
              botName={draft.name.trim() || gt`New Bot`}
              environmentLabel={environmentLabel(editing.environmentId)}
              botEnabled={false}
              initialDraft={editing.draft}
              isNew={editing.isNew}
              liveTask={null}
              timeZone={hostFacts(editing.environmentId).timeZone}
              offersOnce={hostFacts(editing.environmentId).offersOnce}
              webhookDenial={hostFacts(editing.environmentId).webhookDenial}
              fullAccess={draft.runtimeMode === "full-access"}
              submitLabel={editing.isNew ? gt`Add trigger` : gt`Done`}
              onCancel={() => setEditing(null)}
              onRemove={
                editing.isNew
                  ? undefined
                  : () => {
                      updateHost(editing.environmentId, {
                        triggers: editingHost.triggers.filter(
                          (trigger) => trigger.id !== editing.draft.id,
                        ),
                      });
                      setEditing(null);
                    }
              }
              onApply={(next) => {
                update({ hosts: applyTriggerEdit(routed, editing.environmentId, next).hosts });
                setEditing(null);
              }}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}

function HostModelField({
  environmentId,
  projectId,
  value,
  ariaLabel,
  valueLabel,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
  readonly ariaLabel?: string | undefined;
  /** Shown instead of the model's name. */
  readonly valueLabel?: string | undefined;
  readonly onChange: (value: ModelSelection) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const instanceEntries = providerInstanceEntriesFor(providers, settings, projectId);
  const activeInstanceId =
    value?.instanceId ?? instanceEntries[0]?.instanceId ?? ("" as ProviderInstanceId);
  const activeModel = value?.model ?? "";
  return (
    <ProviderModelPicker
      environmentId={environmentId}
      activeInstanceId={activeInstanceId}
      model={activeModel}
      lockedProvider={null}
      instanceEntries={instanceEntries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(
        settings,
        providers,
        activeInstanceId,
        activeModel,
      )}
      isComposerOwned={false}
      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
      {...(ariaLabel === undefined ? {} : { triggerAriaLabel: ariaLabel })}
      {...(valueLabel === undefined ? {} : { triggerLabel: valueLabel })}
      onInstanceModelChange={(instanceId, model) =>
        onChange(createModelSelection(instanceId, model))
      }
    />
  );
}

type Translate = ReturnType<typeof useGT>;

/** Preview codes in words. Never promises which host wins, or when an event arrives. */
function previewText(
  gt: Translate,
  preview: BotTriggerPreview,
  format: Parameters<typeof formatBotTriggerForecastSlot>[1],
): string {
  const zone = preview.timeZone
    ? `${scheduleTimeZoneLabel(preview.timeZone.id) ?? preview.timeZone.id}${
        preview.timeZone.source === "device" ? ` (${gt`this device's zone`})` : ""
      }`
    : undefined;
  const slots = preview.slots
    .slice(0, 2)
    .map((slot) => {
      const { day, time } = formatBotTriggerForecastSlot(new Date(slot.atMs), {
        ...format,
        timeZone: preview.timeZone?.id,
      });
      return `${day} ${time}`.trim();
    })
    .join(", ");
  // Never names which environment wins a cloud-any run.
  const route =
    preview.dispatch === "cloud_pinned"
      ? ` · ${gt`scheduled in the cloud for this environment`}`
      : preview.dispatch === "cloud_any"
        ? ` · ${gt`scheduled in the cloud, run by one eligible environment`}`
        : "";
  switch (preview.state) {
    case "invalid":
      return gt`Fix this trigger before saving.`;
    case "blocked":
      return preview.policyBlock ?? gt`Blocked by policy.`;
    case "paused_bot":
      return gt`Paused with the Bot.`;
    case "paused_trigger":
      return gt`Off.`;
    case "scheduled":
    case "due":
    case "running":
      return (zone ? gt`Next ${{ slots }} · ${{ zone }}` : gt`Next ${{ slots }}`) + route;
    case "consumed":
      return gt`Already ran.`;
    case "elapsed":
      return gt`This time has passed.`;
    case "unscheduled":
      return gt`No next run.`;
    case "on_request":
      return (
        (preview.webhook?.signed
          ? gt`Runs on each signed webhook request. The URL appears after saving.`
          : gt`Runs on each webhook request. The URL appears after saving.`) + route
      );
    case "on_event":
      return preview.event?.event === "git.remote_ref.updated"
        ? gt`Runs when ${{ ref: preview.event.ref ?? "HEAD" }} changes on the remote, as seen by this environment.`
        : gt`Runs when this environment reports low disk space.`;
  }
}

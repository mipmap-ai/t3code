import { useAtomValue } from "@effect/atom-react";
import {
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
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  DEFAULT_SERVER_SETTINGS,
  managedRuntimeModeDenial,
  ScheduledTaskId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type RuntimeMode,
  type ScheduledTaskListResult,
} from "@t3tools/contracts";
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
import {
  matchesScheduledTaskScope,
  scheduledTaskDefaultModel,
} from "../scheduledTasksSettings.logic";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settingsLayout";
import { useSettingsScope } from "../SettingsScopeContext";
import { RUNTIME_MODE_LABELS } from "./botConfigure.logic";
import { BotMutationProgress } from "./BotMutationProgress";
import {
  buildCreateRequest,
  correctCreateDraft,
  createHostReadiness,
  emptyCreateHost,
  isCreateContext,
  linkPlanToDrafts,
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

/** One New Bot setup, kept by the Bots page while the user moves around Settings. */
export interface BotCreateSession {
  readonly draft: BotCreateDraft;
  readonly stage: "edit" | "review";
  /** The reviewed plan this setup sent; its progress lives in the mutation store. */
  readonly planId: string | null;
}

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
      facts.settings,
      project,
      providerInstanceEntriesFor(facts.providers, facts.settings, project?.id ?? null),
    );
  };
  const titleOf = (host: BotCreateHost, trigger: BotTriggerDraft) =>
    resolveBotTriggerTitle(trigger, host.triggers, {
      nowMs,
      timeZone: hostFacts(host.environmentId).timeZone,
      locale,
      timestampFormat,
      resolve: messages,
    });
  // A host without a chosen project uses its first project in scope; Review names it.
  const effectiveDraft: BotCreateDraft = {
    ...draft,
    hosts: draft.hosts.map((host) =>
      host.projectId ? host : { ...host, projectId: defaultProjectId(host.environmentId) },
    ),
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
          nowMs,
          resolve: messages,
        }) ?? undefined,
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
      case "runtime":
        return `${environmentLabel(issue.environmentId)}: ${issue.message}`;
      case "trigger":
        return issue.message
          ? `${environmentLabel(issue.environmentId)}: ${issue.message}`
          : gt`Fix the triggers on ${{ host: environmentLabel(issue.environmentId) }}.`;
    }
  };

  const correction = draft.hosts.some((host) => host.created);
  const landResult = (progress: Awaited<ReturnType<typeof run>>) => {
    if (progress === null) return;
    const done = progress.plan.hosts.every((host) =>
      host.steps.every((step) => {
        const record = progress.records.get(step.operationId);
        return record?.status === "answered" && record.result.status === "applied";
      }),
    );
    if (done) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Bot set up`,
          description: correction
            ? gt`The remaining steps saved.`
            : gt`Created on ${{ count: progress.plan.hosts.length }} environments. It starts paused.`,
        }),
      );
      onFinished(draft.logicalBotId);
    }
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
    const context = isCreateContext(entry.context) ? entry.context : null;
    return (
      <BotMutationProgress
        entry={entry}
        title={gt`Setting up “${{ name: draft.name.trim() || gt`New Bot` }}”`}
        destinations={destinations}
        environmentLabel={environmentLabel}
        onRetry={() => void run(entry.progress.plan.planId, destinations).then(landResult)}
        onCorrect={
          context
            ? () => {
                const next = correctCreateDraft(context, entry.progress);
                void browserBotMutationStore()
                  .discard(entry.progress.plan.planId)
                  .then(() => onSessionChange({ draft: next, stage: "edit", planId: null }));
              }
            : undefined
        }
        onDiscarded={() => onSessionChange({ ...session, stage: "edit", planId: null })}
      />
    );
  }

  const send = async () => {
    if (!built.ok || sending) return;
    const planId = randomUUID();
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
    setSending(true);
    try {
      await browserBotMutationStore().begin(
        startBotMutationProgress(planned.plan),
        planned.credentials,
        context,
      );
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
    onSessionChange({ ...session, planId });
    const progress = await run(planId, destinations);
    setSending(false);
    landResult(progress);
  };

  const selected = new Set(draft.hosts.map((host) => host.environmentId));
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
                      ? gt`Bot already created here`
                      : gt`Create “${{ name: draft.name.trim() }}” paused · ${{ project: project?.title ?? "" }} · ${{ model: model?.model ?? "" }}`}
                  </p>
                  {host.triggers.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>On demand only</T>
                    </p>
                  ) : (
                    <ul className="space-y-0.5">
                      {host.triggers.map((trigger) => (
                        <li key={trigger.id} className="text-xs text-foreground">
                          {gt`Add trigger “${{ title: titleOf(host, trigger) }}”`}
                          <span className="text-muted-foreground">
                            {` · ${gt`after you resume the Bot:`} ${previewText(
                              gt,
                              computeBotTriggerDraftPreview(trigger, {
                                nowMs,
                                bot: { enabled: true },
                                hostTimeZone: facts.timeZone,
                                webhookPolicyBlock: facts.webhookDenial,
                              }),
                              { nowMs, locale, timestampFormat, resolve: messages },
                            )}`}
                          </span>
                        </li>
                      ))}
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
          <Button size="xs" disabled={sending} onClick={() => void send()}>
            {correction
              ? gt`Send remaining steps`
              : gt`Create on ${{ count: draft.hosts.length }} environments`}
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
              disabled={correction}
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
          </div>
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
                    {readiness === "ready" ? gt`Starts paused` : readinessText[readiness]}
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
              environment's project, model and triggers below. No triggers or secrets are copied.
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
                    bot: { enabled: true },
                    hostTimeZone: facts.timeZone,
                    webhookPolicyBlock: facts.webhookDenial,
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
                      {others.length > 0 ? (
                        <Select<EnvironmentId>
                          value={null}
                          onValueChange={(target) => {
                            if (!target) return;
                            const destination = draft.hosts.find(
                              (entry) => entry.environmentId === target,
                            );
                            if (!destination) return;
                            // Each environment signs with its own secret, entered there.
                            const copy: BotTriggerDraft = {
                              ...trigger,
                              id: ScheduledTaskId.make(randomUUID()),
                              signatureSecret: "",
                              dirty: true,
                              persisted: false,
                            };
                            updateHost(target, { triggers: [...destination.triggers, copy] });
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
                            {others.map((other) => (
                              <SelectItem
                                key={other.environmentId}
                                value={other.environmentId}
                                label={environmentLabel(other.environmentId)}
                              >
                                {environmentLabel(other.environmentId)}
                              </SelectItem>
                            ))}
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
                <T>Copies never include a signing secret. Enter it on each environment.</T>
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
            {draft.hosts.length > 0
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
                const marked = { ...next, dirty: true, persisted: false };
                updateHost(editing.environmentId, {
                  triggers: editing.isNew
                    ? [...editingHost.triggers, marked]
                    : editingHost.triggers.map((trigger) =>
                        trigger.id === marked.id ? marked : trigger,
                      ),
                });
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
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly value: ModelSelection | null;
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
      onInstanceModelChange={(instanceId, model) =>
        onChange(createModelSelection(instanceId, model))
      }
    />
  );
}

type Translate = ReturnType<typeof useGT>;

/** Preview codes in words. Never promises which host wins, or when an event arrives. */
export function previewText(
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
      return zone ? gt`Next ${{ slots }} · ${{ zone }}` : gt`Next ${{ slots }}`;
    case "consumed":
      return gt`Already ran.`;
    case "elapsed":
      return gt`This time has passed.`;
    case "unscheduled":
      return gt`No next run.`;
    case "on_request":
      return preview.webhook?.signed
        ? gt`Runs on each signed webhook request. The URL appears after saving.`
        : gt`Runs on each webhook request. The URL appears after saving.`;
    case "on_event":
      return preview.event?.event === "git.remote_ref.updated"
        ? gt`Runs when ${{ ref: preview.event.ref ?? "HEAD" }} changes on the remote, as seen by this environment.`
        : gt`Runs when this environment reports low disk space.`;
  }
}

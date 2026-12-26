import { useAtomValue } from "@effect/atom-react";
import {
  botConfigurationHosts,
  botHostKey,
  editBotField,
  missingBotReviewHosts,
  reviewBotConfiguration,
  revertBotField,
  saveBotConfiguration,
  sharedBotValues,
  type BotConfigurationHost,
  type BotConfigurationReview,
  type BotConfigurationIds,
  type BotConfigurationPatch,
  type BotFieldScope,
  type BotReviewIssue,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import {
  botConfigurationScopeIssues,
  botConfigurationScopeKey,
  type BotConfigurationScopeIssue,
} from "@t3tools/client-runtime/bot-configuration-scope";
import type { BotFleetHost } from "@t3tools/client-runtime/bot-fleet";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import { isSameNameBotGroup } from "@t3tools/client-runtime/bot-manage-groups";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { cn, randomUUID } from "../../../lib/utils";
import { botConfigurationScopeAtom, botConfigurationProvidersAtom } from "../../../state/botFleet";
import { environmentIdsKey } from "../../../state/environmentAtomList";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { Alert, AlertDescription } from "../../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Badge } from "../../ui/badge";
import { Button, InlineButton } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import {
  canRetrySave,
  canReviewAgain,
  compareReview,
  CONFIGURE_SECTIONS,
  configureFieldState,
  configureSelectionLocked,
  createSaveGuard,
  defaultFieldScope,
  discardSummary,
  displayFieldValue,
  FIELD_CHOICES,
  FIELD_LABELS,
  findOptionDescriptor,
  heldRetryHosts,
  hostAvailability,
  installationKeyLabel,
  landSaveProgress,
  linkEnvironmentLabel,
  modelChoices,
  modelName,
  modelOptionDescriptors,
  previewFieldEdit,
  previewReview,
  progressRows,
  rebaseConfigureDraft,
  releaseConfigureSelection,
  repairWaits,
  reportedProviders,
  reviewFingerprint,
  reviewRows,
  reviewWritesAnything,
  scopeChoices,
  selectAllConfigureHosts,
  startConfigureSession,
  toggleConfigureHost,
  withModelOption,
  type ConfigureSession,
  type HostAvailability,
  type ProgressState,
  type ReviewCell,
} from "./botConfigure.logic";
import type { BotRow, BotRowInstallation } from "./botsFleet.logic";
import { BotsPane } from "./BotsParts";

const SAVE_IDS: BotConfigurationIds = {
  newGroupId: randomUUID,
  newOperationId: randomUUID,
};

type SessionUpdate = (
  update: (current: ConfigureSession | undefined) => ConfigureSession | null | undefined,
) => void;

/**
 * Edits the shared settings of one logical Bot across the installations this client can write.
 * Every write goes to the exact installation the frozen review names; host-local settings stay in
 * each environment's own editor.
 */
export function BotConfigure({
  row,
  fleetHosts,
  enabledEnvironmentIds,
  environmentLabels,
  session,
  updateSession,
  onOpenHostSettings,
  onSaved,
  onBack,
}: {
  readonly row: BotRow;
  readonly fleetHosts: readonly BotFleetHost[];
  /** Every enabled host, so a link to a Bot the current filter hides is still found. */
  readonly enabledEnvironmentIds: readonly EnvironmentId[];
  /** Every known environment's name, for link members outside this Bot's visible installations. */
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly session: ConfigureSession | undefined;
  readonly updateSession: SessionUpdate;
  readonly onOpenHostSettings: (installation: BotRowInstallation) => void;
  readonly onSaved: (hosts: readonly string[]) => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const installationIds = [
    ...new Set(row.installations.map((entry) => entry.health.environmentId)),
  ];
  const providerLists = useAtomValue(
    botConfigurationProvidersAtom(environmentIdsKey(installationIds)),
  );
  const providers = reportedProviders(installationIds, providerLists);
  const scopeCatalogs = useAtomValue(
    botConfigurationScopeAtom(botConfigurationScopeKey(enabledEnvironmentIds)),
  );
  const [saveGuard] = useState(createSaveGuard);
  const patch = useAtomCommand(serverEnvironment.patchBotConfig, {
    label: "bot configuration patch",
    reportFailure: false,
  });

  const hosts = botConfigurationHosts(row.health, fleetHosts, providers);
  const current = session ?? startConfigureSession(hosts);
  const update = (change: (value: ConfigureSession) => ConfigureSession | null) =>
    updateSession((value) => change(value ?? startConfigureSession(hosts)));

  const installationOf = (key: string) =>
    row.installations.find(
      (entry) => installationKey(entry.health.environmentId, entry.health.botId) === key,
    );
  const labelOf = (key: string) =>
    installationOf(key)?.label ??
    installationKeyLabel(key, row.installations, environmentLabels) ??
    gt`Unavailable environment`;
  const environmentLabel = (environmentId: EnvironmentId) =>
    linkEnvironmentLabel(environmentId, row.installations, environmentLabels) ??
    gt`another environment`;
  const list = (keys: readonly string[]) => keys.map(labelOf).join(", ");

  const scopeIssues = botConfigurationScopeIssues(current.draft, hosts, scopeCatalogs);
  const live = previewReview(current.draft, hosts);
  const dirty = Object.keys(current.draft.edits).length > 0;

  const send = async (step: BotConfigurationPatch): Promise<BotConfigPatchResult> => {
    const result = await patch({ environmentId: step.environmentId, input: step.input });
    if (result._tag === "Success") return result.value;
    throw new Error(String(squashAtomCommandFailure(result)));
  };

  const save = () =>
    saveGuard(async () => {
      const review = current.review;
      // A hidden or unread link member could be stranded; nothing is sent until it is known.
      if (!review || current.saving || scopeIssues.length > 0) return;
      // Saving now would stop on the missing host and drop operations it may already have applied.
      if (missingBotReviewHosts(review, current.progress, hosts).length > 0) return;
      updateSession((value) => (value?.review === review ? { ...value, saving: true } : undefined));
      try {
        const progress = await saveBotConfiguration(
          review,
          hosts,
          send,
          SAVE_IDS,
          current.progress ?? undefined,
        );
        updateSession((value) => landSaveProgress(value, review, progress));
        if (progress.complete) onSaved(progress.applied);
      } catch (error) {
        updateSession((value) => landSaveProgress(value, review, null));
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Bots`,
            description: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    });

  // Each handler re-checks the session it lands on, so a stale click never replans retryable
  // progress (dropping its frozen operations and deferred repairs) or clears a newer session.
  const reviewAgain = () =>
    updateSession((value) => {
      if (value === undefined || !canReviewAgain(value)) return undefined;
      const draft = rebaseConfigureDraft(value.draft, hosts);
      return {
        ...value,
        draft,
        stage: "review",
        review: reviewBotConfiguration(draft, hosts, SAVE_IDS),
        progress: null,
      };
    });

  const issueText = (issue: BotReviewIssue | BotConfigurationScopeIssue): string => {
    switch (issue.kind) {
      case "missing":
        return gt`${{ host: labelOf(issue.key) }} no longer runs this Bot.`;
      case "unsupported":
        return gt`${{ host: labelOf(issue.key) }} needs an update before it can be edited with other environments.`;
      case "stale":
        return gt`${{ host: labelOf(issue.key) }} is disconnected. Reconnect it or leave it out.`;
      case "offline":
        return gt`${{ host: labelOf(issue.key) }} is offline. Reconnect it or leave it out.`;
      case "denied":
        return gt`You can't edit Bots on ${{ host: labelOf(issue.key) }}.`;
      case "drift":
        return gt`${{ field: fieldLabel(issue.field) }} changed on ${{ host: labelOf(issue.key) }} since you started editing.`;
      case "required":
        return gt`${{ field: fieldLabel(issue.field) }} needs a value.`;
      case "invalid":
        return gt`${{ field: fieldLabel(issue.field) }} has a value environments can't store.`;
      case "model-unverified":
        return gt`${{ host: labelOf(issue.key) }} hasn't reported its models, so ${{ model: modelName(hosts, providers, issue.model) }} can't be checked there.`;
      case "model-unavailable":
        return gt`${{ model: modelName(hosts, providers, issue.model) }} isn't available on ${{ host: labelOf(issue.key) }}.`;
      case "option-unavailable":
        return gt`${{ host: labelOf(issue.key) }} doesn't offer the chosen ${{ option: findOptionDescriptor(hosts, providers, issue.model, issue.optionId)?.label ?? issue.optionId }} for ${{ model: modelName(hosts, providers, issue.model) }}.`;
      case "outside-scope":
        return gt`${{ field: fieldLabel(issue.field) }} is linked with a Bot on ${{ host: environmentLabel(issue.environmentId) }} that the current filter hides. Clear the filter to edit it.`;
      case "membership-unknown":
        return issue.loading
          ? gt`Checking links for ${{ field: fieldLabel(issue.field) }} on ${{ host: environmentLabel(issue.environmentId) }}…`
          : gt`Reconnect ${{ host: environmentLabel(issue.environmentId) }} to check its links for ${{ field: fieldLabel(issue.field) }}.`;
    }
  };
  const resolve = useMessages();
  const fieldLabel = (field: SharedBotField) => resolve(FIELD_LABELS[field]);
  const optionLabel = (model: string) => (id: string, value: string | boolean) => {
    const descriptor = findOptionDescriptor(hosts, providers, model, id);
    if (!descriptor) return `${id}: ${String(value)}`;
    if (descriptor.type === "boolean")
      return `${descriptor.label}: ${value ? gt({ context: "Bot setting" })`On` : gt({ context: "Bot setting" })`Off`}`;
    return `${descriptor.label}: ${descriptor.options.find((choice) => choice.id === value)?.label ?? String(value)}`;
  };
  const display = (field: SharedBotField, value: unknown) =>
    displayFieldValue(field, value, {
      resolve,
      modelName: (model) => modelName(hosts, providers, model),
      optionLabel:
        field === "modelSelection" ? optionLabel((value as SharedBotModel).model) : undefined,
    });
  const valueOf = (key: string, field: SharedBotField) => {
    const host = hosts.find((entry) => botHostKey(entry) === key);
    return host ? sharedBotValues(host.bot)[field] : undefined;
  };

  const comparing = current.stage === "compare";
  const shownReview = comparing ? compareReview(current.draft, hosts) : current.review;
  if ((current.stage === "review" || comparing) && shownReview) {
    return (
      <ConfigureReview
        session={current}
        review={shownReview}
        compare={comparing}
        dirty={dirty}
        hosts={hosts}
        liveFingerprint={reviewFingerprint(live, hosts)}
        scopeIssues={scopeIssues}
        labelOf={labelOf}
        display={display}
        valueOf={valueOf}
        issueText={issueText}
        onEdit={() =>
          updateSession((value) =>
            value === undefined || !canReviewAgain(value)
              ? undefined
              : { ...value, stage: "edit", review: null, progress: null },
          )
        }
        onDiscard={() => {
          updateSession((value) => (value === current ? null : undefined));
          onBack();
        }}
        onSave={() => void save()}
        onReviewAgain={reviewAgain}
        onBack={onBack}
      />
    );
  }

  const selected = current.draft.selected;
  const availabilityText: Record<Exclude<HostAvailability, "ready">, string> = {
    unsupported: gt`Needs an update to edit with other environments`,
    stale: gt`Disconnected · last-known values`,
    offline: gt`Offline · last-known values`,
    denied: gt`View only`,
  };
  const knownKeys = new Set(hosts.map(botHostKey));
  const missingSelected = selected.filter((key) => !knownKeys.has(key));

  return (
    <ConfigureEditor
      key={row.logicalBotId}
      row={row}
      hosts={hosts}
      providers={providers}
      session={current}
      dirty={dirty}
      affected={live.hosts.length}
      scopeIssues={scopeIssues}
      missingSelected={missingSelected}
      availabilityText={availabilityText}
      labelOf={labelOf}
      list={list}
      installationOf={installationOf}
      display={display}
      issueText={issueText}
      onToggleHost={(key) =>
        update((value) => ({ ...value, draft: toggleConfigureHost(value.draft, hosts, key) }))
      }
      onSelectAll={() =>
        update((value) => ({ ...value, draft: selectAllConfigureHosts(value.draft, hosts) }))
      }
      onReleaseSelection={() =>
        update((value) => ({ ...value, draft: releaseConfigureSelection(value.draft, hosts) }))
      }
      onStage={(field, value, scope) =>
        update((session) => ({
          ...session,
          draft: editBotField(session.draft, field, value as never, scope),
        }))
      }
      onRevert={(field) =>
        update((session) => ({ ...session, draft: revertBotField(session.draft, field) }))
      }
      onDiscard={() => updateSession(() => null)}
      onReview={() =>
        update((value) =>
          Object.keys(value.draft.edits).length === 0
            ? { ...value, stage: "compare", review: null, progress: null }
            : {
                ...value,
                stage: "review",
                review: reviewBotConfiguration(value.draft, hosts, SAVE_IDS),
                progress: null,
              },
        )
      }
      onOpenHostSettings={onOpenHostSettings}
    />
  );
}

function ConfigureEditor({
  row,
  hosts,
  providers,
  session,
  dirty,
  affected,
  scopeIssues,
  missingSelected,
  availabilityText,
  labelOf,
  list,
  installationOf,
  display,
  issueText,
  onToggleHost,
  onSelectAll,
  onReleaseSelection,
  onStage,
  onRevert,
  onDiscard,
  onReview,
  onOpenHostSettings,
}: {
  readonly row: BotRow;
  readonly hosts: readonly BotConfigurationHost[];
  readonly providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
  readonly session: ConfigureSession;
  readonly dirty: boolean;
  readonly affected: number;
  readonly scopeIssues: readonly BotConfigurationScopeIssue[];
  readonly missingSelected: readonly string[];
  readonly availabilityText: Record<Exclude<HostAvailability, "ready">, string>;
  readonly labelOf: (key: string) => string;
  readonly list: (keys: readonly string[]) => string;
  readonly installationOf: (key: string) => BotRowInstallation | undefined;
  readonly display: (field: SharedBotField, value: unknown) => string;
  readonly issueText: (issue: BotConfigurationScopeIssue) => string;
  readonly onToggleHost: (key: string) => void;
  readonly onSelectAll: () => void;
  readonly onReleaseSelection: () => void;
  readonly onStage: (field: SharedBotField, value: unknown, scope: BotFieldScope) => void;
  readonly onRevert: (field: SharedBotField) => void;
  readonly onDiscard: () => void;
  readonly onReview: () => void;
  readonly onOpenHostSettings: (installation: BotRowInstallation) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [open, setOpen] = useState<SharedBotField | null>(null);
  const { draft } = session;
  const selected = draft.selected;
  const ready = hosts.filter((host) => hostAvailability(host) === "ready").map(botHostKey);
  const allReadySelected = ready.length > 0 && ready.every((key) => selected.includes(key));
  const writableSelected = selected.filter((key) => ready.includes(key));
  const known = new Set(hosts.map(botHostKey));
  const liveSelected = selected.filter((key) => known.has(key));
  // Staged edits were planned for these destinations; they never move without a discard.
  const locked = configureSelectionLocked(draft, open !== null);

  return (
    <div className="space-y-4">
      {scopeIssues.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            <ul className="space-y-1">
              {scopeIssues.map((issue) => (
                <li key={`${issue.kind}:${issue.environmentId}:${issue.field}:${issue.groupId}`}>
                  {issueText(issue)}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        title={gt`Environments`}
        description={
          dirty
            ? gt`Environments are fixed while changes are staged, so your edits stay on the environments you chose. Discard the edits to pick different ones.`
            : ready.length === 0
              ? gt`No environment can take shared edits right now. Open an environment's settings to edit it on its own.`
              : gt`Editing ${{ count: writableSelected.length }} of ${{ total: hosts.length }} environments. Project, skills, MCP tool, avatar, cloud and availability stay on each environment; open its settings to change them.`
        }
        headerAction={
          dirty ? (
            <InlineButton tone="muted" disabled={open !== null} onClick={onReleaseSelection}>
              <T>Discard edits to change environments</T>
            </InlineButton>
          ) : ready.length > 1 ? (
            <InlineButton tone="muted" disabled={locked || allReadySelected} onClick={onSelectAll}>
              {allReadySelected ? <T>All selected</T> : <T>Select all</T>}
            </InlineButton>
          ) : null
        }
      >
        {hosts.map((host) => {
          const key = botHostKey(host);
          const availability = hostAvailability(host);
          const checked = selected.includes(key);
          const installation = installationOf(key);
          // A host that stopped being writable can still be left out, never newly added.
          const disabled =
            locked ||
            (checked && liveSelected.length === 1) ||
            (!checked && availability !== "ready");
          return (
            <div key={key} className="flex min-w-0 items-center gap-3 px-3 py-2.5 sm:px-4">
              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 has-disabled:cursor-default">
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  onCheckedChange={() => onToggleHost(key)}
                />
                <EnvironmentMachineIcon
                  kind={installation?.host?.machine ?? "server"}
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {labelOf(key)}
                  </span>
                  {availability !== "ready" ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {availabilityText[availability]}
                    </span>
                  ) : null}
                </span>
              </label>
              {installation?.writable ? (
                <InlineButton
                  tone="muted"
                  aria-label={gt`Open ${{ name: row.name }} settings on ${{ host: installation.label }}`}
                  onClick={() => onOpenHostSettings(installation)}
                >
                  <T>Open settings</T>
                </InlineButton>
              ) : null}
            </div>
          );
        })}
        {missingSelected.map((key) => (
          <div key={key} className="flex min-w-0 items-center gap-3 px-3 py-2.5 sm:px-4">
            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 has-disabled:cursor-default">
              <Checkbox checked disabled={locked} onCheckedChange={() => onToggleHost(key)} />
              <span className="min-w-0 text-sm text-muted-foreground">
                {gt`${{ host: labelOf(key) }} · no longer runs this Bot`}
              </span>
            </label>
          </div>
        ))}
      </SettingsSection>

      {CONFIGURE_SECTIONS.map((section) => (
        <SettingsSection key={section.key} title={resolve(section.title)}>
          {section.fields.map((field) => (
            <ConfigureFieldRow
              key={field}
              field={field}
              hosts={hosts}
              providers={providers}
              session={session}
              open={open === field}
              locked={open !== null && open !== field}
              writable={writableSelected.length > 0}
              linkable={!isSameNameBotGroup(row.logicalBotId)}
              labelOf={labelOf}
              list={list}
              display={display}
              onOpen={() => setOpen(field)}
              onClose={() => setOpen(null)}
              onStage={(value, scope) => {
                onStage(field, value, scope);
                setOpen(null);
              }}
              onRevert={() => onRevert(field)}
            />
          ))}
        </SettingsSection>
      ))}

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border/60 bg-background/95 px-3 py-3 backdrop-blur-sm sm:px-4">
        <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
          {open !== null
            ? gt`Finish editing ${{ field: resolve(FIELD_LABELS[open]).toLocaleLowerCase() }}`
            : dirty
              ? gt`${{ count: affected }} of ${{ total: hosts.length }} environments affected`
              : gt`No pending changes`}
        </p>
        <Button size="xs" variant="ghost" disabled={!dirty || open !== null} onClick={onDiscard}>
          <T>Discard</T>
        </Button>
        <Button size="xs" disabled={open !== null} onClick={onReview}>
          {dirty ? <T>Review changes</T> : <T>Compare</T>}
        </Button>
      </div>
    </div>
  );
}

function ConfigureFieldRow({
  field,
  hosts,
  providers,
  session,
  open,
  locked,
  writable,
  linkable,
  labelOf,
  list,
  display,
  onOpen,
  onClose,
  onStage,
  onRevert,
}: {
  readonly field: SharedBotField;
  readonly hosts: readonly BotConfigurationHost[];
  readonly providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
  readonly session: ConfigureSession;
  readonly open: boolean;
  readonly locked: boolean;
  readonly writable: boolean;
  readonly linkable: boolean;
  readonly labelOf: (key: string) => string;
  readonly list: (keys: readonly string[]) => string;
  readonly display: (field: SharedBotField, value: unknown) => string;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onStage: (value: unknown, scope: BotFieldScope) => void;
  readonly onRevert: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { draft } = session;
  const state = configureFieldState(hosts, draft.selected, field);
  const edit = draft.edits[field];
  const label = resolve(FIELD_LABELS[field]);
  const linkText =
    state.link === "linked"
      ? gt`Linked across ${{ count: state.linkedKeys.length }} environments`
      : state.link === "partial"
        ? gt`Different links`
        : gt`Independent`;
  const scopeText = (scope: BotFieldScope) =>
    scope === "once" || scope === "keepLinks"
      ? gt`applied once`
      : scope === "linked"
        ? gt`selected environments linked`
        : gt`includes linked environments`;
  const description = edit
    ? gt`Changes to ${{ value: display(field, edit.value) }} · ${{ scope: scopeText(edit.scope) }}`
    : state.values.length === 0
      ? gt`No environment selected`
      : state.differs
        ? state.values
            .map(
              (entry) => `${entry.keys.map(labelOf).join(", ")} · ${display(field, entry.value)}`,
            )
            .join("  ·  ")
        : `${display(field, state.values[0]!.value)} · ${linkText}`;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-1.5">
          {label}
          {edit ? (
            <Badge size="sm" variant="info">
              <T>Edited</T>
            </Badge>
          ) : state.differs ? (
            <Badge size="sm" variant="outline">
              <T>Mixed values</T>
            </Badge>
          ) : null}
        </span>
      }
      description={<span className="line-clamp-3 break-words">{description}</span>}
      control={
        open ? null : (
          <>
            {edit ? (
              <Button size="xs" variant="ghost" disabled={locked} onClick={onRevert}>
                <T>Revert</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={locked || !writable}
              aria-label={gt`Edit ${{ field: label }}`}
              onClick={onOpen}
            >
              <T>Edit</T>
            </Button>
          </>
        )
      }
    >
      {open ? (
        <ConfigureFieldEditor
          field={field}
          hosts={hosts}
          providers={providers}
          session={session}
          linkable={linkable}
          labelOf={labelOf}
          list={list}
          display={display}
          onCancel={onClose}
          onStage={onStage}
        />
      ) : null}
    </SettingsRow>
  );
}

const AUTO_SETTLE_CHOICES = ["on", "off", "follow"] as const;
// Option ids are non-empty provider strings, so this never collides with a real choice.
const PROVIDER_DEFAULT = "\u0000default";

function ConfigureFieldEditor({
  field,
  hosts,
  providers,
  session,
  linkable,
  labelOf,
  list,
  display,
  onCancel,
  onStage,
}: {
  readonly field: SharedBotField;
  readonly hosts: readonly BotConfigurationHost[];
  readonly providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
  readonly session: ConfigureSession;
  readonly linkable: boolean;
  readonly labelOf: (key: string) => string;
  readonly list: (keys: readonly string[]) => string;
  readonly display: (field: SharedBotField, value: unknown) => string;
  readonly onCancel: () => void;
  readonly onStage: (value: unknown, scope: BotFieldScope) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const inputId = useId();
  const { draft } = session;
  const selected = draft.selected;
  const state = configureFieldState(hosts, selected, field);
  const staged = draft.edits[field];
  const single = !state.differs && state.values.length > 0 ? state.values[0]!.value : undefined;
  const initial = staged ? staged.value : single;
  const [value, setValue] = useState<unknown>(initial);
  const [chosen, setChosen] = useState(staged !== undefined || !state.differs);
  const [text, setText] = useState(
    field === "limitMinutes" && typeof initial === "number" ? String(initial) : "",
  );
  const [scope, setScope] = useState<BotFieldScope>(
    staged?.scope ?? defaultFieldScope(state, selected),
  );
  const choices = scopeChoices(state, selected, linkable);
  const effectiveScope = choices.includes(scope as never) ? scope : choices[0]!;
  const label = resolve(FIELD_LABELS[field]);

  const choose = (next: unknown) => {
    setValue(next);
    setChosen(true);
  };
  const editedValue =
    field === "limitMinutes" ? (text.trim() === "" ? undefined : Number(text.trim())) : value;
  const preview = chosen
    ? previewFieldEdit(
        draft,
        hosts,
        field,
        editedValue as SharedBotValues[SharedBotField],
        effectiveScope,
      )
    : null;
  const canStage = preview !== null && preview.invalid === null && !preview.noop;

  const keepLinksText = gt`Existing links between the selected environments stay. No new links are added.`;
  const impact =
    preview === null
      ? state.differs
        ? gt`Selected environments differ. Choose a value to apply.`
        : null
      : preview.invalid === "required"
        ? gt`${{ field: label }} needs a value.`
        : preview.invalid === "invalid"
          ? field === "limitMinutes"
            ? gt`Enter whole minutes above zero, or leave blank for no limit.`
            : gt`This value can't be saved.`
          : preview.noop
            ? gt`This matches the current value and links. Nothing would change.`
            : [
                preview.alsoChanges.length > 0
                  ? gt`Also changes ${{ hosts: list(preview.alsoChanges) }}, outside your selection.`
                  : null,
                preview.linkEnds.length > 0
                  ? gt`The link with ${{ hosts: list(preview.linkEnds) }} ends. Their value is not changed.`
                  : null,
                effectiveScope === "linked"
                  ? gt`Future edits can update ${{ hosts: list(selected) }} together.`
                  : effectiveScope === "withLinked"
                    ? null
                    : selected.length === 1
                      ? gt`Only this environment changes.`
                      : effectiveScope === "keepLinks"
                        ? keepLinksText
                        : gt`Each selected environment keeps this value independently.`,
              ]
                .filter(Boolean)
                .join(" ");

  const relation = (key: string) => {
    const group = hosts.find((host) => botHostKey(host) === key)?.links[field];
    const peers =
      group === undefined
        ? []
        : hosts
            .filter((host) => host.links[field] === group && botHostKey(host) !== key)
            .map(botHostKey);
    return peers.length > 0 ? gt`Linked with ${{ hosts: list(peers) }}` : gt`Independent`;
  };

  const control = (() => {
    switch (field) {
      case "name":
        return (
          <Input
            id={inputId}
            value={typeof value === "string" ? value : ""}
            placeholder={chosen ? undefined : gt`Choose a name for the selection`}
            onChange={(event) => choose(event.target.value)}
          />
        );
      case "description":
        // Optional: blank is a real value, so it can be chosen even when the selection differs.
        return (
          <div className="flex items-center gap-2">
            <Input
              id={inputId}
              value={typeof value === "string" ? value : ""}
              placeholder={chosen ? gt`No description` : gt`Enter a description for the selection`}
              onChange={(event) => choose(event.target.value)}
            />
            <Button
              size="xs"
              variant="ghost"
              disabled={chosen && value === ""}
              onClick={() => choose("")}
            >
              <T>Clear</T>
            </Button>
          </div>
        );
      case "instructions":
        return (
          <Textarea
            id={inputId}
            value={typeof value === "string" ? value : ""}
            placeholder={chosen ? undefined : gt`Enter instructions for the selection`}
            onChange={(event) => choose(event.target.value)}
          />
        );
      case "limitMinutes":
        // No limit is a real value, so it can be chosen even when the selection differs.
        return (
          <div className="flex items-center gap-2">
            <Input
              id={inputId}
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={text}
              placeholder={chosen ? gt`No limit` : gt`Enter minutes for the selection`}
              onChange={(event) => {
                setText(event.target.value);
                setChosen(true);
              }}
            />
            <Button
              size="xs"
              variant="ghost"
              disabled={chosen && text.trim() === ""}
              onClick={() => {
                setText("");
                setChosen(true);
              }}
            >
              <T>No limit</T>
            </Button>
          </div>
        );
      case "autoSettle":
        return (
          <Select<(typeof AUTO_SETTLE_CHOICES)[number]>
            value={chosen ? (value === undefined ? "follow" : value ? "on" : "off") : null}
            onValueChange={(next) => choose(next === "follow" ? undefined : next === "on")}
          >
            <SelectTrigger id={inputId} size="sm" aria-label={label}>
              <SelectValue>{chosen ? display(field, value) : gt`Choose a value…`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {AUTO_SETTLE_CHOICES.map((choice) => {
                const shown = display(field, choice === "follow" ? undefined : choice === "on");
                return (
                  <SelectItem key={choice} value={choice} label={shown}>
                    {shown}
                  </SelectItem>
                );
              })}
            </SelectPopup>
          </Select>
        );
      case "modelSelection":
        return (
          <ModelControl
            inputId={inputId}
            hosts={hosts}
            providers={providers}
            selected={selected}
            value={chosen ? (value as SharedBotModel) : null}
            labelOf={labelOf}
            onChange={choose}
          />
        );
      default: {
        const options = Object.entries(FIELD_CHOICES[field] ?? {});
        return (
          <Select<string>
            value={chosen ? String(value) : null}
            onValueChange={(next) => {
              if (next !== null) choose(next);
            }}
          >
            <SelectTrigger id={inputId} size="sm" aria-label={label}>
              <SelectValue>{chosen ? display(field, value) : gt`Choose a value…`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {options.map(([key, text]) => (
                <SelectItem key={key} value={key} label={resolve(text)}>
                  {resolve(text)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        );
      }
    }
  })();

  const once =
    selected.length > 1
      ? {
          title: gt`Apply once`,
          hint: gt`The setting becomes independent on each selected environment.`,
        }
      : {
          title: gt`Change only this environment`,
          hint: gt`Other environments keep their own value.`,
        };
  const scopeLabel: Record<BotFieldScope, { readonly title: string; readonly hint: string }> = {
    once,
    keepLinks: selected.length > 1 ? { ...once, hint: keepLinksText } : once,
    linked: {
      title: gt`Keep selected environments linked`,
      hint: gt`Share this setting across ${{ hosts: list(selected) }}.`,
    },
    withLinked: {
      title: gt`Include linked environments`,
      hint: gt`Also update ${{ hosts: list(state.outsideLinked) }}, linked to your selection.`,
    },
  };

  return (
    <div className="mt-3 mb-2 space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
      <ul className="space-y-1 text-xs" aria-label={gt`Current values`}>
        {hosts.map((host) => {
          const key = botHostKey(host);
          return (
            <li
              key={key}
              className={cn(
                "flex flex-wrap gap-x-2",
                selected.includes(key) ? "text-foreground" : "text-muted-foreground",
              )}
            >
              <span className="font-medium">{labelOf(key)}</span>
              <span className="min-w-0 break-words">
                {display(field, sharedBotValues(host.bot)[field])}
              </span>
              <span className="text-muted-foreground">· {relation(key)}</span>
            </li>
          );
        })}
      </ul>
      <div className="space-y-1.5">
        <label htmlFor={inputId} className="text-xs font-medium text-foreground">
          {gt`New ${{ field: label.toLocaleLowerCase() }}`}
        </label>
        {control}
      </div>
      {linkable ? (
        <RadioGroup
          aria-label={gt`How to apply`}
          value={effectiveScope}
          onValueChange={(next) => setScope(next as BotFieldScope)}
        >
          {choices.map((choice) => (
            <label key={choice} className="flex cursor-pointer items-start gap-2.5">
              <Radio value={choice} className="mt-0.5" />
              <span className="min-w-0">
                <span className="block text-xs font-medium text-foreground">
                  {scopeLabel[choice].title}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {scopeLabel[choice].hint}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>
      ) : null}
      {impact ? (
        <p role="status" className="text-xs text-muted-foreground">
          {impact}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={!canStage} onClick={() => onStage(editedValue, effectiveScope)}>
          <T>Use changes</T>
        </Button>
      </div>
    </div>
  );
}

function ModelControl({
  inputId,
  hosts,
  providers,
  selected,
  value,
  labelOf,
  onChange,
}: {
  readonly inputId: string;
  readonly hosts: readonly BotConfigurationHost[];
  readonly providers: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>;
  readonly selected: readonly string[];
  readonly value: SharedBotModel | null;
  readonly labelOf: (key: string) => string;
  readonly onChange: (value: SharedBotModel) => void;
}) {
  const gt = useGT();
  const choices = modelChoices(hosts, selected, providers);
  const descriptors =
    value === null ? [] : modelOptionDescriptors(hosts, selected, providers, value.model);
  const chosenOption = (id: string) => value?.options?.find((option) => option.id === id)?.value;
  return (
    <div className="space-y-2">
      <Select<string>
        value={value?.model ?? null}
        onValueChange={(model) => {
          if (model !== null && model !== value?.model) onChange({ model });
        }}
      >
        <SelectTrigger id={inputId} size="sm" aria-label={gt`Model`}>
          <SelectValue>
            {value ? modelName(hosts, providers, value.model) : gt`Choose a model…`}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {choices.map((choice) => (
            <SelectItem key={choice.model} value={choice.model} label={choice.name}>
              <span className="flex min-w-0 flex-col">
                <span className="truncate">{choice.name}</span>
                {choice.missingOn.length > 0 ? (
                  <span className="truncate text-xs text-warning-foreground">
                    {gt`Not available on ${{ hosts: choice.missingOn.map(labelOf).join(", ") }}`}
                  </span>
                ) : null}
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {value
        ? descriptors.map((descriptor) => {
            const current = chosenOption(descriptor.id);
            const entries: readonly { readonly key: string; readonly label: string }[] =
              descriptor.type === "select"
                ? descriptor.options.map((choice) => ({ key: choice.id, label: choice.label }))
                : [
                    { key: "true", label: gt({ context: "Bot setting" })`On` },
                    { key: "false", label: gt({ context: "Bot setting" })`Off` },
                  ];
            const shown =
              current === undefined
                ? gt`Provider default`
                : (entries.find((entry) => entry.key === String(current))?.label ??
                  String(current));
            return (
              <div key={descriptor.id} className="flex flex-wrap items-center gap-2">
                <span className="min-w-28 text-xs text-muted-foreground">{descriptor.label}</span>
                <Select<string>
                  value={current === undefined ? PROVIDER_DEFAULT : String(current)}
                  onValueChange={(next) =>
                    onChange(
                      withModelOption(
                        value,
                        descriptor.id,
                        next === PROVIDER_DEFAULT || next === null
                          ? undefined
                          : descriptor.type === "boolean"
                            ? next === "true"
                            : next,
                      ),
                    )
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="w-auto min-w-40"
                    aria-label={descriptor.label}
                  >
                    <SelectValue>{shown}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={PROVIDER_DEFAULT} label={gt`Provider default`}>
                      {gt`Provider default`}
                    </SelectItem>
                    {entries.map((entry) => (
                      <SelectItem key={entry.key} value={entry.key} label={entry.label}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            );
          })
        : null}
    </div>
  );
}

function ConfigureReview({
  session,
  review,
  compare,
  dirty,
  hosts,
  liveFingerprint,
  scopeIssues,
  labelOf,
  display,
  valueOf,
  issueText,
  onEdit,
  onDiscard,
  onSave,
  onReviewAgain,
  onBack,
}: {
  readonly session: ConfigureSession;
  /** The frozen review, or under `compare` a live one with nothing staged. */
  readonly review: BotConfigurationReview;
  readonly compare: boolean;
  readonly dirty: boolean;
  readonly hosts: readonly BotConfigurationHost[];
  readonly liveFingerprint: string;
  readonly scopeIssues: readonly BotConfigurationScopeIssue[];
  readonly labelOf: (key: string) => string;
  readonly display: (field: SharedBotField, value: unknown) => string;
  readonly valueOf: (key: string, field: SharedBotField) => unknown;
  readonly issueText: (issue: BotReviewIssue | BotConfigurationScopeIssue) => string;
  readonly onEdit: () => void;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
  readonly onReviewAgain: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [allFields, setAllFields] = useState(false);
  const { progress, saving } = session;
  if (progress && !compare) {
    return (
      <ConfigureOutcome
        session={session}
        hosts={hosts}
        scopeIssues={scopeIssues}
        issueText={issueText}
        labelOf={labelOf}
        onRetry={onSave}
        onReviewAgain={onReviewAgain}
        onDiscard={onDiscard}
        onBack={onBack}
      />
    );
  }
  // The review is frozen; if the hosts no longer match it, it must be reviewed again first.
  const changedSince = !compare && reviewFingerprint(review, hosts) !== liveFingerprint;
  const writes = !compare && reviewWritesAnything(review);
  // A clean review that writes nothing is just a comparison: every field, as it stands now.
  const comparison = compare || (review.ready && !writes);
  const rows = reviewRows(review, hosts, valueOf, allFields || comparison);
  const hasDrift = review.issues.some((issue) => issue.kind === "drift");
  const waits = repairWaits(review.deferred, hosts);
  const issues = compare ? [] : [...review.issues, ...scopeIssues];
  const missing = compare ? [] : missingBotReviewHosts(review, null, hosts);
  const canSave =
    writes &&
    review.ready &&
    !changedSince &&
    missing.length === 0 &&
    scopeIssues.length === 0 &&
    !saving;
  const relation = (keys: readonly string[]) =>
    keys.length > 0 ? gt`Linked with ${{ hosts: keys.map(labelOf).join(", ") }}` : gt`Independent`;
  const cellTag = (cell: ReviewCell) =>
    cell.change === null
      ? gt`Unchanged`
      : cell.change.valueChanges
        ? gt`Value changes`
        : gt`Link only · same value`;

  return (
    <div className="space-y-4">
      <div className="space-y-1 px-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="min-w-0 flex-1 text-sm font-semibold text-foreground">
            {comparison ? <T>Compare current settings</T> : <T>Review changes</T>}
          </h3>
          <InlineButton
            tone="muted"
            disabled={comparison}
            aria-pressed={!comparison && allFields}
            onClick={() => setAllFields((value) => !value)}
          >
            {!comparison && allFields ? <T>Changes only</T> : <T>Show all fields</T>}
          </InlineButton>
        </div>
        <p className="text-xs text-muted-foreground">
          {!comparison
            ? gt`Check the values and links for each environment. Nothing is sent until you save.`
            : dirty
              ? gt`Your edits match the current settings, so there is nothing to save.`
              : gt`No changes staged. These are the current values and links on each environment.`}
        </p>
      </div>
      {issues.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            <ul className="space-y-1">
              {issues.map((issue) => (
                <li key={JSON.stringify(issue)}>{issueText(issue)}</li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2 pt-1">
              {hasDrift ? (
                <Button size="xs" variant="outline" onClick={onReviewAgain}>
                  <T>Use current values</T>
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={onEdit}>
                <T>Return to settings</T>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : missing.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            {gt`${{ hosts: missing.map(labelOf).join(", ") }} isn't available right now, so nothing has been sent. Save once it's back.`}
            <div className="pt-1">
              <Button size="xs" variant="outline" onClick={onReviewAgain}>
                <T>Review again</T>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : changedSince ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            <T>
              Settings changed on an environment since this review opened. No changes have been
              sent.
            </T>
            <div className="pt-1">
              <Button size="xs" variant="outline" onClick={onReviewAgain}>
                <T>Review again</T>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      {rows.map((row) => (
        <section key={row.field} className="space-y-2">
          <h4 className="px-3 text-xs font-semibold text-foreground sm:px-4">
            {resolve(FIELD_LABELS[row.field])}
          </h4>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]">
            {row.cells.map((cell) => (
              <BotsPane
                key={cell.key}
                className={cn("space-y-1.5 p-3 text-xs", cell.change === null && "opacity-80")}
              >
                <p className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{labelOf(cell.key)}</span>
                  {cell.outsideSelection ? (
                    <Badge size="sm" variant="warning">
                      <T>Outside your selection</T>
                    </Badge>
                  ) : null}
                </p>
                <p
                  className={
                    cell.change === null ? "text-muted-foreground" : "text-info-foreground"
                  }
                >
                  {cellTag(cell)}
                </p>
                {cell.change ? (
                  <>
                    <div>
                      <p className="text-muted-foreground">
                        <T>Before</T>
                      </p>
                      <p className="break-words text-muted-foreground line-through decoration-muted-foreground/60">
                        {display(row.field, cell.change.from)}
                      </p>
                      <p className="text-muted-foreground">{relation(cell.change.linkFrom)}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        <T>After</T>
                      </p>
                      <p className="break-words font-medium text-foreground">
                        {display(row.field, cell.change.to)}
                      </p>
                      <p className="text-muted-foreground">{relation(cell.change.linkTo)}</p>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="break-words text-foreground">
                      {display(row.field, cell.current)}
                    </p>
                    <p className="text-muted-foreground">{relation(cell.currentLinks)}</p>
                  </>
                )}
              </BotsPane>
            ))}
          </div>
        </section>
      ))}
      {!compare && waits.unreachable.length > 0 ? (
        <p className="px-3 text-xs text-warning-foreground sm:px-4" role="status">
          {gt`${{ hosts: waits.unreachable.map(labelOf).join(", ") }} can't be reached, so its link can't end yet. After it reconnects, choose Retry to finish. The edit stays incomplete until then.`}
        </p>
      ) : null}
      {!compare && waits.denied.length > 0 ? (
        <p className="px-3 text-xs text-warning-foreground sm:px-4" role="status">
          {gt`You can't edit Bots on ${{ hosts: waits.denied.map(labelOf).join(", ") }}, so its link can't end yet. Once you have access again, choose Retry to finish. The edit stays incomplete until then.`}
        </p>
      ) : null}
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border/60 bg-background/95 px-3 py-3 backdrop-blur-sm sm:px-4">
        <Button size="xs" variant="ghost" disabled={saving} onClick={onEdit}>
          <T>Keep editing</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="ms-auto"
          disabled={saving || !dirty}
          onClick={onDiscard}
        >
          <T>Discard</T>
        </Button>
        <Button size="xs" disabled={!canSave} onClick={onSave}>
          {saving ? <T>Saving…</T> : <T>Save changes</T>}
        </Button>
      </div>
    </div>
  );
}

function ConfigureOutcome({
  session,
  hosts,
  scopeIssues,
  issueText,
  labelOf,
  onRetry,
  onReviewAgain,
  onDiscard,
  onBack,
}: {
  readonly session: ConfigureSession;
  readonly hosts: readonly BotConfigurationHost[];
  readonly scopeIssues: readonly BotConfigurationScopeIssue[];
  readonly issueText: (issue: BotConfigurationScopeIssue) => string;
  readonly labelOf: (key: string) => string;
  readonly onRetry: () => void;
  readonly onReviewAgain: () => void;
  readonly onDiscard: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const review = session.review!;
  const progress = session.progress!;
  const rows = progressRows(review, progress, hosts);
  const stateText = (state: ProgressState, linkOnly: boolean) => {
    switch (state.kind) {
      case "saved":
        return state.hidden
          ? gt`Saved · not in view, retry waits until it's shown`
          : linkOnly
            ? gt`Link updated`
            : gt`Saved`;
      case "pending":
        return gt`Not saved yet`;
      case "conflict":
        return gt`Changed elsewhere · review again`;
      case "rejected":
        return gt`Not saved · ${{ reason: state.message }}`;
      case "moved":
        return gt`Links changed elsewhere · review again`;
      case "missing":
        return gt`Not available right now · retry once it's back`;
      case "waiting":
        switch (state.reason) {
          case "unreachable":
            return gt`Can't be reached · retry after it reconnects to end its link`;
          case "denied":
            return gt`No edit access · retry once you have access to end its link`;
          case "retry":
            return gt`Reachable again · retry to end its link`;
        }
    }
  };
  const tone = (state: ProgressState) =>
    state.kind === "saved"
      ? "text-success-foreground"
      : state.kind === "pending" || state.kind === "waiting"
        ? "text-muted-foreground"
        : "text-warning-foreground";
  const needsReview = progress.needsReview.length > 0;
  const missing = missingBotReviewHosts(review, progress, hosts);
  const held = heldRetryHosts(review, progress, hosts);
  const leftBehind = discardSummary(progress);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const list = (keys: readonly string[]) => keys.map(labelOf).join(", ");
  return (
    <div className="space-y-4">
      <div className="space-y-1 px-3 sm:px-4">
        <h3 className="text-sm font-semibold text-foreground">
          <T>Save incomplete</T>
        </h3>
        <p className="text-xs text-muted-foreground">
          {needsReview
            ? gt`Some environments changed or refused the edit. Nothing more is sent until you review again.`
            : held.owed.length > 0
              ? gt`${{ hosts: held.owed.map(labelOf).join(", ") }} isn't available right now. Nothing more is sent until it's back; then choose Retry. Your draft is kept.`
              : held.hidden.length > 0
                ? gt`${{ hosts: held.hidden.map(labelOf).join(", ") }} is already saved but isn't in the current view. It shares links the rest of this save changes, so Retry waits until it's shown again. Your draft is kept.`
                : gt`Only the unsaved steps are retried. Your draft is kept.`}
        </p>
      </div>
      {scopeIssues.length > 0 ? (
        <Alert variant="warning" size="compact">
          <AlertDescription>
            <ul className="space-y-1">
              {scopeIssues.map((issue) => (
                <li key={JSON.stringify(issue)}>{issueText(issue)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      <SettingsGroup>
        {rows.map((row) => (
          <div key={row.key} className="flex min-w-0 items-center gap-3 px-4 py-2.5 text-sm">
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {labelOf(row.key)}
            </span>
            <span className={cn("shrink-0 text-xs", tone(row.state))}>
              {stateText(row.state, row.linkOnly)}
            </span>
          </div>
        ))}
      </SettingsGroup>
      <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4">
        <Button size="xs" variant="ghost" disabled={session.saving} onClick={onBack}>
          <T>Back to Bot</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="ms-auto"
          disabled={session.saving}
          onClick={() => setConfirmingDiscard(true)}
        >
          <T>Discard remaining changes</T>
        </Button>
        <AlertDialog open={confirmingDiscard} onOpenChange={setConfirmingDiscard}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Discard remaining changes?</T>
              </AlertDialogTitle>
              <AlertDialogDescription render={<div className="space-y-2" />}>
                {leftBehind.applied.length > 0 ? (
                  <p>
                    {gt`Already saved on ${{ hosts: list(leftBehind.applied) }}. Those changes stay.`}
                  </p>
                ) : null}
                {leftBehind.unconfirmed.length > 0 ? (
                  <p>
                    {gt`${{ hosts: list(leftBehind.unconfirmed) }} hasn't confirmed the change. If it already received it, it keeps it; otherwise it stays as it was.`}
                  </p>
                ) : null}
                {leftBehind.linksLeft.length > 0 ? (
                  <p>
                    {gt`${{ hosts: list(leftBehind.linksLeft) }} stays linked, because its link hasn't ended yet.`}
                  </p>
                ) : null}
                <p>
                  <T>Nothing more is sent, and Retry won't be available for this save.</T>
                </p>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Keep for Retry</T>
              </AlertDialogClose>
              <Button
                variant="destructive"
                disabled={session.saving}
                onClick={() => {
                  setConfirmingDiscard(false);
                  onDiscard();
                }}
              >
                <T>Discard</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
        {needsReview ? (
          <Button size="xs" disabled={session.saving} onClick={onReviewAgain}>
            <T>Review again</T>
          </Button>
        ) : canRetrySave(progress) ? (
          // Retry waits for the exact installation that owes an answer; replanning would drop it.
          <Button
            size="xs"
            disabled={session.saving || scopeIssues.length > 0 || missing.length > 0}
            onClick={onRetry}
          >
            {session.saving ? <T>Saving…</T> : <T>Retry</T>}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A kept Configure session whose Bot has no installation in the current scope. It names no host
 * and shows no values, and sends nothing; it only leaves, or discards the session on purpose.
 */
export function ConfigureOutOfView({
  session,
  updateSession,
  onExit,
}: {
  readonly session: ConfigureSession;
  readonly updateSession: SessionUpdate;
  readonly onExit: () => void;
}) {
  const gt = useGT();
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const partial = session.progress !== null;
  return (
    <SettingsGroup>
      <SettingsRow
        role="status"
        title={partial ? gt`Save incomplete` : gt`Bot not in view`}
        description={
          partial
            ? gt`None of this Bot's environments are in the current view. The rest of the save is kept; clear the filter or reconnect to retry it.`
            : gt`None of this Bot's environments are in the current view. Your draft is kept; clear the filter or reconnect to keep editing.`
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" variant="outline" onClick={onExit}>
              <T>Manage Bots</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={session.saving}
              onClick={() => setConfirmingDiscard(true)}
            >
              {partial ? <T>Discard remaining changes</T> : <T>Discard</T>}
            </Button>
          </div>
        }
      />
      <AlertDialog open={confirmingDiscard} onOpenChange={setConfirmingDiscard}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {partial ? <T>Discard remaining changes?</T> : <T>Discard changes?</T>}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {partial ? (
                <T>
                  Changes already saved stay. Nothing more is sent, and Retry won't be available for
                  this save.
                </T>
              ) : (
                <T>Your staged edits are cleared. Nothing has been sent.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Keep</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={session.saving}
              onClick={() => {
                setConfirmingDiscard(false);
                updateSession((value) => (value === session && !value.saving ? null : undefined));
                onExit();
              }}
            >
              <T>Discard</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsGroup>
  );
}

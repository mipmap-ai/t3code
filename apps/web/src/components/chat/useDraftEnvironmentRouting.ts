import { useMessages, msg, useGT } from "gt-react";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useLoadBalancedEnvironment } from "../../hooks/useLoadBalancedEnvironment";
import { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  AUTO_PROVIDER_INSTANCE_ID,
  AUTO_PROVIDER_MODEL,
  type EnvironmentId,
  type ProviderDriverKind,
  ProviderInstanceId,
  type ScopedProjectRef,
  type ThreadContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import {
  findMatchingBalancedProvider,
  findUsedUpEnvironments,
  resolveBalancedModelSelection,
  SCRATCH_ATTEMPT_TIMEOUT_MS,
} from "@t3tools/client-runtime/load-balancing";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readWorktreeBase } from "@t3tools/client-runtime/state/vcs";
import { isTriagePrompt, replaceTriagePlaybookLink } from "@t3tools/shared/triagePrompt";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { shallow } from "zustand/shallow";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  deriveEffectiveComposerModelState,
  DraftId,
  useComposerDraftModelState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { autoModelSelection, requestedAutoLevel } from "@t3tools/shared/autoProvider";
import { createModelSelection } from "@t3tools/shared/model";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { AUTO_ENVIRONMENT_PICK } from "./newThreadEnvironment.logic";
import { type EnvironmentPresentation, useEnvironmentProviders } from "../../state/environments";
import { currentClientMetadata } from "../../connection/platform";
import { readProject, readProjects, subscribeProjects, useProjects } from "../../state/entities";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ComposerFileAttachment, DraftSessionState } from "../../composerDraftStore";
import { environmentsReadingEveryThread, loadBalancingSendWarning } from "./composerSend.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { trackPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { vcsEnvironment } from "../../state/vcs";
import { readInitialBranchRefs } from "../../state/queries";
import { resolveDefaultWorktreeBaseBranch } from "../BranchToolbar.logic";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { changeDraftDuringSend, type watchComposerSendEdits } from "./preparingComposerImages";
import { canSendFileFrom, environmentFileAttachmentBytes } from "./composerAttachmentFiles";
import { preparedConnectionsAtom } from "../../state/session";
import { environmentIdsKey } from "../../state/environmentAtomList";

// Enough for a machine that drops and comes back while a send picks one, and for the next machines
// when the best cannot open its scratch folder.
const MACHINE_PICK_ATTEMPTS = 3;
const NO_FILES: ReadonlyArray<ComposerFileAttachment> = [];
const NO_DRAFT = DraftId.make("");

interface DraftEnvironmentRoutingInput {
  readonly draftId: DraftId | null;
  readonly draftThread: DraftSessionState | null;
  readonly envLocked: boolean;
  readonly automaticEnvironment: boolean;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly environmentById: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly providersByEnvironment: ReturnType<typeof useEnvironmentProviders>;
  /** Machines Auto balance never picks. */
  readonly excludedEnvironmentIds: readonly EnvironmentId[];
  /** The last-picked machine an untouched draft should start on, when the settings say so. */
  readonly rememberedEnvironmentId: EnvironmentId | null;
  readonly referencedThreadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly activeProviderInstanceId: ProviderInstanceId | null;
  readonly selectedProvider: ProviderDriverKind;
  /** What the composer resolves its model from, next to the draft's own selection. */
  readonly modelSources: Pick<
    Parameters<typeof deriveEffectiveComposerModelState>[0],
    | "providers"
    | "requestedInstanceId"
    | "threadModelSelection"
    | "projectModelSelection"
    | "settings"
  >;
  readonly composerHasAttachments: boolean;
  readonly activeProjectKey: string | null;
  readonly activeProjectIsScratch: boolean;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly sendInFlightRef: { readonly current: boolean };
}

const fanoutSelectionsOn = (environmentId: EnvironmentId, threadId: ThreadId) =>
  draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
const NO_FANOUT_SELECTIONS = draftFanoutSelectionsAtom("");

// Multiple-model selections are kept per route, so a draft moving machine takes them along.
export function carryFanoutSelections(
  draft: Pick<DraftSessionState, "environmentId" | "threadId">,
  environmentId: EnvironmentId,
) {
  if (draft.environmentId === environmentId) return;
  appAtomRegistry.set(
    fanoutSelectionsOn(environmentId, draft.threadId),
    appAtomRegistry.get(fanoutSelectionsOn(draft.environmentId, draft.threadId)),
  );
}

// A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
function readDestinationWorkspace(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return retargetDraftWorkspace(draft, projectRef, AbortSignal.timeout(5_000));
}

// The base a new worktree starts from follows the draft to another machine when it exists there.
function worktreeBase(draft: DraftSessionState) {
  return draft.envMode === "worktree" && draft.worktreePath === null ? draft.branch : null;
}

function changesProject(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return (
    draft.environmentId !== projectRef.environmentId || draft.projectId !== projectRef.projectId
  );
}

// Auto moves a draft before that machine says whether it has the base, so having moved at any time
// leaves the base to be checked.
function carriesBase(draft: DraftSessionState, projectRef: ScopedProjectRef) {
  return changesProject(draft, projectRef) || draft.projectCopies !== undefined;
}

/**
 * The base a new worktree starts from in this project: `name` if it exists there, else the default.
 * `branch` is null when neither does. Null when the machine did not say whether it has `name`.
 */
async function readBaseOn(projectRef: ScopedProjectRef, name: string | null) {
  const { environmentId } = projectRef;
  const cwd = readProject(projectRef)?.workspaceRoot;
  if (!cwd) return { branch: null };
  if (name !== null)
    return readWorktreeBase(appAtomRegistry, vcsEnvironment.readRefs, { environmentId, cwd, name });
  const listing = await runAtomCommand(
    appAtomRegistry,
    vcsEnvironment.readRefs,
    { environmentId, input: { cwd, limit: 2 } },
    { signal: AbortSignal.timeout(5_000), reportFailure: false },
  );
  return {
    branch:
      listing._tag === "Success" ? resolveDefaultWorktreeBaseBranch(listing.value.refs) : null,
  };
}

/**
 * Which machine an unsent draft runs on: automatic load balancing across the
 * project's machines, or a manual switch, which may first open a scratch
 * project on the target machine. A triage draft takes its session along: the
 * target machine prepares one, and the playbook link follows.
 */
export function useDraftEnvironmentRouting(input: DraftEnvironmentRoutingInput) {
  const m = useMessages();
  const gt = useGT();
  const {
    draftId,
    draftThread,
    envLocked,
    automaticEnvironment,
    logicalProjectEnvironments,
    environmentById,
    providersByEnvironment,
    excludedEnvironmentIds,
    rememberedEnvironmentId,
    referencedThreadContexts,
    activeProviderInstanceId,
    selectedProvider,
    modelSources,
    composerHasAttachments,
    activeProjectKey,
    activeProjectIsScratch,
    projectGroupingSettings,
    sendInFlightRef,
  } = input;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setPrompt = useComposerDraftStore((store) => store.setPrompt);
  const prepareTriage = useAtomCommand(serverEnvironment.prepareTriage, { reportFailure: false });
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const allProjects = useProjects();
  const { openScratchProject, tryOpenScratchProject } = useScratchProject();
  const draftModels = useComposerDraftModelState(draftId ?? NO_DRAFT);
  // The model the composer shows and a send uses, also when the draft saved none of its own.
  const shownModel =
    draftId && activeProviderInstanceId !== null
      ? deriveEffectiveComposerModelState({
          ...modelSources,
          draft: draftModels,
          threadStarted: false,
          selectedProvider,
          selectedInstanceId: activeProviderInstanceId,
        })
      : null;
  const draftSelection = draftModels.activeProvider
    ? draftModels.modelSelectionByProvider[draftModels.activeProvider]
    : undefined;
  const autoLevel = requestedAutoLevel(
    draftSelection ?? modelSources.threadModelSelection ?? modelSources.projectModelSelection,
  );
  const shownRun = autoLevel
    ? { preferredInstanceId: AUTO_PROVIDER_INSTANCE_ID, driver: null, model: AUTO_PROVIDER_MODEL }
    : {
        preferredInstanceId: activeProviderInstanceId,
        driver: selectedProvider,
        model: shownModel?.selectedModel,
      };
  const fanoutSelections = useAtomValue(
    draftThread
      ? fanoutSelectionsOn(draftThread.environmentId, draftThread.threadId)
      : NO_FANOUT_SELECTIONS,
  );
  // Every model of a multiple-model send runs on the one machine picked.
  const runs = fanoutSelections?.length
    ? fanoutSelections.map(({ instanceId, model }) => ({
        preferredInstanceId: instanceId,
        driver:
          modelSources.providers.find((provider) => provider.instanceId === instanceId)?.driver ??
          null,
        model,
      }))
    : [shownRun];
  const usageOn = (environmentId: EnvironmentId, now?: number) => ({
    sources: environmentById.get(environmentId)?.serverConfig?.usageLimitSources ?? [],
    now,
  });
  const source = {
    providers: modelSources.providers,
    usageLimitSources: draftThread ? usageOn(draftThread.environmentId).sources : [],
  };
  /** With `now`, an instance that is used up by then gives way to another one. */
  const findProviderForCandidate = (
    environmentId: EnvironmentId,
    projectId: ScopedProjectRef["projectId"] | null,
    requireModelMatch = false,
    run: (typeof runs)[number] = shownRun,
    now?: number,
  ) => {
    const staysOnMachine = environmentId === draftThread?.environmentId;
    // A multiple-model send that stays on its machine keeps the instances picked for it.
    const keepsInstances = !!fanoutSelections?.length && staysOnMachine;
    return findMatchingBalancedProvider({
      source,
      providers: providersByEnvironment.get(environmentId) ?? [],
      settings: environmentById.get(environmentId)?.serverConfig?.settings,
      projectId,
      ...run,
      requireModelMatch,
      keepPreferred: staysOnMachine,
      usage: usageOn(environmentId, keepsInstances ? undefined : now),
      supportsAuto:
        environmentById.get(environmentId)?.serverConfig?.environment.capabilities.autoProvider ===
        true,
    });
  };
  const remapBalancedModelSelection = (
    targetDraftId: DraftId,
    environmentId: EnvironmentId,
    projectId: ScopedProjectRef["projectId"] | null,
    now: number,
  ) => {
    if (draftThread && draftThread.environmentId !== environmentId) {
      appAtomRegistry.update(
        fanoutSelectionsOn(environmentId, draftThread.threadId),
        (selections) =>
          selections?.map((selection) =>
            resolveBalancedModelSelection({
              selection,
              source,
              targetProviders: providersByEnvironment.get(environmentId) ?? [],
              targetSettings: environmentById.get(environmentId)?.serverConfig?.settings,
              targetProjectId: projectId,
              targetUsage: usageOn(environmentId, now),
            }),
          ) ?? null,
      );
    }
    if (autoLevel) {
      // The project's default on the other machine may not be Auto.
      if (!draftSelection && draftThread?.environmentId !== environmentId)
        useComposerDraftStore
          .getState()
          .setModelSelection(targetDraftId, autoModelSelection(autoLevel));
      return;
    }
    const matched = findProviderForCandidate(environmentId, projectId, false, shownRun, now);
    if (!matched) return;
    const composerDraft = getComposerDraft(targetDraftId);
    const currentInstanceId = composerDraft?.activeProvider ?? activeProviderInstanceId;
    if (!currentInstanceId) return;
    const saved = composerDraft?.modelSelectionByProvider[currentInstanceId];
    const keepsInstance = matched.instanceId === currentInstanceId;
    if (saved && keepsInstance) return;
    // With none saved, the machine or instance it moves to would show and send its own default.
    const shown =
      shownModel?.selectedModel && (!keepsInstance || draftThread?.environmentId !== environmentId)
        ? createModelSelection(
            currentInstanceId,
            shownModel.selectedModel,
            shownModel.modelOptions?.[currentInstanceId],
          )
        : undefined;
    const currentSelection = saved ?? shown;
    if (!currentSelection) return;
    useComposerDraftStore
      .getState()
      .setModelSelection(
        targetDraftId,
        { ...currentSelection, instanceId: matched.instanceId },
        { explicit: composerDraft?.modelSelectionExplicit === true },
      );
  };
  const remapBalancedModelSelectionStable = useStableCallback(remapBalancedModelSelection);
  const balancedId = draftThread?.loadBalancedEnvironmentId;
  // A scratch folder may not exist yet. Only open it on the machine chosen at send time.
  const needsLoadBalancing =
    automaticEnvironment &&
    !activeProjectIsScratch &&
    (!balancedId ||
      // Moving uploads attachments again, so that waits for the send: the machine may come back.
      (!composerHasAttachments &&
        !draftThread?.promotedTo &&
        environmentById.get(balancedId)?.connection.phase !== "connected"));
  const composerFiles = useComposerDraftStore(
    (store) => (draftId && store.getComposerDraft(draftId)?.files) || NO_FILES,
  );
  const fileHostIds =
    composerFiles.length === 0
      ? []
      : logicalProjectEnvironments.map(({ environmentId }) => environmentId);
  const fileHostConnections = useAtomValue(preparedConnectionsAtom(environmentIdsKey(fileHostIds)));
  const canSendFilesFrom = (environment: EnvironmentPresentation) => {
    const connection = fileHostConnections[fileHostIds.indexOf(environment.environmentId)];
    const maxBytes = environmentFileAttachmentBytes(
      environment.serverConfig,
      connection ? Option.getOrNull(connection) : null,
    );
    return composerFiles.every((file) =>
      canSendFileFrom(file, maxBytes, environment.environmentId),
    );
  };
  // Not only while Auto balance is on: it can turn off while a send that started on it is picking,
  // as when one machine is left or the last used one comes back.
  const usableEnvironments = draftId
    ? logicalProjectEnvironments
        .filter((candidate) => {
          const environment = environmentById.get(candidate.environmentId);
          return (
            environment?.connection.phase === "connected" &&
            !excludedEnvironmentIds.includes(candidate.environmentId) &&
            canSendFilesFrom(environment)
          );
        })
        .toSorted((a, b) => {
          if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
          return a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId);
        })
    : [];
  const environmentsWithProvider = (requireModelMatch: boolean) =>
    usableEnvironments
      .filter(({ environmentId, projectId }) =>
        runs.every(
          (run) =>
            findProviderForCandidate(environmentId, projectId, requireModelMatch, run) !== null,
        ),
      )
      .map(({ environmentId }) => environmentId);
  // A model list that is still loading rules no machine out, but one known to have the model wins.
  const environmentsWithModel = environmentsWithProvider(true);
  const eligibleEnvironmentIds =
    environmentsWithModel.length > 0 ? environmentsWithModel : environmentsWithProvider(false);
  const draftEnvironmentId = draftThread?.environmentId ?? null;
  const linkedEnvironments = useLinkedEnvironments(draftEnvironmentId);
  const loadBalancingCandidates = environmentsReadingEveryThread({
    threadContexts: referencedThreadContexts,
    candidateEnvironmentIds: eligibleEnvironmentIds,
    draftEnvironmentId,
    linkedEnvironments,
  });
  const findUsedUp = (environmentIds: readonly EnvironmentId[], now: number) =>
    findUsedUpEnvironments(
      usableEnvironments
        .filter(({ environmentId }) => environmentIds.includes(environmentId))
        .flatMap(({ environmentId, projectId }) =>
          runs.flatMap((run) => {
            const { model } = run;
            const provider = findProviderForCandidate(environmentId, projectId, false, run, now);
            const { sources } = usageOn(environmentId, now);
            return provider && model ? [{ environmentId, provider, sources, model }] : [];
          }),
        ),
      now,
    );
  const loadBalancing = useLoadBalancedEnvironment(
    needsLoadBalancing ? loadBalancingCandidates : [],
    findUsedUp,
  );
  const mountedRoutingScope = useRef<object | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates send preparation when the draft or project scope closes
  useLayoutEffect(() => {
    mountedRoutingScope.current = { draftId, activeProjectKey };
    return () => {
      mountedRoutingScope.current = null;
    };
  }, [draftId, activeProjectKey]);
  const readRouting = useStableCallback(() => ({ input, loadBalancingCandidates }));
  /**
   * True sends, "changed" leaves telling the user to the caller, and false has told them why.
   * `readEdits` is the caller's watch on the draft's content, which the caller also ends.
   */
  const refreshBeforeSend = (
    isGitRepo: boolean,
    readEdits: ReturnType<typeof watchComposerSendEdits>,
  ) => {
    if (!draftId || !draftThread || draftThread.promotedTo) return null;
    const originalDraft = getDraftSession(draftId);
    const scope = mountedRoutingScope.current;
    if (!originalDraft || originalDraft.promotedTo || !scope) return null;
    if (
      !automaticEnvironment &&
      (!isGitRepo ||
        activeProjectIsScratch ||
        originalDraft.envMode !== "worktree" ||
        originalDraft.worktreePath !== null ||
        originalDraft.branch !== null)
    )
      return null;
    const composerDraft = useComposerDraftStore.getState().getComposerDraft(draftId);
    const readCurrentRouting = () => {
      const current = readRouting();
      const latestDraft = getDraftSession(draftId);
      const draftMatches =
        latestDraft === originalDraft ||
        // The picker may fill an empty base while any of the routing reads are pending.
        // A local pick also switches to manual. Accept that only when staying on this machine.
        (originalDraft.envMode === "worktree" &&
          originalDraft.branch === null &&
          latestDraft?.branch != null &&
          shallow(latestDraft, {
            ...originalDraft,
            branch: latestDraft.branch,
            environmentSelection:
              !automaticEnvironment && latestDraft.environmentSelection === "manual"
                ? "manual"
                : (originalDraft.environmentSelection ?? "auto"),
          }));
      return mountedRoutingScope.current === scope &&
        current.input.draftId === draftId &&
        current.input.activeProjectKey === activeProjectKey &&
        current.input.selectedProvider === selectedProvider &&
        current.input.activeProviderInstanceId === activeProviderInstanceId &&
        draftMatches &&
        readEdits({ keepWatching: true }) === "ready"
        ? current
        : null;
    };
    // A first send can beat the branch picker even when the machine is already chosen.
    if (!automaticEnvironment) {
      const { environmentId, projectId } = originalDraft;
      const cwd = readProject(scopeProjectRef(environmentId, projectId))?.workspaceRoot;
      if (!cwd) return null;
      return readInitialBranchRefs(environmentId, cwd).then((refs): boolean | "changed" => {
        if (!readCurrentRouting()) return "changed";
        const branch = resolveDefaultWorktreeBaseBranch(refs);
        const currentBranch = getDraftSession(draftId)?.branch;
        // A failed or empty lookup cannot contradict a base the user has already picked.
        if (currentBranch != null)
          return branch === null || currentBranch === branch ? true : "changed";
        if (branch !== null) {
          flushSync(() =>
            setDraftThreadContext(draftId, {
              branch,
              environmentSelection: originalDraft.environmentSelection ?? "auto",
            }),
          );
        }
        return true;
      });
    }
    const findEligible = (routing: ReturnType<typeof readRouting>, id: EnvironmentId | null) =>
      routing.input.logicalProjectEnvironments.find(
        ({ environmentId }) =>
          environmentId === id && routing.loadBalancingCandidates.includes(environmentId),
      );
    const moveDraft = (move: () => void) => changeDraftDuringSend(() => flushSync(move));
    // Machines this send gave up on, and how to report each: told only if no machine is left.
    const passedOver = new Map<EnvironmentId, (() => Promise<void>) | null>();
    const staysOnMachine = activeProjectIsScratch && isTriagePrompt(composerDraft?.prompt ?? "");
    const allowedBy = (routing: ReturnType<typeof readRouting>) =>
      routing.loadBalancingCandidates.filter(
        (id) => !passedOver.has(id) && (!staysOnMachine || id === originalDraft.environmentId),
      );
    const pickMachine = async (attemptsLeft: number): Promise<boolean | "changed"> => {
      const allowed = allowedBy(readRouting());
      const environmentId =
        attemptsLeft === 0
          ? null
          : composerHasAttachments
            ? await loadBalancing.refreshSelection(allowed, originalDraft.environmentId)
            : await loadBalancing.refreshSelection(allowed);
      const current = readCurrentRouting();
      if (!current) return "changed";
      // Machines came or went, so pick again. The last pick stands while its machine is eligible:
      // one that keeps reconnecting must not hold up the send.
      if (attemptsLeft > 1 && allowedBy(current).join("\n") !== allowed.join("\n"))
        return pickMachine(attemptsLeft - 1);
      const target = findEligible(current, environmentId);
      if (target && activeProjectIsScratch) {
        if (target.environmentId === originalDraft.environmentId) {
          moveDraft(() =>
            remapBalancedModelSelectionStable(
              draftId,
              target.environmentId,
              originalDraft.projectId,
              Date.now(),
            ),
          );
          return true;
        }
        // Tried once: whatever goes wrong there, the next pick is another machine.
        passedOver.set(target.environmentId, null);
        const opened =
          target.projectId === null
            ? await tryOpenScratchProject(
                target.environmentId,
                AbortSignal.timeout(SCRATCH_ATTEMPT_TIMEOUT_MS),
              )
            : { project: readProject(scopeProjectRef(target.environmentId, target.projectId)) };
        if ("reportFailure" in opened) {
          passedOver.set(target.environmentId, opened.reportFailure);
          return pickMachine(attemptsLeft - 1);
        }
        const { project } = opened;
        const latest = readCurrentRouting();
        if (!latest) return "changed";
        if (
          project?.environmentId !== target.environmentId ||
          !findEligible(latest, target.environmentId)
        )
          return pickMachine(attemptsLeft - 1);
        const projectRef = scopeProjectRef(target.environmentId, project.id);
        carryFanoutSelections(originalDraft, target.environmentId);
        moveDraft(() => {
          setLogicalProjectDraftThreadId(
            deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
            projectRef,
            draftId,
            {
              environmentSelection: originalDraft.environmentSelection ?? "auto",
              loadBalancedEnvironmentId: target.environmentId,
              envMode: "local",
              branch: null,
              worktreePath: null,
            },
          );
          // Stable, because this render may predate a machine that connected since.
          remapBalancedModelSelectionStable(draftId, target.environmentId, project.id, Date.now());
        });
        return true;
      }
      if (!target?.projectId) {
        const reportFailure = [...passedOver.values()].find((report) => report !== null);
        if (reportFailure) {
          await reportFailure();
          return false;
        }
        toastManager.add({
          type: "warning",
          ...loadBalancingSendWarning(
            {
              pending: false,
              threadContexts: referencedThreadContexts,
              candidateEnvironmentIds: current.loadBalancingCandidates,
              draftEnvironmentId,
              linkedEnvironments,
            },
            m,
          ),
        });
        return false;
      }
      const projectRef = scopeProjectRef(target.environmentId, target.projectId);
      const moved = changesProject(originalDraft, projectRef);
      const workspace = moved ? await readDestinationWorkspace(originalDraft, projectRef) : {};
      const isWorktree = (workspace.envMode ?? originalDraft.envMode) === "worktree";
      const carried = carriesBase(originalDraft, projectRef);
      const base =
        isWorktree && (carried || originalDraft.branch === null)
          ? await readBaseOn(projectRef, originalDraft.branch)
          : { branch: carried ? null : originalDraft.branch };
      const latest = readCurrentRouting();
      if (!latest) return "changed";
      if (findEligible(latest, target.environmentId)?.projectId !== target.projectId)
        return pickMachine(attemptsLeft - 1);
      if (base === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Could not check base branch")),
            description: m(
              msg`Auto picked ${{ machine: target.label }}, but could not check whether it has the branch "${{ branch: originalDraft.branch }}". Try again, or choose a machine.`,
            ),
          }),
        );
        return false;
      }
      // The project's folder there has no usable repository, so Auto goes on to the next machine.
      if (isWorktree && originalDraft.branch !== null && base.branch === null) {
        passedOver.set(target.environmentId, null);
        return pickMachine(attemptsLeft);
      }

      carryFanoutSelections(originalDraft, target.environmentId);
      // The send must read the target project's composer and provider context after retargeting.
      moveDraft(() => {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: originalDraft.environmentSelection ?? "auto",
          loadBalancedEnvironmentId: target.environmentId,
          ...workspace,
          ...base,
        });
        remapBalancedModelSelectionStable(
          draftId,
          target.environmentId,
          target.projectId,
          Date.now(),
        );
      });
      return true;
    };
    return pickMachine(MACHINE_PICK_ATTEMPTS);
  };
  const environmentChangeScope = `${draftId ?? ""}:${activeProjectKey ?? ""}`;
  // The busy state belongs to the request that set it, so an older request settling late
  // (abandoned, or superseded by a newer switch) can never clear a newer one's.
  const [busyEnvironmentChange, setBusyEnvironmentChange] = useState<{
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const isEnvironmentChanging = busyEnvironmentChange?.scope === environmentChangeScope;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the resolved load-balanced environment into the draft store once the async pick settles
  useEffect(() => {
    if (
      !needsLoadBalancing ||
      loadBalancing.pending ||
      !draftId ||
      isEnvironmentChanging ||
      sendInFlightRef.current
    )
      return;
    const target = logicalProjectEnvironments.find(
      (environment) => environment.environmentId === loadBalancing.environmentId,
    );
    if (!target?.projectId) return;
    const draft = getDraftSession(draftId);
    if (!draft) return;
    const projectRef = scopeProjectRef(target.environmentId, target.projectId);
    const base = worktreeBase(draft);
    carryFanoutSelections(draft, target.environmentId);
    setDraftThreadContext(draftId, {
      projectRef,
      environmentSelection: draft.environmentSelection ?? "auto",
      loadBalancedEnvironmentId: target.environmentId,
      ...(base === null ? {} : { branch: base }),
    });
    remapBalancedModelSelectionStable(draftId, target.environmentId, target.projectId, Date.now());
    if (changesProject(draft, projectRef)) {
      const current = { envMode: draft.envMode, startFromOrigin: draft.startFromOrigin };
      const workspace = readDestinationWorkspace(draft, projectRef);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        current,
        workspace.then((resolved) => ({ ...current, ...resolved })),
      );
      if (base !== null) {
        // The base stays only while the destination keeps the draft a worktree and has the branch.
        void Promise.all([workspace, readBaseOn(projectRef, base)]).then(
          ([resolvedWorkspace, resolvedBase]) => {
            const latest = getDraftSession(draftId);
            if (
              // A send checks the base itself, and would take this write for an edit. The flag is
              // kept per machine, so this reads the one for where the draft is now.
              readRouting().input.sendInFlightRef.current ||
              latest?.environmentId !== projectRef.environmentId ||
              latest.projectId !== projectRef.projectId ||
              latest.environmentSelection !== (draft.environmentSelection ?? "auto") ||
              latest.worktreePath !== null ||
              latest.branch !== base
            )
              return;
            const branch =
              (resolvedWorkspace.envMode ?? draft.envMode) !== "worktree"
                ? null
                : (resolvedBase?.branch ?? base);
            if (branch !== base)
              setDraftThreadContext(draftId, {
                environmentSelection: latest.environmentSelection,
                branch,
              });
          },
        );
      }
    }
  }, [
    needsLoadBalancing,
    loadBalancing.pending,
    loadBalancing.environmentId,
    isEnvironmentChanging,
    draftId,
    logicalProjectEnvironments,
    sendInFlightRef,
    getDraftSession,
    setDraftThreadContext,
    readRouting,
    remapBalancedModelSelectionStable,
  ]);
  // A change in flight belongs to the draft and project it started on.
  const environmentChangeRef = useRef<{
    readonly controller: AbortController;
    readonly environmentId: EnvironmentId;
    readonly scope: string;
  } | null>(null);
  const environmentChangeScopeRef = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the current change scope into a ref that async environment switches compare against
  useLayoutEffect(() => {
    environmentChangeScopeRef.current = environmentChangeScope;
  });
  // Leaving the scope, or unmounting, abandons a change still in flight.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abandons an in-flight environment change when the draft or project scope changes or unmounts
  useLayoutEffect(
    () => () => {
      if (environmentChangeRef.current?.scope === environmentChangeScope) {
        environmentChangeRef.current.controller.abort();
        environmentChangeRef.current = null;
      }
    },
    [environmentChangeScope],
  );
  const readPendingEnvironmentChange = () => {
    const pending = environmentChangeRef.current;
    return pending !== null && pending.scope === environmentChangeScopeRef.current ? pending : null;
  };
  const lastEnvironmentPick = useClientSettings((settings) => settings.newThreadLastEnvironment);
  const rememberPick = (pick: EnvironmentId | typeof AUTO_ENVIRONMENT_PICK) => {
    if (lastEnvironmentPick !== pick) updateClientSettings({ newThreadLastEnvironment: pick });
  };
  const onAutoEnvironment = () => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    if (composerFiles.some((file) => !file.file && file.uploadedAttachmentId !== undefined)) {
      toastManager.add({
        type: "warning",
        id: "load-balancing-attachments",
        title: m(msg("Keep attachments on this machine")),
        description: m(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      });
      return;
    }
    rememberPick(AUTO_ENVIRONMENT_PICK);
    environmentChangeRef.current?.controller.abort();
    environmentChangeRef.current = null;
    setBusyEnvironmentChange(null);
    loadBalancing.refresh(
      logicalProjectEnvironments
        .filter(
          ({ environmentId }) =>
            environmentById.get(environmentId)?.connection.phase === "connected",
        )
        .map(({ environmentId }) => environmentId),
    );
    const draft = getDraftSession(draftId);
    setDraftThreadContext(draftId, {
      environmentSelection: "explicit-auto",
      loadBalancedEnvironmentId: null,
      branch: draft ? worktreeBase(draft) : null,
      worktreePath: null,
    });
  };
  const onAutoEnvironmentStable = useStableCallback(onAutoEnvironment);
  const autoEnvironmentLabel = automaticEnvironment
    ? !needsLoadBalancing
      ? gt`Auto balance`
      : loadBalancing.pending
        ? gt`Checking machines…`
        : loadBalancing.failed
          ? gt`Auto balance unavailable`
          : gt`Auto balance`
    : undefined;

  const onEnvironmentChange = (nextEnvironmentId: EnvironmentId) => {
    if (envLocked || !draftId || sendInFlightRef.current) return;
    const originalDraft = getDraftSession(draftId);
    if (!originalDraft || originalDraft.promotedTo) return;
    const target = logicalProjectEnvironments.find(
      (env) => env.environmentId === nextEnvironmentId,
    );
    if (!target) return;
    rememberPick(target.environmentId);
    environmentChangeRef.current?.controller.abort();
    const request = {
      controller: new AbortController(),
      environmentId: target.environmentId,
      scope: environmentChangeScope,
    };
    environmentChangeRef.current = request;
    setBusyEnvironmentChange(null);
    const readSwitchingDraft = () => {
      const currentDraft = getDraftSession(draftId);
      if (
        environmentChangeRef.current !== request ||
        pastedSecretReferenceFiles(getComposerDraft(draftId)?.prompt ?? "").length > 0 ||
        environmentChangeScopeRef.current !== request.scope ||
        sendInFlightRef.current ||
        !currentDraft ||
        currentDraft.promotedTo ||
        currentDraft.environmentId !== originalDraft.environmentId ||
        currentDraft.projectId !== originalDraft.projectId
      )
        return null;
      return currentDraft;
    };
    // `triagePrompt` is the prompt the target machine prepared for a triage draft.
    const retarget = async (
      project: (typeof allProjects)[number],
      triagePrompt?: string,
    ): Promise<void> => {
      const draft = readSwitchingDraft();
      if (!draft) return;
      const projectRef = scopeProjectRef(target.environmentId, project.id);
      // Use the catalog-backed list: an unpaired machine can still have a cached project snapshot.
      const findDestination = (projects: typeof allProjects) =>
        projects.find(
          (candidate) =>
            candidate.environmentId === projectRef.environmentId &&
            candidate.id === projectRef.projectId,
        );
      const workspaceRoot = findDestination(readProjects())?.workspaceRoot;
      const controller = new AbortController();
      const unsubscribe = subscribeProjects((projects) => {
        if (findDestination(projects)?.workspaceRoot !== workspaceRoot) controller.abort();
      });
      const workspaceRead =
        workspaceRoot === undefined
          ? Promise.resolve({})
          : retargetDraftWorkspace(
              draft,
              projectRef,
              AbortSignal.any([request.controller.signal, controller.signal]),
            );
      const base = worktreeBase(draft);
      const [defaultWorkspace, resolvedBase] = await Promise.all([
        workspaceRead.finally(unsubscribe),
        base === null ? null : readBaseOn(projectRef, base),
      ]);
      const currentDraft = readSwitchingDraft();
      if (!currentDraft) return;
      const destination = findDestination(readProjects());
      if (!destination) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: m(msg("This project is no longer available.")),
          }),
        );
        return;
      }
      if (controller.signal.aborted || destination.workspaceRoot !== workspaceRoot) {
        return retarget(destination, triagePrompt);
      }
      const workspace: Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">> =
        currentDraft.workspaceExplicit || currentDraft.worktreePath !== null
          ? {}
          : defaultWorkspace;
      if (triagePrompt !== undefined) {
        // Read now, so text typed while the machine prepared the session is kept.
        const prompt = getComposerDraft(draftId)?.prompt ?? "";
        const nextPrompt = replaceTriagePlaybookLink(prompt, triagePrompt);
        if (nextPrompt !== prompt) setPrompt(draftId, nextPrompt);
      }
      const keepsBase =
        base !== null &&
        carriesBase(currentDraft, projectRef) &&
        (workspace.envMode ?? currentDraft.envMode) === "worktree" &&
        worktreeBase(currentDraft) === base;
      const keptBase = keepsBase ? (resolvedBase ?? { branch: base }) : {};
      carryFanoutSelections(currentDraft, target.environmentId);
      if (activeProjectIsScratch) {
        setLogicalProjectDraftThreadId(
          deriveLogicalProjectKeyFromSettings(destination, projectGroupingSettings),
          projectRef,
          draftId,
          {
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
            ...workspace,
            ...keptBase,
          },
        );
      } else {
        setDraftThreadContext(draftId, {
          projectRef,
          environmentSelection: "manual",
          loadBalancedEnvironmentId: null,
          ...workspace,
          ...keptBase,
        });
      }
      if (changesProject(currentDraft, projectRef)) seedDraftModelSelection(draftId, projectRef);
      if (keepsBase && resolvedBase === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Could not check base branch")),
            description: m(
              msg`The thread can only start on ${{ machine: target.label }} if it has the branch "${{ branch: base }}".`,
            ),
          }),
        );
      }
    };
    const finish = () => {
      if (environmentChangeRef.current === request) environmentChangeRef.current = null;
      setBusyEnvironmentChange((busy) => (busy === request ? null : busy));
    };
    const knownProject = allProjects.find(
      (project) =>
        project.environmentId === target.environmentId && project.id === target.projectId,
    );
    // The playbook and context files exist only on the machine that prepared them.
    const followsTriage = isTriagePrompt(getComposerDraft(draftId)?.prompt ?? "");
    if (target.projectId !== null && !knownProject) {
      finish();
      return;
    }
    const prepareTriagePrompt = async () => {
      const prepared = await prepareTriage({
        environmentId: target.environmentId,
        input: { client: currentClientMetadata() },
      });
      if (prepared._tag === "Success") return prepared.value.prompt;
      if (!isAtomCommandInterrupted(prepared)) {
        const error = squashAtomCommandFailure(prepared);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not switch machine")),
            description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
          }),
        );
      }
      return null;
    };
    const switchMachine = async () => {
      const triagePrompt = followsTriage ? await prepareTriagePrompt() : undefined;
      if (triagePrompt === null) return;
      const project =
        knownProject ??
        (await openScratchProject(target.environmentId, m(msg("Could not switch machine"))));
      if (project) await retarget(project, triagePrompt);
    };
    setBusyEnvironmentChange(request);
    void switchMachine().finally(finish);
  };
  const onEnvironmentChangeStable = useStableCallback(onEnvironmentChange);

  // One attempt per draft: a switch that cannot complete (project gone) must not retry forever.
  const rememberedAttemptRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves an untouched draft to the remembered machine once its project list and connection are known
  useEffect(() => {
    if (!draftId || !rememberedEnvironmentId || envLocked || sendInFlightRef.current) return;
    const draft = draftThread;
    if (!draft || draft.promotedTo || draft.environmentSelection !== undefined) return;
    if (draft.environmentId === rememberedEnvironmentId) return;
    const attempt = `${draftId}:${rememberedEnvironmentId}`;
    if (rememberedAttemptRef.current === attempt) return;
    const target = logicalProjectEnvironments.find(
      (candidate) => candidate.environmentId === rememberedEnvironmentId,
    );
    if (environmentById.get(rememberedEnvironmentId)?.connection.phase !== "connected" || !target)
      return;
    rememberedAttemptRef.current = attempt;
    onEnvironmentChangeStable(rememberedEnvironmentId);
  }, [
    draftId,
    draftThread,
    rememberedEnvironmentId,
    envLocked,
    logicalProjectEnvironments,
    environmentById,
    onEnvironmentChangeStable,
    sendInFlightRef,
  ]);

  return {
    needsLoadBalancing,
    loadBalancing,
    refreshBeforeSend,
    onAutoEnvironmentStable,
    autoEnvironmentLabel,
    isEnvironmentChanging,
    readPendingEnvironmentChange,
    onEnvironmentChangeStable,
  };
}

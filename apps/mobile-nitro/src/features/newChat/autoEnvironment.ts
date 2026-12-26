import {
  hasSharedRepository,
  pickBalancedProject,
  resolveBalancedModelSelection,
} from "@t3tools/client-runtime/load-balancing";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { readWorktreeBase } from "@t3tools/client-runtime/state/vcs";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";

import { readComposerDraft } from "../../state/composerDrafts.ts";
import { defaultNewThreadModel, type NewChatDraft, updateNewChat } from "../../state/newChat.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { composerSettingsAtom } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";

const configOf = (id: EnvironmentId) => appAtomRegistry.get(serverEnvironment.configValueAtom(id));

interface AutoEnvironmentSource {
  readonly draft: NewChatDraft;
  readonly environmentId: EnvironmentId | null;
  readonly project: EnvironmentProject | null;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly isScratchDraft: boolean;
  readonly targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connected: boolean;
  }>;
  readonly autoExcludedEnvironments: ReadonlyArray<EnvironmentId>;
}

/**
 * Whether Auto can pick this draft's machine, as apps/mobile's new-task flow decides. A draft that
 * cannot (one machine, attachments, context, a pull request) runs on its own machine while it
 * cannot, without turning Auto off for the next thread.
 */
export function autoEnvironmentEligible(
  source: AutoEnvironmentSource,
  attachmentCount: number,
): boolean {
  if (source.environmentId === null || source.project === null) return false;
  const composer = readComposerDraft(`${source.environmentId}:${source.draft.threadId}`);
  if (source.draft.pullRequestReference || attachmentCount > 0 || composer.records.length > 0) {
    return false;
  }
  const excluded = new Set(source.autoExcludedEnvironments);
  if (!source.isScratchDraft) {
    return hasSharedRepository(source.project, source.allProjects, excluded);
  }
  const scratchHosts = source.targets.filter(
    ({ connected, environmentId }) =>
      connected &&
      configOf(environmentId)?.scratchWorkspaceRoot &&
      (environmentId === source.environmentId || !excluded.has(environmentId)),
  );
  return scratchHosts.length > 1 && !isTriagePrompt(composer.text);
}

/** Auto or a picked machine, remembered for the drafts that follow. */
export function setNewChatAutoEnvironment(auto: boolean): void {
  updateNewChat({ autoEnvironment: auto });
  if (readPreferences().newThreadAutoEnvironment !== auto) {
    void savePreferences({ newThreadAutoEnvironment: auto });
  }
}

/**
 * Where Auto sends a draft: the least-loaded machine with the project, the model to run there, and
 * its base branch. A machine that did not say whether it has the draft's base branch comes back
 * with that name as `unconfirmedBranch`, and the draft must not be sent.
 */
export async function resolveAutoEnvironmentTarget(
  source: AutoEnvironmentSource & {
    readonly workspaceMode: "local" | "worktree";
    readonly baseBranch: string | null;
  },
): Promise<
  | {
      readonly project: EnvironmentProject;
      readonly modelSelection: ModelSelection;
      readonly baseBranch: string | null;
    }
  | { readonly project: EnvironmentProject; readonly unconfirmedBranch: string }
  | null
> {
  const { environmentId, project } = source;
  if (environmentId === null || project === null) return null;
  const lastModel = readPreferences().lastModelSelection;
  const selection =
    appAtomRegistry.get(composerSettingsAtom({ environmentId, threadId: source.draft.threadId }))
      .modelSelection ?? defaultNewThreadModel(configOf(environmentId), project, lastModel);
  if (selection === null) return null;
  const target = await pickBalancedProject({
    now: Date.now,
    project,
    projects: source.allProjects,
    ...(source.isScratchDraft
      ? {
          openScratch: async (id: EnvironmentId, signal: AbortSignal) => {
            const result = await runAtomCommand(
              appAtomRegistry,
              projectEnvironment.openScratch,
              { environmentId: id, input: {} },
              { reportFailure: false, signal },
            );
            return result._tag === "Success" ? result.value : null;
          },
        }
      : {}),
    selection,
    config: configOf,
    connected: new Set(
      source.targets
        .filter(
          (t) =>
            t.connected && readEnvironmentScope(t.environmentId, AuthOrchestrationOperateScope),
        )
        .map((t) => t.environmentId),
    ),
    excluded: new Set(source.autoExcludedEnvironments),
    read: async (id, signal) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        serverEnvironment.hostResources({ environmentId: id, input: {} }),
        { refresh: true, reportFailure: false, signal },
      );
      return result._tag === "Success" ? result.value : null;
    },
  });
  if (target === null) return null;
  const targetConfig = configOf(target.environmentId);
  const modelSelection = resolveBalancedModelSelection({
    selection,
    source: configOf(environmentId),
    targetProviders: targetConfig?.providers ?? [],
    targetSettings: targetConfig?.settings,
    targetProjectId: target.id,
    targetUsage: { sources: targetConfig?.usageLimitSources ?? [], now: Date.now() },
    keepPreferred: target.environmentId === environmentId,
  });
  if (target.environmentId === environmentId) {
    return { project: target, modelSelection, baseBranch: source.baseBranch };
  }
  // A local thread takes that machine's own checkout.
  if (source.workspaceMode === "local" || source.baseBranch === null || target.workspaceRoot === "")
    return { project: target, modelSelection, baseBranch: null };
  const base = await readWorktreeBase(appAtomRegistry, vcsEnvironment.readRefs, {
    environmentId: target.environmentId,
    cwd: target.workspaceRoot,
    name: source.baseBranch,
  });
  if (base === null) return { project: target, unconfirmedBranch: source.baseBranch };
  if (base.branch !== null) return { project: target, modelSelection, baseBranch: base.branch };
  // The project's folder there has no usable repository, so Auto goes on to the next machine.
  return resolveAutoEnvironmentTarget({
    ...source,
    autoExcludedEnvironments: [...source.autoExcludedEnvironments, target.environmentId],
  });
}

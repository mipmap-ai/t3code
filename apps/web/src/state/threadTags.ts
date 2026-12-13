import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerSettings,
  type ThreadTagColor,
  type ThreadTagColors,
  type ThreadTagName,
  threadTagKey,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import {
  pendingScopedWritesAtom,
  settlePendingScopedWrites,
  withPendingScopedWrites,
} from "../components/settings/scopedSettings";
import {
  buildSidebarTagLayout,
  orderTagColorRegistries,
} from "../components/sidebar/threadTagSections.logic";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfigs, useThreadShells } from "./entities";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { useOrchestrationCommand } from "./use-orchestration-command";

/** Each environment's tag colors in precedence order: this computer's first, then catalog order. */
const threadTagColorRegistriesAtom = Atom.make((get): ReadonlyArray<ThreadTagColors> => {
  const environmentIds = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  const pendingWrites = get(pendingScopedWritesAtom);
  return orderTagColorRegistries({
    localEnvironmentId: get(localEnvironmentIdAtom),
    environmentIds,
    colorsByEnvironment: new Map(
      environmentIds.flatMap((environmentId) => {
        const settings = get(serverEnvironment.settingsValueAtom(environmentId));
        return settings === null
          ? []
          : [
              [
                environmentId,
                withPendingScopedWrites(environmentId, settings, pendingWrites).threadTagColors,
              ] as const,
            ];
      }),
    ),
  });
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-thread-tag-color-registries"));

export function useThreadTagColorRegistries(): ReadonlyArray<ThreadTagColors> {
  return useAtomValue(threadTagColorRegistriesAtom);
}

/** Older servers match tags by exact spelling and keep no colors, so tags are read-only there. */
export function useThreadTagEditingSupported(environmentId: EnvironmentId): boolean {
  return useServerConfigs().get(environmentId)?.environment.capabilities.threadTags === true;
}

export interface ThreadTagCatalogEntry {
  readonly key: string;
  readonly label: string;
  readonly color: ThreadTagColor;
}

/** Every tag on a thread in any connected environment, merged by name. */
export function useThreadTagCatalog(enabled: boolean): ReadonlyArray<ThreadTagCatalogEntry> {
  const shells = useThreadShells(enabled);
  const colorRegistries = useThreadTagColorRegistries();
  return buildSidebarTagLayout({
    statusGroups: [
      {
        section: "active",
        threads: shells.map((shell) => ({
          key: scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id }),
          tags: shell.tags,
        })),
      },
    ],
    colorRegistries,
  }).tags.map(({ key, label, color }) => ({ key, label, color }));
}

export function useThreadTagCommands() {
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: true });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  return {
    setTag: (threadRef: ScopedThreadRef, tag: ThreadTagName, tagged: boolean) =>
      setTag({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag, tagged },
      }),
    /**
     * The color goes to the thread's environment, so every client of it shows the same one. It
     * shows here as a pending write until that environment pushes it back, so the new section never
     * renders in the hashed color first.
     */
    createTag: async (threadRef: ScopedThreadRef, tag: ThreadTagName, color: ThreadTagColor) => {
      const { environmentId } = threadRef;
      const save = {};
      const patch = { threadTagColors: { [threadTagKey(tag)]: color } };
      const settle = (saved?: ServerSettings) =>
        appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
          settlePendingScopedWrites(
            writes,
            { save, environmentId },
            (id) => appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)) ?? undefined,
            saved,
          ),
        );
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
        ...writes,
        { save, environmentId, patch },
      ]);
      const saved = await updateSettings({ environmentId, input: { patch } }).catch(
        (error: unknown) => {
          settle();
          throw error;
        },
      );
      settle(saved._tag === "Success" ? saved.value : undefined);
      return setTag({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag, tagged: true },
      });
    },
  };
}

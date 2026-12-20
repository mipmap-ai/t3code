import type { BotMutationStorage } from "@t3tools/client-runtime/bot-mutations";

import { writeFileAtomically } from "../../../lib/atomic-file";

const DIRECTORY = "bot-mutations";
const SUFFIX = ".json";

async function directory() {
  const { Directory, Paths } = await import("expo-file-system");
  const entry = new Directory(Paths.document, DIRECTORY);
  entry.create({ idempotent: true, intermediates: true });
  return entry;
}

async function planFile(planId: string) {
  const { File } = await import("expo-file-system");
  return new File(await directory(), `${encodeURIComponent(planId)}${SUFFIX}`);
}

/**
 * One document file per reviewed plan, outside the cache so clearing cached data keeps unfinished
 * saves. Each file holds only the shared codec's text, which carries no credentials.
 */
export const expoBotMutationStorage: BotMutationStorage = {
  read: async (planId) => {
    const file = await planFile(planId);
    return file.exists ? await file.text() : null;
  },
  write: async (planId, encoded) => writeFileAtomically(await planFile(planId), encoded),
  remove: async (planId) => {
    const file = await planFile(planId);
    if (file.exists) file.delete();
  },
  list: async () => {
    const { File } = await import("expo-file-system");
    const ids: string[] = [];
    for (const entry of (await directory()).list()) {
      if (!(entry instanceof File) || !entry.name.endsWith(SUFFIX)) continue;
      try {
        ids.push(decodeURIComponent(entry.name.slice(0, -SUFFIX.length)));
      } catch {
        // A name this client did not write; leave it alone.
      }
    }
    return ids;
  },
};

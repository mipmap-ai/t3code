import type { HostResourcesSnapshot } from "@t3tools/contracts";

import type { LoadBalancingCandidate } from "./load-balancing.ts";

const READ_TIMEOUT_MS = 5_000;
// How long other hosts may still answer once one can start work. A healthy host needs less than
// half a second, 200 ms of which it spends measuring its CPU.
const GRACE_MS = 500;
// A loaded host must not win by answering first.
const LOADED_GRACE_MS = 2_000;
const RECENT_READING_MS = 60_000;

export interface HostLoad<Id extends string = string> extends LoadBalancingCandidate {
  readonly environmentId: Id;
}

const lastReadings = new Map<string, { resources: HostResourcesSnapshot; receivedAt: number }>();

/** Keeps a reading in case the host's next one comes late. */
export function rememberHostLoad(
  environmentId: string,
  resources: HostResourcesSnapshot,
  receivedAt: number,
) {
  lastReadings.set(environmentId, { resources, receivedAt });
}

/** Good enough not to wait long for a better host. */
function hasRoomToSpare({ resources, alwaysOn }: HostLoad): boolean {
  if (resources === null || alwaysOn === false) return false;
  const { autopilot, availableMemoryBytes, cpuUtilization, totalMemoryBytes } = resources;
  return (
    cpuUtilization !== null &&
    cpuUtilization <= 0.5 &&
    availableMemoryBytes >= totalMemoryBytes / 4 &&
    !autopilot?.constrained &&
    !autopilot?.parked
  );
}

/**
 * Reads how loaded each host is, without letting one that hangs hold up the others: once a host
 * that can start work has answered, the rest only get a moment to beat it. A host still out by
 * then keeps its last reading if that is recent, but never counts as fresh: it may be asleep, so
 * the reading only ranks it among hosts that gave no answer.
 */
export async function readHostLoads<Id extends string>(input: {
  readonly environmentIds: ReadonlyArray<Id>;
  /** Null when the host gives no reading. */
  readonly read: (environmentId: Id, signal: AbortSignal) => Promise<HostResourcesSnapshot | null>;
  readonly alwaysOn: (environmentId: Id) => boolean | undefined;
  /** Whether a run could start on the host right away. */
  readonly canStart: (load: HostLoad<Id>) => boolean;
  /** The host to use whenever it can start work, so nothing waits once it says so. */
  readonly preferred?: Id | undefined;
  readonly now: () => number;
}): Promise<ReadonlyArray<HostLoad<Id>>> {
  const { environmentIds, now } = input;
  const answers = new Map<Id, HostLoad<Id>>();
  if (environmentIds.length > 0) {
    await new Promise<void>((resolve) => {
      let finishAt = Infinity;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        finishAt = -Infinity;
        clearTimeout(timer);
        resolve();
      };
      const finishWithin = (ms: number) => {
        if (now() + ms >= finishAt) return;
        finishAt = now() + ms;
        clearTimeout(timer);
        // oxlint-disable-next-line effecttsgo/global-timers -- Clients pick a machine from plain promises, outside an Effect runtime.
        timer = setTimeout(finish, ms);
      };
      const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
      for (const environmentId of environmentIds) {
        void input
          .read(environmentId, signal)
          .catch(() => null)
          .then((resources) => {
            const receivedAt = now();
            if (resources) rememberHostLoad(environmentId, resources, receivedAt);
            const alwaysOn = input.alwaysOn(environmentId);
            const load = { environmentId, resources, receivedAt, alwaysOn };
            answers.set(environmentId, load);
            const canStart = input.canStart(load);
            if (
              answers.size === environmentIds.length ||
              (canStart && environmentId === input.preferred)
            )
              finish();
            else if (canStart) finishWithin(hasRoomToSpare(load) ? GRACE_MS : LOADED_GRACE_MS);
          });
      }
    });
  }
  return environmentIds.map((environmentId) => {
    const answer = answers.get(environmentId);
    if (answer) return answer;
    const last = lastReadings.get(environmentId);
    const isRecent = last !== undefined && now() - last.receivedAt <= RECENT_READING_MS;
    return {
      environmentId,
      resources: isRecent ? last.resources : null,
      receivedAt: 0,
      alwaysOn: input.alwaysOn(environmentId),
    };
  });
}

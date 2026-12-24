import type {
  HostPressure,
  HostResourcesSnapshot,
  RunId,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";

type Mode = ServerSettings["autopilotMode"];
const limits = { build: 1, test: 2, install: 1, browser: 2, general: Infinity };
export type WorkKind = keyof typeof limits;

const GiB = 2 ** 30;
const initialMemoryGiB = { general: 0.5, browser: 1, test: 1.5, build: 2, install: 1 };
const writesHeavily = (kind: WorkKind) => kind === "build" || kind === "install";

/** `command` counts after "run" or on its own; `request` is a plain-words way to ask for the job. */
const jobs: ReadonlyArray<{
  readonly kind: WorkKind;
  readonly command: RegExp;
  readonly request?: RegExp;
}> = [
  {
    kind: "install",
    command: /^(?:npm ci|(?:npm|pnpm|bun|yarn|vp|pod|pip) (?:i|install))\b/i,
  },
  {
    kind: "build",
    command:
      /^(?:xcodebuild|(?:gradlew )?assembleDebug|(?:cargo|swift|gradlew?|go|npm run|(?:pnpm|bun|vp|yarn)(?: run)?) build|gradlew)\b/i,
    request: /^compile (?:the )?(?:app|project|workspace)\b/i,
  },
  {
    kind: "browser",
    command: /^(?:npx )?(?:playwright(?: test)?|puppeteer)\b/i,
    request: /^use (?:playwright|puppeteer|browser automation)\b/i,
  },
  {
    kind: "test",
    command:
      /^(?:vitest|pytest|(?:vp run )?check:changed|(?:cargo|go|swift|(?:npm|pnpm|vp|bun|yarn)(?: run)?) test)\b/i,
    request: /^(?:(?:re-?)?run|execute) (?:the )?(?:full )?tests?\b/i,
  },
];

/**
 * The job a message opens by asking for, or is nothing but the command for. A wrong guess holds a
 * chat behind someone else's build for that whole turn. A missed job only starts early, and
 * measured pressure still catches it. So a job named anywhere else in the message does not count.
 */
export function predictWork(text: string): WorkKind {
  const ask = text.replace(
    /^\W*(?:(?:please|now|just|then|ok(?:ay)?|yes|(?:can|could|would) you|go ahead and|let['’]?s)\W+)*/i,
    "",
  );
  const command = ask.replace(/^(?:(?:re-?)?run|execute)\W+(?:(?:the|an?|sh|bash)\W+)?/i, "");
  const job = jobs.find((candidate) => {
    if (candidate.request?.test(ask)) return true;
    const named = candidate.command.exec(command)?.[0];
    if (named === undefined) return false;
    return command !== ask || /^(?:\s+-\S+)*\W*$/.test(command.slice(named.length));
  });
  return job?.kind ?? "general";
}

export interface Work {
  id: RunId;
  threadId: ThreadId;
  kind: WorkKind;
  parentThreadId: ThreadId | null;
  background: boolean;
  since: number;
}

/**
 * Severe pressure may come from outside T3 and never end, so it spaces starts out instead of
 * stopping them: a minute (CPU and IO pressure are one-minute averages) per run of ours that may
 * still finish. With none beside it, waiting relieves nothing, so a user's run, or a child whose
 * parent waits for it, goes soon.
 */
const severePauseMs = (work: Work, peers: number) =>
  peers === 0 && (!work.background || work.parentThreadId !== null)
    ? 15_000
    : 60_000 * Math.max(1, peers);

export class Autopilot {
  private readonly pending = new Map<RunId, Work>();
  private readonly running = new Map<RunId, Work>();
  private readonly waiting = new Set<RunId>();
  private baseline: HostResourcesSnapshot | undefined;
  private readonly history = new Map<WorkKind, number>();
  private readonly childStarts: number[] = [];
  private readonly memoryGiB = new Map<WorkKind, number>();
  private readonly reservations = new Map<
    RunId,
    { until: number; availableBytes: number; observedGiB: number }
  >();
  private diskLow = false;
  private probeUntil = -Infinity;
  private probeRun: RunId | undefined;
  private lastDiskStart = -Infinity;
  private lastStart = -Infinity;
  private lastPressure = -Infinity;
  private lastSample = -Infinity;
  private capacity = 0;
  private constrained = false;
  private critical = false;
  private mode: Mode = "balanced";

  get reclaimIdle() {
    return this.mode !== "off" && this.constrained;
  }

  get snapshot() {
    return {
      running: this.running.size - this.waiting.size,
      parked: this.pending.size,
      capacity: this.capacity,
      constrained: this.constrained,
      critical: this.critical,
    };
  }

  enqueue(work: Work) {
    // Restart replaces the old reservation under the same run id.
    this.release(work.id);
    this.pending.set(work.id, work);
  }

  observeStatus(id: RunId, status: string) {
    if (status === "waiting" && this.running.has(id)) this.waiting.add(id);
    else this.waiting.delete(id);
  }

  release(id: RunId) {
    this.waiting.delete(id);
    if (this.probeRun === id) this.probeRun = undefined;
    this.reservations.delete(id);
    this.pending.delete(id);
    this.running.delete(id);
  }

  sample(host: HostResourcesSnapshot, pressure: HostPressure, mode: Mode, now: number) {
    this.mode = mode;
    const severe =
      pressure.memory === "severe" || pressure.cpu === "severe" || pressure.io === "severe";
    const busy =
      severe ||
      pressure.memory === "elevated" ||
      pressure.cpu === "elevated" ||
      pressure.io === "elevated" ||
      (host.cpuUtilization ?? 0) >= 0.92;
    if (busy) this.lastPressure = now;
    this.diskLow = mode !== "off" && pressure.disk === "severe";
    // Let one start probe the host for a sampling interval after a critical stall.
    if (this.critical && !severe) {
      this.probeUntil = now + 5000;
      this.probeRun = undefined;
    }
    if (mode === "off") {
      this.probeUntil = -Infinity;
      this.lastDiskStart = -Infinity;
    }
    // Reported in every mode, so clients can prefer another machine. With Autopilot off nothing
    // here acts on them: `capacity`, `admit` and `reclaimIdle` follow the mode.
    this.critical = severe;
    this.constrained = now - this.lastPressure < 15_000;
    const scale = mode === "conservative" ? 0.25 : mode === "performance" ? 1 : 0.5;
    const ceiling = Math.max(
      1,
      Math.floor(Math.min(host.cpuCount, host.totalMemoryBytes / 2 ** 30) * scale),
    );
    const freeCores = host.cpuCount * (1 - (host.cpuUtilization ?? 0));
    // Keep a small interactive lane under load. Reopen slots as the measured headroom returns.
    const floor = Math.min(3, Math.max(1, Math.floor(ceiling / 2)));
    const cap =
      pressure.memory === "elevated" || pressure.io === "elevated"
        ? Math.max(1, Math.floor(ceiling / 2))
        : ceiling;
    this.capacity =
      mode === "off" || !this.constrained
        ? ceiling
        : this.critical
          ? 0
          : Math.min(cap, Math.max(floor, Math.floor(freeCores * scale)));
    if (host.sampledAt <= this.lastSample) return;
    this.lastSample = host.sampledAt;
    const previous = this.baseline;
    this.baseline = host;
    for (const [kind, cost] of this.history) {
      this.history.set(kind, 1 + (cost - 1) * 0.95);
    }
    for (const [kind, memory] of this.memoryGiB) {
      const base = initialMemoryGiB[kind];
      this.memoryGiB.set(kind, base + (memory - base) * 0.95);
    }
    for (const work of this.running.values()) {
      if (this.waiting.has(work.id)) continue;
      const agent = pressure.heaviestAgents.find((a) => a.threadId === work.threadId);
      const reservation = this.reservations.get(work.id);
      if (reservation && (agent || this.running.size === 1)) {
        const growth = reservation.availableBytes - host.availableMemoryBytes;
        reservation.observedGiB = Math.max(0, agent?.memoryBytes ?? growth) / GiB;
      }
      // Hosts without per-thread counters only supply a weak estimate during a solo turn.
      if (
        !agent &&
        (!previous || this.running.size !== 1 || previous.sampledAt < work.since - 5000)
      )
        continue;
      const cores = agent
        ? (agent.cpuCores ?? 0)
        : Math.max(0, (host.cpuUtilization ?? 0) - (previous?.cpuUtilization ?? 0)) * host.cpuCount;
      const memory =
        agent?.memoryBytes ??
        (previous?.availableMemoryBytes ?? host.availableMemoryBytes) - host.availableMemoryBytes;
      // Solo deltas describe growth, so a flat sample does not erase a working set.
      const prior = this.memoryGiB.get(work.kind) ?? initialMemoryGiB[work.kind];
      if (memory > 0)
        this.memoryGiB.set(
          work.kind,
          Math.min(
            host.totalMemoryBytes / GiB,
            Math.max(initialMemoryGiB[work.kind], prior * 0.7 + (memory / GiB) * 0.3),
          ),
        );
      const cost = Math.max(1, Math.min(4, Math.max(cores, memory / GiB)));
      this.history.set(work.kind, 0.7 * (this.history.get(work.kind) ?? 1) + 0.3 * cost);
    }
  }

  // Selection and reservation are synchronous so simultaneous worker fibers cannot oversubscribe.
  admit(id: RunId, now: number) {
    const work = this.pending.get(id);
    if (!work) return false;
    if (this.mode !== "off") {
      if (now < this.probeUntil && this.probeRun && !this.waiting.has(this.probeRun)) return false;
      const estimate = (job: Work) => this.memoryGiB.get(job.kind) ?? initialMemoryGiB[job.kind];
      const available = (this.baseline?.availableMemoryBytes ?? Infinity) / GiB;
      const running = Array.from(this.running.values()).filter((r) => !this.waiting.has(r.id));
      const cost = (item: Work) => Math.round(this.history.get(item.kind) ?? 1);
      let byThread: Map<ThreadId, Work> | undefined;
      let pendingParents: Set<ThreadId | null> | undefined;
      while (this.childStarts.length && this.childStarts[0]! <= now - 5000)
        this.childStarts.shift();
      const peersFor = (parentId: ThreadId | null) => {
        if (!parentId) return running;
        byThread ??= new Map(Array.from(this.running.values(), (item) => [item.threadId, item]));
        pendingParents ??= new Set(
          Array.from(this.pending.values(), (item) => item.parentThreadId),
        );
        // Waiting ancestors and other parents awaiting children must not exhaust every slot.
        const ancestors = new Set<ThreadId>();
        let parent: ThreadId | null = parentId;
        while (parent && !ancestors.has(parent)) {
          ancestors.add(parent);
          parent = byThread.get(parent)?.parentThreadId ?? null;
        }
        const parents = pendingParents;
        return running.filter(
          (peer) =>
            !ancestors.has(peer.threadId) &&
            (peer.parentThreadId === parentId || !parents.has(peer.threadId)),
        );
      };
      const eligibility = (item: Work) => {
        if (item.parentThreadId && this.childStarts.length >= 2) return false;
        const peers = peersFor(item.parentThreadId);
        if (this.diskLow && writesHeavily(item.kind) && now - this.lastDiskStart < 5000)
          return false;
        if (
          peers.length &&
          item.background &&
          this.constrained &&
          (this.baseline?.cpuUtilization ?? 0) >= 0.92
        ) {
          // Leave headroom for interactive work without delaying a lone job or its dependencies.
          if (!item.parentThreadId && now - item.since < 30_000) return false;
          if (item.kind !== "general" && peers.some((peer) => peer.kind !== "general"))
            return false;
        }
        const due =
          !this.critical ||
          now - Math.max(item.since, this.lastStart) >= severePauseMs(item, peers.length);
        // Later chats may pass on a calm or severe host, but cannot extend an older job's wait forever.
        if (
          (!this.constrained || this.critical) &&
          item.kind !== "general" &&
          now - item.since >= 30_000 &&
          peers.every((peer) => peer.kind === "general" && peer.since > item.since)
        )
          return due ? "ready" : "drain";
        // Draining must also work when peers occupy every slot on a small host. Severe pressure
        // already spaces chats out, so there they do not also wait for a job that does not fit.
        if (peers.length && item.kind !== "general" && estimate(item) > available)
          return this.critical ? false : "drain";
        const used = peers.reduce((sum, peer) => sum + cost(peer), 0);
        if (
          !this.critical &&
          (this.constrained || item.kind !== "general") &&
          used > 0 &&
          used + cost(item) > this.capacity
        )
          return false;
        if (peers.filter((r) => r.kind === item.kind).length >= limits[item.kind]) return false;
        if (peers.length && item.kind !== "general") {
          // Providers may spend several samples planning before a build starts.
          const reserved = peers.reduce((sum, peer) => {
            const reservation = this.reservations.get(peer.id);
            if (!reservation || now >= reservation.until) return sum;
            return sum + Math.max(0, estimate(peer) - reservation.observedGiB);
          }, 0);
          if (estimate(item) > available - reserved) return false;
        }
        // Work that is not due yet keeps its place in line.
        return due ? "ready" : "drain";
      };
      // Under severe pressure a user's run always goes before background work.
      const priority = (item: Work) =>
        item.since + (item.background ? (this.critical ? 86_400_000 : 30_000) : 0);
      // Most polls are for blocked work. Only a runnable request needs to check its place.
      if (eligibility(work) !== "ready") return false;
      const canPassDrain =
        !this.critical &&
        (work.parentThreadId !== null ||
          (!this.constrained && work.kind === "general" && !work.background));
      const rankOfWork = priority(work);
      let best = Infinity;
      let first = work;
      let draining = false;
      for (const item of this.pending.values()) {
        const rank = priority(item);
        if (rank >= best || rank > rankOfWork) continue;
        const state = item === work ? "ready" : eligibility(item);
        if (!state) continue;
        first = item;
        best = rank;
        draining = state === "drain";
        if (item !== work && rank < rankOfWork && !canPassDrain) return false;
      }
      if (first !== work && !(draining && canPassDrain)) return false;
      if (now < this.probeUntil) this.probeRun = id;
      if (work.parentThreadId) this.childStarts.push(now);
      if (writesHeavily(work.kind)) this.lastDiskStart = now;
    }
    this.lastStart = now;
    this.pending.delete(id);
    this.running.set(id, work);
    this.reservations.set(id, {
      until: now + 60_000,
      availableBytes: this.baseline?.availableMemoryBytes ?? 0,
      observedGiB: 0,
    });
    return true;
  }
}

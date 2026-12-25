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

/** Quotes and pasted blocks before the writer's own words. */
const quoted = /^(?:(?:>.*|```[\s\S]*?(?:```|$))\s*)+/;
/** One quoted or fenced line and nothing else, so that line is the request. */
const onlyQuote = /^(?:>|```(?:\w*\n)?)(.*?)(?:\n?```)?$/;

/**
 * The job a message opens by asking for, or is nothing but the command for. A wrong guess holds a
 * chat behind someone else's build. A missed job only starts early, and measured pressure still
 * catches it. So a job named anywhere else in the message does not count.
 */
export function predictWork(text: string): WorkKind {
  const message = text.trim();
  const own = onlyQuote.exec(message)?.[1] ?? message.replace(quoted, "");
  const ask = own.replace(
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
  /** The threads this delegate works for, nearest first. */
  ancestors: ReadonlyArray<ThreadId>;
  background: boolean;
  since: number;
}

const isChild = (work: Work) => work.ancestors.length > 0;

/** One of the two waits for the other's result, so it must never wait for its slot as well. */
const related = (a: Work, b: Work) =>
  a.ancestors.includes(b.threadId) || b.ancestors.includes(a.threadId);

/**
 * A turn goes on long after its install or build ended, and nothing reports that end. After this
 * long the run counts as ordinary work. Measured pressure still covers a build that takes longer.
 */
const JOB_MS = 10 * 60_000;

/**
 * Severe pressure may come from outside T3 and never end, so it spaces starts out instead of
 * stopping them: a minute (CPU and IO pressure are one-minute averages) per run of ours that may
 * still finish. With none beside it, waiting relieves nothing, so a user's run, or a child whose
 * parent waits for it, goes soon.
 */
const severePauseMs = (work: Work, peers: number) =>
  peers === 0 && (!work.background || isChild(work)) ? 15_000 : 60_000 * Math.max(1, peers);

/** A user's chat, or a child whose parent waits for it. */
const isAwaited = (work: Work) => isChild(work) || (work.kind === "general" && !work.background);

interface Entry extends Work {
  /** Orders arrivals and starts, to tell whether a run started while another was waiting. */
  readonly turn: number;
  /** Started past the limits for elevated pressure. */
  readonly extra: boolean;
}

interface RunningEntry extends Entry {
  readonly startedAt: number;
}

export class Autopilot {
  private readonly pending = new Map<RunId, Entry>();
  private readonly running = new Map<RunId, RunningEntry>();
  private readonly waiting = new Set<RunId>();
  private turn = 0;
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
  /** Not `lastStart`: starts within the elevated limits must not keep pushing back a waiting chat. */
  private lastExtra = -Infinity;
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
    this.pending.set(work.id, { ...work, turn: this.turn++, extra: false });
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
    let extra = false;
    if (this.mode !== "off") {
      if (now < this.probeUntil && this.probeRun && !this.waiting.has(this.probeRun)) return false;
      const estimate = (job: Work) => this.memoryGiB.get(job.kind) ?? initialMemoryGiB[job.kind];
      const available = (this.baseline?.availableMemoryBytes ?? Infinity) / GiB;
      const running = Array.from(this.running.values())
        .filter((r) => !this.waiting.has(r.id))
        .map((r): Entry => (now - r.startedAt < JOB_MS ? r : { ...r, kind: "general" }));
      const cost = (item: Work) => Math.round(this.history.get(item.kind) ?? 1);
      let pendingParents: Set<ThreadId | undefined> | undefined;
      while (this.childStarts.length && this.childStarts[0]! <= now - 5000)
        this.childStarts.shift();
      const peersFor = (item: Work) => {
        const parent = item.ancestors[0];
        pendingParents ??= new Set(Array.from(this.pending.values(), (job) => job.ancestors[0]));
        const parents = pendingParents;
        // For a child, other parents awaiting children must not exhaust every slot either.
        return running.filter(
          (peer) =>
            !related(item, peer) &&
            (!parent || peer.ancestors[0] === parent || !parents.has(peer.threadId)),
        );
      };
      // Under severe pressure a user's run always goes before background work.
      const priority = (item: Work, severe: boolean) =>
        item.since + (item.background ? (severe ? 86_400_000 : 30_000) : 0);
      const elevated = this.constrained && !this.critical;
      const eligibility = (item: Entry, severe: boolean) => {
        if (isChild(item) && this.childStarts.length >= 2) return false;
        // Under elevated pressure a run can start ahead of one that waits: past the limits, or
        // within them because it needs less. It takes no slot from the run it passed and adds
        // nothing to its pause. Only the checks between two heavy jobs still count it.
        const passed = (peer: Entry) =>
          elevated &&
          (severe || peer.extra) &&
          peer.turn > item.turn &&
          priority(peer, severe) > priority(item, severe);
        const peers = peersFor(item).filter(
          (peer) => (item.kind !== "general" && peer.kind !== "general") || !passed(peer),
        );
        if (this.diskLow && writesHeavily(item.kind) && now - this.lastDiskStart < 5000)
          return false;
        if (
          peers.length &&
          item.background &&
          this.constrained &&
          (this.baseline?.cpuUtilization ?? 0) >= 0.92
        ) {
          // Leave headroom for interactive work without delaying a lone job or its dependencies.
          if (!isChild(item) && now - item.since < 30_000) return false;
          if (item.kind !== "general" && peers.some((peer) => peer.kind !== "general"))
            return false;
        }
        const last = this.critical ? this.lastStart : this.lastExtra;
        const due =
          !severe || now - Math.max(item.since, last) >= severePauseMs(item, peers.length);
        // Later chats may pass on a calm or severe host, but cannot extend an older job's wait forever.
        if (
          (!this.constrained || severe) &&
          item.kind !== "general" &&
          now - item.since >= 30_000 &&
          peers.every((peer) => peer.kind === "general" && peer.since > item.since)
        )
          return due ? "ready" : "drain";
        // Draining must also work when peers occupy every slot on a small host. Severe pressure
        // already spaces chats out, so there they do not also wait for a job that does not fit.
        if (peers.length && item.kind !== "general" && estimate(item) > available)
          return severe ? false : "drain";
        const used = peers.reduce((sum, peer) => sum + (passed(peer) ? 0 : cost(peer)), 0);
        if (
          !severe &&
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
      const goesNext = (severe: boolean) => {
        // Most polls are for blocked work. Only a runnable request needs to check its place.
        if (eligibility(work, severe) !== "ready") return false;
        // An older job may be waiting for this run's own delegate to end, so this run goes around it.
        const canPassDrain =
          !severe &&
          (isChild(work) ||
            running.some((peer) => related(work, peer)) ||
            (!this.constrained && work.kind === "general" && !work.background));
        const rankOfWork = priority(work, severe);
        let best = Infinity;
        let first = work;
        let draining = false;
        for (const item of this.pending.values()) {
          // Work that must stay within the limits has no place in the line of those going past them.
          if (severe !== this.critical && !isAwaited(item)) continue;
          if (related(item, work)) continue;
          const rank = priority(item, severe);
          if (rank >= best || rank > rankOfWork) continue;
          const state = item === work ? "ready" : eligibility(item, severe);
          if (!state) continue;
          first = item;
          best = rank;
          draining = state === "drain";
          if (item !== work && rank < rankOfWork && !canPassDrain) return false;
        }
        return first === work || (draining && canPassDrain);
      };
      // The limits for elevated pressure can stay full for hours. A run that someone waits for then
      // goes at the pace and in the order of severe pressure: the milder state must not hold it longer.
      extra = !goesNext(this.critical);
      if (extra && !(elevated && isAwaited(work) && goesNext(true))) return false;
      if (extra || this.critical) this.lastExtra = now;
      if (now < this.probeUntil) this.probeRun = id;
      if (isChild(work)) this.childStarts.push(now);
      if (writesHeavily(work.kind)) this.lastDiskStart = now;
    }
    this.lastStart = now;
    this.pending.delete(id);
    this.running.set(id, { ...work, turn: this.turn++, extra, startedAt: now });
    this.reservations.set(id, {
      until: now + 60_000,
      availableBytes: this.baseline?.availableMemoryBytes ?? 0,
      observedGiB: 0,
    });
    return true;
  }
}

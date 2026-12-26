import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostPressure, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerSettings } from "@t3tools/contracts/settings";

type Mode = ServerSettings["autopilotMode"];
const limits = { build: 1, test: 2, install: 1, browser: 2, general: Infinity };
export type WorkKind = keyof typeof limits;

const GiB = 2 ** 30;
const initialMemoryGiB = { general: 0.5, browser: 1, test: 1.5, build: 2, install: 1 };
const writesHeavily = (kind: WorkKind) => kind === "build" || kind === "install";

/** `command` counts after "run" or as the whole message; `request` is a plain-words way to ask. */
const jobs: ReadonlyArray<{
  readonly kind: WorkKind;
  readonly command: RegExp;
  readonly request: RegExp;
}> = [
  {
    kind: "install",
    command: /^(?:npm ci|yarn$|(?:npm|pnpm|bun|yarn|vp|pod|pip) (?:i|install))\b/i,
    request: /^install (?:the )?dep(?:endencie)?s\b/i,
  },
  {
    kind: "build",
    command:
      /^(?:xcodebuild|make$|(?:gradlew )?assembleDebug|(?:cargo|swift|gradlew?|go|npm run|(?:pnpm|bun|vp|yarn)(?: run)?) build|gradlew)\b/i,
    request:
      /^(?:(?:re-?)?run (?:the|a) build\b|compile (?:the )?(?:app|project|workspace)(?=\W*$|[^\w\s]| (?:and|for|with|again|now)\b))/i,
  },
  {
    kind: "browser",
    command: /^(?:playwright(?: test)?|puppeteer)\b/i,
    request: /^use (?:playwright|puppeteer|browser automation)\b(?! doc)/i,
  },
  {
    kind: "test",
    command:
      /^(?:vitest|pytest|(?:vp run )?check:changed|(?:cargo|go|swift|(?:npm|pnpm|vp|bun|yarn)(?: run)?) test)\b/i,
    request: /^(?:(?:re-?)?run|execute) (?:all )?(?:the )?(?:[\w-]+ )?tests?\b/i,
  },
];

/** Quotes and pasted blocks before the writer's own words. */
const quoted = /^(?:(?:>.*|```[\s\S]*?(?:```|$))\s*)+/;
/** One quoted or fenced line and nothing else, so that line is the request. */
const onlyQuote = /^(?:>|```(?:\w*\n)?)(.*?)(?:\n?```)?$/;
/** "Looks good. Run the tests." Not "Fix the redirect, then run the tests." */
const leadIn = /^\W*\w[\w'’]*(?: [\w'’]+){0,2}[,.!)]\s+(?!(?:and|then)\b)/i;
const openers =
  /^\W*(?:(?:please|now|just|then|and|also|so|hey|ok(?:ay)?|yes|(?:can|could|would|will) you|first|i(?:['’]d like| need| want) you to|we need to|go ahead and|let['’]?s|sudo|npx|cd \S+ &&)\W+)*/i;
/** "run the tests only if you change code", "run npm install? or is it already done" */
const notNow = /^\W*(?:(?:only )?(?:if|when|after|unless)|\?\s*(?:no|or))\b/i;
/** A flag, path, package or subcommand, not a word of a sentence. */
const argument = /^[-.:@~]|\/|\w[.:=@_-]\w|[a-z][A-Z]|^(?:run|build|test|clean|all|again|please)\b/;
/** Words that tell how a command went: "npm install hangs". */
const verdict =
  /^(?:hang|fail|crash|broke|error|issue|problem|stuck|slow|time|work|done|finish|complet|succe)/i;

function isCommandLine(kind: WorkKind, rest: string) {
  const words = rest.split(/[;|&]/, 1)[0]!.match(/\S*\w\S*/g) ?? [];
  if (words.some((word) => verdict.test(word))) return false;
  const plain = words.filter((word, i) => !argument.test(word) && !words[i - 1]?.startsWith("-"));
  // One plain word can be a package. Several are a sentence.
  return plain.length <= (kind === "install" ? 1 : 0);
}

function jobIn(words: string): WorkKind | undefined {
  const ask = words.replace(openers, "");
  const command = ask.replace(
    /^(?:(?:re-?)?run|execute)\W+(?:(?:the|an?|sh|bash|sudo|npx)\W+)?/i,
    "",
  );
  return jobs.find((job) => {
    const asked = job.request.exec(ask)?.[0];
    if (asked !== undefined) return !notNow.test(ask.slice(asked.length));
    const named = job.command.exec(command)?.[0];
    if (named === undefined) return false;
    const rest = command.slice(named.length);
    if (command !== ask) return !notNow.test(rest);
    return /^[^\n?]{1,200}$/.test(ask) && isCommandLine(job.kind, rest);
  })?.kind;
}

/**
 * The job a message opens by asking for, or is nothing but the command for. A wrong guess holds a
 * chat behind someone else's build. A missed job only starts early, and measured pressure still
 * catches it. So a job named anywhere else in the message does not count.
 */
export function predictWork(text: string): WorkKind {
  const message = text.trim().replace(/ {2,}/g, " ");
  const own = onlyQuote.exec(message)?.[1] ?? message.replace(quoted, "");
  return jobIn(own) ?? jobIn(own.replace(leadIn, "")) ?? "general";
}

export interface Work {
  id: RunId;
  threadId: ThreadId;
  kind: WorkKind;
  /** The threads this delegate works for, nearest first. */
  ancestors: ReadonlyArray<ThreadId>;
  background: boolean;
  /** When it was asked for. */
  since: number;
  /** When it got here. A follow-up first waits for its own thread's turn to end. */
  queuedAt: number;
}

const isChild = (work: Work) => work.ancestors.length > 0;
/** Nobody waits for it. */
const isBot = (work: Work) => work.background && !isChild(work);

/** One of the two waits for the other's result, so it must never wait for its slot as well. */
const related = (a: Work, b: Work) =>
  a.ancestors.includes(b.threadId) || b.ancestors.includes(a.threadId);

/**
 * A turn goes on long after its install or build ended, and nothing reports that end. After this
 * long the run counts as ordinary work, and measured pressure covers a build that takes longer.
 * A user's job that waited this long counts the same: each slot taken when it got here has lapsed.
 */
const JOB_MS = 10 * 60_000;

/**
 * Severe pressure may come from outside T3 and never end, so it spaces starts out instead of
 * stopping them: a minute (CPU and IO pressure are one-minute averages) per run of ours that may
 * still finish, up to five. With none beside it, waiting relieves nothing, so a user's run, or a
 * child whose parent waits for it, goes soon.
 */
const severePauseMs = (work: Work, peers: number) =>
  peers === 0 && !isBot(work) ? 15_000 : 60_000 * Math.min(5, Math.max(1, peers));

interface Entry extends Work {
  /** Orders arrivals and starts, to tell whether a run started while another was waiting. */
  readonly turn: number;
  /** Unfinished delegates its parent had asked for before this one. */
  readonly ahead: number;
  /** Started past the limits, at the pace of severe pressure. */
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
  private recoveringUntil = -Infinity;
  private lastDiskStart = -Infinity;
  private lastStart = -Infinity;
  /** Not `lastStart`: chats and bots within the limits must not keep pushing back a run that waits. */
  private lastExtra = -Infinity;
  private lastPressure = -Infinity;
  private lastSample = -Infinity;
  private ceiling = 1;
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
    const parent = work.ancestors[0];
    const others = [...this.pending.values(), ...this.running.values()];
    const ahead = parent ? others.filter((other) => other.ancestors[0] === parent).length : 0;
    this.pending.set(work.id, { ...work, turn: this.turn++, ahead, extra: false });
  }

  observeStatus(id: RunId, status: string) {
    if (status === "waiting" && this.running.has(id)) this.waiting.add(id);
    else this.waiting.delete(id);
  }

  release(id: RunId) {
    this.waiting.delete(id);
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
    const constrained = now - this.lastPressure < 15_000;
    // Whatever pressure held back starts one run at a time, with a new sample of the host between.
    if (this.critical && !severe)
      this.recoveringUntil = now + 5000 * Math.max(1, this.pending.size);
    else if (this.constrained && !constrained)
      this.recoveringUntil = now + 5000 * this.pending.size;
    if (mode === "off") {
      this.recoveringUntil = -Infinity;
      this.lastDiskStart = -Infinity;
    }
    // Reported in every mode, so clients can prefer another machine. With Autopilot off nothing
    // here acts on them: `capacity`, `admit` and `reclaimIdle` follow the mode.
    this.critical = severe;
    this.constrained = constrained;
    const scale = mode === "conservative" ? 0.25 : mode === "performance" ? 1 : 0.5;
    this.ceiling = Math.max(
      1,
      Math.floor(Math.min(host.cpuCount, host.totalMemoryBytes / 2 ** 30) * scale),
    );
    const freeCores = host.cpuCount * (1 - (host.cpuUtilization ?? 0));
    // Keep a small interactive lane under load. Reopen slots as the measured headroom returns.
    const floor = Math.min(3, Math.max(1, Math.floor(this.ceiling / 2)));
    const cap =
      pressure.memory === "elevated" || pressure.io === "elevated"
        ? Math.max(1, Math.floor(this.ceiling / 2))
        : this.ceiling;
    this.capacity =
      mode === "off" || !this.constrained
        ? this.ceiling
        : this.critical
          ? 1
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
      const recovering = now < this.recoveringUntil;
      if (recovering && now - this.lastStart < 5000) return false;
      const estimate = (job: Work) => this.memoryGiB.get(job.kind) ?? initialMemoryGiB[job.kind];
      const available = (this.baseline?.availableMemoryBytes ?? Infinity) / GiB;
      const lapse = (job: Entry, from: number): Entry =>
        now - from < JOB_MS ? job : { ...job, kind: "general" };
      const running = Array.from(this.running.values())
        .filter((r) => !this.waiting.has(r.id))
        .map((r) => lapse(r, r.startedAt));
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
      // While starts are spaced out, work for a user goes before background work, and a parent's
      // later delegates line up behind its first, so that many of them do not hold up a chat.
      const priority = (item: Entry, severe: boolean) =>
        severe || recovering
          ? item.since + item.ahead * 300_000 + (item.background ? 86_400_000 : 0)
          : item.since + (item.background ? 30_000 : 0);
      const eligibility = (entry: Entry, severe: boolean) => {
        // Only where starts are spaced out, or all overdue jobs would start at once.
        const item = severe && !entry.background ? lapse(entry, entry.queuedAt) : entry;
        if (isChild(item) && this.childStarts.length >= 2) return false;
        // Below severe pressure a run can start ahead of one that waits: past the limits, or
        // within them because it needs less. It takes no slot from the run it passed and adds
        // nothing to its pause. Only the checks between two heavy jobs still count it.
        const passed = (peer: Entry) =>
          !this.critical &&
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
        // The pause alone would let more bots pile up than elevated pressure does. They wait only
        // for each other here, because a chat beside them can go on for hours.
        if (severe && isBot(item) && peers.filter(isBot).length >= this.ceiling) return false;
        const last = this.critical ? this.lastStart : this.lastExtra;
        const due =
          !severe || now - Math.max(item.since, last) >= severePauseMs(item, peers.length);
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
          if (severe !== this.critical && isBot(item)) continue;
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
      // The limits can stay full for hours. A run that someone waits for then goes at the pace and in
      // the order of severe pressure: a calmer host must not hold it longer.
      extra = !goesNext(this.critical);
      if (extra && (isBot(work) || !goesNext(true))) return false;
      // An overdue job must not start right beside one that is within the limits.
      if (extra || this.critical || work.kind !== "general") this.lastExtra = now;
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

import type { TstackLoopsStatusResponse } from "@t3tools/contracts/tstackLoops";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  isValidTstackRunId,
  linkAndSortParsedRuns,
  parseJournalRun,
  type ParsedRunInternal,
} from "./parser.ts";

const MAX_RETURNED_RUNS = 40;
const MAX_SCANNED_RUNS = 256;
const MAX_CACHE_ENTRIES = 320;
const MAX_REQUEST_PREVIEW_CHARS = 2_048;

interface CachedRunEntry {
  readonly journalMtimeMs: number;
  readonly journalSize: number;
  readonly requestMtimeMs: number;
  readonly parsed: ParsedRunInternal | null;
}

interface RunCandidate {
  readonly runId: string;
  readonly runDir: string;
  readonly journalPath: string;
  readonly journalMtimeMs: number;
  readonly journalSize: number;
}

const fullsendStateDirConfig = Config.option(Config.String("FULLSEND_STATE_DIR"));
const homeDirConfig = Config.option(Config.String("HOME"));
const userProfileConfig = Config.option(Config.String("USERPROFILE"));

const resolveTstackLoopsStateDirEffect = Effect.gen(function* () {
  const pathService = yield* Path.Path;
  const explicitOpt = yield* fullsendStateDirConfig.pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isSome(explicitOpt) && explicitOpt.value.trim().length > 0) {
    return pathService.resolve(explicitOpt.value.trim());
  }
  const homeOpt = yield* homeDirConfig.pipe(Effect.orElseSucceed(() => Option.none()));
  const profileOpt = yield* userProfileConfig.pipe(Effect.orElseSucceed(() => Option.none()));
  const home =
    (Option.isSome(homeOpt) && homeOpt.value.trim()) ||
    (Option.isSome(profileOpt) && profileOpt.value.trim()) ||
    "/";
  return pathService.join(home, ".local", "state", "tstack-fullsend");
});

function statMtimeMs(info: FileSystem.File.Info): number {
  return Option.match(info.mtime, {
    onNone: () => 0,
    onSome: (date) => date.getTime(),
  });
}

export function createTstackLoopsReader(options?: {
  readonly stateDir?: string;
  readonly maxRuns?: number;
}) {
  const cache = new Map<string, CachedRunEntry>();
  const maxRuns = options?.maxRuns ?? MAX_RETURNED_RUNS;

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const scannedAt = DateTime.formatIso(yield* DateTime.now);
    const stateDir =
      options?.stateDir !== undefined
        ? pathService.resolve(options.stateDir)
        : yield* resolveTstackLoopsStateDirEffect;
    const runsDir = pathService.join(stateDir, "runs");

    const dirNamesOpt = yield* fs.readDirectory(runsDir).pipe(Effect.option);
    if (Option.isNone(dirNamesOpt)) {
      cache.clear();
      return { runs: [], scannedAt } satisfies TstackLoopsStatusResponse;
    }

    const candidates: RunCandidate[] = [];
    const candidateById = new Map<string, RunCandidate>();

    for (const runId of dirNamesOpt.value) {
      if (!isValidTstackRunId(runId)) continue;
      const runDir = pathService.join(runsDir, runId);
      const journalPath = pathService.join(runDir, "journal.jsonl");
      const journalInfoOpt = yield* fs.stat(journalPath).pipe(Effect.option);
      if (Option.isNone(journalInfoOpt) || journalInfoOpt.value.type !== "File") {
        continue;
      }
      const candidate: RunCandidate = {
        runId,
        runDir,
        journalPath,
        journalMtimeMs: statMtimeMs(journalInfoOpt.value),
        journalSize: Number(journalInfoOpt.value.size),
      };
      candidates.push(candidate);
      candidateById.set(runId, candidate);
    }

    candidates.sort((a, b) => {
      if (b.journalMtimeMs !== a.journalMtimeMs) {
        return b.journalMtimeMs - a.journalMtimeMs;
      }
      return b.runId.localeCompare(a.runId);
    });

    const selected = candidates.slice(0, Math.max(MAX_SCANNED_RUNS, maxRuns * 4));
    const loadedRunIds = new Set<string>();
    const parsedRuns: ParsedRunInternal[] = [];

    const loadCandidate = Effect.fn("TstackLoopsService.loadCandidate")(function* (
      candidate: RunCandidate,
    ) {
      if (loadedRunIds.has(candidate.runId)) return;
      loadedRunIds.add(candidate.runId);

      const requestPath = pathService.join(candidate.runDir, "request.txt");
      const requestInfoOpt = yield* fs.stat(requestPath).pipe(Effect.option);
      const hasRequestFile = Option.isSome(requestInfoOpt) && requestInfoOpt.value.type === "File";
      const requestMtimeMs = hasRequestFile ? statMtimeMs(requestInfoOpt.value) : -1;

      const cacheKey = candidate.journalPath;
      const cached = cache.get(cacheKey);
      if (
        cached &&
        cached.journalMtimeMs === candidate.journalMtimeMs &&
        cached.journalSize === candidate.journalSize &&
        cached.requestMtimeMs === requestMtimeMs
      ) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
        if (cached.parsed) parsedRuns.push(cached.parsed);
        return;
      }

      const journalContentOpt = yield* fs.readFileString(candidate.journalPath).pipe(Effect.option);
      if (Option.isNone(journalContentOpt)) return;

      let requestText: string | null = null;
      if (hasRequestFile) {
        const rawReqOpt = yield* fs.readFileString(requestPath).pipe(Effect.option);
        if (Option.isSome(rawReqOpt)) {
          requestText = rawReqOpt.value.slice(0, MAX_REQUEST_PREVIEW_CHARS);
        }
      }

      const parsed = parseJournalRun({
        runId: candidate.runId,
        journalContent: journalContentOpt.value,
        requestText,
      });

      cache.delete(cacheKey);
      cache.set(cacheKey, {
        journalMtimeMs: candidate.journalMtimeMs,
        journalSize: candidate.journalSize,
        requestMtimeMs,
        parsed,
      });
      while (cache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }

      if (parsed) parsedRuns.push(parsed);
    });

    for (const candidate of selected) {
      yield* loadCandidate(candidate);
    }

    const extraParentIds: string[] = [];
    for (const parsed of parsedRuns) {
      const parentId = parsed.summary.splitParentRunId;
      if (parentId && !loadedRunIds.has(parentId)) {
        extraParentIds.push(parentId);
      }
    }
    for (const parentId of extraParentIds) {
      const parentCandidate = candidateById.get(parentId);
      if (parentCandidate) {
        yield* loadCandidate(parentCandidate);
      }
    }

    const knownJournalPaths = new Set(candidates.map((candidate) => candidate.journalPath));
    for (const key of cache.keys()) {
      if (!knownJournalPaths.has(key)) {
        cache.delete(key);
      }
    }

    return {
      runs: linkAndSortParsedRuns(parsedRuns, maxRuns),
      scannedAt,
    } satisfies TstackLoopsStatusResponse;
  });
}

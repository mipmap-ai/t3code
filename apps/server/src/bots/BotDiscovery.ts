import type { EnvironmentId, IsoDateTime, ProjectId, ScheduledTaskId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import {
  resolveTypeSafeConnectionFromValues,
  type TypeSafeConnection,
} from "../threadTags/ThreadTagSuggester.ts";

export const JEV_BOT_DISCOVERY_MODEL = "jev-latest";
export const DISCOVERY_CONFIG_FILENAME = "ultra-bot-discovery.json";
export const DISCOVERY_CONFIG_ENV_VAR = "ULTRA_BOTS_DISCOVERY_CONFIG";
export const BOT_SEMANTIC_MIN_SCORE = 0.7;
const BOT_LEXICAL_MIN_SCORE = 0.35;
const MAX_BOTS_PER_JEV_BATCH = 40;
const MAX_TOTAL_JEV_BOTS = 1_000;
const JEV_BATCH_CONCURRENCY = 4;
const MAX_FALLBACK_OTHER_BOTS = 25;
const MAX_QUERY_CHARS = 500;
const MAX_CANDIDATE_DESCRIPTION_CHARS = 420;
const MAX_CONFIG_BYTES = 8_192;
const JEV_DISCOVERY_TIMEOUT = Duration.millis(4_500);

export type BotCloudMode = "pinned" | "any";

export interface BotTriggerBrief {
  readonly taskId: ScheduledTaskId;
  readonly title: string;
  readonly enabled: boolean;
  readonly scheduleType: "interval" | "fixed_time" | "once" | "webhook";
  readonly scheduleSummary: string;
  readonly nextRunAt: IsoDateTime | null;
}

/**
 * Safe catalog view of one Bot for discovery and ranking.
 * Excludes instructions, trigger prompts, gate scripts, and webhook URLs/secrets.
 */
export interface BotDiscoveryCandidate {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly botId: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly skills: ReadonlyArray<string>;
  readonly cloudMode?: BotCloudMode | undefined;
  readonly triggerCount: number;
  readonly triggers: ReadonlyArray<BotTriggerBrief>;
}

interface BotDiscoveryMatch extends BotDiscoveryCandidate {
  readonly score?: number | undefined;
  readonly matchReason: "semantic" | "lexical" | "catalog";
}

interface BotDiscoveryResult {
  readonly source: "jev" | "partial" | "fallback" | "catalog";
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
  readonly otherBots?: ReadonlyArray<BotDiscoveryCandidate> | undefined;
  readonly totalMatches: number;
  readonly totalEvaluated: number;
  readonly nextOffset?: number | undefined;
  readonly truncated: boolean;
  readonly note?: string | undefined;
}

interface TypeSafeBotDiscoveryConnection extends TypeSafeConnection {
  readonly model: string;
}

interface JevBatchEvaluation {
  readonly matched: ReadonlyArray<BotDiscoveryMatch>;
  readonly unanswered: ReadonlyArray<BotDiscoveryCandidate>;
  readonly validCount: number;
}

const SystemOneAnswer = Schema.Struct({
  type: Schema.String,
  noul: Schema.optional(Schema.Number),
});

const SystemOneResponse = Schema.Struct({
  answers: Schema.Record(Schema.String, SystemOneAnswer),
});

const decodeSystemOneResponse = Schema.decodeUnknownOption(SystemOneResponse);

const BotDiscoveryConfigFile = Schema.Struct({
  baseUrl: Schema.String,
  apiKey: Schema.String,
  model: Schema.optional(Schema.String),
  allowPrivateHttp: Schema.optional(Schema.Boolean),
});

const decodeBotDiscoveryConfigFile = Schema.decodeEffect(
  Schema.fromJsonString(BotDiscoveryConfigFile),
);

const DECIMAL_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;
const PURE_HEX_IPV6_RE = /^[0-9a-f:]+$/i;

/**
 * Allows plain HTTP only to literal numeric loopback, RFC 1918 private IPv4,
 * Tailscale CGNAT IPv4 (100.64.0.0/10), IPv6 loopback (::1), or RFC 4193 ULA (fc00::/7).
 * Never accepts DNS hostnames, public IPs, or link-local metadata addresses.
 */
export function isAllowedPrivateHttpIpLiteral(hostname: string): boolean {
  if (DECIMAL_IPV4_RE.test(hostname)) {
    const octets = hostname.split(".").map((part) => Number(part));
    if (
      octets.length !== 4 ||
      octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ) {
      return false;
    }
    const [a, b] = octets as [number, number, number, number];
    if (a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }

  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const inner = hostname.slice(1, -1).toLowerCase();
    if (inner === "::1") return true;
    if (!PURE_HEX_IPV6_RE.test(inner) || !inner.includes(":")) return false;
    const firstGroup = inner.split(":", 1)[0];
    if (!firstGroup || firstGroup.length > 4) return false;
    const firstWord = Number.parseInt(firstGroup, 16);
    if (!Number.isFinite(firstWord)) return false;
    return firstWord >= 0xfc00 && firstWord <= 0xfdff;
  }

  return false;
}

export function validateBotDiscoveryBaseUrl(
  rawBaseUrl: string,
  allowPrivateHttp: boolean,
): string | null {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === "https:") return trimmed.replace(/\/+$/u, "");
  if (url.protocol !== "http:") return null;
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") {
    return trimmed.replace(/\/+$/u, "");
  }
  if (allowPrivateHttp && isAllowedPrivateHttpIpLiteral(url.hostname)) {
    return trimmed.replace(/\/+$/u, "");
  }
  return null;
}

type DiscoveryConfigFileLoadResult =
  | { readonly _tag: "absent" }
  | { readonly _tag: "invalid" }
  | { readonly _tag: "configured"; readonly connection: TypeSafeBotDiscoveryConnection };

/**
 * Loads optional profile-scoped mode-0600 operator override `<secretsDir>/ultra-bot-discovery.json`
 * (or `ULTRA_BOTS_DISCOVERY_CONFIG`). Fails closed on symlinks, group/world permissions, wrong owner,
 * invalid JSON, or disallowed plain-HTTP endpoints.
 */
const loadBotDiscoveryConfigFile = Effect.fn("BotDiscovery.loadConfigFile")(function* (input: {
  readonly secretsDir?: string | undefined;
  readonly envConfigPath?: string | undefined;
}): Effect.fn.Return<DiscoveryConfigFileLoadResult> {
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fsOption)) return { _tag: "absent" };
  const fs = fsOption.value;

  const override = input.envConfigPath?.trim();
  let configPath: string | undefined;
  if (override && override.length > 0) {
    configPath = override;
  } else if (input.secretsDir && Option.isSome(pathOption)) {
    configPath = pathOption.value.join(input.secretsDir, DISCOVERY_CONFIG_FILENAME);
  }
  if (configPath === undefined) return { _tag: "absent" };

  type StatBefore =
    | { readonly _tag: "found"; readonly info: FileSystem.File.Info }
    | { readonly _tag: "absent" }
    | { readonly _tag: "invalid" };

  const statBefore: StatBefore = yield* fs.lstat(configPath).pipe(
    Effect.map((info): StatBefore => ({ _tag: "found", info })),
    Effect.catch((error): Effect.Effect<StatBefore> =>
      typeof error === "object" &&
      error !== null &&
      "reason" in error &&
      typeof error.reason === "object" &&
      error.reason !== null &&
      "_tag" in error.reason &&
      error.reason._tag === "NotFound"
        ? Effect.succeed({ _tag: "absent" })
        : Effect.succeed({ _tag: "invalid" }),
    ),
  );
  if (statBefore._tag === "absent") return { _tag: "absent" };
  if (statBefore._tag === "invalid") return { _tag: "invalid" };

  if (statBefore.info.type !== "File") {
    yield* Effect.logWarning("Ultra Bot discovery config is not a regular file; failing closed.");
    return { _tag: "invalid" };
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(configPath);
      const info = yield* file.stat;
      const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
      const uidMismatch =
        currentUid !== undefined && (Option.isNone(info.uid) || info.uid.value !== currentUid);
      const modeTooBroad = currentUid !== undefined && (info.mode & 0o077) !== 0;
      if (
        info.type !== "File" ||
        uidMismatch ||
        modeTooBroad ||
        Number(info.size) > MAX_CONFIG_BYTES ||
        info.dev !== statBefore.info.dev ||
        Option.getOrUndefined(info.ino) !== Option.getOrUndefined(statBefore.info.ino)
      ) {
        yield* Effect.logWarning(
          "Ultra Bot discovery config failed ownership or mode-0600 verification; failing closed.",
        );
        return { _tag: "invalid" as const };
      }
      const bytes = yield* file.readAlloc(MAX_CONFIG_BYTES);
      if (Option.isNone(bytes)) return { _tag: "invalid" as const };
      const decoded = yield* decodeBotDiscoveryConfigFile(new TextDecoder().decode(bytes.value));
      const apiKey = decoded.apiKey.trim();
      const baseUrl = validateBotDiscoveryBaseUrl(
        decoded.baseUrl,
        decoded.allowPrivateHttp === true,
      );
      if (!apiKey || baseUrl === null) {
        yield* Effect.logWarning(
          "Ultra Bot discovery config has an invalid endpoint or missing key; failing closed.",
        );
        return { _tag: "invalid" as const };
      }
      const configuredModel = decoded.model?.trim();
      return {
        _tag: "configured" as const,
        connection: {
          baseUrl,
          apiKey,
          model:
            configuredModel && configuredModel.length > 0
              ? configuredModel
              : JEV_BOT_DISCOVERY_MODEL,
        },
      };
    }),
  ).pipe(
    Effect.catch(() =>
      Effect.logWarning("Ultra Bot discovery config could not be loaded; failing closed.").pipe(
        Effect.as({ _tag: "invalid" as const }),
      ),
    ),
  );
});

export const resolveBotDiscoveryConnection = Effect.fn("BotDiscovery.resolveConnection")(
  function* (): Effect.fn.Return<TypeSafeBotDiscoveryConnection | null> {
    const env = yield* HostProcess.Environment;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fileResult = yield* loadBotDiscoveryConfigFile({
      secretsDir: Option.isSome(serverConfig) ? serverConfig.value.secretsDir : undefined,
      envConfigPath: env[DISCOVERY_CONFIG_ENV_VAR],
    });
    if (fileResult._tag === "configured") return fileResult.connection;
    if (fileResult._tag === "invalid") return null;
    return resolveTypeSafeBotDiscoveryConnection(env);
  },
);

const STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "about",
  "agent",
  "agents",
  "all",
  "an",
  "and",
  "any",
  "anything",
  "are",
  "around",
  "automation",
  "automations",
  "be",
  "bot",
  "bots",
  "can",
  "could",
  "do",
  "everything",
  "find",
  "for",
  "from",
  "get",
  "got",
  "have",
  "help",
  "i",
  "in",
  "is",
  "it",
  "list",
  "me",
  "my",
  "need",
  "of",
  "on",
  "one",
  "ones",
  "or",
  "please",
  "search",
  "set",
  "show",
  "some",
  "specialist",
  "specialists",
  "that",
  "the",
  "there",
  "things",
  "this",
  "to",
  "up",
  "ve",
  "what",
  "where",
  "which",
  "who",
  "with",
  "you",
]);

function candidateKey(candidate: Pick<BotDiscoveryCandidate, "environmentId" | "botId">): string {
  return `${candidate.environmentId}\u0000${candidate.botId}`;
}

function trimClean(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function resolveTypeSafeBotDiscoveryConnection(
  env: Readonly<Record<string, string | undefined>>,
): TypeSafeBotDiscoveryConnection | null {
  const base = resolveTypeSafeConnectionFromValues(env);
  if (base === null) return null;
  const configuredModel = env.TYPESAFE_MODEL?.trim();
  return {
    ...base,
    model:
      configuredModel && configuredModel.length > 0 ? configuredModel : JEV_BOT_DISCOVERY_MODEL,
  };
}

/**
 * Formats only safe job metadata for semantic evaluation.
 * Keeps machine names out when a description exists so host labels do not cause false positives.
 */
function formatCandidateJobDescription(candidate: BotDiscoveryCandidate): string {
  const name = trimClean(candidate.name, 100);
  const description = trimClean(candidate.description, 240);
  const parts: Array<string> = [description.length > 0 ? `${name}: ${description}` : name];

  if (candidate.skills.length > 0) {
    const skills = candidate.skills
      .map((skill) => trimClean(skill, 48))
      .filter(Boolean)
      .slice(0, 8);
    if (skills.length > 0) parts.push(`Skills: ${skills.join(", ")}.`);
  }

  const triggerTitles = candidate.triggers
    .map((trigger) => trimClean(trigger.title, 80))
    .filter((title) => title.length > 0 && title.toLowerCase() !== name.toLowerCase())
    .slice(0, 6);
  if (triggerTitles.length > 0) {
    parts.push(`Triggers: ${triggerTitles.join(", ")}.`);
  }

  if (description.length === 0 && candidate.skills.length === 0 && triggerTitles.length === 0) {
    const project = candidate.projectTitle ? trimClean(candidate.projectTitle, 80) : "";
    if (project.length > 0) parts.push(`Project: ${project}.`);
  }

  return trimClean(parts.join(" "), MAX_CANDIDATE_DESCRIPTION_CHARS);
}

/**
 * Builds the `POST /v1/systemone` payload using the empirically validated Jev formulation.
 */
export function buildJevBotDiscoveryRequest(
  query: string,
  candidates: ReadonlyArray<BotDiscoveryCandidate>,
  model: string = JEV_BOT_DISCOVERY_MODEL,
): {
  readonly keys: ReadonlyArray<{ readonly key: string; readonly candidate: BotDiscoveryCandidate }>;
  readonly body: Record<string, unknown>;
} | null {
  const request = trimClean(query, MAX_QUERY_CHARS);
  if (request.length === 0 || candidates.length === 0) return null;

  const keys = candidates.map((candidate, index) => ({
    key: `b${index}`,
    candidate,
  }));

  const questions: Record<
    string,
    {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria: { readonly true: string; readonly false: string };
    }
  > = {};

  for (const { key, candidate } of keys) {
    const description = formatCandidateJobDescription(candidate);
    questions[key] = {
      type: "noul",
      instructions: `Would this automation belong in a collection of the kind the user is looking for? ${description}`,
      criteria: {
        true: "Its job is an example of the requested class of activities, including a narrower subtopic.",
        false: "Its job describes a different domain.",
      },
    };
  }

  return {
    keys,
    body: {
      model,
      state: { request },
      questions,
    },
  };
}

function compareStableIdentity(left: BotDiscoveryCandidate, right: BotDiscoveryCandidate): number {
  if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
  const nameOrder = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  if (nameOrder !== 0) return nameOrder;
  const envOrder = left.environmentId.localeCompare(right.environmentId);
  if (envOrder !== 0) return envOrder;
  return left.botId.localeCompare(right.botId);
}

function compareMatches(left: BotDiscoveryMatch, right: BotDiscoveryMatch): number {
  const leftScore = left.score ?? 0;
  const rightScore = right.score ?? 0;
  if (Math.abs(rightScore - leftScore) > 1e-6) return rightScore - leftScore;
  return compareStableIdentity(left, right);
}

function isExactCandidateMatch(query: string, candidate: BotDiscoveryCandidate): number | null {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (candidate.botId.trim().toLowerCase() === normalized) return 1;
  if (candidate.name.trim().toLowerCase() === normalized) return 0.98;
  return null;
}

/**
 * Evaluates a single Jev batch response. Missing or malformed per-item answers are returned
 * in `unanswered` so callers treat them as partial/fallback rather than false negatives.
 */
export function evaluateJevBotBatch(
  query: string,
  keys: ReadonlyArray<{ readonly key: string; readonly candidate: BotDiscoveryCandidate }>,
  responseBody: unknown,
  minScore: number = BOT_SEMANTIC_MIN_SCORE,
): JevBatchEvaluation | null {
  const decoded = decodeSystemOneResponse(responseBody);
  if (Option.isNone(decoded)) return null;
  const answers = decoded.value.answers;
  let validCount = 0;
  const matched: Array<BotDiscoveryMatch> = [];
  const unanswered: Array<BotDiscoveryCandidate> = [];

  for (const { key, candidate } of keys) {
    const answer = answers[key];
    const raw = answer?.noul;
    const hasNumericScore =
      answer?.type === "noul" &&
      typeof raw === "number" &&
      Number.isFinite(raw) &&
      raw >= 0 &&
      raw <= 1;
    const exactScore = isExactCandidateMatch(query, candidate);

    if (hasNumericScore) {
      validCount += 1;
      if (raw >= minScore || exactScore !== null) {
        const score = exactScore !== null ? Math.max(exactScore, raw) : raw;
        matched.push({
          ...candidate,
          score: Number(score.toFixed(4)),
          matchReason: raw >= minScore ? "semantic" : "lexical",
        });
      }
      continue;
    }

    if (exactScore !== null) {
      matched.push({
        ...candidate,
        score: exactScore,
        matchReason: "lexical",
      });
    } else {
      unanswered.push(candidate);
    }
  }

  if (keys.length > 0 && validCount === 0) return null;
  matched.sort(compareMatches);
  return { matched, unanswered, validCount };
}

function tokenize(text: string): ReadonlyArray<string> {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function stemToken(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 3 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function tokenMatches(queryToken: string, haystackTokens: ReadonlySet<string>): boolean {
  if (haystackTokens.has(queryToken)) return true;
  const queryStem = stemToken(queryToken);
  if (haystackTokens.has(queryStem)) return true;
  if (queryStem.length < 4) return false;
  for (const token of haystackTokens) {
    if (token.length >= 4 && (token.startsWith(queryStem) || queryStem.startsWith(token))) {
      return true;
    }
  }
  return false;
}

function meaningfulQueryTokens(query: string): ReadonlyArray<string> {
  const unique = new Set<string>();
  for (const token of tokenize(query)) {
    if (!STOPWORDS.has(token)) unique.add(token);
  }
  return [...unique];
}

function rankBotsLexically(
  query: string,
  candidates: ReadonlyArray<BotDiscoveryCandidate>,
  minScore: number = BOT_LEXICAL_MIN_SCORE,
): {
  readonly broadCatalog: boolean;
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
} {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return {
      broadCatalog: true,
      matches: [...candidates]
        .sort(compareStableIdentity)
        .map((candidate) => ({ ...candidate, matchReason: "catalog" as const })),
    };
  }

  const queryTokens = meaningfulQueryTokens(normalized);
  if (queryTokens.length === 0) {
    return {
      broadCatalog: true,
      matches: [...candidates]
        .sort(compareStableIdentity)
        .map((candidate) => ({ ...candidate, matchReason: "catalog" as const })),
    };
  }

  const ranked: Array<BotDiscoveryMatch> = [];
  for (const candidate of candidates) {
    const exactScore = isExactCandidateMatch(normalized, candidate);
    if (exactScore !== null) {
      ranked.push({ ...candidate, score: exactScore, matchReason: "lexical" });
      continue;
    }

    const nameLower = candidate.name.toLowerCase();
    const descriptionLower = candidate.description.toLowerCase();
    const triggerText = candidate.triggers
      .map((trigger) => `${trigger.title} ${trigger.scheduleType}`)
      .join(" ");
    const skillsText = candidate.skills.join(" ");
    const combinedText = [
      candidate.name,
      candidate.description,
      skillsText,
      triggerText,
      candidate.projectTitle ?? "",
      candidate.environmentLabel,
    ].join(" ");

    let score = 0;
    if (nameLower.includes(normalized)) {
      score = nameLower.startsWith(normalized) ? 0.9 : 0.85;
    } else if (
      descriptionLower.includes(normalized) ||
      skillsText.toLowerCase().includes(normalized) ||
      triggerText.toLowerCase().includes(normalized)
    ) {
      score = 0.75;
    } else {
      const nameTokens = new Set(tokenize(candidate.name).flatMap((t) => [t, stemToken(t)]));
      const bodyTokens = new Set(tokenize(combinedText).flatMap((t) => [t, stemToken(t)]));
      let hits = 0;
      let nameHits = 0;
      for (const token of queryTokens) {
        if (tokenMatches(token, nameTokens)) {
          hits += 1;
          nameHits += 1;
        } else if (tokenMatches(token, bodyTokens)) {
          hits += 1;
        }
      }
      if (hits > 0) {
        const coverage = hits / queryTokens.length;
        const nameBonus = (nameHits / queryTokens.length) * 0.18;
        score = Math.min(0.82, 0.3 + coverage * 0.45 + nameBonus);
      }
    }

    if (score >= minScore) {
      ranked.push({
        ...candidate,
        score: Number(score.toFixed(4)),
        matchReason: "lexical",
      });
    }
  }

  ranked.sort(compareMatches);
  return { broadCatalog: false, matches: ranked };
}

function chunkCandidates(
  candidates: ReadonlyArray<BotDiscoveryCandidate>,
  batchSize: number,
): ReadonlyArray<ReadonlyArray<BotDiscoveryCandidate>> {
  const chunks: Array<ReadonlyArray<BotDiscoveryCandidate>> = [];
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    chunks.push(candidates.slice(offset, offset + batchSize));
  }
  return chunks;
}

function paginateMatches(
  allMatches: ReadonlyArray<BotDiscoveryMatch>,
  offset: number,
  limit: number,
): {
  readonly page: ReadonlyArray<BotDiscoveryMatch>;
  readonly nextOffset: number | undefined;
} {
  const page = allMatches.slice(offset, offset + limit);
  const nextOffset = offset + page.length < allMatches.length ? offset + page.length : undefined;
  return { page, nextOffset };
}

export const discoverBots = Effect.fn("BotDiscovery.discover")(function* (input: {
  readonly query?: string | undefined;
  readonly candidates: ReadonlyArray<BotDiscoveryCandidate>;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly minSemanticScore?: number | undefined;
}): Effect.fn.Return<BotDiscoveryResult> {
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
  const minSemanticScore = input.minSemanticScore ?? BOT_SEMANTIC_MIN_SCORE;
  const trimmedQuery = trimClean(input.query ?? "", MAX_QUERY_CHARS);
  const totalEvaluated = input.candidates.length;

  if (totalEvaluated === 0) {
    return {
      source: trimmedQuery.length === 0 ? "catalog" : "fallback",
      matches: [],
      totalMatches: 0,
      totalEvaluated: 0,
      truncated: false,
    };
  }

  const orderedAll = [...input.candidates].sort(compareStableIdentity);

  if (trimmedQuery.length === 0) {
    const allMatches = orderedAll.map((candidate) => ({
      ...candidate,
      matchReason: "catalog" as const,
    }));
    const { page, nextOffset } = paginateMatches(allMatches, offset, limit);
    return {
      source: "catalog",
      matches: page,
      totalMatches: allMatches.length,
      totalEvaluated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      truncated: nextOffset !== undefined,
    };
  }

  const connection = yield* resolveBotDiscoveryConnection();
  if (connection !== null) {
    // Always evaluate exact ID/name matches across the full catalog before any batch cap.
    const exactMatches = new Map<string, BotDiscoveryMatch>();
    const remainingForJev: Array<BotDiscoveryCandidate> = [];
    for (const candidate of orderedAll) {
      const exactScore = isExactCandidateMatch(trimmedQuery, candidate);
      if (exactScore !== null) {
        exactMatches.set(candidateKey(candidate), {
          ...candidate,
          score: exactScore,
          matchReason: "lexical",
        });
      }
      remainingForJev.push(candidate);
    }

    const jevWindow = remainingForJev.slice(0, MAX_TOTAL_JEV_BOTS);
    const overflowCandidates = remainingForJev.slice(MAX_TOTAL_JEV_BOTS);
    const batches = chunkCandidates(jevWindow, MAX_BOTS_PER_JEV_BATCH);

    const runSemantic = Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return yield* Effect.forEach(
        batches,
        (batch) =>
          Effect.gen(function* () {
            const prepared = buildJevBotDiscoveryRequest(trimmedQuery, batch, connection.model);
            if (prepared === null) {
              return { matched: [], unanswered: [], validCount: 0 } satisfies JevBatchEvaluation;
            }
            const request = HttpClientRequest.post(`${connection.baseUrl}/v1/systemone`).pipe(
              HttpClientRequest.bearerToken(connection.apiKey),
              HttpClientRequest.bodyJsonUnsafe(prepared.body),
            );
            const response = yield* http.execute(request);
            if (response.status < 200 || response.status >= 300) {
              return null;
            }
            const json = yield* response.json;
            return evaluateJevBotBatch(trimmedQuery, prepared.keys, json, minSemanticScore);
          }).pipe(
            Effect.timeout(JEV_DISCOVERY_TIMEOUT),
            Effect.orElseSucceed(() => null),
          ),
        { concurrency: JEV_BATCH_CONCURRENCY },
      );
    });

    const existingClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const batchResults = Option.isSome(existingClient)
      ? yield* runSemantic.pipe(
          Effect.provideService(HttpClient.HttpClient, existingClient.value),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        )
      : yield* runSemantic.pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        );

    let totalValidSemanticAnswers = 0;
    const mergedMatches = new Map<string, BotDiscoveryMatch>(exactMatches);
    const unansweredCandidates: Array<BotDiscoveryCandidate> = [...overflowCandidates];

    batchResults.forEach((result, index) => {
      if (result === null) {
        for (const candidate of batches[index] ?? []) {
          if (!mergedMatches.has(candidateKey(candidate))) {
            unansweredCandidates.push(candidate);
          }
        }
        return;
      }
      totalValidSemanticAnswers += result.validCount;
      for (const match of result.matched) {
        const key = candidateKey(match);
        const existing = mergedMatches.get(key);
        if (existing === undefined || (match.score ?? 0) > (existing.score ?? 0)) {
          mergedMatches.set(key, match);
        }
      }
      for (const candidate of result.unanswered) {
        if (!mergedMatches.has(candidateKey(candidate))) {
          unansweredCandidates.push(candidate);
        }
      }
    });

    if (totalValidSemanticAnswers > 0) {
      // Never treat missing/malformed/overflow items as negatives: score them lexically and expose remaining summaries.
      const fallbackUnmatched: Array<BotDiscoveryCandidate> = [];
      if (unansweredCandidates.length > 0) {
        const lexicalForUnanswered = rankBotsLexically(trimmedQuery, unansweredCandidates);
        const lexMatchedKeys = new Set<string>();
        for (const match of lexicalForUnanswered.matches) {
          const key = candidateKey(match);
          lexMatchedKeys.add(key);
          if (!mergedMatches.has(key)) {
            mergedMatches.set(key, match);
          }
        }
        for (const candidate of unansweredCandidates) {
          const key = candidateKey(candidate);
          if (!mergedMatches.has(key) && !lexMatchedKeys.has(key)) {
            fallbackUnmatched.push(candidate);
          }
        }
        fallbackUnmatched.sort(compareStableIdentity);
      }

      const allMatches = [...mergedMatches.values()].sort(compareMatches);
      const { page, nextOffset } = paginateMatches(allMatches, offset, limit);
      const partial = unansweredCandidates.length > 0;
      const otherBots = partial ? fallbackUnmatched.slice(0, MAX_FALLBACK_OTHER_BOTS) : undefined;
      const otherBotsTruncated = partial && fallbackUnmatched.length > MAX_FALLBACK_OTHER_BOTS;

      return {
        source: partial ? "partial" : "jev",
        matches: page,
        ...(otherBots !== undefined && otherBots.length > 0 ? { otherBots } : {}),
        totalMatches: allMatches.length,
        totalEvaluated,
        ...(nextOffset === undefined ? {} : { nextOffset }),
        truncated: nextOffset !== undefined || otherBotsTruncated,
        ...(partial
          ? {
              note: `Semantic discovery returned partial results (${unansweredCandidates.length} Bot(s) fell back to lexical/catalog summary rather than being excluded).`,
            }
          : {}),
      };
    }
  }

  const lexical = rankBotsLexically(trimmedQuery, orderedAll);
  if (lexical.broadCatalog) {
    const { page, nextOffset } = paginateMatches(lexical.matches, offset, limit);
    return {
      source: "catalog",
      matches: page,
      totalMatches: lexical.matches.length,
      totalEvaluated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      truncated: nextOffset !== undefined,
    };
  }

  const { page, nextOffset } = paginateMatches(lexical.matches, offset, limit);
  const allMatchedKeys = new Set(lexical.matches.map(candidateKey));
  const remaining = orderedAll.filter((candidate) => !allMatchedKeys.has(candidateKey(candidate)));
  const otherBots = offset === 0 ? remaining.slice(0, MAX_FALLBACK_OTHER_BOTS) : [];

  return {
    source: "fallback",
    matches: page,
    ...(otherBots.length > 0 ? { otherBots } : {}),
    totalMatches: lexical.matches.length,
    totalEvaluated,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    truncated:
      nextOffset !== undefined || (offset === 0 && remaining.length > MAX_FALLBACK_OTHER_BOTS),
    note:
      otherBots.length > 0
        ? "Semantic Bot discovery (TypeSafe) is unavailable; returned lexical matches plus compact summaries of remaining Bots so you can select conceptual matches."
        : "Semantic Bot discovery (TypeSafe) is unavailable; returned lexical matches only.",
  };
});

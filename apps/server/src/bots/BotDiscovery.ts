import type {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { UltraBotMcpTool } from "@t3tools/contracts/scheduledTask";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";
import {
  resolveTypeSafeConnectionFromValues,
  type TypeSafeConnection,
} from "../threadTags/ThreadTagSuggester.ts";

export const JEV_BOT_DISCOVERY_MODEL = "jev-latest";
export const DISCOVERY_CONFIG_FILENAME = "ultra-bot-discovery.json";
export const DISCOVERY_CONFIG_ENV_VAR = "ULTRA_BOTS_DISCOVERY_CONFIG";
export const BOT_SEMANTIC_MIN_SCORE = 0.7;
export const BOT_SEMANTIC_NEAR_MISS_MIN_SCORE = 0.35;
const BOT_LEXICAL_MIN_SCORE = 0.35;
const MAX_BOTS_PER_JEV_BATCH = 40;
const MAX_TOTAL_JEV_BOTS = 1_000;
const JEV_BATCH_CONCURRENCY = 4;
const MAX_QUERY_CHARS = 500;
const MAX_CANDIDATE_DESCRIPTION_CHARS = 420;
const MAX_CONFIG_BYTES = 8_192;
const JEV_DISCOVERY_TIMEOUT = Duration.millis(4_500);

export type BotCloudMode = "pinned" | "any";

export interface BotTriggerBrief {
  readonly taskId: ScheduledTaskId;
  readonly title: string;
  readonly enabled: boolean;
  readonly scheduleType: "interval" | "fixed_time" | "once" | "webhook" | "event";
  readonly scheduleSummary: string;
  readonly nextRunAt: IsoDateTime | null;
}

/**
 * Safe public catalog view of one Bot for user-facing discovery results.
 * Excludes hidden search profiles, legacy description, instructions, trigger prompts,
 * gate scripts, and webhook URLs/secrets.
 */
export interface BotDiscoveryCandidate {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly botId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly skills: ReadonlyArray<string>;
  readonly cloudMode?: BotCloudMode | undefined;
  readonly mcpTool?: UltraBotMcpTool | undefined;
  readonly triggerCount: number;
  readonly triggers: ReadonlyArray<BotTriggerBrief>;
}

/**
 * Internal-only discovery input pairing a safe public Bot candidate with its hidden
 * auto-generated search profile purpose. `searchProfile` is used strictly for ranking
 * and is never emitted in public results.
 */
export interface BotDiscoveryIndexedCandidate {
  readonly candidate: BotDiscoveryCandidate;
  readonly searchProfile?: string | undefined;
}

export interface BotDiscoveryMatch extends BotDiscoveryCandidate {
  readonly score?: number | undefined;
  readonly matchReason: "semantic" | "lexical" | "catalog";
}

export interface BotDiscoveryPossibleMatch extends BotDiscoveryCandidate {
  readonly score: number;
}

export interface BotDiscoveryEvaluation {
  readonly source: "jev" | "partial" | "fallback" | "catalog";
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
  readonly possibleMatches: ReadonlyArray<BotDiscoveryPossibleMatch>;
  readonly otherBots: ReadonlyArray<BotDiscoveryCandidate>;
  readonly totalEvaluated: number;
  readonly unansweredCount?: number | undefined;
}

export interface BotDiscoveryResult {
  readonly source: "jev" | "partial" | "fallback" | "catalog";
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
  readonly possibleMatches?: ReadonlyArray<BotDiscoveryPossibleMatch> | undefined;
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
  readonly nearMisses: ReadonlyArray<BotDiscoveryPossibleMatch>;
  readonly unanswered: ReadonlyArray<BotDiscoveryIndexedCandidate>;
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

/**
 * Additional generic request/UI/Bot-management words that must not trigger explicit
 * name-mention protection or spurious lexical matches when paired with a distinctive term.
 */
const GENERIC_NAME_STOPWORDS: ReadonlySet<string> = new Set([
  "am",
  "as",
  "assistant",
  "assistants",
  "at",
  "been",
  "but",
  "by",
  "change",
  "check",
  "config",
  "configuration",
  "configure",
  "create",
  "delete",
  "detail",
  "details",
  "did",
  "disable",
  "disabled",
  "does",
  "edit",
  "editor",
  "enable",
  "enabled",
  "go",
  "going",
  "has",
  "he",
  "helper",
  "helpers",
  "her",
  "here",
  "his",
  "history",
  "how",
  "if",
  "info",
  "inspect",
  "instruction",
  "instructions",
  "into",
  "its",
  "job",
  "jobs",
  "just",
  "let",
  "like",
  "manage",
  "menu",
  "modify",
  "no",
  "not",
  "now",
  "off",
  "onto",
  "open",
  "option",
  "options",
  "our",
  "out",
  "over",
  "page",
  "panel",
  "pause",
  "paused",
  "preference",
  "preferences",
  "prompt",
  "prompts",
  "remove",
  "resume",
  "run",
  "runs",
  "schedule",
  "scheduled",
  "schedules",
  "screen",
  "see",
  "setting",
  "settings",
  "setup",
  "she",
  "should",
  "so",
  "start",
  "status",
  "stop",
  "tab",
  "take",
  "task",
  "tasks",
  "their",
  "them",
  "then",
  "they",
  "trigger",
  "triggers",
  "turn",
  "update",
  "us",
  "view",
  "want",
  "was",
  "we",
  "were",
  "when",
  "why",
  "will",
  "window",
  "would",
  "yes",
  "your",
]);

/**
 * Property/UI nouns that can immediately follow an apostrophe-less possessive Bot name
 * (e.g. "take me to jokers settings page") without stripping trailing "s" globally.
 */
const POSSESSIVE_FOLLOW_WORDS: ReadonlySet<string> = new Set([
  "bot",
  "config",
  "configuration",
  "detail",
  "details",
  "editor",
  "history",
  "info",
  "instruction",
  "instructions",
  "option",
  "options",
  "page",
  "panel",
  "preference",
  "preferences",
  "prompt",
  "prompts",
  "run",
  "runs",
  "schedule",
  "schedules",
  "screen",
  "setting",
  "settings",
  "setup",
  "status",
  "trigger",
  "triggers",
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

function toPublicCandidate(candidate: BotDiscoveryCandidate): BotDiscoveryCandidate {
  return {
    environmentId: candidate.environmentId,
    environmentLabel: candidate.environmentLabel,
    botId: candidate.botId,
    name: candidate.name,
    enabled: candidate.enabled,
    projectId: candidate.projectId,
    projectTitle: candidate.projectTitle,
    skills: candidate.skills,
    ...(candidate.cloudMode === undefined ? {} : { cloudMode: candidate.cloudMode }),
    triggerCount: candidate.triggerCount,
    triggers: candidate.triggers,
  };
}

/**
 * Formats only safe job metadata plus the hidden auto-generated search profile for semantic evaluation.
 * Keeps machine names, raw instructions, and legacy descriptions out of Jev payloads.
 */
function formatCandidateJobDescription(entry: BotDiscoveryIndexedCandidate): string {
  const { candidate } = entry;
  const name = trimClean(candidate.name, 100);
  const purpose = trimClean(entry.searchProfile ?? "", 240);
  const parts: Array<string> = [purpose.length > 0 ? `${name}: ${purpose}` : name];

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

  if (purpose.length === 0 && candidate.skills.length === 0 && triggerTitles.length === 0) {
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
  entries: ReadonlyArray<BotDiscoveryIndexedCandidate>,
  model: string = JEV_BOT_DISCOVERY_MODEL,
): {
  readonly keys: ReadonlyArray<{
    readonly key: string;
    readonly entry: BotDiscoveryIndexedCandidate;
  }>;
  readonly body: Record<string, unknown>;
} | null {
  const request = trimClean(query, MAX_QUERY_CHARS);
  if (request.length === 0 || entries.length === 0) return null;

  const keys = entries.map((entry, index) => ({
    key: `b${index}`,
    entry,
  }));

  const questions: Record<
    string,
    {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria: { readonly true: string; readonly false: string };
    }
  > = {};

  for (const { key, entry } of keys) {
    const description = formatCandidateJobDescription(entry);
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

function compareScoredCandidates(
  left: BotDiscoveryCandidate & { readonly score?: number | undefined },
  right: BotDiscoveryCandidate & { readonly score?: number | undefined },
): number {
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
 * Protects exact botId/name matches as well as distinctive explicit name mentions inside longer
 * phrases (e.g. "Joker's settings" / "Take me to Joker’s settings") across both semantic and
 * lexical discovery, while refusing spurious matches on generic stopwords/UI nouns.
 */
function explicitCandidateMatchScore(
  query: string,
  candidate: BotDiscoveryCandidate,
): number | null {
  const exactScore = isExactCandidateMatch(query, candidate);
  if (exactScore !== null) return exactScore;

  const strippedQuery = stripPossessiveSuffix(query).trim().toLowerCase();
  const strippedName = stripPossessiveSuffix(candidate.name).trim().toLowerCase();
  if (strippedQuery.length >= 2 && strippedName === strippedQuery) {
    return 0.98;
  }

  if (queryNamesCandidate(query, candidate.name)) {
    return 0.86;
  }
  return null;
}

/**
 * Evaluates a single Jev batch response. Missing or malformed per-item answers are returned
 * in `unanswered` so callers treat them as partial/fallback rather than false negatives.
 * Ambiguous scores in [nearMissMinScore, minScore) are returned in `nearMisses` sorted descending.
 */
export function evaluateJevBotBatch(
  query: string,
  keys: ReadonlyArray<{ readonly key: string; readonly entry: BotDiscoveryIndexedCandidate }>,
  responseBody: unknown,
  minScore: number = BOT_SEMANTIC_MIN_SCORE,
  nearMissMinScore: number = BOT_SEMANTIC_NEAR_MISS_MIN_SCORE,
): JevBatchEvaluation | null {
  const decoded = decodeSystemOneResponse(responseBody);
  if (Option.isNone(decoded)) return null;
  const answers = decoded.value.answers;
  let validCount = 0;
  const matched: Array<BotDiscoveryMatch> = [];
  const nearMisses: Array<BotDiscoveryPossibleMatch> = [];
  const unanswered: Array<BotDiscoveryIndexedCandidate> = [];

  for (const { key, entry } of keys) {
    const publicCandidate = toPublicCandidate(entry.candidate);
    const answer = answers[key];
    const raw = answer?.noul;
    const hasNumericScore =
      answer?.type === "noul" &&
      typeof raw === "number" &&
      Number.isFinite(raw) &&
      raw >= 0 &&
      raw <= 1;
    const exactScore = explicitCandidateMatchScore(query, publicCandidate);

    if (hasNumericScore) {
      validCount += 1;
      if (raw >= minScore || exactScore !== null) {
        const score = exactScore !== null ? Math.max(exactScore, raw) : raw;
        matched.push({
          ...publicCandidate,
          score: Number(score.toFixed(4)),
          matchReason: raw >= minScore ? "semantic" : "lexical",
        });
      } else if (raw >= nearMissMinScore) {
        nearMisses.push({
          ...publicCandidate,
          score: Number(raw.toFixed(4)),
        });
      }
      continue;
    }

    if (exactScore !== null) {
      matched.push({
        ...publicCandidate,
        score: exactScore,
        matchReason: "lexical",
      });
    } else {
      unanswered.push(entry);
    }
  }

  if (keys.length > 0 && validCount === 0) return null;
  matched.sort(compareScoredCandidates);
  nearMisses.sort(compareScoredCandidates);
  return { matched, nearMisses, unanswered, validCount };
}

function tokenize(text: string): ReadonlyArray<string> {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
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

function stripPossessiveSuffix(text: string): string {
  return text.replace(/['’ʼ]s(?![\p{L}\p{N}])/giu, "");
}

function isDistinctiveNameToken(token: string): boolean {
  return token.length >= 2 && !STOPWORDS.has(token) && !GENERIC_NAME_STOPWORDS.has(token);
}

function containsExplicitNameSequence(
  haystack: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const lastOffset = needle.length - 1;
  const lastNeedle = needle[lastOffset]!;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let prefixMatch = true;
    for (let offset = 0; offset < lastOffset; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        prefixMatch = false;
        break;
      }
    }
    if (!prefixMatch) continue;
    const candidateLast = haystack[start + lastOffset]!;
    if (candidateLast === lastNeedle) return true;
    const nextToken = haystack[start + needle.length];
    if (
      nextToken !== undefined &&
      POSSESSIVE_FOLLOW_WORDS.has(nextToken) &&
      lastNeedle.length >= 3 &&
      !lastNeedle.endsWith("s") &&
      candidateLast === `${lastNeedle}s` &&
      (needle.length > 1 || isDistinctiveNameToken(lastNeedle))
    ) {
      return true;
    }
  }
  return false;
}

function queryNamesCandidate(query: string, candidateName: string): boolean {
  const trimmedName = candidateName.trim();
  if (trimmedName.length < 2) return false;
  const nameTokens = tokenize(stripPossessiveSuffix(trimmedName));
  if (nameTokens.length === 0 || !nameTokens.some(isDistinctiveNameToken)) {
    return false;
  }
  return containsExplicitNameSequence(tokenize(stripPossessiveSuffix(query)), nameTokens);
}

function meaningfulQueryTokens(query: string): ReadonlyArray<string> {
  const unique = new Set<string>();
  for (const token of tokenize(stripPossessiveSuffix(query))) {
    if (!STOPWORDS.has(token)) unique.add(token);
  }
  return [...unique];
}

function rankBotsLexically(
  query: string,
  entries: ReadonlyArray<BotDiscoveryIndexedCandidate>,
  minScore: number = BOT_LEXICAL_MIN_SCORE,
): {
  readonly broadCatalog: boolean;
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
} {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return {
      broadCatalog: true,
      matches: [...entries]
        .sort((left, right) => compareStableIdentity(left.candidate, right.candidate))
        .map((entry) => ({
          ...toPublicCandidate(entry.candidate),
          matchReason: "catalog" as const,
        })),
    };
  }

  const broadQueryTokens = meaningfulQueryTokens(normalized);
  if (broadQueryTokens.length === 0) {
    return {
      broadCatalog: true,
      matches: [...entries]
        .sort((left, right) => compareStableIdentity(left.candidate, right.candidate))
        .map((entry) => ({
          ...toPublicCandidate(entry.candidate),
          matchReason: "catalog" as const,
        })),
    };
  }
  const distinctiveQueryTokens = broadQueryTokens.filter(
    (token) => !GENERIC_NAME_STOPWORDS.has(token),
  );
  const queryTokens = distinctiveQueryTokens.length > 0 ? distinctiveQueryTokens : broadQueryTokens;

  const ranked: Array<BotDiscoveryMatch> = [];
  for (const entry of entries) {
    const publicCandidate = toPublicCandidate(entry.candidate);
    const exactScore = explicitCandidateMatchScore(normalized, publicCandidate);
    if (exactScore !== null) {
      ranked.push({ ...publicCandidate, score: exactScore, matchReason: "lexical" });
      continue;
    }

    const nameLower = publicCandidate.name.toLowerCase();
    const profileText = entry.searchProfile ?? "";
    const profileLower = profileText.toLowerCase();
    const triggerText = publicCandidate.triggers
      .map((trigger) => `${trigger.title} ${trigger.scheduleType}`)
      .join(" ");
    const skillsText = publicCandidate.skills.join(" ");
    // Match strictly on job fields + hidden search profile so host labels like "Home Mac" never match unrelated Bots.
    const fallbackProject =
      profileLower.trim().length === 0 &&
      skillsText.trim().length === 0 &&
      triggerText.trim().length === 0
        ? (publicCandidate.projectTitle ?? "")
        : "";
    const combinedText = [
      publicCandidate.name,
      profileText,
      skillsText,
      triggerText,
      fallbackProject,
    ].join(" ");

    let score = 0;
    if (nameLower.includes(normalized)) {
      score = nameLower.startsWith(normalized) ? 0.9 : 0.85;
    } else if (
      profileLower.includes(normalized) ||
      skillsText.toLowerCase().includes(normalized) ||
      triggerText.toLowerCase().includes(normalized)
    ) {
      score = 0.75;
    } else {
      const nameTokens = new Set(tokenize(publicCandidate.name).flatMap((t) => [t, stemToken(t)]));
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
        ...publicCandidate,
        score: Number(score.toFixed(4)),
        matchReason: "lexical",
      });
    }
  }

  ranked.sort(compareScoredCandidates);
  return { broadCatalog: false, matches: ranked };
}

function chunkCandidates(
  entries: ReadonlyArray<BotDiscoveryIndexedCandidate>,
  batchSize: number,
): ReadonlyArray<ReadonlyArray<BotDiscoveryIndexedCandidate>> {
  const chunks: Array<ReadonlyArray<BotDiscoveryIndexedCandidate>> = [];
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    chunks.push(entries.slice(offset, offset + batchSize));
  }
  return chunks;
}

/**
 * Pages cleanly across matches -> possibleMatches -> otherBots with one honest offset/nextOffset,
 * ensuring every Bot in large libraries remains reachable.
 */
function paginateDiscoveryBuckets(
  allMatches: ReadonlyArray<BotDiscoveryMatch>,
  allPossibleMatches: ReadonlyArray<BotDiscoveryPossibleMatch>,
  allOtherBots: ReadonlyArray<BotDiscoveryCandidate>,
  offset: number,
  limit: number,
): {
  readonly matches: ReadonlyArray<BotDiscoveryMatch>;
  readonly possibleMatches: ReadonlyArray<BotDiscoveryPossibleMatch>;
  readonly otherBots: ReadonlyArray<BotDiscoveryCandidate>;
  readonly nextOffset: number | undefined;
} {
  const mLen = allMatches.length;
  const pLen = allPossibleMatches.length;
  const total = mLen + pLen + allOtherBots.length;
  const end = Math.min(total, offset + limit);

  const mStart = Math.min(offset, mLen);
  const mEnd = Math.min(end, mLen);
  const matches = mEnd > mStart ? allMatches.slice(mStart, mEnd) : [];

  const pStart = Math.max(0, Math.min(offset - mLen, pLen));
  const pEnd = Math.max(0, Math.min(end - mLen, pLen));
  const possibleMatches = pEnd > pStart ? allPossibleMatches.slice(pStart, pEnd) : [];

  const oBase = mLen + pLen;
  const oStart = Math.max(0, Math.min(offset - oBase, allOtherBots.length));
  const oEnd = Math.max(0, Math.min(end - oBase, allOtherBots.length));
  const otherBots = oEnd > oStart ? allOtherBots.slice(oStart, oEnd) : [];

  const returned = matches.length + possibleMatches.length + otherBots.length;
  const nextOffset = offset + returned < total ? offset + returned : undefined;
  return { matches, possibleMatches, otherBots, nextOffset };
}

/**
 * Evaluates one host's indexed Bot candidates without applying final pagination so multiple hosts
 * can rank privately against their own hidden search profiles and merge scores safely.
 */
export const evaluateBotDiscovery = Effect.fn("BotDiscovery.evaluate")(function* (input: {
  readonly query?: string | undefined;
  readonly candidates: ReadonlyArray<BotDiscoveryIndexedCandidate>;
  readonly minSemanticScore?: number | undefined;
}): Effect.fn.Return<BotDiscoveryEvaluation> {
  const minSemanticScore = input.minSemanticScore ?? BOT_SEMANTIC_MIN_SCORE;
  const trimmedQuery = trimClean(input.query ?? "", MAX_QUERY_CHARS);
  const totalEvaluated = input.candidates.length;

  if (totalEvaluated === 0) {
    return {
      source: trimmedQuery.length === 0 ? "catalog" : "fallback",
      matches: [],
      possibleMatches: [],
      otherBots: [],
      totalEvaluated: 0,
    };
  }

  const orderedAll = [...input.candidates].sort((left, right) =>
    compareStableIdentity(left.candidate, right.candidate),
  );

  if (trimmedQuery.length === 0) {
    return {
      source: "catalog",
      matches: orderedAll.map((entry) => ({
        ...toPublicCandidate(entry.candidate),
        matchReason: "catalog" as const,
      })),
      possibleMatches: [],
      otherBots: [],
      totalEvaluated,
    };
  }

  const connection = yield* resolveBotDiscoveryConnection();
  if (connection !== null) {
    // Always evaluate exact ID/name and distinctive explicit name matches across the full catalog before any batch cap.
    const exactMatches = new Map<string, BotDiscoveryMatch>();
    const remainingForJev: Array<BotDiscoveryIndexedCandidate> = [];
    for (const entry of orderedAll) {
      const publicCandidate = toPublicCandidate(entry.candidate);
      const exactScore = explicitCandidateMatchScore(trimmedQuery, publicCandidate);
      if (exactScore !== null) {
        exactMatches.set(candidateKey(publicCandidate), {
          ...publicCandidate,
          score: exactScore,
          matchReason: "lexical",
        });
      }
      remainingForJev.push(entry);
    }

    const jevWindow = remainingForJev.slice(0, MAX_TOTAL_JEV_BOTS);
    const overflowEntries = remainingForJev.slice(MAX_TOTAL_JEV_BOTS);
    const batches = chunkCandidates(jevWindow, MAX_BOTS_PER_JEV_BATCH);

    const runSemantic = Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      return yield* Effect.forEach(
        batches,
        (batch) =>
          Effect.gen(function* () {
            const prepared = buildJevBotDiscoveryRequest(trimmedQuery, batch, connection.model);
            if (prepared === null) {
              return {
                matched: [],
                nearMisses: [],
                unanswered: [],
                validCount: 0,
              } satisfies JevBatchEvaluation;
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
    const mergedNearMisses = new Map<string, BotDiscoveryPossibleMatch>();
    const unansweredEntries: Array<BotDiscoveryIndexedCandidate> = [...overflowEntries];

    batchResults.forEach((result, index) => {
      if (result === null) {
        for (const entry of batches[index] ?? []) {
          if (!mergedMatches.has(candidateKey(entry.candidate))) {
            unansweredEntries.push(entry);
          }
        }
        return;
      }
      totalValidSemanticAnswers += result.validCount;
      for (const match of result.matched) {
        const key = candidateKey(match);
        mergedNearMisses.delete(key);
        const existing = mergedMatches.get(key);
        const matchScore = match.score ?? 0;
        const existingScore = existing?.score ?? 0;
        if (
          existing === undefined ||
          matchScore > existingScore ||
          (matchScore === existingScore &&
            match.matchReason === "semantic" &&
            existing.matchReason !== "semantic")
        ) {
          mergedMatches.set(key, match);
        }
      }
      for (const nearMiss of result.nearMisses) {
        const key = candidateKey(nearMiss);
        if (mergedMatches.has(key)) continue;
        const existing = mergedNearMisses.get(key);
        if (existing === undefined || nearMiss.score > existing.score) {
          mergedNearMisses.set(key, nearMiss);
        }
      }
      for (const entry of result.unanswered) {
        const key = candidateKey(entry.candidate);
        if (!mergedMatches.has(key) && !mergedNearMisses.has(key)) {
          unansweredEntries.push(entry);
        }
      }
    });

    if (totalValidSemanticAnswers > 0) {
      // Never treat missing/malformed/overflow items as negatives: score them lexically and expose remaining summaries.
      const fallbackUnmatched: Array<BotDiscoveryCandidate> = [];
      if (unansweredEntries.length > 0) {
        const lexicalForUnanswered = rankBotsLexically(trimmedQuery, unansweredEntries);
        const lexMatchedKeys = new Set<string>();
        for (const match of lexicalForUnanswered.matches) {
          const key = candidateKey(match);
          lexMatchedKeys.add(key);
          if (!mergedMatches.has(key)) {
            mergedNearMisses.delete(key);
            mergedMatches.set(key, match);
          }
        }
        for (const entry of unansweredEntries) {
          const key = candidateKey(entry.candidate);
          if (!mergedMatches.has(key) && !mergedNearMisses.has(key) && !lexMatchedKeys.has(key)) {
            fallbackUnmatched.push(toPublicCandidate(entry.candidate));
          }
        }
        fallbackUnmatched.sort(compareStableIdentity);
      }

      const allMatches = [...mergedMatches.values()].sort(compareScoredCandidates);
      const allPossibleMatches = [...mergedNearMisses.values()].sort(compareScoredCandidates);
      const partial = unansweredEntries.length > 0;

      return {
        source: partial ? "partial" : "jev",
        matches: allMatches,
        possibleMatches: allPossibleMatches,
        otherBots: partial ? fallbackUnmatched : [],
        totalEvaluated,
        ...(partial ? { unansweredCount: unansweredEntries.length } : {}),
      };
    }
  }

  const lexical = rankBotsLexically(trimmedQuery, orderedAll);
  if (lexical.broadCatalog) {
    return {
      source: "catalog",
      matches: lexical.matches,
      possibleMatches: [],
      otherBots: [],
      totalEvaluated,
    };
  }

  const allMatchedKeys = new Set(lexical.matches.map(candidateKey));
  const remaining = orderedAll
    .filter((entry) => !allMatchedKeys.has(candidateKey(entry.candidate)))
    .map((entry) => toPublicCandidate(entry.candidate));

  return {
    source: "fallback",
    matches: lexical.matches,
    possibleMatches: [],
    otherBots: remaining,
    totalEvaluated,
  };
});

/**
 * Merges ranked public evaluations from local and peer hosts, sorts globally, and applies one
 * consistent offset/limit window across matches -> possibleMatches -> otherBots.
 */
export function mergeBotDiscoveryEvaluations(input: {
  readonly query?: string | undefined;
  readonly evaluations: ReadonlyArray<BotDiscoveryEvaluation>;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}): BotDiscoveryResult {
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
  const trimmedQuery = trimClean(input.query ?? "", MAX_QUERY_CHARS);
  const totalEvaluated = input.evaluations.reduce((sum, entry) => sum + entry.totalEvaluated, 0);

  if (totalEvaluated === 0) {
    return {
      source: trimmedQuery.length === 0 ? "catalog" : "fallback",
      matches: [],
      totalMatches: 0,
      totalEvaluated: 0,
      truncated: false,
    };
  }

  const nonEmpty = input.evaluations.filter((entry) => entry.totalEvaluated > 0);
  const source: BotDiscoveryResult["source"] =
    trimmedQuery.length === 0 || nonEmpty.every((entry) => entry.source === "catalog")
      ? "catalog"
      : nonEmpty.every((entry) => entry.source === "jev")
        ? "jev"
        : nonEmpty.some((entry) => entry.source === "jev" || entry.source === "partial")
          ? "partial"
          : "fallback";

  const mergedMatches = new Map<string, BotDiscoveryMatch>();
  const mergedPossibleMatches = new Map<string, BotDiscoveryPossibleMatch>();
  const mergedOtherBots = new Map<string, BotDiscoveryCandidate>();

  for (const evaluation of input.evaluations) {
    for (const match of evaluation.matches) {
      const publicCandidate = toPublicCandidate(match);
      const key = candidateKey(publicCandidate);
      const normalized: BotDiscoveryMatch = {
        ...publicCandidate,
        ...(match.score === undefined ? {} : { score: match.score }),
        matchReason: match.matchReason,
      };
      const existing = mergedMatches.get(key);
      if (existing === undefined || (normalized.score ?? 0) > (existing.score ?? 0)) {
        mergedMatches.set(key, normalized);
      }
      mergedPossibleMatches.delete(key);
      mergedOtherBots.delete(key);
    }
    for (const nearMiss of evaluation.possibleMatches) {
      const publicCandidate = toPublicCandidate(nearMiss);
      const key = candidateKey(publicCandidate);
      if (mergedMatches.has(key)) continue;
      const normalized: BotDiscoveryPossibleMatch = {
        ...publicCandidate,
        score: nearMiss.score,
      };
      const existing = mergedPossibleMatches.get(key);
      if (existing === undefined || normalized.score > existing.score) {
        mergedPossibleMatches.set(key, normalized);
      }
      mergedOtherBots.delete(key);
    }
    for (const other of evaluation.otherBots) {
      const publicCandidate = toPublicCandidate(other);
      const key = candidateKey(publicCandidate);
      if (!mergedMatches.has(key) && !mergedPossibleMatches.has(key) && !mergedOtherBots.has(key)) {
        mergedOtherBots.set(key, publicCandidate);
      }
    }
  }

  const allMatches = [...mergedMatches.values()].sort(
    source === "catalog" ? compareStableIdentity : compareScoredCandidates,
  );
  const allPossibleMatches = [...mergedPossibleMatches.values()].sort(compareScoredCandidates);
  const allOtherBots = [...mergedOtherBots.values()].sort(compareStableIdentity);
  const page = paginateDiscoveryBuckets(
    allMatches,
    allPossibleMatches,
    allOtherBots,
    offset,
    limit,
  );

  const notes: Array<string> = [];
  if (source === "jev" || source === "partial") {
    if (allPossibleMatches.length > 0) {
      notes.push(
        "Ambiguous semantic near-misses (score 0.35-0.70) are included in possibleMatches ranked by descending score; assess them for the user's intent.",
      );
    }
    if (source === "partial") {
      const unansweredCount = nonEmpty.reduce(
        (sum, entry) =>
          sum +
          (entry.unansweredCount ??
            (entry.source === "fallback" || entry.source === "catalog"
              ? entry.totalEvaluated
              : entry.otherBots.length)),
        0,
      );
      notes.push(
        unansweredCount > 0
          ? `Semantic discovery returned partial results (${unansweredCount} Bot(s) fell back to lexical/catalog summary rather than being excluded).`
          : "Semantic discovery returned partial results (some Bots fell back to lexical/catalog summary rather than being excluded).",
      );
    }
  } else if (source === "fallback") {
    notes.push(
      allOtherBots.length > 0
        ? "Semantic Bot discovery (TypeSafe) is unavailable; returned lexical matches plus paged compact summaries of remaining Bots so you can select conceptual matches."
        : "Semantic Bot discovery (TypeSafe) is unavailable; returned lexical matches only.",
    );
  }

  return {
    source,
    matches: page.matches,
    ...(page.possibleMatches.length > 0 ? { possibleMatches: page.possibleMatches } : {}),
    ...(page.otherBots.length > 0 ? { otherBots: page.otherBots } : {}),
    totalMatches: allMatches.length,
    totalEvaluated,
    ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
    truncated: page.nextOffset !== undefined,
    ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  };
}

export const discoverBots = Effect.fn("BotDiscovery.discover")(function* (input: {
  readonly query?: string | undefined;
  readonly candidates: ReadonlyArray<BotDiscoveryIndexedCandidate>;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly minSemanticScore?: number | undefined;
}): Effect.fn.Return<BotDiscoveryResult> {
  const evaluation = yield* evaluateBotDiscovery({
    query: input.query,
    candidates: input.candidates,
    minSemanticScore: input.minSemanticScore,
  });
  return mergeBotDiscoveryEvaluations({
    query: input.query,
    evaluations: [evaluation],
    offset: input.offset,
    limit: input.limit,
  });
});

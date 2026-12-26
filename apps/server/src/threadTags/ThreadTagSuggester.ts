import {
  type ThreadTagSuggestResult,
  type ThreadTagSuggestion,
  type ThreadTagSuggestionCandidate,
  threadTagKey,
} from "@t3tools/contracts/threadTags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const JEV_MODEL = "jev-latest";
const TAG_SUGGESTION_MIN_SCORE = 0.55;
const MAX_TAG_SUGGESTIONS = 3;
const MAX_CANDIDATE_TAGS = 40;
const MAX_RECENT_MESSAGES = 6;
const MAX_MESSAGE_SNIPPET_LENGTH = 320;
const MAX_EXAMPLE_TITLES = 3;
const SUGGEST_TIMEOUT = Duration.millis(3_500);

export interface TypeSafeConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface ThreadTagSuggestionContext {
  readonly title: string;
  readonly projectName: string | null;
  readonly branch: string | null;
  readonly existingTags: ReadonlyArray<string>;
  readonly recentMessages: ReadonlyArray<{
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
  }>;
}

const SystemOneAnswer = Schema.Struct({
  type: Schema.String,
  noul: Schema.optional(Schema.Number),
});

const SystemOneResponse = Schema.Struct({
  answers: Schema.Record(Schema.String, SystemOneAnswer),
});

const decodeSystemOneResponse = Schema.decodeUnknownOption(SystemOneResponse);

const UNAVAILABLE_RESULT: ThreadTagSuggestResult = {
  suggestions: [],
  source: "unavailable",
};

export function resolveTypeSafeConnectionFromValues(
  env: Readonly<Record<string, string | undefined>>,
): TypeSafeConnection | null {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  const baseUrl = env.TYPESAFE_BASE_URL?.trim();
  if (!apiKey || !baseUrl || !URL.canParse(baseUrl)) return null;
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash) return null;
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
    return null;
  return { baseUrl: baseUrl.replace(/\/+$/u, ""), apiKey };
}

/**
 * Filter candidate tags to unique, unapplied tags (case-insensitive) and build the
 * `POST /v1/systemone` payload for Jev.
 */
export function buildJevTagSuggestionRequest(
  context: ThreadTagSuggestionContext,
  availableTags: ReadonlyArray<ThreadTagSuggestionCandidate>,
): {
  readonly candidates: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly body: Record<string, unknown>;
} | null {
  const appliedKeys = new Set(context.existingTags.map(threadTagKey));
  const seenKeys = new Set<string>();
  const deduped: Array<ThreadTagSuggestionCandidate> = [];

  for (const candidate of availableTags) {
    const key = threadTagKey(candidate.label);
    if (!key || appliedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(candidate);
    if (deduped.length >= MAX_CANDIDATE_TAGS) break;
  }

  if (deduped.length === 0) return null;

  const recentMessages = context.recentMessages
    .filter((message) => message.role !== "system" && message.text.trim().length > 0)
    .slice(-MAX_RECENT_MESSAGES)
    .map((message) => ({
      role: message.role,
      text: message.text.trim().slice(0, MAX_MESSAGE_SNIPPET_LENGTH),
    }));

  const existingTagExamples: Record<string, ReadonlyArray<string>> = {};
  for (const candidate of deduped) {
    const examples = (candidate.exampleTitles ?? [])
      .map((title) => title.trim().slice(0, 200))
      .filter((title) => title.length > 0 && title !== context.title.trim())
      .slice(0, MAX_EXAMPLE_TITLES);
    if (examples.length > 0) {
      existingTagExamples[candidate.label] = examples;
    }
  }

  const candidates = deduped.map((candidate, index) => ({
    id: `tag_${index}`,
    label: candidate.label,
  }));

  const questions: Record<
    string,
    {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria: { readonly true: string; readonly false: string };
    }
  > = {};
  for (const candidate of candidates) {
    questions[candidate.id] = {
      type: "noul",
      instructions: `Does the existing workspace tag "${candidate.label}" apply to this thread? Consider \`thread.title\`, \`thread.project\`, \`thread.branch\`, \`thread.recentMessages\`, and sibling thread titles under \`existingTagExamples\`.`,
      criteria: {
        true: `The thread clearly belongs under the "${candidate.label}" tag based on its subject, work, project, or similarity to sibling threads with that tag.`,
        false: `The "${candidate.label}" tag is unrelated, too tenuous, or only matches an incidental word.`,
      },
    };
  }

  return {
    candidates,
    body: {
      model: JEV_MODEL,
      state: {
        thread: {
          title: context.title,
          ...(context.projectName ? { project: context.projectName } : {}),
          ...(context.branch ? { branch: context.branch } : {}),
          ...(context.existingTags.length > 0 ? { existingTags: context.existingTags } : {}),
          ...(recentMessages.length > 0 ? { recentMessages } : {}),
        },
        ...(Object.keys(existingTagExamples).length > 0 ? { existingTagExamples } : {}),
      },
      questions,
    },
  };
}

export function rankJevTagSuggestions(
  candidates: ReadonlyArray<{ readonly id: string; readonly label: string }>,
  responseBody: unknown,
): ThreadTagSuggestResult {
  const decoded = decodeSystemOneResponse(responseBody);
  if (Option.isNone(decoded)) return UNAVAILABLE_RESULT;
  const answers = decoded.value.answers;
  const ranked: Array<ThreadTagSuggestion> = [];
  for (const candidate of candidates) {
    const answer = answers[candidate.id];
    const score = answer?.noul;
    if (typeof score === "number" && Number.isFinite(score) && score >= TAG_SUGGESTION_MIN_SCORE) {
      ranked.push({ tag: candidate.label, score });
    }
  }
  ranked.sort((left, right) => right.score - left.score);
  return {
    suggestions: ranked.slice(0, MAX_TAG_SUGGESTIONS),
    source: "jev",
  };
}

export const suggestThreadTags = Effect.fn("ThreadTagSuggester.suggest")(function* (
  context: ThreadTagSuggestionContext,
  availableTags: ReadonlyArray<ThreadTagSuggestionCandidate>,
): Effect.fn.Return<ThreadTagSuggestResult> {
  const prepared = buildJevTagSuggestionRequest(context, availableTags);
  if (prepared === null) return { suggestions: [], source: "jev" };

  const connection = resolveTypeSafeConnectionFromValues(yield* HostProcess.Environment);
  if (connection === null) return UNAVAILABLE_RESULT;

  const execute = Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.post(`${connection.baseUrl}/v1/systemone`).pipe(
      HttpClientRequest.bearerToken(connection.apiKey),
      HttpClientRequest.bodyJsonUnsafe(prepared.body),
    );
    const response = yield* http.execute(request);
    if (response.status < 200 || response.status >= 300) {
      return UNAVAILABLE_RESULT;
    }
    const json = yield* response.json;
    return rankJevTagSuggestions(prepared.candidates, json);
  }).pipe(
    Effect.timeout(SUGGEST_TIMEOUT),
    Effect.orElseSucceed(() => UNAVAILABLE_RESULT),
  );

  const existingClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  if (Option.isSome(existingClient)) {
    return yield* execute.pipe(Effect.provideService(HttpClient.HttpClient, existingClient.value));
  }
  return yield* execute.pipe(Effect.provide(FetchHttpClient.layer));
});

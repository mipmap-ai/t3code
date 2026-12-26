/**
 * Blind media and text pick batches: options are shuffled on request so the inbox sees
 * only places, and completion wakes the asking thread with unblinded option ids.
 */
import {
  CommandId,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PICK_TIE,
  PICKS_MAX_TEXT_BYTES,
  type PickMediaKind,
  type PickStoredOption,
  type PickStoredQuestion,
  type PicksAnswerInput,
  type PicksBatchInput,
  type PicksBatchView,
  PicksError,
  type PicksListResult,
  type PicksRequestInput,
  type PicksRequestResult,
  type PickTextFormat,
} from "@t3tools/contracts/picks";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { pickRequestWake } from "./pickWake.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

type PickRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "pick_request" }>;

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
/** `bytes` begins with `expected` at `offset`. */
const startsWith = (bytes: Uint8Array, expected: ReadonlyArray<number>, offset = 0) =>
  expected.every((byte, index) => bytes[offset + index] === byte);
const isoMedia = (bytes: Uint8Array, boxes: ReadonlyArray<string>) =>
  boxes.some((box) => startsWith(bytes, ascii(box), 4));

/** What the file's first bytes must be for its type: its signature, not a full decode. */
const SIGNATURES = {
  png: (bytes: Uint8Array) => startsWith(bytes, [0x89, ...ascii("PNG\r\n"), 0x1a, 0x0a]),
  jpeg: (bytes: Uint8Array) => startsWith(bytes, [0xff, 0xd8, 0xff]),
  gif: (bytes: Uint8Array) =>
    startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a")),
  webp: (bytes: Uint8Array) =>
    startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8),
  ftyp: (bytes: Uint8Array) => isoMedia(bytes, ["ftyp"]),
  quickTime: (bytes: Uint8Array) => isoMedia(bytes, ["ftyp", "moov", "mdat", "wide", "free"]),
  webm: (bytes: Uint8Array) => startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3]),
};

interface BinaryMediaSpec {
  readonly kind: Exclude<PickMediaKind, "text">;
  readonly mimeType: string;
  readonly stored: string;
  readonly name: string;
  readonly matches: (bytes: Uint8Array) => boolean;
}

/** Binary visual media the inbox can show, by file extension. APNG is stored as PNG. */
const PICK_MEDIA: Readonly<Record<string, BinaryMediaSpec>> = {
  png: {
    kind: "image",
    mimeType: "image/png",
    stored: "png",
    name: "PNG",
    matches: SIGNATURES.png,
  },
  apng: {
    kind: "image",
    mimeType: "image/png",
    stored: "png",
    name: "APNG",
    matches: SIGNATURES.png,
  },
  jpg: {
    kind: "image",
    mimeType: "image/jpeg",
    stored: "jpg",
    name: "JPEG",
    matches: SIGNATURES.jpeg,
  },
  jpeg: {
    kind: "image",
    mimeType: "image/jpeg",
    stored: "jpg",
    name: "JPEG",
    matches: SIGNATURES.jpeg,
  },
  webp: {
    kind: "image",
    mimeType: "image/webp",
    stored: "webp",
    name: "WebP",
    matches: SIGNATURES.webp,
  },
  gif: {
    kind: "image",
    mimeType: "image/gif",
    stored: "gif",
    name: "GIF",
    matches: SIGNATURES.gif,
  },
  avif: {
    kind: "image",
    mimeType: "image/avif",
    stored: "avif",
    name: "AVIF",
    matches: SIGNATURES.ftyp,
  },
  mp4: {
    kind: "video",
    mimeType: "video/mp4",
    stored: "mp4",
    name: "MP4",
    matches: SIGNATURES.ftyp,
  },
  webm: {
    kind: "video",
    mimeType: "video/webm",
    stored: "webm",
    name: "WebM",
    matches: SIGNATURES.webm,
  },
  mov: {
    kind: "video",
    mimeType: "video/quicktime",
    stored: "mov",
    name: "QuickTime",
    matches: SIGNATURES.quickTime,
  },
};

const MARKDOWN_TEXT_EXTENSIONS = new Set(["md", "mdx", "markdown"]);
const PLAIN_TEXT_EXTENSIONS = new Set([
  "txt",
  "text",
  "log",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "xml",
  "csv",
  "tsv",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "py",
  "rb",
  "rs",
  "go",
  "swift",
  "kt",
  "kts",
  "java",
  "scala",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hpp",
  "cs",
  "php",
  "lua",
  "r",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "graphql",
  "gql",
  "proto",
  "diff",
  "patch",
  "vue",
  "svelte",
  "astro",
  "prisma",
  "zig",
  "ex",
  "exs",
  "erl",
  "hs",
  "clj",
  "dart",
  "groovy",
  "gradle",
  "cmake",
  "mk",
]);

const PLAIN_TEXT_BASENAMES = new Set([
  "makefile",
  "gnumakefile",
  "dockerfile",
  "containerfile",
  "justfile",
  "procfile",
  "gemfile",
  "rakefile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".env",
  ".env.example",
]);

function textFormatForPath(pathService: Path.Path, filePath: string): PickTextFormat | undefined {
  const extension = pathService.extname(filePath).slice(1).toLowerCase();
  if (MARKDOWN_TEXT_EXTENSIONS.has(extension)) return "markdown";
  if (PLAIN_TEXT_EXTENSIONS.has(extension)) return "plain";
  if (PLAIN_TEXT_BASENAMES.has(pathService.basename(filePath).toLowerCase())) return "plain";
  return undefined;
}

const textMimeType = (format: PickTextFormat) =>
  format === "markdown" ? "text/markdown" : "text/plain";

const textStoredExtension = (format: PickTextFormat) => (format === "markdown" ? "md" : "txt");

const PICK_EXTENSIONS = [...Object.keys(PICK_MEDIA), "md", "txt", "or UTF-8 source files"].join(
  ", ",
);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();
const INVALID_INLINE_TEXT_PATTERN = /[\u0000\uD800-\uDFFF]/u;

function decodeUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

interface CheckedTextPayload {
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly stored: string;
}

type CheckedOptionPlan =
  | {
      readonly kind: "media";
      readonly sourcePath: string;
      readonly spec: BinaryMediaSpec;
    }
  | {
      readonly kind: "text";
      readonly textKey: string;
      readonly mimeType: string;
    };

/**
 * Keep the predicate aligned with `listQuery`. Created here rather than in a
 * numbered migration: the migrator refuses a database whose recorded ids
 * differ from its own, so a migration a patch adds would stop the next
 * upstream release (or the app without this patch) from starting.
 */
const WAITING_PICKS_INDEX = "orchestration_v2_projection_turn_items_waiting_picks_idx";

const ListRow = Schema.Struct({
  thread_id: ThreadId,
  turn_item_id: TurnItemId,
  title: Schema.String,
  first_prompt: Schema.String,
  question_count: PositiveInt,
  answered_count: NonNegativeInt,
  started_at: Schema.DateTimeUtcFromString,
  required: Schema.Literals([0, 1]),
  thread_title: Schema.String,
});
const decodeListRows = Schema.decodeUnknownEffect(Schema.Array(ListRow));

export const FileIoTimeout = Context.Reference<Duration.Input>(
  "t3/picks/PickRequests/FileIoTimeout",
  {
    defaultValue: () => "10 seconds",
  },
);

export class PickRequests extends Context.Service<
  PickRequests,
  {
    /**
     * Puts a batch in the user's inbox and returns at once. A retry with the
     * same clientRequestId and MCP session returns the batch's current status.
     */
    readonly request: (
      scope: McpInvocationContext.McpInvocationScope,
      input: PicksRequestInput,
    ) => Effect.Effect<PicksRequestResult, OrchestratorMcpFailure>;
    /** Open batches in every thread that is not archived or deleted, newest first. */
    readonly list: Effect.Effect<PicksListResult, PicksError>;
    /** One batch as the inbox shows it: options by place, never by id. */
    readonly get: (input: PicksBatchInput) => Effect.Effect<PicksBatchView, PicksError>;
    /** Saves one answer, which the user may change until they finish. */
    readonly answer: (input: PicksAnswerInput) => Effect.Effect<void, PicksError>;
    /** Closes a fully answered batch and wakes its agent with every answer. */
    readonly complete: (input: PicksBatchInput) => Effect.Effect<void, PicksError>;
    /** Closes an open batch the owner doesn't want to answer and tells its agent so. */
    readonly delete: (input: PicksBatchInput) => Effect.Effect<void, PicksError>;
  }
>()("t3/picks/PickRequests") {}

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const failed = (what: string) => (error: unknown) =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `${what}: ${error instanceof Error ? error.message : String(error)}`,
  });

/** Turn item ids are global; scope the key to this thread and provider session. */
const batchId = (threadId: ThreadId, requestNamespace: string, key: string) =>
  TurnItemId.make(
    `turn-item:pick-request:${encodeURIComponent(threadId)}:${encodeURIComponent(requestNamespace)}:${encodeURIComponent(key)}`,
  );

/** Every problem with the batch's ids, in order, so one call fixes them all. */
function pickIdProblems(input: PicksRequestInput): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const questionIds = new Set<string>();
  for (const question of input.questions) {
    if (questionIds.has(question.id)) problems.push(`Question id "${question.id}" is repeated.`);
    questionIds.add(question.id);
    const optionIds = new Set<string>();
    for (const option of question.options) {
      if (option.id === PICK_TIE) {
        problems.push(`Question "${question.id}": "${PICK_TIE}" is reserved; rename the option.`);
      } else if (optionIds.has(option.id)) {
        problems.push(`Question "${question.id}": option id "${option.id}" is repeated.`);
      }
      optionIds.add(option.id);
    }
  }
  return problems;
}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const fileTimeout = yield* FileIoTimeout;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS ${sql.literal(WAITING_PICKS_INDEX)}
    ON orchestration_v2_projection_turn_items(updated_at DESC, turn_item_id DESC)
    WHERE type = 'pick_request' AND status = 'waiting'
  `;

  const readBatch = (threadId: ThreadId, id: TurnItemId) =>
    threadManagement
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["pick_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) => {
          const item = records.turnItems.find((candidate) => candidate.id === id);
          // A deleted thread's batches went with it.
          return item?.type === "pick_request" && records.thread.deletedAt === null
            ? { item, thread: records.thread }
            : undefined;
        }),
      );

  // One answer or Done per batch at a time, each read and dispatched together: Done
  // decides from the answers that are saved, and an answer finds a closed batch closed.
  const batchLocks = yield* KeyedLock.make<TurnItemId>();

  const readOpenBatch = Effect.fn("PickRequests.readOpenBatch")(function* (input: PicksBatchInput) {
    const batch = yield* readBatch(input.threadId, input.batchId).pipe(
      Effect.mapError((cause) => new PicksError({ reason: "load_failed", cause })),
    );
    if (batch === undefined) return yield* new PicksError({ reason: "not_found" });
    return batch;
  });

  const removeFiles = (files: ReadonlyArray<string>) =>
    Effect.uninterruptible(
      Effect.forEach(
        files,
        (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      ),
    );

  /**
   * Runs `effect` on a detached fiber so a deadline returns promptly even while
   * native I/O or an uninterruptible `acquireRelease` (such as `FileSystem.open`)
   * is blocked. When abandoned, `onLateFinish` runs once the operation settles.
   */
  const runBeforeDeadline = Effect.fn("PickRequests.runBeforeDeadline")(function* <A, E>(
    effect: (abandoned: () => boolean) => Effect.Effect<A, E>,
    timeout: Duration.Input,
    onLateFinish?: Effect.Effect<void>,
  ) {
    let abandoned = false;
    let settled = false;
    const fiber = yield* effect(() => abandoned).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          settled = true;
          return abandoned && onLateFinish !== undefined ? onLateFinish : Effect.void;
        }),
      ),
      Effect.forkDetach({ startImmediately: true }),
    );
    const abandon = Effect.sync(() => {
      const missed = !abandoned && settled && onLateFinish !== undefined;
      abandoned = true;
      fiber.interruptUnsafe();
      return missed;
    }).pipe(
      Effect.flatMap((missed) =>
        missed && onLateFinish !== undefined
          ? Effect.forkDetach(onLateFinish, { startImmediately: true }).pipe(Effect.asVoid)
          : Effect.void,
      ),
    );
    const outcome = yield* Fiber.await(fiber).pipe(
      Effect.timeoutOption(timeout),
      Effect.onInterrupt(() => abandon),
    );
    if (Option.isNone(outcome)) yield* abandon;
    return outcome;
  });

  /** A file's first bytes, enough for any signature; nothing when it can't be read, or None if open/read hangs. */
  const readHead = (file: string, timeout: Duration.Input) =>
    runBeforeDeadline(
      () =>
        Effect.scoped(
          fileSystem.open(file).pipe(Effect.flatMap((handle) => handle.readAlloc(16))),
        ).pipe(
          Effect.map((head) => (head._tag === "Some" ? head.value : new Uint8Array())),
          Effect.orElseSucceed(() => new Uint8Array()),
        ),
      timeout,
    ).pipe(
      Effect.map(Option.map((exit) => (Exit.isSuccess(exit) ? exit.value : new Uint8Array()))),
    );

  /** Reads at most `maxBytes + 1` bytes so a file growing past the cap after `stat` never buffers unboundedly. */
  const readBoundedBytes = (file: string, maxBytes: number, timeout: Duration.Input) =>
    runBeforeDeadline(
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* fileSystem.open(file);
            const chunks: Array<Uint8Array> = [];
            let total = 0;
            while (total <= maxBytes) {
              const chunk = yield* handle.readAlloc(Math.max(1, maxBytes + 1 - total));
              if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
              chunks.push(chunk.value);
              total += chunk.value.byteLength;
            }
            const out = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              out.set(chunk, offset);
              offset += chunk.byteLength;
            }
            return out;
          }),
        ),
      timeout,
    );

  /** Checks every option's file or inline text before anything is stored, and reports every problem. */
  const checkOptions = Effect.fn("PickRequests.checkOptions")(function* (
    input: PicksRequestInput,
    timeout: Duration.Input,
  ) {
    const problems: Array<string> = [];
    const media = new Map<string, BinaryMediaSpec>();
    const texts = new Map<string, CheckedTextPayload>();
    const plans = new Map<string, CheckedOptionPlan>();
    // Each file path is stat/signature/UTF-8 checked once across the batch.
    const checkedMediaPaths = new Set<string>();
    const checkedTextFiles = new Map<string, string>();

    const recordTextPayload = (
      where: string,
      rawText: string,
      format: PickTextFormat,
      seenTextsInQuestion: Set<string>,
      duplicateByPath: boolean,
    ): CheckedOptionPlan | undefined => {
      const mimeType = textMimeType(format);
      const stored = textStoredExtension(format);
      const textKey = `${mimeType}\0${rawText}`;
      if (!duplicateByPath && seenTextsInQuestion.has(textKey)) {
        problems.push(`${where}: text is identical to another option of this question.`);
        return undefined;
      }
      seenTextsInQuestion.add(textKey);
      if (!texts.has(textKey)) {
        texts.set(textKey, {
          key: textKey,
          bytes: utf8Encoder.encode(rawText),
          mimeType,
          stored,
        });
      }
      return { kind: "text", textKey, mimeType };
    };

    for (const [qIndex, question] of input.questions.entries()) {
      const paths = new Set<string>();
      const seenTextsInQuestion = new Set<string>();
      let sawMediaOption = false;
      let sawTextOption = false;

      for (const [oIndex, option] of question.options.entries()) {
        const planKey = `${qIndex}:${oIndex}`;
        const where = `Question "${question.id}" option "${option.id}"`;
        const hasPath = option.path !== undefined;
        const hasText = option.text !== undefined;

        if (hasPath && hasText) {
          problems.push(`${where}: set either path or text, not both.`);
          continue;
        }
        if (!hasPath && !hasText) {
          problems.push(`${where}: set path or text.`);
          continue;
        }

        if (option.text !== undefined) {
          sawTextOption = true;
          if (INVALID_INLINE_TEXT_PATTERN.test(option.text)) {
            problems.push(`${where}: text isn't valid UTF-8 text.`);
            continue;
          }
          const byteLength = utf8Encoder.encode(option.text).byteLength;
          if (option.text.trim().length === 0) {
            problems.push(`${where}: text is empty.`);
          } else if (byteLength > PICKS_MAX_TEXT_BYTES) {
            problems.push(`${where}: text exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`);
          } else {
            const format = option.format ?? "markdown";
            const plan = recordTextPayload(where, option.text, format, seenTextsInQuestion, false);
            if (plan !== undefined) plans.set(planKey, plan);
          }
          continue;
        }

        const filePath = option.path;
        if (filePath === undefined) continue;
        const ext = path.extname(filePath).slice(1).toLowerCase();
        const mediaSpec = PICK_MEDIA[ext];
        const effectiveTextFormat = option.format ?? textFormatForPath(path, filePath);
        const pathKey =
          effectiveTextFormat !== undefined && mediaSpec === undefined
            ? `${effectiveTextFormat}\0${filePath}`
            : filePath;
        const duplicatePath = paths.has(pathKey);
        if (duplicatePath) {
          problems.push(`${where}: ${filePath} is already another option of this question.`);
        }
        paths.add(pathKey);

        if (mediaSpec !== undefined) {
          sawMediaOption = true;
          if (option.format !== undefined) {
            problems.push(`${where}: format applies only to text options.`);
          }
          if (!path.isAbsolute(filePath)) {
            problems.push(`${where}: ${filePath} is not an absolute path.`);
            continue;
          }
          if (!checkedMediaPaths.has(filePath)) {
            checkedMediaPaths.add(filePath);
            const statOutcome = yield* runBeforeDeadline(() => fileSystem.stat(filePath), timeout);
            if (Option.isNone(statOutcome)) {
              problems.push(`${where}: timed out reading ${filePath}.`);
              return { problems, media, texts, plans };
            }
            if (Exit.isFailure(statOutcome.value)) {
              problems.push(`${where}: ${filePath} was not found.`);
            } else if (statOutcome.value.value.type !== "File") {
              problems.push(`${where}: ${filePath} is not a file.`);
            } else if (Number(statOutcome.value.value.size) === 0) {
              problems.push(`${where}: ${filePath} is empty.`);
            } else {
              const head = yield* readHead(filePath, timeout);
              if (Option.isNone(head)) {
                problems.push(`${where}: timed out reading ${filePath}.`);
                return { problems, media, texts, plans };
              }
              if (!mediaSpec.matches(head.value)) {
                problems.push(`${where}: ${filePath} isn't a valid ${mediaSpec.name} file.`);
              } else {
                media.set(filePath, mediaSpec);
              }
            }
          }
          const verifiedSpec = media.get(filePath);
          if (verifiedSpec !== undefined && !duplicatePath) {
            plans.set(planKey, { kind: "media", sourcePath: filePath, spec: verifiedSpec });
          }
          continue;
        }

        if (effectiveTextFormat !== undefined) {
          sawTextOption = true;
          if (!path.isAbsolute(filePath)) {
            problems.push(`${where}: ${filePath} is not an absolute path.`);
            continue;
          }
          let cachedText = checkedTextFiles.get(filePath);
          if (cachedText === undefined && !checkedMediaPaths.has(filePath)) {
            checkedMediaPaths.add(filePath);
            const statOutcome = yield* runBeforeDeadline(() => fileSystem.stat(filePath), timeout);
            if (Option.isNone(statOutcome)) {
              problems.push(`${where}: timed out reading ${filePath}.`);
              return { problems, media, texts, plans };
            }
            if (Exit.isFailure(statOutcome.value)) {
              problems.push(`${where}: ${filePath} was not found.`);
            } else if (statOutcome.value.value.type !== "File") {
              problems.push(`${where}: ${filePath} is not a file.`);
            } else if (Number(statOutcome.value.value.size) === 0) {
              problems.push(`${where}: ${filePath} is empty.`);
            } else if (Number(statOutcome.value.value.size) > PICKS_MAX_TEXT_BYTES) {
              problems.push(`${where}: ${filePath} exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`);
            } else {
              const bytesOutcome = yield* readBoundedBytes(filePath, PICKS_MAX_TEXT_BYTES, timeout);
              if (Option.isNone(bytesOutcome)) {
                problems.push(`${where}: timed out reading ${filePath}.`);
                return { problems, media, texts, plans };
              }
              if (Exit.isFailure(bytesOutcome.value)) {
                problems.push(`${where}: ${filePath} was not found.`);
              } else if (bytesOutcome.value.value.byteLength > PICKS_MAX_TEXT_BYTES) {
                problems.push(`${where}: ${filePath} exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`);
              } else {
                const decoded = decodeUtf8Text(bytesOutcome.value.value);
                if (decoded === null) {
                  problems.push(`${where}: ${filePath} isn't valid UTF-8 text.`);
                } else if (decoded.trim().length === 0) {
                  problems.push(`${where}: ${filePath} is empty.`);
                } else {
                  cachedText = decoded;
                  checkedTextFiles.set(filePath, cachedText);
                }
              }
            }
          }
          if (cachedText !== undefined) {
            const plan = recordTextPayload(
              where,
              cachedText,
              effectiveTextFormat,
              seenTextsInQuestion,
              duplicatePath,
            );
            if (plan !== undefined && !duplicatePath) plans.set(planKey, plan);
          }
          continue;
        }

        if (!path.isAbsolute(filePath)) {
          problems.push(`${where}: ${filePath} is not an absolute path.`);
        } else {
          problems.push(`${where}: ${filePath} is not a supported file type (${PICK_EXTENSIONS}).`);
        }
      }

      if (sawMediaOption && sawTextOption) {
        problems.push(
          `Question "${question.id}" mixes text and media options; keep every option of a question text or media.`,
        );
      }
    }
    return { problems, media, texts, plans };
  });

  /** Copies each distinct media file once, so the batch survives the agent rebuilding its outputs. */
  const copyFiles = Effect.fn("PickRequests.copyFiles")(function* (
    threadId: ThreadId,
    media: ReadonlyMap<string, BinaryMediaSpec>,
    copied: Array<string>,
    timeout: Duration.Input,
  ) {
    const stored = new Map<string, PickStoredOption["attachmentId"]>();
    for (const [source, type] of media) {
      const attachmentId = createAttachmentId(threadId, type.stored);
      const target =
        attachmentId === null
          ? null
          : resolveAttachmentRelativePath({
              attachmentsDir: config.attachmentsDir,
              relativePath: `${attachmentId}.${type.stored}`,
            });
      if (attachmentId === null || target === null) {
        return yield* failed("Could not store the picks")(new Error("Invalid thread id."));
      }
      const staged = `${target}.part`;
      copied.push(staged, target);
      const copyOutcome = yield* runBeforeDeadline(
        (abandoned) =>
          Effect.uninterruptible(
            fileSystem
              .makeDirectory(path.dirname(target), { recursive: true })
              .pipe(
                Effect.andThen(fileSystem.copyFile(source, staged)),
                Effect.andThen(
                  Effect.suspend(() =>
                    abandoned() ? Effect.void : fileSystem.rename(staged, target),
                  ),
                ),
              ),
          ),
        timeout,
        removeFiles([staged, target]),
      );
      if (Option.isNone(copyOutcome)) {
        return yield* failed("Could not store the picks")(
          new Error(`Timed out copying ${source}.`),
        );
      }
      yield* copyOutcome.value;
      stored.set(source, attachmentId);
    }
    return stored;
  });

  /** Stores each distinct text option once in the attachments folder, so SQLite rows stay compact. */
  const storeTexts = Effect.fn("PickRequests.storeTexts")(function* (
    threadId: ThreadId,
    texts: ReadonlyMap<string, CheckedTextPayload>,
    copied: Array<string>,
    timeout: Duration.Input,
  ) {
    const stored = new Map<string, PickStoredOption["attachmentId"]>();
    for (const [textKey, payload] of texts) {
      const attachmentId = createAttachmentId(threadId, payload.stored);
      const target =
        attachmentId === null
          ? null
          : resolveAttachmentRelativePath({
              attachmentsDir: config.attachmentsDir,
              relativePath: `${attachmentId}.${payload.stored}`,
            });
      if (attachmentId === null || target === null) {
        return yield* failed("Could not store the picks")(new Error("Invalid thread id."));
      }
      const staged = `${target}.part`;
      copied.push(staged, target);
      const writeOutcome = yield* runBeforeDeadline(
        (abandoned) =>
          Effect.uninterruptible(
            fileSystem
              .makeDirectory(path.dirname(target), { recursive: true })
              .pipe(
                Effect.andThen(fileSystem.writeFile(staged, payload.bytes)),
                Effect.andThen(
                  Effect.suspend(() =>
                    abandoned() ? Effect.void : fileSystem.rename(staged, target),
                  ),
                ),
              ),
          ),
        timeout,
        removeFiles([staged, target]),
      );
      if (Option.isNone(writeOutcome)) {
        return yield* failed("Could not store the picks")(
          new Error("Timed out storing text option."),
        );
      }
      yield* writeOutcome.value;
      stored.set(textKey, attachmentId);
    }
    return stored;
  });

  const request: PickRequests["Service"]["request"] = Effect.fn("PickRequests.request")(
    function* (scope, input) {
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "request_picks");
      const threadId = threadScope.thread.threadId;
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const id = batchId(threadId, scope.requestNamespace, key);
      const unreadable = failed("Unable to read the picks");
      if (input.clientRequestId !== undefined) {
        const existing = yield* readBatch(threadId, id).pipe(Effect.mapError(unreadable));
        if (existing !== undefined) return resultOf(existing.item);
      }
      const parent = yield* threadManagement
        .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
        .pipe(Effect.mapError(unreadable));
      if (isDelegatedAppThread(parent.thread)) {
        return yield* invalid(
          "Delegated child threads cannot call request_picks because they finish and settle before the user answers. Return the option paths to the parent thread so it can call request_picks.",
        );
      }
      const idProblems = pickIdProblems(input);
      const {
        problems: optionProblems,
        media,
        texts,
        plans,
      } = yield* checkOptions(input, fileTimeout);
      const problems = [...idProblems, ...optionProblems];
      if (problems.length > 0) return yield* invalid(problems.join("\n"));
      const run = ThreadManagementService.latestActiveRun(parent);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== threadScope.thread.providerInstanceId
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Asking for picks requires an active run owned by this MCP provider session.",
        });
      }
      const rootNodeId = run.rootNodeId;
      const copied: Array<string> = [];
      return yield* Effect.gen(function* () {
        const storedMedia = yield* copyFiles(threadId, media, copied, fileTimeout);
        const storedTexts = yield* storeTexts(threadId, texts, copied, fileTimeout);
        const questions: Array<PickStoredQuestion> = [];
        for (const [qIndex, question] of input.questions.entries()) {
          const options = yield* random.shuffle(
            question.options.flatMap((option, oIndex): ReadonlyArray<PickStoredOption> => {
              const plan = plans.get(`${qIndex}:${oIndex}`);
              if (plan === undefined) return [];
              if (plan.kind === "media") {
                const attachmentId = storedMedia.get(plan.sourcePath);
                return attachmentId === undefined
                  ? []
                  : [
                      {
                        id: option.id,
                        attachmentId,
                        mediaKind: plan.spec.kind,
                        mimeType: plan.spec.mimeType,
                      },
                    ];
              }
              const attachmentId = storedTexts.get(plan.textKey);
              return attachmentId === undefined
                ? []
                : [
                    {
                      id: option.id,
                      attachmentId,
                      mediaKind: "text",
                      mimeType: plan.mimeType,
                    },
                  ];
            }),
          );
          questions.push({
            id: question.id,
            prompt: question.prompt,
            ...(question.guidance === undefined ? {} : { guidance: question.guidance }),
            ...(question.display === undefined ? {} : { display: question.display }),
            options,
          });
        }
        yield* threadManagement
          .dispatch({
            type: "pick_request.record",
            commandId: CommandId.make(
              `command:mcp:${encodeURIComponent(scope.requestNamespace)}:picks:${encodeURIComponent(key)}`,
            ),
            threadId,
            runId: run.id,
            nodeId: rootNodeId,
            turnItemId: id,
            title: input.title,
            allowTie: input.allowTie ?? true,
            required: input.required ?? false,
            questions,
          })
          .pipe(Effect.mapError(failed("Could not record the picks")));
        return { status: "pending", batchId: id, questions: questions.length } as const;
      }).pipe(
        Effect.mapError((error) =>
          isMcpFailure(error) ? error : failed("Could not store the picks")(error),
        ),
        // A batch that was not recorded keeps none of its copies.
        Effect.onError(() =>
          copied.length === 0
            ? Effect.void
            : runBeforeDeadline(() => removeFiles(copied), fileTimeout).pipe(Effect.asVoid),
        ),
      );
    },
  );

  const list: PickRequests["Service"]["list"] = sql`
    SELECT
      item.thread_id,
      item.turn_item_id,
      json_extract(item.payload_json, '$.title') AS title,
      json_extract(item.payload_json, '$.questions[0].prompt') AS first_prompt,
      json_extract(item.payload_json, '$.questionCount') AS question_count,
      json_extract(item.payload_json, '$.answeredCount') AS answered_count,
      json_extract(item.payload_json, '$.startedAt') AS started_at,
      coalesce(json_extract(item.payload_json, '$.required'), 0) AS required,
      thread.title AS thread_title
    FROM orchestration_v2_projection_turn_items AS item INDEXED BY ${sql.literal(WAITING_PICKS_INDEX)}
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
    WHERE item.type = 'pick_request' AND item.status = 'waiting'
      AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
      AND json_extract(thread.payload_json, '$.lineage.hidden') IS NOT 1
    ORDER BY item.updated_at DESC, item.turn_item_id DESC
  `.pipe(
    Effect.flatMap(decodeListRows),
    Effect.map((rows) => ({
      batches: rows.map((row) => ({
        threadId: row.thread_id,
        batchId: row.turn_item_id,
        title: row.title,
        threadTitle: row.thread_title,
        required: row.required === 1,
        firstPrompt: row.first_prompt,
        questionCount: row.question_count,
        answeredCount: row.answered_count,
        createdAt: row.started_at,
      })),
    })),
    Effect.mapError((cause) => new PicksError({ reason: "load_failed", cause })),
    Effect.withSpan("PickRequests.list"),
  );

  const get: PickRequests["Service"]["get"] = Effect.fn("PickRequests.get")(function* (input) {
    const { item, thread } = yield* readOpenBatch(input);
    return {
      threadId: input.threadId,
      batchId: item.id,
      title: item.title ?? "",
      threadTitle: thread.title,
      allowTie: item.allowTie,
      status: item.pickStatus,
      questions: (item.questions ?? []).map((question) => {
        const answer = item.answers?.[question.id];
        const place = question.options.findIndex((option) => option.id === answer?.choice);
        const choice = answer?.choice === PICK_TIE ? PICK_TIE : place;
        return {
          prompt: question.prompt,
          ...(question.guidance === undefined ? {} : { guidance: question.guidance }),
          ...(question.display === undefined ? {} : { display: question.display }),
          options: question.options.map((option) => ({
            attachmentId: option.attachmentId,
            mediaKind: option.mediaKind,
            mimeType: option.mimeType,
          })),
          ...(answer === undefined || choice === -1
            ? {}
            : {
                answer: { choice, ...(answer.note === undefined ? {} : { note: answer.note }) },
              }),
        };
      }),
    };
  });

  /** Why a dispatch was refused, from the batch as it stands now. */
  const refusal = (input: PicksBatchInput, cause: unknown) =>
    readOpenBatch(input).pipe(
      Effect.flatMap(({ item }) =>
        Effect.fail(
          new PicksError({
            reason: item.pickStatus === "pending" ? "record_failed" : "closed",
            cause,
          }),
        ),
      ),
    );

  const answer: PickRequests["Service"]["answer"] = Effect.fn("PickRequests.answer")(
    function* (input) {
      const { item } = yield* readOpenBatch(input);
      if (item.pickStatus !== "pending") return yield* new PicksError({ reason: "closed" });
      const question = item.questions?.[input.questionIndex];
      if (question === undefined || (input.choice === undefined && input.note === undefined)) {
        return yield* new PicksError({ reason: "invalid_answer" });
      }
      // Merged with what is stored, read under this batch's lock: a save carries only what
      // the owner just did, never a value a client read earlier.
      const stored = item.answers?.[question.id];
      const choice =
        input.choice === undefined
          ? stored?.choice
          : input.choice === PICK_TIE
            ? item.allowTie
              ? PICK_TIE
              : undefined
            : question.options[input.choice]?.id;
      if (choice === undefined) return yield* new PicksError({ reason: "invalid_answer" });
      const note = input.note === undefined ? stored?.note : input.note.trim();
      const commandKey = yield* random.uuidV4();
      yield* threadManagement
        .dispatch({
          type: "pick_request.answer",
          commandId: CommandId.make(`pick-request:${item.id}:answer:${commandKey}`),
          threadId: input.threadId,
          turnItemId: item.id,
          questionId: question.id,
          answer: { choice, ...(note ? { note } : {}) },
        })
        .pipe(Effect.catch((cause) => refusal(input, cause)));
    },
    (effect, input) => batchLocks.withLock(input.batchId, effect),
  );

  const complete: PickRequests["Service"]["complete"] = Effect.fn("PickRequests.complete")(
    function* (input) {
      const { item } = yield* readOpenBatch(input);
      if (item.pickStatus === "answered") return;
      if (item.pickStatus !== "pending") return yield* new PicksError({ reason: "closed" });
      const questions = item.questions ?? [];
      const answers = item.answers ?? {};
      if (questions.some((question) => answers[question.id] === undefined)) {
        return yield* new PicksError({ reason: "incomplete" });
      }
      const wake = pickRequestWake({
        batchId: item.id,
        title: item.title ?? "",
        questions,
        answers,
      });
      if (wake === undefined) return yield* new PicksError({ reason: "notes_too_long" });
      yield* threadManagement
        .dispatch({
          type: "pick_request.complete",
          commandId: CommandId.make(`pick-request:${item.id}:answered`),
          threadId: input.threadId,
          turnItemId: item.id,
          messageId: MessageId.make(`message:pick-request:${item.id}`),
        })
        .pipe(Effect.catch((cause) => refusal(input, cause)));
    },
    (effect, input) => batchLocks.withLock(input.batchId, effect),
  );

  const deleteBatch: PickRequests["Service"]["delete"] = Effect.fn("PickRequests.delete")(
    function* (input) {
      const { item } = yield* readOpenBatch(input);
      if (item.pickStatus === "deleted") return;
      if (item.pickStatus !== "pending") return yield* new PicksError({ reason: "closed" });
      yield* threadManagement
        .dispatch({
          type: "pick_request.delete",
          commandId: CommandId.make(`pick-request:${item.id}:deleted`),
          threadId: input.threadId,
          turnItemId: item.id,
          messageId: MessageId.make(`message:pick-request:${item.id}:deleted`),
        })
        .pipe(Effect.catch((cause) => refusal(input, cause)));
    },
    (effect, input) => batchLocks.withLock(input.batchId, effect),
  );

  return PickRequests.of({ request, list, get, answer, complete, delete: deleteBatch });
});

/** What a retry hears: the batch's status now. */
const resultOf = (item: PickRequestItem): PicksRequestResult => ({
  status: item.pickStatus,
  batchId: item.id,
  questions: item.questionCount,
});

export const layer = Layer.effect(PickRequests, make);

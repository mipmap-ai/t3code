import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { PICKS_MAX_TEXT_BYTES, PicksError } from "@t3tools/contracts/picks";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { projectTurnItemForWire } from "../orchestration-v2/WireProjection.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as PickRequests from "./PickRequests.ts";

// The agent's call goes through the real toolkit and orchestrator; the user's
// answers go through PickRequests, as the inbox's RPCs do.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:picks");
const runId = RunId.make("run:picks");
const rootNode = NodeId.make("node:picks:root");

const adapter = ProviderAdapter.ProviderAdapter.of({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("No provider process needed"),
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "pick-requests", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pick-requests", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:picks"),
  requestNamespace: "provider-session:picks",
  thread: {
    threadId,
    providerSessionId: "provider-session:picks",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** Stand-in media: each type's signature, then a label that tells the copies apart. */
const PNG = "\x89PNG\r\n\x1a\n";
const WEBM = "\x1a\x45\xdf\xa3";
const latin1Bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const latin1Text = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** Repeatable "random" bytes, so the shuffle is the same on every run. */
const seededBytes = (seed: number) => {
  let state = seed;
  return (size: number) => {
    const bytes = new Uint8Array(size);
    for (let index = 0; index < size; index += 1) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      bytes[index] = state >>> 24;
    }
    return bytes;
  };
};

/** Each answer's dispatch waits a second (on the test clock) before it commits. */
const slowAnswers = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.map(ThreadManagement.ThreadManagementService, (threads) =>
    ThreadManagement.ThreadManagementService.of({
      ...threads,
      dispatch: (command) =>
        command.type === "pick_request.answer"
          ? Effect.sleep("1 second").pipe(Effect.andThen(threads.dispatch(command)))
          : threads.dispatch(command),
    }),
  ),
);

const makeHarnessWith = (
  options: {
    readonly slowAnswers?: boolean;
    readonly fileTimeout?: Duration.Input;
    readonly wrapFs?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
  } = {},
) =>
  Effect.gen(function* () {
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "pick-requests" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Effect.void,
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-pick-requests-" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    const basePickLayer =
      options.slowAnswers === true
        ? PickRequests.layer.pipe(Layer.provide(slowAnswers))
        : PickRequests.layer;
    const wrappedPickLayer =
      options.wrapFs === undefined
        ? basePickLayer
        : basePickLayer.pipe(
            Layer.provide(
              Layer.effect(
                FileSystem.FileSystem,
                Effect.map(FileSystem.FileSystem, options.wrapFs),
              ),
            ),
          );
    const pickLayer =
      options.fileTimeout === undefined
        ? wrappedPickLayer
        : wrappedPickLayer.pipe(
            Layer.provide(Layer.succeed(PickRequests.FileIoTimeout, options.fileTimeout)),
          );
    const here = yield* McpHttpServer.layerPicksToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(pickLayer),
      Layer.provide(
        Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make(seededBytes(20261124))),
      ),
      Layer.provideMerge(layerThreads),
      Layer.provideMerge(layerConfig),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
      Layer.build,
    );
    const server = Context.get(here, McpServer.McpServer);
    const fs = Context.get(here, FileSystem.FileSystem);
    const path = Context.get(here, Path.Path);
    const media = yield* fs.makeTempDirectoryScoped({ prefix: "t3-picks-media-" });
    const file = (name: string, content: string) =>
      fs
        .writeFile(path.join(media, name), latin1Bytes(content))
        .pipe(Effect.as(path.join(media, name)));
    return {
      picks: Context.get(here, PickRequests.PickRequests),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sql: Context.get(database, SqlClient.SqlClient),
      attachmentsDir: Context.get(here, ServerConfig.ServerConfig).attachmentsDir,
      fs,
      path,
      files: {
        real: yield* file("real.png", `${PNG}real`),
        fake: yield* file("fake.png", `${PNG}fake`),
        clip: yield* file("clip.webm", `${WEBM}clip`),
        textPng: yield* file("text.png", "not an image"),
        notes: yield* file("notes.txt", "text"),
        archive: yield* file("archive.bin", "binary"),
        empty: yield* file("empty.png", ""),
      },
      call: (args: Record<string, unknown>, forThreadId: ThreadId = threadId) =>
        server.callTool({ name: "request_picks", arguments: args }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            forThreadId === threadId
              ? scope
              : {
                  ...scope,
                  thread: { ...scope.thread!, threadId: forThreadId },
                },
          ),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        ),
    };
  });
const makeHarness = makeHarnessWith();
type Harness = Effect.Success<typeof makeHarness>;

/** The thread, mid-turn when its agent asks. */
const seedThread = (h: Harness) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:picks");
    yield* h.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:picks"),
      threadId,
      projectId: ProjectId.make("project:picks"),
      title: "Art eval",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* h.sink.write({
      commandId: CommandId.make("command:seed:picks"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNode,
            nativeThreadRef: { driver, nativeId: "native:picks", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node"),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNode,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: rootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run"),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user"),
            rootNodeId: rootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

/** The agent's turn ends; the batch outlives it. */
const endRun = (h: Harness) =>
  Effect.gen(function* () {
    const projection = yield* h.orchestrator.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    yield* Effect.forEach(
      projection.runs.filter((run) => run.id === runId),
      (run) =>
        h.sink.write({
          commandId: CommandId.make("command:end-run:picks"),
          events: [
            {
              id: EventId.make("event:end-run"),
              type: "run.updated",
              threadId,
              runId,
              nodeId: rootNode,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        }),
    );
  });

const batchOf = (h: Harness) =>
  h.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) =>
        projection.turnItems.flatMap((item) => (item.type === "pick_request" ? [item] : [])),
      ),
    );

/** The notifications the thread received: what the agent reads. */
const wakeMessages = (h: Harness) =>
  h.orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) =>
        projection.messages
          .filter((message) => message.notification !== undefined)
          .map((message) => ({ text: message.text, notification: message.notification })),
      ),
    );

const errorText = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const twoQuestions = (h: Harness) => ({
  title: "Real person, round 3",
  questions: [
    {
      id: "face-01",
      prompt: "Which looks more like a real person?",
      options: [
        { id: "flux", path: h.files.real },
        { id: "gpt", path: h.files.fake },
      ],
      display: { width: 128, height: 96, pixelated: true },
    },
    {
      id: "walk-02",
      prompt: "Which walk cycle reads better?",
      guidance: "Judge at the size shown.",
      options: [
        { id: "flux", path: h.files.real },
        { id: "gpt", path: h.files.fake },
        { id: "clip", path: h.files.clip },
      ],
    },
  ],
});

const scoped = <A, E>(
  body: (h: Harness) => Effect.Effect<A, E, Scope.Scope>,
  harness: typeof makeHarness = makeHarness,
) => Effect.scoped(Effect.flatMap(harness, body));

it.live("an agent asks without waiting, and finishing wakes it with every answer", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const asked = yield* h.call(twoQuestions(h));
      const [batch] = yield* batchOf(h);
      expect(asked.isError).toBe(false);
      expect(asked.structuredContent).toEqual({
        status: "pending",
        batchId: batch?.id,
        questions: 2,
      });
      if (batch === undefined) return yield* Effect.die("no batch");

      // Blinding: the stored order is shuffled, and repeatable under the seeded random.
      expect(
        batch.questions?.map((question) => question.options.map((option) => option.id)),
      ).toEqual([
        ["gpt", "flux"],
        ["clip", "gpt", "flux"],
      ]);
      // Each file is copied once, however many questions use it.
      const stored = (batch.questions ?? []).flatMap((question) => question.options);
      const copies = [...new Set(stored.map((option) => option.attachmentId))];
      expect(copies).toHaveLength(3);
      const copied = yield* Effect.forEach(copies, (attachmentId) =>
        h.fs.readFile(
          h.path.join(h.attachmentsDir, `${attachmentId}.${attachmentId.split("-").at(-1)}`),
        ),
      );
      expect(copied.map(latin1Text).toSorted()).toEqual(
        [`${PNG}fake`, `${PNG}real`, `${WEBM}clip`].toSorted(),
      );
      expect(stored.map(({ mediaKind, mimeType }) => [mediaKind, mimeType])).toEqual([
        ["image", "image/png"],
        ["image", "image/png"],
        ["video", "video/webm"],
        ["image", "image/png"],
        ["image", "image/png"],
      ]);
      const option = (question: number, place: number) =>
        batch.questions?.[question]?.options[place];
      // The card a thread's clients receive carries counts, not the batch.
      expect(projectTurnItemForWire(batch)).toEqual({
        ...batch,
        questions: undefined,
        answers: undefined,
      });
      expect(Object.keys(projectTurnItemForWire(batch))).not.toContain("questions");
      expect(batch).toMatchObject({
        status: "waiting",
        title: "Real person, round 3",
        pickStatus: "pending",
        allowTie: true,
        required: false,
        questionCount: 2,
        answeredCount: 0,
      });

      expect(yield* h.picks.list).toEqual({
        batches: [
          {
            threadId,
            batchId: batch.id,
            title: "Real person, round 3",
            threadTitle: "Art eval",
            required: false,
            firstPrompt: "Which looks more like a real person?",
            questionCount: 2,
            answeredCount: 0,
            createdAt: batch.startedAt,
          },
        ],
      });
      // The inbox sees places, media and display; never an option id or a file name.
      const view = (answers: ReadonlyArray<object>) => ({
        threadId,
        batchId: batch.id,
        title: "Real person, round 3",
        threadTitle: "Art eval",
        allowTie: true,
        status: "pending",
        questions: [
          {
            prompt: "Which looks more like a real person?",
            display: { width: 128, height: 96, pixelated: true },
            options: [0, 1].map((place) => ({
              attachmentId: option(0, place)?.attachmentId,
              mediaKind: "image",
              mimeType: "image/png",
            })),
            ...answers[0],
          },
          {
            prompt: "Which walk cycle reads better?",
            guidance: "Judge at the size shown.",
            options: [
              {
                attachmentId: option(1, 0)?.attachmentId,
                mediaKind: "video",
                mimeType: "video/webm",
              },
              {
                attachmentId: option(1, 1)?.attachmentId,
                mediaKind: "image",
                mimeType: "image/png",
              },
              {
                attachmentId: option(1, 2)?.attachmentId,
                mediaKind: "image",
                mimeType: "image/png",
              },
            ],
            ...answers[1],
          },
        ],
      });
      const input = { threadId, batchId: batch.id };
      expect(yield* h.picks.get(input)).toEqual(view([{}, {}]));

      // Answers save one at a time, with no wake, and can change before Done.
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 1 });
      expect(yield* h.picks.complete(input).pipe(Effect.flip)).toEqual(
        new PicksError({ reason: "incomplete" }),
      );
      yield* h.picks.answer({ ...input, questionIndex: 1, choice: "tie", note: "  both stiff  " });
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 0 });
      expect(yield* h.picks.get(input)).toEqual(
        view([{ answer: { choice: 0 } }, { answer: { choice: "tie", note: "both stiff" } }]),
      );
      expect(yield* wakeMessages(h)).toEqual([]);
      expect((yield* batchOf(h))[0]?.answeredCount).toBe(2);

      // The agent's turn ended long ago; Done still reaches it.
      yield* endRun(h);
      yield* h.picks.complete(input);
      yield* h.picks.complete(input);
      const wake = [
        'The user answered the picks "Real person, round 3": 2 of 2 questions.',
        "",
        "- face-01 → gpt",
        "- walk-02 → tie (can't tell). Note: both stiff",
        "",
        "```json",
        JSON.stringify(
          {
            batchId: batch.id,
            title: "Real person, round 3",
            answers: [
              { questionId: "face-01", choice: "gpt" },
              { questionId: "walk-02", choice: "tie", note: "both stiff" },
            ],
          },
          null,
          2,
        ),
        "```",
      ].join("\n");
      expect(yield* wakeMessages(h)).toEqual([
        {
          text: wake,
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            summary: "Answers to picks: Real person, round 3",
          },
        },
      ]);
      expect((yield* batchOf(h))[0]).toMatchObject({
        status: "completed",
        pickStatus: "answered",
      });
      expect(yield* h.picks.list).toEqual({ batches: [] });
      expect(
        yield* h.picks.answer({ ...input, questionIndex: 0, choice: 1 }).pipe(Effect.flip),
      ).toEqual(new PicksError({ reason: "closed" }));
    }),
  ),
);

it.effect("a Done sent while the last answer is saving waits for it and wakes with it", () =>
  scoped(
    (h) =>
      Effect.gen(function* () {
        yield* seedThread(h);
        yield* h.call(twoQuestions(h));
        const [batch] = yield* batchOf(h);
        if (batch === undefined) return yield* Effect.die("no batch");
        const input = { threadId, batchId: batch.id };
        const first = yield* Effect.forkChild(
          h.picks.answer({ ...input, questionIndex: 0, choice: 0 }),
        );
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(first);
        // The last answer is mid-save when Done arrives.
        const answering = yield* Effect.forkChild(
          h.picks.answer({ ...input, questionIndex: 1, choice: 2, note: "last" }),
        );
        const finishing = yield* Effect.forkChild(Effect.exit(h.picks.complete(input)));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(answering);
        expect(yield* Fiber.join(finishing)).toEqual(Exit.void);
        const [wake] = yield* wakeMessages(h);
        expect(wake?.text.split("\n").slice(0, 4)).toEqual([
          'The user answered the picks "Real person, round 3": 2 of 2 questions.',
          "",
          "- face-01 → gpt",
          "- walk-02 → flux. Note: last",
        ]);
      }),
    makeHarnessWith({ slowAnswers: true }),
  ),
);

it.live("Done keeps the batch open when the notes are too long to send", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const questions = Array.from({ length: 61 }, (_, index) => ({
        id: `q${index}`,
        prompt: "Which?",
        options: [
          { id: "a", path: h.files.real },
          { id: "b", path: h.files.fake },
        ],
      }));
      yield* h.call({ title: "Long notes", questions });
      const [batch] = yield* batchOf(h);
      if (batch === undefined) return yield* Effect.die("no batch");
      const input = { threadId, batchId: batch.id };
      yield* Effect.forEach(questions, (_, questionIndex) =>
        h.picks.answer({ ...input, questionIndex, choice: 0, note: "n".repeat(1940) }),
      );
      expect(yield* h.picks.complete(input).pipe(Effect.flip)).toEqual(
        new PicksError({ reason: "notes_too_long" }),
      );
      expect((yield* batchOf(h))[0]?.pickStatus).toBe("pending");
      expect(yield* wakeMessages(h)).toEqual([]);
      // Shortening one note is enough, and Done then sends the answers as compact JSON.
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 0, note: "short" });
      yield* h.picks.complete(input);
      expect((yield* wakeMessages(h))[0]?.text.split("\n")[2]).toBe("```json");
    }),
  ),
);

it.live("a save carries only what changed, and the server merges it with what is stored", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      yield* h.call(twoQuestions(h));
      const [batch] = yield* batchOf(h);
      if (batch === undefined) return yield* Effect.die("no batch");
      const input = { threadId, batchId: batch.id };
      const answerOf = (questionIndex: number) =>
        h.picks.get(input).pipe(Effect.map((view) => view.questions[questionIndex]?.answer));
      // A note after two choices keeps the later choice.
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 0 });
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 1 });
      yield* h.picks.answer({ ...input, questionIndex: 0, note: "sharper" });
      expect(yield* answerOf(0)).toEqual({ choice: 1, note: "sharper" });
      // A choice keeps the stored note, and a blank note removes it.
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: "tie" });
      expect(yield* answerOf(0)).toEqual({ choice: "tie", note: "sharper" });
      yield* h.picks.answer({ ...input, questionIndex: 0, note: "  " });
      expect(yield* answerOf(0)).toEqual({ choice: "tie" });
      // A note with no choice stored, or a save with nothing in it, is refused.
      expect(
        yield* Effect.all([
          h.picks.answer({ ...input, questionIndex: 1, note: "early" }).pipe(Effect.flip),
          h.picks.answer({ ...input, questionIndex: 0 }).pipe(Effect.flip),
        ]),
      ).toEqual([
        new PicksError({ reason: "invalid_answer" }),
        new PicksError({ reason: "invalid_answer" }),
      ]);
      // A choice and a note sent together end with both, whichever lands first.
      yield* h.picks.answer({ ...input, questionIndex: 1, choice: 0 });
      yield* Effect.all(
        [
          h.picks.answer({ ...input, questionIndex: 1, choice: 2 }),
          h.picks.answer({ ...input, questionIndex: 1, note: "first" }),
        ],
        { concurrency: "unbounded" },
      );
      expect(yield* answerOf(1)).toEqual({ choice: 2, note: "first" });
      yield* Effect.all(
        [
          h.picks.answer({ ...input, questionIndex: 1, note: "second" }),
          h.picks.answer({ ...input, questionIndex: 1, choice: 1 }),
        ],
        { concurrency: "unbounded" },
      );
      expect(yield* answerOf(1)).toEqual({ choice: 1, note: "second" });
    }),
  ),
);

it.live("answers outside a question's choices are refused", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      yield* h.call({ ...twoQuestions(h), allowTie: false });
      const [batch] = yield* batchOf(h);
      if (batch === undefined) return yield* Effect.die("no batch");
      const input = { threadId, batchId: batch.id };
      const refused = (answer: Effect.Effect<void, PicksError>) => Effect.flip(answer);
      expect(
        yield* Effect.all([
          refused(h.picks.answer({ ...input, questionIndex: 0, choice: 2 })),
          refused(h.picks.answer({ ...input, questionIndex: 2, choice: 0 })),
          refused(h.picks.answer({ ...input, questionIndex: 0, choice: "tie" })),
          refused(
            h.picks.answer({
              threadId,
              batchId: TurnItemId.make("turn-item:pick-request:missing"),
              questionIndex: 0,
              choice: 0,
            }),
          ),
        ]),
      ).toEqual([
        new PicksError({ reason: "invalid_answer" }),
        new PicksError({ reason: "invalid_answer" }),
        new PicksError({ reason: "invalid_answer" }),
        new PicksError({ reason: "not_found" }),
      ]);
      expect((yield* batchOf(h))[0]?.answeredCount).toBe(0);
    }),
  ),
);

it.live("a batch with bad ids or files is refused, naming every problem, and stores nothing", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const missing = h.path.join(h.path.dirname(h.files.real), "gone.png");
      const result = yield* h.call({
        title: "Broken",
        questions: [
          {
            id: "q1",
            prompt: "Which?",
            options: [
              { id: "a", path: h.files.real },
              { id: "a", path: h.files.archive },
              { id: "e", path: h.files.textPng },
            ],
          },
          {
            id: "q1",
            prompt: "Which?",
            options: [
              { id: "tie", path: missing },
              { id: "b", path: "relative/fake.png" },
              { id: "c", path: missing },
              { id: "d", path: h.files.empty },
            ],
          },
        ],
      });
      expect(errorText(result)).toEqual({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: [
          'Question "q1": option id "a" is repeated.',
          'Question id "q1" is repeated.',
          'Question "q1": "tie" is reserved; rename the option.',
          `Question "q1" option "a": ${h.files.archive} is not a supported file type (png, apng, jpg, jpeg, webp, gif, avif, mp4, webm, mov, md, txt, or UTF-8 source files).`,
          `Question "q1" option "e": ${h.files.textPng} isn't a valid PNG file.`,
          `Question "q1" option "tie": ${missing} was not found.`,
          'Question "q1" option "b": relative/fake.png is not an absolute path.',
          `Question "q1" option "c": ${missing} is already another option of this question.`,
          `Question "q1" option "d": ${h.files.empty} is empty.`,
        ].join("\n"),
      });
      expect(yield* batchOf(h)).toEqual([]);
      expect(
        yield* h.fs.readDirectory(h.attachmentsDir).pipe(Effect.orElseSucceed(() => [])),
      ).toEqual([]);
    }),
  ),
);

it.live.each([
  [1, "Expected a value with a length of at least 2"],
  [5, "Expected a value with a length of at most 4"],
] as const)("a question with %s options is refused before anything runs", ([count, reason]) =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const refused = yield* h
        .call({
          title: "Counts",
          questions: [
            {
              id: "q1",
              prompt: "Which?",
              options: Array.from({ length: count }, (_, index) => ({
                id: `o${index}`,
                path: h.files.real,
              })),
            },
          ],
        })
        .pipe(Effect.flip);
      expect(refused.message).toBe(
        `Invalid parameters for tool 'request_picks': ${reason}\n  at ["questions"][0]["options"]`,
      );
      expect(yield* batchOf(h)).toEqual([]);
    }),
  ),
);

it.live("a retry with the same clientRequestId returns the batch it made", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const input = { ...twoQuestions(h), clientRequestId: "round-3" };
      const first = yield* h.call(input);
      const second = yield* h.call(input);
      const batches = yield* batchOf(h);
      expect(batches).toHaveLength(1);
      expect(second.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).toEqual({
        status: "pending",
        batchId: batches[0]?.id,
        questions: 2,
      });
      expect(yield* h.fs.readDirectory(h.attachmentsDir)).toHaveLength(3);
    }),
  ),
);

it.live.each(["thread.stop", "thread.settle", "thread.archive"] as const)(
  "%s closes the open batch without waking the agent",
  (type) =>
    scoped((h) =>
      Effect.gen(function* () {
        yield* seedThread(h);
        yield* h.call(twoQuestions(h));
        const [batch] = yield* batchOf(h);
        if (batch === undefined) return yield* Effect.die("no batch");
        // Settling needs the turn to have ended; stopping and archiving do not.
        if (type === "thread.settle") yield* endRun(h);
        yield* h.orchestrator.dispatch({
          type,
          commandId: CommandId.make(`command:${type}:picks`),
          threadId,
        });
        expect((yield* batchOf(h))[0]).toMatchObject({
          status: "cancelled",
          pickStatus: "cancelled",
        });
        expect(yield* h.picks.list).toEqual({ batches: [] });
        const input = { threadId, batchId: batch.id };
        expect(
          yield* h.picks.answer({ ...input, questionIndex: 0, choice: 0 }).pipe(Effect.flip),
        ).toEqual(new PicksError({ reason: "closed" }));
        expect(yield* h.picks.complete(input).pipe(Effect.flip)).toEqual(
          new PicksError({ reason: "closed" }),
        );
        expect(yield* wakeMessages(h)).toEqual([]);
      }),
    ),
);

it.live.each([
  {
    required: false,
    next: "They were optional: continue without them.",
  },
  {
    required: true,
    next: "You marked these picks required, so don't carry on as if they were answered: ask the user what they want to do next.",
  },
])(
  "the owner deletes an open batch (required: $required), and the agent is told what to do next",
  ({ required, next }) =>
    scoped((h) =>
      Effect.gen(function* () {
        yield* seedThread(h);
        yield* h.call({ ...twoQuestions(h), ...(required ? { required } : {}) });
        const [batch] = yield* batchOf(h);
        if (batch === undefined) return yield* Effect.die("no batch");
        const input = { threadId, batchId: batch.id };
        expect((yield* h.picks.list).batches.map((listed) => listed.required)).toEqual([required]);
        yield* h.picks.answer({ ...input, questionIndex: 0, choice: 1 });
        // The agent's turn ended long ago; deleting still reaches it, and only once.
        yield* endRun(h);
        yield* h.picks.delete(input);
        yield* h.picks.delete(input);
        expect(yield* wakeMessages(h)).toEqual([
          {
            text: [
              `The user deleted the picks "Real person, round 3" without sending any answers. ${next}`,
              "",
              "```json",
              JSON.stringify(
                { batchId: batch.id, title: "Real person, round 3", status: "deleted", required },
                null,
                2,
              ),
              "```",
            ].join("\n"),
            notification: {
              source: { kind: "background_task" },
              outcome: "cancelled",
              summary: "Picks deleted: Real person, round 3",
            },
          },
        ]);
        const [deleted] = yield* batchOf(h);
        expect([deleted?.status, deleted?.pickStatus, (yield* h.picks.get(input)).status]).toEqual([
          "cancelled",
          "deleted",
          "deleted",
        ]);
        expect(yield* h.picks.list).toEqual({ batches: [] });
        expect(
          yield* h.picks.answer({ ...input, questionIndex: 1, choice: 0 }).pipe(Effect.flip),
        ).toEqual(new PicksError({ reason: "closed" }));
        expect(yield* h.picks.complete(input).pipe(Effect.flip)).toEqual(
          new PicksError({ reason: "closed" }),
        );
      }),
    ),
);

it.live("a sent or closed batch can't be deleted, and an unknown one isn't found", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      yield* h.call(twoQuestions(h));
      const [batch] = yield* batchOf(h);
      if (batch === undefined) return yield* Effect.die("no batch");
      const input = { threadId, batchId: batch.id };
      yield* h.picks.answer({ ...input, questionIndex: 0, choice: 0 });
      yield* h.picks.answer({ ...input, questionIndex: 1, choice: 0 });
      yield* h.picks.complete(input);
      expect([
        yield* h.picks.delete(input).pipe(Effect.flip),
        yield* h.picks
          .delete({ threadId, batchId: TurnItemId.make("turn-item:pick-request:missing") })
          .pipe(Effect.flip),
        (yield* batchOf(h))[0]?.pickStatus,
        (yield* wakeMessages(h)).length,
      ]).toEqual([
        new PicksError({ reason: "closed" }),
        new PicksError({ reason: "not_found" }),
        "answered",
        1,
      ]);
    }),
  ),
);

it.live("deleting the thread takes its batches out of the inbox and frees their files", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      yield* h.call(twoQuestions(h));
      const [batch] = yield* batchOf(h);
      if (batch === undefined) return yield* Effect.die("no batch");
      const attachmentIds = [
        ...new Set((batch.questions ?? []).flatMap((q) => q.options.map((o) => o.attachmentId))),
      ];
      expect((yield* h.projections.getThreadAttachmentIds(threadId)).toSorted()).toEqual(
        attachmentIds.toSorted(),
      );
      yield* h.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete:picks"),
        threadId,
      });
      expect(yield* h.picks.list).toEqual({ batches: [] });
      expect(yield* h.picks.get({ threadId, batchId: batch.id }).pipe(Effect.flip)).toEqual(
        new PicksError({ reason: "not_found" }),
      );
    }),
  ),
);

it.live("the open-batch index is created once and the inbox list reads through it", () =>
  scoped((h) =>
    Effect.gen(function* () {
      const indexes = () =>
        h.sql<{ name: string; sql: string }>`
          SELECT name, sql FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_turn_items_waiting_picks_idx'
        `;
      const created = yield* indexes();
      // A restart builds the service again over the same database.
      yield* PickRequests.layer.pipe(
        Layer.provide(Layer.succeed(SqlClient.SqlClient, h.sql)),
        Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, h.threads)),
        Layer.provide(Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make(seededBytes(1)))),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-pick-requests-restart-" }),
        ),
        Layer.provide(NodeServices.layer),
        Layer.build,
      );
      expect(yield* indexes()).toEqual(created);
      expect(created).toEqual([
        {
          name: "orchestration_v2_projection_turn_items_waiting_picks_idx",
          sql: "CREATE INDEX orchestration_v2_projection_turn_items_waiting_picks_idx\n    ON orchestration_v2_projection_turn_items(updated_at DESC, turn_item_id DESC)\n    WHERE type = 'pick_request' AND status = 'waiting'\n  ",
        },
      ]);
      expect(yield* h.picks.list).toEqual({ batches: [] });
    }),
  ),
);

it.live("delegated child threads are refused before reading files", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      const remoteChildId = ThreadId.make("thread:picks:remote-child");
      yield* h.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:picks:remote-child"),
        threadId: remoteChildId,
        projectId: ProjectId.make("project:picks"),
        title: "Remote child",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: { sessionId: "session:caller", label: "Caller" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:caller"),
          threadId: ThreadId.make("thread:caller"),
          title: "Caller thread",
        },
      });
      const localSubagentId = ThreadId.make("thread:picks:subagent");
      const now = yield* DateTime.now;
      const base = (yield* h.orchestrator.getThreadProjection(threadId)).thread;
      const seedChildRun = (id: ThreadId) => {
        const childProviderThreadId = ProviderThreadId.make(`provider-thread:${id}`);
        const childNodeId = NodeId.make(`node:${id}:root`);
        const childRunId = RunId.make(`run:${id}`);
        return [
          {
            id: EventId.make(`event:seed-pt:${id}`),
            type: "provider-thread.updated" as const,
            threadId: id,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: childProviderThreadId,
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: id,
              ownerNodeId: childNodeId,
              nativeThreadRef: { driver, nativeId: `native:${id}`, strength: "strong" as const },
              nativeConversationHeadRef: null,
              status: "active" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:seed-node:${id}`),
            type: "node.updated" as const,
            threadId: id,
            runId: childRunId,
            nodeId: childNodeId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: childNodeId,
              threadId: id,
              runId: childRunId,
              parentNodeId: null,
              rootNodeId: childNodeId,
              kind: "root_turn" as const,
              status: "running" as const,
              countsForRun: true,
              providerThreadId: childProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`event:seed-run:${id}`),
            type: "run.updated" as const,
            threadId: id,
            runId: childRunId,
            nodeId: childNodeId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: childRunId,
              threadId: id,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: childProviderThreadId,
              userMessageId: MessageId.make(`message:${id}`),
              rootNodeId: childNodeId,
              activeAttemptId: null,
              status: "running" as const,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ];
      };
      yield* h.sink.write({
        commandId: CommandId.make("command:seed:picks:children"),
        events: [
          ...seedChildRun(remoteChildId),
          {
            id: EventId.make("event:seed:picks:subagent"),
            type: "thread.created",
            threadId: localSubagentId,
            occurredAt: now,
            payload: {
              ...base,
              id: localSubagentId,
              title: "Local subagent",
              lineage: {
                parentThreadId: threadId,
                rootThreadId: threadId,
                relationshipToParent: "subagent",
              },
            },
          },
          ...seedChildRun(localSubagentId),
        ],
      });
      const unmounted = "/Volumes/Unmounted/never-touched.png";
      const ask = {
        title: "Child picks",
        questions: [
          {
            id: "q1",
            prompt: "Which?",
            options: [
              { id: "a", path: unmounted },
              { id: "b", path: h.files.fake },
            ],
          },
        ],
      };
      const expected = {
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message:
          "Delegated child threads cannot call request_picks because they finish and settle before the user answers. Return the option paths to the parent thread so it can call request_picks.",
      };
      expect([
        errorText(yield* h.call(ask, remoteChildId)),
        errorText(yield* h.call(ask, localSubagentId)),
      ]).toEqual([expected, expected]);
      expect(yield* h.picks.list).toEqual({ batches: [] });
    }),
  ),
);

it.live("thread.auto-settle refuses while a pick batch is waiting, then settles once closed", () =>
  scoped((h) =>
    Effect.gen(function* () {
      yield* seedThread(h);
      yield* h.call(twoQuestions(h));
      yield* endRun(h);
      const whileWaiting = yield* h.orchestrator.getThreadProjection(threadId);
      const refused = yield* h.orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("command:auto-settle:waiting"),
          threadId,
          snapshotAt: whileWaiting.thread.updatedAt,
        })
        .pipe(Effect.flip);
      expect(String(refused.cause)).toBe(`Thread ${threadId} is waiting on picks.`);
      expect((yield* h.picks.list).batches).toHaveLength(1);

      yield* h.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop:after-auto-settle"),
        threadId,
      });
      const afterClosed = yield* h.orchestrator.getThreadProjection(threadId);
      yield* h.orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("command:auto-settle:closed"),
        threadId,
        snapshotAt: afterClosed.thread.updatedAt,
      });
      expect((yield* h.orchestrator.getThreadProjection(threadId)).thread.settledOverride).toBe(
        "settled",
      );
    }),
  ),
);

it.live("hung file reads and copies time out promptly and remove partial copies", () =>
  Effect.gen(function* () {
    let hangMode: "open" | "copy" | "rename" = "open";
    let blockedOpenAttempts = 0;
    let copyCount = 0;
    let lateCopyReleased = false;
    let blockRemove = false;
    let lateRenameReleased = false;
    let resumeBlockedCopy: (() => Effect.Effect<void>) | undefined;
    let resumeBlockedRename: (() => Effect.Effect<void>) | undefined;
    const blockedRemovers: Array<() => void> = [];
    const releaseBlockedOpen = yield* Deferred.make<void>();
    const blockedOpenClosed = yield* Deferred.make<void>();
    const lateCopyCleanupDone = yield* Deferred.make<void>();
    const lateRenameCleanupDone = yield* Deferred.make<void>();
    yield* scoped(
      (h) =>
        Effect.gen(function* () {
          yield* seedThread(h);
          const openTimedOut = yield* h.call(twoQuestions(h));
          expect(errorText(openTimedOut)).toEqual({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
            message: `Question "face-01" option "gpt": timed out reading ${h.files.fake}.`,
          });
          // Validation stops on the first I/O timeout (skipping flux.webp) and returns
          // while Effect.acquireRelease's uninterruptible open is still blocked.
          expect(blockedOpenAttempts).toBe(1);
          expect(yield* Deferred.isDone(releaseBlockedOpen)).toBe(false);
          yield* Deferred.succeed(releaseBlockedOpen, undefined);
          yield* Deferred.await(blockedOpenClosed);

          hangMode = "copy";
          const copyTimedOut = yield* h.call(twoQuestions(h));
          expect(errorText(copyTimedOut)).toEqual({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: `Could not store the picks: Timed out copying ${h.files.fake}.`,
          });
          expect(copyCount).toBe(2);
          // Both the earlier completed attachment and the partial bytes written before
          // the stall are already gone while the interruptible callback is still pending.
          expect(resumeBlockedCopy).toBeDefined();
          expect(
            yield* h.fs.readDirectory(h.attachmentsDir).pipe(Effect.orElseSucceed(() => [])),
          ).toEqual([]);
          lateCopyReleased = true;
          if (resumeBlockedCopy !== undefined) yield* resumeBlockedCopy();
          yield* Deferred.await(lateCopyCleanupDone);
          expect(
            yield* h.fs.readDirectory(h.attachmentsDir).pipe(Effect.orElseSucceed(() => [])),
          ).toEqual([]);

          hangMode = "rename";
          blockRemove = true;
          const renameTimedOut = yield* h.call(twoQuestions(h));
          expect(errorText(renameTimedOut)).toEqual({
            _tag: "OrchestratorMcpFailure",
            code: "orchestration_error",
            message: `Could not store the picks: Timed out copying ${h.files.real}.`,
          });
          // Returned promptly even while both rename and onError remove were stalled.
          expect(resumeBlockedRename).toBeDefined();
          expect(blockedRemovers.length).toBeGreaterThan(0);
          if (resumeBlockedRename !== undefined) yield* resumeBlockedRename();
          yield* Deferred.await(lateRenameCleanupDone);
          for (const resume of blockedRemovers.splice(0)) resume();
          expect(
            yield* h.fs.readDirectory(h.attachmentsDir).pipe(Effect.orElseSucceed(() => [])),
          ).toEqual([]);
          expect(yield* h.picks.list).toEqual({ batches: [] });
        }),
      makeHarnessWith({
        fileTimeout: "50 millis",
        wrapFs: (fs) => ({
          ...fs,
          open: (filePath, openOptions) => {
            if (
              hangMode !== "open" ||
              (!filePath.endsWith("fake.png") && !filePath.endsWith("flux.webp"))
            ) {
              return fs.open(filePath, openOptions);
            }
            blockedOpenAttempts += 1;
            return Effect.acquireRelease(Deferred.await(releaseBlockedOpen), () =>
              Deferred.succeed(blockedOpenClosed, undefined).pipe(Effect.asVoid),
            ).pipe(Effect.andThen(fs.open(filePath, openOptions)));
          },
          copyFile: (from, to) => {
            if (hangMode !== "copy") return fs.copyFile(from, to);
            copyCount += 1;
            if (!from.endsWith("fake.png")) return fs.copyFile(from, to);
            // Interruptible Effect.callback matching NodeFileSystem's effectify(fs.copyFile):
            // writes partial bytes before stalling, then recreates `.part` before invoking its
            // native completion callback after the request has already timed out.
            return fs.writeFileString(to, "partial-before-stall").pipe(
              Effect.andThen(
                Effect.callback<void>((resume) => {
                  resumeBlockedCopy = () =>
                    fs
                      .writeFileString(to, "written-after-timeout")
                      .pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => resume(Effect.void))));
                }),
              ),
            );
          },
          rename: (oldPath, newPath) => {
            if (hangMode !== "rename") return fs.rename(oldPath, newPath);
            return Effect.callback<void>((resume) => {
              resumeBlockedRename = () =>
                fs.rename(oldPath, newPath).pipe(
                  Effect.ignore,
                  Effect.ensuring(
                    Effect.sync(() => {
                      blockRemove = false;
                      lateRenameReleased = true;
                      resume(Effect.void);
                    }),
                  ),
                );
            });
          },
          remove: (targetPath, removeOptions) =>
            (blockRemove
              ? Effect.callback<void>((resume) => {
                  blockedRemovers.push(() => resume(Effect.void));
                })
              : Effect.void
            ).pipe(
              Effect.andThen(fs.remove(targetPath, removeOptions)),
              Effect.tap(() => {
                if (lateCopyReleased && targetPath.endsWith(".part")) {
                  return Deferred.succeed(lateCopyCleanupDone, undefined).pipe(Effect.asVoid);
                }
                if (lateRenameReleased && !targetPath.endsWith(".part")) {
                  return Deferred.succeed(lateRenameCleanupDone, undefined).pipe(Effect.asVoid);
                }
                return Effect.void;
              }),
            ),
        }),
      }),
    );
  }),
);

it.live(
  "server entrypoints default UV_THREADPOOL_SIZE to 16 without overriding a caller value",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const serverRoot = path.resolve(import.meta.dirname, "../..");
        const compileCache = path.resolve(serverRoot, "../desktop/src/compileCache.ts");
        const bin = path.resolve(serverRoot, "src/bin.ts");
        const probe = (entry: string, extraEnv: Record<string, string | undefined>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const env: Record<string, string> = {};
              for (const [key, value] of Object.entries({ ...process.env, ...extraEnv })) {
                if (value !== undefined) env[key] = value;
              }
              const handle = yield* spawner.spawn(
                ChildProcess.make(
                  process.execPath,
                  [
                    "--input-type=module",
                    "-e",
                    `await import(${JSON.stringify(entry)}); process.stdout.write(process.env.UV_THREADPOOL_SIZE ?? "");`,
                  ],
                  { cwd: serverRoot, env, extendEnv: false, stdin: "ignore" },
                ),
              );
              const [stdout, code] = yield* Effect.all([
                Stream.mkString(Stream.decodeText(handle.stdout)),
                handle.exitCode,
              ]);
              expect(code).toBe(0);
              return stdout;
            }),
          );
        expect(
          yield* Effect.all([
            probe(bin, { UV_THREADPOOL_SIZE: undefined }),
            probe(compileCache, { ELECTRON_RUN_AS_NODE: "1", UV_THREADPOOL_SIZE: undefined }),
            probe(bin, { UV_THREADPOOL_SIZE: "24" }),
          ]),
        ).toEqual(["16", "16", "24"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "text questions accept inline strings, extensionless/custom source files, and format comparisons while keeping batch reads metadata-only",
  () =>
    scoped((h) =>
      Effect.gen(function* () {
        yield* seedThread(h);
        const dir = h.path.dirname(h.files.real);
        const draftFile = h.path.join(dir, "draft-b.md");
        const makefile = h.path.join(dir, "Makefile");
        const customSpec = h.path.join(dir, "policy.custom");
        yield* h.fs.writeFileString(draftFile, "# Summary\n\nInstant local builds.");
        yield* h.fs.writeFileString(makefile, "check:\n\tpnpm test\n");
        yield* h.fs.writeFileString(customSpec, "allow = true\n");

        const requested = yield* h.call({
          title: "Copy and config review",
          questions: [
            {
              id: "copy",
              prompt: "Which summary reads clearer?",
              options: [
                { id: "inline-a", text: "# Summary 🚀\n\nFast local builds." },
                { id: "file-b", path: draftFile },
                // Same source compared as plain vs rendered Markdown (S6).
                { id: "file-b-plain", path: draftFile, format: "plain" },
              ],
            },
            {
              id: "config",
              prompt: "Which build rule is easier to scan?",
              options: [
                { id: "makefile", path: makefile },
                { id: "custom-plain", path: customSpec, format: "plain" },
                { id: "reused-md", text: "# Summary\n\nInstant local builds.", format: "markdown" },
              ],
            },
            {
              id: "hero",
              prompt: "Which hero image fits the copy?",
              options: [
                { id: "real", path: h.files.real },
                { id: "fake", path: h.files.fake },
              ],
            },
          ],
        });
        const [batch] = yield* batchOf(h);
        if (batch === undefined) return yield* Effect.die("no batch");
        expect(requested.structuredContent).toEqual({
          status: "pending",
          batchId: batch.id,
          questions: 3,
        });

        const storedFiles = yield* h.fs.readDirectory(h.attachmentsDir);
        // 5 distinct text payloads (inline-a.md, draft-b.md deduplicated across Q1+Q2, draft-b.txt, makefile.txt, customSpec.txt) + 2 PNGs = 7 files.
        expect(storedFiles).toHaveLength(7);

        const view = yield* h.picks.get({ threadId, batchId: batch.id });
        // Metadata-only view: no `text` field serialized in `picks.get` (S7).
        expect(view.questions[0]?.options.every((option) => !("text" in option))).toBe(true);
        expect(
          new Set(view.questions[0]?.options.map((o) => `${o.mediaKind}:${o.mimeType}`)),
        ).toEqual(new Set(["text:text/markdown", "text:text/plain"]));

        const attachmentIds = [
          ...new Set((batch.questions ?? []).flatMap((q) => q.options.map((o) => o.attachmentId))),
        ];
        expect((yield* h.projections.getThreadAttachmentIds(threadId)).toSorted()).toEqual(
          attachmentIds.toSorted(),
        );
        for (const attachmentId of attachmentIds) {
          const resolved = resolveAttachmentPathById({
            attachmentsDir: h.attachmentsDir,
            attachmentId,
          });
          expect(resolved).not.toBeNull();
          expect(yield* h.fs.exists(resolved ?? "")).toBe(true);
        }

        // Even if attachment files are removed on disk, `picks.get` reads zero files and still returns metadata (S7).
        const firstAttachmentPath = resolveAttachmentPathById({
          attachmentsDir: h.attachmentsDir,
          attachmentId: attachmentIds[0] ?? "",
        });
        if (firstAttachmentPath !== null) {
          yield* h.fs.remove(firstAttachmentPath);
        }
        expect((yield* h.picks.get({ threadId, batchId: batch.id })).questions).toHaveLength(3);

        yield* h.picks.answer({ threadId, batchId: batch.id, questionIndex: 0, choice: 0 });
        yield* h.picks.answer({ threadId, batchId: batch.id, questionIndex: 1, choice: 1 });
        yield* h.picks.answer({ threadId, batchId: batch.id, questionIndex: 2, choice: 0 });
        yield* h.picks.complete({ threadId, batchId: batch.id });
        const wakes = yield* wakeMessages(h);
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.text).toContain('"questionId": "copy"');
        expect(wakes[0]?.text).toContain('"questionId": "config"');

        yield* h.orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("command:delete:text-picks"),
          threadId,
        });
        expect(yield* h.picks.get({ threadId, batchId: batch.id }).pipe(Effect.flip)).toEqual(
          new PicksError({ reason: "not_found" }),
        );
      }),
    ),
);

it.live(
  "invalid text options, mid-read file growth past 64 KB, and mixed text-and-media questions are refused before storing anything",
  () =>
    Effect.gen(function* () {
      let growOnOpenTarget: string | null = null;
      const harness = makeHarnessWith({
        wrapFs: (fs) => ({
          ...fs,
          open: (targetPath, openOptions) =>
            (growOnOpenTarget !== null && targetPath === growOnOpenTarget
              ? fs.writeFileString(targetPath, "g".repeat(PICKS_MAX_TEXT_BYTES + 32))
              : Effect.void
            ).pipe(Effect.andThen(fs.open(targetPath, openOptions))),
        }),
      });
      yield* scoped(
        (h) =>
          Effect.gen(function* () {
            yield* seedThread(h);
            const dir = h.path.dirname(h.files.real);
            const dupMd = h.path.join(dir, "dup.md");
            const badUtf8 = h.path.join(dir, "bad.txt");
            const nulTxt = h.path.join(dir, "nul.txt");
            const hugeMd = h.path.join(dir, "huge.md");
            const growingTxt = h.path.join(dir, "growing.txt");
            growOnOpenTarget = growingTxt;
            yield* h.fs.writeFileString(dupMd, "identical text");
            yield* h.fs.writeFile(badUtf8, Uint8Array.from([0xff, 0xfe, 0x41]));
            yield* h.fs.writeFile(nulTxt, Uint8Array.from([0x61, 0x00, 0x62]));
            yield* h.fs.writeFileString(hugeMd, "a".repeat(PICKS_MAX_TEXT_BYTES + 1));
            yield* h.fs.writeFileString(growingTxt, "small-at-stat");

            const result = yield* h.call({
              title: "Invalid text",
              questions: [
                {
                  id: "q-text",
                  prompt: "Broken text options",
                  options: [
                    { id: "both", path: dupMd, text: "inline" },
                    { id: "neither" },
                    { id: "blank", text: "  \n\t " },
                    { id: "inline-nul", text: "has\u0000nul" },
                  ],
                },
                {
                  id: "q-files",
                  prompt: "Broken text files and duplicates",
                  options: [
                    { id: "inline-dup", text: "identical text" },
                    { id: "file-dup", path: dupMd },
                    { id: "bad-utf8", path: badUtf8 },
                    { id: "nul-byte", path: nulTxt },
                  ],
                },
                {
                  id: "q-mix",
                  prompt: "Mixed media and text",
                  options: [
                    { id: "huge-inline", text: "x".repeat(PICKS_MAX_TEXT_BYTES + 1) },
                    { id: "oversize-file", path: hugeMd },
                    { id: "grew-after-stat", path: growingTxt },
                    { id: "img-format", path: h.files.real, format: "plain" },
                  ],
                },
                {
                  id: "q-surrogate",
                  prompt: "Lone UTF-16 surrogates",
                  options: [
                    { id: "lone-high", text: "bad\uD800high" },
                    { id: "lone-low", text: "bad\uDC00low" },
                  ],
                },
              ],
            });
            expect(errorText(result)).toEqual({
              _tag: "OrchestratorMcpFailure",
              code: "invalid_request",
              message: [
                'Question "q-text" option "both": set either path or text, not both.',
                'Question "q-text" option "neither": set path or text.',
                'Question "q-text" option "blank": text is empty.',
                'Question "q-text" option "inline-nul": text isn\'t valid UTF-8 text.',
                'Question "q-files" option "file-dup": text is identical to another option of this question.',
                `Question "q-files" option "bad-utf8": ${badUtf8} isn't valid UTF-8 text.`,
                `Question "q-files" option "nul-byte": ${nulTxt} isn't valid UTF-8 text.`,
                `Question "q-mix" option "huge-inline": text exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`,
                `Question "q-mix" option "oversize-file": ${hugeMd} exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`,
                `Question "q-mix" option "grew-after-stat": ${growingTxt} exceeds ${PICKS_MAX_TEXT_BYTES} bytes.`,
                'Question "q-mix" option "img-format": format applies only to text options.',
                'Question "q-mix" mixes text and media options; keep every option of a question text or media.',
                'Question "q-surrogate" option "lone-high": text isn\'t valid UTF-8 text.',
                'Question "q-surrogate" option "lone-low": text isn\'t valid UTF-8 text.',
              ].join("\n"),
            });
            expect(yield* batchOf(h)).toEqual([]);
            expect(
              yield* h.fs.readDirectory(h.attachmentsDir).pipe(Effect.orElseSucceed(() => [])),
            ).toEqual([]);
          }),
        harness,
      );
    }),
);

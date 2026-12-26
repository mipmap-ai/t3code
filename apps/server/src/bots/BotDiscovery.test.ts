// oxlint-disable effecttsgo/node-builtin-import -- sets POSIX file modes and symlinks for mode-0600 security tests
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import {
  BOT_SEMANTIC_MIN_SCORE,
  BOT_SEMANTIC_NEAR_MISS_MIN_SCORE,
  type BotDiscoveryCandidate,
  type BotDiscoveryIndexedCandidate,
  DISCOVERY_CONFIG_ENV_VAR,
  DISCOVERY_CONFIG_FILENAME,
  JEV_BOT_DISCOVERY_MODEL,
  buildJevBotDiscoveryRequest,
  discoverBots,
  evaluateJevBotBatch,
  isAllowedPrivateHttpIpLiteral,
  mergeBotDiscoveryEvaluations,
  resolveBotDiscoveryConnection,
  validateBotDiscoveryBaseUrl,
} from "./BotDiscovery.ts";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_HOME = ProjectId.make("proj-home");

function makeCandidate(
  index: number,
  name: string,
  searchProfile: string,
  overrides: Partial<BotDiscoveryCandidate> = {},
): BotDiscoveryIndexedCandidate {
  return {
    candidate: {
      environmentId: ENV_LOCAL,
      environmentLabel: "Workstation",
      botId: `bot-${index}`,
      name,
      enabled: true,
      projectId: PROJECT_HOME,
      projectTitle: "Workspace",
      skills: [],
      triggerCount: 0,
      triggers: [],
      ...overrides,
    },
    searchProfile,
  };
}

const SYNTHETIC_CATALOGUE: ReadonlyArray<BotDiscoveryIndexedCandidate> = [
  makeCandidate(
    0,
    "Prism",
    "Sets WLED strips on the patio at sunset, and switches them off before midnight.",
  ),
  makeCandidate(1, "Comfort", "Keeps the upstairs thermostat at the preferred temperature."),
  makeCandidate(
    2,
    "Record Shelf",
    "Streams playlists in the kitchen and living room through a network speaker.",
  ),
  makeCandidate(3, "Queue Medic", "Investigates failing mobile builds and compiler errors."),
  makeCandidate(4, "Space Saver", "Reclaims build caches and watches free disk on laptops."),
  makeCandidate(5, "Home Page", "Runs accessibility tests for a project's landing page."),
  makeCandidate(6, "Sherlock", "Finds the original conversation where a design choice was made."),
  makeCandidate(7, "Release Scout", "Looks for upstream fixes to the desktop client."),
  makeCandidate(8, "Spark", "Reviews lighting and shader renders for animation."),
  makeCandidate(9, "Grove", "Handles porch string lights for parties."),
];

const SYNTHETIC_CASES: ReadonlyArray<readonly [string, ReadonlyArray<number>]> = [
  ["show me all the things I've got set up for my home", [0, 1, 2, 9]],
  ["Which ones deal with the lights outside?", [0, 9]],
  ["What can take care of my broken builds?", [3]],
  ["Who was supposed to keep an eye on the space on this laptop?", [4]],
  ["I need help with Spanish tax forms", []],
  ["Do I already have anything for music?", [2]],
  ["where is my agent for reviewing scene lighting in a 3D film?", [8]],
  ["are there any bots to help with climate control?", [1]],
];

function mockHttpClient(
  handler: (request: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  }) => { readonly status: number; readonly body: unknown },
): HttpClient.HttpClient {
  return HttpClient.make((request) =>
    Effect.sync(() => {
      const parsedBody =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : undefined;
      const result = handler({
        url: request.url,
        headers: request.headers,
        body: parsedBody,
      });
      const response = new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
}

it("builds the validated Jev System One payload without disclosing IDs, instructions, or secrets", () => {
  const candidate = makeCandidate(0, "Prism", "Sets WLED strips on the patio at sunset.", {
    botId: "secret-internal-bot-uuid-999",
    environmentLabel: "Home Mac",
    projectTitle: "Home Automation",
    skills: ["wled-control"],
    triggerCount: 1,
    triggers: [
      {
        taskId: ScheduledTaskId.make("task-secret-id"),
        title: "Sunset patio sync",
        enabled: true,
        scheduleType: "fixed_time",
        scheduleSummary: "daily at 19:30",
        nextRunAt: null,
      },
    ],
  });
  const built = buildJevBotDiscoveryRequest("everything around my home", [candidate]);
  expect(built).not.toBeNull();
  expect(built!.body).toEqual({
    model: JEV_BOT_DISCOVERY_MODEL,
    state: { request: "everything around my home" },
    questions: {
      b0: {
        type: "noul",
        instructions:
          "Would this automation belong in a collection of the kind the user is looking for? Prism: Sets WLED strips on the patio at sunset. Skills: wled-control. Triggers: Sunset patio sync.",
        criteria: {
          true: "Its job is an example of the requested class of activities, including a narrower subtopic.",
          false: "Its job describes a different domain.",
        },
      },
    },
  });
  const serialized = JSON.stringify(built!.body);
  expect(serialized).not.toContain("secret-internal-bot-uuid-999");
  expect(serialized).not.toContain("task-secret-id");
  expect(serialized).not.toContain("Home Mac");
});

it.effect(
  "applies Jev probability threshold >= 0.70 across all 8 synthetic discovery queries",
  () =>
    Effect.gen(function* () {
      for (const [query, expectedIndices] of SYNTHETIC_CASES) {
        const expectedNames = new Set(
          expectedIndices.map((idx) => SYNTHETIC_CATALOGUE[idx]!.candidate.name),
        );
        const client = mockHttpClient(({ url, headers, body }) => {
          expect(url).toBe("https://typesafe.example.test/v1/systemone");
          expect(headers.authorization).toBe("Bearer fixture-key");
          const parsed = body as {
            readonly state: { readonly request: string };
            readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
          };
          expect(parsed.state.request).toBe(query);
          const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
          for (const [key, q] of Object.entries(parsed.questions)) {
            const matched = [...expectedNames].some((name) => q.instructions.includes(`${name}:`));
            answers[key] = {
              type: "noul",
              noul: matched ? 0.91 : 0.14,
            };
          }
          return { status: 200, body: { answers } };
        });

        const result = yield* discoverBots({
          query,
          candidates: SYNTHETIC_CATALOGUE,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(HostProcess.Environment, {
            TYPESAFE_BASE_URL: "https://typesafe.example.test/",
            TYPESAFE_API_KEY: "fixture-key",
          }),
        );

        expect(result.source).toBe("jev");
        expect(result.otherBots).toBeUndefined();
        expect(result.matches.map((m) => Number(m.botId.replace("bot-", ""))).sort()).toEqual(
          [...expectedIndices].sort(),
        );
        expect(result.matches.every((m) => (m.score ?? 0) >= BOT_SEMANTIC_MIN_SCORE)).toBe(true);
      }
    }),
);

it.effect(
  "evaluates 320-Bot libraries across all Jev batches and always finds exact matches beyond #120",
  () =>
    Effect.gen(function* () {
      const largeLibrary: ReadonlyArray<BotDiscoveryIndexedCandidate> = Array.from(
        { length: 320 },
        (_, index) =>
          makeCandidate(
            index,
            index === 315 ? "Zebra Patio Dimmer" : `Automation ${String(index).padStart(3, "0")}`,
            index === 315 ? "Dims patio LEDs at sunset." : "Unrelated maintenance job.",
          ),
      );

      let batchCalls = 0;
      const client = mockHttpClient(({ body }) => {
        batchCalls += 1;
        const parsed = body as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
        for (const [key, q] of Object.entries(parsed.questions)) {
          answers[key] = {
            type: "noul",
            noul: q.instructions.includes("Zebra Patio Dimmer") ? 0.94 : 0.05,
          };
        }
        return { status: 200, body: { answers } };
      });

      const semantic = yield* discoverBots({
        query: "patio dimmer lights",
        candidates: largeLibrary,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );

      expect(batchCalls).toBe(8);
      expect(semantic.source).toBe("jev");
      expect(semantic.totalEvaluated).toBe(320);
      expect(semantic.matches.map((m) => m.name)).toEqual(["Zebra Patio Dimmer"]);

      const exactClient = mockHttpClient(({ body }) => {
        const parsed = body as { readonly questions: Readonly<Record<string, unknown>> };
        const answers = Object.fromEntries(
          Object.keys(parsed.questions).map((key) => [key, { type: "noul", noul: 0.1 }]),
        );
        return { status: 200, body: { answers } };
      });

      const exact = yield* discoverBots({
        query: "Zebra Patio Dimmer",
        candidates: largeLibrary,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, exactClient),
        Effect.provideService(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );

      expect(exact.matches.map((m) => m.botId)).toEqual(["bot-315"]);

      // Explicit possessive/phrase name mentions protect duplicate Bots across semantic & lexical paths without stopword false positives.
      const namedCandidates: ReadonlyArray<BotDiscoveryIndexedCandidate> = [
        makeCandidate(1, "Joker", "Primary standup jokes bot.", { botId: "joker-1" }),
        makeCandidate(2, "Joker", "Secondary backup jokes bot.", { botId: "joker-2" }),
        makeCandidate(3, "Settings", "Audits system settings."),
        makeCandidate(4, "Setting", "Single setting helper."),
        makeCandidate(5, "Take", "Takes quick morning notes."),
        makeCandidate(6, "My Bot", "General assistant."),
        makeCandidate(7, "Router", "Checks Wi-Fi settings every morning."),
        makeCandidate(8, "Atlas", "Maps deployment regions.", { botId: "atlas-1" }),
      ];
      const skewedJokerClient = mockHttpClient(({ body }) => {
        const parsed = body as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
        for (const [key, q] of Object.entries(parsed.questions)) {
          answers[key] = {
            type: "noul",
            noul: q.instructions.includes("Primary standup jokes") ? 0.95 : 0.05,
          };
        }
        return { status: 200, body: { answers } };
      });
      for (const query of [
        "Joker’s settings",
        "Take me to Joker's settings",
        "take me to jokers settings page",
      ]) {
        const semanticNamed = yield* discoverBots({
          query,
          candidates: namedCandidates,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, skewedJokerClient),
          Effect.provideService(HostProcess.Environment, {
            TYPESAFE_BASE_URL: "https://typesafe.example.test",
            TYPESAFE_API_KEY: "fixture-key",
          }),
        );
        expect(semanticNamed.source).toBe("jev");
        expect(semanticNamed.matches.map((m) => m.botId)).toEqual(["joker-1", "joker-2"]);

        const lexicalNamed = yield* discoverBots({
          query,
          candidates: namedCandidates,
        }).pipe(Effect.provideService(HostProcess.Environment, {}));
        expect(lexicalNamed.source).toBe("fallback");
        expect(lexicalNamed.matches.map((m) => m.botId)).toEqual(["joker-1", "joker-2"]);
      }
      // Do not globally strip trailing "s" from names like "Atlas".
      const atlasNotStripped = yield* discoverBots({
        query: "take me to atla settings page",
        candidates: namedCandidates,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, skewedJokerClient),
        Effect.provideService(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );
      expect(atlasNotStripped.matches.map((m) => m.botId)).not.toContain("atlas-1");

      const bareSettings = yield* discoverBots({
        query: "Settings",
        candidates: namedCandidates,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));
      expect(bareSettings.source).toBe("fallback");
      expect(bareSettings.matches.map((match) => match.botId)).toEqual(["bot-3", "bot-4", "bot-7"]);

      const page1 = yield* discoverBots({
        candidates: largeLibrary,
        offset: 0,
        limit: 100,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));
      expect(page1.source).toBe("catalog");
      expect(page1.matches).toHaveLength(100);
      expect(page1.totalMatches).toBe(320);
      expect(page1.nextOffset).toBe(100);
      expect(page1.truncated).toBe(true);
    }),
);

it.effect(
  "treats missing or malformed per-item Jev answers as partial fallback, never as negative",
  () =>
    Effect.gen(function* () {
      const batch = SYNTHETIC_CATALOGUE.slice(0, 4);
      const evaluated = evaluateJevBotBatch(
        "everything around my home",
        batch.map((entry, index) => ({ key: `b${index}`, entry })),
        {
          answers: {
            b0: { type: "noul", noul: 0.91 },
            b1: { type: "noul" },
            b3: { type: "noul", noul: 0.08 },
          },
        },
      );
      expect(evaluated).not.toBeNull();
      expect(evaluated!.matched.map((m) => m.name)).toEqual(["Prism"]);
      expect(evaluated!.unanswered.map((m) => m.candidate.name)).toEqual([
        "Comfort",
        "Record Shelf",
      ]);

      const client = mockHttpClient(({ body }) => {
        const parsed = body as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul?: number }> = {};
        for (const [key, q] of Object.entries(parsed.questions)) {
          if (q.instructions.includes("Prism:")) answers[key] = { type: "noul", noul: 0.92 };
          else if (q.instructions.includes("Comfort:")) answers[key] = { type: "noul" };
          else if (q.instructions.includes("Queue Medic:"))
            answers[key] = { type: "noul", noul: 0.04 };
          // Omit Record Shelf completely to verify missing keys become partial fallback.
        }
        return { status: 200, body: { answers } };
      });

      const result = yield* discoverBots({
        query: "everything around my home",
        candidates: batch,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );

      expect(result.source).toBe("partial");
      expect(result.matches.map((m) => m.name)).toEqual(["Prism"]);
      expect(result.otherBots?.map((m) => m.name)).toEqual(["Comfort", "Record Shelf"]);
      expect(result.note).toContain("partial");
    }),
);

it.effect(
  "degrades usefully without Jev by returning lexical hits plus compact remaining summaries",
  () =>
    Effect.gen(function* () {
      const result = yield* discoverBots({
        query: "everything around my home",
        candidates: SYNTHETIC_CATALOGUE,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));

      expect(result.source).toBe("fallback");
      expect(result.otherBots).toBeDefined();
      expect(result.otherBots!.some((bot) => bot.name === "Prism")).toBe(true);
      expect(result.otherBots!.some((bot) => bot.name === "Comfort")).toBe(true);
      expect(result.note).toContain("TypeSafe");

      const lexical = yield* discoverBots({
        query: "WLED sunset",
        candidates: SYNTHETIC_CATALOGUE,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));
      expect(lexical.source).toBe("fallback");
      expect(lexical.matches.map((m) => m.name)).toEqual(["Prism"]);

      const broad = yield* discoverBots({
        query: "show me all my bots",
        candidates: SYNTHETIC_CATALOGUE,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));
      expect(broad.source).toBe("catalog");
      expect(broad.matches).toHaveLength(SYNTHETIC_CATALOGUE.length);
    }),
);

it.effect("rejects 3xx redirects instead of following them and falls back safely", () =>
  Effect.gen(function* () {
    const client = mockHttpClient(() => ({
      status: 302,
      body: { redirect: "https://evil.example.test" },
    }));
    const result = yield* discoverBots({
      query: "WLED",
      candidates: SYNTHETIC_CATALOGUE,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(HostProcess.Environment, {
        TYPESAFE_BASE_URL: "https://typesafe.example.test",
        TYPESAFE_API_KEY: "fixture-key",
      }),
    );
    expect(result.source).toBe("fallback");
    expect(result.matches.map((m) => m.name)).toEqual(["Prism"]);
  }),
);

it("enforces literal private/tailnet IP allowlist when allowPrivateHttp is true", () => {
  expect(isAllowedPrivateHttpIpLiteral("100.64.0.1")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("100.127.255.254")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("10.0.0.5")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("172.16.0.1")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("172.31.255.1")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("192.168.1.20")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("[fd7a:115c:a1e0::1]")).toBe(true);
  expect(isAllowedPrivateHttpIpLiteral("[::1]")).toBe(true);

  expect(isAllowedPrivateHttpIpLiteral("100.63.255.255")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("100.128.0.1")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("172.32.0.1")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("169.254.169.254")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("203.0.113.10")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("gateway.local")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("[fe80::1]")).toBe(false);
  expect(isAllowedPrivateHttpIpLiteral("[::ffff:203.0.113.10]")).toBe(false);

  expect(validateBotDiscoveryBaseUrl("http://100.100.10.20:8686/", true)).toBe(
    "http://100.100.10.20:8686",
  );
  expect(validateBotDiscoveryBaseUrl("http://100.100.10.20:8686/", false)).toBeNull();
  expect(validateBotDiscoveryBaseUrl("http://gateway.tailnet.example:8686", true)).toBeNull();
  expect(validateBotDiscoveryBaseUrl("http://203.0.113.10:8686", true)).toBeNull();
  expect(validateBotDiscoveryBaseUrl("https://typesafe.example.test/", false)).toBe(
    "https://typesafe.example.test",
  );
  expect(validateBotDiscoveryBaseUrl("http://127.0.0.1:8686", false)).toBe("http://127.0.0.1:8686");
});

it.effect(
  "loads mode-0600 operator override from secretsDir and fails closed on bad perms or symlinks",
  () =>
    Effect.gen(function* () {
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "ultra-bot-discovery-test-")),
      );
      try {
        const secretsDir = NodePath.join(tempDir, "secrets");
        yield* Effect.promise(() => NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 }));
        const configPath = NodePath.join(secretsDir, DISCOVERY_CONFIG_FILENAME);

        const configLayer = ServerConfig.layerTest(tempDir, tempDir).pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const layerFor = (env: Readonly<Record<string, string | undefined>>) =>
          Layer.mergeAll(configLayer, Layer.succeed(HostProcess.Environment, env));

        // 1. Valid 0600 override with allowPrivateHttp:true takes precedence over stale env.
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            configPath,
            JSON.stringify({
              baseUrl: "http://100.100.10.20:8686/",
              apiKey: "operator-fixture-key",
              model: "jev-latest",
              allowPrivateHttp: true,
            }),
            { mode: 0o600 },
          );
          await NodeFSP.chmod(configPath, 0o600);
        });

        const serverConfig = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
        const profileConfigPath = NodePath.join(serverConfig.secretsDir, DISCOVERY_CONFIG_FILENAME);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(serverConfig.secretsDir, { recursive: true, mode: 0o700 });
          await NodeFSP.copyFile(configPath, profileConfigPath);
          await NodeFSP.chmod(profileConfigPath, 0o600);
        });

        const resolvedProfile = yield* resolveBotDiscoveryConnection().pipe(
          Effect.provide(
            layerFor({
              TYPESAFE_BASE_URL: "https://stale.example.test",
              TYPESAFE_API_KEY: "stale-key",
            }),
          ),
        );
        expect(resolvedProfile).toEqual({
          baseUrl: "http://100.100.10.20:8686",
          apiKey: "operator-fixture-key",
          model: "jev-latest",
        });

        // 2. Group/world readable (0644) fails closed instead of falling back to stale env.
        yield* Effect.promise(() => NodeFSP.chmod(profileConfigPath, 0o644));
        const rejectedPerms = yield* resolveBotDiscoveryConnection().pipe(
          Effect.provide(
            layerFor({
              TYPESAFE_BASE_URL: "https://stale.example.test",
              TYPESAFE_API_KEY: "stale-key",
            }),
          ),
        );
        expect(rejectedPerms).toBeNull();

        // 3. Symlink fails closed.
        const symlinkPath = NodePath.join(tempDir, "link-discovery.json");
        yield* Effect.promise(async () => {
          await NodeFSP.chmod(configPath, 0o600);
          await NodeFSP.symlink(configPath, symlinkPath);
        });
        const rejectedSymlink = yield* resolveBotDiscoveryConnection().pipe(
          Effect.provide(
            layerFor({
              [DISCOVERY_CONFIG_ENV_VAR]: symlinkPath,
              TYPESAFE_BASE_URL: "https://stale.example.test",
              TYPESAFE_API_KEY: "stale-key",
            }),
          ),
        );
        expect(rejectedSymlink).toBeNull();

        // 4. Plain HTTP hostname rejected even with allowPrivateHttp:true.
        const badHostPath = NodePath.join(tempDir, "bad-host.json");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            badHostPath,
            JSON.stringify({
              baseUrl: "http://internal-host.local:8686",
              apiKey: "operator-fixture-key",
              allowPrivateHttp: true,
            }),
            { mode: 0o600 },
          );
          await NodeFSP.chmod(badHostPath, 0o600);
        });
        const rejectedHost = yield* resolveBotDiscoveryConnection().pipe(
          Effect.provide(layerFor({ [DISCOVERY_CONFIG_ENV_VAR]: badHostPath })),
        );
        expect(rejectedHost).toBeNull();

        // 5. Env-only resolver keeps strict HTTPS/loopback default (rejects private plain HTTP).
        yield* Effect.promise(() => NodeFSP.rm(profileConfigPath, { force: true }));
        const rejectedEnvPrivateHttp = yield* resolveBotDiscoveryConnection().pipe(
          Effect.provide(
            layerFor({
              TYPESAFE_BASE_URL: "http://100.100.10.20:8686",
              TYPESAFE_API_KEY: "env-key",
            }),
          ),
        );
        expect(rejectedEnvPrivateHttp).toBeNull();
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "returns ambiguous semantic near-misses (0.35-0.70) in possibleMatches ranked by descending score with paging",
  () =>
    Effect.gen(function* () {
      const houseCandidates = SYNTHETIC_CATALOGUE.slice(0, 6);
      const scoresByName: Readonly<Record<string, number>> = {
        Prism: 0.84, // confident match (>= 0.70)
        Comfort: 0.62, // near-miss
        "Record Shelf": 0.48, // near-miss
        "Home Page": 0.36, // near-miss at boundary
        "Queue Medic": 0.34, // below 0.35 -> excluded
        "Space Saver": 0.08, // excluded
      };
      const client = mockHttpClient(({ body }) => {
        const parsed = body as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
        for (const [key, q] of Object.entries(parsed.questions)) {
          let score = 0.05;
          for (const [name, value] of Object.entries(scoresByName)) {
            if (q.instructions.includes(`${name}:`)) {
              score = value;
              break;
            }
          }
          answers[key] = { type: "noul", noul: score };
        }
        return { status: 200, body: { answers } };
      });

      const envLayer = Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        Layer.succeed(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );

      const full = yield* discoverBots({
        query: "show me everything that takes care of the house",
        candidates: houseCandidates,
      }).pipe(Effect.provide(envLayer));

      expect(full.source).toBe("jev");
      expect(full.matches.map((m) => m.name)).toEqual(["Prism"]);
      expect(full.possibleMatches?.map((m) => [m.name, m.score])).toEqual([
        ["Comfort", 0.62],
        ["Record Shelf", 0.48],
        ["Home Page", 0.36],
      ]);
      expect(
        full.possibleMatches?.every(
          (m) => m.score >= BOT_SEMANTIC_NEAR_MISS_MIN_SCORE && m.score < BOT_SEMANTIC_MIN_SCORE,
        ),
      ).toBe(true);
      expect(full.otherBots).toBeUndefined();
      expect(full.truncated).toBe(false);
      expect(full.nextOffset).toBeUndefined();

      // Paging spans matches -> possibleMatches with honest nextOffset.
      const page1 = yield* discoverBots({
        query: "show me everything that takes care of the house",
        candidates: houseCandidates,
        offset: 0,
        limit: 2,
      }).pipe(Effect.provide(envLayer));
      expect(page1.matches.map((m) => m.name)).toEqual(["Prism"]);
      expect(page1.possibleMatches?.map((m) => m.name)).toEqual(["Comfort"]);
      expect(page1.nextOffset).toBe(2);
      expect(page1.truncated).toBe(true);

      const page2 = yield* discoverBots({
        query: "show me everything that takes care of the house",
        candidates: houseCandidates,
        offset: 2,
        limit: 2,
      }).pipe(Effect.provide(envLayer));
      expect(page2.matches).toEqual([]);
      expect(page2.possibleMatches?.map((m) => m.name)).toEqual(["Record Shelf", "Home Page"]);
      expect(page2.nextOffset).toBeUndefined();
      expect(page2.truncated).toBe(false);
    }),
);

it.effect(
  "never matches 300 Bots via host label 'Home Mac' in fallback mode and pages all 300 otherBots cleanly",
  () =>
    Effect.gen(function* () {
      const library: ReadonlyArray<BotDiscoveryIndexedCandidate> = Array.from(
        { length: 300 },
        (_, i) =>
          makeCandidate(
            i,
            `Maintenance ${String(i).padStart(3, "0")}`,
            `Routine nightly task #${i} for server caches.`,
            {
              environmentLabel: "Home Mac",
              projectTitle: "Home Lab",
            },
          ),
      );

      const seenIds = new Set<string>();
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const page: Effect.Success<ReturnType<typeof discoverBots>> = yield* discoverBots({
          query: "home",
          candidates: library,
          offset,
          limit: 50,
        }).pipe(Effect.provideService(HostProcess.Environment, {}));

        expect(page.source).toBe("fallback");
        expect(page.matches).toEqual([]);
        expect(page.otherBots).toHaveLength(50);
        for (const bot of page.otherBots ?? []) {
          seenIds.add(bot.botId);
        }
        pages += 1;
        if (pages < 6) {
          expect(page.truncated).toBe(true);
          expect(page.nextOffset).toBe(pages * 50);
        } else {
          expect(page.truncated).toBe(false);
          expect(page.nextOffset).toBeUndefined();
        }
        offset = page.nextOffset;
      }

      expect(pages).toBe(6);
      expect(seenIds.size).toBe(300);
    }),
);

it.effect(
  "matches via hidden searchProfile without ever exposing searchProfile or description in public results",
  () =>
    Effect.gen(function* () {
      const hiddenMarker = "HIDDEN_HYDROPONIC_NUTRIENT_DOSING_PURPOSE";
      const candidates: ReadonlyArray<BotDiscoveryIndexedCandidate> = [
        makeCandidate(0, "Orchid", `Controls ${hiddenMarker} pumps in the greenhouse.`),
        makeCandidate(1, "Ledger", "Reconciles quarterly supplier invoices."),
      ];

      // Lexical fallback matches hidden searchProfile even though name "Orchid" does not contain query terms.
      const lexical = yield* discoverBots({
        query: "hydroponic nutrient dosing",
        candidates,
      }).pipe(Effect.provideService(HostProcess.Environment, {}));

      expect(lexical.source).toBe("fallback");
      expect(lexical.matches.map((m) => m.name)).toEqual(["Orchid"]);
      expect(JSON.stringify(lexical)).not.toContain(hiddenMarker);
      expect(JSON.stringify(lexical)).not.toContain("searchProfile");
      expect(JSON.stringify(lexical)).not.toContain("description");

      // Semantic Jev receives hidden searchProfile in prompt payload, but never leaks it in results.
      let seenJevPayload = "";
      const client = mockHttpClient(({ body }) => {
        seenJevPayload = JSON.stringify(body);
        const parsed = body as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
        for (const [key, q] of Object.entries(parsed.questions)) {
          answers[key] = {
            type: "noul",
            noul: q.instructions.includes(hiddenMarker) ? 0.93 : 0.07,
          };
        }
        return { status: 200, body: { answers } };
      });
      const semantic = yield* discoverBots({
        query: "greenhouse plant nutrients",
        candidates,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(HostProcess.Environment, {
          TYPESAFE_BASE_URL: "https://typesafe.example.test",
          TYPESAFE_API_KEY: "fixture-key",
        }),
      );
      expect(seenJevPayload).toContain(hiddenMarker);
      expect(semantic.source).toBe("jev");
      expect(semantic.matches.map((m) => m.name)).toEqual(["Orchid"]);
      expect(JSON.stringify(semantic)).not.toContain(hiddenMarker);
      expect(JSON.stringify(semantic)).not.toContain("searchProfile");
      expect(JSON.stringify(semantic)).not.toContain("description");
    }),
);

it("merges peer-side and local evaluations by score with cross-host near-misses and honest paging", () => {
  const localMatch = makeCandidate(1, "Alpha", "hidden-local").candidate;
  const remoteTop = makeCandidate(2, "Beta", "hidden-remote", {
    environmentId: ENV_REMOTE,
    environmentLabel: "Studio Mac",
  }).candidate;
  const remoteNear = makeCandidate(3, "Gamma", "hidden-near", {
    environmentId: ENV_REMOTE,
    environmentLabel: "Studio Mac",
  }).candidate;

  const page1 = mergeBotDiscoveryEvaluations({
    query: "greenhouse climate",
    evaluations: [
      {
        source: "jev",
        matches: [{ ...localMatch, score: 0.85, matchReason: "semantic" }],
        possibleMatches: [],
        otherBots: [],
        totalEvaluated: 3,
      },
      {
        source: "jev",
        matches: [{ ...remoteTop, score: 0.94, matchReason: "semantic" }],
        possibleMatches: [{ ...remoteNear, score: 0.58 }],
        otherBots: [],
        totalEvaluated: 4,
      },
      {
        // Empty peer must not downgrade merged source from "jev".
        source: "fallback",
        matches: [],
        possibleMatches: [],
        otherBots: [],
        totalEvaluated: 0,
      },
    ],
    offset: 0,
    limit: 2,
  });

  expect(page1.source).toBe("jev");
  expect(page1.totalMatches).toBe(2);
  expect(page1.totalEvaluated).toBe(7);
  expect(page1.matches.map((m) => [m.environmentId, m.name, m.score])).toEqual([
    [ENV_REMOTE, "Beta", 0.94],
    [ENV_LOCAL, "Alpha", 0.85],
  ]);
  expect(page1.possibleMatches).toBeUndefined();
  expect(page1.nextOffset).toBe(2);
  expect(page1.truncated).toBe(true);
});

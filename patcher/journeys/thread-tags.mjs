// Journey: tag sections below the status sections, a tag added and removed lands in the database
// (bumping updated_at) and survives a reload, and Compact rows expand in place.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/thread-tags.mjs
// T3_THREAD_TAGS_THEME=<theme .json> also installs and selects that custom theme.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { FIXTURE_DB, FIXTURE_THREAD_TITLE, STEP_TIMEOUT_MS, journey } from "./support.mjs";

const SECOND_TITLE = "Second thread";
const INSTALLER_TITLE = "Sign macOS installer";
const NOTES_TITLE = "Draft release notes";
const FIXTURES_TITLE = "Clean up test fixtures";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-thread-tags-"));
const t3Home = NodePath.join(base, "t3");
const userdata = NodePath.join(t3Home, "userdata");
const dbPath = NodePath.join(userdata, "statev2.sqlite");
NodeFS.mkdirSync(userdata, { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, dbPath);

// Seeds tagged threads into the projection the server reads at startup.
{
  const db = new NodeSqlite.DatabaseSync(dbPath);
  const template = db
    .prepare("SELECT * FROM orchestration_v2_projection_threads WHERE title = ?")
    .get(SECOND_TITLE);
  const setTags = db.prepare(
    "UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.tags', json(?)) WHERE title = ?",
  );
  setTags.run(JSON.stringify(["Release"]), FIXTURE_THREAD_TITLE);
  const insert = db.prepare(
    `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider,
      provider_instance_id, runtime_mode, interaction_mode, active_provider_thread_id, created_at,
      updated_at, archived_at, deleted_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const seeds = [
    {
      id: "tags-installer",
      title: INSTALLER_TITLE,
      at: "2026-10-27T10:02:00.000Z",
      tags: ["Release", "Desktop"],
    },
    {
      id: "tags-notes",
      title: NOTES_TITLE,
      at: "2026-10-27T09:30:00.000Z",
      tags: ["release"],
      settled: true,
    },
    {
      id: "tags-fixtures",
      title: FIXTURES_TITLE,
      at: "2026-10-27T09:00:00.000Z",
      tags: [],
      settled: true,
    },
  ];
  for (const seed of seeds) {
    const payload = {
      ...JSON.parse(template.payload_json),
      id: seed.id,
      title: seed.title,
      createdAt: seed.at,
      updatedAt: seed.at,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: seed.id },
      tags: seed.tags,
      ...(seed.settled ? { settledOverride: "settled", settledAt: seed.at } : {}),
    };
    insert.run(
      seed.id,
      template.project_id,
      seed.title,
      template.default_provider,
      template.provider_instance_id,
      template.runtime_mode,
      template.interaction_mode,
      template.active_provider_thread_id,
      seed.at,
      seed.at,
      null,
      null,
      JSON.stringify(payload),
    );
  }
  db.close();
}

const themeFile = process.env.T3_THREAD_TAGS_THEME;
const themeId = themeFile ? NodePath.basename(themeFile, ".json") : null;
if (themeFile) {
  NodeFS.mkdirSync(NodePath.join(userdata, "themes"), { recursive: true });
  NodeFS.copyFileSync(themeFile, NodePath.join(userdata, "themes", `${themeId}.json`));
}
NodeFS.writeFileSync(
  NodePath.join(userdata, "settings.json"),
  JSON.stringify({
    sidebarAutoSettleAfterDays: null,
    threadTagColors: { release: "orange" },
    ...(themeId ? { defaultTheme: themeId, defaultThemeSetAt: "2026-12-12T00:00:00.000Z" } : {}),
  }),
);

function readThreadRow(title) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT updated_at AS updatedAt, json_type(payload_json, '$.tags') AS tagsType, json_extract(payload_json, '$.tags') AS tags FROM orchestration_v2_projection_threads WHERE title = ?",
      )
      .get(title);
  } finally {
    db.close();
  }
}

async function until(description, check) {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last.ok) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${description}: ${JSON.stringify(last)}`);
}

// Every tag section, in order, with its rows: what a user sees below the status sections.
async function readTagSections(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[data-testid="sidebar-settled-header"]');
    const list = document.querySelector('[data-testid="sidebar-tag-sections"]');
    return {
      belowStatusSections:
        main !== null &&
        list !== null &&
        (main.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      sections: [...document.querySelectorAll('[data-testid="sidebar-tag-header"]')].map(
        (header) => ({
          key: header.getAttribute("data-tag-section"),
          label: header.querySelector("button > span:first-child")?.textContent?.trim() ?? null,
          color: header.getAttribute("data-tag-color"),
          cssColor: header.style.getPropertyValue("--sidebar-tag-color"),
          count: header.querySelector('[data-testid="sidebar-tag-count"]')?.textContent?.trim(),
          expanded: header.querySelector("button")?.getAttribute("aria-expanded"),
          rows: [
            ...document.querySelectorAll(
              `li[data-thread-item][data-tag-section="${header.getAttribute("data-tag-section")}"]`,
            ),
          ].map((row) => ({
            title: row
              .querySelector("[data-sidebar-row]")
              ?.getAttribute("aria-label")
              ?.split(",")[0],
            status: row.getAttribute("data-tag-row-status"),
            size: row.querySelector("[data-sidebar-row]")?.getAttribute("data-testid"),
          })),
        }),
      ),
    };
  });
}

const statusRow = (page, title) =>
  page.locator("li[data-thread-item]:not([data-tag-section])", { hasText: title }).first();

// Space between the last status section and the first tag header: the tag list's top margin plus
// one header margin, as between status sections.
const SECTION_GAP_PX = 24;

// The first tag header's distance below the last laid-out element of the status sections.
async function tagSectionsGap(page) {
  return page.evaluate(() => {
    const statusList = document
      .querySelector('[data-testid="sidebar-settled-header"]')
      ?.closest("ul");
    const header = document.querySelector('[data-testid="sidebar-tag-header"]');
    if (!statusList || !header) return null;
    const bottoms = [...statusList.children]
      .map((child) => child.getBoundingClientRect())
      .filter((rect) => rect.height > 0)
      .map((rect) => rect.bottom);
    return Math.round(header.getBoundingClientRect().top - Math.max(...bottoms));
  });
}

async function expectTagSectionsFollowStatus(page, what) {
  const gap = await tagSectionsGap(page);
  if (gap === null || gap < 0 || gap > SECTION_GAP_PX) {
    throw new Error(
      `${what}: first tag header is ${gap}px below the status sections, expected 0-${SECTION_GAP_PX}px`,
    );
  }
  return gap;
}

function expectEqual(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

// Local deterministic Jev stub so the journey proves the full renderer -> WS RPC -> server
// ThreadTagSuggester -> HTTP /v1/systemone -> Suggested UI flow without external network flake.
const jevRequests = [];
const jevServer = NodeHttp.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/systemone") {
    res.writeHead(404);
    res.end();
    return;
  }
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    jevRequests.push({ auth: req.headers.authorization, body });
    const answers = {};
    for (const [id, question] of Object.entries(body.questions ?? {})) {
      const text = String(question?.instructions ?? "");
      const score = text.includes('"Release"') ? 0.92 : text.includes('"Desktop"') ? 0.81 : 0.12;
      answers[id] = { type: "noul", noul: score };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "jev-1.14.0", answers }));
  });
});
await new Promise((resolve) => jevServer.listen(0, "127.0.0.1", resolve));
const jevAddress = jevServer.address();
const jevBaseUrl = `http://127.0.0.1:${jevAddress.port}`;

try {
  await journey(
    "thread-tags",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1280, height: 1000 });

      step("waiting for the seeded threads and their tag sections");
      await statusRow(page, INSTALLER_TITLE).waitFor({ timeout: STEP_TIMEOUT_MS });
      if (themeId) {
        await page.waitForFunction(
          (id) => document.documentElement.dataset.themeId === id,
          themeId,
          {
            timeout: STEP_TIMEOUT_MS,
          },
        );
      }
      await page.getByTestId("sidebar-tag-sections").waitFor({ timeout: STEP_TIMEOUT_MS });
      const initial = await readTagSections(page);
      expectEqual(
        initial.sections.map(({ key, label, color, count }) => ({ key, label, color, count })),
        [
          { key: "desktop", label: "Desktop", color: initial.sections[0]?.color, count: "1" },
          { key: "release", label: "Release", color: "orange", count: "3" },
        ],
        "tag sections and counts",
      );
      expectEqual(initial.belowStatusSections, true, "tag sections below the status sections");
      expectEqual(initial.sections[1].cssColor, "#eea25e", "release header --sidebar-tag-color");

      step("verifying a tagged thread shows in its status section and its tag sections");
      expectEqual(
        initial.sections[1].rows.map(({ title, status }) => ({ title, status })),
        [
          { title: INSTALLER_TITLE, status: "active" },
          { title: FIXTURE_THREAD_TITLE, status: "active" },
          { title: NOTES_TITLE, status: "settled" },
        ],
        "Release section rows",
      );
      expectEqual(await statusRow(page, INSTALLER_TITLE).count(), 1, "installer in Active");
      expectEqual(
        initial.sections[1].rows.map(({ size }) => size),
        ["sidebar-row-card", "sidebar-row-card", "sidebar-row-slim"],
        "Normal mode row sizes follow the status sections",
      );
      await screenshot("01-tag-sections");

      step("watching and unwatching Release leaves its section open");
      const releaseHeader = page.locator(
        '[data-testid="sidebar-tag-header"][data-tag-section="release"]',
      );
      const releaseToggle = releaseHeader.getByTestId("sidebar-tag-section-toggle");
      const eye = releaseHeader.getByRole("button", { name: "Watch for changes #Release" });
      await eye.click();
      const stop = releaseHeader.getByRole("button", {
        name: "Stop watching #Release",
        pressed: true,
      });
      await stop.waitFor({ timeout: STEP_TIMEOUT_MS });
      expectEqual(
        await releaseToggle.getAttribute("aria-expanded"),
        "true",
        "watch preserves expansion",
      );
      await screenshot("01a-watching-release");
      await stop.click();
      await eye.waitFor({ timeout: STEP_TIMEOUT_MS });
      expectEqual(
        await releaseToggle.getAttribute("aria-expanded"),
        "true",
        "unwatch preserves expansion",
      );

      step(
        "verifying tag sections sit right under the status sections, Settled collapsed and expanded",
      );
      const collapsedGap = await expectTagSectionsFollowStatus(page, "Settled collapsed");
      const settledToggle = page.getByTestId("sidebar-settled-shelf-toggle");
      await settledToggle.click();
      await statusRow(page, NOTES_TITLE).waitFor({ timeout: STEP_TIMEOUT_MS });
      const expandedGap = await expectTagSectionsFollowStatus(page, "Settled expanded");
      await screenshot("01b-tag-sections-settled-expanded");
      await settledToggle.click();
      await until("Settled to collapse", async () => ({
        ok: (await statusRow(page, NOTES_TITLE).count()) === 0,
      }));
      console.log(
        `thread-tags: tag sections gap ${collapsedGap}px collapsed, ${expandedGap}px expanded`,
      );

      step(
        "verifying automatic Jev tag suggestions and adding a new tag from the chat header's Add tag popover",
      );
      // The row menu's Tags… opens this same popover; Electron's native menu can't be clicked over CDP.
      const beforeAdd = readThreadRow(SECOND_TITLE);
      await statusRow(page, SECOND_TITLE).locator("[data-sidebar-row]").click();
      await page.getByTestId("thread-tags-add").click();
      const popover = page.getByTestId("thread-tags-popover");
      await popover.waitFor({ timeout: STEP_TIMEOUT_MS });
      const suggestedBlock = popover.getByTestId("thread-tags-suggested");
      await suggestedBlock.waitFor({ timeout: STEP_TIMEOUT_MS });
      await popover
        .locator('[data-testid="thread-tags-suggestion"][data-tag-key="release"]')
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      await popover
        .locator('[data-testid="thread-tags-suggestion"][data-tag-key="desktop"]')
        .waitFor({ timeout: STEP_TIMEOUT_MS });
      expectEqual(
        await popover.getByTestId("thread-tags-add-all").count(),
        1,
        "Add all button shown for 2+ suggested tags",
      );
      expectEqual(jevRequests.length >= 1, true, "server called Jev /v1/systemone");
      expectEqual(jevRequests[0].auth, "Bearer journey-test-key", "Jev bearer auth header");
      await screenshot("02a-tag-popover-suggested");

      // Apply one suggested tag in-place and confirm the row flips to Added without disappearing.
      const desktopSuggestion = popover.locator(
        '[data-testid="thread-tags-suggestion"][data-tag-key="desktop"]',
      );
      await desktopSuggestion.locator('[data-testid="thread-tags-option"]').click();
      await until("Desktop suggestion flips to Added", async () => ({
        ok:
          (await desktopSuggestion
            .locator('[data-testid="thread-tags-option"]')
            .getAttribute("aria-checked")) === "true",
      }));
      await until("Desktop section count increments to 2", async () => {
        const state = await readTagSections(page);
        const desktop = state.sections.find((section) => section.key === "desktop");
        return { ok: desktop?.count === "2", desktop };
      });
      await screenshot("02b-tag-popover-suggested-added");
      // Toggle Desktop back off so the rest of the journey checks the exact seeded counts.
      await desktopSuggestion.locator('[data-testid="thread-tags-option"]').click();
      await until("Desktop section count returns to 1", async () => {
        const state = await readTagSections(page);
        const desktop = state.sections.find((section) => section.key === "desktop");
        return { ok: desktop?.count === "1", desktop };
      });

      await popover.getByTestId("thread-tags-search").fill("Perf");
      expectEqual(
        await popover.getByTestId("thread-tags-suggested").count(),
        0,
        "Suggested block hides while searching/creating a tag",
      );
      await popover.locator('[data-testid="thread-tags-swatch"][data-tag-color="mint"]').click();
      await screenshot("02-tag-popover-create");
      await popover.getByTestId("thread-tags-create").click();
      await page.keyboard.press("Escape");
      const added = await until("a Perf section", async () => {
        const state = await readTagSections(page);
        const perf = state.sections.find((section) => section.key === "perf");
        return { ok: perf?.count === "1", perf };
      });
      expectEqual(
        { color: added.perf.color, rows: added.perf.rows.map((row) => row.title) },
        { color: "mint", rows: [SECOND_TITLE] },
        "new Perf section",
      );
      const afterAdd = await until("the tag in the database", async () => {
        const row = readThreadRow(SECOND_TITLE);
        return { ok: row.tags === JSON.stringify(["Perf"]), row };
      });
      expectEqual(afterAdd.row.tagsType, "array", "payload_json $.tags type");
      if (!(Date.parse(afterAdd.row.updatedAt) > Date.parse(beforeAdd.updatedAt))) {
        throw new Error(
          `updated_at did not move: ${beforeAdd.updatedAt} -> ${afterAdd.row.updatedAt}`,
        );
      }
      const savedColors = await until("the tag color in server settings", async () => {
        const settings = JSON.parse(
          NodeFS.readFileSync(NodePath.join(userdata, "settings.json"), "utf8"),
        );
        return { ok: settings.threadTagColors?.perf === "mint", colors: settings.threadTagColors };
      });
      expectEqual(savedColors.colors, { release: "orange", perf: "mint" }, "server tag colors");
      console.log(
        `thread-tags: ${SECOND_TITLE} updated_at ${beforeAdd.updatedAt} -> ${afterAdd.row.updatedAt}, $.tags ${afterAdd.row.tags}`,
      );
      await screenshot("03-perf-section-added");

      step("reloading: a fresh client session reads the same tags and colors from the server");
      await page.reload();
      await page.getByTestId("sidebar-tag-sections").waitFor({ timeout: STEP_TIMEOUT_MS });
      const reloaded = await until("tag sections after reload", async () => {
        const state = await readTagSections(page);
        return { ok: state.sections.length === 3, state };
      });
      expectEqual(
        reloaded.state.sections.map(({ key, color, count }) => ({ key, color, count })),
        [
          { key: "desktop", color: initial.sections[0].color, count: "1" },
          { key: "perf", color: "mint", count: "1" },
          { key: "release", color: "orange", count: "3" },
        ],
        "tag sections after reload",
      );

      step("removing the last thread's tag from the chat header hides its section");
      const chip = page.locator('[data-testid="thread-tag-chip"][data-tag-key="perf"]');
      await chip.waitFor({ timeout: STEP_TIMEOUT_MS });
      await screenshot("04-header-chips");
      const beforeRemove = readThreadRow(SECOND_TITLE);
      await chip.getByTestId("thread-tag-chip-remove").click();
      await until("the Perf section to disappear", async () => {
        const state = await readTagSections(page);
        return { ok: !state.sections.some((section) => section.key === "perf"), state };
      });
      const afterRemove = await until("the removal in the database", async () => {
        const row = readThreadRow(SECOND_TITLE);
        return { ok: row.tags === "[]", row };
      });
      if (!(Date.parse(afterRemove.row.updatedAt) > Date.parse(beforeRemove.updatedAt))) {
        throw new Error(`updated_at did not move on removal: ${JSON.stringify(afterRemove.row)}`);
      }

      step("switching Tag section rows to Compact in Settings");
      await page
        .getByRole("button", { name: /Settings/i })
        .first()
        .click();
      await page.locator('[data-settings-section="/settings/general"]').click();
      const rowsSetting = page.getByTestId("settings-tag-section-rows");
      await rowsSetting.scrollIntoViewIfNeeded();
      await rowsSetting.click();
      await page.getByTestId("settings-tag-section-rows-compact").click();
      await until("the Compact setting", async () => ({
        ok: ((await rowsSetting.textContent()) ?? "").includes("Compact"),
      }));
      await screenshot("05-settings-compact");
      await page.goBack();
      await page.getByTestId("sidebar-tag-sections").waitFor({ timeout: STEP_TIMEOUT_MS });

      step("verifying every tag row is slim and a chevron expands one in place");
      const compact = await until("slim tag rows", async () => {
        const state = await readTagSections(page);
        const sizes = state.sections.flatMap((section) => section.rows.map((row) => row.size));
        return {
          ok: sizes.length > 0 && sizes.every((size) => size === "sidebar-row-slim"),
          sizes,
        };
      });
      expectEqual(compact.sizes.length, 4, "tag rows in Compact mode");
      expectEqual(
        await statusRow(page, INSTALLER_TITLE).locator('[data-testid="sidebar-row-card"]').count(),
        1,
        "status sections keep card rows",
      );
      await screenshot("06-compact-rows");
      const releaseInstaller = page.locator('li[data-thread-item][data-tag-section="release"]', {
        hasText: INSTALLER_TITLE,
      });
      await releaseInstaller.hover();
      await releaseInstaller.getByTestId("sidebar-tag-row-expand").click();
      await until("the expanded card", async () => ({
        ok: (await releaseInstaller.locator('[data-testid="sidebar-row-card"]').count()) === 1,
      }));
      // Expansion is per thread: the same thread under Desktop opens too.
      expectEqual(
        await page
          .locator(
            'li[data-thread-item][data-tag-section="desktop"] [data-testid="sidebar-row-card"]',
          )
          .count(),
        1,
        "expansion follows the thread",
      );

      step("collapsing and reopening the Release section keeps the expansion");
      await releaseToggle.click();
      await until("the collapsed Release section", async () => ({
        ok: (await page.locator('li[data-thread-item][data-tag-section="release"]').count()) === 0,
      }));
      await releaseToggle.click();
      await until("the reopened Release section", async () => ({
        ok: (await releaseInstaller.locator('[data-testid="sidebar-row-card"]').count()) === 1,
      }));
      await screenshot("07-compact-row-expanded");
    },
    {
      seed: false,
      env: {
        T3CODE_HOME: t3Home,
        TYPESAFE_BASE_URL: jevBaseUrl,
        TYPESAFE_API_KEY: "journey-test-key",
      },
    },
  );
} finally {
  jevServer.close();
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}

import * as NodeTest from "node:test";
const { test } = NodeTest;
import * as NodeAssert from "node:assert/strict";
const assert = NodeAssert.default;
import * as NodeFS from "node:fs";
const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = NodeFS;
import * as NodeOS from "node:os";
const { tmpdir } = NodeOS;
import * as NodePath from "node:path";
const { join } = NodePath;
import * as NodeCrypto from "node:crypto";
const { randomUUID } = NodeCrypto;
import { mediaPath } from "../native-media.mjs";
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "video-only-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session_id = randomUUID();
  const path = join(root, "sessions", "job", session_id, "videos");
  mkdirSync(path, { recursive: true });
  const video = join(path, "1.mp4");
  writeFileSync(video, "");
  const init = {
    type: "system",
    subtype: "init",
    session_id,
    apiKeySource: "oauth",
    tools: ["image_to_video"],
  };
  const call = {
    id: "one",
    type: "tool_use",
    name: "image_to_video",
    input: { image: "/chosen.png", duration: 6 },
  };
  const result = {
    type: "tool_result",
    tool_use_id: "one",
    content: JSON.stringify({ path: video }),
  };
  const events = [init, { message: { content: [call] } }, { message: { content: [result] } }];
  return { init, call, result, video, read: () => mediaPath(events, "/chosen.png", root) };
}
test("accept only the requested tile and the current render session", (t) => {
  const f = fixture(t);
  assert.equal(f.read(), f.video);
  f.call.input.image = "/other.png";
  assert.throws(f.read, /request/);
  f.call.input.image = "/chosen.png";
  f.init.session_id = randomUUID();
  assert.throws(f.read, /output/);
});
test("reject an extra tool or alternate authentication", (t) => {
  const f = fixture(t);
  f.init.tools.push("image_gen");
  assert.throws(f.read, /configuration/);
  f.init.tools.pop();
  f.init.apiKeySource = "user";
  assert.throws(f.read, /configuration/);
});
test("surface storage policy failures without leaking service details", (t) => {
  const f = fixture(t);
  f.result.content = "Video unavailable under zero data retention";
  f.result.is_error = true;
  assert.throws(f.read, /blocked by storage policy/);
});
test("only explicit availability errors qualify for backup", (t) => {
  const f = fixture(t);
  f.result.is_error = true;
  for (const message of ["rate limit", "quota exceeded", "service unavailable"]) {
    f.result.content = message;
    assert.throws(f.read, /unavailable before generation/);
  }
  for (const message of ["timeout", "invalid image", "content policy"]) {
    f.result.content = message;
    assert.throws(f.read, /Native generation failed/);
  }
});
test("stills require the native image tool and its own session image", (t) => {
  const f = fixture(t);
  f.init.tools = ["image_gen"];
  f.call.name = "image_gen";
  const home = NodePath.resolve(f.video, "../../../../..");
  const sheet = join(NodePath.dirname(f.video), "..", "images", "sheet.jpg");
  mkdirSync(NodePath.dirname(sheet));
  writeFileSync(sheet, "image");
  const read = () =>
    mediaPath([f.init, { message: { content: [f.call, f.result] } }], undefined, home);
  assert.throws(read, /output/);
  f.result.content = JSON.stringify({ path: sheet });
  assert.equal(read(), sheet);
  assert.throws(f.read, /configuration/);
});

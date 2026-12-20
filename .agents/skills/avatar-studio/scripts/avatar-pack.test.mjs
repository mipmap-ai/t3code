// Run: node --test avatar-studio/scripts/
import * as NodeAssert from "node:assert/strict";
const assert = NodeAssert.default;
import * as NodeChildProcess from "node:child_process";
const { spawnSync } = NodeChildProcess;
import * as NodeFS from "node:fs";
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = NodeFS;
import * as NodeOS from "node:os";
const { tmpdir } = NodeOS;
import * as NodePath from "node:path";
const { dirname, join } = NodePath;
import * as NodeTest from "node:test";
const { test } = NodeTest;
import * as NodeURL from "node:url";
const { fileURLToPath } = NodeURL;
import {
  analyzeFrames,
  chooseCrop,
  encodePng,
  frameDelays,
  keyFrame,
  makeBackground,
  parseWebp,
  planClips,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "avatar-pack.mjs");
const NAVY = [6, 11, 33];
const bg = makeBackground(...NAVY);

// Navy canvas, an orange ring of `ringR` around a navy pupil, plus a big
// navy pocket inside a thick orange frame on the right.
function scene(w, { pocket = 0 } = {}) {
  const rgb = new Uint8Array(w * w * 3);
  for (let y = 0; y < w; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const d = Math.hypot(x - w / 4, y - w / 2);
      let c = NAVY;
      if (d < w / 6) c = d < w / 20 ? NAVY : [220, 120, 40];
      if (pocket && x > w / 2 && x < w - 4 && y > 4 && y < w - 4) {
        const inside = x > w / 2 + 3 && x < w - 7 && y > 7 && y < w - 7;
        c = inside ? NAVY : [220, 120, 40];
      }
      rgb.set(c, i);
    }
  return rgb;
}
const alphaAt = (k, w, x, y) => k.rgba[(y * w + x) * 4 + 3];

test("keying clears edge-connected backdrop and keeps an enclosed navy pupil", () => {
  const w = 120;
  const k = keyFrame(scene(w), w, w, { bg, lo: 14, hi: 50 });
  assert.equal(alphaAt(k, w, 0, 0), 0);
  assert.equal(alphaAt(k, w, 100, 60), 0);
  assert.equal(alphaAt(k, w, 30, 60), 255, "pupil matches the backdrop but is enclosed");
  assert.equal(alphaAt(k, w, 30 + 15, 60), 255, "orange ring is solid");
  assert.deepEqual(k.bbox, [11, 41, 50, 80]);
});

test("hole clearing removes only large pure-backdrop pockets", () => {
  const w = 120;
  const rgb = scene(w, { pocket: 1 });
  const kept = keyFrame(rgb, w, w, { bg, lo: 14, hi: 50 });
  assert.equal(alphaAt(kept, w, 90, 60), 255, "off by default");
  const cleared = keyFrame(rgb, w, w, { bg, lo: 14, hi: 50, holeArea: 200 });
  assert.equal(alphaAt(cleared, w, 90, 60), 0, "large pocket cleared");
  assert.equal(alphaAt(cleared, w, 30, 60), 255, "small pupil (<200 px) kept");
});

test("soft edges are unmixed from the backdrop so no navy fringe remains", () => {
  const w = 3;
  const rgb = new Uint8Array(w * w * 3);
  for (let k = 0; k < w * w; k++) rgb.set(NAVY, k * 3);
  // 50% mix of white over navy, on the border so the fill reaches it.
  rgb.set([130, 133, 144], 3);
  const k = keyFrame(rgb, w, w, { bg, lo: 14, hi: 400 });
  const a = k.rgba[7] / 255;
  assert.ok(a > 0 && a < 1);
  const b = k.rgba[6];
  const r = k.rgba[4];
  assert.ok(Math.abs(b - r) < Math.abs(144 - 130) + 1, "blue cast is reduced, not amplified");
});

test("timing manifest expands to frames, pingpong, and drift-free delays", () => {
  const timing = {
    sampleFps: 10,
    clips: {
      idle: { seconds: [0, 0.4], playback: "pingpong", holdFirstMs: 1500 },
      work: { seconds: [0.5, 1] },
      found: { seconds: [1, 1.3] },
      reply: { seconds: [1.3, 2], holdLastMs: 800 },
    },
    stills: { "idle-still": 0, "work-still": 0.7 },
  };
  const plan = planClips(timing, { duration: 2, frameCount: 21 });
  assert.deepEqual(plan.clips.idle.frames, [0, 1, 2, 3, 4, 3, 2, 1]);
  assert.equal(plan.clips.idle.delays[0], 1500);
  assert.equal(plan.clips.idle.loop, true);
  assert.equal(plan.clips.found.loop, false);
  assert.equal(plan.clips.reply.delays.at(-1), 800);
  assert.equal(plan.stills["work-still"], 7);
  assert.throws(
    () =>
      planClips(
        { ...timing, stills: { "idle-still": 0, "work-still": 9 } },
        { duration: 2, frameCount: 21 },
      ),
    /outside/,
  );
  assert.throws(
    () =>
      planClips(
        { ...timing, clips: { ...timing.clips, work: undefined } },
        { duration: 2, frameCount: 21 },
      ),
    /work is required/,
  );
  const d = frameDelays(30, 24);
  assert.equal(
    d.reduce((s, v) => s + v, 0),
    1250,
  );
});

test("one crop is shared across clips and pads the union of all frames", () => {
  const crop = chooseCrop("tight", 100, 100, [[10, 20, 40, 60], [30, 25, 70, 50], null], 0);
  assert.deepEqual(crop, { x: 10, y: 10, side: 60 });
  assert.deepEqual(chooseCrop("full", 100, 100, []), { x: 0, y: 0, side: 100 });
});

test("frame analysis catches flashes, popping silhouettes, seam jumps and leftover backdrop", () => {
  const s = 32;
  const frame = (shift, colour = 200) => {
    const f = new Uint8Array(s * s * 4);
    for (let y = 8; y < 24; y++)
      for (let x = 8 + shift; x < 24 + shift; x++)
        f.set([colour, colour, colour, 255], (y * s + x) * 4);
    return f;
  };
  const smooth = [0, 1, 2, 1].map((v) => frame(v));
  assert.deepEqual(analyzeFrames(smooth, s, { loop: true }).issues, []);
  const flash = [frame(0), frame(0), frame(0, 255), frame(0), frame(0)];
  flash[1].fill(0);
  flash[1].set(frame(0, 60));
  assert.ok(analyzeFrames(flash, s, { loop: false }).issues.some((m) => /flashes/.test(m)));
  const seam = [0, 1, 2, 3, 4, 5].map((v) => frame(v));
  assert.ok(analyzeFrames(seam, s, { loop: true }).issues.some((m) => /seam/.test(m)));
  const opaque = [frame(0)];
  opaque[0].fill(255);
  assert.ok(analyzeFrames(opaque, s, { loop: false }).issues.some((m) => /border alpha/.test(m)));
});

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

// A 2 s clip of an orange disc with a navy pupil that drifts and returns.
function syntheticVideo(path) {
  sh("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x060b21:s=160x160:r=24:d=2",
    "-vf",
    "geq=r='if(lt(hypot(X-60-12*sin(PI*T),Y-80),9),6,if(lt(hypot(X-60-12*sin(PI*T),Y-80),40),220,6))':g='if(lt(hypot(X-60-12*sin(PI*T),Y-80),9),11,if(lt(hypot(X-60-12*sin(PI*T),Y-80),40),120,11))':b='if(lt(hypot(X-60-12*sin(PI*T),Y-80),9),33,if(lt(hypot(X-60-12*sin(PI*T),Y-80),40),40,33))'",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-crf",
    "12",
    path,
  ]);
}

const TIMING = {
  sampleFps: 12,
  clips: {
    idle: { seconds: [0, 0.5], playback: "pingpong" },
    work: { seconds: [0, 2], loop: true },
    found: { seconds: [0.5, 1] },
    reply: { seconds: [1, 1.9], holdLastMs: 500 },
  },
  stills: { "idle-still": 0, "work-still": 1 },
};

test("pack, cache, verify and generate work end to end", { concurrency: false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "avatar-pack-test-"));
  try {
    const video = join(dir, "clip.mp4");
    syntheticVideo(video);
    const timing = join(dir, "timing.json");
    writeFileSync(timing, JSON.stringify(TIMING));
    const out = join(dir, "out");
    const first = spawnSync(
      "node",
      [
        cli,
        "pack",
        "--video",
        video,
        "--timing",
        timing,
        "--out",
        out,
        "--size",
        "96",
        "--name",
        "dot",
      ],
      { encoding: "utf8" },
    );
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    assert.equal(manifest.ok, true, manifest.issues?.join("\n"));
    for (const [name, c] of Object.entries(manifest.clips)) {
      const info = parseWebp(readFileSync(join(out, c.file)));
      assert.ok(info.animated && info.alpha, name);
      assert.equal(info.width, 96);
      assert.equal(c.frames, info.frames.length);
      assert.equal(info.loopCount, c.loop ? 0 : 1);
    }
    assert.equal(manifest.clips.idle.frames, 12, "0..0.5s at 12fps is 7 frames, pingponged adds 5");
    assert.equal(manifest.clips.reply.durationMs >= 500, true);
    assert.equal(
      parseWebp(readFileSync(join(out, manifest.stills["work-still"].file))).animated,
      false,
    );

    const second = spawnSync(
      "node",
      [
        cli,
        "pack",
        "--video",
        video,
        "--timing",
        timing,
        "--out",
        out,
        "--size",
        "96",
        "--name",
        "dot",
      ],
      { encoding: "utf8" },
    );
    assert.match(second.stdout, /are current/);
    const verify = spawnSync("node", [cli, "verify", out], { encoding: "utf8" });
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);

    // A stand-in local generator that only copies a prepared clip: this tests
    // the argv contract, not generation.
    const gen = join(dir, "fake-i2v.sh");
    writeFileSync(gen, `#!/bin/sh\nset -e\ntest -f "$1"\ntest -f "$2"\ncp "${video}" "$3"\n`);
    chmodSync(gen, 0o755);
    const ref = join(dir, "ref.png");
    sh("ffmpeg", ["-v", "error", "-y", "-i", video, "-frames:v", "1", ref]);
    const req = join(dir, "request.txt");
    writeFileSync(req, "breathe softly");
    const genOut = join(dir, "gen");
    const g = spawnSync(
      "node",
      [
        cli,
        "generate",
        "--reference",
        ref,
        "--request",
        req,
        "--timing",
        timing,
        "--out",
        genOut,
        "--size",
        "64",
        "--generator",
        JSON.stringify([gen, "{reference}", "{request}", "{output}"]),
      ],
      { encoding: "utf8" },
    );
    assert.equal(g.status, 0, g.stdout + g.stderr);
    assert.ok(existsSync(join(genOut, "source.mp4")));
    const gm = JSON.parse(readFileSync(join(genOut, "manifest.json"), "utf8"));
    assert.equal(gm.ok, true, gm.issues?.join("\n"));
    const older = structuredClone(gm);
    older.reference.silhouetteIoU = 0.89;
    writeFileSync(join(genOut, "manifest.json"), JSON.stringify(older));
    const stale = spawnSync("node", [cli, "verify", genOut], { encoding: "utf8" });
    assert.equal(stale.status, 2, stale.stdout + stale.stderr);
    assert.match(stale.stdout, /silhouette overlaps/);
    writeFileSync(req, "a completely different performance");
    const changed = spawnSync(
      "node",
      [
        cli,
        "generate",
        "--reference",
        ref,
        "--request",
        req,
        "--timing",
        timing,
        "--out",
        genOut,
        "--generator",
        JSON.stringify([gen, "{reference}", "{request}", "{output}"]),
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /another request/);
    assert.ok(gm.reference.silhouetteIoU > 0.95, `reference IoU ${gm.reference.silhouetteIoU}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The synthetic clip's first frame as an already-cut-out tile: the orange ring
// is opaque, and the backdrop and pupil (which default hole clearing removes
// from the animation) are clear but hide the ring's own orange underneath.
// `padX` widens the tile on both sides.
function transparentTile(path, { padX = 0 } = {}) {
  const w = 160 + 2 * padX;
  const h = 160;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x - padX - 60, y - 80);
      rgba.set([220, 120, 40, d >= 9 && d < 40 ? 255 : 0], (y * w + x) * 4);
    }
  const png = `${path}.png`;
  writeFileSync(png, encodePng(rgba, w, h));
  sh("cwebp", ["-quiet", "-lossless", "-exact", png, "-o", path]);
}

test(
  "reference check uses a transparent tile's own alpha and the stored idle-still",
  { concurrency: false },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "avatar-ref-test-"));
    try {
      const video = join(dir, "clip.mp4");
      syntheticVideo(video);
      const timing = join(dir, "timing.json");
      writeFileSync(timing, JSON.stringify(TIMING));
      const cache = join(dir, "cache");
      const packWith = (ref, out, extra = []) => {
        const r = spawnSync(
          "node",
          [
            cli,
            "pack",
            "--video",
            video,
            "--timing",
            timing,
            "--out",
            out,
            "--cache",
            cache,
            "--size",
            "96",
            "--reference",
            ref,
            ...extra,
          ],
          { encoding: "utf8" },
        );
        return { r, manifest: JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) };
      };

      const square = join(dir, "square.webp");
      transparentTile(square);
      const full = packWith(square, join(dir, "full"));
      assert.equal(full.r.status, 0, full.r.stdout + full.r.stderr);
      assert.equal(full.manifest.reference.alpha, "source");
      assert.ok(
        full.manifest.reference.silhouetteIoU > 0.95,
        `IoU ${full.manifest.reference.silhouetteIoU}`,
      );

      // A wider tile is centre-cropped like the video, and tight framing crops it the same way.
      const wide = join(dir, "wide.webp");
      transparentTile(wide, { padX: 20 });
      const tight = packWith(wide, join(dir, "tight"), ["--framing", "tight"]);
      assert.equal(tight.r.status, 0, tight.r.stdout + tight.r.stderr);
      assert.ok(
        tight.manifest.reference.silhouetteIoU > 0.95,
        `IoU ${tight.manifest.reference.silhouetteIoU}`,
      );

      // The opaque split-tile path still keys the backdrop.
      const opaque = join(dir, "opaque.png");
      sh("ffmpeg", ["-v", "error", "-y", "-i", video, "-frames:v", "1", opaque]);
      const keyed = packWith(opaque, join(dir, "opaque"));
      assert.equal(keyed.r.status, 0, keyed.r.stdout + keyed.r.stderr);
      assert.equal(keyed.manifest.reference.alpha, "keyed");
      assert.ok(
        keyed.manifest.reference.silhouetteIoU > 0.95,
        `IoU ${keyed.manifest.reference.silhouetteIoU}`,
      );

      // Swapping the stored idle-still for another frame breaks the recorded comparison.
      const out = join(dir, "full");
      const { stills } = full.manifest;
      writeFileSync(
        join(out, stills["idle-still"].file),
        readFileSync(join(out, stills["work-still"].file)),
      );
      const swapped = spawnSync("node", [cli, "verify", out], { encoding: "utf8" });
      assert.equal(swapped.status, 2, swapped.stdout + swapped.stderr);
      assert.match(swapped.stdout, /idle-still is not the file that was compared/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("split cuts a square 2x2 sheet into four ordered PNG tiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "avatar-split-test-"));
  try {
    const sheet = join(dir, "sheet.png");
    sh("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=50x50",
      "-f",
      "lavfi",
      "-i",
      "color=c=lime:s=50x50",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=50x50",
      "-f",
      "lavfi",
      "-i",
      "color=c=white:s=50x50",
      "-filter_complex",
      "[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack",
      "-frames:v",
      "1",
      sheet,
    ]);
    const r = spawnSync("node", [cli, "split", sheet, "--out", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const expected = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 255],
    ];
    expected.forEach((rgb, i) => {
      const px = spawnSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-i",
          join(dir, `sheet-${i + 1}.png`),
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
        { maxBuffer: 1 << 20 },
      ).stdout;
      assert.equal(px.length, 50 * 50 * 3);
      [...px.subarray(0, 3)].forEach((v, c) =>
        assert.ok(Math.abs(v - rgb[c]) <= 6, `tile ${i + 1}`),
      );
    });
    const bad = join(dir, "wide.png");
    sh("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=60x40",
      "-frames:v",
      "1",
      bad,
    ]);
    assert.notEqual(spawnSync("node", [cli, "split", bad, "--out", dir]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

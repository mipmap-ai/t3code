#!/usr/bin/env node
// Offline avatar animation packer. See README.md next to this file.
import * as NodeChildProcess from "node:child_process";
const { spawn, spawnSync } = NodeChildProcess;
import * as NodeCrypto from "node:crypto";
const { createHash } = NodeCrypto;
import * as NodeFS from "node:fs";
const {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = NodeFS;
import * as NodeOS from "node:os";
const { tmpdir } = NodeOS;
import * as NodePath from "node:path";
const { basename, extname, join, resolve } = NodePath;
import * as NodeUtil from "node:util";
const { parseArgs } = NodeUtil;
import {
  CLIP_NAMES,
  STILL_NAMES,
  analyzeFrames,
  chooseCrop,
  compareToReference,
  createBorderSampler,
  cropResize,
  defaultThresholds,
  encodePng,
  keyFrame,
  parseHexColor,
  parseWebp,
  planClips,
} from "./lib.mjs";

const VERSION = "3";
// Bumped when the reference check changes, so packs re-measure without re-keying.
const REFERENCE_CHECK = "2";
const USAGE = `Usage:
  avatar-pack.mjs split <sheet.png> [--out DIR]
  avatar-pack.mjs pack --video V.mp4 --timing T.json --out DIR [options]
  avatar-pack.mjs generate --reference R.png --request P.txt --timing T.json --out DIR
                           [--generator '["/path/i2v","{reference}","{request}","{output}"]'] [options]
  avatar-pack.mjs verify <DIR>

Pack options:
  --name N          file prefix (default: avatar)
  --reference R     the chosen still; reports how closely the animation overlays it
  --size PX         output square size (default: 216)
  --framing MODE    full (keep the tile's framing, default) | tight (crop to the union of all frames)
  --quality Q       animated WebP quality 0-100 (default: 80); stills use Q+8
  --bg #rrggbb      backdrop colour (default: measured from the frame border)
  --tolerance LO,HI colour distance where alpha ramps 0..1 (default: from border noise)
  --holes FRACTION  also clear enclosed pure-backdrop pockets larger than this
                    fraction of the frame (default: 0.002; 0 keeps every pocket)
  --work-size PX    keying resolution (default: min(source, 768))
  --cache DIR       keyed-frame cache (default: <out>/.cache)
  --force           rebuild even if the manifest says outputs are current
The generator may also come from AVATAR_I2V_ARGV (same JSON array form).`;

function fail(message) {
  console.error(`avatar-pack: ${message}`);
  process.exit(1);
}

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, {
    encoding: options.encoding ?? "utf8",
    maxBuffer: 1 << 30,
    ...options,
  });
  if (r.error) fail(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0)
    fail(
      `${cmd} ${args.slice(0, 6).join(" ")}... exited ${r.status}\n${String(r.stderr).slice(-2000)}`,
    );
  return r.stdout;
}

function sha256File(path) {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (d) => h.update(d))
      .on("end", () => res(h.digest("hex")))
      .on("error", rej);
  });
}

function probe(path) {
  const json = JSON.parse(
    run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,r_frame_rate:format=duration",
      "-of",
      "json",
      path,
    ]),
  );
  const s = json.streams?.[0];
  if (!s) fail(`${path} has no video stream`);
  return { width: s.width, height: s.height, duration: Number(json.format?.duration ?? 0) };
}

// Streams fixed-size raw frames out of ffmpeg without holding the whole clip.
async function eachRawFrame(args, frameBytes, onFrame) {
  const child = spawn("ffmpeg", ["-v", "error", ...args, "-"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const done = new Promise((res) => child.on("close", res));
  let frame = new Uint8Array(frameBytes);
  let filled = 0;
  let index = 0;
  for await (const chunk of child.stdout) {
    let offset = 0;
    while (offset < chunk.length) {
      const n = Math.min(frameBytes - filled, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + n), filled);
      filled += n;
      offset += n;
      if (filled === frameBytes) {
        await onFrame(frame, index++);
        frame = new Uint8Array(frameBytes);
        filled = 0;
      }
    }
  }
  const code = await done;
  if (code !== 0) fail(`ffmpeg ${args.join(" ")} exited ${code}\n${stderr.slice(-2000)}`);
  return index;
}

function decodeImage(path) {
  const { width, height } = probe(path);
  const rgba = run(
    "ffmpeg",
    ["-v", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
    { encoding: "buffer" },
  );
  return { width, height, rgba: new Uint8Array(rgba) };
}

function squareVideoFilter(fps, work) {
  return `fps=${fps},crop='min(iw,ih)':'min(iw,ih)',scale=${work}:${work}:flags=area`;
}

function split(sheet, outDir) {
  const { width, height } = probe(sheet);
  if (width !== height) fail(`${sheet} is ${width}x${height}; a 2x2 preview sheet must be square`);
  const half = Math.floor(width / 2);
  const dir = resolve(outDir ?? ".");
  mkdirSync(dir, { recursive: true });
  const stem = basename(sheet, extname(sheet));
  const files = [
    [0, 0],
    [half, 0],
    [0, half],
    [half, half],
  ].map(([x, y], i) => {
    const file = join(dir, `${stem}-${i + 1}.png`);
    run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      sheet,
      "-vf",
      `crop=${half}:${half}:${x}:${y}`,
      "-frames:v",
      "1",
      "-update",
      "1",
      file,
    ]);
    return file;
  });
  console.log(`Cut ${half}x${half} tiles (top-left, top-right, bottom-left, bottom-right):`);
  for (const f of files) console.log(`  ${f}`);
}

async function keyVideo(video, opts, cacheRoot) {
  const src = probe(video);
  const fps = opts.fps;
  const work = Math.min(Math.min(src.width, src.height), opts.workSize ?? 768);
  const holeArea = Math.round(opts.holes * work * work);
  const params = {
    VERSION,
    fps,
    work,
    holeArea,
    bg: opts.bg ?? null,
    tolerance: opts.tolerance ?? null,
  };
  const videoHash = await sha256File(video);
  const key = createHash("sha256")
    .update(videoHash)
    .update(JSON.stringify(params))
    .digest("hex")
    .slice(0, 16);
  const dir = join(cacheRoot, key);
  const metaPath = join(dir, "meta.json");
  if (existsSync(metaPath)) {
    console.log(`Using keyed frames cached at ${dir}`);
    return { ...JSON.parse(readFileSync(metaPath, "utf8")), dir };
  }

  const frameBytes = work * work * 3;
  const vf = [
    "-i",
    video,
    "-vf",
    squareVideoFilter(fps, work),
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
  ];
  let bg;
  let thresholds;
  if (opts.bg && opts.tolerance) {
    bg = parseHexColor(opts.bg);
    thresholds = opts.tolerance;
  } else {
    const sampler = createBorderSampler();
    await eachRawFrame(vf, frameBytes, (rgb) => sampler.add(rgb, work, work));
    const measured = sampler.result();
    bg = opts.bg ? parseHexColor(opts.bg) : measured.bg;
    thresholds = opts.tolerance ?? defaultThresholds(measured.noiseP95);
  }

  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, "frames"), { recursive: true });
  const frames = [];
  const count = await eachRawFrame(vf, frameBytes, (rgb, i) => {
    const k = keyFrame(rgb, work, work, { bg, ...thresholds, holeArea });
    writeFileSync(
      join(tmp, "frames", `${String(i + 1).padStart(4, "0")}.png`),
      encodePng(k.rgba, work, work),
    );
    frames.push({ bbox: k.bbox, coverage: Math.round(k.coverage * 1000) / 1000 });
  });
  if (!count) fail(`${video} decoded to zero frames`);
  const meta = {
    videoSha256: videoHash,
    duration: src.duration,
    fps,
    work,
    count,
    bg: `#${[bg.r, bg.g, bg.b].map((v) => v.toString(16).padStart(2, "0")).join("")}`,
    lo: thresholds.lo,
    hi: thresholds.hi,
    holeArea,
    frames,
  };
  writeFileSync(join(tmp, "meta.json"), JSON.stringify(meta));
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  console.log(
    `Keyed ${count} frames at ${work}px (backdrop ${meta.bg}, ramp ${meta.lo}..${meta.hi}) into ${dir}`,
  );
  return { ...meta, dir };
}

async function pack(opts) {
  for (const tool of ["ffmpeg", "ffprobe", "img2webp", "cwebp"]) {
    if (spawnSync(tool, ["-version"]).error) fail(`${tool} is required on PATH`);
  }
  const out = resolve(opts.out);
  mkdirSync(out, { recursive: true });
  const timing = JSON.parse(readFileSync(opts.timing, "utf8"));
  const fps = timing.sampleFps ?? 16;
  const name = opts.name;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) fail(`--name must be a simple file prefix`);

  const keyed = await keyVideo(
    opts.video,
    { ...opts, fps },
    resolve(opts.cache ?? join(out, ".cache")),
  );
  const plan = planClips(timing, { duration: keyed.duration, frameCount: keyed.count });
  const referenceSha = opts.reference ? await sha256File(opts.reference) : null;
  const inputKey = createHash("sha256")
    .update(
      JSON.stringify([
        VERSION,
        keyed.videoSha256,
        keyed.bg,
        keyed.lo,
        keyed.hi,
        keyed.holeArea,
        timing,
        opts.size,
        opts.quality,
        opts.framing,
        name,
        referenceSha,
        REFERENCE_CHECK,
      ]),
    )
    .digest("hex");
  const manifestPath = join(out, "manifest.json");
  if (!opts.force && existsSync(manifestPath)) {
    const previous = JSON.parse(readFileSync(manifestPath, "utf8"));
    const files = [
      ...Object.values(previous.clips ?? {}),
      ...Object.values(previous.stills ?? {}),
    ].map((c) => join(out, c.file));
    if (previous.inputKey === inputKey && files.length === 6 && files.every((f) => existsSync(f))) {
      console.log(
        `Outputs in ${out} are current (manifest inputKey matches). Use --force to rebuild.`,
      );
      printSummary(previous);
      return previous.ok ? 0 : 2;
    }
  }

  const needed = new Set([
    ...Object.values(plan.clips).flatMap((c) => c.frames),
    ...Object.values(plan.stills),
  ]);
  const crop = chooseCrop(
    opts.framing,
    keyed.work,
    keyed.work,
    [...needed].map((i) => keyed.frames[i].bbox),
  );
  const size = opts.size;
  const small = new Map();
  await eachRawFrame(
    [
      "-start_number",
      "1",
      "-i",
      join(keyed.dir, "frames", "%04d.png"),
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgba",
    ],
    keyed.work * keyed.work * 4,
    (rgba, i) => {
      if (needed.has(i)) small.set(i, cropResize(rgba, keyed.work, keyed.work, crop, size));
    },
  );

  const tmp = mkdtempSync(join(tmpdir(), "avatar-pack-"));
  try {
    for (const [i, rgba] of small)
      writeFileSync(join(tmp, `${i}.png`), encodePng(rgba, size, size));
    const manifest = {
      tool: "avatar-pack",
      version: VERSION,
      inputKey,
      source: {
        video: basename(opts.video),
        sha256: keyed.videoSha256,
        durationSeconds: keyed.duration,
      },
      keying: {
        backdrop: keyed.bg,
        rampLo: keyed.lo,
        rampHi: keyed.hi,
        holeArea: keyed.holeArea,
        workSize: keyed.work,
        sampleFps: fps,
      },
      framing: opts.framing,
      crop: { ...crop, of: keyed.work },
      size,
      clips: {},
      stills: {},
    };
    for (const clip of CLIP_NAMES) {
      const c = plan.clips[clip];
      const file = `${name}-${clip}.webp`;
      const args = ["-loop", c.loop ? "0" : "1", "-lossy", "-q", String(opts.quality), "-m", "4"];
      c.frames.forEach((i, k) => args.push("-d", String(c.delays[k]), join(tmp, `${i}.png`)));
      run("img2webp", [...args, "-o", join(out, file)]);
      manifest.clips[clip] = {
        file,
        playback: c.playback,
        loop: c.loop,
        sourceSeconds: [c.frames[0] / fps, Math.max(...c.frames) / fps].map(
          (v) => Math.round(v * 1000) / 1000,
        ),
      };
    }
    for (const still of STILL_NAMES) {
      const i = plan.stills[still];
      const file = `${name}-${still}.webp`;
      run("cwebp", [
        "-quiet",
        "-q",
        String(Math.min(100, opts.quality + 8)),
        "-alpha_q",
        "100",
        "-m",
        "4",
        join(tmp, `${i}.png`),
        "-o",
        join(out, file),
      ]);
      manifest.stills[still] = { file, sourceSeconds: Math.round((i / fps) * 1000) / 1000 };
    }
    if (opts.reference)
      manifest.reference = referenceCheck(
        opts.reference,
        crop,
        keyed.work,
        size,
        join(out, manifest.stills["idle-still"].file),
        opts.holes,
      );
    verifyInto(out, manifest);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    printSummary(manifest);
    console.log(`Manifest: ${manifestPath}`);
    return manifest.ok ? 0 : 2;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The animation is meant to start from the exact chosen tile, so its silhouette
// should land on the still's silhouette at the same scale and position. It is
// measured against the idle-still file as written, and the file's hash is kept
// so verify can tell if that file later stops being the one that was measured.
function referenceCheck(path, crop, work, size, stillPath, holes) {
  const ref = decodeImage(path);
  // Same centred square the video goes through in squareVideoFilter.
  const side = Math.min(ref.width, ref.height);
  const ox = Math.floor((ref.width - side) / 2);
  const oy = Math.floor((ref.height - side) / 2);
  let transparent = false;
  for (let y = 0; y < side && !transparent; y++)
    for (let x = 0, s = ((oy + y) * ref.width + ox) * 4 + 3; x < side; x++, s += 4)
      if (ref.rgba[s] < 255) {
        transparent = true;
        break;
      }
  let rgba;
  if (transparent) {
    // An already-cut-out tile: its alpha is the silhouette. Keying would read
    // whatever colour sits under the transparent pixels as the backdrop.
    rgba = new Uint8Array(side * side * 4);
    for (let y = 0; y < side; y++) {
      const s = ((oy + y) * ref.width + ox) * 4;
      rgba.set(ref.rgba.subarray(s, s + side * 4), y * side * 4);
    }
  } else {
    const rgb = new Uint8Array(side * side * 3);
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        const s = ((oy + y) * ref.width + ox + x) * 4;
        const d = (y * side + x) * 3;
        rgb[d] = ref.rgba[s];
        rgb[d + 1] = ref.rgba[s + 1];
        rgb[d + 2] = ref.rgba[s + 2];
      }
    const sampler = createBorderSampler();
    sampler.add(rgb, side, side);
    const m = sampler.result();
    rgba = keyFrame(rgb, side, side, {
      bg: m.bg,
      ...defaultThresholds(m.noiseP95),
      holeArea: Math.round(holes * side * side),
    }).rgba;
  }
  const f = side / work;
  const refSmall = cropResize(
    rgba,
    side,
    side,
    { x: crop.x * f, y: crop.y * f, side: crop.side * f },
    size,
  );
  const [still] = decodeWebpFrames(stillPath, size, size);
  const result = {
    file: basename(path),
    against: "idle-still",
    alpha: transparent ? "source" : "keyed",
    stillSha256: sha256Sync(stillPath),
    ...compareToReference(refSmall, still, size),
  };
  return gradeReference(result);
}

function sha256Sync(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function gradeReference(result) {
  result.issues = [];
  if (result.silhouetteIoU < 0.92)
    result.issues.push(
      `animation silhouette overlaps the chosen still by only ${result.silhouetteIoU} IoU`,
    );
  if (result.meanColourDiff > 20)
    result.issues.push(
      `animation colour drifts from the chosen still (mean diff ${result.meanColourDiff})`,
    );
  return result;
}

// Some FFmpeg builds decode still WebP but have no animated WebP demuxer.
let animationDecoder;
function decodeAnimation(path) {
  if (!animationDecoder) {
    const dir = mkdtempSync(join(tmpdir(), "avatar-decoder-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    animationDecoder = join(dir, "decode");
    const prefix = run("pkg-config", ["--variable=prefix", "libwebpdemux"]).trim();
    run("cc", [
      join(import.meta.dirname, "decode-animation.c"),
      "-I",
      join(prefix, "include"),
      "-L",
      join(prefix, "lib"),
      "-lwebpdemux",
      "-o",
      animationDecoder,
    ]);
  }
  return run(animationDecoder, [path], { encoding: "buffer" });
}

function decodeWebpFrames(path, width, height, expectedFrames = 1) {
  const args = [
    "-v",
    "error",
    "-i",
    path,
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-",
  ];
  const decoded = spawnSync("ffmpeg", args, { maxBuffer: 1 << 30 });
  if (decoded.error) throw decoded.error;
  const bytes = width * height * 4;
  const complete = decoded.status === 0 && decoded.stdout.length === bytes * expectedFrames;
  if (!complete && expectedFrames === 1) fail(String(decoded.stderr) || "Expected one WebP frame");
  const raw = complete ? decoded.stdout : decodeAnimation(path);
  if (raw.length % bytes) fail(`${path} decoded to a partial frame`);
  return Array.from(
    { length: raw.length / bytes },
    (_, i) => new Uint8Array(raw.subarray(i * bytes, (i + 1) * bytes)),
  );
}

function verifyFile(out, entry, { loop, expectAnimated }) {
  const path = join(out, entry.file);
  const info = parseWebp(readFileSync(path));
  const issues = [];
  if (!info.alpha) issues.push("no alpha channel");
  if (info.animated !== expectAnimated)
    issues.push(expectAnimated ? "not animated" : "unexpectedly animated");
  const frames = decodeWebpFrames(path, info.width, info.height, info.frames.length);
  if (frames.length !== info.frames.length)
    issues.push(`container lists ${info.frames.length} frames, decoder produced ${frames.length}`);
  const analysis = analyzeFrames(frames, info.width, { loop: expectAnimated && loop });
  issues.push(...analysis.issues);
  return {
    bytes: statSync(path).size,
    width: info.width,
    height: info.height,
    frames: info.frames.length,
    durationMs: info.frames.reduce((s, f) => s + f.durationMs, 0),
    ...(expectAnimated
      ? {
          loopCount: info.loopCount,
          frameDelaysMs: [...new Set(info.frames.map((f) => f.durationMs))],
        }
      : {}),
    alpha: info.alpha,
    transparentFraction: analysis.minTransparentFraction,
    borderMaxAlpha: analysis.borderMaxAlpha,
    ...(analysis.seam ? { loopSeam: analysis.seam } : {}),
    issues,
  };
}

function verifyInto(out, manifest) {
  const issues = [];
  for (const [clip, entry] of Object.entries(manifest.clips)) {
    Object.assign(entry, verifyFile(out, entry, { loop: entry.loop, expectAnimated: true }));
    issues.push(...entry.issues.map((m) => `${clip}: ${m}`));
  }
  for (const [still, entry] of Object.entries(manifest.stills)) {
    Object.assign(entry, verifyFile(out, entry, { loop: false, expectAnimated: false }));
    issues.push(...entry.issues.map((m) => `${still}: ${m}`));
  }
  if (manifest.reference) {
    issues.push(...manifest.reference.issues.map((m) => `reference: ${m}`));
    const still = manifest.stills["idle-still"];
    if (!still || manifest.reference.stillSha256 !== sha256Sync(join(out, still.file)))
      issues.push(
        "reference: idle-still is not the file that was compared with the chosen tile; re-run pack",
      );
  }
  manifest.issues = issues;
  manifest.ok = issues.length === 0;
}

function printSummary(manifest) {
  const rows = [...Object.entries(manifest.clips), ...Object.entries(manifest.stills)];
  for (const [key, e] of rows) {
    const loop =
      e.loopCount === undefined ? "still" : e.loopCount === 0 ? "loops" : `plays ${e.loopCount}x`;
    console.log(
      `  ${key.padEnd(11)} ${e.file.padEnd(28)} ${String(e.width)}x${e.height}  ${String(e.frames).padStart(3)} frames  ${String(e.durationMs).padStart(5)} ms  ${(e.bytes / 1024).toFixed(1).padStart(6)} KiB  ${loop}  ${(e.transparentFraction * 100).toFixed(0)}% clear`,
    );
  }
  if (manifest.reference)
    console.log(
      `  reference   silhouette IoU ${manifest.reference.silhouetteIoU}, colour diff ${manifest.reference.meanColourDiff}`,
    );
  console.log(
    manifest.ok
      ? "Verified: alpha present, border clear, frame counts match, no flashes or seam jumps."
      : `Issues:\n  ${manifest.issues.join("\n  ")}`,
  );
}

function verifyCommand(dir) {
  const out = resolve(dir);
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  if (manifest.reference) gradeReference(manifest.reference);
  verifyInto(out, manifest);

  printSummary(manifest);
  return manifest.ok ? 0 : 2;
}

async function generate(opts) {
  const template = opts.generator ?? process.env.AVATAR_I2V_ARGV;
  if (!template)
    fail(
      "generate needs --generator or AVATAR_I2V_ARGV: a JSON argv array for a local image-to-video executable",
    );
  let argv;
  try {
    argv = JSON.parse(template);
  } catch {
    fail("the generator must be a JSON array of strings");
  }
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string"))
    fail("the generator must be a JSON array of strings");
  const output = resolve(opts.video ?? join(opts.out, "source.mp4"));
  const receipt = output + ".generation.json";
  const key = createHash("sha256")
    .update(
      JSON.stringify([argv, await sha256File(opts.reference), await sha256File(opts.request)]),
    )
    .digest("hex");
  if (existsSync(output) && !opts.force) {
    const previous = existsSync(receipt) && JSON.parse(readFileSync(receipt, "utf8"));
    if (previous.key !== key || previous.video !== (await sha256File(output)))
      fail(
        "Existing video belongs to another request or has no matching receipt. Use a new output directory or --force.",
      );
    console.log(`Reusing generated video ${output} (pass --force to generate again)`);
    return output;
  }
  mkdirSync(resolve(opts.out), { recursive: true });
  const values = {
    reference: resolve(opts.reference),
    request: resolve(opts.request),
    output,
    requestText: readFileSync(opts.request, "utf8").trim(),
  };
  const usesPlaceholder = argv.some((a) => /\{(reference|request|output|requestText)\}/.test(a));
  const args = argv.map((a) =>
    a.replace(/\{(reference|request|output|requestText)\}/g, (_, k) => values[k]),
  );
  if (!usesPlaceholder) args.push(values.reference, values.request, values.output);
  console.log(`Running generator ${basename(args[0])}`);
  const r = spawnSync(args[0], args.slice(1), { stdio: "inherit" });
  if (r.error) fail(`generator could not start: ${r.error.message}`);
  if (r.status !== 0) fail(`generator exited ${r.status}`);
  if (!existsSync(output)) fail(`generator finished but did not write ${output}`);
  probe(output);
  writeFileSync(receipt, JSON.stringify({ key, video: await sha256File(output) }), { mode: 0o600 });
  return output;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      video: { type: "string" },
      timing: { type: "string" },
      reference: { type: "string" },
      request: { type: "string" },
      generator: { type: "string" },
      name: { type: "string", default: "avatar" },
      size: { type: "string", default: "216" },
      framing: { type: "string", default: "full" },
      quality: { type: "string", default: "80" },
      bg: { type: "string" },
      tolerance: { type: "string" },
      "work-size": { type: "string" },
      holes: { type: "string", default: "0.002" },
      cache: { type: "string" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, target] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return 0;
  }
  if (command === "split") {
    if (!target) fail("split needs a sheet path");
    split(target, values.out);
    return 0;
  }
  if (command === "verify") {
    if (!target) fail("verify needs an output directory");
    return verifyCommand(target);
  }
  if (command !== "pack" && command !== "generate") fail(`unknown command ${command}\n${USAGE}`);
  for (const k of ["out", "timing", ...(command === "pack" ? ["video"] : ["reference", "request"])])
    if (!values[k]) fail(`${command} needs --${k}`);
  const size = Number(values.size);
  const quality = Number(values.quality);
  if (!Number.isInteger(size) || size < 16 || size > 2048)
    fail("--size must be an integer 16-2048");
  if (!(quality >= 0 && quality <= 100)) fail("--quality must be 0-100");
  if (values.framing !== "full" && values.framing !== "tight")
    fail("--framing must be full or tight");
  let tolerance;
  if (values.tolerance) {
    const [lo, hi] = values.tolerance.split(",").map(Number);
    if (!(lo >= 0 && hi > lo)) fail("--tolerance must be LO,HI with HI > LO");
    tolerance = { lo, hi };
  }
  if (values.bg) parseHexColor(values.bg);
  if (!(Number(values.holes) >= 0 && Number(values.holes) < 1))
    fail("--holes must be a fraction in [0, 1)");
  const opts = {
    ...values,
    size,
    quality,
    tolerance,
    workSize: values["work-size"] ? Number(values["work-size"]) : undefined,
    holes: Number(values.holes),
  };
  if (command === "generate") opts.video = await generate(opts);
  return pack(opts);
}

main().then(
  (code) => process.exit(code),
  (err) => fail(err.message),
);

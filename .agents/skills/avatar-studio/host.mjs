#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
const { execFileSync } = NodeChildProcess;
import * as NodeFS from "node:fs";
const { readFileSync, writeFileSync, copyFileSync } = NodeFS;
import * as NodePath from "node:path";
const { join } = NodePath;
import {
  CLIP_NAMES,
  createBorderSampler,
  defaultThresholds,
  keyFrame,
  encodePng,
} from "./scripts/lib.mjs";

const root = import.meta.dirname;
const cli = join(root, "scripts/avatar-pack.mjs");
const guide = readFileSync(join(root, "references/direction.md"), "utf8");
const run = (command, args) =>
  execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
function propose(sheet, dir) {
  const size = 512;
  const width = size * 2;
  const pixels = run("ffmpeg", [
    "-v",
    "error",
    "-i",
    sheet,
    "-vf",
    "scale=1024:1024",
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ]);
  if (pixels.length !== width * width * 3) throw Error("Expected a complete 2x2 sheet.");
  const border = createBorderSampler();
  border.add(pixels, width, width);
  const { bg, noiseP95 } = border.result();
  const { rgba } = keyFrame(pixels, width, width, {
    bg,
    ...defaultThresholds(noiseP95),
    holeArea: 524,
  });
  // Generated contact sheets often place the gutter a few percent off center.
  function gutter(horizontal) {
    let best = Infinity,
      cut = size;
    for (let n = size - 64; n <= size + 64; n++) {
      let score = Math.abs(n - size) * 0.01;
      for (let p = 0; p < width; p++)
        for (let k = -4; k <= 4; k++) {
          const index = horizontal ? (n + k) * width + p : p * width + n + k;
          score += rgba[index * 4 + 3] / 255;
        }
      if (score < best) {
        best = score;
        cut = n;
      }
    }
    return cut;
  }
  const midX = gutter(false),
    midY = gutter(true);
  for (let i = 1; i <= 4; i++) {
    const tile = join(dir, "sheet-" + i + ".png");
    const left = i % 2 ? 0 : midX,
      right = i % 2 ? midX : width,
      top = i <= 2 ? 0 : midY,
      bottom = i <= 2 ? midY : width;
    const side = Math.max(right - left, bottom - top);
    const square = Buffer.alloc(side * side * 4);
    for (let y = top; y < bottom; y++) {
      const row = y - top + Math.floor((side - bottom + top) / 2);
      square.set(
        rgba.subarray((y * width + left) * 4, (y * width + right) * 4),
        (row * side + Math.floor((side - right + left) / 2)) * 4,
      );
    }
    writeFileSync(tile, encodePng(square, side, side));
    run("cwebp", ["-quiet", "-q", "93", tile, "-o", join(dir, "option-" + i + ".webp")]);
  }
}
function main() {
  const mode = process.argv[2];
  const { description, outputDir: dir, still } = JSON.parse(readFileSync(0, "utf8"));
  const request = join(dir, "request.txt");
  const sheet = join(dir, "sheet.png");
  if (mode === "stills") {
    if (process.env.AVATAR_SHEET_EXECUTABLE) {
      writeFileSync(
        request,
        guide.split("## Motion brief")[0] +
          "\nCreate one square 2 by 2 sheet. Center one complete figure in each quadrant, leaving 10% margins.\nCharacter brief:\n" +
          description,
      );
      run(process.env.AVATAR_SHEET_EXECUTABLE, [request, sheet]);
    } else if (process.argv[3]) copyFileSync(process.argv[3], sheet);
    else throw Error("Configure AVATAR_SHEET_EXECUTABLE or upload four options.");
    propose(sheet, dir);
    if (process.env.AVATAR_SCENE_EXECUTABLE) {
      const brief = join(dir, "scene.txt");
      const scene = join(dir, "scene.png");
      writeFileSync(brief, description);
      run(process.env.AVATAR_SCENE_EXECUTABLE, [brief, scene]);
      run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-i",
        scene,
        "-vf",
        "scale=384:384:force_original_aspect_ratio=increase,crop=384:384",
        "-frames:v",
        "1",
        join(dir, "background.png"),
      ]);
      run("cwebp", [
        "-quiet",
        "-q",
        "88",
        join(dir, "background.png"),
        "-o",
        join(dir, "background.webp"),
      ]);
    }
  } else if (mode === "animate" || mode === "pack") {
    if (!process.env.AVATAR_I2V_ARGV)
      throw Error(
        "No local motion generator configured. Apply the still or supply a rendered sequence.",
      );
    writeFileSync(
      request,
      guide.split("## Motion brief")[1] + "\nCharacter brief:\n" + description,
    );
    const timing = join(root, "scripts/timing.example.json");
    const pack = (args, cuts) =>
      run(process.execPath, [
        cli,
        ...args,
        "--reference",
        still,
        "--request",
        request,
        "--timing",
        cuts,
        "--out",
        dir,
      ]);
    const video = join(dir, mode === "pack" ? "backup.mp4" : "source.mp4");
    try {
      pack(mode === "pack" ? ["pack", "--video", video] : ["generate"], timing);
    } catch (error) {
      if (error.status !== 2) throw error;
      const { issues } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      if (!issues.length || !issues.every((issue) => /^(idle|work): loop seam jumps/.test(issue)))
        throw error;
      const cuts = JSON.parse(readFileSync(timing, "utf8"));
      for (const issue of issues) {
        const name = issue.split(":")[0];
        cuts.clips[name].seconds = name === "idle" ? [0.375, 0.875] : [0.875, 1.8];
      }
      const revised = join(dir, "cuts.json");
      writeFileSync(revised, JSON.stringify(cuts));
      pack(["pack", "--video", video], revised);
    }
    for (const key of CLIP_NAMES)
      copyFileSync(join(dir, "avatar-" + key + ".webp"), join(dir, key + ".webp"));
  } else throw Error("Use stills or animate.");
}
try {
  main();
} catch (e) {
  if (String(e.stderr ?? "").includes("Native renderer unavailable before generation")) {
    console.error("Grok Build unavailable before generation.");
    process.exit(75);
  }
  const message = /libwebpdemux|decode-animation\.c|WebP decoder/i.test(String(e.stderr ?? ""))
    ? "WebP decoder unavailable."
    : String(e.stderr ?? "").includes("Native video blocked by storage policy")
      ? "Grok Build requires private video storage. Your previous avatar is unchanged."
      : e.status === 2
        ? "The animation failed the visual checks. Your previous avatar is unchanged."
        : "Avatar rendering failed. Check the configured renderer and timing.";
  console.error(message);
  process.exitCode = 1;
}

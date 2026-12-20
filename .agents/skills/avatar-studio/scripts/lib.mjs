// Pure image and manifest helpers for avatar-pack.mjs. No I/O here, so tests can
// drive every rule with synthetic buffers.
import * as NodeZlib from "node:zlib";
const { deflateSync } = NodeZlib;

export const CLIP_NAMES = ["idle", "work", "found", "reply"];
export const STILL_NAMES = ["idle-still", "work-still"];

// BT.601 luma/chroma with chroma weighted up: deep navy and dark brown fur have
// similar luma but opposite chroma, and that is the distinction that matters.
const CHROMA_WEIGHT = 1.6;
function ycc(r, g, b) {
  return [
    0.299 * r + 0.587 * g + 0.114 * b,
    -0.1687 * r - 0.3313 * g + 0.5 * b,
    0.5 * r - 0.4187 * g - 0.0813 * b,
  ];
}

// Inlined because it runs once per pixel per frame.
export function colorDistance(r, g, b, bg) {
  const c = bg.ycc ?? ycc(bg.r, bg.g, bg.b);
  const dy = 0.299 * r + 0.587 * g + 0.114 * b - c[0];
  const dcb = (-0.1687 * r - 0.3313 * g + 0.5 * b - c[1]) * CHROMA_WEIGHT;
  const dcr = (0.5 * r - 0.4187 * g - 0.0813 * b - c[2]) * CHROMA_WEIGHT;
  return Math.sqrt(dy * dy + dcb * dcb + dcr * dcr);
}

export function makeBackground(r, g, b) {
  return { r, g, b, ycc: ycc(r, g, b) };
}

export function parseHexColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`Expected a #rrggbb color, got ${hex}`);
  const n = parseInt(m[1], 16);
  return makeBackground((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

// Collects the outer ring of an RGB frame into per-channel histograms so the
// background estimate can span every frame without holding them all.
export function createBorderSampler(ring = 3) {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const samples = [];
  return {
    add(rgb, w, h) {
      const take = (x, y) => {
        const i = (y * w + x) * 3;
        hist[0][rgb[i]]++;
        hist[1][rgb[i + 1]]++;
        hist[2][rgb[i + 2]]++;
        if (samples.length < 600_000 && (x + y) % 3 === 0)
          samples.push(rgb[i], rgb[i + 1], rgb[i + 2]);
      };
      for (let y = 0; y < h; y++) {
        if (y < ring || y >= h - ring) {
          for (let x = 0; x < w; x++) take(x, y);
        } else {
          for (let x = 0; x < ring; x++) take(x, y);
          for (let x = w - ring; x < w; x++) take(x, y);
        }
      }
    },
    result() {
      const median = (hh) => {
        let total = 0;
        for (const v of hh) total += v;
        let acc = 0;
        for (let i = 0; i < 256; i++) {
          acc += hh[i];
          if (acc * 2 >= total) return i;
        }
        return 0;
      };
      const bg = makeBackground(median(hist[0]), median(hist[1]), median(hist[2]));
      const d = [];
      for (let i = 0; i < samples.length; i += 3)
        d.push(colorDistance(samples[i], samples[i + 1], samples[i + 2], bg));
      d.sort((a, b) => a - b);
      const p = (q) => (d.length ? d[Math.min(d.length - 1, Math.floor(q * d.length))] : 0);
      return { bg, noiseP50: p(0.5), noiseP95: p(0.95) };
    },
  };
}

// Default thresholds: below `lo` is background, above `hi` is solid. `lo` sits
// just above the compression noise measured on the border.
// The cap keeps a figure that touches the border from inflating the estimate.
export function defaultThresholds(noiseP95) {
  const lo = Math.min(28, Math.max(14, Math.ceil(noiseP95 + 6)));
  return { lo, hi: lo + 36 };
}

// Flood from the border to keep dark interior features. Unmix the backdrop at soft edges.
export function keyFrame(rgb, w, h, { bg, lo, hi, holeArea = 0 }) {
  const n = w * h;
  const alpha = new Float32Array(n).fill(1);
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const span = hi - lo;
  const alphaAt = (k) => {
    const d = colorDistance(rgb[3 * k], rgb[3 * k + 1], rgb[3 * k + 2], bg);
    if (d >= hi) return 1;
    if (d <= lo) return 0;
    const t = (d - lo) / span;
    return t * t * (3 - 2 * t);
  };
  const visit = (k) => {
    if (seen[k]) return;
    seen[k] = 1;
    const a = alphaAt(k);
    if (a < 1) {
      alpha[k] = a;
      queue[tail++] = k;
    }
  };
  for (let x = 0; x < w; x++) {
    visit(x);
    visit((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    visit(y * w);
    visit(y * w + w - 1);
  }
  const spread = () => {
    while (head < tail) {
      const k = queue[head++];
      // Only keep spreading through pixels that are at least half background, so
      // the fill cannot creep along soft edges into the character's dark interior.
      if (alpha[k] > 0.5) continue;
      const x = k % w;
      if (x > 0) visit(k - 1);
      if (x < w - 1) visit(k + 1);
      if (k >= w) visit(k - w);
      if (k < n - w) visit(k + w);
    }
  };
  spread();
  // Optional: large enclosed pockets of pure backdrop (seen through a curl of
  // smoke or the gap under an arm) are also cleared. Pupils and shading are
  // never pure backdrop colour, and small pockets stay, so this is area-gated.
  if (holeArea > 0) {
    const label = new Uint8Array(n);
    const comp = new Int32Array(n);
    for (let s = 0; s < n; s++) {
      if (seen[s] || label[s] || alphaAt(s) > 0) continue;
      let size = 0;
      comp[size++] = s;
      label[s] = 1;
      for (let i = 0; i < size; i++) {
        const k = comp[i];
        const x = k % w;
        for (const j of [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k - w, k + w]) {
          if (j < 0 || j >= n || seen[j] || label[j]) continue;
          if (alphaAt(j) > 0) continue;
          label[j] = 1;
          comp[size++] = j;
        }
      }
      if (size < holeArea) continue;
      for (let i = 0; i < size; i++) {
        seen[comp[i]] = 1;
        alpha[comp[i]] = 0;
        queue[tail++] = comp[i];
      }
    }
    spread();
  }

  const out = new Uint8Array(n * 4);
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  let coverage = 0;
  for (let k = 0; k < n; k++) {
    const a = alpha[k];
    let r = rgb[3 * k];
    let g = rgb[3 * k + 1];
    let b = rgb[3 * k + 2];
    if (a <= 0) {
      r = g = b = 0;
    } else if (a < 1) {
      r = clamp255((r - (1 - a) * bg.r) / a);
      g = clamp255((g - (1 - a) * bg.g) / a);
      b = clamp255((b - (1 - a) * bg.b) / a);
    }
    const o = 4 * k;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = Math.round(a * 255);
    coverage += a;
    if (a > 0.03) {
      const x = k % w;
      const y = (k - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { rgba: out, bbox: x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1], coverage: coverage / n };
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

// Area-average resample of a square crop (which may extend past the frame) in
// premultiplied alpha, so transparent pixels never bleed colour into edges.
export function cropResize(rgba, w, h, crop, size) {
  const { x, y, side } = crop;
  const scale = side / size;
  const weights = (start, limit) => {
    const list = [];
    for (let o = 0; o < size; o++) {
      const a = start + o * scale;
      const b = a + scale;
      const taps = [];
      for (let s = Math.floor(a); s < Math.ceil(b); s++) {
        const cover = Math.min(b, s + 1) - Math.max(a, s);
        if (cover > 0 && s >= 0 && s < limit) taps.push(s, cover / scale);
      }
      list.push(taps);
    }
    return list;
  };
  const wx = weights(x, w);
  const wy = weights(y, h);
  const tmp = new Float32Array(size * h * 4);
  for (let row = 0; row < h; row++) {
    for (let o = 0; o < size; o++) {
      const taps = wx[o];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let t = 0; t < taps.length; t += 2) {
        const i = (row * w + taps[t]) * 4;
        const f = taps[t + 1] * rgba[i + 3];
        r += rgba[i] * f;
        g += rgba[i + 1] * f;
        b += rgba[i + 2] * f;
        a += f;
      }
      const j = (row * size + o) * 4;
      tmp[j] = r;
      tmp[j + 1] = g;
      tmp[j + 2] = b;
      tmp[j + 3] = a;
    }
  }
  const out = new Uint8Array(size * size * 4);
  for (let oy = 0; oy < size; oy++) {
    const taps = wy[oy];
    for (let o = 0; o < size; o++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let t = 0; t < taps.length; t += 2) {
        const i = (taps[t] * size + o) * 4;
        const f = taps[t + 1];
        r += tmp[i] * f;
        g += tmp[i + 1] * f;
        b += tmp[i + 2] * f;
        a += tmp[i + 3] * f;
      }
      const j = (oy * size + o) * 4;
      if (a > 0) {
        out[j] = clamp255(r / a);
        out[j + 1] = clamp255(g / a);
        out[j + 2] = clamp255(b / a);
      }
      out[j + 3] = clamp255(a);
    }
  }
  return out;
}

/** One square crop shared by every clip, so swapping clips never moves the character. */
export function chooseCrop(framing, w, h, bboxes, padding = 0.06) {
  if (framing === "full") return { x: 0, y: 0, side: Math.min(w, h) };
  const boxes = bboxes.filter(Boolean);
  if (!boxes.length) throw new Error("No foreground found in the selected frames");
  const x0 = Math.min(...boxes.map((b) => b[0]));
  const y0 = Math.min(...boxes.map((b) => b[1]));
  const x1 = Math.max(...boxes.map((b) => b[2]));
  const y1 = Math.max(...boxes.map((b) => b[3]));
  const side = Math.ceil(Math.max(x1 - x0, y1 - y0) * (1 + 2 * padding));
  return {
    x: Math.round((x0 + x1) / 2 - side / 2),
    y: Math.round((y0 + y1) / 2 - side / 2),
    side,
  };
}

/** Validates the timing manifest and expands it to sample indices and per-frame delays. */
export function planClips(timing, { duration, frameCount }) {
  const fps = timing.sampleFps ?? 16;
  if (!(fps > 0 && fps <= 60)) throw new Error("timing.sampleFps must be between 0 and 60");
  const clamp = (i) => Math.max(0, Math.min(frameCount - 1, i));
  const index = (seconds, label) => {
    if (typeof seconds !== "number" || seconds < 0 || seconds > duration + 1e-6)
      throw new Error(`${label}: ${seconds}s is outside the ${duration.toFixed(2)}s video`);
    return clamp(Math.round(seconds * fps));
  };
  const clips = {};
  for (const name of CLIP_NAMES) {
    const spec = timing.clips?.[name];
    if (!spec) throw new Error(`timing.clips.${name} is required`);
    const [s, e] = spec.seconds ?? [];
    const a = index(s, `clips.${name}.seconds[0]`);
    const b = index(e, `clips.${name}.seconds[1]`);
    if (b - a < 1) throw new Error(`clips.${name} needs at least two frames`);
    const forward = Array.from({ length: b - a + 1 }, (_, i) => a + i);
    const playback = spec.playback ?? "forward";
    if (playback !== "forward" && playback !== "pingpong")
      throw new Error(`clips.${name}.playback must be forward or pingpong`);
    const frames =
      playback === "pingpong" ? [...forward, ...forward.slice(1, -1).reverse()] : forward;
    const loop = spec.loop ?? (name === "idle" || name === "work");
    clips[name] = { frames, playback, loop, delays: frameDelays(frames.length, fps, spec) };
  }
  const stills = {};
  for (const name of STILL_NAMES) {
    const t = timing.stills?.[name];
    if (t === undefined) throw new Error(`timing.stills.${name} is required`);
    stills[name] = index(t, `stills.${name}`);
  }
  return { fps, clips, stills };
}

// Integer millisecond delays whose running total tracks the true frame clock,
// so long clips do not drift from the source timing.
export function frameDelays(count, fps, { holdFirstMs, holdLastMs } = {}) {
  const delays = [];
  let prev = 0;
  for (let i = 1; i <= count; i++) {
    const t = Math.round((i * 1000) / fps);
    delays.push(t - prev);
    prev = t;
  }
  if (holdFirstMs) delays[0] = Math.max(delays[0], holdFirstMs);
  if (holdLastMs) delays[count - 1] = Math.max(delays[count - 1], holdLastMs);
  return delays;
}

/** Reads loop count, canvas, and per-frame durations straight from the RIFF container. */
export function parseWebp(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP")
    throw new Error("Not a WebP file");
  const info = { animated: false, alpha: false, width: 0, height: 0, loopCount: null, frames: [] };
  let p = 12;
  while (p + 8 <= buf.length) {
    const tag = buf.toString("ascii", p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    const body = p + 8;
    if (tag === "VP8X") {
      const flags = buf[body];
      info.alpha = Boolean(flags & 0x10);
      info.animated = Boolean(flags & 0x02);
      info.width = 1 + buf.readUIntLE(body + 4, 3);
      info.height = 1 + buf.readUIntLE(body + 7, 3);
    } else if (tag === "ANIM") {
      info.loopCount = buf.readUInt16LE(body + 4);
    } else if (tag === "ANMF") {
      info.frames.push({ durationMs: buf.readUIntLE(body + 12, 3) });
    } else if (tag === "VP8L" && !info.width) {
      const bits = buf.readUInt32LE(body + 1);
      info.width = 1 + (bits & 0x3fff);
      info.height = 1 + ((bits >> 14) & 0x3fff);
      info.alpha = Boolean((bits >> 28) & 1);
    } else if (tag === "VP8 " && !info.width) {
      info.width = buf.readUInt16LE(body + 6) & 0x3fff;
      info.height = buf.readUInt16LE(body + 8) & 0x3fff;
    }
    p = body + size + (size & 1);
  }
  if (!info.animated) info.frames = [{ durationMs: 0 }];
  return info;
}

/**
 * Pixel checks on decoded RGBA frames: the backdrop is gone (border fully
 * transparent, real alpha in use) and nothing pops. A pop is a frame whose
 * coverage or brightness jumps away from both neighbours, or a loop whose
 * wrap-around step is far larger than its ordinary steps.
 */
export function analyzeFrames(frames, size, { loop }) {
  const stats = frames.map((f) => frameStats(f, size));
  const issues = [];
  const border = Math.max(...stats.map((s) => s.borderMaxAlpha));
  if (border > 8) issues.push(`border alpha reaches ${border}; backdrop is not fully removed`);
  const minTransparent = Math.min(...stats.map((s) => s.transparent));
  if (minTransparent < 0.05)
    issues.push(`only ${(minTransparent * 100).toFixed(1)}% transparent pixels in some frame`);
  if (Math.min(...stats.map((s) => s.coverage)) < 0.01) issues.push("a frame is empty");
  const order = loop ? [...stats, stats[0]] : stats;
  const steps = [];
  for (let i = 1; i < order.length; i++)
    steps.push(frameDiff(i === stats.length ? frames[0] : frames[i], frames[i - 1]));
  const n = stats.length;
  for (let i = 0; i < n; i++) {
    const hasPrev = loop || i > 0;
    const hasNext = loop || i < n - 1;
    if (!hasPrev || !hasNext || n < 3) continue;
    const prev = stats[(i - 1 + n) % n];
    const next = stats[(i + 1) % n];
    const cur = stats[i];
    const lumaJump = Math.min(Math.abs(cur.luma - prev.luma), Math.abs(cur.luma - next.luma));
    const sameSide = Math.sign(cur.luma - prev.luma) === Math.sign(cur.luma - next.luma);
    if (sameSide && lumaJump > 10)
      issues.push(`frame ${i + 1} flashes (brightness jump ${lumaJump.toFixed(1)})`);
    const covJump = Math.min(
      Math.abs(cur.coverage - prev.coverage),
      Math.abs(cur.coverage - next.coverage),
    );
    if (covJump > Math.max(0.015, 0.12 * cur.coverage))
      issues.push(`frame ${i + 1} silhouette pops (coverage jump ${(covJump * 100).toFixed(1)}%)`);
  }
  let seam = null;
  if (loop && steps.length > 2) {
    const inner = steps.slice(0, -1).sort((a, b) => a - b);
    const median = inner[Math.floor(inner.length / 2)];
    seam = { wrapDiff: round2(steps.at(-1)), medianStepDiff: round2(median) };
    if (steps.at(-1) > Math.max(3, 3 * median))
      issues.push(`loop seam jumps (${seam.wrapDiff} vs typical ${seam.medianStepDiff})`);
  }
  return {
    issues,
    seam,
    minTransparentFraction: round3(minTransparent),
    maxCoverage: round3(Math.max(...stats.map((s) => s.coverage))),
    borderMaxAlpha: border,
  };
}

function frameStats(f, size) {
  let transparent = 0;
  let coverage = 0;
  let lumaSum = 0;
  let borderMaxAlpha = 0;
  for (let k = 0, n = size * size; k < n; k++) {
    const a = f[4 * k + 3];
    if (a === 0) transparent++;
    coverage += a / 255;
    lumaSum += ((0.299 * f[4 * k] + 0.587 * f[4 * k + 1] + 0.114 * f[4 * k + 2]) * a) / 255;
    const x = k % size;
    const y = (k - x) / size;
    if ((x === 0 || y === 0 || x === size - 1 || y === size - 1) && a > borderMaxAlpha)
      borderMaxAlpha = a;
  }
  const n = size * size;
  return {
    transparent: transparent / n,
    coverage: coverage / n,
    luma: coverage ? lumaSum / coverage : 0,
    borderMaxAlpha,
  };
}

// Mean absolute difference of premultiplied RGBA, 0-255 scale.
export function frameDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    const fa = a[i + 3] / 255;
    const fb = b[i + 3] / 255;
    sum +=
      Math.abs(a[i] * fa - b[i] * fb) +
      Math.abs(a[i + 1] * fa - b[i + 1] * fb) +
      Math.abs(a[i + 2] * fa - b[i + 2] * fb) +
      Math.abs(a[i + 3] - b[i + 3]);
  }
  return sum / a.length;
}

/** How closely the animation's frame overlays the chosen still: silhouette IoU and colour drift. */
export function compareToReference(ref, frame, size) {
  let inter = 0;
  let union = 0;
  let colour = 0;
  let both = 0;
  for (let k = 0; k < size * size; k++) {
    const a = ref[4 * k + 3] > 127;
    const b = frame[4 * k + 3] > 127;
    if (a || b) union++;
    if (a && b) {
      inter++;
      both++;
      colour +=
        (Math.abs(ref[4 * k] - frame[4 * k]) +
          Math.abs(ref[4 * k + 1] - frame[4 * k + 1]) +
          Math.abs(ref[4 * k + 2] - frame[4 * k + 2])) /
        3;
    }
  }
  return {
    silhouetteIoU: round3(union ? inter / union : 0),
    meanColourDiff: round2(both ? colour / both : 255),
  };
}

const round2 = (v) => Math.round(v * 100) / 100;
const round3 = (v) => Math.round(v * 1000) / 1000;

// Minimal RGBA PNG writer (filter 0) so the script needs no image library.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
export function encodePng(rgba, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++)
    Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

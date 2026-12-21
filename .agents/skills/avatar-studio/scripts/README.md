# avatar-pack

Offline helper for the avatar-studio skill. It takes one generated performance video of the chosen square tile and writes Ultra's cached avatar set: transparent animated WebP clips `idle`, `work`, `found`, `reply`, plus still WebPs `idle-still` and `work-still`, with a verified `manifest.json`.

Requires Node 20+, `ffmpeg`/`ffprobe`, and libwebp's `img2webp` and `cwebp` on `PATH`. When FFmpeg cannot decode animated WebP, verification uses the libwebp compositor. This fallback needs a C compiler, pkg-config and libwebpdemux development files (included in Homebrew’s webp formula). No npm packages, no network.

```sh
S=avatar-studio/scripts/avatar-pack.mjs

# Cut a square 2x2 preview sheet into <stem>-1..4.png (TL, TR, BL, BR)
node $S split sheet.png --out tiles/

# Pack an existing video
node $S pack --video performance.mp4 --timing timing.json --reference tiles/sheet-2.png \
  --name lighthouse --out pack/

# Or call a local image-to-video executable first, then pack
node $S generate --reference tiles/sheet-2.png --request prompt.txt --timing timing.json --out pack/ \
  --generator '["/path/to/i2v","--image","{reference}","--prompt-file","{request}","-o","{output}"]'

# Re-check an output folder
node $S verify pack/

# Tests
node --test avatar-studio/scripts/
```

`generate` runs the argv directly, without a shell. Placeholders are `{reference}`, `{request}` (the prompt file path), `{requestText}` and `{output}`. With no placeholders, the three paths are appended in that order. `AVATAR_I2V_ARGV` can hold the same JSON array. The video is written to `<out>/source.mp4`, or to `--video`. Reuse requires a matching generation receipt for the source image, prompt, command and video. Choose a new directory for revisions or pass `--force` to regenerate.

## Timing manifest

Seconds refer to the source video. Frames are sampled at `sampleFps`. See `timing.example.json`, which matches the CapyTrial prompt.

```json
{
  "sampleFps": 16,
  "clips": {
    "idle": { "seconds": [0, 0.5], "playback": "pingpong", "loop": true, "holdFirstMs": 1800 },
    "work": { "seconds": [0.75, 2.25], "playback": "pingpong" },
    "found": { "seconds": [2.25, 3.375], "loop": false },
    "reply": { "seconds": [3.375, 5.625], "loop": false, "holdLastMs": 900 }
  },
  "stills": { "idle-still": 0, "work-still": 1.75 }
}
```

`loop` defaults to true for idle and work, and false (play once) for found and reply. `pingpong` plays forward then back, so the loop has no seam.

## What it does

- **Keying.** It measures the backdrop colour and noise from the frame border across all frames, then flood-fills from the edges. Only backdrop _connected to the edge_ becomes transparent, so dark pupils, nostrils and shadows inside the character stay opaque. Soft edges have the navy unmixed to avoid a fringe. Enclosed pockets of pure backdrop larger than `--holes` (default 0.2% of the frame), such as a gap under an arm, are cleared too. Use `--holes 0` to keep every pocket.
- **Framing.** By default it keeps the tile's framing (`--framing full`). `--framing tight` crops to the union of every used frame. Either way, all clips share one crop, so switching clips never moves the character.
- **Caching.** Keyed frames are cached under `<out>/.cache/<hash of video + keying params>`. If the manifest's `inputKey` matches the video, timing and options, a rerun exits immediately. Only the final six WebPs and `manifest.json` are meant to ship.
- **Verification**, written to the manifest and printed:
  - measured bytes, size, frame count, total duration, frame delays and loop count, read from the RIFF container;
  - the decoded frame count matches the container;
  - alpha is present, the border is fully clear, and at least 5% of pixels are transparent;
  - flash and pop detection: a frame whose brightness or silhouette jumps away from both neighbours;
  - for loops, a check that the wrap-around step is not far larger than the typical step.
- **Reference check** (`--reference`). It keys the chosen tile the same way and compares it with `idle-still`. A silhouette IoU below 0.92, or a mean colour drift above 20, is reported as an issue. This catches a video that redrew the character or reframed it.

Exit codes: 0 means verified; 2 means outputs were written but have issues (listed in `manifest.issues`); 1 means a usage or tool error.

## Limitations

- Keying is by colour against a near-uniform backdrop, which is navy in practice. Gradients, vignettes or a figure that fills the border will defeat the measurement. Pass `--bg` and `--tolerance` to override.
- Translucent effects such as smoke or steam are keyed by colour distance, not true transparency. Faint wisps vanish, and denser smoke stays as an opaque dark grey that looks heavy on light backgrounds.
- Flash, seam and drift checks are heuristics on global brightness, coverage and silhouette. They do not judge acting quality or anatomy, so watch the clips once.
- The tool does not invent motion. With no video and no local generator, there is nothing to pack.

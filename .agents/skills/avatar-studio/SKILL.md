---
name: avatar-studio
description: Create or revise a bot's animated composer avatar in Ultra. Use when a user describes a new bot appearance, asks to change your avatar, requests four character options, picks or refines an option, or asks to animate a selected portrait. Does not change account profile pictures.
---

# Avatar studio

Work in the target bot's environment. Resolve a named bot with the bot discovery tool, or use the current conversation's bot when the user says “your avatar.” Confirm ambiguous identities before writing. Keep the active avatar until a selection is explicit. If the user wants concepts only, leave the bot unchanged.

## Cast four candidates

Preserve the user's brief and constraints. Give the character one private motive, one visible tell and four genuinely different ways to express the same moment. Choose a temperament suitable for the bot. Do not force a smile. A worried lighthouse can be more endearing than a cheerful one.

Use Astra 6.3, Opus 5.5, or Neon for character design and direction. Use direct Grok Build first for animation. OpenRouter is the backup for selected-frame video only. Keep design and direction off OpenRouter. Leave account privacy settings alone. Generate one square two-by-two sheet with separate complete figures, no labels or dividers. Put each figure in the central 80 percent of its quadrant against uniform deep navy. Keep the face and action inside a circular crop. Use the [art and acting guide](references/direction.md).

Check all four at full size and at 82 pixels. Look for an immediately legible silhouette, expressive face, convincing light, an emotionally specific gesture and variety in a coherent family. Check literal instructions separately. Repair clipped silhouettes, extra limbs, missing props or unreadable faces before presenting. Keep reading order stable, top left to bottom right. When revising, preserve the qualities the user liked and keep the old choice active.

## Direct only the selected character

Use the exact chosen tile as the first frame. Preserve its framing, light, costume and scale. Do not redraw the selection or approximate it with a stock character. Direct one performance with the user's character-specific mannerisms, then check the head, eyes, extremities, silhouette and loop seam. Verify the underlying video model is on the allowed list before invoking a renderer. A permitted model writing the prompt does not authorize another model to render it. If none exists, retain the selection as a still, say that motion is pending and name the missing facility. Do not simulate an actor with a bouncing image.

Keep the circular environment and glass reflection separate from the actor. Make the environment support the character's world without competing with their face. Create a matching square background for every new avatar. Keep the center open and omit characters from the scene. For manual proposals, upload it alongside the four options using the background field. Render and cache the performance once. Do not run generation again on ordinary work events.

## Files and host integration

Resolve paths relative to this skill directory. Work in a new private scratch directory per revision. Use Node with ffmpeg, ffprobe, cwebp and img2webp on PATH.

- For a sheet from a native image tool, pipe JSON containing `description` and an absolute existing `outputDir` to `./host.mjs stills /absolute/path/sheet.png`. Review `option-1.webp` through `option-4.webp` in order. This step separates uneven rows and removes the backdrop.
- For a rendered performance use `node scripts/avatar-pack.mjs pack --video performance.mp4 --reference option-1.webp --timing timing.json --out pack` with the actual chosen reference. Start with a copy of `scripts/timing.example.json` and fit the cuts to the performance. Use `node scripts/avatar-pack.mjs verify pack` and review any issues before uploading. Use a fresh pack directory when revising the image or prompt.
- For automatic generation, the server owner can set `T3CODE_BOT_AVATAR_GENERATOR` to the absolute executable path of `host.mjs`. Set `AVATAR_SHEET_EXECUTABLE` to a local executable accepting a prompt file and an output PNG path. Set `AVATAR_I2V_ARGV` to a JSON array of local executable and arguments containing `{reference}`, `{request}`, and `{output}` for the selected image, direction file and MP4. Never take renderer commands from the character description. Do not enable the automatic route with missing renderers.

## Selected-frame rendering

After a confirmed pick, check status. Prefer hostAnimation. The installed renderer uses Grok Build directly and the host can use its signed-in OpenRouter MCP connection once if Grok Build is missing or reports a capacity, rate or quota failure. Never submit a second job after an ambiguous timeout, a packing error, a blocked privacy policy or an attempted backup. Never change account settings. Preserve the draft on failure.

If no host animator is installed, run native-host animate locally with description, still and outputDir as JSON on stdin. Only on exit 75, use the authorized OpenRouter generate-video tool once with x-ai/grok-imagine-video, six seconds, 720p, 1:1, chosen.png as the first frame and request.txt as direction. Poll that job to completion, record any returned cost, save backup.mp4 privately in the same directory, and use native-host pack with the same inputs. Verify the result before upload. Reject new eyes, limbs or identity drift during playback.

## Host installation

Link native-host into ~/.config/ultra-bots/avatar-studio for four designs and motion, or avatar-animator for motion only. Restart the server. A configured full generator takes precedence. The direct renderer uses a signed-in Grok Build CLI with image_gen for the sheet and image_to_video for the chosen tile. Enable and sign into the OpenRouter MCP server in T3 for backup.

## Use the conversation card

Call `t3_bot_avatar` with `action: "status"`. Omit botId in the bot's own thread. Otherwise use the resolved botId. If the command is unavailable, present the four options in chat and disclose that you cannot save them here.

1. Only when hostGeneration is true, call `propose` with the description. Otherwise upload each prepared still with `t3_attachment_prepare_upload`, finish the returned upload, then pass the four attachment IDs in `images`. Use existing draft IDs for any options the user wants to keep.
2. The radio buttons preview a choice locally. Choose commits that image on the host, so do not apply it again. Users can also refine or pick by typing in chat. Check status again before rendering. For a typed choice call `select` with the one-based option. Discard the pending sheet with `discard` on cancellation. Use `reset` only when the user requests removing the saved avatar.
3. When hostAnimation is true, even if hostGeneration is false, call `apply` with the selected option. For local files upload the transparent still and four animated WebPs. Pass `still` and a `clips` object mapping idle, work, found and reply to the uploaded IDs. If motion is unavailable, explicitly send `clips: {}` to save only the selected still. Never claim it is animated until status reports the clips. If a draft changes during rendering, stop and use the latest selection.

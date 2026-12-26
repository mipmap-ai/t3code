import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Base64 from "effect/encoding/Base64";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

// Re-encoding alone can carry EXIF, GPS, ICC and comments through to the phone.
export function jpegPreview(bytes: Uint8Array): string | undefined {
  if (bytes[0] !== 255 || bytes[1] !== 216) return;
  const parts = [bytes.subarray(0, 2)];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 255) {
    const marker = view.getUint8(offset + 1);
    const size = view.getUint16(offset + 2);
    const end = offset + 2 + size;
    if (size < 2 || end > bytes.length) return;
    if (marker === 218) {
      // Only accept a single baseline scan with an explicit end marker.
      for (let i = end; i + 1 < bytes.length; i++) {
        if (bytes[i] !== 255) continue;
        const code = view.getUint8(++i);
        if (code === 0 || (code >= 208 && code <= 215)) continue;
        if (code !== 217) return;
        parts.push(bytes.subarray(offset, i + 1));
        const length = parts.reduce((sum, part) => sum + part.length, 0);
        if (length > 1350) return;
        const clean = new Uint8Array(length);
        let index = 0;
        for (const part of parts) {
          clean.set(part, index);
          index += part.length;
        }
        const dimensions = readImageDimensions(clean);
        if (!dimensions || Math.max(dimensions.width, dimensions.height) > 112) return;
        return Base64.encode(clean);
      }
      return;
    }
    if (marker !== 254 && (marker < 224 || marker > 239)) {
      parts.push(bytes.subarray(offset, end));
    }
    offset = end;
  }
  return;
}

export const thumbnail = (attachmentsDir: string, threadId: ThreadId, attachment: ChatAttachment) =>
  Effect.scoped(
    Effect.gen(function* () {
      const owner = parseThreadSegmentFromAttachmentId(attachment.id);
      if (
        (yield* HostProcess.Platform) !== "darwin" ||
        attachment.type !== "image" ||
        !["image/png", "image/jpeg", "image/webp"].includes(attachment.mimeType) ||
        owner === null ||
        owner !== toSafeThreadAttachmentSegment(threadId)
      )
        return;
      const source = resolveAttachmentPath({ attachmentsDir, attachment });
      if (!source) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const before = yield* fs.lstat(source);
      if (
        before.type !== "File" ||
        Number(before.size) === 0 ||
        Number(before.size) > 8 * 1024 * 1024
      )
        return;
      const file = yield* fs.open(source);
      const stat = yield* file.stat;
      if (
        stat.type !== "File" ||
        stat.dev !== before.dev ||
        Option.isNone(stat.ino) ||
        stat.ino.value !== Option.getOrUndefined(before.ino) ||
        stat.size !== before.size
      )
        return;
      const bytes = yield* file.readAlloc(Number(stat.size));
      if (Option.isNone(bytes) || bytes.value.length !== Number(stat.size)) return;
      const dimensions = readImageDimensions(bytes.value);
      if (!dimensions || dimensions.width * dimensions.height > 16_000_000) return;
      const dir = yield* fs.makeTempDirectoryScoped();
      const input = path.join(dir, "source" + path.extname(source));
      const output = path.join(dir, "thumbnail.jpg");
      yield* fs.writeFile(input, bytes.value, { mode: 0o600 });
      for (const size of ["112", "56", "32"]) {
        const exit = yield* spawner.exitCode(
          ChildProcess.make(
            "/usr/bin/sips",
            [
              "-Z",
              size,
              "-s",
              "format",
              "jpeg",
              "-s",
              "formatOptions",
              "40",
              input,
              "--out",
              output,
            ],
            { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
          ),
        );
        if (exit !== 0) return;
        const preview = jpegPreview(yield* fs.readFile(output));
        if (preview) return preview;
      }
      return;
    }),
  ).pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => undefined),
  );

import type { PickMediaKind } from "@t3tools/contracts/picks";
import { useGT } from "gt-react";
import { type CSSProperties, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";

/** An option's media once it can show: its natural size, video element, or decoded UTF-8 text. */
export type PickMediaReady =
  | {
      readonly _tag: "Loaded";
      readonly width: number;
      readonly height: number;
      readonly video: HTMLVideoElement | null;
      readonly text?: string | undefined;
    }
  | { readonly _tag: "Failed" };

export interface PickMediaElementProps {
  /** The media's URL, or null when it couldn't be resolved. */
  readonly url: string | null;
  readonly kind: PickMediaKind;
  readonly label: string;
  /** `fit` shows media at its own size, scaled down to the stage and never up; `exact` fills it. */
  readonly fit: "fit" | "exact";
  readonly pixelated: boolean;
  /** At default size, the longest side every option is drawn at, so options match; null till known. */
  readonly longSide: number | null;
  readonly onReady: (ready: PickMediaReady) => void;
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeFetchedText(buffer: ArrayBuffer): string | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.includes(0)) return null;
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * One option's picture, clip, or attachment-backed UTF-8 text. Videos have no controls and never
 * autoplay: the picker starts every clip of a question together once all can play.
 */
export function PickMediaElement({
  url,
  kind,
  label,
  fit,
  pixelated,
  longSide,
  onReady,
}: PickMediaElementProps) {
  const gt = useGT();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const fail = useStableCallback(() => {
    setFailedUrl(url);
    onReady({ _tag: "Failed" });
  });
  // Reported from the ref so a URL that never resolved still counts as ready, once.
  const reportUnresolved = useStableCallback((node: HTMLParagraphElement | null) => {
    if (node !== null && url === null) onReady({ _tag: "Failed" });
  });
  const fetchTextOnMount = useStableCallback((node: HTMLSpanElement | null) => {
    if (node === null || url === null) return undefined;
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const decoded = decodeFetchedText(await response.arrayBuffer());
        if (decoded === null) throw new Error("Invalid UTF-8 text");
        if (controller.signal.aborted) return;
        onReady({ _tag: "Loaded", width: 0, height: 0, video: null, text: decoded });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        fail();
      });
    return () => {
      controller.abort();
    };
  });
  if (url === null || failedUrl === url) {
    return (
      <p ref={reportUnresolved} className="p-2 text-center text-xs text-white/70">
        {gt`Couldn't load this option`}
      </p>
    );
  }
  if (kind === "text") {
    return <span key={url} ref={fetchTextOnMount} hidden />;
  }
  const style: CSSProperties = {
    ...(pixelated ? { imageRendering: "pixelated" } : {}),
    ...(fit === "fit" && longSide !== null ? { maxWidth: longSide, maxHeight: longSide } : {}),
  };
  const className =
    fit === "exact" ? "size-full object-contain" : "max-h-full max-w-full object-scale-down";
  return kind === "video" ? (
    <video
      src={url}
      aria-label={label}
      muted
      playsInline
      loop
      preload="auto"
      disablePictureInPicture
      onCanPlay={(event) =>
        onReady({
          _tag: "Loaded",
          width: event.currentTarget.videoWidth,
          height: event.currentTarget.videoHeight,
          video: event.currentTarget,
        })
      }
      onError={fail}
      className={cn("pointer-events-none visible", className)}
      style={style}
    />
  ) : (
    <img
      src={url}
      alt={label}
      draggable={false}
      onLoad={(event) =>
        onReady({
          _tag: "Loaded",
          width: event.currentTarget.naturalWidth,
          height: event.currentTarget.naturalHeight,
          video: null,
        })
      }
      onError={fail}
      className={cn("pointer-events-none", className)}
      style={style}
    />
  );
}

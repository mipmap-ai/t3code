import { memo, useEffect, useId, useRef } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { ComposerControl } from "../ComposerControl";
import {
  BANDS,
  CROSSFADE_SEC,
  MusicAudioSim,
  cubicEaseInOut,
  renderVisualizerMode,
} from "./musicVisualizerEngine";
import {
  MUSIC_VISUALIZER_MODE_LABELS,
  type MusicNowPlaying,
  type MusicVisualizerMode,
} from "./musicVisualizerTypes";
import { useMusicFftStream } from "./useMusicFftStream";
import { useMusicMicStream } from "./useMusicMicStream";

const silentBands = new Float32Array(BANDS);

export interface ComposerMusicVisualizerBackgroundProps {
  readonly mode: MusicVisualizerMode;
  readonly nowPlaying: MusicNowPlaying;
  readonly isDark: boolean;
  readonly surfaceRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * Full-bleed Canvas 2D visualizer + upper-text protective scrim mounted inside the composer
 * surface. Measures the prompt body dynamically so multi-line prompts stay crisp, crossfades
 * smoothly (including interrupted rapid clicks and resizes), drives live FFT or voice-gated
 * microphone input, and sleeps rAF when idle.
 */
export const ComposerMusicVisualizerBackground = memo(function ComposerMusicVisualizerBackground({
  mode,
  nowPlaying,
  isDark,
  surfaceRef,
}: ComposerMusicVisualizerBackgroundProps) {
  const filterId = useId().replaceAll(":", "");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wakeRef = useRef<() => void>(() => {});
  const isMicMode = mode === "mic";
  const liveFftRef = useMusicFftStream(mode !== "off" && !isMicMode, () => {
    wakeRef.current();
  });
  const liveMicRef = useMusicMicStream(isMicMode, () => {
    wakeRef.current();
  });

  const stateRef = useRef({
    mode,
    prevMode: mode,
    transitionT: 1,
    useSnapshotFade: false,
    isDark,
    nowPlaying,
    reducedMotion:
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
        : false,
    width: 320,
    height: 120,
    dpr: 1,
    safeTop: 48,
    sim: new MusicAudioSim(),
    lastNow: 0,
    rafId: null as number | null,
    offscreen: null as HTMLCanvasElement | null,
    fadeFromCanvas: null as HTMLCanvasElement | null,
    wake: () => {},
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative Canvas 2D renderer props and starts an interruptible 320ms crossfade
  useEffect(() => {
    const st = stateRef.current;
    st.isDark = isDark;
    st.nowPlaying = nowPlaying;

    if (st.mode !== mode) {
      const canvas = canvasRef.current;
      if (
        !st.reducedMotion &&
        st.transitionT < 1 &&
        canvas &&
        canvas.width > 0 &&
        canvas.height > 0
      ) {
        if (!st.fadeFromCanvas) {
          st.fadeFromCanvas = document.createElement("canvas");
        }
        if (
          st.fadeFromCanvas.width !== canvas.width ||
          st.fadeFromCanvas.height !== canvas.height
        ) {
          st.fadeFromCanvas.width = canvas.width;
          st.fadeFromCanvas.height = canvas.height;
        }
        const fctx = st.fadeFromCanvas.getContext("2d");
        if (fctx) {
          fctx.setTransform(1, 0, 0, 1, 0, 0);
          fctx.clearRect(0, 0, canvas.width, canvas.height);
          fctx.drawImage(canvas, 0, 0);
          st.useSnapshotFade = true;
        }
      } else {
        st.useSnapshotFade = false;
      }

      st.prevMode = st.mode;
      st.mode = mode;
      st.transitionT = st.reducedMotion ? 1 : 0;
    }

    st.wake();
  }, [mode, isDark, nowPlaying]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives imperative Canvas 2D rAF loop, ResizeObserver, visibilitychange, and reduced-motion listeners until unmount
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const st = stateRef.current;

    const surfaceNode = surfaceRef.current;
    let glassKey = "";
    const measureSafeTop = () => {
      const surface = surfaceRef.current ?? canvas.parentElement;
      if (!surface) return;
      const body = surface.querySelector<HTMLElement>('[data-chat-composer-body="true"]');
      const nextSafe = body
        ? Math.max(36, Math.min(st.height - 44, body.offsetTop + body.offsetHeight))
        : Math.max(36, Math.min(st.height - 44, Math.round(st.height * 0.48)));
      st.safeTop = nextSafe;
    };

    const drawFrame = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const { width: w, height: h, dpr, safeTop } = st;
      if (w <= 0 || h <= 0) return;

      const musical = st.mode !== "mic" && st.mode !== "off";
      const hue = musical && st.nowPlaying.playing ? st.nowPlaying.artworkHue : undefined;
      const base =
        st.mode === "waves"
          ? st.isDark
            ? 345
            : 338
          : st.mode === "aura"
            ? st.isDark
              ? 265
              : 195
            : st.mode === "spectrum" && !st.isDark
              ? 247
              : 220;
      const shift = hue === undefined ? 0 : ((hue - base + 540) % 360) - 180;
      const rotation = st.isDark || st.mode === "matrix" ? shift : shift * 0.32;
      canvas.style.filter = rotation === 0 ? "none" : `hue-rotate(${rotation}deg)`;
      const kick = musical && !st.reducedMotion ? st.sim.drop : 0;
      const pulse = Math.round(12 * Math.min(1, st.sim.beatPulse * 0.65 + kick * 0.7)) / 12;
      const key = [st.mode, pulse, hue, st.isDark].join("/");
      if (surfaceNode && key !== glassKey) {
        glassKey = key;
        if (st.mode === "off") {
          surfaceNode.style.removeProperty("--viz-glass");
          surfaceNode.style.removeProperty("--viz-rim");
        } else {
          surfaceNode.style.setProperty(
            "--viz-glass",
            `url("#${filterId}") blur(${4 + 3 * pulse}px) saturate(${1.35 + pulse})`,
          );
          surfaceNode.style.setProperty(
            "--viz-rim",
            `inset 0 1px 0 rgb(255 255 255 / ${0.24 + pulse * 0.38}), inset 0 -2px ${4 + 8 * pulse}px hsl(${hue ?? base} 98% 66% / ${0.16 + 0.4 * pulse})`,
          );
        }
      }
      const zoomKick = st.mode === "aura" ? 0 : kick;
      const zoom = 1 + 0.078 * zoomKick;
      ctx.setTransform(
        dpr * zoom,
        0,
        0,
        dpr * (1 + 0.038 * zoomKick),
        w * dpr * (1 - zoom) * 0.57,
        -h * dpr * 0.019 * zoomKick,
      );
      ctx.clearRect(0, 0, w, h);

      if (st.transitionT >= 1 || (st.prevMode === st.mode && !st.useSnapshotFade)) {
        renderVisualizerMode(st.mode, {
          ctx,
          width: w,
          height: h,
          safeTop,
          isDark: st.isDark,
          sim: st.sim,
        });
        return;
      }

      const ease = cubicEaseInOut(st.transitionT);
      if (!st.offscreen) {
        st.offscreen = document.createElement("canvas");
      }
      const pw = canvas.width;
      const ph = canvas.height;
      if (st.offscreen.width !== pw || st.offscreen.height !== ph) {
        st.offscreen.width = pw;
        st.offscreen.height = ph;
      }
      const offCtx = st.offscreen.getContext("2d");
      if (!offCtx) return;

      // Outgoing layer: keep snapshot bottom-aligned even across composer height changes.
      ctx.save();
      ctx.globalAlpha = 1 - ease;
      const push = 1 + 0.24 * ease;
      ctx.setTransform(push, 0, 0, push, pw * (1 - push) * 0.57, ph * (1 - push) * 0.5);
      if (
        st.useSnapshotFade &&
        st.fadeFromCanvas &&
        st.fadeFromCanvas.width > 0 &&
        st.fadeFromCanvas.height > 0
      ) {
        ctx.drawImage(
          st.fadeFromCanvas,
          0,
          ph - st.fadeFromCanvas.height,
          pw,
          st.fadeFromCanvas.height,
        );
      } else {
        offCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        offCtx.clearRect(0, 0, w, h);
        renderVisualizerMode(st.prevMode, {
          ctx: offCtx,
          width: w,
          height: h,
          safeTop,
          isDark: st.isDark,
          sim: st.sim,
        });
        ctx.drawImage(st.offscreen, 0, 0);
      }
      ctx.restore();

      // Incoming layer.
      offCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      offCtx.clearRect(0, 0, w, h);
      renderVisualizerMode(st.mode, {
        ctx: offCtx,
        width: w,
        height: h,
        safeTop,
        isDark: st.isDark,
        sim: st.sim,
      });
      ctx.save();
      ctx.globalAlpha = ease;
      const pull = 1 + 0.18 * (1 - ease);
      ctx.setTransform(pull, 0, 0, pull, pw * (1 - pull) * 0.43, ph * (1 - pull) * 0.5);
      ctx.drawImage(st.offscreen, 0, 0);
      ctx.restore();
    };

    const syncSize = (w: number, h: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      st.width = Math.max(1, w);
      st.height = Math.max(1, h);
      st.dpr = dpr;
      const pw = Math.max(1, Math.round(st.width * dpr));
      const ph = Math.max(1, Math.round(st.height * dpr));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      measureSafeTop();
      // Redraw synchronously after canvas buffer reset so resizing never blanks a frame.
      drawFrame();
    };

    const isIdle = () => {
      if (st.mode === "off" && st.transitionT >= 1) return true;
      if (st.mode === "mic") {
        const mic = liveMicRef.current;
        if (mic.speaking && !st.reducedMotion) return false;
        return st.sim.isSettled(false, st.reducedMotion, st.transitionT);
      }
      const fft = liveFftRef.current;
      const hasFreshFft = fft.connected && performance.now() - fft.lastFrameAtMs < 400;
      if (hasFreshFft && !st.reducedMotion) return false;
      return st.sim.isSettled(false, st.reducedMotion, st.transitionT);
    };

    const loop = (now: number) => {
      st.rafId = null;
      if (document.hidden) return;
      const dt =
        st.lastNow > 0 ? Math.min(0.05, Math.max(0.001, (now - st.lastNow) / 1000)) : 0.016;
      st.lastNow = now;

      if (st.mode === "mic") {
        const mic = liveMicRef.current;
        st.sim.updateFromLiveFft(dt, mic.bands, mic.rms, st.reducedMotion);
        const micSource =
          mic.status === "unavailable" ? "mic-unavailable" : mic.speaking ? "mic-live" : "mic-idle";
        rootRef.current?.setAttribute("data-music-visualizer-source", micSource);
      } else {
        const fft = liveFftRef.current;
        const hasFreshFft = fft.connected && now - fft.lastFrameAtMs < 400;
        const hasLiveSignal =
          hasFreshFft &&
          (fft.rms > 0.004 || st.nowPlaying.playing || fft.bands.some((v) => v > 0.015));

        if (hasFreshFft) {
          st.sim.updateFromLiveFft(dt, fft.bands, fft.rms, st.reducedMotion);
          rootRef.current?.setAttribute(
            "data-music-visualizer-source",
            hasLiveSignal ? "live-fft" : "idle",
          );
        } else {
          st.sim.updateFromLiveFft(dt, silentBands, 0, st.reducedMotion);
          rootRef.current?.setAttribute("data-music-visualizer-source", "idle");
        }
      }

      if (st.transitionT < 1) {
        st.transitionT = Math.min(1, st.transitionT + dt / CROSSFADE_SEC);
        if (st.transitionT >= 1) st.useSnapshotFade = false;
      }

      drawFrame();

      if (!isIdle()) {
        st.rafId = requestAnimationFrame(loop);
      }
    };

    const wake = () => {
      if (document.hidden || st.rafId !== null) return;
      st.lastNow = performance.now();
      st.rafId = requestAnimationFrame(loop);
    };
    st.wake = wake;
    wakeRef.current = wake;

    const initialRect = canvas.getBoundingClientRect();
    if (initialRect.width > 0 && initialRect.height > 0) {
      syncSize(initialRect.width, initialRect.height);
    }

    const body = (surfaceRef.current ?? canvas.parentElement)?.querySelector<HTMLElement>(
      '[data-chat-composer-body="true"]',
    );
    const observedElements: Element[] = body ? [canvas, body] : [canvas];
    const stopObservingResize = observeResize(observedElements, (entries) => {
      for (const entry of entries) {
        if (entry.target === canvas) {
          syncSize(entry.contentRect.width, entry.contentRect.height);
        } else {
          measureSafeTop();
          drawFrame();
        }
      }
      wake();
    });

    const rmMedia =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onReducedMotionChange = (event: MediaQueryListEvent) => {
      st.reducedMotion = event.matches;
      if (event.matches) st.transitionT = 1;
      wake();
    };
    rmMedia?.addEventListener?.("change", onReducedMotionChange);
    document.addEventListener("visibilitychange", wake);

    wake();

    return () => {
      surfaceNode?.style.removeProperty("--viz-glass");
      surfaceNode?.style.removeProperty("--viz-rim");
      stopObservingResize();
      rmMedia?.removeEventListener?.("change", onReducedMotionChange);
      document.removeEventListener("visibilitychange", wake);
      if (st.rafId !== null) {
        cancelAnimationFrame(st.rafId);
        st.rafId = null;
      }
      st.wake = () => {};
      wakeRef.current = () => {};
    };
  }, [surfaceRef, filterId]);

  const active = mode !== "off";

  return (
    <div
      ref={rootRef}
      data-music-visualizer="true"
      data-music-visualizer-mode={mode}
      data-music-visualizer-playing={nowPlaying.playing ? "true" : "false"}
      data-music-visualizer-source="idle"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-[inherit]"
    >
      <svg width="0" height="0" className="absolute">
        <filter id={filterId} colorInterpolationFilters="sRGB">
          <feGaussianBlur in="SourceGraphic" stdDeviation="3" result="light" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="light"
            scale="9"
            xChannelSelector="R"
            yChannelSelector="B"
          />
        </filter>
      </svg>
      <canvas
        ref={canvasRef}
        className="block size-full motion-safe:transition-[filter] motion-safe:duration-1000"
      />
      {active ? (
        <div
          className="absolute inset-0"
          style={{
            background: isDark
              ? "radial-gradient(ellipse 300px 54px at 92px 22px,#040411cf,transparent),linear-gradient(180deg, rgba(23,23,29,0.24) 0%, rgba(23,23,29,0.08) 55%, transparent 100%)"
              : "radial-gradient(ellipse 280px 52px at 92px 22px,#ffffffec,transparent),linear-gradient(180deg,#ffffff30,transparent 50%,#ffffff25)",
          }}
        />
      ) : null}
    </div>
  );
});

export interface ComposerMusicVisualizerButtonProps {
  readonly mode: MusicVisualizerMode;
  readonly nowPlaying: MusicNowPlaying;
  readonly onCycle: () => void;
}

export const ComposerMusicVisualizerButton = memo(function ComposerMusicVisualizerButton({
  mode,
  nowPlaying,
  onCycle,
}: ComposerMusicVisualizerButtonProps) {
  const label = MUSIC_VISUALIZER_MODE_LABELS[mode];
  const trackSummary =
    nowPlaying.playing && nowPlaying.trackName
      ? nowPlaying.artistName
        ? `${nowPlaying.trackName} by ${nowPlaying.artistName}`
        : nowPlaying.trackName
      : null;
  const tooltipText =
    mode === "mic"
      ? `Voice visualizer: ${label} (reacts when you speak, click to cycle)`
      : trackSummary
        ? `Music visualizer: ${label} · Playing ${trackSummary} (click to cycle)`
        : `Music visualizer: ${label} (click to cycle)`;
  const isOff = mode === "off";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            data-testid="composer-music-visualizer-toggle"
            data-music-visualizer-mode={mode}
            size="sm"
            onClick={onCycle}
            aria-label={tooltipText}
            className={cn(
              "gap-1.5 px-2.5 transition-colors",
              !isOff && "text-foreground",
              isOff && "text-muted-foreground",
            )}
          />
        }
      >
        {mode === "mic" ? (
          <svg
            className="size-3.5 shrink-0"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="5.5" y="2" width="5" height="7.5" rx="2.5" />
            <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0" />
            <path d="M8 12v2.2" />
          </svg>
        ) : (
          <svg
            className="size-3.5 shrink-0"
            viewBox="0 0 16 16"
            fill="currentColor"
            aria-hidden="true"
          >
            <rect x="2" y="7" width="2.4" height="7" rx="1" />
            <rect x="6.8" y="3" width="2.4" height="11" rx="1" />
            <rect x="11.6" y="5" width="2.4" height="9" rx="1" />
          </svg>
        )}
        <span data-composer-control-label>{label.split(" · ")[0]}</span>
        <svg
          className="size-3 shrink-0 opacity-70"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M13 8a5 5 0 1 1-1.35-3.4" />
          <path d="M13 2.5v2.8h-2.8" />
        </svg>
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltipText}</TooltipPopup>
    </Tooltip>
  );
});

export function formatMusicNowPlayingPlaceholder(nowPlaying: MusicNowPlaying): string | null {
  if (!nowPlaying.playing || !nowPlaying.trackName) return null;
  return nowPlaying.artistName
    ? `${nowPlaying.trackName} - ${nowPlaying.artistName}`
    : nowPlaying.trackName;
}

export function getMusicVisualizerTextHaloStyle(isDark: boolean): React.CSSProperties {
  return {
    textShadow: isDark
      ? "0 0 2px rgba(8, 10, 16, 0.95), 0 1px 4px rgba(8, 10, 16, 0.92), 0 0 12px rgba(8, 10, 16, 0.85), 0 0 22px rgba(8, 10, 16, 0.65)"
      : "0 0 2px rgba(255, 255, 255, 0.98), 0 1px 4px rgba(255, 255, 255, 0.95), 0 0 12px rgba(255, 255, 255, 0.9), 0 0 22px rgba(255, 255, 255, 0.72)",
  };
}

export const ComposerMusicNowPlayingIcon = memo(function ComposerMusicNowPlayingIcon({
  source,
}: {
  readonly source: MusicNowPlaying["source"];
}) {
  if (source === "apple-music") {
    return (
      <svg
        data-testid="composer-music-now-playing-icon"
        data-music-source="apple-music"
        className="me-1.5 inline-block size-3.5 shrink-0 align-[-2px]"
        style={{ color: "#fa2d48", textShadow: "none" }}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
      >
        <path d="M19.5 3.1a1 1 0 0 0-1.15-.12l-9 3.6a1 1 0 0 0-.63.93v8.42a3.25 3.25 0 1 0 2 3V10.2l7-2.8v6.53a3.25 3.25 0 1 0 2 3V4a1 1 0 0 0-.22-.9z" />
      </svg>
    );
  }
  return (
    <svg
      data-testid="composer-music-now-playing-icon"
      data-music-source="spotify"
      className="me-1.5 inline-block size-3.5 shrink-0 align-[-2px]"
      style={{ color: "#1ed760", textShadow: "none" }}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12S6.2 22.5 12 22.5 22.5 17.8 22.5 12 17.8 1.5 12 1.5zm4.82 15.16a.75.75 0 0 1-1.03.25c-2.82-1.72-6.37-2.11-10.55-1.16a.75.75 0 1 1-.33-1.46c4.58-1.05 8.5-.6 11.66 1.34a.75.75 0 0 1 .25 1.03zm1.29-2.86a.94.94 0 0 1-1.29.31c-3.23-1.99-8.15-2.56-11.97-1.4a.94.94 0 1 1-.55-1.8c4.36-1.32 9.79-.68 13.5 1.6a.94.94 0 0 1 .31 1.29zm.11-2.98C14.35 8.52 8.05 8.31 4.4 9.42a1.12 1.12 0 1 1-.65-2.15c4.19-1.27 11.15-1.03 15.56 1.59a1.12 1.12 0 1 1-1.15 1.93z" />
    </svg>
  );
});

export const ComposerMusicMicPlaceholderIcon = memo(function ComposerMusicMicPlaceholderIcon() {
  return (
    <svg
      data-testid="composer-music-mic-icon"
      className="me-1.5 inline-block size-3.5 shrink-0 align-[-2px] text-foreground/85"
      style={{ textShadow: "none" }}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="2" width="5" height="7.5" rx="2.5" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0" />
      <path d="M8 12v2.2" />
    </svg>
  );
});

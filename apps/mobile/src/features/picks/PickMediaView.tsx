import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PickDisplay, PicksBatchView } from "@t3tools/contracts/picks";
import { Image } from "expo-image";
import { useVideoPlayer, VideoView, type VideoPlayer } from "expo-video";
import { useGT } from "gt-react-native";
import { type ComponentRef, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";

import { usePickMediaUrl } from "../../state/picks";
import { computeLoupeGeometry, PICKS_COLORS } from "./picksLayout";

export type PickOptionView = PicksBatchView["questions"][number]["options"][number];

export interface PickVideoSyncState {
  readonly paused: boolean;
  readonly halfSpeed: boolean;
  readonly seekNonce: number;
  readonly seekTime: number | null;
}

export interface PickMediaCardProps {
  readonly environmentId: EnvironmentId;
  readonly option: PickOptionView;
  readonly optionIndex: number;
  readonly display: PickDisplay | undefined;
  readonly retryRevision: number;
  readonly boxWidth: number;
  readonly boxHeight: number;
  readonly loupeActive: boolean;
  readonly loupeZoom: 2.5 | 4;
  readonly loupeX: number;
  readonly loupeY: number;
  readonly loupeCellSize: number;
  readonly onLoupeMove: (x: number, y: number) => void;
  readonly videoSync: PickVideoSyncState;
  readonly onMediaReady?: (optionIndex: number, ok: boolean) => void;
  readonly onVideoRegister?: (index: number, player: VideoPlayer | null) => void;
  readonly onVideoProgress?: (index: number, currentTime: number, duration: number) => void;
}

function applyVideoSync(
  player: VideoPlayer,
  paused: boolean,
  halfSpeed: boolean,
  seekTime: number | null,
) {
  player.playbackRate = halfSpeed ? 0.5 : 1;
  if (seekTime !== null) {
    player.currentTime = seekTime;
  }
  if (paused) {
    player.pause();
  } else {
    player.play();
  }
}

function PickVideoElement(props: {
  readonly uri: string;
  readonly optionIndex: number;
  readonly width: number;
  readonly height: number;
  readonly videoSync: PickVideoSyncState;
  readonly onReady?: (optionIndex: number, ok: boolean) => void;
  readonly onRegister?: (index: number, player: VideoPlayer | null) => void;
  readonly onProgress?: (index: number, currentTime: number, duration: number) => void;
}) {
  const player = useVideoPlayer(props.uri, (instance) => {
    instance.loop = true;
    instance.muted = true;
    instance.staysActiveInBackground = false;
    instance.timeUpdateEventInterval = 0.08;
  });

  const lastSeekNonce = useRef(-1);
  const onReady = useEffectEvent((ok: boolean) => props.onReady?.(props.optionIndex, ok));
  const onRegister = useEffectEvent((p: VideoPlayer | null) =>
    props.onRegister?.(props.optionIndex, p),
  );
  const onProgress = useEffectEvent((currentTime: number, duration: number) =>
    props.onProgress?.(props.optionIndex, currentTime, duration),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the native video player and subscribes to its time and error updates
  useEffect(() => {
    onRegister(player);
    const sub = player.addListener("timeUpdate", ({ currentTime }) => {
      onProgress(currentTime, player.duration);
    });
    const statusSub = player.addListener("statusChange", ({ status }) => {
      if (status === "error") onReady(false);
    });
    return () => {
      sub.remove();
      statusSub.remove();
      onRegister(null);
    };
  }, [player]);

  const { paused, halfSpeed, seekNonce, seekTime } = props.videoSync;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the native video player's play/pause, speed, and seek state in lockstep with the shared transport
  useEffect(() => {
    const shouldSeek = seekTime !== null && lastSeekNonce.current !== seekNonce;
    if (shouldSeek) lastSeekNonce.current = seekNonce;
    applyVideoSync(player, paused, halfSpeed, shouldSeek ? seekTime : null);
  }, [halfSpeed, paused, player, seekNonce, seekTime]);

  return (
    <VideoView
      player={player}
      style={{ width: props.width, height: props.height }}
      surfaceType="textureView"
      nativeControls={false}
      contentFit="contain"
      allowsPictureInPicture={false}
      onFirstFrameRender={() => onReady(true)}
    />
  );
}

export function PickMediaStage(props: PickMediaCardProps) {
  const gt = useGT();
  const urlState = usePickMediaUrl(
    props.environmentId,
    props.option.attachmentId,
    props.option.mimeType,
    props.retryRevision,
  );
  const [measured, setMeasured] = useState({ width: props.boxWidth, height: props.boxHeight });
  const stageOriginRef = useRef({ x: 0, y: 0 });
  const stageRef = useRef<ComponentRef<typeof View>>(null);

  const mediaWidth = props.display ? Math.min(props.display.width, props.boxWidth) : props.boxWidth;
  const mediaHeight = props.display
    ? Math.min(props.display.height, props.boxHeight)
    : props.boxHeight;

  const updateLoupeFromResponder = (evt: GestureResponderEvent, usePageCoords: boolean) => {
    if (!props.loupeActive) return;
    const w = Math.max(measured.width, 1);
    const h = Math.max(measured.height, 1);
    const x = usePageCoords
      ? evt.nativeEvent.pageX - stageOriginRef.current.x
      : evt.nativeEvent.locationX;
    const y = usePageCoords
      ? evt.nativeEvent.pageY - stageOriginRef.current.y
      : evt.nativeEvent.locationY;
    props.onLoupeMove(Math.min(Math.max(x / w, 0), 1), Math.min(Math.max(y / h, 0), 1));
  };

  const handleLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setMeasured({ width, height });
    stageRef.current?.measureInWindow((x: number, y: number) => {
      stageOriginRef.current = { x, y };
    });
  };

  const loupeGeo = props.loupeActive
    ? computeLoupeGeometry({
        zoom: props.loupeZoom,
        loupeX: props.loupeX,
        loupeY: props.loupeY,
        displayedWidth: mediaWidth,
        displayedHeight: mediaHeight,
        cellWidth: props.loupeCellSize,
        cellHeight: props.loupeCellSize,
      })
    : null;

  return (
    <View style={[styles.stageContainer, { minWidth: mediaWidth, minHeight: mediaHeight }]}>
      <View
        ref={stageRef}
        onLayout={handleLayout}
        onStartShouldSetResponder={() => props.loupeActive}
        onMoveShouldSetResponder={() => props.loupeActive}
        onResponderGrant={(evt) => updateLoupeFromResponder(evt, false)}
        onResponderMove={(evt) => updateLoupeFromResponder(evt, true)}
        style={[styles.mediaFrame, { width: mediaWidth, height: mediaHeight }]}
      >
        {urlState._tag === "Loading" ? (
          <View style={styles.centerFill}>
            <ActivityIndicator color={PICKS_COLORS.primary} />
          </View>
        ) : urlState._tag === "Failure" ? (
          <View style={styles.centerFill}>
            <Text style={styles.errorText}>
              {gt`Couldn't load option ${{ n: props.optionIndex + 1 }}`}
            </Text>
          </View>
        ) : props.option.mediaKind === "video" ? (
          <PickVideoElement
            uri={urlState.url}
            optionIndex={props.optionIndex}
            width={mediaWidth}
            height={mediaHeight}
            videoSync={props.videoSync}
            {...(props.onMediaReady ? { onReady: props.onMediaReady } : {})}
            {...(props.onVideoRegister ? { onRegister: props.onVideoRegister } : {})}
            {...(props.onVideoProgress ? { onProgress: props.onVideoProgress } : {})}
          />
        ) : (
          <Image
            source={{ uri: urlState.url }}
            style={{ width: mediaWidth, height: mediaHeight }}
            contentFit="contain"
            cachePolicy="memory-disk"
            allowDownscaling={!props.display?.pixelated}
            onLoad={() => props.onMediaReady?.(props.optionIndex, true)}
            onError={() => props.onMediaReady?.(props.optionIndex, false)}
          />
        )}

        {loupeGeo !== null ? (
          <View
            pointerEvents="none"
            style={[
              styles.reticle,
              {
                width: loupeGeo.reticleWidth,
                height: loupeGeo.reticleHeight,
                left: Math.min(
                  Math.max(props.loupeX * mediaWidth - loupeGeo.reticleWidth / 2, 0),
                  Math.max(mediaWidth - loupeGeo.reticleWidth, 0),
                ),
                top: Math.min(
                  Math.max(props.loupeY * mediaHeight - loupeGeo.reticleHeight / 2, 0),
                  Math.max(mediaHeight - loupeGeo.reticleHeight, 0),
                ),
              },
            ]}
          />
        ) : null}
      </View>
    </View>
  );
}

export function PickLoupeCell(props: {
  readonly environmentId: EnvironmentId;
  readonly option: PickOptionView;
  readonly optionIndex: number;
  readonly retryRevision: number;
  readonly zoom: 2.5 | 4;
  readonly loupeX: number;
  readonly loupeY: number;
  readonly displayedWidth: number;
  readonly displayedHeight: number;
  readonly cellSize: number;
  readonly pixelated: boolean;
  readonly selected: boolean;
}) {
  const gt = useGT();
  const urlState = usePickMediaUrl(
    props.environmentId,
    props.option.attachmentId,
    props.option.mimeType,
    props.retryRevision,
  );
  const geo = computeLoupeGeometry({
    zoom: props.zoom,
    loupeX: props.loupeX,
    loupeY: props.loupeY,
    displayedWidth: props.displayedWidth,
    displayedHeight: props.displayedHeight,
    cellWidth: props.cellSize,
    cellHeight: props.cellSize,
  });

  return (
    <View style={styles.loupeItem}>
      <View
        style={[
          styles.loupeViewport,
          {
            width: props.cellSize,
            height: props.cellSize,
            borderColor: props.selected ? PICKS_COLORS.primary : PICKS_COLORS.outlineVariant,
          },
        ]}
      >
        {urlState._tag === "Success" && props.option.mediaKind === "image" ? (
          <Image
            source={{ uri: urlState.url }}
            style={{
              position: "absolute",
              width: geo.contentWidth,
              height: geo.contentHeight,
              left: geo.translateX,
              top: geo.translateY,
            }}
            contentFit="contain"
            cachePolicy="memory-disk"
            allowDownscaling={!props.pixelated}
          />
        ) : (
          <View style={styles.centerFill}>
            <Text style={styles.loupeFallback}>
              {props.option.mediaKind === "video" ? `${props.zoom}×` : "…"}
            </Text>
          </View>
        )}
      </View>
      <Text style={styles.loupeLabel}>{gt`Option ${{ n: props.optionIndex + 1 }}`}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  stageContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: PICKS_COLORS.stage,
    padding: 12,
  },
  mediaFrame: {
    position: "relative",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  centerFill: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 8,
  },
  errorText: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    textAlign: "center",
  },
  reticle: {
    position: "absolute",
    borderWidth: 2,
    borderColor: PICKS_COLORS.primary,
    borderRadius: 4,
    backgroundColor: "rgba(168, 199, 250, 0.14)",
  },
  loupeItem: {
    alignItems: "center",
    gap: 4,
  },
  loupeViewport: {
    overflow: "hidden",
    borderRadius: 10,
    borderWidth: 1.5,
    backgroundColor: PICKS_COLORS.stage,
    position: "relative",
  },
  loupeFallback: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 12,
    fontWeight: "600",
  },
  loupeLabel: {
    color: PICKS_COLORS.onSurfaceVariant,
    fontSize: 11,
    fontWeight: "500",
  },
});

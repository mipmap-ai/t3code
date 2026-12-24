import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Linking, Platform, Pressable, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { CompactVoiceWaveform, ComposerDictationError } from "./ComposerDictationControl";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";
import { useResolvedVoicePillBottom } from "./voicePillClearance";

const PILL_HEIGHT = 36;
const ERROR_MAX_WIDTH = 380;
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);

export function GlobalVoiceInputControl(props: { readonly children: ReactNode }) {
  const voice = useGlobalVoiceInput();
  const resolveMessage = useMessages();
  const visible =
    resolveVoiceComposerPresentation(voice.state, resolveMessage).statusLabel !== null &&
    !voice.ownerFocused;
  const pill = visible ? <EdgeDictationPill /> : null;
  return (
    <>
      <View className="flex-1">{props.children}</View>
      {pill && Platform.OS === "ios" ? <FullWindowOverlay>{pill}</FullWindowOverlay> : pill}
    </>
  );
}

/**
 * While the draft being dictated into is off screen: its level and Stop, or a spinner while the
 * transcript is on its way. Tapping the level returns to the draft. An error floats above the
 * active bottom chrome with retry and dismiss.
 */
function EdgeDictationPill() {
  const voice = useGlobalVoiceInput();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const keyboardHeight = useKeyboardState((state) => state.height);
  const gt = useGT();
  const resolveMessage = useMessages();
  const presentation = resolveVoiceComposerPresentation(
    voice.state,
    resolveMessage,
    voice.rawAudio,
  );
  const phase = voice.state.phase;
  const isError = phase === "error";
  const openSettings = isError && voice.state.errorAction === "settings";
  const label = voice.label ?? gt({ context: "noun, the draft being dictated into" })`Draft`;

  const bottom = useResolvedVoicePillBottom({
    platform: Platform.OS,
    safeAreaBottom: insets.bottom,
    keyboardHeight,
  });

  if (isError && voice.state.errorCode === "no-speech") {
    return (
      <View pointerEvents="none" className="absolute inset-x-4 items-center" style={{ bottom }}>
        <ComposerDictationError
          floating
          error={voice.state.error}
          code={voice.state.errorCode}
          onDismiss={voice.cancel}
        />
      </View>
    );
  }

  const actionSizeClass = Platform.OS === "android" ? "size-[48px]" : "size-[44px]";
  return (
    <View pointerEvents="box-none" className="absolute inset-0">
      <Animated.View
        entering={ENTERING}
        className={
          isError
            ? "absolute flex-row items-center rounded-3xl border border-border bg-card pl-4 pr-1 shadow-md shadow-black/10"
            : "absolute flex-row items-center gap-1 overflow-hidden rounded-l-full border border-r-0 border-border bg-card pl-1 pr-1.5 shadow-md shadow-black/10"
        }
        style={
          isError
            ? {
                bottom,
                right: insets.right + 12,
                maxWidth: Math.max(
                  0,
                  Math.min(width - insets.left - insets.right - 24, ERROR_MAX_WIDTH),
                ),
              }
            : {
                bottom,
                right: insets.right,
                height: PILL_HEIGHT,
              }
        }
      >
        {isError ? (
          <>
            <Pressable
              accessibilityLabel={presentation.statusLabel ?? label}
              accessibilityLiveRegion="polite"
              accessibilityRole="button"
              className={
                Platform.OS === "android"
                  ? "min-h-[48px] min-w-0 shrink justify-center py-2 pr-1 active:opacity-70"
                  : "min-h-[44px] min-w-0 shrink justify-center py-2 pr-1 active:opacity-70"
              }
              onPress={() => voice.session.openDraft()}
            >
              <Text className="text-sm text-danger-foreground">{presentation.statusLabel}</Text>
            </Pressable>
            {voice.canRetry || openSettings ? (
              <Pressable
                accessibilityLabel={
                  openSettings
                    ? gt`Open microphone settings`
                    : voice.rawAudio
                      ? gt`Retry`
                      : gt`Retry dictation`
                }
                accessibilityRole="button"
                className={`${actionSizeClass} shrink-0 items-center justify-center active:opacity-70`}
                onPress={() => {
                  if (!openSettings) {
                    void voice.session.retry();
                    return;
                  }
                  voice.cancel();
                  void Linking.openSettings();
                }}
              >
                <SymbolView name="mic" size={18} tintColorClassName="accent-icon" />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityLabel={gt`Dismiss voice input error`}
              accessibilityRole="button"
              className={`${actionSizeClass} shrink-0 items-center justify-center active:opacity-70`}
              onPress={voice.cancel}
            >
              <SymbolView
                name="xmark"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          </>
        ) : (
          <>
            <Pressable
              accessibilityLabel={gt`Cancel dictation`}
              accessibilityRole="button"
              className="size-[30px] items-center justify-center active:opacity-70"
              onPress={voice.cancel}
            >
              <SymbolView
                name="xmark"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
            {/* The level is the whole face of the pill; the draft it records into is its label. */}
            <Pressable
              accessibilityLabel={label}
              accessibilityRole="button"
              className="h-[30px] justify-center px-2 active:opacity-70"
              hitSlop={{ top: 6, bottom: 6, left: 6 }}
              onPress={() => voice.session.openDraft()}
            >
              <CompactVoiceWaveform audioLevels={voice.audioLevels} />
            </Pressable>
            {phase === "recording" ? (
              <Pressable
                accessibilityLabel={gt`Stop voice input`}
                accessibilityRole="button"
                className="size-[30px] items-center justify-center active:opacity-70"
                onPress={voice.stop}
              >
                <SymbolView name="stop.fill" size={14} tintColorClassName="accent-icon" />
              </Pressable>
            ) : (
              <View
                accessibilityLabel={presentation.statusLabel ?? undefined}
                className="size-[30px] items-center justify-center"
              >
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              </View>
            )}
          </>
        )}
      </Animated.View>
    </View>
  );
}

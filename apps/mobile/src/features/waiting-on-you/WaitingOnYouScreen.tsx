import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  keepWaitingEntryFirst,
  orderWaitingEntries,
  type WaitingAnswer,
  type WaitingEntry,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { AppState, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Toast } from "../../components/ui/Toast";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails } from "../../state/threads";
import { waitingOnYou } from "../../state/waitingOnYou";
import { runWhenListHides } from "./runWhenListHides";
import { WaitingCard } from "./WaitingCard";

const DECK_WIDTH = 520;

/** Everything that waits on the user, one large question at a time. */
export function WaitingOnYouScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const [readingKey, setReadingKey] = useState<string | null>(null);
  const entries = keepWaitingEntryFirst(
    orderWaitingEntries(
      useAtomValue(waitingOnYou.entriesAtom),
      useAtomValue(waitingOnYou.laterKeysAtom),
    ),
    readingKey,
  );
  const [current, next] = entries;
  if (current !== undefined && current.key !== readingKey) setReadingKey(current.key);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- held answers go out when their Undo is out of sight: the app goes to the background, where Android stops timers, or the list closes or is covered
  useEffect(
    () => runWhenListHides(AppState, navigation, () => waitingOnYou.flush(appAtomRegistry)),
    [navigation],
  );

  const close = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.navigate("Home");
  };

  return (
    <View
      className="flex-1 bg-screen"
      style={{ paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }}
      onAccessibilityEscape={close}
    >
      <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1">
        <View className="flex-row items-center gap-3 pt-2 ps-5">
          <Progress entries={entries} />
          <Button
            tone="text"
            label={gt({ context: "button, closes the panel" })`Close`}
            onPress={close}
          />
        </View>
        {current === undefined ? (
          <View className="flex-1 justify-center">
            <EmptyState
              variant="plain"
              title={gt`Nothing is waiting on you`}
              detail={gt`Questions and approvals from your threads show up here.`}
            />
          </View>
        ) : (
          <ScrollView
            key={current.key}
            className="flex-1"
            contentContainerClassName={cn(
              "grow px-5 py-4",
              // Within reach of a thumb on a phone; centred where there is room around it.
              width > DECK_WIDTH + 80 ? "justify-center" : "justify-end",
            )}
            keyboardShouldPersistTaps="handled"
          >
            <View className="w-full gap-4 self-center" style={{ maxWidth: DECK_WIDTH }}>
              <WaitingCard entry={current} />
              {next === undefined ? null : (
                <View className="flex-row justify-center">
                  <Button
                    tone="text"
                    label={gt({ context: "button, puts this question off" })`Later`}
                    onPress={() => {
                      waitingOnYou.later(appAtomRegistry, current.key);
                      setReadingKey(null);
                    }}
                  />
                </View>
              )}
            </View>
          </ScrollView>
        )}
        {isAnswerable(next) ? <PreparedDetail entry={next} /> : null}
        <View
          className="w-full self-center px-4 pt-2"
          style={{
            maxWidth: DECK_WIDTH,
            paddingBottom: keyboardVisible ? 8 : Math.max(insets.bottom, 12),
          }}
        >
          <AnswerNotice onUndo={(answer) => setReadingKey(threadKey(answer))} />
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

function Progress({ entries }: { readonly entries: ReadonlyArray<WaitingEntry> }) {
  const answers = useAtomValue(waitingOnYou.answersAtom);
  const [earlierKeys] = useState(
    () => new Set(appAtomRegistry.get(waitingOnYou.answersAtom).map((answer) => answer.key)),
  );
  const done = answers.filter(
    (answer) => answer.finishesThread && answer.status !== "failed" && !earlierKeys.has(answer.key),
  );
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="min-w-0 flex-1 flex-row gap-1"
    >
      {done.map((answer) => (
        <View key={answer.key} className="h-1 min-w-0 flex-1 rounded-full bg-primary" />
      ))}
      {entries.map((entry, index) => (
        <View
          key={entry.key}
          className={cn(
            "h-1 min-w-0 flex-1 rounded-full",
            index === 0 ? "bg-warning-foreground" : "bg-border",
          )}
        />
      ))}
    </View>
  );
}

const isAnswerable = (entry: WaitingEntry | undefined): entry is WaitingThread =>
  entry?.type === "thread" && entry.requestId !== null;

/** Loads the next question while this one is read, so answering does not show a wait. */
function PreparedDetail({ entry }: { readonly entry: WaitingThread }) {
  useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(entry.environmentId, entry.threadId),
    ),
  );
  return null;
}

function AnswerNotice({ onUndo }: { readonly onUndo: (answer: WaitingAnswer) => void }) {
  const gt = useGT();
  const latest = useAtomValue(waitingOnYou.answersAtom).findLast(
    ({ status }) => status === "held" || status === "sending" || status === "sent",
  );
  if (latest === undefined) return null;
  return (
    <Toast
      tone="success"
      message={
        latest.status === "sent"
          ? gt`Sent to ${{ title: latest.title }}`
          : gt`Sending to ${{ title: latest.title }}`
      }
      action={
        latest.status === "held"
          ? {
              label: gt`Undo`,
              onPress: () => {
                waitingOnYou.undo(appAtomRegistry, latest.key);
                onUndo(latest);
              },
            }
          : undefined
      }
    />
  );
}

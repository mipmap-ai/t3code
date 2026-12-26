import { useAtomValue } from "@effect/atom-react";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { provideAtomRuntime } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraQuestionContext, UltraQuestionLookup } from "@t3tools/contracts/ultraQuestions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useCallback, useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { fetchQuestionContext } from "./ultraPushHttp";
import { isUltraPushProfile } from "./ultraPushProfile";

type Props = UltraQuestionLookup & { environmentId: EnvironmentId };
export function UltraQuestionReview(props: Props) {
  return isUltraPushProfile() ? (
    <Review
      key={JSON.stringify([props.environmentId, props.threadId, props.requestId])}
      {...props}
    />
  ) : null;
}

function Review({ environmentId, threadId, requestId }: Props) {
  const prepared = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  const [context, setContext] = useState<UltraQuestionContext | null>(null);
  const [expanded, setExpanded] = useState(false);
  const navigation = useNavigation();
  const gt = useGT();
  useFocusEffect(
    useCallback(() => {
      if (!prepared || prepared.environmentId !== environmentId) return;
      const controller = new AbortController();
      void fetchQuestionContext(prepared, { threadId, requestId })
        .pipe(
          provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
          Effect.orElseSucceed(() => null),
          (effect) => Effect.runPromise(effect, { signal: controller.signal }),
        )
        .then(
          (value) => {
            if (!controller.signal.aborted) setContext(value);
          },
          () => {
            if (!controller.signal.aborted) setContext(null);
          },
        );
      return () => controller.abort();
    }, [prepared, environmentId, threadId, requestId]),
  );
  if (!context || !prepared) return null;
  const { decisions, pending, waiting } = context;
  const sources = [
    ...decisions.map((item) => ({
      ...item,
      key: item.requestId,
      caption: gt`You answered ${{ choice: item.answer }}`,
    })),
    ...pending.map((item) => ({ ...item, key: item.requestId, caption: gt`Review question` })),
    ...waiting.map((item) => ({
      ...item,
      key: item.threadId,
      question: null,
      caption: gt`Waiting for this thread`,
    })),
  ];
  const count = sources.length;
  if (!count) return null;
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-11 justify-center"
      >
        <Text className="font-t3-medium text-sm text-foreground">
          {gt`Related threads`} · {count} {expanded ? "▴" : "▾"}
        </Text>
      </Pressable>
      {expanded
        ? sources.map((source) => (
            <Pressable
              key={source.key}
              accessibilityRole="link"
              onPress={() => {
                startOpeningEnvironmentThread(environmentId, source.threadId);
                navigation.dispatch(
                  StackActions.push("Thread", { environmentId, threadId: source.threadId }),
                );
              }}
              className="min-h-11 gap-1 py-2"
            >
              <Text className="font-t3-medium text-sm text-foreground" numberOfLines={2}>
                {source.title} ↗
              </Text>
              {source.question ? (
                <Text className="text-sm text-foreground-secondary">{source.question}</Text>
              ) : null}
              <Text className="text-sm text-foreground">{source.caption}</Text>
            </Pressable>
          ))
        : null}
    </View>
  );
}

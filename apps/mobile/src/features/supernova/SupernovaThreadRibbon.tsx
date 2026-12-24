import { createContext, use, type ReactNode } from "react";
import { Platform } from "react-native";

import { useBarOverlap } from "../../components/ui/useBarInset";
import { SUPERNOVA_RIBBON_HEIGHT } from "./supernovaFlat.logic";
import { SupernovaBarRibbon, SupernovaRibbon } from "./SupernovaRibbon";
import { useSupernovaFlat } from "./useSupernovaFlat";

const ThreadRibbonInsetContext = createContext(0);

/** How far the ribbon covers a thread's body below the iOS bar; 0 where it sits in flow. */
export function useThreadRibbonInset(): number {
  return use(ThreadRibbonInsetContext);
}

/** Puts the ribbon between a thread's app bar and its body. */
export function SupernovaThreadRibbon(props: {
  /** False without an app bar, as in the inspector, whose own header stands above the body. */
  readonly shown: boolean;
  /** Rows of the header below its bar, which the ribbon runs above. */
  readonly accessory: ReactNode;
  readonly children: ReactNode;
}) {
  const barOverlap = useBarOverlap();
  const overlaid = useSupernovaFlat() && props.shown && Platform.OS !== "android";
  return (
    <ThreadRibbonInsetContext value={overlaid ? SUPERNOVA_RIBBON_HEIGHT : 0}>
      {props.shown && Platform.OS === "android" ? <SupernovaRibbon /> : null}
      {props.accessory}
      {props.children}
      {overlaid ? <SupernovaBarRibbon barHeight={barOverlap} /> : null}
    </ThreadRibbonInsetContext>
  );
}

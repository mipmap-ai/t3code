import type { AppState } from "react-native";

/** Runs `hide` when the app goes to the background and when the list is covered or closes. */
export function runWhenListHides(
  appState: Pick<typeof AppState, "addEventListener">,
  navigation: { readonly addListener: (type: "blur", listener: () => void) => () => void },
  hide: () => void,
): () => void {
  const subscription = appState.addEventListener("change", (state) => {
    if (state === "background") hide();
  });
  const stopBlur = navigation.addListener("blur", hide);
  return () => {
    subscription.remove();
    stopBlur();
    hide();
  };
}

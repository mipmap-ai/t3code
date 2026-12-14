import { addPushToStartTokenListener } from "expo-widgets";
import { AppState } from "react-native";
import { getAgentLiveActivities } from "./agentLiveActivity";

export function observeTagWatchTokens(
  update: (tokens: { startToken?: string; activityToken?: string }) => void,
) {
  let startToken: string | undefined;
  let activityToken: string | undefined;
  let subscription: { remove: () => void } | undefined;
  let generation = 0;
  function publish() {
    update({ ...(startToken ? { startToken } : {}), ...(activityToken ? { activityToken } : {}) });
  }
  function bind() {
    const current = ++generation;
    subscription?.remove();
    const activity = getAgentLiveActivities()[0];
    const set = (token: string | null) => {
      if (current === generation && activityToken !== (token ?? undefined)) {
        activityToken = token ?? undefined;
        publish();
      }
    };
    if (!activity) {
      set(null);
      return;
    }
    subscription = activity.addPushTokenListener((event) => set(event.pushToken));
    void activity
      .getPushToken()
      .then(set)
      .catch(() => {});
  }
  const start = addPushToStartTokenListener((event) => {
    startToken = event.activityPushToStartToken;
    bind();
    publish();
  });
  const state = AppState.addEventListener("change", bind);
  bind();
  return () => {
    generation++;
    subscription?.remove();
    start.remove();
    state.remove();
  };
}

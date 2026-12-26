import { observeTagWatchTokens } from "./tagWatchTokens";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { provideAtomRuntime } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { connectionAtomRuntime } from "../../connection/runtime";
import { directPushBase, syncUltraPush } from "./ultraPushHttp";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages } from "gt-react-native";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { savedPushPreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { isUltraPushProfile } from "./ultraPushProfile";
import { ultraIosCategories } from "./ultraIosCategories";
import { serializePushUpdates } from "./ultraPush";

type PushStatus = "waiting" | "syncing" | "ready" | "blocked" | "failed";
export const ultraPushStatus = Atom.make<PushStatus>("waiting").pipe(Atom.keepAlive);

const registration = Atom.make((get) => {
  const preferences = get(savedPushPreferencesAtom);
  if (!preferences) return null;
  const targets: PreparedConnection[] = [];
  for (const [id, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (entry.enabled === false) continue;
    const state = get(environmentCatalog.stateAtom(id));
    if (!AsyncResult.isSuccess(state) || state.value.phase !== "connected") continue;
    const connection = Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    if (connection && directPushBase(connection)) targets.push(connection);
  }
  return { preferences, targets };
});

async function readNativeToken() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Notifications.getDevicePushTokenAsync(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 15000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function installUltraPush(): () => void {
  const platform = Platform.OS;
  if (!isUltraPushProfile() || (platform !== "ios" && platform !== "android")) return () => {};
  let watchTokens: { startToken?: string; activityToken?: string } = {};
  let disposed = false;
  let token: string | null = null;
  let registeredCategories: string | undefined;
  const status = (value: PushStatus) => {
    if (!disposed) appAtomRegistry.set(ultraPushStatus, value);
  };
  const sync = async () => {
    const snapshot = appAtomRegistry.get(registration);
    if (!snapshot?.targets.length) {
      status("waiting");
      return;
    }
    status("syncing");
    const { preferences, targets } = snapshot;
    const granted = preferences.enabled && (await Notifications.getPermissionsAsync()).granted;
    if (granted && platform === "ios") {
      const categories = ultraIosCategories(await getMessages());
      const signature = JSON.stringify(categories);
      if (signature !== registeredCategories) {
        // Expo reads and replaces the whole set, so concurrent writes can drop a category.
        for (const category of categories) {
          await Notifications.setNotificationCategoryAsync(
            category.identifier,
            category.actions,
            category.options,
          );
        }
        registeredCategories = signature;
      }
    }
    if (granted && !token) {
      const current = await readNativeToken();
      if (
        !current ||
        current.type !== platform ||
        typeof current.data !== "string" ||
        !current.data
      ) {
        status("failed");
        return;
      }
      token ??= current.data;
    }
    if (disposed || appAtomRegistry.get(registration) !== snapshot) return;
    const device = granted && token ? ({ platform, token } as const) : null;
    const results = await Promise.all(
      targets.map((target) =>
        syncUltraPush(target, preferences, device, watchTokens).pipe(
          provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
          Effect.orElseSucceed(() => false),
          Effect.runPromise,
        ),
      ),
    );
    status(
      results.includes(false) ? "failed" : preferences.enabled && !granted ? "blocked" : "ready",
    );
  };
  const updates = serializePushUpdates(sync, () => status("failed"));
  const refresh = () => void updates.refresh();
  const stopTokens = observeTagWatchTokens((tokens) => {
    watchTokens = tokens;
    refresh();
  });
  const unsubscribe = appAtomRegistry.subscribe(registration, refresh, { immediate: true });
  const rotation = Notifications.addPushTokenListener((next) => {
    if (
      next.type !== platform ||
      typeof next.data !== "string" ||
      !next.data ||
      next.data === token
    )
      return;
    token = next.data;
    refresh();
  });
  const active = AppState.addEventListener("change", (state) => {
    if (state === "active") refresh();
  });
  return () => {
    disposed = true;
    updates.dispose();
    stopTokens();
    unsubscribe();
    rotation.remove();
    active.remove();
  };
}

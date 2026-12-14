export interface UltraPushPreferences {
  readonly enabled: boolean;
  readonly approval: boolean;
  readonly question: boolean;
  readonly completion: boolean;
  readonly failure: boolean;
}

export const initialUltraPushPreferences: UltraPushPreferences = {
  enabled: false,
  approval: true,
  question: true,
  completion: true,
  failure: true,
};

export function isUltraPushPreferences(value: unknown): value is UltraPushPreferences {
  return (
    typeof value === "object" &&
    value !== null &&
    "enabled" in value &&
    typeof value.enabled === "boolean" &&
    "approval" in value &&
    typeof value.approval === "boolean" &&
    "question" in value &&
    typeof value.question === "boolean" &&
    "completion" in value &&
    typeof value.completion === "boolean" &&
    "failure" in value &&
    typeof value.failure === "boolean"
  );
}

export function ultraPushBaseUrl(base: string): string | null {
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const tailnet =
    /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(url.hostname) ||
    url.hostname.startsWith("[fd7a:115c:a1e0:");
  if (url.protocol !== "https:" && !(tailnet && url.protocol === "http:")) return null;
  return url.href.replace(/\/$/, "");
}

export interface PushDestination {
  readonly base: string;
  readonly bearer: string;
}

export async function syncUltraPush(
  destination: PushDestination,
  preferences: UltraPushPreferences,
  device: { readonly platform: "ios" | "android"; readonly token: string } | null,
  send: typeof fetch,
): Promise<boolean> {
  const { enabled, approval, question, completion, failure } = preferences;
  const register = enabled && device !== null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await send(
      destination.base + "/api/ultra/push/" + (register ? "register" : "unregister"),
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + destination.bearer,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          register ? { ...device, preferences: { approval, question, completion, failure } } : {},
        ),
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      },
    );
    return response.status === 204;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// A preference change during registration must finish after the in-flight write.
export function serializePushUpdates(sync: () => Promise<void>, failed: () => void) {
  let pending = false;
  let busy = false;
  let disposed = false;
  async function refresh() {
    pending = true;
    if (busy) return;
    busy = true;
    while (pending && !disposed) {
      pending = false;
      try {
        await sync();
      } catch {
        if (!disposed) failed();
      }
    }
    busy = false;
  }
  return {
    refresh,
    dispose: () => {
      disposed = true;
    },
  };
}

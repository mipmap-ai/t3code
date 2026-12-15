export interface UltraPushPreferences {
  readonly enabled: boolean;
  readonly approval: boolean;
  readonly question: boolean;
  readonly completion: boolean;
  readonly failure: boolean;
  readonly progress?: boolean;
  readonly previews?: boolean;
  readonly usageReset?: boolean;
}

export const initialUltraPushPreferences: UltraPushPreferences = {
  enabled: false,
  approval: true,
  question: true,
  completion: true,
  failure: true,
  progress: false,
  previews: false,
  usageReset: false,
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
    typeof value.failure === "boolean" &&
    (!("progress" in value) || typeof value.progress === "boolean") &&
    (!("previews" in value) || typeof value.previews === "boolean") &&
    (!("usageReset" in value) || typeof value.usageReset === "boolean")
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

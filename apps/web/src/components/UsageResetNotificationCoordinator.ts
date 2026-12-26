import type { AnyRouter } from "@tanstack/react-router";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import * as Schema from "effect/Schema";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

import { getClientSettings } from "../hooks/useSettings";
import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import type { MessageResolver } from "../i18n/messages";
import {
  markStoredNotificationRead,
  type NotificationCenterItem,
  recordNotificationCenterItem,
} from "../notificationCenter";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../threadNotifications";
import { toastManager } from "./ui/toast";
import { showUsageLimitsNext } from "./usage/usagePagePreferences";

const SEEN_STORAGE_KEY = "t3code:usage-reset-alerts:seen:v1";
const SeenSchema = Schema.Array(Schema.String);
const MAX_SEEN = 200;
/** Older alerts still reach the notification center, but no longer interrupt. */
const ANNOUNCE_MS = 60 * 60_000;

export interface UsageResetNotice {
  readonly item: NotificationCenterItem;
  readonly subject: string;
  readonly announce: boolean;
}

/** Hosts give one account's reset the same id, so a reset seen through any of them counts once. */
export function usageResetNotices(
  environmentId: EnvironmentId,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  seen: ReadonlySet<string>,
  now: number,
): ReadonlyArray<UsageResetNotice> {
  const notices = new Map<string, UsageResetNotice>();
  for (const account of sources.flatMap((source) => source.accounts)) {
    for (const reset of account.earlyResets ?? []) {
      if (seen.has(reset.id) || notices.has(reset.id)) continue;
      const provider = PROVIDER_DISPLAY_NAMES[account.driver] ?? account.driver;
      const subject = [provider, reset.windowLabel, account.email ?? account.id].join(" · ");
      notices.set(reset.id, {
        subject,
        announce: now - Date.parse(reset.detectedAt) < ANNOUNCE_MS,
        item: {
          id: `usage-reset:${reset.id}`,
          environmentId,
          threadId: null,
          projectId: ProjectId.make("usage"),
          threadTitle: subject,
          category: "usage-reset",
          createdAt: reset.detectedAt,
          readAt: null,
        },
      });
    }
  }
  return [...notices.values()];
}

function announce(router: AnyRouter, { item, subject }: UsageResetNotice, m: MessageResolver) {
  const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
  const title = m(msg("Usage limit reset early"));
  const openUsage = () => {
    markStoredNotificationRead(item.id, new Date().toISOString());
    showUsageLimitsNext();
    void router.navigate({ to: "/usage" });
  };
  if (hasNotificationSound(notificationMode)) {
    void playNotificationSound("completion", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  const focused = document.visibilityState === "visible" && document.hasFocus();
  if (focused) {
    if (!inAppNotificationsEnabled) return;
    const id = toastManager.add({
      type: "success",
      title,
      description: subject,
      data: { hideCopyButton: true },
      actionProps: {
        children: m(msg("Open usage")),
        onClick: () => {
          toastManager.close(id);
          openUsage();
        },
      },
    });
    return;
  }
  if (
    !hasDesktopNotifications(notificationMode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  try {
    const notification = new Notification(title, { body: subject, silent: true });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      openUsage();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

/** Ultra: early usage resets the connected hosts detect reach the notification center and alerts. */
export function startUsageResetNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
  m: MessageResolver,
): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  const observe = (environmentId: EnvironmentId) => {
    const sources = registry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.usageLimitSources;
    if (!sources) return;
    const seen = new Set(readLocalStorageValue(SEEN_STORAGE_KEY, [], SeenSchema));
    const notices = usageResetNotices(environmentId, sources, seen, Date.now());
    if (notices.length === 0) return;
    writeLocalStorageValue(
      SEEN_STORAGE_KEY,
      (current) =>
        [...current, ...notices.map(({ item }) => item.id.slice("usage-reset:".length))].slice(
          -MAX_SEEN,
        ),
      [],
      SeenSchema,
    );
    for (const notice of notices) {
      recordNotificationCenterItem(notice.item);
      if (notice.announce) announce(router, notice, m);
    }
  };
  const sync = () => {
    const ids = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    for (const [environmentId, stop] of watched) {
      if (ids.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
    for (const environmentId of ids) {
      if (watched.has(environmentId)) continue;
      watched.set(
        environmentId,
        registry.subscribe(
          serverEnvironment.configValueAtom(environmentId),
          () => observe(environmentId),
          { immediate: true },
        ),
      );
    }
  };
  const unsubscribe = registry.subscribe(environmentSummaries.environmentIdsAtom, sync, {
    immediate: true,
  });
  return () => {
    unsubscribe();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}

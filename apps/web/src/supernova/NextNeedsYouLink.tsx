import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useRouter } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { T, Var } from "gt-react";

import { useNowMinute } from "../hooks/useNowMinute";
import { useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { nextThreadNeedingYou } from "./workspace.logic";

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * In the Needs you view, a thread that waits on you links to the next one that does, so the owner
 * can work through approvals and failures without going back to the sidebar.
 */
export function NextNeedsYouLink({ threadKey }: { threadKey: string | null }) {
  const router = useRouter();
  const threads = useQuietThreadShells();
  const nowMinute = useNowMinute();
  const next = nextThreadNeedingYou(threads, threadKey, keyOf, `${nowMinute}:00.000Z`);
  if (next === null) return null;
  return (
    <div className="chat-content-lane flex justify-end pb-1">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-primary hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        data-testid="supernova-next-needs-you"
        onClick={() =>
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(next.environmentId, next.id)),
          })
        }
      >
        <T>
          Next · <Var>{next.title}</Var>
        </T>
        <ChevronRightIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}

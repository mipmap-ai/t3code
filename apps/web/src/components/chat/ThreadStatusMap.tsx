import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { statusMapConnection, type ThreadStatusMap } from "@t3tools/contracts/statusMap";
import { hostedThreadLink, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useWorkflowThreadOpen } from "../workflows/useWorkflowThreadOpen";
import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { createContext, use, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "../ui/dialog";
import { HiddenThreadContext } from "./backgroundThread";

type Node = ThreadStatusMap["nodes"][number];
const colors = {
  you: "bg-warning",
  move: "bg-info",
  held: "bg-destructive",
  done: "bg-success",
  snz: "bg-muted-foreground",
};
const order = ["you", "move", "held", "done", "snz"];
const MapContext = createContext<{
  map: ThreadStatusMap | null;
  stale: boolean;
  current: string;
  panelRef: ScopedThreadRef;
  expand: () => void;
} | null>(null);

export function StatusMapHost({
  environmentId,
  threadId,
  children,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  children: ReactNode;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const allowed = useAtomValue(serverEnvironment.threadStatusMap.permissionAtom(environmentId));
  const hidden = use(HiddenThreadContext);
  const url = allowed && config && statusMapConnection(config.settings);
  const read = useAtomCommand(serverEnvironment.threadStatusMap, { reportFailure: false });
  const [result, setResult] = useState<{
    environmentId: EnvironmentId;
    url: string;
    map: ThreadStatusMap | null;
    stale: boolean;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const fetchMap = useEffectEvent((signal: AbortSignal) =>
    read({ environmentId, input: {} }, { signal }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the refresh timer and pending request scoped to the visible conversation.
  useEffect(() => {
    if (!url || hidden) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let busy = false;
    async function update() {
      if (!url || document.hidden || busy || controller.signal.aborted) return;
      busy = true;
      window.clearTimeout(timer);
      const response = await fetchMap(controller.signal);
      busy = false;
      if (controller.signal.aborted) return;
      const map = response._tag === "Success" ? response.value : null;
      setResult((prev) => ({
        environmentId,
        url,
        map: map ?? (prev?.environmentId === environmentId && prev.url === url ? prev.map : null),
        stale: !map,
      }));
      timer = window.setTimeout(update, map ? 10000 : 30000);
    }
    void update();
    document.addEventListener("visibilitychange", update);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [environmentId, url, hidden]);
  const snapshot = result?.environmentId === environmentId && result.url === url ? result : null;
  const value = url
    ? {
        map: snapshot?.map ?? null,
        stale: snapshot?.stale ?? false,
        current: hostedThreadLink({ environmentId, threadId }),
        panelRef: { environmentId, threadId },
        expand: () => setOpen(true),
      }
    : null;
  return (
    <MapContext value={value}>
      {children}
      {value && open && !hidden ? <StatusDialog close={() => setOpen(false)} /> : null}
    </MapContext>
  );
}

function useLabels() {
  const gt = useGT();
  return {
    you: gt`Needs you`,
    move: gt`Moving`,
    held: gt`Held up`,
    done: gt`Finished`,
    snz: gt`Snoozed`,
  };
}
export function StatusMiniMap({ compact = false }: { compact?: boolean }) {
  const value = use(MapContext);
  const gt = useGT();
  const labels = useLabels();
  if (!value) return null;
  const { map, current, stale, expand } = value;
  const nodes =
    map?.nodes.toSorted((a, b) => order.indexOf(a.state) - order.indexOf(b.state)) ?? [];
  const count = (state: Node["state"]) => nodes.filter((n) => n.state === state).length;
  const incomplete = map?.macs.some((m) => !m.reachable || m.partial);
  const status = stale
    ? gt`Offline`
    : incomplete
      ? gt`Partial`
      : !map
        ? gt`Loading…`
        : nodes.length === 0
          ? gt`No open threads`
          : String(count("you"));
  const here = nodes.find((n) => n.link === current);
  const tiles = nodes.slice(0, compact ? 12 : 48);
  if (here && !tiles.includes(here)) tiles[tiles.length - 1] = here;
  return (
    <button
      type="button"
      aria-label={gt`Open status map`}
      aria-description={map && !stale && !incomplete ? labels.you + " · " + status : status}
      onClick={expand}
      className={
        compact
          ? "flex h-8 cursor-pointer items-center gap-1 text-xs text-warning-foreground"
          : "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg p-2 text-xs hover:bg-accent"
      }
    >
      {!compact && (
        <span className="flex w-full justify-between">
          <strong>{gt`All threads`} ↗</strong>
          <span className="text-warning-foreground">
            {map && !stale && !incomplete ? labels.you + " · " : ""}
            {status}
          </span>
        </span>
      )}
      {tiles.length > 0 && (
        <span
          className={
            compact
              ? "grid h-4 w-10 grid-flow-col grid-rows-2 gap-px"
              : "grid h-10 w-full grid-flow-col gap-0.5"
          }
          style={
            compact
              ? undefined
              : { gridTemplateRows: `repeat(${Math.ceil(tiles.length / 12)},1fr)` }
          }
        >
          {tiles.map((n) => (
            <span
              key={n.id}
              className={`rounded-xs ${colors[n.state]} ${n === here ? "ring-1 ring-foreground ring-inset" : "opacity-65"}`}
            />
          ))}
        </span>
      )}
      {compact ? (
        status
      ) : (
        <>
          <span className="flex w-full flex-wrap justify-between gap-1 text-muted-foreground">
            {(["move", "held", "done", "snz"] as const)
              .filter((k) => count(k))
              .map((k) => (
                <span key={k}>
                  {count(k)} {labels[k]}
                </span>
              ))}
          </span>
          {here && (
            <span>
              {gt`This thread`} · {labels[here.state]}
            </span>
          )}
        </>
      )}
    </button>
  );
}

function StatusDialog({ close }: { close: () => void }) {
  const value = use(MapContext);
  const gt = useGT();
  const labels = useLabels();

  const [group, setGroup] = useState<"state" | "project" | "mac">("state");
  const [selection, select] = useState<string | null>(null);
  if (!value) return null;
  const { map, stale, current } = value;
  const nodes = map?.nodes ?? [];
  const selected = nodes.find((n) => n.id === selection);
  const missing = map?.macs.filter((m) => !m.reachable || m.partial).map((m) => m.name);
  const target = selected ? parseThreadLinkHref(selected.link) : null;
  const groups = { state: gt`By status`, project: gt`By project`, mac: gt`By Mac` };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{gt`Status map`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="mb-3 text-xs text-muted-foreground">
            {map
              ? new Date(map.at).toLocaleString()
              : stale
                ? gt`Status unavailable`
                : gt`Loading…`}{" "}
            {stale && map ? gt`Last known status` : null}{" "}
            {missing?.length ? gt`Incomplete data for ${{ machines: missing.join(", ") }}` : null}
          </div>
          {selected ? (
            <div className="space-y-3">
              <button type="button" onClick={() => select(null)}>
                ← {gt`All threads`}
              </button>
              <h3 className="font-semibold">{selected.title}</h3>
              <p>
                {selected.project} · {selected.mac} · {labels[selected.state]}
              </p>
              {[...new Set([selected.line, selected.now, selected.waiting, selected.next])]
                .filter(Boolean)
                .map((line) => (
                  <p key={line}>{line}</p>
                ))}
              {target?.environmentId && (
                <OpenStatusThread
                  panelRef={value.panelRef}
                  target={{ environmentId: target.environmentId, threadId: target.threadId }}
                  title={selected.title}
                  close={close}
                />
              )}
            </div>
          ) : map && nodes.length ? (
            <>
              <div className="mb-3 flex gap-2">
                {(["state", "project", "mac"] as const).map((k) => (
                  <button
                    type="button"
                    key={k}
                    aria-pressed={k === group}
                    className="cursor-pointer rounded-md px-2 py-1 aria-pressed:bg-accent"
                    onClick={() => setGroup(k)}
                  >
                    {groups[k]}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {nodes
                  .toSorted((a, b) =>
                    group === "state"
                      ? order.indexOf(a.state) - order.indexOf(b.state)
                      : a[group].localeCompare(b[group]),
                  )
                  .map((n) => (
                    <button
                      type="button"
                      key={n.id}
                      onClick={() => select(n.id)}
                      className="cursor-pointer rounded-lg border p-2 text-left hover:bg-accent aria-current:border-primary"
                      aria-current={n.link === current}
                    >
                      <span className="block truncate text-xs text-muted-foreground">
                        <span
                          className={`mr-1 inline-block size-2 rounded-full ${colors[n.state]}`}
                        />
                        {labels[n.state]} · {group === "mac" ? n.mac : n.project}
                      </span>
                      <span className="block truncate">{n.title}</span>
                    </button>
                  ))}
              </div>
            </>
          ) : map ? (
            gt`No open threads`
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function OpenStatusThread({
  panelRef,
  target,
  title,
  close,
}: {
  panelRef: ScopedThreadRef;
  target: ScopedThreadRef;
  title: string;
  close: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { open, label } = useWorkflowThreadOpen(panelRef.environmentId, target.environmentId);
  if (open === "unavailable") return <p>{gt`Connect to this Mac to open the thread.`}</p>;
  return (
    <button
      type="button"
      className="cursor-pointer text-primary"
      onClick={() => {
        close();
        if (open === "linked" && label !== null) {
          openLinkedThreadRead({
            panelRef,
            target: { ...target, viaEnvironmentId: panelRef.environmentId, label, title },
            intent: "primary",
            navigate,
          });
        } else {
          void navigate({ to: "/$environmentId/$threadId", params: target });
        }
      }}
    >
      {gt`Open thread`} ↗
    </button>
  );
}

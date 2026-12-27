import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  type McpAppHost,
} from "@t3tools/client-runtime/mcp-apps";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";
import { injectMcpAppCsp, injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import { requestConfirmDialog } from "~/confirmDialog";
import { APP_VERSION } from "~/branding";
import { isElectron } from "~/env";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { readEnvironment } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { attachMcpAppDocumentLink } from "./mcpAppDocumentLink";
import { attachMcpAppWheelZoom } from "./mcpAppWheelZoom";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  statusMapConnection,
  type StatusAppInput,
  type StatusAppResult,
  type ThreadStatusMap,
} from "@t3tools/contracts/statusMap";
import { hostedThreadLink, parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
      {value && open && !hidden ? (
        <StatusDialog
          key={JSON.stringify([environmentId, threadId, url])}
          panelRef={value.panelRef}
          close={() => setOpen(false)}
        />
      ) : null}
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

function StatusDialog({ panelRef, close }: { panelRef: ScopedThreadRef; close: () => void }) {
  const gt = useGT();
  const { environmentId } = panelRef;
  const theme = useHtmlRenderTheme();
  const navigate = useNavigate();
  const linked = useLinkedEnvironments(environmentId);
  const read = useAtomCommand(serverEnvironment.threadStatusApp, { reportFailure: false });
  const [page, setPage] = useState<StatusAppResult | null>();
  const [unavailable, setUnavailable] = useState(false);
  const active = useRef<McpAppHost | null>(null);
  const [proof] = useState(randomUUID);
  const live = useStableCallback(() => ({ read, theme, linked, navigate, close }));
  const request = useStableCallback(async (input: StatusAppInput, signal: AbortSignal) => {
    const res = await live().read({ environmentId, input }, { signal });
    return res._tag === "Success" ? res.value : null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetch the bot document only for the lifetime of the expanded view.
  useEffect(() => {
    const controller = new AbortController();
    void request({ action: "open" }, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPage(result?.html ? result : null);
    });
    return () => controller.abort();
  }, [request]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the separate bot document with Ultra's theme.
  useEffect(() => {
    active.current?.updateHostContext();
  });

  const attach = useStableCallback((frame: HTMLIFrameElement) => {
    if (!page?.html) return;
    const controller = new AbortController();
    const { signal } = controller;
    let detachZoom: (() => void) | undefined;
    const link = attachMcpAppDocumentLink(
      frame,
      proof,
      (data) => host.receive(data),
      () => setPage(null),
    );
    const refuse = (): never => {
      throw new McpAppHostRefusal({ message: "Unavailable in the status map." });
    };
    const requireClick = () => {
      if (signal.aborted || document.activeElement !== frame || !navigator.userActivation?.isActive)
        refuse();
    };
    let snapshot = page.structuredContent;
    const host = makeMcpAppHost({
      app: {
        server: "status-bot",
        tool: "live_status",
        resourceUri: "ui://status-bot/map.html",
        attachmentId: proof,
      },
      hostVersion: APP_VERSION,
      post: link.post,
      hostContext: () => ({
        theme: live().theme.appearance,
        styles: { variables: mcpAppStyleVariables(live().theme.variables) },
        displayMode: "inline",
        availableDisplayModes: ["inline"],
        platform: isElectron ? "desktop" : "web",
        containerDimensions: { width: frame.clientWidth, height: frame.clientHeight },
      }),
      callTool: async ({ name, arguments: args }) => {
        if (typeof args.map !== "string" || args.map !== snapshot.id) return refuse();
        let input: StatusAppInput;
        if (name === "refresh_status") {
          input = {
            action: "refresh",
            map: args.map,
            ...(typeof args.since === "number" ? { since: args.since } : {}),
          };
        } else if (name === "tap" && typeof args.fix === "string") {
          requireClick();
          const nodes = snapshot.nodes;
          if (!Array.isArray(nodes)) return refuse();
          const fix = nodes
            .flatMap((node) =>
              node && typeof node === "object" && "fixes" in node && Array.isArray(node.fixes)
                ? node.fixes
                : [],
            )
            .find(
              (item) => item && typeof item === "object" && "id" in item && item.id === args.fix,
            );
          if (!fix || typeof fix !== "object" || !("label" in fix) || typeof fix.label !== "string")
            return refuse();
          const detail = "detail" in fix && typeof fix.detail === "string" ? fix.detail : "";
          if (
            !(await requestConfirmDialog([fix.label, detail].filter(Boolean).join("\n"))) ||
            signal.aborted ||
            snapshot.id !== args.map
          )
            return refuse();
          input = { action: "tap", map: args.map, fix: args.fix };
        } else return refuse();
        const result = await request(input, signal);
        if (!result || signal.aborted) return refuse();
        if (input.action === "refresh") snapshot = result.structuredContent;
        return { content: [], structuredContent: result.structuredContent };
      },
      openLink: async (url) => {
        requireClick();
        const target = parseThreadLinkHref(url);
        if (!target?.environmentId) return refuse();
        const ref = { environmentId: target.environmentId, threadId: target.threadId };
        const own = readEnvironment(ref.environmentId);
        const label = live().linked.get(ref.environmentId);
        const mode = resolveLinkedThreadOpen({
          environmentId: ref.environmentId,
          viaEnvironmentId: environmentId,
          own: own ? { connected: own.connection.phase === "connected" } : undefined,
          linked: label !== undefined,
        });
        if (mode === "unavailable") {
          setUnavailable(true);
          return;
        }
        live().close();
        if (mode === "linked" && label !== undefined) {
          openLinkedThreadRead({
            panelRef,
            target: { ...ref, viaEnvironmentId: environmentId, label, title: null },
            intent: "primary",
            navigate: live().navigate,
          });
        } else await live().navigate({ to: "/$environmentId/$threadId", params: ref });
      },
      readResource: refuse,
      sendMessage: refuse,
      downloadFile: refuse,
      updateModelContext: refuse,
      requestDisplayMode: async () => "inline",
      onRequestTeardown: () => live().close(),
      onSizeChanged: () => {},
      onWheelZoomReady: (zoom) => {
        detachZoom?.();
        detachZoom = attachMcpAppWheelZoom(frame, zoom);
      },
    });
    active.current = host;
    host.setToolCall({
      arguments: {},
      result: { content: [], structuredContent: page.structuredContent },
    });
    frame.srcdoc = injectMcpAppDocumentBootstrap(injectMcpAppCsp(page.html, undefined), proof);
    return () => {
      controller.abort();
      active.current = null;
      detachZoom?.();
      link.dispose();
      host.dispose();
    };
  });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{gt`Status map`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {unavailable ? <p>{gt`Connect to this Mac to open the thread.`}</p> : null}
          {page ? (
            <iframe
              ref={attach}
              title={gt`Status map`}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              className="block h-[min(75dvh,52rem)] w-full border-0"
            />
          ) : (
            <p>{page === null ? gt`Status unavailable` : gt`Loading…`}</p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

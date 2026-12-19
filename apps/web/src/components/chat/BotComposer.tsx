import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  activeSentBotMessage,
  botMessage,
  botChoices,
  botSettings,
  composerBots,
  matchingBots,
  shouldNavigateAfterBotSend,
  type BotChoice,
  type SentBotMessage,
} from "@t3tools/client-runtime/bot-editor";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  LockKeyholeIcon,
  XIcon,
} from "lucide-react";
import { createContext, useContext, useRef, useState } from "react";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";

const bots = composerBots(serverEnvironment);

export function useBotComposer(owner: string) {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (e) => e.connection.phase === "connected" && e.serverConfig,
  );
  const entries = useAtomValue(bots(JSON.stringify(connected.map((e) => e.environmentId))));
  const choices = botChoices(entries, connected, useProjects());
  const [selection, setSelection] = useState<{ owner: string; choice: BotChoice } | null>(null);
  const [sent, setSent] = useState<SentBotMessage | null>(null);
  const selected = selection?.owner === owner ? selection.choice : undefined;
  const lastSent = activeSentBotMessage(sent, owner);
  const current = selected && choices.find((c) => c.key === selected.key);
  const gt = useGT();
  const reason =
    !current || !current.project
      ? gt`Bot or project unavailable`
      : !current.bot.enabled
        ? gt`Paused`
        : null;
  const command = useAtomCommand(serverEnvironment.botCommand);
  const navigate = useNavigate();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const select = (choice?: BotChoice) => setSelection(choice ? { owner, choice } : null);
  const openLastSent = () => {
    if (!lastSent) return;
    setSent((prev) => (prev?.owner === owner ? null : prev));
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: lastSent.environmentId, threadId: lastSent.threadId },
    });
  };
  const dismissLastSent = () => {
    setSent((prev) => (prev?.owner === owner ? null : prev));
  };
  const send = async (
    text: string,
    clear: () => void,
    source?: { title: string; id: string; environmentId: EnvironmentId },
  ) => {
    if (!current || reason || pending.current) return;
    pending.current = true;
    setBusy(true);
    const dispatch = async () => {
      const { environmentId, bot } = current;
      const result = await command({
        environmentId,
        input: botMessage(bot.id, text, source),
      });
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Bots`,
          description: String(squashAtomCommandFailure(result)),
        });
        return;
      }
      const threadId = result.value.threadId;
      if (!threadId) return;
      clear();
      setSelection((prev) => (prev?.owner === owner ? null : prev));
      if (shouldNavigateAfterBotSend(source)) {
        await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
        return;
      }
      setSent({
        owner,
        environmentId,
        threadId,
        botName: bot.name,
        environment: current.environment,
      });
      const toastId = toastManager.add({
        type: "success",
        title: gt`Sent to ${{ name: bot.name }}`,
        actionProps: {
          children: gt`View thread`,
          onClick: () => {
            toastManager.close(toastId);
            setSent((prev) => (prev?.owner === owner ? null : prev));
            void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
          },
        },
      });
    };
    await dispatch()
      .catch((error: unknown) => {
        toastManager.add({ type: "error", title: gt`Bots`, description: String(error) });
      })
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };
  return {
    choices,
    selected: current ?? selected,
    lastSent,
    reason,
    select,
    openLastSent,
    dismissLastSent,
    busy,
    send,
  };
}

export const BotComposerContext = createContext<ReturnType<typeof useBotComposer> | null>(null);

export function BotComposerStack({
  value,
  children,
}: {
  value: ReturnType<typeof useBotComposer>;
  children: React.ReactNode;
}) {
  const gt = useGT();
  return (
    <BotComposerContext value={value}>
      <div
        data-chat-composer-stack="true"
        className="group/composer-stack pointer-events-auto relative z-10 mx-auto w-full max-w-(--chat-content-max-width)"
      >
        {value.lastSent && !value.selected && (
          <div data-sent-bot-chip="true" className="mb-1.5 flex items-center justify-start px-1">
            <div className="inline-flex max-w-full items-center gap-1 rounded-full border border-border/80 bg-card/95 py-1 pl-2.5 pr-1 text-xs shadow-xs backdrop-blur-xs">
              <button
                type="button"
                className="inline-flex min-w-0 items-center gap-1.5 text-left text-foreground transition-colors hover:text-info-foreground"
                onClick={value.openLastSent}
              >
                <BotIcon className="size-3.5 shrink-0 text-info-foreground" />
                <span className="truncate font-medium">
                  {gt`Sent to ${{ name: value.lastSent.botName }}`}
                </span>
                <span className="shrink-0 text-muted-foreground">·</span>
                <span className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">
                  {gt`View thread`}
                  <ArrowUpRightIcon className="size-3" />
                </span>
              </button>
              <button
                type="button"
                aria-label={gt`Dismiss`}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={value.dismissLastSent}
              >
                <XIcon className="size-3" />
              </button>
            </div>
          </div>
        )}
        {children}
      </div>
    </BotComposerContext>
  );
}

export function BotLock({ label }: { label: string }) {
  const gt = useGT();
  const reason = gt`This setting is fixed by the Bot. Select No Bot to change it.`;
  return (
    <Popover>
      <PopoverTrigger title={reason} className="inline-flex min-w-0 items-center">
        <span className="relative inline-flex size-5 shrink-0 items-center">
          <BotIcon className="size-4 text-info-foreground" />
          <LockKeyholeIcon className="absolute bottom-0 right-0 size-3 fill-warning-foreground text-background" />
        </span>
        <span className="ml-1 truncate">{label}</span>
      </PopoverTrigger>
      <PopoverPopup width="sm" side="top">
        <p className="break-words text-xs">{label}</p>
        <p className="mt-1 text-xs">{reason}</p>
      </PopoverPopup>
    </Popover>
  );
}

export function BotPicker() {
  const state = useContext(BotComposerContext);
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (!state) return null;
  const { choices, selected, busy, select } = state;
  const results = matchingBots(choices, query);
  const pick = (choice?: BotChoice) => {
    select(choice);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setQuery("");
      }}
    >
      <PopoverTrigger
        disabled={busy}
        data-composer-context-control
        className="inline-flex min-h-6 min-w-0 shrink-0 items-center"
      >
        <BotIcon className={selected ? "size-4 text-info-foreground" : "size-4"} />
        <span className="mx-1 max-w-28 truncate">{selected?.bot.name ?? gt`No Bot`}</span>
        <ChevronDownIcon className="size-3" />
      </PopoverTrigger>
      <PopoverPopup side="top" width="md" padding="compact">
        <div className="px-2 pb-1">
          <Input
            size="sm"
            autoFocus
            placeholder={gt`Search Bots`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const first = results.find((c) => c.bot.enabled && c.project);
                if (first) pick(first);
              }
            }}
          />
        </div>
        <div className="max-h-64 overflow-y-auto">
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-accent"
            onClick={() => pick()}
          >
            {gt`No Bot`}
            {!selected && <CheckIcon className="size-4" />}
          </button>
          {results.map((c) => (
            <button
              type="button"
              key={c.key}
              disabled={!c.project || !c.bot.enabled}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent disabled:opacity-60"
              onClick={() => pick(c)}
            >
              <BotIcon className="size-4 shrink-0 text-info-foreground" />
              <span className="min-w-0">
                <span className="block truncate">{c.bot.name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {c.environment} · {c.project ?? gt`Bot or project unavailable`}
                  {!c.bot.enabled && " · " + gt`Paused`}
                </span>
              </span>
              {selected?.key === c.key && <CheckIcon className="size-4" />}
            </button>
          ))}
          {!results.length && (
            <p className="px-3 py-2 text-xs text-muted-foreground">{gt`No Bots found`}</p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function BotControls({ showPicker }: { showPicker: boolean }) {
  const state = useContext(BotComposerContext);
  if (!state?.selected) return null;
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs">
      {showPicker && <BotPicker />}
      <BotLock label={botSettings(state.selected.bot)} />
    </div>
  );
}

export function BotSend({
  reason,
  disabled,
  send,
}: {
  reason: string | null;
  disabled: boolean;
  send: () => void;
}) {
  const gt = useGT();
  const state = useContext(BotComposerContext);
  return (
    <>
      {reason && <span className="text-xs text-destructive">{reason}</span>}
      <Button
        type="button"
        size="sm"
        disabled={disabled || !!reason || state?.busy}
        onClick={send}
      >{gt`Send`}</Button>
    </>
  );
}

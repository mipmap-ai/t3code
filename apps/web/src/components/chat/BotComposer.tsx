import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  activeSentBotMessage,
  botEmptyLabels,
  botEmptyState,
  botMessage,
  botMessageFailure,
  botChoices,
  botSendRequest,
  composerBots,
  groupBotChoices,
  matchingBots,
  rememberRecentBot,
  shouldNavigateAfterBotSend,
  type BotChoice,
  type BotSendRequest,
  type SentBotMessage,
} from "@t3tools/client-runtime/bot-editor";
import {
  applyBotPreferences,
  botChipSummary,
  botInstallations,
  isBotHostRemembered,
  isUsableBotChoice,
} from "@t3tools/client-runtime/bot-preferences";
import { avatarAsset, avatarCharacter } from "@t3tools/client-runtime/bot-portal";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  GlobeIcon,
  LockKeyholeIcon,
  SettingsIcon,
  StarIcon,
  XIcon,
} from "lucide-react";
import { createContext, useContext, useRef, useState, type RefObject } from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { useBotPreferences } from "~/state/botPreferences";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { portalArt } from "./botPortalArt";

const bots = composerBots(serverEnvironment);
const RecentBots = Schema.Array(Schema.String);
const NO_RECENT_BOTS: typeof RecentBots.Type = [];

export function useBotComposer(owner: string, currentEnvironmentId?: EnvironmentId | null) {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (e) => e.connection.phase === "connected" && e.serverConfig,
  );
  const entries = useAtomValue(bots(JSON.stringify(connected.map((e) => e.environmentId))));
  const choices = botChoices(entries, connected, useProjects(), currentEnvironmentId);
  const [recent, setRecent] = useLocalStorage("t3code.recentBots", NO_RECENT_BOTS, RecentBots);
  const { preferences, togglePin, rememberHost, setHostRemembered } = useBotPreferences();
  const [selection, setSelection] = useState<{ owner: string; choice: BotChoice } | null>(null);
  const [sent, setSent] = useState<SentBotMessage | null>(null);
  const selected = selection?.owner === owner ? selection.choice : undefined;
  const lastSent = activeSentBotMessage(sent, owner);
  const current = selected && choices.find((c) => c.key === selected.key);
  const gt = useGT();
  const messages = useMessages();
  const paused = !!current?.project && !current.bot.enabled;
  const reason =
    !current || !current.project
      ? gt`Bot or project unavailable`
      : paused
        ? gt`${{ name: current.bot.name }} is paused. Clear it or choose another Bot.`
        : null;
  const command = useAtomCommand(serverEnvironment.botCommand);
  const navigate = useNavigate();
  const pending = useRef(false);
  // The last send the host didn't confirm; sending that same message again reuses its identity.
  const unconfirmed = useRef<BotSendRequest | null>(null);
  const focusComposer: RefObject<(() => void) | null> = useRef(null);
  const [busy, setBusy] = useState(false);
  const select = (choice?: BotChoice) => {
    setSelection(choice ? { owner, choice } : null);
    if (choice) rememberHost(choice);
  };
  const openLastSent = () => {
    if (!lastSent) return;
    setSent((prev) => (prev?.owner === owner ? null : prev));
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: lastSent.environmentId, threadId: lastSent.threadId },
    });
  };
  const editBot = (choice: Pick<BotChoice, "environmentId" | "bot">) => {
    void navigate({
      to: "/settings/bots",
      search: { environmentId: choice.environmentId, botId: choice.bot.id },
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
    const resendIsSafe = current.messageRequests === true;
    const dispatch = async () => {
      const { environmentId, bot } = current;
      const request = botSendRequest(
        unconfirmed.current,
        { owner, botKey: current.key, text, sourceId: source?.id },
        SecureRandom.uuidV4Unsafe,
      );
      unconfirmed.current = request;
      const result = await command({
        environmentId,
        input: botMessage(bot.id, text, source, request.requestId),
      });
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Bots`,
          description: botMessageFailure(squashAtomCommandFailure(result), messages, resendIsSafe),
        });
        return;
      }
      const threadId = result.value.threadId;
      if (!threadId) return;
      if (unconfirmed.current === request) unconfirmed.current = null;
      setRecent((prev) => rememberRecentBot(prev, current.logicalBotId));
      clear();
      setSelection((prev) => (prev?.owner === owner ? null : prev));
      if (shouldNavigateAfterBotSend(source)) {
        await navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
        return;
      }
      // The chip above the composer confirms the send and names where it went; no toast too.
      setSent({
        owner,
        environmentId,
        threadId,
        botName: bot.name,
        environment: current.environment,
        remote: current.remote,
      });
    };
    await dispatch()
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Bots`,
          description: botMessageFailure(error, messages, resendIsSafe),
        });
      })
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };
  return {
    choices,
    recent,
    preferences,
    togglePin,
    installations: botInstallations(choices, current ?? selected),
    hostRemembered: isBotHostRemembered(preferences, (current ?? selected)?.logicalBotId ?? ""),
    setHostRemembered: (remember: boolean) => {
      const choice = current ?? selected;
      if (choice) setHostRemembered(choice, remember);
    },
    editBot,
    selected: current ?? selected,
    paused,
    lastSent,
    reason,
    select,
    focusComposer,
    openLastSent,
    dismissLastSent,
    busy,
    send,
  };
}

/** A Bot's portrait: its generated still when it has one, otherwise its stock character. */
export function BotAvatar({
  environmentId,
  bot,
  className,
}: {
  environmentId: EnvironmentId | null;
  bot: Pick<UltraBot, "name" | "avatarDescription" | "avatar">;
  className?: string;
}) {
  const still = useAssetUrlState(environmentId, bot.avatar ? avatarAsset(bot.avatar.still) : null);
  const stock = portalArt[avatarCharacter(bot.avatarDescription, bot.name)].idleStill;
  return (
    <img
      alt=""
      data-bot-avatar=""
      src={still._tag === "Success" ? still.url : stock}
      className={cn("size-6 shrink-0 rounded-full bg-muted object-cover", className)}
    />
  );
}

/** Names the host a Bot runs on, marked when it is not this composer's own machine. */
function BotHost({ choice }: { choice: Pick<BotChoice, "environment" | "remote"> }) {
  const gt = useGT();
  return (
    <span
      className="inline-flex min-w-0 items-center gap-0.5"
      data-bot-remote={choice.remote || undefined}
    >
      {choice.remote && (
        <GlobeIcon
          role="img"
          aria-label={gt`Remote`}
          className="size-3 shrink-0 text-info-foreground"
        />
      )}
      <span className="truncate">{choice.environment}</span>
    </span>
  );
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
                {value.lastSent.remote && (
                  <GlobeIcon
                    aria-label={gt`Remote`}
                    className="size-3 shrink-0 text-info-foreground"
                  />
                )}
                <span className="truncate font-medium">
                  {gt`Sent to ${{ name: value.lastSent.botName }} on ${{ host: value.lastSent.environment }}`}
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
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const picked = useRef(false);
  if (!state) return null;
  const { choices, recent, preferences, togglePin, selected, paused, busy, select } = state;
  const groups = applyBotPreferences(
    groupBotChoices(matchingBots(choices, query), recent),
    preferences,
  );
  const usable = groups.filter((group) => group.primary.project);
  const empty = groups.length === 0 ? botEmptyState(choices, query) : null;
  const pick = (choice?: BotChoice) => {
    picked.current = true;
    select(choice);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setQuery("");
        setActive(0);
      }}
    >
      <PopoverTrigger
        disabled={busy}
        data-composer-context-control
        data-bot-picker-trigger
        className="inline-flex min-h-6 min-w-0 shrink-0 items-center"
      >
        {selected ? (
          <BotAvatar environmentId={selected.environmentId} bot={selected.bot} className="size-4" />
        ) : (
          <BotIcon className="size-4" />
        )}
        <span className="mx-1 max-w-28 truncate">{selected?.bot.name ?? gt`Choose Bot`}</span>
        {paused && <span className="mr-1 text-warning-foreground">{gt`Paused`}</span>}
        <ChevronDownIcon className="size-3" />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        width="md"
        padding="compact"
        // A pick returns the caret to the message so typing carries on; Escape returns to the trigger.
        finalFocus={() => {
          if (!picked.current) return true;
          picked.current = false;
          const focus = state.focusComposer.current;
          if (!focus) return true;
          focus();
          return false;
        }}
      >
        <div className="px-2 pb-1">
          <Input
            size="sm"
            autoFocus
            placeholder={gt`Search Bots`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (!usable.length) return;
                const step = e.key === "ArrowDown" ? 1 : -1;
                setActive((index) => (index + step + usable.length) % usable.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                const target = usable[Math.min(active, usable.length - 1)];
                if (target) pick(target.primary);
              }
            }}
          />
        </div>
        <div className="max-h-64 overflow-y-auto" role="listbox" aria-label={gt`Bots`}>
          <button
            type="button"
            className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-accent"
            onClick={() => pick()}
          >
            <XIcon className="size-4 shrink-0 text-muted-foreground" />
            {selected ? gt`Clear Bot` : gt`No Bot`}
            {!selected && <CheckIcon className="size-4" />}
          </button>
          {groups.map((group) => {
            const c = group.primary;
            const highlighted = usable[active] === group;
            return (
              <div
                key={group.logicalBotId}
                role="option"
                aria-selected={highlighted}
                data-bot-group={group.logicalBotId}
                className={cn("px-1", highlighted && "bg-accent")}
              >
                <div className="flex items-center">
                  <button
                    type="button"
                    disabled={!c.project}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left text-sm hover:bg-accent disabled:opacity-60"
                    onClick={() => pick(c)}
                  >
                    <BotAvatar environmentId={c.environmentId} bot={c.bot} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{c.bot.name}</span>
                      <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                        <BotHost choice={c} />
                        <span className="shrink-0">·</span>
                        <span className="truncate">
                          {c.project ?? gt`Bot or project unavailable`}
                        </span>
                      </span>
                    </span>
                    {selected?.key === c.key && <CheckIcon className="size-4" />}
                  </button>
                  <button
                    type="button"
                    data-bot-pin={group.logicalBotId}
                    aria-pressed={group.pinned}
                    aria-label={
                      group.pinned
                        ? gt`Unpin ${{ name: c.bot.name }}`
                        : gt`Pin ${{ name: c.bot.name }}`
                    }
                    className={cn(
                      "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                      group.pinned && "text-warning-foreground",
                    )}
                    onClick={() => togglePin(group.logicalBotId)}
                  >
                    <StarIcon className={cn("size-3.5", group.pinned && "fill-current")} />
                  </button>
                </div>
                {group.installations.length > 1 && (
                  <div
                    className="flex flex-wrap items-center gap-1 pb-2 pl-10 text-xs"
                    aria-label={gt`Choose a host for ${{ name: c.bot.name }}`}
                    role="group"
                  >
                    {group.installations.map((install) => (
                      <button
                        type="button"
                        key={install.key}
                        disabled={!install.project}
                        aria-pressed={selected?.key === install.key}
                        className={cn(
                          "inline-flex max-w-36 items-center rounded-full border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-60",
                          selected?.key === install.key && "border-info-foreground",
                        )}
                        onClick={() => pick(install)}
                      >
                        <BotHost choice={install} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {empty && (
            <p className="px-3 py-2 text-xs text-muted-foreground">{m(botEmptyLabels[empty])}</p>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/**
 * The selected Bot's host, model and permissions as one chip. Opening it switches between the
 * hosts that run this Bot; model and permissions stay the Bot's saved settings, edited in Settings.
 */
export function BotChip() {
  const state = useContext(BotComposerContext);
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const picked = useRef(false);
  if (!state?.selected) return null;
  const { selected, installations, busy, select, editBot } = state;
  const summary = botChipSummary(selected, m);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={busy}
        data-composer-context-control
        data-bot-chip
        aria-label={gt`Where and how ${{ name: selected.bot.name }} runs`}
        // Phones wrap to a second line so the permissions stay readable; wide screens keep one.
        render={<Button size="xs-multiline" variant="outline" className="min-w-0 max-w-full" />}
      >
        {selected.remote && (
          <GlobeIcon aria-hidden className="size-3 shrink-0 text-info-foreground" />
        )}
        <span className="line-clamp-2 text-left sm:truncate">
          {summary.host + " · " + summary.model + " · " + summary.permissions}
        </span>
        <ChevronDownIcon className="size-3 shrink-0" />
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        width="md"
        padding="compact"
        // A host pick returns the caret to the message so typing carries on.
        finalFocus={() => {
          if (!picked.current) return true;
          picked.current = false;
          const focus = state.focusComposer.current;
          if (!focus) return true;
          focus();
          return false;
        }}
      >
        <p className="px-2 pb-1 text-xs font-medium text-muted-foreground">{gt`Runs on`}</p>
        <div role="radiogroup" aria-label={gt`Runs on`}>
          {installations.map((install) => {
            const checked = install.key === selected.key;
            return (
              <button
                type="button"
                role="radio"
                key={install.key}
                aria-checked={checked}
                disabled={!isUsableBotChoice(install)}
                data-bot-host={install.environmentId}
                className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent disabled:opacity-60"
                onClick={() => {
                  picked.current = true;
                  select(install);
                  setOpen(false);
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0">
                    <BotHost choice={install} />
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {!install.project
                      ? gt`Bot or project unavailable`
                      : install.bot.enabled
                        ? install.project
                        : gt`Paused`}
                  </span>
                </span>
                {checked && <CheckIcon className="size-4 shrink-0" />}
              </button>
            );
          })}
        </div>
        {installations.length > 1 && (
          <label className="mt-1 flex cursor-pointer items-center justify-between gap-3 border-t border-border px-2 py-2 text-xs">
            <span className="min-w-0">
              {gt`Remember ${{ host: selected.environment }} for ${{ name: selected.bot.name }}`}
            </span>
            <Switch
              size="sm"
              checked={state.hostRemembered}
              aria-label={gt`Remember host`}
              onCheckedChange={(checked) => state.setHostRemembered(Boolean(checked))}
            />
          </label>
        )}
        <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border px-2 pt-2 text-xs">
          <dt className="text-muted-foreground">{gt`Model`}</dt>
          <dd className="truncate">{summary.model}</dd>
          <dt className="text-muted-foreground">{gt`Permissions`}</dt>
          <dd className="truncate">{summary.permissions}</dd>
        </dl>
        <p className="px-2 pt-2 text-xs text-muted-foreground">
          {gt`Model and permissions come from ${{ name: selected.bot.name }}'s saved settings.`}
        </p>
        <div className="px-1 pt-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="w-full justify-start"
            onClick={() => {
              setOpen(false);
              editBot(selected);
            }}
          >
            <SettingsIcon className="size-4" />
            {gt`Edit Bot`}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function BotControls({ showPicker }: { showPicker: boolean }) {
  const state = useContext(BotComposerContext);
  const gt = useGT();
  if (!state?.selected) return null;
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs">
      {showPicker && <BotPicker />}
      <button
        type="button"
        aria-label={gt`Clear Bot`}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => {
          state.select();
          state.focusComposer.current?.();
        }}
      >
        <XIcon className="size-3" />
      </button>
      <BotChip />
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

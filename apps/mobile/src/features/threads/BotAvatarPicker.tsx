import { useEffect, useSyncExternalStore, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Image } from "expo-image";
import { useGT, useMessages } from "gt-react-native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot, UltraBotAvatarDraft } from "@t3tools/contracts/scheduledTask";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAvatarImage } from "./BotPortal";

import {
  avatarRender,
  subscribeAvatarRenders,
  applyAvatar,
  avatarTargets,
  avatarFailure,
  avatarPrepareSupport,
  AvatarHostOutdatedError,
  animationPreview,
  formatAvatarElapsed,
  runAvatarUndo,
} from "@t3tools/client-runtime/avatar-distribution";
import { attachmentEnvironment } from "../../state/attachments";
import { assetEnvironment } from "../../state/assets";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { useAtomValue } from "@effect/atom-react";
import { useEnvironments } from "../../state/environments";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { botChoices, composerBots } from "@t3tools/client-runtime/bot-editor";
const bots = composerBots(serverEnvironment);
function base(id: EnvironmentId) {
  const connection = appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(id));
  return connection._tag === "Some" ? connection.value.httpBaseUrl : undefined;
}

function Option({
  environmentId,
  attachmentId,
  option,
  selected,
  disabled,
  onChoose,
  background,
}: {
  environmentId: EnvironmentId;
  attachmentId: string;
  option: number;
  selected: boolean;
  disabled: boolean;
  onChoose: (option: number) => void;
  background: ReturnType<typeof useAvatarImage> | number | undefined;
}) {
  const gt = useGT();
  const source = useAvatarImage(environmentId, attachmentId);
  return (
    <Pressable
      accessibilityRole="radio"
      disabled={disabled}
      accessibilityLabel={gt`Option ${{ option }}`}
      accessibilityState={{ checked: selected, disabled }}
      onPress={() => onChoose(option)}
      style={{
        flex: 1,
        aspectRatio: 1,
        borderRadius: 12,
        overflow: "hidden",
        backgroundColor: "#0b1530",
        borderWidth: selected ? 2 : 1,
        borderColor: selected ? "#7affdc" : "#ba9bff44",
      }}
    >
      {background && <Image source={background} style={{ position: "absolute", inset: 0 }} />}
      {source && (
        <Image source={source} contentFit="cover" style={{ width: "100%", height: "100%" }} />
      )}
      <View
        style={{
          position: "absolute",
          left: 5,
          top: 5,
          width: 18,
          height: 18,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1.5,
          borderColor: selected ? "#7affdc" : "#d1def4",
          backgroundColor: "#0b1530",
        }}
      >
        {selected && (
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: "#7affdc" }} />
        )}
      </View>
    </Pressable>
  );
}

function useConnectedBots() {
  const environments = useEnvironments().environments.filter(
    (e) => e.connection.phase === "connected" && e.serverConfig,
  );
  const entries = useAtomValue(bots(JSON.stringify(environments.map((e) => e.environmentId))));
  return botChoices(entries, environments, []);
}

/** Carries out a chat request to undo this Bot's avatar on the other hosts this app reaches. */
export function AvatarUndoRunner({
  environmentId,
  bot,
}: {
  environmentId: EnvironmentId;
  bot: Pick<UltraBot, "id" | "previousAvatar">;
}) {
  const choices = useConnectedBots();
  const command = useAtomCommand(serverEnvironment.botCommand, { reportFailure: false });
  const request = bot.previousAvatar?.undo;
  const pending = request && !request.results ? request.id : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the request lives on the host; this sends RPCs to the hosts it names.
  useEffect(() => {
    if (pending) void runAvatarUndo({ command }, { environmentId, bot }, choices);
  }, [pending, environmentId, bot, choices, command]);
  return null;
}

/** The four stills an agent proposed in this thread. Choosing or refining happens in chat. */
export function BotAvatarPicker({
  environmentId,
  bot,
  draft,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  draft: UltraBotAvatarDraft;
}) {
  const gt = useGT();
  const m = useMessages();
  const choices = useConnectedBots();
  const background = useAvatarImage(environmentId, draft.background) ?? undefined;
  const source = choices.find((c) => c.environmentId === environmentId && c.bot.id === bot.id) ?? {
    environmentId,
    bot,
    environment: environmentId,
    key: JSON.stringify([environmentId, bot.id]),
  };
  const targets = avatarTargets(source, choices);
  const [keys, setKeys] = useState([source.key]);
  const [mode, setMode] = useState(0);
  const selectedTargets = targets.filter((t) => keys.includes(t.key));
  const count = selectedTargets.length;
  const missing = keys.length !== count;
  const localLabel = gt`This host`;
  const labels = [localLabel, gt`All ${{ count: targets.length }}`, gt`Custom`];
  function switchMode(index: number) {
    setMode(index);
    if (index !== 2) setKeys(index === 0 ? [source.key] : targets.map((t) => t.key));
  }
  function toggle(key: string) {
    setMode(2);
    setKeys((old) => (old.includes(key) ? old.filter((k) => k !== key) : [...old, key]));
  }
  const command = useAtomCommand(serverEnvironment.botCommand, { reportFailure: false });
  const sign = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const mint = useAtomCommand(attachmentEnvironment.createUploadUrl, { reportFailure: false });
  const remove = useAtomCommand(attachmentEnvironment.remove, { reportFailure: false });
  const [choice, setSelected] = useState<number>();
  const selected = choice ?? draft.selected;
  const prepared =
    draft.prepared && draft.prepared.option === selected ? draft.prepared.avatar : undefined;
  const preview =
    prepared?.clips.idle ?? prepared?.clips.work ?? prepared?.clips.reply ?? prepared?.clips.found;
  const [pending, setPending] = useState<"animate" | "save" | "discard">();
  const [failed, setFailed] = useState<{ error: unknown }>();
  const failure = failed && avatarFailure(failed.error, m);
  const support = avatarPrepareSupport(source);
  const busy = pending !== undefined;

  const update = async (option?: number, stillOnly = false) => {
    if (busy) return;
    setFailed(undefined);
    setPending(!option ? "discard" : stillOnly || prepared ? "save" : "animate");
    const apply = async () => {
      if (option) {
        await applyAvatar(
          { command, sign, mint, remove, base, request: (url, init) => fetch(url, init) },
          source,
          prepared || stillOnly ? selectedTargets : [source],
          draft,
          option,
          stillOnly,
        );
      } else {
        const result = await command({
          environmentId,
          input: { type: "avatar", id: bot.id, change: { action: "discard" } },
        });
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      }
    };
    try {
      await apply();
    } catch (error) {
      setFailed({ error });
    }
    setPending(undefined);
  };
  const render = useSyncExternalStore(subscribeAvatarRenders, () =>
    avatarRender(environmentId, bot.id),
  );
  const animating = animationPreview(bot);
  const inProgress = Boolean(render || animating);
  const [fallbackStartedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s elapsed timer while host animation or save is active.
  useEffect(() => {
    if (!inProgress) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [inProgress]);
  const locked = busy || inProgress;
  const elapsed = formatAvatarElapsed(draft.animation?.startedAt ?? fallbackStartedAt, now);
  const animatingOption = draft.animation?.option ?? selected;
  const hostFailure =
    draft.animation?.error !== undefined && draft.animation.option === selected
      ? avatarFailure(new Error(draft.animation.error), m)
      : undefined;
  const shown = inProgress ? undefined : (failure ?? hostFailure);
  const hint = render
    ? gt`Saving avatar…`
    : animating
      ? draft.animation?.stage === "saving"
        ? gt`Saving animation for option ${{ option: animatingOption ?? 1 }} (${{ elapsed }})…`
        : gt`Animating option ${{ option: animatingOption ?? 1 }} (${{ elapsed }})…`
      : support === "outdated"
        ? avatarFailure(new AvatarHostOutdatedError({ host: source.environment }), m).message
        : support === "unknown"
          ? gt`Waiting for this Bot’s host to connect.`
          : missing
            ? gt`A selected host disconnected. Reconnect or change the selection.`
            : (shown?.message ??
              (prepared
                ? preview
                  ? gt`Previewing animation. Apply when you’re ready.`
                  : gt`Still preview. Animation is unavailable on this host.`
                : gt`Choosing previews the animation first, which can take a few minutes. Nothing is applied until you confirm.`));
  return (
    <View
      accessibilityLabel={gt`Avatar options for ${{ name: bot.name }}`}
      style={{
        gap: 8,
        marginHorizontal: 16,
        marginBottom: 8,
        padding: 12,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: "#77ddff55",
        backgroundColor: "#131d36",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: "#e0edff" }}>
          {draft.description}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Discard avatar options`}
          hitSlop={8}
          onPress={() => void update()}
          disabled={busy || Boolean(render)}
        >
          <Text style={{ fontSize: 15, color: "#b9c8e6" }}>×</Text>
        </Pressable>
      </View>
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 8 }}>
        {draft.options.map((attachmentId, index) => (
          <Option
            key={attachmentId}
            environmentId={environmentId}
            attachmentId={
              selected === index + 1 && prepared ? (preview ?? prepared.still) : attachmentId
            }
            option={index + 1}
            background={background}
            selected={selected === index + 1}
            disabled={locked}
            onChoose={(value) => {
              setSelected(value);
              setFailed(undefined);
            }}
          />
        ))}
      </View>
      {(prepared || shown?.canUseStill) && (targets.length > 1 || missing) && (
        <View>
          <Text style={{ color: "#e0edff", fontWeight: "600" }}>{gt`Apply avatar to`}</Text>
          <View style={{ flexDirection: "row" }}>
            {labels.map((text, i) => (
              <Pressable
                key={text}
                disabled={busy}
                accessibilityRole="button"
                accessibilityState={{ selected: mode === i }}
                onPress={() => switchMode(i)}
                style={{ flex: 1, paddingVertical: 8 }}
              >
                <Text style={{ color: mode === i ? "#7affdc" : "#b9c8e6" }}>{text}</Text>
              </Pressable>
            ))}
          </View>
          {targets.map((target) => (
            <Pressable
              key={target.key}
              disabled={busy}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: keys.includes(target.key) }}
              onPress={() => toggle(target.key)}
              style={{ paddingVertical: 6 }}
            >
              <Text style={{ color: "#e0edff" }}>
                {keys.includes(target.key) ? "☑  " : "☐  "}
                {target.environment}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Text
          style={{ flex: 1, fontSize: 12, color: shown ? "#ff9b9b" : "#b9c8e6" }}
          accessibilityLiveRegion="polite"
        >
          {hint}
        </Text>
        {support === "supported" &&
          !inProgress &&
          shown?.canUseStill &&
          selected &&
          count > 0 &&
          !missing && (
            <Pressable accessibilityRole="button" onPress={() => void update(selected, true)}>
              <Text style={{ color: "#7affdc" }}>{gt`Use still`}</Text>
            </Pressable>
          )}
        <Pressable
          accessibilityRole="button"
          disabled={
            !selected || locked || support !== "supported" || (!!prepared && (!count || missing))
          }
          onPress={() => void update(selected)}
          style={{
            backgroundColor: selected && !locked ? "#7affdc" : "#3a4765",
            borderRadius: 20,
            minHeight: 40,
            paddingHorizontal: 20,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: selected && !locked ? "#071a27" : "#cad4e6", fontWeight: "600" }}>
            {render
              ? gt`Saving…`
              : animating
                ? gt`Animating…`
                : pending === "animate"
                  ? gt`Preparing…`
                  : pending === "discard"
                    ? gt`Discarding…`
                    : busy
                      ? gt`Saving…`
                      : shown
                        ? gt`Retry`
                        : !prepared
                          ? gt({ context: "verb, previews the selected avatar design" })`Choose`
                          : count === 1
                            ? gt`Apply`
                            : gt`Apply to ${{ count }}`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

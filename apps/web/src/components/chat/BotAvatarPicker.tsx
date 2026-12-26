import { useEffect, useSyncExternalStore, useState, useId } from "react";
import { useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { avatarAsset } from "@t3tools/client-runtime/bot-portal";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot, UltraBotAvatarDraft } from "@t3tools/contracts/scheduledTask";
import { useAssetUrlState } from "~/assets/assetUrls";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import "./botPortal.css";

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
} from "@t3tools/client-runtime/avatar-distribution";
import { attachmentEnvironment } from "~/state/attachments";
import { assetEnvironment } from "~/state/assets";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { readPreparedConnection } from "~/state/session";
import { LaptopIcon, MonitorIcon } from "lucide-react";
import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import { avatarScenery } from "@t3tools/client-runtime/bot-portal";
import { portalArt } from "./botPortalArt";
const base = (id: EnvironmentId) => readPreparedConnection(id)?.httpBaseUrl;

function Option({
  environmentId,
  attachmentId,
  option,
  selected,
  disabled,
  group,
  background,
  onChoose,
}: {
  environmentId: EnvironmentId;
  attachmentId: string;
  option: number;
  selected: boolean;
  disabled: boolean;
  group: string;
  background: string | undefined;
  onChoose: (option: number) => void;
}) {
  const gt = useGT();
  const asset = useAssetUrlState(environmentId, avatarAsset(attachmentId));
  return (
    <label
      style={
        background
          ? { backgroundImage: `url("${background}")`, backgroundSize: "cover" }
          : undefined
      }
    >
      <input
        type="radio"
        name={group}
        disabled={disabled}
        checked={selected}
        aria-label={gt`Option ${{ option }}`}
        onChange={() => onChoose(option)}
      />
      {asset._tag === "Success" && <img alt="" src={asset.url} />}
    </label>
  );
}

/** The four stills an agent proposed in this thread. Choosing or refining happens in chat. */
export function BotAvatarPicker({
  environmentId,
  bot,
  draft,
  choices,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  choices: readonly BotChoice[];
  draft: UltraBotAvatarDraft;
}) {
  const gt = useGT();
  const m = useMessages();
  const scene = useAssetUrlState(
    environmentId,
    draft.background ? avatarAsset(draft.background) : null,
  );
  const background =
    scene._tag === "Success"
      ? scene.url
      : avatarScenery(draft.description) === "snow"
        ? portalArt.snow
        : undefined;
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
  const group = useId();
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
    <section data-bot-avatar-picker="" aria-label={gt`Avatar options for ${{ name: bot.name }}`}>
      <header>
        <p>{draft.description}</p>
        <button
          type="button"
          aria-label={gt`Discard avatar options`}
          onClick={() => void update()}
          disabled={busy || Boolean(render)}
        >
          <XIcon aria-hidden />
        </button>
      </header>
      <div>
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
            group={group}
          />
        ))}
      </div>
      {(prepared || shown?.canUseStill) && (targets.length > 1 || missing) && (
        <aside data-avatar-scope="">
          <section>
            <strong>{gt`Apply avatar to`}</strong>
            <nav>
              {labels.map((text, i) => (
                <button
                  key={text}
                  type="button"
                  disabled={busy}
                  aria-pressed={mode === i}
                  onClick={() => switchMode(i)}
                >
                  {text}
                </button>
              ))}
            </nav>
          </section>
          {targets.map((target, i) => (
            <label key={target.key}>
              <input
                type="checkbox"
                disabled={busy}
                checked={keys.includes(target.key)}
                onChange={() => toggle(target.key)}
              />
              {i === 0 ? <LaptopIcon /> : <MonitorIcon />}
              <span>{target.environment}</span>
              {i === 0 && <small>{localLabel}</small>}
            </label>
          ))}
        </aside>
      )}
      <footer>
        <span role="status" data-error={shown ? "" : undefined}>
          {hint}
        </span>
        {support === "supported" &&
          !inProgress &&
          shown?.canUseStill &&
          selected &&
          count > 0 &&
          !missing && (
            <button type="button" onClick={() => void update(selected, true)}>
              {gt`Use still`}
            </button>
          )}
        <button
          type="button"
          disabled={
            !selected || locked || support !== "supported" || (!!prepared && (!count || missing))
          }
          onClick={() => void update(selected)}
        >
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
        </button>
      </footer>
    </section>
  );
}

import {
  animationPreview,
  avatarCompleted,
  avatarRender,
  runAvatarUndo,
  subscribeAvatarRenders,
} from "@t3tools/client-runtime/avatar-distribution";
import {
  type Headshot,
  headshotLayout,
  measureHeadshot,
  subscribeHeadshots,
} from "@t3tools/client-runtime/bot-headshot";
import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import { useNavigate } from "@tanstack/react-router";
import { type CSSProperties, useEffect, useSyncExternalStore, useState } from "react";
import { useMessages, useGT } from "gt-react";
import {
  avatarAsset,
  avatarCharacter,
  avatarScenery,
  generatedAvatarFile,
  portalHeadshot,
  portalLabels,
  portalClip,
  portalStatusDetail,
  portalStatusLabels,
  type PortalActivity,
  type PortalStatus,
} from "@t3tools/client-runtime/bot-portal";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { portalArt } from "./botPortalArt";
import "./botPortal.css";

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}
function visible() {
  return !document.hidden;
}

async function readSilhouette(url: string) {
  const image = await createImageBitmap(await (await fetch(url)).blob());
  try {
    const scale = Math.min(1, 128 / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const context = new OffscreenCanvas(width, height).getContext("2d")!;
    context.drawImage(image, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    return { width, height, opaque: (index: number) => data[index * 4 + 3]! > 127 };
  } finally {
    image.close();
  }
}

function useHeadshot(
  environmentId: EnvironmentId | null,
  bot: PortalBot,
  pose: ReturnType<typeof portalClip>,
) {
  const still = bot.avatar?.still;
  const asset = useAssetUrlState(environmentId, still ? avatarAsset(still) : null);
  const url = asset._tag === "Success" ? asset.url : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and decodes the still to find its head; the result is cached outside React.
  useEffect(() => {
    if (still && url) void measureHeadshot(still, () => readSilhouette(url));
  }, [still, url]);
  return useSyncExternalStore(subscribeHeadshots, () => portalHeadshot(bot, pose));
}

function actorStyle(headshot: Headshot | null): CSSProperties | undefined {
  if (!headshot) return;
  const { x, y, size } = headshot;
  return {
    ...headshotLayout(headshot),
    maxWidth: "none",
    clipPath: `circle(${size * 50}% at ${x * 100}% ${y * 100}%)`,
  };
}

function PortalActor({
  src,
  blend,
  headshot,
}: {
  src: string;
  blend: boolean;
  headshot: Headshot | null;
}) {
  const [current, setCurrent] = useState({ src, headshot });
  const [previous, setPrevious] = useState<typeof current | null>(null);
  if (src !== current.src || headshot !== current.headshot) {
    // The outgoing pose fades in its own framing, so a body never flashes past as a close-up.
    if (src !== current.src) setPrevious(blend ? current : null);
    setCurrent({ src, headshot });
  }
  return (
    <>
      <img alt="" src={src} style={actorStyle(headshot)} />
      {blend && previous && (
        <img
          key={previous.src}
          data-outgoing=""
          alt=""
          src={previous.src}
          style={actorStyle(previous.headshot)}
          onAnimationEnd={() => setPrevious(null)}
        />
      )}
    </>
  );
}

// A generated avatar plays its clip for the pose, or its still when paused or the clip is missing.
// Until a file's signed URL arrives, the still stands in; the lens stays empty only on first load.
function useGeneratedActor(
  environmentId: EnvironmentId | null,
  avatar: UltraBot["avatar"],
  pose: ReturnType<typeof portalClip>,
  animate: boolean,
) {
  const file = generatedAvatarFile(avatar, pose, animate);
  const still = useAssetUrlState(environmentId, avatar ? avatarAsset(avatar.still) : null);
  const posed = useAssetUrlState(
    environmentId,
    file && file !== avatar?.still ? avatarAsset(file) : null,
  );
  if (!avatar) return;
  if (posed._tag === "Success") return posed.url;
  return still._tag === "Success" ? still.url : null;
}

type PortalBot = Pick<
  UltraBot,
  "id" | "name" | "avatarDescription" | "avatar" | "avatarDraft" | "previousAvatar"
>;

/** Carries out a chat request to undo this Bot's avatar on the other hosts this app reaches. */
function useAvatarUndo(
  environmentId: EnvironmentId | null,
  bot: PortalBot,
  choices: readonly BotChoice[],
) {
  const command = useAtomCommand(serverEnvironment.botCommand, { reportFailure: false });
  const request = bot.previousAvatar?.undo;
  const pending = request && !request.results ? request.id : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the request lives on the host; this sends RPCs to the hosts it names.
  useEffect(() => {
    if (pending && environmentId) void runAvatarUndo({ command }, { environmentId, bot }, choices);
  }, [pending, environmentId, bot, choices, command]);
}

export function BotPortal({
  environmentId,
  bot,
  activity,
  status,
  choices = [],
  onOpenSettings,
}: {
  environmentId: EnvironmentId | null;
  bot: PortalBot;
  activity: PortalActivity;
  status: PortalStatus;
  choices?: readonly BotChoice[];
  /** Opens the settings beside the chat; false sends the click on to the Bots settings page. */
  onOpenSettings?: (() => boolean) | undefined;
}) {
  useAvatarUndo(environmentId, bot, choices);
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const foreground = useSyncExternalStore(subscribeVisibility, visible, () => false);
  const saving = useSyncExternalStore(subscribeAvatarRenders, () =>
    avatarRender(environmentId, bot.id),
  );
  const completed = useSyncExternalStore(subscribeAvatarRenders, () =>
    avatarCompleted(environmentId, bot.id),
  );
  const animating = animationPreview(bot);
  const avatar = saving?.avatar ?? animating ?? bot.avatar;
  const assetHost = saving?.avatar ? saving.environmentId : environmentId;
  const avatarLabel = saving
    ? gt`Saving avatar…`
    : animating
      ? bot.avatarDraft?.animation?.stage === "saving"
        ? gt`Saving avatar…`
        : gt`Animating avatar…`
      : completed
        ? gt`Avatar updated`
        : null;
  const detail = portalStatusDetail(status, activity);
  const label =
    avatarLabel && (status === "idle" || status === "answering" || status === "job")
      ? avatarLabel
      : status === "idle"
        ? null
        : messages(portalStatusLabels[status]) +
          (detail ? " · " + messages(portalLabels[detail]) : "");
  const pose = portalClip(activity);
  const animate = foreground && !reduced;
  const generated = useGeneratedActor(assetHost, avatar, pose, animate);
  const background = useAssetUrlState(
    assetHost,
    avatar?.background ? avatarAsset(avatar.background) : null,
  );
  const art = portalArt[avatarCharacter(bot.avatarDescription, bot.name)];
  const stock = animate ? art[pose] : pose === "work" ? art.workStill : art.idleStill;
  const closeUp = useHeadshot(environmentId, bot, pose);
  // A design still being saved or animated is a preview, shown whole.
  const headshot = avatar === bot.avatar ? closeUp : null;
  const src = generated === undefined ? stock : generated;
  return (
    <div
      data-bot-portal=""
      data-pose={pose}
      data-status={status}
      data-paused={!foreground || reduced}
    >
      <img data-bot-rays="" alt="" src={portalArt.rays} />
      <button
        type="button"
        aria-label={gt`Configure ${{ name: bot.name }}`}
        disabled={environmentId === null}
        onClick={() => {
          if (environmentId === null || onOpenSettings?.()) return;
          void navigate({ to: "/settings/bots", search: { environmentId, botId: bot.id } });
        }}
      >
        <span data-bot-lens="">
          <img
            alt=""
            src={
              background._tag === "Success"
                ? background.url
                : portalArt[avatarScenery(avatar?.description)]
            }
          />
          {src && headshot !== "measuring" && (
            <PortalActor
              src={src}
              headshot={headshot}
              blend={(generated !== undefined || art === portalArt.capybara) && animate}
            />
          )}
        </span>
        <strong>{bot.name}</strong>
      </button>
      {label && (
        <span role="status">
          <i aria-hidden="true" />
          <span>{label}</span>
        </span>
      )}
    </div>
  );
}
export function BotTyping() {
  const gt = useGT();
  return (
    <div className="chat-content-lane">
      <div role="status" aria-label={gt`Typing`} data-bot-typing="">
        <i />
        <i />
        <i />
      </div>
    </div>
  );
}

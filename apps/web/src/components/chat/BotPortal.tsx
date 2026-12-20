import { useNavigate } from "@tanstack/react-router";
import { useSyncExternalStore, useState } from "react";
import { useMessages, useGT } from "gt-react";
import {
  avatarAsset,
  avatarCharacter,
  generatedAvatarFile,
  portalLabels,
  portalClip,
  type PortalActivity,
} from "@t3tools/client-runtime/bot-portal";
import type { EnvironmentId, UltraBot } from "@t3tools/contracts";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { portalArt } from "./botPortalArt";
import "./botPortal.css";

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}
function visible() {
  return !document.hidden;
}

function PortalActor({ src, blend }: { src: string; blend: boolean }) {
  const [current, setCurrent] = useState(src);
  const [previous, setPrevious] = useState<string | null>(null);
  if (src !== current) {
    setPrevious(blend ? current : null);
    setCurrent(src);
  }
  return (
    <>
      <img alt="" src={src} />
      {blend && previous && (
        <img
          key={previous}
          data-outgoing=""
          alt=""
          src={previous}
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

export function BotPortal({
  environmentId,
  bot,
  activity,
}: {
  environmentId: EnvironmentId | null;
  bot: Pick<UltraBot, "id" | "name" | "avatarDescription" | "avatar">;
  activity: PortalActivity;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const foreground = useSyncExternalStore(subscribeVisibility, visible, () => false);
  const pose = portalClip(activity);
  const animate = foreground && !reduced;
  const generated = useGeneratedActor(environmentId, bot.avatar, pose, animate);
  const art = portalArt[avatarCharacter(bot.avatarDescription, bot.name)];
  const stock = animate ? art[pose] : pose === "work" ? art.workStill : art.idleStill;
  const src = generated === undefined ? stock : generated;
  return (
    <div data-bot-portal="" data-pose={pose} data-paused={!foreground || reduced}>
      <img data-bot-rays="" alt="" src={portalArt.rays} />
      <button
        type="button"
        aria-label={gt`Configure ${{ name: bot.name }}`}
        disabled={environmentId === null}
        onClick={() => {
          if (environmentId === null) return;
          void navigate({ to: "/settings/bots", search: { environmentId, botId: bot.id } });
        }}
      >
        <span data-bot-lens="">
          <img alt="" src={portalArt.room} />
          {src && (
            <PortalActor
              src={src}
              blend={(generated !== undefined || art === portalArt.capybara) && animate}
            />
          )}
        </span>
        <strong>{bot.name}</strong>
      </button>
      {activity !== "idle" && <span role="status">{messages(portalLabels[activity])}</span>}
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

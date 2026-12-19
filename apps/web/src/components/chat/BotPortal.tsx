import { useSyncExternalStore, useState } from "react";
import { useMessages, useGT } from "gt-react";
import {
  avatarCharacter,
  portalLabels,
  portalClip,
  type PortalActivity,
} from "@t3tools/client-runtime/bot-portal";
import type { UltraBot } from "@t3tools/contracts";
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

export function BotPortal({
  bot,
  activity,
}: {
  bot: Pick<UltraBot, "name" | "avatarDescription">;
  activity: PortalActivity;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [large, setLarge] = useState(false);
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const foreground = useSyncExternalStore(subscribeVisibility, visible, () => false);
  const pose = portalClip(activity);
  const art = portalArt[avatarCharacter(bot.avatarDescription, bot.name)];
  const src = foreground && !reduced ? art[pose] : pose === "work" ? art.workStill : art.idleStill;
  return (
    <div
      data-bot-portal=""
      data-pose={pose}
      data-expanded={large}
      data-paused={!foreground || reduced}
    >
      <img data-bot-rays="" alt="" src={portalArt.rays} />
      <button
        type="button"
        aria-expanded={large}
        aria-label={large ? gt`Shrink avatar` : gt`Enlarge avatar`}
        onClick={() => setLarge(!large)}
      >
        <span data-bot-lens="">
          <img alt="" src={portalArt.room} />
          <img alt="" src={src} />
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

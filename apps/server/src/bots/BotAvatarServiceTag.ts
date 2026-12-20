import type { BotAvatarChange, ScheduledTaskError, ThreadId, UltraBot } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class BotAvatarService extends Context.Service<
  BotAvatarService,
  {
    /** Image and clip ids may be pending uploads; they are checked and copied before saving. */
    readonly change: (
      botId: string,
      change: BotAvatarChange,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** Host generation of four stills, shown in `threadId`. */
    readonly proposeGenerated: (
      botId: string,
      description: string,
      threadId: ThreadId | undefined,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** Host animation of only the chosen still, then saves it. */
    readonly applyGenerated: (
      botId: string,
      option: number,
      expectedOptionId?: string,
    ) => Effect.Effect<UltraBot, ScheduledTaskError>;
    readonly load: (botId: string) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** The Bot whose chat or run thread this is. */
    readonly ownerOf: (threadId: ThreadId) => Effect.Effect<string | undefined, ScheduledTaskError>;
    readonly hostGeneration: boolean;
    readonly hostAnimation: boolean;
  }
>()("t3/bots/BotAvatarServiceTag/BotAvatarService") {}

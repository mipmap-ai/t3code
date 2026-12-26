import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BotAvatarChange,
  ScheduledTaskError,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

/** Where a chat undo reached, by host label. `here: "unchanged"` means that change skipped this host. */
export interface AvatarUndoOutcome {
  readonly here: "restored" | "unchanged" | "missing" | "failed";
  readonly restored: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  readonly unreachable: ReadonlyArray<string>;
}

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
    /**
     * Undoes the last avatar change here; `everywhere` also asks an open app to undo the copies it
     * sent to other hosts. A copy changed since then is left alone.
     */
    readonly undo: (
      botId: string,
      everywhere: boolean,
    ) => Effect.Effect<AvatarUndoOutcome, ScheduledTaskError>;
    readonly load: (botId: string) => Effect.Effect<UltraBot, ScheduledTaskError>;
    /** The Bot whose chat or run thread this is. */
    readonly ownerOf: (threadId: ThreadId) => Effect.Effect<string | undefined, ScheduledTaskError>;
    readonly hostGeneration: boolean;
    readonly hostAnimation: boolean;
  }
>()("t3/bots/BotAvatarServiceTag/BotAvatarService") {}

import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type SidebarMedia } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import * as session from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import * as musicHost from "../chat/musicVisualizer/musicHost";
import { followingAtom, selectSpotify } from "./spotifyFollow";

const THIS_MAC = EnvironmentId.make("this-mac");
const WINDOWS = EnvironmentId.make("windows");
const song: SidebarMedia = {
  source: "spotify",
  id: "Harvest Moon Neil Young",
  search: "Harvest Moon Neil Young",
  title: "Harvest Moon",
  artist: "Neil Young",
  positionMs: 60_000,
  durationMs: 303_000,
  rate: 1,
  sampledAt: 1_000_000,
};

it("plays another machine's song at its position on the paired Mac when the sandbox hides its id", async () => {
  vi.stubGlobal("window", { desktopBridge: {} });
  using _now = vi.spyOn(Date, "now").mockReturnValue(song.sampledAt + 5_000);
  using _connected = vi
    .spyOn(environmentPresentations, "presentationAtom")
    .mockReturnValue(Atom.make({ connection: { phase: "connected" } }) as never);
  using _scope = vi
    .spyOn(session, "readEnvironmentScope")
    .mockImplementation((id) => id === THIS_MAC);
  using _host = vi.spyOn(musicHost, "readMusicHost").mockReturnValue({
    environmentId: THIS_MAC,
    label: "This Mac",
    httpBaseUrl: "http://127.0.0.1:3773",
    socketUrl: "ws://127.0.0.1:3773",
    target: new BearerConnectionTarget({
      environmentId: THIS_MAC,
      label: "This Mac",
      connectionId: "this-mac",
    }),
    httpAuthorization: null,
  });
  using play = vi
    .spyOn(shellEnvironment.playSpotify, "run")
    .mockReturnValue(Effect.succeed("7sCHy8QQUz3CRvUMp53Cbm"));
  const songs = Atom.make<readonly SidebarMedia[]>([song]);

  try {
    expect(await selectSpotify(THIS_MAC, song, songs)).toBe(false);
    expect(play).not.toHaveBeenCalled();

    const tap = selectSpotify(WINDOWS, song, songs);
    // The row answers before Spotify does.
    expect(appAtomRegistry.get(followingAtom)).toEqual({ environmentId: WINDOWS, id: song.id });
    expect(await tap).toBe(true);
    expect(play).toHaveBeenCalledExactlyOnceWith(appAtomRegistry, {
      environmentId: THIS_MAC,
      input: {
        title: "Harvest Moon",
        artist: "Neil Young",
        positionMs: 65_000,
        durationMs: 303_000,
        playing: true,
      },
    });
    expect(appAtomRegistry.get(followingAtom)).toEqual({ environmentId: WINDOWS, id: song.id });
  } finally {
    vi.unstubAllGlobals();
  }
});

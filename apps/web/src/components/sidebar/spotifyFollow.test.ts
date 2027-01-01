import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type SidebarMedia } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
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

const START = song.sampledAt;
const END = START + 243_000;
const report = (id: string, startedAt: number, sampledAt: number): SidebarMedia => ({
  ...song,
  id,
  title: id,
  positionMs: sampledAt - startedAt,
  sampledAt,
});

/** Follows `song` from START, with this Mac already reporting that it plays it. */
async function follow() {
  vi.useFakeTimers({ now: START });
  vi.stubGlobal("window", { desktopBridge: {} });
  const mocks: { mockRestore(): void }[] = [
    vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true),
    vi
      .spyOn(musicHost, "readMusicHost")
      .mockReturnValue({ environmentId: THIS_MAC } as ReturnType<typeof musicHost.readMusicHost>),
  ];
  const remote = Atom.make<readonly SidebarMedia[]>([song]).pipe(Atom.keepAlive);
  const local = Atom.make<{ hostPressure: { nowPlaying: readonly SidebarMedia[] } }>({
    hostPressure: { nowPlaying: [{ ...song, id: "here-1" }] },
  }).pipe(Atom.keepAlive);
  mocks.push(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(local as never));
  const play = vi
    .spyOn(shellEnvironment.playSpotify, "run")
    .mockReturnValue(Effect.succeed("here-1"));
  await selectSpotify(WINDOWS, song, remote);
  play.mockClear();
  const at = async (time: number) =>
    void (await vi.advanceTimersByTimeAsync(time - vi.getMockedSystemTime()!.getTime()));
  return {
    play,
    reportRemote: async (time: number, ...songs: SidebarMedia[]) => {
      await at(time);
      appAtomRegistry.set(remote, songs);
      await vi.advanceTimersByTimeAsync(0);
    },
    reportLocal: async (time: number, ...songs: SidebarMedia[]) => {
      await at(time);
      appAtomRegistry.set(local, { hostPressure: { nowPlaying: songs } });
    },
    at,
    following: () => appAtomRegistry.get(followingAtom)?.id,
    async [Symbol.asyncDispose]() {
      if (appAtomRegistry.get(followingAtom)) await selectSpotify(THIS_MAC, song, remote);
      for (const mock of mocks) mock.mockRestore();
      play.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
  };
}

it.each([
  ["picks a similar song", [report("similar", END, END + 1000)]],
  ["pauses at the end", [{ ...song, id: "here-1", positionMs: 303_000, rate: 0 }]],
  ["reports nothing", []],
])("follows to the next song when Spotify here %s first", async (_name, atEnd) => {
  await using session = await follow();
  await session.reportLocal(END + 1000, ...atEnd);

  // Windows names the next song while it still has the last one's position.
  session.play.mockReturnValueOnce(Effect.succeed(null));
  await session.reportRemote(END + 2000, report("next", START, END + 2000));
  expect(session.following()).toBe(song.id);

  session.play.mockReturnValue(Effect.succeed("here-2"));
  await session.reportRemote(END + 4000, report("next", END, END + 4000));
  expect(session.play).toHaveBeenLastCalledWith(appAtomRegistry, {
    environmentId: THIS_MAC,
    input: expect.objectContaining({ title: "next", positionMs: 4000, previousId: "here-1" }),
  });
  await session.at(END + 60_000);
  expect(session.following()).toBe("next");
});

it("returns to the other machine's position when its song is sought", async () => {
  await using session = await follow();
  await session.reportRemote(START + 10_000, {
    ...song,
    positionMs: 70_500,
    sampledAt: START + 10_000,
  });
  expect(session.play).not.toHaveBeenCalled();
  await session.reportRemote(START + 20_000, {
    ...song,
    positionMs: 200_000,
    sampledAt: START + 20_000,
  });
  expect(session.play).toHaveBeenCalledOnce();
  expect(session.play.mock.lastCall?.[1].input).toMatchObject({ positionMs: 200_000 });
});

const misread = [
  ["reports nothing", []],
  ["reports a pause", [{ ...song, id: "here-1", positionMs: 80_000, rate: 0 }]],
  ["reports the song from before the tap", [{ ...song, id: "earlier", rate: 0 }]],
] as const;

it.each(misread)("keeps following when this Mac briefly %s", async (_name, here) => {
  await using session = await follow();
  await session.reportLocal(START + 20_000, ...here);
  // The readings are over four seconds apart, and two in a row can be wrong.
  await session.reportLocal(START + 30_000, {
    ...song,
    id: "here-1",
    positionMs: 90_000,
    sampledAt: START + 30_000,
  });
  await session.reportRemote(END + 2000, report("next", END, END + 2000));
  expect(session.play).toHaveBeenCalledOnce();
  expect(session.following()).toBe("next");
});

const takeovers = [
  ["picks a song", START + 20_000, report("mine", START + 19_000, START + 20_000)],
  ["pauses", START + 20_000, { ...song, id: "here-1", positionMs: 80_000, rate: 0 }],
  // This Mac can take a few seconds to report a pause.
  ["pauses near the end", END - 1000, { ...song, id: "here-1", positionMs: 299_000, rate: 0 }],
] as const;

it.each(takeovers)("stops when the user %s here for good", async (_name, time, here) => {
  await using session = await follow();
  await session.reportLocal(time, here);
  await session.at(time + 13_000);
  expect(session.following()).toBeUndefined();
});

it.each(takeovers)("leaves the next song when the user %s here", async (_name, time, here) => {
  await using session = await follow();
  await session.reportLocal(time, here);
  // The host sees the user's change and refuses the next song.
  session.play.mockReturnValue(Effect.succeed(null));
  await session.reportRemote(time + 2000, report("next", time, time + 2000));
  expect(session.following()).not.toBe("next");
  await session.at(time + 15_000);
  expect(session.following()).toBeUndefined();
});

it("stops when the other machine plays nothing after the song", async () => {
  await using session = await follow();
  await session.reportLocal(END + 1000, report("similar", END, END + 1000));
  expect(session.following()).toBe(song.id);
  await session.at(END + 14_000);
  expect(session.following()).toBeUndefined();
});

/** The song has run out here while the other machine sits paused on it. */
async function followIntoPause() {
  const session = await follow();
  await session.reportRemote(END - 2000, { ...song, positionMs: 301_000, rate: 0 });
  await session.reportLocal(END + 1000, { ...song, id: "here-1", positionMs: 0, rate: 0 });
  return session;
}

it.each([
  ["was paused before it", []],
  ["finished the paused song first", [{ ...song, positionMs: 295_000, sampledAt: END + 101_000 }]],
])("plays the next song when the other machine %s", async (_name, resumed) => {
  await using session = await followIntoPause();
  for (const song of resumed) await session.reportRemote(song.sampledAt, song);
  await session.reportRemote(END + 109_000, report("next", END + 108_000, END + 109_000));
  expect(session.play).toHaveBeenCalledOnce();
  expect(session.play.mock.lastCall?.[1].input).toMatchObject({ title: "next", positionMs: 1000 });
  expect(session.following()).toBe("next");
});

it.each([
  ["something else plays here", 60_000, 1],
  ["the user starts and pauses a song here", 60_000, 0],
  ["Spotify picks a similar song at the end", 0, 1],
])("stops waiting for a paused machine when %s", async (_name, startedAfter, rate) => {
  await using session = await followIntoPause();
  const startedAt = END + startedAfter;
  await session.reportLocal(startedAt + 5000, {
    ...report("mine", startedAt, startedAt + 5000),
    rate,
  });
  await session.reportRemote(END + 90_000, report("next", END + 89_000, END + 90_000));
  expect(session.play).not.toHaveBeenCalled();
  expect(session.following()).toBeUndefined();
});

it("leaves a song that starts after this Mac slept through the wait", async () => {
  await using session = await followIntoPause();
  vi.setSystemTime(END + 3_600_000);
  await session.reportRemote(END + 3_600_000, report("next", END + 3_599_000, END + 3_600_000));
  expect(session.play).not.toHaveBeenCalled();
  expect(session.following()).toBeUndefined();
});

it("stops following a machine that stays paused", async () => {
  await using session = await followIntoPause();
  await session.at(END + 11 * 60_000);
  expect(session.following()).toBeUndefined();
});

it("plays another machine's song at its position on the paired Mac when the sandbox hides its id", async () => {
  vi.stubGlobal("window", { desktopBridge: {} });
  using _now = vi.spyOn(Date, "now").mockReturnValue(song.sampledAt + 5_000);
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

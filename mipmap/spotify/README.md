# Spotify playback on a Mac host

The sandboxed client asks its own Ultra host to play a track. The optional helper uses the local Spotify MCP server’s existing authorization. No credentials travel through Ultra. Hosts without a helper return to the desktop app’s built-in controls.

This adapter needs Node 24 or newer, Spotify Premium, and a built and authorized Spotify MCP checkout at `~/Code/spotify-mcp-server` with playback read and control scopes. Keep the checkout’s Spotify config private to the account. Sign in to Spotify on the Mac and check that its Connect device name matches the computer name. If Spotify is closed when you select a song, the helper starts it hidden.

From the repository root, install under the account running the host. Use a Node installation that will remain available after upgrades.

```sh
mkdir -p "$HOME/.t3/tools/spotify"
(
  umask 077
  printf '#!%s\n' "$(node -p 'process.execPath')" > "$HOME/.t3/tools/spotify/play.mjs"
  tail -n +2 mipmap/spotify/play.mjs >> "$HOME/.t3/tools/spotify/play.mjs"
  chmod 700 "$HOME/.t3/tools/spotify/play.mjs"
  ln -s play.mjs "$HOME/.t3/tools/spotify/play"
)
```

Remove the `play` symlink to disable the integration. The host checks for it on each click. Only sessions with environment maintenance permission can request playback through this helper.

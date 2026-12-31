# Spotify playback on a Mac host

The sandboxed client asks its own Ultra host to play a track. The host loads the optional helper, which uses the local Spotify MCP server’s existing authorization. The credentials stay on this Mac and are never sent to a client. Hosts without a helper return to the desktop app’s built-in controls.

The helper stays loaded because starting Node and reconnecting to Spotify took most of a second on every tap. When a song appears in the sidebar or you point at it, the helper looks it up, so a tap only has to send the play command. Looking a song up never plays anything or opens Spotify.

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

Keep `play` a symlink to `play.mjs`; the host cannot load a copy without the extension. After you update the helper or rebuild the Spotify MCP checkout, restart the host to load the new version.

Remove the `play` symlink to disable the integration. The host checks for it on each request. Only sessions with environment maintenance permission can request playback through this helper.

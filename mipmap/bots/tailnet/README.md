# Ultra Bots Tailnet-Only Gateway (`mipmap/bots/tailnet`)

Mandatory tailnet-only ingress wrapper for the Ultra Bots Cloudflare Worker (`mipmap/bots`).

## Security Architecture

- **No public Bot routes or health endpoints by default:** The only exception is a signed webhook listed in `ULTRA_BOTS_PUBLIC_HOOK_PATH_HASHES` (see [the Bots README](../README.md)). `wrangler.jsonc` deploys `mipmap/bots/tailnet-entry.mjs` as the sole Worker entrypoint (with `preview_urls: false`, `observability.enabled: false`, and strict `https:` enforcement). Any direct request to `/`, `/healthz`, `/v1/hosts/*`, `/v1/hooks/*`, or an invalid transport request receives an identical generic `404` even when valid host or webhook credentials are supplied.
- **Single opaque signed POST transport:** `tailnet-entry.mjs` accepts only `POST https://<workerOrigin><transportPath>` (default `/_tailnet/v1/envelope`) containing a canonical HMAC-SHA256 signed envelope (`v1`, transport path, `gatewayId`, `timestampMs`, 128-bit `nonce`, inner method/path/query/headers/body, and raw outer bytes) authenticated against `ULTRA_BOTS_GATEWAYS_JSON`.
- **Strict key separation & fail-closed config:** Both `ULTRA_BOTS_GATEWAYS_JSON` and `ULTRA_BOTS_HOSTS_JSON` must be valid non-empty secret maps with distinct 32..512 printable ASCII secrets per entry and zero secret overlap within or across maps. Missing, malformed, or duplicate secrets fail closed with generic `404`.
- **Time-bound & atomic replay resistance:** Envelopes outside `±60s` are rejected before touching storage. Valid envelopes undergo an atomic per-gateway SQLite Durable Object nonce check (`TailnetReplayGuard`) with expired-row pruning, scheduled cleanup alarms, and a hard per-gateway row cap.
- **Verified tailnet identity bound to online peer IP (zero leakage to Cloudflare):** The loopback-only gateway (`127.0.0.1:3786`) verifies `Tailscale-Headers-Info: https://tailscale.com/s/serve-headers`, `X-Forwarded-Proto: https`, exact `Host` and `X-Forwarded-Host` (`<selfDns>:9443`), single-valued `X-Forwarded-For` matching an online `Self` or non-tagged `Peer` IP in `tailscale status --json`, and exact equality between `Tailscale-User-Login` and that peer's `LoginName` (rejecting mismatched IP/login pairs). All `Tailscale-*`, `X-Forwarded-*`, proxy, and hop-by-hop headers are stripped before signing; peer-supplied `X-Ultra-Tailnet-*` and `CF-Access-*` headers are rejected.
- **Recursive fail-closed Serve audit:** Every request verifies `BackendState === "Running"`, `Self.Online === true`, exact `expectedTailnet` MagicDNS suffix match, zero truthy `AllowFunnel` entries anywhere (including nested `Foreground` subconfigs), zero `TCPForward` targeting `:9443` or `:3786`, and zero alternate/path-suffixed proxy mounts targeting `:3786` outside the single top-level `https://<selfDns>:9443/.well-known/ultra-bots/` -> `http://127.0.0.1:3786` mount.
- **Category-only logging & response hygiene:** Logs record only fixed route categories (`healthz`, `host_*`, `webhook`, `unknown`), never paths (even malformed), tokens, queries, or Tailscale logins. `GET` webhook bodies are rejected (`0` bytes max). Upstream stream errors fail safely with `502`, and stale `Content-Encoding`, `Content-Length`, `ETag`, `Last-Modified`, `Content-MD5`, `Accept-Ranges`, `Set-Cookie`, and `Location` headers are dropped.
- **Independent multi-Mac operation:** Each Mac runs its own loopback-only (`127.0.0.1:3786`) gateway with a distinct `gatewayId`, dedicated `gatewaySecret`, mode-`0600` config, and private Tailscale Serve mount on HTTPS `:9443`. Revoking one Mac's gateway key does not affect any other Mac.

## Prerequisites

1. **Node.js 20+** on each Mac (zero extra npm dependencies).
2. **Tailscale running and connected** on each Mac (`BackendState: "Running"`, `Self.Online: true`) with MagicDNS and Tailscale HTTPS certificates enabled on the tailnet, and zero Tailscale Funnel enabled.
3. **Private Tailscale Serve on HTTPS port `9443`** (loopback TCP target `http://127.0.0.1:3786`, never Funnel). Existing root `/` and `/.well-known/t3/management/` handlers on `:9443` remain untouched.
4. **Tailscale CLI path** known per Mac (for example `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/opt/homebrew/bin/tailscale`, or `/usr/local/bin/tailscale`).

## 1. Deploy the Cloudflare Worker

`mipmap/bots/wrangler.jsonc` deploys `tailnet-entry.mjs`, re-exports `BotControlPlane`, and registers the `TailnetReplayGuard` SQLite Durable Object (`v2` migration):

```bash
cd mipmap/bots
wrangler deploy --name <fresh-worker-name>
```

Set distinct gateway secrets (one entry per Mac; distinct 32..512 printable ASCII secrets, never reused within `ULTRA_BOTS_GATEWAYS_JSON` or from `ULTRA_BOTS_HOSTS_JSON`):

```bash
wrangler secret put ULTRA_BOTS_GATEWAYS_JSON --name <fresh-worker-name>
```

Example `ULTRA_BOTS_GATEWAYS_JSON`:

```json
{
  "gw-host-1": { "secret": "<32+-char-random-gateway-secret-1>" },
  "gw-host-2": { "secret": "<32+-char-random-gateway-secret-2>" },
  "gw-host-3": { "secret": "<32+-char-random-gateway-secret-3>" }
}
```

Set distinct per-host application secrets in `ULTRA_BOTS_HOSTS_JSON` (required; Worker fails closed if missing or invalid):

```bash
wrangler secret put ULTRA_BOTS_HOSTS_JSON --name <fresh-worker-name>
```

### Optional Defense-in-Depth Layers

- **Custom opaque transport path:** Set `ULTRA_BOTS_TRANSPORT_PATH` (Worker secret/var) and matching `transportPath` in each Mac's gateway config (must start with `/`, cannot be `/healthz` or `/v1/*`).
- **Cloudflare Access Service Token (optional):** Place the Worker on a custom domain protected by a Cloudflare Access Service Token policy, set `workers_dev: false` if desired, configure `ULTRA_BOTS_CF_ACCESS_AUD` and `ULTRA_BOTS_CF_ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`) on the Worker, and add `cfAccessClientId` + `cfAccessClientSecret` to each Mac's mode-`0600` gateway config. `tailnet-entry.mjs` cryptographically verifies the RS256 `Cf-Access-Jwt-Assertion` JWT against `${teamDomain}/cdn-cgi/access/certs` before accepting envelopes.

## 2. Configure Each Mac's Mode-`0600` Peer Config

Create `~/.config/ultra-bots/tailnet-gateway.json` with mode `0600` (regular file, never a symlink; directory mode `0700`):

```bash
mkdir -p ~/.config/ultra-bots
chmod 700 ~/.config/ultra-bots
```

Write `~/.config/ultra-bots/tailnet-gateway.json` (`expectedTailnet` is required and must match the tailnet's exact `.ts.net` MagicDNS suffix):

```json
{
  "workerOrigin": "https://<fresh-worker-name>.<subdomain>.workers.dev",
  "transportPath": "/_tailnet/v1/envelope",
  "gatewayId": "gw-host-1",
  "gatewaySecret": "<32+-char-random-gateway-secret-1>",
  "expectedTailnet": "<tailnet-suffix>.ts.net",
  "listenHost": "127.0.0.1",
  "listenPort": 3786,
  "servePort": 9443,
  "servePath": "/.well-known/ultra-bots/",
  "tailscaleCli": "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "allowedTailscaleLogins": ["operator@example.com"],
  "statusCacheMs": 5000,
  "upstreamTimeoutMs": 15000
}
```

Lock permissions:

```bash
chmod 600 ~/.config/ultra-bots/tailnet-gateway.json
```

Repeat on each Mac with its own distinct `gatewayId`, `gatewaySecret`, and local `tailscaleCli` path.

## 3. Mount Private Tailscale Serve Path (No Funnel)

On each Mac, add ONLY the `/.well-known/ultra-bots/` path on private HTTPS port `9443`:

```bash
<tailscaleCli> serve --bg --https=9443 --set-path=/.well-known/ultra-bots/ http://127.0.0.1:3786
```

Verify that Funnel is NOT enabled anywhere and that existing `:9443` routes remain intact:

```bash
<tailscaleCli> serve status --json
<tailscaleCli> status --json
```

## 4. Preflight Status Check & LaunchAgent Setup

Run the built-in fail-closed preflight check (verifies mode-`0600` config, Tailscale backend `Running`, `Self.Online === true`, exact `expectedTailnet` suffix, HTTPS `:9443`, exact `/.well-known/ultra-bots/` -> `http://127.0.0.1:3786` mount, and zero Funnel/TCPForward/alternate mounts):

```bash
node mipmap/bots/tailnet/gateway.mjs --config ~/.config/ultra-bots/tailnet-gateway.json --check
```

Install the LaunchAgent from `mipmap/bots/tailnet/launchd.plist.example`. Keep
`TAILSCALE_BE_CLI=1` in its environment. The macOS app executable can start in GUI mode
under launchd even when an interactive shell returns valid status JSON.

1. Copy `launchd.plist.example` to `~/Library/LaunchAgents/ai.mipmap.ultra.bots-tailnet-gateway.plist` and substitute the absolute `node` binary path, repo path, config path, `ULTRA_BOTS_TAILSCALE_BIN`, and log paths.
2. Set permissions and load:
   ```bash
   chmod 600 ~/Library/LaunchAgents/ai.mipmap.ultra.bots-tailnet-gateway.plist
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.mipmap.ultra.bots-tailnet-gateway.plist
   launchctl print "gui/$(id -u)/ai.mipmap.ultra.bots-tailnet-gateway"
   ```
3. Verify private tailnet reachability (direct Cloudflare Worker `/healthz` must return `404`; Tailscale Serve URL must return `200 {"ok":true}`):
   ```bash
   curl -i "https://<fresh-worker-name>.<subdomain>.workers.dev/healthz"
   curl -fsS "https://<node>.<tailnet>.ts.net:9443/.well-known/ultra-bots/healthz"
   ```

## 5. Rollback

To cleanly remove the gateway on a Mac without disturbing other `:9443` Tailscale Serve handlers:

1. Unload and remove the LaunchAgent:
   ```bash
   launchctl bootout "gui/$(id -u)/ai.mipmap.ultra.bots-tailnet-gateway"
   rm -f ~/Library/LaunchAgents/ai.mipmap.ultra.bots-tailnet-gateway.plist
   ```
2. Remove ONLY the `/.well-known/ultra-bots/` Serve mount:
   ```bash
   <tailscaleCli> serve --https=9443 --set-path=/.well-known/ultra-bots/ off
   ```
3. Revoke that Mac's `gatewayId` from `ULTRA_BOTS_GATEWAYS_JSON` on the Cloudflare Worker and delete `~/.config/ultra-bots/tailnet-gateway.json`.
4. Confirm remaining `:9443` handlers are intact with `<tailscaleCli> serve status --json`.

## Tests

```bash
node --test mipmap/bots/tailnet/tailnet.test.mjs
```

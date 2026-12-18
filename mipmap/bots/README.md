# Ultra Bots Cloud Control Plane (`mipmap/bots`)

Internal Cloudflare Worker + SQLite-backed Durable Object (`BotControlPlane`) control plane module for native Ultra Bots.

`worker.mjs` is an internal application module and must **only** be exposed behind the private tailnet-only wrapper entrypoint (`./tailnet-entry.mjs`) so the control plane is reachable exclusively from devices on the tailnet. See [./tailnet/README.md](./tailnet/README.md) for tailnet-restricted provisioning, gateway configuration, and deployment.

Existing local Bots and scheduled tasks remain untouched unless a Bot explicitly sets `cloudMode: "pinned"` or `cloudMode: "any"` and the host's Ultra profile has a private mode-`0600` operator config.

## Security & Ownership Model

- **Tailnet-only access:** Do not deploy `worker.mjs` directly to a public endpoint. Provision and deploy only via the private tailnet gateway documented in [./tailnet/README.md](./tailnet/README.md).
- **Zero inbound host ports:** Ultra hosts connect strictly via outbound HTTPS polling (`redirect: "manual"`).
- **Separate per-host credentials:** Each authenticated host has its own 32+ character secret in `ULTRA_BOTS_HOSTS_JSON`, bound to its `X-Ultra-Host-Id` header and checked with constant-time SHA-256 comparison.
- **Profile-scoped host config:** Production config lives inside the active Ultra profile's userdata `secrets/` directory at `<userdata>/secrets/ultra-bot-cloud.json` (mode `0600`, blocked from client file reads by `serverInternalPaths.ts`). Isolated dev/verification profiles never see another profile's config, never poll, never clear cloud inventory, and never consume jobs.
- **Owner-only shared mutations & tombstones:** Only the owning host can edit a shared Bot or trigger (global `enabled`, `cloudMode`, schedule, time zone, HMAC signature/secret, filters, dedupe, or webhook token rotations). Secondary hosts on `cloudMode: "any"` can only register compatible local eligibility; incompatible inventory is rejected and never downgrades or removes owner protections. Deleted Bots and triggers leave ownership tombstones so stale secondary inventory can never revive them or hijack ownership; owner recreation must be explicit (`recreate: true`).
- **Strict lease & authority fencing:** Polling requires both persisted host+bot+trigger eligibility and live poll inventory, bounded in SQL and capped by aggregate response bytes. Lease `ack`, `nack`, and `renew` atomically verify lease ownership, token, deadline, and live authority, fencing expired or revoked leases immediately. Repeated `ack` calls are authenticated against the winning host and lease token hash.
- **No privilege elevation from cloud:** The cloud never stores or dispatches shell commands, instructions, skills, model selections, runtime modes, tools, or provider credentials. Hosts execute strictly from their own local `ultra_bots` + `scheduled_tasks` definitions and `ManagedPolicy`.
- **Webhook safety:** Incoming webhooks enforce constant-time URL token hash checks, 1 MiB body caps, per-task rate limits, atomic replay-dedupe + enqueue after per-task/per-owner/global buffer capacity checks, optional HMAC-SHA256 verification at both edge and receiving host, strict retained header allowlisting (preserving only safe metadata, declared non-sensitive filter/dedupe headers, and the configured HMAC signature header for native host re-verification), and query sanitization that strips API keys, auth tokens, secrets, and referrers before storage.

## Host Operator Configuration (Mode `0600`)

After provisioning the tailnet-restricted Worker per [./tailnet/README.md](./tailnet/README.md), place `ultra-bot-cloud.json` inside the active Ultra profile's `secrets/` directory (`<userdata>/secrets/ultra-bot-cloud.json`), or set `ULTRA_BOTS_CLOUD_CONFIG` to an isolated mode-`0600` file for console/test runs:

```json
{
  "origin": "https://<tailnet-provisioned-origin>",
  "secret": "<32+-char-random-secret-for-this-host>",
  "environmentId": "<active-environment-id>",
  "hostId": "<optional-defaults-to-environmentId>",
  "pollIntervalMs": 10000,
  "leaseMs": 120000
}
```

Lock permissions:

```bash
chmod 600 <userdata>/secrets/ultra-bot-cloud.json
```

If `environmentId` is set in the file and does not match the running Ultra profile's `ServerEnvironment` ID, the host fails closed and does not connect.

## Single-Host vs. Multi-Host (`pinned` and `any`)

- **Single-host mode (`cloudMode: "pinned"` or `"any"` with one host):** Works once `<userdata>/secrets/ultra-bot-cloud.json` is configured. Cloud owns schedule timing (`interval`, `once`, `fixed_time` across Northern and Southern hemisphere IANA DST rules) and durable offline webhook buffering. Local timers never duplicate-fire cloud Bots.
- **Adding a second eligible host for `cloudMode: "any"` (no manual DB editing):**
  1. Provision the second host's dedicated `hostId` and 32+ char secret in `ULTRA_BOTS_HOSTS_JSON` via [./tailnet/README.md](./tailnet/README.md), and write Host B's mode-`0600` `ultra-bot-cloud.json` inside Host B's Ultra profile.
  2. On Host B, create the matching Bot and triggers through Ultra's normal authorized Bot/MCP API (`botCommand({ type: "save", create: true, bot: { id: "<existing-bot-id>", ..., cloudMode: "any" } })` and `scheduledTasks.upsert({ id: "<existing-task-id>", botId: "<existing-bot-id>", ... })`), selecting Host B's own local project, model, `runtimeMode`, approval policy, instructions, and skills.
  3. Host B automatically announces its compatible local inventory on sync/poll and can claim dispatches whenever Host A is offline or busy, without mutating owner controls, downgrading signatures/filters, or clobbering the trigger's cloud webhook token hash.

## Tests

```bash
node --test mipmap/bots/worker.test.mjs
```

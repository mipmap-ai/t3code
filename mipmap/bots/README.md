# Ultra Bots Cloud Control Plane (`mipmap/bots`)

See [Using Bots in Ultra](./USAGE.md) for setup, conversational search, triggers and failover.

Internal Cloudflare Worker + SQLite-backed Durable Object (`BotControlPlane`) control plane module for native Ultra Bots.

`worker.mjs` is an internal application module and must **only** be exposed behind the private tailnet-only wrapper entrypoint (`./tailnet-entry.mjs`) so the control plane is reachable exclusively from devices on the tailnet. See [./tailnet/README.md](./tailnet/README.md) for tailnet-restricted provisioning, gateway configuration, and deployment.

Existing local Bots and scheduled tasks remain untouched unless a Bot explicitly sets `cloudMode: "pinned"` or `cloudMode: "any"` and the host's Ultra profile has a private mode-`0600` operator config.

## Security & Ownership Model

- **Tailnet-only access:** Do not deploy `worker.mjs` directly to a public endpoint. Provision and deploy only via the private tailnet gateway documented in [./tailnet/README.md](./tailnet/README.md).
- **Public webhooks:** The one exception is a signed webhook listed in the Worker secret `ULTRA_BOTS_PUBLIC_HOOK_PATH_HASHES` (comma-separated SHA-256 hashes, in hex, of the exact `/v1/hooks/<taskId>/<token>` path). An outside service calls `https://<workerOrigin>/v1/hooks/<taskId>/<token>` with a JSON `POST`. The URL token and the HMAC signature must both match. Without the secret, nothing is public. Update the hash when the token is rotated and remove it when the webhook is deleted. This route does not use the gateway secrets or Cloudflare Access, because the caller is outside the tailnet.
- **Zero inbound host ports:** Ultra hosts connect strictly via outbound HTTPS polling (`redirect: "manual"`).
- **Separate per-host credentials & explicit peer executor grants:** Each authenticated host has its own distinct 32+ character secret in `ULTRA_BOTS_HOSTS_JSON`, bound to its `X-Ultra-Host-Id` header and checked with constant-time SHA-256 comparison. Cross-host execution of `cloudMode: "any"` Bots requires an explicit operator grant via the optional `allowedExecutors: string[]` field on the owning host's record in `ULTRA_BOTS_HOSTS_JSON` (owner is always allowed; omitted `allowedExecutors` means owner-only). Eligibility is enforced directly from `env.ULTRA_BOTS_HOSTS_JSON` on every `sync`, `poll`, `ack`, `nack`, `renew`, and `status` request with zero cross-host disclosure.
- **Profile-scoped host config:** Production config lives inside the active Ultra profile's userdata `secrets/` directory at `<userdata>/secrets/ultra-bot-cloud.json` (mode `0600`, blocked from client file reads by `serverInternalPaths.ts`). Isolated dev/verification profiles never see another profile's config, never poll, never clear cloud inventory, and never consume jobs.
- **Owner-only shared mutations, canonical deletion, & permanent ownership tombstones:** Only the owning host can edit, canonically delete, or unlink a shared Bot or trigger (global `enabled`, `cloudMode`, schedule, time zone, HMAC signature/secret, filters, dedupe, or webhook token rotations). Rotating a webhook token immediately invalidates all pending and leased deliveries accepted under the old token and clears replay state. Secondary hosts granted via `allowedExecutors` on `cloudMode: "any"` can only register compatible local eligibility; incompatible inventory is rejected and never downgrades owner protections, and non-owner unlinks/deletes never delete the canonical Bot or trigger. When the owner explicitly turns cloud off (`unlinkedBotIds`) or deletes a Bot/trigger, all pending/leased work is removed and permanent SHA-256-hashed ownership tombstones are recorded (never evicted by age or quota; new-ID growth is refused at cap instead of evicting existing ownership records). Ordinary owner offline status retains `cloudMode: "any"` eligibility for granted peers; owner recreation/relinking must be explicit (`recreate: true`).
- **Strict lease & authority fencing:** Polling requires env-backed `allowedExecutors` grant, persisted host+bot+trigger eligibility, and live poll inventory, bounded in SQL and strictly capped by actual UTF-8 response bytes (including multi-byte Unicode IDs/payloads). Delivery age (`maxDeliveryAgeMinutes` / schedule deadlines) is enforced on claim. Lease `ack`, `nack`, and `renew` atomically verify lease ownership, token, deadline, and live env-backed authority, fencing expired or revoked leases immediately. Legitimate idempotent retries of an already-completed `ack` are authenticated against the winning host and lease token hash before checking current pin/grant state (so retries after `any -> pinned` still succeed cleanly).
- **No privilege elevation from cloud:** The cloud never stores or dispatches shell commands, instructions, skills, model selections, runtime modes, tools, or provider credentials. Hosts execute strictly from their own local `ultra_bots` + `scheduled_tasks` definitions and `ManagedPolicy`.
- **Webhook & clock DoS safety:** Incoming webhooks authenticate the hook ID and constant-time URL token hash with a single indexed lookup before any clock or queue maintenance; scheduled trigger ticks are bounded per batch (`100` due triggers per tick) with immediate continuation alarms. Webhooks enforce 1 MiB body caps, per-task rate limits, atomic replay-dedupe + enqueue after per-task/per-owner/global buffer capacity checks, streaming byte-bounded dedupe template hashing (preventing expansion OOM), optional HMAC-SHA256 verification at both edge and receiving host, strict retained header allowlisting, and strict query parameter allowlisting (retaining only safe non-secret routing metadata and declared non-sensitive filter/dedupe query parameters while stripping `code`, `pass`, `sid`, tokens, secrets, and arbitrary unlisted parameters before storage).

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
  1. Provision the second host's dedicated `hostId` and 32+ char secret in `ULTRA_BOTS_HOSTS_JSON` via [./tailnet/README.md](./tailnet/README.md), explicitly grant it in the owning host's `allowedExecutors` array (e.g. `{"host-a": {"secret": "...", "allowedExecutors": ["host-b"]}, "host-b": {"secret": "..."}}`), and write Host B's mode-`0600` `ultra-bot-cloud.json` inside Host B's Ultra profile.
  2. On Host B, create the matching Bot and triggers through Ultra's normal authorized Bot/MCP API (`botCommand({ type: "save", create: true, bot: { id: "<existing-bot-id>", ..., cloudMode: "any" } })` and `scheduledTasks.upsert({ id: "<existing-task-id>", botId: "<existing-bot-id>", ... })`), selecting Host B's own local project, model, `runtimeMode`, approval policy, instructions, and skills.
  3. Host B automatically announces its compatible local inventory on sync/poll and can claim dispatches whenever Host A is offline or busy, without mutating owner controls, downgrading signatures/filters, or clobbering the trigger's cloud webhook token hash.

## Updating hosts with native event triggers

Deploy the private control plane before updating hosts. Older workers reject the new sync, poll and lease confirmation fields. Upgrading hosts first can stop all cloud schedules and webhooks on those hosts. Pause automatic event triggers on every mirror during a mixed-version rollout. Older hosts still launch native events locally. Resume after all hosts have upgraded and synced the same Bot and trigger IDs.

Hosts retain the latest unsent observation per trigger across restarts for up to a day. The worker deduplicates shared observations and applies the configured delay and cooldown. A host under resource pressure gives peers a short opportunity to claim shared work. Once an executor confirms a launch, retries stay on that host so its durable receipt can prevent another launch. If it stays offline through expiry the dispatch can be missed. Check its run history before retrying manually.

## Tests

```bash
node --test mipmap/bots/worker.test.mjs mipmap/bots/tailnet/tailnet.test.mjs
```

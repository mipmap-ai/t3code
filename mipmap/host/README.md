# Ultra host supervisor

A private-host add-on to the per-login Ultra host (`host.py` in the host directory, usually `~/.ultra-host`). It replaces only `host.py run`. Everything else stays as it was: the state files, the profile, port 3773, digest and readiness checks, first-activation snapshot and handoff, the `host.py check` update job, and `host.py status`.

The supervisor also answers maintenance requests while the backend is hung. Desktop and mobile clients reach it through the supervisor protocol in `packages/contracts/src/ultraServerDashboard.ts`.

## What it does

- **Health**: it probes the backend every 15 s. After 3 failed checks in a row while the process is still alive, it reports the backend as `unresponsive`. A `recovered` event then records how long the outage lasted, whether the backend came back by itself or was restarted. It also reports PID, start time, last ready time and probe latency.
- **Hung backend**: after 10 minutes without one good check it asks once more and waits up to 15 s, because a normal check gives up after 2 s and a very slow backend fails those too. If no answer comes, it restarts the backend the way Restart now does. That ends live agent turns, so the limit is far above the report, which comes within a minute. Only time the Mac is awake counts and at least 20 checks must have failed, so a busy spell, sleep or a clock change doesn't trigger it. A backend that does answer is left running, and the 10 minutes start again. History shows that as a `slow` event, or as an `error` event if it answers as another release or environment. After 2 of these restarts in an hour it leaves a hung backend running until the hour has passed. A pending update or rollback stays queued.
- **Restart when idle**: waits for `host.py idle()` with a healthy backend. You can cancel it until it runs. If the backend is unresponsive, idle state can't be read, so the restart keeps waiting. If the backend is restarted because it hung, that completes the request.
- **Restart now**: needs `confirmation: "restart-now"`. The supervisor sends SIGTERM to the backend process it started, waits up to 100 s, then sends SIGKILL to that one PID and starts `current` again. Use it to recover a hung backend without waiting the 10 minutes, or a slow one, which is never restarted automatically. It never signals any other process.
- **Idle paths never force**: restart when idle, rollback and automatic updates only send SIGTERM. If the backend is still running after 100 s it is left running and the request or pending release is kept. If it has stopped answering too, it counts as hung. Like `host.py run`, they check idle again just before the stop and again after the snapshot; if work started, the backend returns to `current` and the pending release stays.
- **Crashes**: after an unexpected exit it restarts the backend. After 5 crashes in 10 minutes it stops trying until someone asks for a restart, unless it can undo a recent update (see Automatic rollback). A start that never becomes ready is retried every 30 s, also when the supervisor itself has just started. `host.py` must end a release that hangs while starting, with SIGKILL if needed, or that process keeps the port. A requested rollback or restart then runs without waiting for idle, and so does a staged update after 5 failed restarts in a row or 5 crashes in 10 minutes, unless a recent update can be undone instead. A start that fails because the port is taken or the profile changed doesn't count against the release. Restarting a hung backend isn't a crash and has its own limit, above.
- **Automatic updates**: pausing writes the `hold` file that `host.py` already honours, and resuming removes it. A pending release activates only when the host is idle and the backend is healthy, which matches the old loop. With no backend running it follows the Crashes rules. A pending release that fails to start is written to `failed` if `current` then starts. If neither starts, it stays pending and is tried again after 10 minutes, three times at most, so that a newer release can be staged. Free space is checked before every try, and too little only delays it. The snapshot from before the first try is kept until a backend has started.
- **Rollback**: only to the `previous` release, only when it has the same `databaseMigration` and `orchestrationProtocolVersion` as `current`, and only when idle or when no backend is running. The release digest is checked first, and the backend returns to `current` if the start fails. The rolled-back build is written to `failed`, so the update check doesn't reinstall it.
- **Automatic rollback**: when a release keeps failing within 12 hours of the update that activated it, the supervisor returns to `previous` without being asked. It follows the Rollback rules, except that it doesn't wait for idle because the backend is down, and it keeps the snapshot taken before the update instead of replacing it. Failing means 5 crashes in 10 minutes, 5 restarts in a row that never became ready, or a third hang within an hour. It tries once per update. If `previous` is missing, incompatible, the release recorded in `failed` or won't start, or fails later as well, the Crashes and Hung backend rules apply as usual, so it never switches back and forth. The time of the update is `updatedAt` in `activated`, which `host.py` ignores. A release without it is never rolled back automatically. That covers old records and releases that a rollback returned to.
- **History**: crash, restart, update and error events go to `supervisor-history.jsonl` (mode 0600, rotated at 1 MB). Before export, it removes home paths, absolute paths, addresses, emails, tailnet names and anything that looks like a key. Status includes the last 50 events. `supervisor.py export` returns up to 1000.
- **Damaged state**: an unreadable `previous`, `pending`, `failed`, `compatibility-review` or `identity` file never stops the supervisor. Status reports updates as blocked, rollback refuses with `state-unreadable`, an unreadable pending release is not activated, and an unreadable identity refuses every remote proof. If `current` is unreadable the running backend is left alone and queued requests are dropped.
- **Backend report**: it writes `<profile>/userdata/management/supervisor-status.json` (0600) on every probe. The backend shows that file in the dashboard.

There is no command channel: the five routes and their fixed JSON bodies are the whole interface.

## Access

| Path                                                   | Who                                                                    | Auth                                                                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `127.0.0.1:3775` under `/.well-known/t3/management/v1` | Enrolled desktop/mobile devices through the host's private HTTPS route | ES256 `T3-Management-Proof` from a device key listed in `userdata/management/enrollments.json`, which the backend writes when a paired device enrols |
| `control/supervisor.sock` (0600 in a 0700 directory)   | The host's OS user (`supervisor.py status` and so on)                  | Filesystem ownership                                                                                                                                 |

Every remote request fails closed with a bare `401` in these cases:

- the enrollment file is missing, unparsable, not owner-only, or for another environment
- the key is not enrolled or has expired
- the signature, method, path or body hash doesn't match
- `iat` is more than 60 s off
- the `jti` was already used

The `jti` replay cache is persisted. If that cache is unreadable, only proofs issued after the supervisor started are accepted.

Other limits:

- A key without the route's capability gets `403`.
- Each key can make 30 requests a minute.
- Bodies are capped at 4 KB and need a single plain `Content-Length`. `Transfer-Encoding` or a repeated or malformed length gets `400` and the connection is closed. A connection that stalls for 10 s is dropped.
- A repeated `requestId` returns the original result and doesn't run again.
- The listener refuses to bind anything but loopback, and binds its port exclusively. If the port is taken the backend and the local socket keep running, the conflict is recorded in history, and the bind is retried every 15 s.

Relay-only devices can't reach the supervisor while the backend is down, because the relay tunnel lives inside the backend.

## Install or upgrade

The supervisor needs a `host.py` with `check_snapshot_space(migrating=)` and `snapshot(migrating=)`. It must also end a release that hangs while starting. Beside one without those two functions, every staged update is quarantined without being tried. The installer doesn't check this.

Run from this directory of a checkout on the host, as the host's user:

```sh
python3 install.py plan                 # read-only: shows files to copy and the run agent change
python3 install.py stage                # copies control.py and supervisor.py beside host.py; host keeps running
python3 install.py activate --confirm   # when idle: backs up and rewrites the run agent, then reloads it
```

`activate` refuses while work is active. It keeps the original `ai.mipmap.ultra.host-run.plist` in `backup/` and builds the new agent with the deployed `jobs.py`, so the label, log, environment and KeepAlive policy stay the same. If the new agent fails to load, the original is restored.

To upgrade, run `stage` and then `activate --confirm` again. `stage` keeps the replaced files in `backup/supervisor-<time>/`.

To route remote clients to the supervisor, mount `/.well-known/t3/management/` on the existing private HTTPS route so it proxies to `http://127.0.0.1:3775`. The installer does not touch network configuration. Until the route is mounted, clients get `404` and show that recovery isn't set up.

## Revert

```sh
python3 install.py revert --confirm     # when idle: restores the original host.py run agent
```

The state files are unchanged, so `host.py run` takes over exactly where the supervisor stopped. The extra files (`control/`, `supervisor-history.jsonl`, `attempt`, `control.py`, `supervisor.py`) are inert and can stay.

## Operate locally

```sh
python3 -B supervisor.py status
python3 -B supervisor.py restart              # when idle
python3 -B supervisor.py restart --now --yes  # interrupts active work
python3 -B supervisor.py cancel | pause | resume
python3 -B supervisor.py rollback --yes
python3 -B supervisor.py export > ultra-supervisor.json
```

## Tests

```sh
python3 -B -m unittest discover -s mipmap/host/tests -t mipmap/host/tests
```

The tests run simulated backend children on random loopback ports in temporary directories. They use a fake `launchctl`. They never touch launchd, the live host directory, the profile, or the network beyond loopback.

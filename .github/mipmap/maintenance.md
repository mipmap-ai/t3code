# Maintaining the Mipmap fork

This repository tracks `pingdotgg/t3code`. Use short-lived branches and pull requests into `ultra` for Ultra releases. The separate `main` branch tracks upstream development.

## Rules for agents

- Keep each custom feature in a cohesive module within the existing application/package structure. Follow upstream conventions. Do not build a generic plugin framework just to isolate one feature.
- Keep changes to upstream-owned files limited to necessary integration points, such as navigation, route registration, typed RPC contracts, and service registration. Put feature logic in its own files; keep transport and registration code thin.
- Before changing shared infrastructure, check for an existing extension point. If a shared change is necessary, explain why in the PR and list the integration points that future upstream updates may affect.
- Do not mix a custom feature with unrelated refactors, dependency upgrades, formatting, file moves, or generated-file churn. Small diffs make upstream merges easier to assess.
- Follow existing boundaries for server services, contracts, and clients. Access skills on the destination environment's server through authorized service methods; do not assume the browser or desktop is on the same machine as the files.
- Keep reusable skill parsing/storage independent of provider-specific discovery paths and UI. Use small provider adapters where needed. Review support for web, desktop, mobile, remote environments, and each relevant provider.
- Test meaningful feature behavior and affected integration points. Include applicable checks and remaining limitations in the PR. Do not claim that a clean Git merge establishes behavioral compatibility.
- Preserve upstream history with merge commits. Never rebase or force-push shared `main` or `ultra`, automatically choose `ours`/`theirs`, or discard upstream fixes to make a conflict disappear.
- Resolve conflicts deliberately, preserving upstream fixes and the fork's intended behavior, then run affected checks. Keep unresolved updates as drafts.
- Keep upstream-facing improvements separable when practical. Publishing contributions to upstream still requires the maintainer's authorization.

## Merging into `ultra`

`ultra` uses a GitHub merge queue. When a PR is ready, add it to the queue once and leave its branch alone. GitHub tests it together with `ultra` and the PRs ahead of it, then merges it with a merge commit. Being behind `ultra` is fine: do not merge `ultra` into the branch just to catch up, because each push restarts its check. Update the branch only for a conflict, or when newer work on `ultra` affects the change. If the queue drops a PR, read the failed check on the queue's commit before adding it again.

## Updating Ultra to a stable release

1. Run `./ultra updates` to compare the published `origin/ultra` base with stable T3 tags. Check for an existing update PR first. When the branch that follows upstream (below) is up to date, finish the release there and skip to step 4.
2. From a clean branch off the latest `origin/ultra`, run `./ultra updates --prepare BRANCH` with the checked-out branch name. Add `--version X.Y.Z` to pick a specific release. Git keeps both parents and the command stages the release in `mipmap/upstream.json`. Leave the original import in `mipmap/features.json` untouched.
3. If Git stops, use `./ultra updates --review` to divide conflicts and automatic merges by area and Ultra feature. For example, `./ultra updates --review apps/mobile` lists individual files and comparison commands. Resolve and stage each file, then repeat the prepare command. It resumes the same release. Review automatic merges even when no conflicts occurred. Neither command pushes. For a large release, add `--step` to every prepare command. It merges only as much of the release as conflicts in at most 25 files, or `--step FILES`, as its own commit. Check each step, then repeat the command until it reports the release itself. Keep the steps on the feature branch: only a complete release changes `mipmap/upstream.json`, passes `--verify` and goes to `ultra`, in one PR.
4. Install the frozen dependencies. On a Mac with access to the [Android release repository](../../mipmap/play/README.md), run `./ultra updates --verify` on the committed candidate. It checks both stores' dependency pins, release helpers, mobile tests, iOS and Android JS bundles, the desktop bundle and six Electron flows in temporary profiles. It prints the log and screenshot directory. Push the branch, run the hosted [Ultra checks](https://github.com/mipmap-ai/ultra-android-ci#readme) on the exact commit instead of the full suite on a Mac, and verify the affected flows on devices.
5. Use a PR into `ultra`. Require Ultra Verification on the current head and use a merge commit to preserve the release ancestry. Check the merged tree against the candidate, then verify [Apple](../../mipmap/testflight/README.md) and [Android](../../mipmap/play/README.md) on the merged revision. Hosted builds own packaged checks, signing and distribution.

## Following upstream between releases

`sync/upstream-main` is a standing branch that takes in upstream `main` a little at a time, so a stable release is mostly merged by the time it is published. It never ships as it is: only a complete stable release passes `--verify` and goes to `ultra`.

On a clean checkout of the branch, `./ultra updates --prepare sync/upstream-main --follow` makes one merge and commits it without pushing:

- Published Ultra, if the branch lacks any of it.
- Otherwise the exact tag of a stable release newer than Ultra's, once there is one.
- Otherwise upstream `main` as it was a day ago. Stable releases have been cut within hours of their commit, so the delay keeps the branch from passing one.

Upstream steps are limited to 25 conflicted files, like `--step`. Resolve and repeat the command as in step 3 above. Incoming migrations get their Ultra numbers during the merge. Push the branch and run the hosted Ultra checks on each step.

When the release is complete, continue with step 4 above from this branch. The command adds nothing more until that PR has merged, and then carries on. Finish releases here rather than on another branch: Git cannot cleanly merge Ultra back into this one if a different branch brought in the same upstream commits.

If the branch did pass a release, the command changes nothing and names the last merge to start a release branch from. That branch replaces this one.

## Updating the development branch

`.github/workflows/mipmap-upstream-sync.yml` runs on pushes to this fork's `main`, including feature PR merges, and on manual dispatch. There is no schedule and no trigger for upstream-only changes. If nobody changes the fork, it stays at its current upstream version until a manual run.

The workflow checks the latest upstream `main` and does nothing if it is already included. Otherwise it prepares one draft PR on `mipmap/upstream-sync`. A pending update PR is left intact so a later run cannot overwrite someone's conflict resolutions. After that PR merges, the next check finds upstream already included unless new upstream commits arrived.

For a clean merge, the update branch contains a merge commit preserving fork changes. For conflicts, it contains upstream's head and the draft PR lists the conflicting files. Merge the fork's `origin/main` into that update branch, resolve conflicts, and validate before merging the PR.

The job defaults to `GITHUB_TOKEN` with repository contents and PR write permissions. Mipmap's enterprise and organization policies allow Actions to create pull requests, and this fork inherits that permission. If policy later blocks PR creation, the workflow instead prepares the update branch and puts a draft PR creation link and body in its job summary. Other API errors fail the job. It does not automatically approve or merge PRs.

No extra token is required for automatic PR creation. To also trigger CI automatically, configure the optional `MIPMAP_UPSTREAM_SYNC_TOKEN` Actions repository secret with a GitHub App installation token or a fine-grained token scoped to this fork, with Contents and Pull requests write access. Workflow file updates may additionally need Workflows write access. An App token must be refreshed before expiry; a fixed installation token is not a permanent setup. Never commit tokens. Changes created with this optional token can trigger CI, unlike those created with `GITHUB_TOKEN`.

GitHub does not trigger push or PR CI for PRs created with `GITHUB_TOKEN`. A maintainer can close and reopen the draft PR to trigger PR CI, or explicitly run appropriate checks. Upstream workflows use custom Blacksmith runners and deployment credentials that this fork may not have; an absent, queued, or skipped check is not a pass. Configure fork-compatible runners and required checks before making updates eligible for automatic merging.

Run manually with `gh workflow run mipmap-upstream-sync.yml --repo mipmap-ai/t3code --ref main`.

## Database migration numbers

A database runs only the migrations above its last recorded number, so a number that has shipped in Ultra never changes meaning. Upstream picks its numbers without knowing about Ultra's, so its new migrations get the next free Ultra numbers when they arrive. A migration's name stays the same and identifies it on both sides.

`./ultra migrations` renumbers a feature branch's unshipped migrations to follow the last one on `origin/ultra`, including file names, imports, tests and the numbers pinned in `Migrations.ts`. It stages the result and commits nothing. Run it when Ultra ships a migration while your branch has its own. `./ultra migrations --check` only reports problems.

## Upgrading an Ultra database

The server's own migrations commit one by one, so a failure part way can leave a database that neither the old nor the new build opens. For a release with many or slow migrations, `migrate-ultra-db.ts` upgrades a copy instead, checks it, and then replaces the database with it in one rename. It starts from whatever migration the database is at and goes to the last one in the checkout. Run it on macOS or Linux, with the server stopped, before starting the new build:

1. Stop the T3 server and close every Ultra app that uses the T3 home. The script stops nothing itself and refuses while either has the database open.
2. In the new build's checkout, run `node apps/server/scripts/migrate-ultra-db.ts --base-dir <T3 home>`. This upgrades a copy, checks every original row and changes nothing.
3. Run it again with `--apply`. It keeps a verified backup under `<T3 home>/ultra-upgrades` and puts the upgraded copy in place. If it fails or the computer stops, the database is still the old one or already the new one; run the same command again.
4. Start the new build. Delete the backup once you no longer need to go back.

The disk needs room for about three more copies of the database while this runs.

The script expects a migration to leave existing rows alone and new tables empty. One that rewrites or fills data needs a rule in `migrate-ultra-db-rules.ts`, or the check fails and names the tables. Add those rules in the PR that brings the migration in, and run the script on a database from the last shipped release before merging.

Backups are only ever deleted by hand. A run that was stopped can leave an `unfinished-*.sqlite` file in the backup folder, and the next run on the same database removes that one file. If a crash leaves a `<from>-to-<to>-*` folder without `upgrade.json`, the database was not replaced from it.

To go back, stop the server and run the script with `--restore <backup folder>`, then start only the old build. Once T3 has written to the upgraded database, this refuses unless you add `--discard-later-writes`, because that work is not in the backup. The database it replaces is then kept beside the backup as `replaced-1.sqlite`.

# Ultra Android releases

[Ultra Android on GitHub Actions](https://github.com/mipmap-ai/ultra-android-ci/actions/workflows/ultra-play.yml) builds the latest published `ultra` revision on Linux and delivers `ai.mipmap.ultra` to **Google Play internal testing**. Use the [release repository](https://github.com/mipmap-ai/ultra-android-ci#readme) for environment setup, signed validation, retries and pausing releases. The [Apple workflows](../testflight/README.md) run independently.

The release repository requests a check every five minutes. [GitHub may delay or drop scheduled starts](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule). Only the latest revision is eligible. Look for a run with a bundle job and match the Ultra revision in its log to this repository. The commit on the Actions header belongs to the release scripts. An unchanged branch can finish with just the selection job.

Confirm the version code and full revision in the release summary and in Google Play's internal track. A validation run checks the upload signature and Google Play access without uploading. Check installation and the affected flows separately on the device.

## Changing the publisher

The release runner uses a reviewed subset of this repository's Python modules. Changes to [the Play helper](release.py) or its imports may require an update to the [reviewed file hashes](https://github.com/mipmap-ai/ultra-android-ci/blob/main/publisher.sha256). Review both changes together. A mismatch stops signing before any Google Play write. Run `./ultra updates --verify` before pushing. Leave the historical `DEFAULT_UPSTREAM_VERSION` in the reviewed constants file alone during syncs. The current release comes from [upstream.json](../upstream.json).

Keep the legacy Google Play Bots and local timers disabled. The old local ledger does not track hosted releases. Opening a second Play edit can interfere with a release in progress. For an uncertain commit, check the internal track first. A fresh manual publish recognizes a completed release for the same revision and skips the upload.

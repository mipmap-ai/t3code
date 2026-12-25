# Ultra Code releases on Apple platforms

The release workflows use the Ultra Code product in Xcode Cloud. They share its build counter and deliver the `ultra` branch of `mipmap-ai/t3code` to **Ultra Internal** in TestFlight. Keep local TestFlight publishers disabled.

| Workflow      | Container                                       | Scheme         | Release trigger                    |
| ------------- | ----------------------------------------------- | -------------- | ---------------------------------- |
| Ultra Desktop | [Mac project](desktop/UltraDesktop.xcodeproj)   | `UltraDesktop` | Every change to `ultra`            |
| Ultra iOS     | [iOS workspace](mobile/UltraMobile.xcworkspace) | `UltraMobile`  | Sundays at 6 PM Eastern on `ultra` |

The Mac workflow queues a build as soon as the branch changes. Keep [auto-cancel](https://developer.apple.com/documentation/xcode/xcode-cloud-workflow-reference) off on this workflow. Cancellation can leave a processed build without testers. The iOS schedule is independent. Neither trigger requires a developer Mac to stay signed in.

## Verify the proposed merge

Use the [UltraVerification project](verification/UltraVerification.xcodeproj) and shared `UltraVerification` scheme for a separate **Ultra Verification** workflow. Select a required macOS Build action, no signing variables, no Archive and no post-actions. Use two start conditions: **Pull Request Changes** targeting only `ultra`, where superseded runs on the same PR may cancel, and **Branch Changes** for branches beginning with `gh-readonly-queue/ultra/`, with auto-cancel off. GitHub creates those branches for its merge queue, and a queued PR cannot merge until the check reports on them. When editing start conditions through the App Store Connect API, send both in one request: Apple clears a condition that is left out. A temporary manual build on the candidate branch can verify the setup before activation.

The [check](verification/check.py) verifies both PR revisions are ancestors of the checkout and runs the repository suite against the upstream tag in the Ultra manifest. It also covers Bot avatar routing, direct thread messages and scheduled tasks, reusing only passing results for the same tree. This extra coverage runs in Cloud. The build step requires a successful result for that checkout. To regenerate the project, run `xcodegen generate` in `verification`.

Protect `ultra` on GitHub. Require a pull request, the merge queue and [the successful Xcode Cloud check](https://developer.apple.com/documentation/xcode/configuring-requirements-for-merging-a-pull-request). Confirm the exact check name and provider on a live PR. Only the production desktop push workflow relies on that check. Manual archives and other workflows repeat the full suite. If moving or removing branch protection, restore the full suite in [desktop_checks](desktop/host.py) first.

If GitHub shows no check, compare the PR number and head commit with the repository’s pull requests in Xcode Cloud. Confirm the [Pull Request Changes trigger](https://developer.apple.com/documentation/xcode/configuring-start-conditions) accepts the source and targets `ultra`. If Apple lists both branches but lacks the PR, check the repository connection and event delivery. After an update, verify the check appears on the new head. A manual branch build alone cannot verify the proposed merge.

## Set up or repair a workflow

1. Check the [desktop prerequisites](desktop/README.md) or [mobile prerequisites](mobile/README.md) and the shared [tool setup](cloud-tools.sh). Keep signing with Xcode Cloud. No signing keys or API tokens belong in the checkout.
2. To validate a candidate, use a separate manual workflow. Set the Archive action’s **Deployment Preparation** to **None** and omit distribution post-actions. Verify the branch, exact commit and shared scheme before starting. Check the original Apple export and its signatures. Validation may create an upload record containing only metadata. Check for a linked build before assuming a binary reached TestFlight.
3. For internal releases, restrict every start condition to the exact `ultra` branch. Use one required Archive action with automatic signing and **TestFlight (Internal Testing Only)**. Select **Ultra Internal** in the [TestFlight post-action](https://developer.apple.com/documentation/xcode/creating-a-workflow-that-builds-your-app-for-distribution). Keep external testing and App Store submission off.
4. When moving between publishers, check both platforms and any reserved legacy numbers before [advancing the Cloud counter](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds). Allow Cloud to allocate a fresh number for each attempt.

## Confirm delivery

In App Store Connect, match the Cloud run to the repository, revision, platform and linked TestFlight build. Check successful processing, internal-only eligibility and active testing with the intended group. Verify the installed version and affected flows separately. For a missing build, check start conditions, cancellations, the failing action, processing status and group assignment before retrying.

If distribution alone was interrupted, confirm the archive succeeded for the current release revision and the linked Mac build is valid, unexpired and internal-only. Once Apple has finished processing, add that same build to **Ultra Internal** if missing and confirm it reaches `IN_BETA_TESTING`. Never promote a superseded revision or bypass a failed verification or archive. A failed test belongs in a corrective PR.

The Mac installer contains the sandboxed client. The separate host artifact stays in the original Xcode archive, outside the installer. Only accept a verified host for the published revision after its matching Mac build reaches the internal group. A failed or cancelled run must leave the running host in place.

The local packaging and release helpers also serve tests and diagnostics. Do not use the legacy uploader to retry Cloud releases. Inspect [Xcode Cloud usage](https://developer.apple.com/documentation/xcode/reviewing-xcode-cloud-usage-data) when tuning frequency. Elapsed time and billed compute can differ.

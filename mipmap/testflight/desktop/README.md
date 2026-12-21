# Ultra desktop archives in Xcode Cloud

Open [UltraDesktop.xcodeproj](UltraDesktop.xcodeproj) in Xcode and select the shared **UltraDesktop** scheme for the existing Ultra Code Mac app. The project and scheme are committed. To regenerate them after editing [project.yml](project.yml), run `xcodegen generate` from this directory.

## Workflow

- Use the `mipmap-ai/t3code` repository and its `ultra` release branch. Select this project at `mipmap/testflight/desktop/UltraDesktop.xcodeproj`.
- For [internal releases](../README.md), limit **Branch Changes** to `ultra` and leave **Auto-cancel Builds** off so a later push cannot interrupt tester assignment. Require one macOS Archive action with automatic signing. Set **Deployment Preparation** to **TestFlight (Internal Testing Only)** and distribute successful builds to **Ultra Internal**.
- For a validation run, use a separate manual workflow limited to the candidate branch with **Deployment Preparation** set to **None** and no post-actions.
- Set `ULTRA_SIGNING_TEAM_ID` to the ten-character Apple Developer Team ID that matches the Mac distribution profile. The Cloud account identifier in `CI_TEAM_ID` can be a UUID. Keep certificates, API keys and provisioning profiles out of the repository.
- When migrating from a different publisher, [check the next Cloud build number](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds) against App Store Connect and the current release ledger. Advance it beyond both when needed. Cloud assigns a number even to an archive used only for validation.

## What to verify

[Post-clone](ci_scripts/ci_post_clone.sh) uses the checkout and commit supplied by Xcode Cloud. It installs the pinned build tools and [checks the upstream tag and ancestry](host.py). The [required PR check](../README.md#verify-the-proposed-merge) covers the full set of changes from upstream. Production pushes run desktop packaging and host tests, every feature check and all packaged journeys. The pipeline verifies the host release and its evidence before [packaging](prepare.py) prepares the Mac App Store payload in temporary storage outside the repository.

[Staging](stage-payload.sh) copies the application, checks the signing team and [signs nested code](sign-nested.py) inside out. Xcode processes the app metadata and signs the outer bundle. [Post-build](ci_scripts/ci_post_xcodebuild.sh) verifies metadata, signatures, sandbox inheritance and the Electron IPC application group.

For validation runs, check the exported App Store installer separately. Xcode Cloud can produce a distribution-signed export from an ad hoc archive. Verify the installer, app, profile, entitlements and nested signatures. Use Apple's `xcrun altool --validate-app` on the original package and confirm its digest stays unchanged. This does not upload to TestFlight.

## Host updates

The [archive post-action](archive-host.sh) retains the verified non-MAS application and its evidence in `UltraHost.tar.gz` at the root of the Xcode archive. This file stays outside the app and its installer. Post-build checks require an exact match to the original host archive. Only use this separate channel for internal hosts after verifying the Cloud workflow, source revision, release evidence, bundle digest and internal TestFlight assignment. Never use the sandboxed Mac App Store build as a host.

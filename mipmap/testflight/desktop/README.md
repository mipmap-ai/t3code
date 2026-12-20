# Ultra desktop archives in Xcode Cloud

Open [UltraDesktop.xcodeproj](UltraDesktop.xcodeproj) in Xcode and select the shared **UltraDesktop** scheme for the existing Ultra Code Mac app. The project and scheme are committed. To regenerate them after editing [project.yml](project.yml), run `xcodegen generate` from this directory.

## Workflow

- Use the `mipmap-ai/t3code` repository and its `ultra` release branch. Select this project at `mipmap/testflight/desktop/UltraDesktop.xcodeproj`.
- Start manually. Use one macOS Archive action, automatic signing, **Deployment Preparation** set to **None**, and no post-actions. Keep TestFlight distribution off during validation.
- Set `ULTRA_SIGNING_TEAM_ID` to the ten-character Apple Developer Team ID that matches the Mac distribution profile. The Cloud account identifier in `CI_TEAM_ID` can be a UUID. Keep certificates, API keys and provisioning profiles out of the repository.
- Before starting a run, [check the next Cloud build number](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds) against App Store Connect and the current release ledger. Advance it beyond both when needed. Validation alone reserves no production number.

## What to verify

[Post-clone](ci_scripts/ci_post_clone.sh) uses the checkout and commit supplied by Xcode Cloud. It installs the pinned build tools, then [prepares](prepare.py) the Electron desktop and its Mac App Store payload with the existing release helpers. Packaging runs in temporary storage outside the repository. The generated application and entitlements remain in the ignored `.work` directory for the archive action.

[Staging](stage-payload.sh) copies the application, checks the signing team and [signs nested code](sign-nested.py) inside out. Xcode processes the app metadata and signs the outer bundle. [Post-build](ci_scripts/ci_post_xcodebuild.sh) verifies metadata, signatures, sandbox inheritance and the Electron IPC application group.

Check the exported App Store installer separately. Xcode Cloud can produce a distribution-signed export from an ad hoc archive. Verify the installer, app, profile, entitlements and nested signatures. Use Apple's `xcrun altool --validate-app` on the original package and confirm its digest stays unchanged. This does not upload to TestFlight.

The archive action does not run the complete desktop regression suite, ship the separate host application, or replace the release ledger. Keep those checks and the existing publisher in place until the release handoff is verified.

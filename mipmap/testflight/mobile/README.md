# Ultra iOS in Xcode Cloud

Use the existing Ultra Code product and the [UltraMobile workspace](UltraMobile.xcworkspace) in `mipmap-ai/t3code`. Choose the shared **UltraMobile** scheme and a single iOS Archive action with automatic signing. Both Apple platforms share the product’s Cloud build counter.

## Workflow settings

- Set `ULTRA_SIGNING_TEAM_ID` to the Apple Developer Team ID on the existing app. The cloud account ID can differ.
- Match `ULTRA_IOS_NOTIFICATION_EXTENSION` to the current production app. Set it to `1` to embed the notification service or `0` to omit it. Only set `ULTRA_IOS_ASSOCIATED_DOMAINS` if the existing app uses associated domains. Separate multiple entries with commas.
- Validate a manual archive with Deployment Preparation set to **None** and no post-actions. Check the original exported IPA, app and extension signatures, provisioning, entitlements, app group, version, embedded bundle and Apple validation result.
- For [internal releases](../README.md), use only the weekly start condition on `ultra` at 6 PM Eastern on Sunday. Require the iOS archive, select **TestFlight (Internal Testing Only)** and distribute successful builds to **Ultra Internal**. Keep the former local Apple publisher disabled.

## Source and signing

[Post-clone](ci_scripts/ci_post_clone.sh) installs the locked JavaScript dependencies and runs [Expo prebuild and CocoaPods](prepare.py) in a clean checkout. The workspace points at the generated projects under `apps/mobile/ios`. Expo’s app target identifier is checked against the shared scheme each time.

CocoaPods adds Clerk’s Swift packages to the generated project. Xcode Cloud requires their [lockfile](UltraMobile.xcworkspace/xcshareddata/swiftpm/Package.resolved) in the committed workspace. When those dependencies change, run `xcodebuild -resolvePackageDependencies -workspace UltraMobile.xcworkspace -scheme UltraMobile` from this directory after prebuild and pod installation. Review and commit the updated lockfile with the dependency change.

[Target configuration](configure-project.cjs) sets automatic signing and the same version for Ultra and each extension. The app and extensions use Xcode Cloud signing. Do not add local provisioning profiles or signing keys. The [archive check](check_archive.py) requires the exact set of extensions, matching versions, the embedded JavaScript bundle and disabled Expo updates.

Run the unit tests from the repository root with `python3 -B -m unittest mipmap.testflight.ios_test mipmap.testflight.mobile.archive_test`.

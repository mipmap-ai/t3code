# Ultra Code releases on Apple platforms

Both workflows use the Ultra Code product in Xcode Cloud. They share its build counter and deliver the `ultra` branch of `mipmap-ai/t3code` to **Ultra Internal** in TestFlight. Keep local TestFlight publishers disabled.

| Workflow      | Container                                       | Scheme         | Release trigger                     |
| ------------- | ----------------------------------------------- | -------------- | ----------------------------------- |
| Ultra Desktop | [Mac project](desktop/UltraDesktop.xcodeproj)   | `UltraDesktop` | Changes to `ultra` with auto-cancel |
| Ultra iOS     | [iOS workspace](mobile/UltraMobile.xcworkspace) | `UltraMobile`  | Sundays at 6 PM Eastern on `ultra`  |

The Mac workflow queues a build as soon as the branch changes. A newer push can [cancel a running Mac build](https://developer.apple.com/documentation/xcode/xcode-cloud-workflow-reference). The former five-minute delay no longer applies. The iOS schedule is independent. Neither trigger requires a developer Mac to stay signed in.

## Set up or repair a workflow

1. Check the [desktop prerequisites](desktop/README.md) or [mobile prerequisites](mobile/README.md) and the shared [tool setup](cloud-tools.sh). Keep signing with Xcode Cloud. No signing keys or API tokens belong in the checkout.
2. To validate a candidate, use a separate manual workflow. Set the Archive action’s **Deployment Preparation** to **None** and omit distribution post-actions. Verify the branch, exact commit and shared scheme before starting. Check the original Apple export and its signatures. Validation may create an upload record containing only metadata. Check for a linked build before assuming a binary reached TestFlight.
3. For internal releases, restrict every start condition to the exact `ultra` branch. Use one required Archive action with automatic signing and **TestFlight (Internal Testing Only)**. Select **Ultra Internal** in the [TestFlight post-action](https://developer.apple.com/documentation/xcode/creating-a-workflow-that-builds-your-app-for-distribution). Keep external testing and App Store submission off.
4. When moving between publishers, check both platforms and any reserved legacy numbers before [advancing the Cloud counter](https://developer.apple.com/documentation/xcode/setting-the-next-build-number-for-xcode-cloud-builds). Allow Cloud to allocate a fresh number for each attempt.

## Confirm delivery

In App Store Connect, match the Cloud run to the repository, revision, platform and linked TestFlight build. Check successful processing, internal-only eligibility and active testing with the intended group. Verify the installed version and affected flows separately. For a missing build, check start conditions, cancellations, the failing action, processing status and group assignment before retrying.

The Mac installer contains the sandboxed client. The separate host artifact stays in the original Xcode archive, outside the installer. Only accept a verified host for the published revision after its matching Mac build reaches the internal group. A failed or cancelled run must leave the running host in place.

The local packaging and release helpers also serve tests and diagnostics. Do not use the legacy uploader to retry Cloud releases. Inspect [Xcode Cloud usage](https://developer.apple.com/documentation/xcode/reviewing-xcode-cloud-usage-data) when tuning frequency. Elapsed time and billed compute can differ.

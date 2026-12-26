import type { ExpoConfig } from "expo/config";

import { BRAND_ASSET_PATHS } from "../../scripts/lib/brand-assets.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

type AppVariant = "development" | "preview" | "production";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);
// Expo's TypeScript setup otherwise installs `typescript` on every start; we typecheck with tsrs.
process.env.EXPO_NO_TYPESCRIPT_SETUP = "1";

const APP_VARIANT = resolveAppVariant(repoEnv.APP_VARIANT);
const isUltraAndroidPlayBuild = repoEnv.ULTRA_ANDROID_PLAY === "1";
const isUltraIosTestFlightBuild = repoEnv.ULTRA_IOS_TESTFLIGHT === "1";
const isUltraBuild = isUltraAndroidPlayBuild || isUltraIosTestFlightBuild;
const androidGoogleServicesFile = isUltraAndroidPlayBuild
  ? repoEnv.ULTRA_ANDROID_GOOGLE_SERVICES_FILE
  : repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE;
const ultraAndroidVersionCode = parsePositiveInteger(repoEnv.ULTRA_ANDROID_VERSION_CODE ?? "1");
if (isUltraAndroidPlayBuild) {
  if (
    APP_VARIANT !== "production" ||
    isUltraIosTestFlightBuild ||
    repoEnv.T3CODE_IOS_PERSONAL_TEAM === "1"
  ) {
    throw new Error("ULTRA_ANDROID_PLAY=1 requires production without iOS build flags.");
  }
  if (ultraAndroidVersionCode === undefined || ultraAndroidVersionCode > 2_100_000_000) {
    throw new Error("ULTRA_ANDROID_VERSION_CODE must be an integer between 1 and 2100000000.");
  }
}
if (
  APP_VARIANT === "production" &&
  !isUltraAndroidPlayBuild &&
  process.env.VITEST === undefined &&
  repoEnv.T3CODE_ALLOW_UNCONFIGURED_MOBILE !== "1" &&
  (!repoEnv.T3CODE_RELAY_URL?.trim() ||
    !repoEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() ||
    !repoEnv.EXPO_PUBLIC_CLERK_JWT_TEMPLATE?.trim())
) {
  throw new Error(
    "Production mobile builds require T3 Connect public configuration (T3CODE_RELAY_URL, T3CODE_CLERK_PUBLISHABLE_KEY, T3CODE_CLERK_JWT_TEMPLATE). Build via t3-patcher (`python3 scripts/patcher.py publish-android` or `apply --platform android|ios`), or set T3CODE_ALLOW_UNCONFIGURED_MOBILE=1.",
  );
}
const isIosPersonalTeamBuild = repoEnv.T3CODE_IOS_PERSONAL_TEAM === "1";
const ULTRA_IOS_ASC_APP_ID = "6846850178";
const ULTRA_IOS_DEFAULT_BUNDLE_ID = "ai.mipmap.ultra";
const ULTRA_DISPLAY_NAME = "Ultra";
const ULTRA_IOS_LISTING_NAME = "Ultra Code";
const ULTRA_URL_SCHEME = "ultra";
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const IOS_BUILD_NUMBER_PATTERN = /^[0-9]+(?:\.[0-9]+){0,2}$/;
const ASSOCIATED_DOMAIN_PATTERN = /^[a-z0-9-]+:[A-Za-z0-9.-]+(?::\d+)?$/;

const runtimeVersionPolicy =
  process.env.MOBILE_VERSION_POLICY ??
  (isUltraBuild || APP_VARIANT === "development" ? "appVersion" : "fingerprint");

const personalTeamBundleIdentifier = repoEnv.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?.trim();
const IOS_BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

if (isUltraIosTestFlightBuild && APP_VARIANT !== "production") {
  throw new Error("ULTRA_IOS_TESTFLIGHT=1 requires APP_VARIANT=production (or unset).");
}
if (isUltraIosTestFlightBuild && isIosPersonalTeamBuild) {
  throw new Error("ULTRA_IOS_TESTFLIGHT=1 cannot be combined with T3CODE_IOS_PERSONAL_TEAM=1.");
}

const ultraIosBundleIdentifier = repoEnv.ULTRA_IOS_BUNDLE_ID?.trim() || ULTRA_IOS_DEFAULT_BUNDLE_ID;
if (isUltraIosTestFlightBuild && !IOS_BUNDLE_IDENTIFIER_PATTERN.test(ultraIosBundleIdentifier)) {
  throw new Error(
    "ULTRA_IOS_BUNDLE_ID must be a reverse-DNS identifier such as ai.mipmap.ultra when ULTRA_IOS_TESTFLIGHT=1.",
  );
}

const ultraIosTeamId =
  repoEnv.ULTRA_IOS_TEAM_ID?.trim() || repoEnv.APPLE_TEAM_ID?.trim() || undefined;
if (
  isUltraIosTestFlightBuild &&
  ultraIosTeamId !== undefined &&
  !APPLE_TEAM_ID_PATTERN.test(ultraIosTeamId)
) {
  throw new Error(
    "ULTRA_IOS_TEAM_ID (or APPLE_TEAM_ID) must be a 10-character Apple Team ID (A-Z, 0-9).",
  );
}

const ultraIosBuildNumber = repoEnv.ULTRA_IOS_BUILD_NUMBER?.trim() || undefined;
if (
  isUltraIosTestFlightBuild &&
  ultraIosBuildNumber !== undefined &&
  !IOS_BUILD_NUMBER_PATTERN.test(ultraIosBuildNumber)
) {
  throw new Error(
    "ULTRA_IOS_BUILD_NUMBER must match CFBundleVersion format (digits or dot-separated integers, e.g. 1 or 1.0.1).",
  );
}

const ultraIosAssociatedDomains = parseAssociatedDomains(repoEnv.ULTRA_IOS_ASSOCIATED_DOMAINS);
const ultraIosAppleSignIn = repoEnv.ULTRA_IOS_APPLE_SIGN_IN !== "0";

// Compiled into the native project. Without a relay, Observe's native side could dispatch to
// Expo's own ingest before observe.ts turns it off; `.invalid` never resolves (RFC 6761).
const observeEndpointUrl =
  !isUltraAndroidPlayBuild && repoEnv.T3CODE_RELAY_URL?.trim()
    ? new URL("/v1/mobile/observe", repoEnv.T3CODE_RELAY_URL.trim()).toString()
    : "https://observe.invalid";

const fromRepoRoot = (relativePath: string) => `../../${relativePath}`;
const androidAdaptiveForeground = "./assets/android-icon-foreground.png";

if (
  isIosPersonalTeamBuild &&
  (!personalTeamBundleIdentifier ||
    !IOS_BUNDLE_IDENTIFIER_PATTERN.test(personalTeamBundleIdentifier))
) {
  throw new Error(
    "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3code when T3CODE_IOS_PERSONAL_TEAM=1.",
  );
}

const DEVELOPMENT_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#347FF8",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-dev.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#00639B",
} as const;

const PREVIEW_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#111533",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-nightly.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#7565C7",
} as const;

const RELEASE_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIconComposerProject),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#000000",
  androidAdaptiveBackgroundImage: undefined,
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#FFFFFF",
} as const;

const VARIANT_CONFIG = {
  development: {
    appName: "T3 Code Dev",
    scheme: "t3code-dev",
    iosBundleIdentifier: "com.t3tools.t3code.dev",
    androidPackage: "com.t3tools.t3code.dev",
    relyingParty: "clerk.t3.codes",
    assets: DEVELOPMENT_ASSETS,
  },
  preview: {
    appName: "T3 Code Preview",
    scheme: "t3code-preview",
    iosBundleIdentifier: "com.t3tools.t3code.preview",
    androidPackage: "com.t3tools.t3code.preview",
    relyingParty: "clerk.t3.codes",
    assets: PREVIEW_ASSETS,
  },
  production: {
    appName: "T3 Code",
    scheme: "t3code",
    iosBundleIdentifier: "com.t3tools.t3code",
    androidPackage: "com.t3tools.t3code",
    relyingParty: "clerk.t3.codes",
    assets: RELEASE_ASSETS,
  },
} as const;

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    case undefined:
      return "production";
    default:
      throw new Error("APP_VARIANT must be development, preview, or production.");
  }
}

const variant = VARIANT_CONFIG[APP_VARIANT];
// Copied thread links open the app. app.t3.codes/.well-known lists every variant's identifiers.
const HOSTED_APP_HOST = "app.t3.codes";
const iosBundleIdentifier = isUltraIosTestFlightBuild
  ? ultraIosBundleIdentifier
  : isIosPersonalTeamBuild
    ? personalTeamBundleIdentifier!
    : variant.iosBundleIdentifier;
const appDisplayName = isUltraBuild ? ULTRA_DISPLAY_NAME : variant.appName;
const brandDisplayName = isUltraBuild ? ULTRA_DISPLAY_NAME : "T3 Code";
const appScheme = isUltraBuild ? ULTRA_URL_SCHEME : variant.scheme;
const iosAppleTeamId = isUltraIosTestFlightBuild ? ultraIosTeamId : "ARK85ZXQ4Z";
const iosAssociatedDomains = isUltraIosTestFlightBuild
  ? ultraIosAssociatedDomains.length > 0
    ? ultraIosAssociatedDomains
    : undefined
  : [
      `applinks:${variant.relyingParty}`,
      `webcredentials:${variant.relyingParty}`,
      `applinks:${HOSTED_APP_HOST}`,
    ];
const iosIconAsset = isUltraIosTestFlightBuild ? RELEASE_ASSETS.appIcon : variant.assets.iosIcon;
const androidShortcutIcon = isUltraAndroidPlayBuild
  ? {
      foregroundImage: fromRepoRoot("assets/mipmap/command-android-foreground.png"),
      backgroundImage: fromRepoRoot("assets/mipmap/command-android-background.png"),
      backgroundColor: "#0C1223",
      monochromeImage: fromRepoRoot("assets/mipmap/command-android-monochrome.png"),
    }
  : {
      foregroundImage: variant.assets.androidAdaptiveForeground,
      backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
      ...(variant.assets.androidAdaptiveBackgroundImage
        ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
        : {}),
    };
const appVersion = isUltraAndroidPlayBuild
  ? "1.0.0"
  : isUltraIosTestFlightBuild
    ? repoEnv.ULTRA_IOS_VERSION?.trim() || "1.0.0"
    : (repoEnv.T3CODE_MOBILE_VERSION ?? "2.6.2");

const dmSansFonts = {
  regular: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
  medium: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf",
  bold: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf",
} as const;

const mesloFonts = {
  regular: "./assets/fonts/MesloLGS-NF-Regular.ttf",
  bold: "./assets/fonts/MesloLGS-NF-Bold.ttf",
} as const;

const widgetsPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-widgets",
  {
    bundleIdentifier: `${iosBundleIdentifier}.widgets`,
    groupIdentifier: `group.${iosBundleIdentifier}`,
    enablePushNotifications: true,
    // Frequent updates need the iOS entitlement to avoid early throttling.
    frequentUpdates: true,
    enableAndroid: true,
    widgets: [
      {
        name: "SubscriptionUsage",
        displayName: "Subscription usage",
        description: `Subscription quotas from your connected ${brandDisplayName} environments.`,
        ios: {
          configuration: {
            title: "Subscription usage",
            description:
              "Both shows Session and Weekly when available. The Lock Screen shows the tightest selected limit.",
            parameters: {
              codexPeriod: {
                title: "Codex limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
              claudePeriod: {
                title: "Claude limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
            },
          },
          supportedFamilies: [
            "systemSmall",
            "systemMedium",
            "systemLarge",
            "systemExtraLarge",
            "accessoryRectangular",
          ],
        },
        android: {
          minWidth: 250,
          minHeight: 180,
          minResizeWidth: 180,
          minResizeHeight: 130,
          targetCellWidth: 4,
          targetCellHeight: 3,
          resizeMode: "both",
          // The embedded layout renders before first launch; publishing replaces it with stored props.
          initialLayout: "./src/widgets/SubscriptionUsage.android.tsx",
        },
      },
      {
        name: "AgentActivity",
        displayName: "Agent Activity",
        description: `Shows the current state of active ${brandDisplayName} agents.`,
        android: null,
        ios: {
          supportedFamilies: ["systemSmall", "systemMedium", "accessoryRectangular"],
          // Embeds the layout so the gallery preview and a new widget render
          // before the app has run once; the app replaces it on publish.
          initialLayout: "./src/widgets/AgentActivityWidget.tsx",
        },
      },
    ],
  },
];

const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-sharing",
  {
    ios: {
      // Personal Teams cannot sign App Groups or extension targets; keep local builds usable.
      enabled: !isIosPersonalTeamBuild,
      extensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
      appGroupId: `group.${iosBundleIdentifier}`,
      activationRule: {
        supportsText: true,
        supportsWebUrlWithMaxCount: 1,
        supportsImageWithMaxCount: 8,
        supportsMovieWithMaxCount: 8,
        supportsFileWithMaxCount: 8,
      },
    },
    android: {
      enabled: true,
      singleShareMimeTypes: ["*/*"],
      multipleShareMimeTypes: ["*/*"],
    },
  },
];

// Match iOS PostScript names on Android so RN and the native composer share fonts before runtime loading.

const microphonePermission = `Allow ${brandDisplayName} to use your microphone for voice input and video recording.`;

const config: ExpoConfig = {
  name: appDisplayName,
  slug: isUltraBuild ? "ultra" : "t3-code",
  platforms: isUltraAndroidPlayBuild ? ["android"] : ["ios", "android"],
  scheme: appScheme,
  version: appVersion,
  runtimeVersion: {
    // Skip costly fingerprinting on dev launches; preview and production OTAs require matching native projects.
    policy: runtimeVersionPolicy,
  },
  orientation: "portrait",
  icon: variant.assets.appIcon,
  userInterfaceStyle: "automatic",
  updates: isUltraBuild
    ? {
        enabled: false,
        checkAutomatically: "NEVER",
        fallbackToCacheTimeout: 0,
      }
    : {
        enabled: repoEnv.T3CODE_MOBILE_UPDATES_ENABLED !== "0",
        url: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454",
        checkAutomatically: "ON_LOAD",
        fallbackToCacheTimeout: 0,
      },
  ios: {
    icon: iosIconAsset,
    supportsTablet: true,
    requireFullScreen: process.env.T3_SHOWCASE_CAPTURE_BUILD === "1",
    bundleIdentifier: iosBundleIdentifier,
    ...(isUltraIosTestFlightBuild && ultraIosBuildNumber !== undefined
      ? { buildNumber: ultraIosBuildNumber }
      : {}),
    // Avoid Personal Team fallback: it cannot sign App Groups, Apple sign-in or push entitlements.
    ...(iosAppleTeamId !== undefined ? { appleTeamId: iosAppleTeamId } : {}),
    ...(iosAssociatedDomains !== undefined ? { associatedDomains: iosAssociatedDomains } : {}),
    entitlements: {
      "keychain-access-groups": [
        `$(AppIdentifierPrefix)${isUltraIosTestFlightBuild ? iosBundleIdentifier : variant.iosBundleIdentifier}`,
      ],
    },
    infoPlist: {
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: true,
      },
      NSLocalNetworkUsageDescription: `Allow ${brandDisplayName} to connect to ${brandDisplayName} servers on your local network or tailnet.`,
      // Built with the iOS 27 SDK, only view controllers can hide or style the status bar.
      UIViewControllerBasedStatusBarAppearance: true,
      NSPhotoLibraryAddUsageDescription: `Allow ${brandDisplayName} to save images and videos to your photo library.`,
      // System picture in picture needs background audio to start and survive outside the app.
      // Ultra hosts push silently to remove an alert once its thread is read elsewhere.
      UIBackgroundModes: isUltraIosTestFlightBuild ? ["audio", "remote-notification"] : ["audio"],
      ITSAppUsesNonExemptEncryption: false,
      // Capture builds disable multitasking because iPadOS otherwise ignores orientation requests.
      ...(process.env.T3_SHOWCASE_CAPTURE_BUILD === "1"
        ? {
            "UISupportedInterfaceOrientations~ipad": [
              "UIInterfaceOrientationPortrait",
              "UIInterfaceOrientationPortraitUpsideDown",
              "UIInterfaceOrientationLandscapeLeft",
              "UIInterfaceOrientationLandscapeRight",
            ],
          }
        : {}),
    },
  },
  android: {
    icon: variant.assets.appIcon,
    package: isUltraAndroidPlayBuild ? "ai.mipmap.ultra" : variant.androidPackage,
    ...(isUltraAndroidPlayBuild
      ? { versionCode: ultraAndroidVersionCode }
      : parsePositiveInteger(process.env.T3CODE_ANDROID_VERSION_CODE) !== undefined
        ? { versionCode: parsePositiveInteger(process.env.T3CODE_ANDROID_VERSION_CODE) }
        : {}),
    ...(androidGoogleServicesFile ? { googleServicesFile: androidGoogleServicesFile } : {}),
    adaptiveIcon: {
      monochromeImage: variant.assets.androidMonochromeIcon,
      ...androidShortcutIcon,
    },
    // JS back dispatch needs RN's Android 16 shim and withAndroidPredictiveBackCompat on Android 13-15.
    predictiveBackGestureEnabled: true,
    // expo-sensors declares this for its pedometer, which the app does not use.
    blockedPermissions: [
      "android.permission.ACTIVITY_RECOGNITION",
      ...(isUltraAndroidPlayBuild ? ["android.permission.REQUEST_INSTALL_PACKAGES"] : []),
    ],
    intentFilters: isUltraAndroidPlayBuild
      ? []
      : [
          {
            action: "VIEW",
            autoVerify: true,
            data: [{ scheme: "https", host: HOSTED_APP_HOST, pathPrefix: "/threads/" }],
            category: ["BROWSABLE", "DEFAULT"],
          },
        ],
  },
  web: {
    favicon: variant.assets.appIcon,
  },
  plugins: [
    // Mods run in reverse order; run last to keep aps-environment=production after expo-widgets.
    ...(isUltraIosTestFlightBuild
      ? [
          "./plugins/withUltraIosTestFlightEntitlements.cjs",
          "./plugins/withUltraIosNotifications.cjs",
        ]
      : []),
    "expo-asset",
    [
      "expo-font",
      {
        ios: {
          fonts: [
            dmSansFonts.regular,
            dmSansFonts.medium,
            dmSansFonts.bold,
            mesloFonts.regular,
            mesloFonts.bold,
          ],
        },
        android: {
          fonts: [
            {
              fontFamily: "DMSans-Regular",
              fontDefinitions: [{ path: dmSansFonts.regular, weight: 400 }],
            },
            {
              fontFamily: "DMSans-Medium",
              fontDefinitions: [{ path: dmSansFonts.medium, weight: 500 }],
            },
            {
              fontFamily: "DMSans-Bold",
              // Android picks fallback glyphs (such as Vietnamese) at the requested weight, so bold text
              // asks for 700; the 400 entry lets a relative bold step (Typeface.BOLD) land on 700 too.
              fontDefinitions: [
                { path: dmSansFonts.bold, weight: 400 },
                { path: dmSansFonts.bold, weight: 700 },
              ],
            },
            {
              // One family for both weights, as on iOS, so fontWeight picks the bold file.
              fontFamily: "MesloLGS-NF-Regular",
              fontDefinitions: [
                { path: mesloFonts.regular, weight: 400 },
                { path: mesloFonts.bold, weight: 700 },
              ],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    ...(isIosPersonalTeamBuild
      ? [sharingPlugin]
      : ["./plugins/withShareExtensionDisplayName.cjs", sharingPlugin]),
    [
      "expo-notifications",
      {
        icon: isUltraAndroidPlayBuild
          ? fromRepoRoot("assets/mipmap/command-android-notification.png")
          : variant.assets.androidNotificationIcon,
        color: variant.assets.androidNotificationColor,
        mode: APP_VARIANT === "development" ? "development" : "production",
      },
    ],
    // Gate Clerk here: withoutIosPersonalTeamCapabilities runs too early to strip its entitlement.
    [
      "@clerk/expo",
      {
        theme: "./clerk-theme.json",
        appleSignIn: isUltraIosTestFlightBuild ? ultraIosAppleSignIn : !isIosPersonalTeamBuild,
      },
    ],
    "expo-web-browser",
    [
      "expo-quick-actions",
      {
        androidIcons: {
          shortcut_icon: androidShortcutIcon,
        },
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission,
        recordAudioAndroid: true,
        enableBackgroundPlayback: true,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: `Allow ${brandDisplayName} to use your camera to scan pairing QR codes and capture photos and videos to attach.`,
        microphonePermission,
        barcodeScannerEnabled: true,
        recordAudioAndroid: true,
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission: false,
        // `false` makes this plugin add RECORD_AUDIO to blockedPermissions, breaking Android dictation.
        microphonePermission,
      },
    ],
    [
      "expo-splash-screen",
      {
        backgroundColor: "#ffffff",
        dark: {
          backgroundColor: "#0a0a0a",
        },
        // The welcome animation starts from this exact frame (WelcomeIntro). The legacy
        // full-screen mode is the only way to fit it to the screen width.
        ios: {
          image: "./assets/splash/welcome-light.png",
          resizeMode: "contain",
          enableFullScreenImage_legacy: true,
          dark: {
            image: "./assets/splash/welcome-dark.png",
            backgroundColor: "#000000",
          },
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          minSdkVersion: 24,
          // SDK 58 lacks Kotlin 2.3's runtime-inert annotation. R8 needs explicit InputMerger constructors for widgets.
          extraProguardRules: [
            "-dontwarn kotlin.MustUseReturnValues",
            "-keep class * extends androidx.work.InputMerger { <init>(); }",
          ].join("\n"),
        },
        ios: {
          deploymentTarget: "18.0",
          // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
          extraPods: [
            { name: "GoogleUtilities", modular_headers: true },
            { name: "RecaptchaInterop", modular_headers: true },
          ],
        },
      },
    ],
    "./plugins/withIosCocoaPodsUuidCache.cjs",
    // Compile out the unused pedometer to avoid an iOS motion purpose string.
    ["expo-sensors", { motionPermission: false }],
    // Mods run in reverse order; expo-widgets must create and wipe the target before assets are added.
    ...(!isIosPersonalTeamBuild ? ["./plugins/withWidgetLogoAsset.cjs", widgetsPlugin] : []),
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    ...(isUltraAndroidPlayBuild ? ["./plugins/withoutUltraAndroidObserve.cjs"] : []),
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidBottomSheetPlacement.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    // MainActivity mods run in reverse order; extend the tablet-orientation override.
    "./plugins/withAndroidWindowDisplayMetrics.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
    "./plugins/withAndroidFreshLaunchIntent.cjs",
    ...(isIosPersonalTeamBuild ? ["./plugins/withoutIosPersonalTeamCapabilities.cjs"] : []),
  ],
  extra: {
    appVariant: APP_VARIANT,
    iosPersonalTeamBuild: isIosPersonalTeamBuild,
    ...(isUltraAndroidPlayBuild ? { ultraAndroidPlay: { enabled: true } } : {}),
    relay: {
      url: isUltraAndroidPlayBuild ? null : (repoEnv.T3CODE_RELAY_URL ?? null),
    },
    clerk: {
      publishableKey: isUltraAndroidPlayBuild
        ? null
        : (repoEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? null),
      jwtTemplate: isUltraAndroidPlayBuild
        ? null
        : (repoEnv.EXPO_PUBLIC_CLERK_JWT_TEMPLATE ?? null),
    },
    // Clerk reads these exact names at prebuild. Omit unset values: manifest null becomes truthy {}.
    EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: isUltraAndroidPlayBuild
      ? undefined
      : repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: isUltraAndroidPlayBuild
      ? undefined
      : repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: isUltraAndroidPlayBuild
      ? undefined
      : repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: isUltraAndroidPlayBuild
      ? undefined
      : repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME,
    observability: {
      tracesUrl: isUltraAndroidPlayBuild
        ? null
        : (repoEnv.EXPO_PUBLIC_OTLP_TRACES_URL ?? "https://api.axiom.co/v1/traces"),
      tracesDataset: isUltraAndroidPlayBuild
        ? null
        : (repoEnv.EXPO_PUBLIC_OTLP_TRACES_DATASET ?? null),
      tracesToken: isUltraAndroidPlayBuild ? null : (repoEnv.EXPO_PUBLIC_OTLP_TRACES_TOKEN ?? null),
    },
    eas: isUltraBuild
      ? {
          observe: { endpointUrl: observeEndpointUrl },
        }
      : {
          projectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
          observe: { endpointUrl: observeEndpointUrl },
        },
    ...(isUltraIosTestFlightBuild
      ? {
          ultraIosTestFlight: {
            enabled: true,
            ascAppId: ULTRA_IOS_ASC_APP_ID,
            listingName: ULTRA_IOS_LISTING_NAME,
            displayName: ULTRA_DISPLAY_NAME,
          },
        }
      : {}),
    androidSelfUpdate: isUltraAndroidPlayBuild
      ? { enabled: false }
      : {
          manifestUrl:
            process.env.T3CODE_ANDROID_UPDATE_MANIFEST_URL?.trim() ||
            "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/android-release.json",
        },
  },
  ...(isUltraBuild ? {} : { owner: "pingdotgg" }),
  experiments: {
    // Metro only runs babel-plugin-react-compiler when this is set; see src/reactCompilerCoverage.test.ts.
    reactCompiler: true,
  },
};

function parseAssociatedDomains(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  for (const entry of entries) {
    if (!ASSOCIATED_DOMAIN_PATTERN.test(entry)) {
      throw new Error(
        `ULTRA_IOS_ASSOCIATED_DOMAINS entry "${entry}" must be formatted like applinks:example.com.`,
      );
    }
  }
  return entries;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export default config;

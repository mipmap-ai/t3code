const { AndroidConfig, withAndroidManifest, withMainActivity } = require("expo/config-plugins");

const ORIENTATION_METHODS = `
  // Applied in onCreate and re-applied on fold/unfold; added by
  // withAndroidTabletOrientation.
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyTabletOrientation(newConfig)
  }

  private fun isLargeInnerDisplay(): Boolean {
    // On Android 12L+ a portrait letterbox can hide the unfolded size from Configuration.
    // Compare panel pixels with stable density and exclude tall phones running at reduced resolution.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S_V2) return false
    val mode = display?.mode ?: return false
    val shortSide = minOf(mode.physicalWidth, mode.physicalHeight)
    val longSide = maxOf(mode.physicalWidth, mode.physicalHeight)
    return longSide * 3 < shortSide * 5 &&
      shortSide * DisplayMetrics.DENSITY_DEFAULT >= 600 * DisplayMetrics.DENSITY_DEVICE_STABLE
  }

  private fun applyTabletOrientation(config: Configuration = resources.configuration) {
    val orientation = if (config.smallestScreenWidthDp >= 600 || isLargeInnerDisplay()) {
      ActivityInfo.SCREEN_ORIENTATION_FULL_USER
    } else {
      ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
    if (requestedOrientation != orientation) requestedOrientation = orientation
  }
`;

const ORIENTATION_ON_CREATE_CALL = `
    applyTabletOrientation()`;

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withAndroidTabletOrientation: could not find ${description} in MainActivity — the Expo template changed; update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

module.exports = function withAndroidTabletOrientation(config) {
  config = withAndroidManifest(config, (nextConfig) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(nextConfig.modResults);
    delete mainActivity.$["android:screenOrientation"];
    return nextConfig;
  });
  return withMainActivity(config, (nextConfig) => {
    let contents = nextConfig.modResults.contents;
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withAndroidTabletOrientation: MainActivity must be Kotlin.");
    }
    if (!contents.includes("private fun isLargeInnerDisplay()")) {
      if (contents.includes("private fun applyTabletOrientation(")) {
        throw new Error(
          "withAndroidTabletOrientation: MainActivity has stale orientation code. Run expo prebuild with --clean.",
        );
      }
      contents = insertAfter(
        contents,
        "import android.os.Bundle",
        "\nimport android.content.pm.ActivityInfo\nimport android.content.res.Configuration" +
          (contents.includes("import android.util.DisplayMetrics")
            ? ""
            : "\nimport android.util.DisplayMetrics"),
        "the android.os.Bundle import",
      );
      contents = insertAfter(
        contents,
        "class MainActivity : ReactActivity() {",
        ORIENTATION_METHODS,
        "the MainActivity class declaration",
      );
    }

    // Relocate the call in existing native projects too, before splash setup and React content.
    contents = contents.replace(
      /override fun onCreate\(savedInstanceState: Bundle\?\) \{[\s\S]*?\n  \}/,
      (onCreate) => onCreate.replace(/\n[ \t]*applyTabletOrientation\(\)/g, ""),
    );
    contents = insertAfter(
      contents,
      "override fun onCreate(savedInstanceState: Bundle?) {",
      ORIENTATION_ON_CREATE_CALL,
      "the onCreate declaration",
    );

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};

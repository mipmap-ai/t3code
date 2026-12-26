const { withAndroidStyles } = require("expo/config-plugins");

// Material3's modal bottom sheet enables horizontal system-window inset margins by default.
// BottomSheetBehavior's inset listener overwrites leftMargin to systemBarInsets.left (0 in
// portrait), clobbering react-native-screens' FormSheet horizontal centering margin and pinning
// max-width sheets flush left on unfolded foldables and tablets.
module.exports = function withAndroidBottomSheetPlacement(config) {
  return withAndroidStyles(config, (nextConfig) => {
    const resources = nextConfig.modResults.resources;
    resources.style = resources.style ?? [];
    resources.style = resources.style.filter(
      (style) => style.$?.name !== "Widget.Material3.BottomSheet.Modal",
    );
    resources.style.push({
      $: {
        name: "Widget.Material3.BottomSheet.Modal",
        parent: "Widget.Material3.BottomSheet",
      },
      item: [
        { _: "@dimen/m3_bottom_sheet_modal_elevation", $: { name: "android:elevation" } },
        { _: "false", $: { name: "marginLeftSystemWindowInsets" } },
        { _: "false", $: { name: "marginRightSystemWindowInsets" } },
      ],
    });
    return nextConfig;
  });
};

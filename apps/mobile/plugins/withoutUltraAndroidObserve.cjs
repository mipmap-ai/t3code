const { withSettingsGradle } = require("expo/config-plugins");

// NativeModulesProxy reads Observe's constants before JS can opt out of metrics.
const exclusion =
  "expoAutolinking.exclude = (expoAutolinking.exclude ?: []) + ['expo-observe', 'expo-app-metrics']";
const registration = "expoAutolinking.useExpoModules()";

module.exports = (config) =>
  withSettingsGradle(config, (mod) => {
    const { contents } = mod.modResults;
    const replacement = exclusion + "\n" + registration;
    if (contents.includes(replacement)) return mod;
    if (!contents.includes(registration)) {
      throw new Error("Cannot exclude Expo Observe from Ultra's Android build");
    }
    mod.modResults.contents = contents.replace(registration, replacement);
    return mod;
  });

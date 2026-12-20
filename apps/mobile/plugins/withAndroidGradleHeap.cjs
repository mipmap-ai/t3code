const { withGradleProperties } = require("expo/config-plugins");

// Expo's default 2GB heap exhausts memory during :app:mergeExtDexDebug, and 4GB
// exhausts heap during signed :app:bundleRelease with R8 minification. Disable
// HeapDumpOnOutOfMemoryError so a failed build does not leave multi-GB .hprof files.
const JVM_ARGS = "-Xmx6144m -XX:MaxMetaspaceSize=1536m -XX:-HeapDumpOnOutOfMemoryError";

module.exports = function withAndroidGradleHeap(config) {
  return withGradleProperties(config, (nextConfig) => {
    const properties = nextConfig.modResults.filter(
      (item) => !(item.type === "property" && item.key === "org.gradle.jvmargs"),
    );

    properties.push({
      type: "property",
      key: "org.gradle.jvmargs",
      value: JVM_ARGS,
    });

    nextConfig.modResults = properties;
    return nextConfig;
  });
};

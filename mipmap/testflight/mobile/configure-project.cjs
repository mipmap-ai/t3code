// Use the same parser as Expo. Only modify the generated application and extension targets.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

const root = process.cwd();
const mobileRequire = createRequire(path.join(root, "package.json"));
const { XcodeUtils } = mobileRequire("expo/config-plugins").IOSConfig;
const project = XcodeUtils.getPbxproj(root);
const targets = new Map(Object.entries(JSON.parse(process.argv[2])));
const appTarget = process.argv[3];

for (const [id, target] of Object.entries(project.pbxNativeTargetSection())) {
  if (target.isa !== "PBXNativeTarget") continue;
  const name = XcodeUtils.unquote(target.name);
  assert(targets.has(name), `Unexpected native target ${name}`);
  if (name === "Ultra")
    assert.equal(id, appTarget, "UltraMobile scheme points to a different target");
  const configs = XcodeUtils.getBuildConfigurationsForListId(
    project,
    target.buildConfigurationList,
  );
  assert(
    configs.some(([, config]) => config.name === "Release"),
    `Missing Release for ${name}`,
  );
  for (const [, config] of configs) {
    const settings = config.buildSettings;
    assert.equal(XcodeUtils.unquote(settings.PRODUCT_BUNDLE_IDENTIFIER), targets.get(name));
    settings.CODE_SIGN_STYLE = "Automatic";
    settings.DEVELOPMENT_TEAM = process.env.ULTRA_IOS_TEAM_ID;
    settings.CURRENT_PROJECT_VERSION = process.env.ULTRA_IOS_BUILD_NUMBER;
    settings.MARKETING_VERSION = process.env.ULTRA_IOS_VERSION;
    for (const key of Object.keys(settings)) {
      assert(!key.includes("PROVISIONING_PROFILE"), `Manual profile on ${name}`);
    }
  }
  targets.delete(name);
}
assert.equal(targets.size, 0, "A required Ultra target is missing");
fs.writeFileSync(project.filepath, project.writeSync());

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { withXcodeProject } = require("expo/config-plugins");

const target = "UltraNotifications";

module.exports = function withUltraIosNotifications(config) {
  if (process.env.ULTRA_IOS_NOTIFICATION_EXTENSION !== "1") return config;
  if (config.ios?.bundleIdentifier !== "ai.mipmap.ultra") {
    throw new Error("The Ultra notification service requires the Ultra iOS bundle.");
  }
  return withXcodeProject(config, (mod) => {
    const root = path.join(mod.modRequest.platformProjectRoot, target);
    fs.mkdirSync(root, { recursive: true });
    for (const file of ["NotificationService.swift", "Info.plist"]) {
      fs.copyFileSync(path.join(__dirname, target, file), path.join(root, file));
    }
    const project = mod.modResults;
    if (project.findTargetKey(target) || project.findTargetKey(`"${target}"`)) return mod;
    const bundle = config.ios.bundleIdentifier + ".notifications";
    const { uuid, pbxNativeTarget } = project.addTarget(target, "app_extension", target, bundle);
    const group = project.addPbxGroup([], target, target);
    project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup);
    project.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", uuid);
    if (!project.addSourceFile("NotificationService.swift", { target: uuid }, group.uuid)) {
      throw new Error("Could not add the Ultra notification service source.");
    }
    const objects = project.hash.project.objects;
    const list = objects.XCConfigurationList[pbxNativeTarget.buildConfigurationList];
    for (const { value } of list.buildConfigurations) {
      Object.assign(objects.XCBuildConfiguration[value].buildSettings, {
        APPLICATION_EXTENSION_API_ONLY: "YES",
        CURRENT_PROJECT_VERSION: config.ios.buildNumber ?? "1",
        INFOPLIST_FILE: `"${target}/Info.plist"`,
        IPHONEOS_DEPLOYMENT_TARGET: "18.0",
        MARKETING_VERSION: config.version ?? "1.0.0",
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: '"1,2"',
        ...(config.ios.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
      });
    }
    return mod;
  });
};

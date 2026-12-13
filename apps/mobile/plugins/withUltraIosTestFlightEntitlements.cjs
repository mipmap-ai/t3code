"use strict";

const { withEntitlementsPlist } = require("expo/config-plugins");

// Runs last so TestFlight builds keep aps-environment=production even after expo-widgets runs,
// and omit com.apple.developer.associated-domains when no domains are explicitly configured.
module.exports = function withUltraIosTestFlightEntitlements(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    if ("aps-environment" in modConfig.modResults) {
      modConfig.modResults["aps-environment"] = "production";
    }
    const associatedDomains = modConfig.modResults["com.apple.developer.associated-domains"];
    if (Array.isArray(associatedDomains) && associatedDomains.length === 0) {
      delete modConfig.modResults["com.apple.developer.associated-domains"];
    }
    return modConfig;
  });
};

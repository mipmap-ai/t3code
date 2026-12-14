import Constants from "expo-constants";
import { Platform } from "react-native";
import { resolveMobileHeaderName } from "./mobileBranding";

export const MOBILE_HEADER_NAME = resolveMobileHeaderName(
  Platform.select({
    ios: Constants.expoConfig?.ios?.bundleIdentifier,
    android: Constants.expoConfig?.android?.package,
  }),
);

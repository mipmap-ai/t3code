import Constants from "expo-constants";
import { Platform } from "react-native";
import { ULTRA_APPLICATION_ID } from "../../lib/mobileBranding";

export function isUltraPushProfile() {
  return (
    (Platform.OS === "ios" &&
      Constants.expoConfig?.ios?.bundleIdentifier === ULTRA_APPLICATION_ID) ||
    (Platform.OS === "android" && Constants.expoConfig?.android?.package === ULTRA_APPLICATION_ID)
  );
}

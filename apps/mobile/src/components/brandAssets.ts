import { ULTRA_HEADER_NAME } from "@t3tools/shared/appBranding";
import { MOBILE_HEADER_NAME } from "../lib/mobileHeader";
import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const T3_CODE_BRAND_MARK_SOURCE =
  MOBILE_HEADER_NAME === ULTRA_HEADER_NAME
    ? require("../../../../assets/mipmap/mipmap-web-apple-touch-180.png")
    : appVariant === "development"
      ? require("../../../../assets/dev/blueprint-web-apple-touch-180.png")
      : appVariant === "preview"
        ? require("../../../../assets/nightly/nightly-web-apple-touch-180.png")
        : require("../../../../assets/prod/t3-black-web-apple-touch-180.png");

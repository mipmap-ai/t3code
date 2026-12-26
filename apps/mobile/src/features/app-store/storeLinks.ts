import {
  storePageUrl,
  storeReviewUrl,
  type StorePlatform,
} from "@t3tools/client-runtime/app-store";
import { ULTRA_APPLICATION_ID } from "../../lib/mobileBranding";

export function mobileStoreLinks(
  platform: StorePlatform,
  applicationId: string | null,
  ultraTestFlight: boolean,
) {
  // TestFlight handles iOS updates. Both Ultra tracks are internal and have no public reviews.
  if (platform === "ios" && (ultraTestFlight || applicationId === ULTRA_APPLICATION_ID)) {
    return { update: null, review: null };
  }
  if (applicationId === ULTRA_APPLICATION_ID) {
    return {
      update: `https://play.google.com/store/apps/details?id=${ULTRA_APPLICATION_ID}`,
      review: null,
    };
  }
  return { update: storePageUrl(platform), review: storeReviewUrl(platform) };
}

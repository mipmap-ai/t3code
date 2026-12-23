import { BRAND_ASSET_PATHS } from "./brand-assets.ts";

type ShippedPath = Exclude<
  (typeof BRAND_ASSET_PATHS)[keyof typeof BRAND_ASSET_PATHS],
  `${string}.icon`
>;

/**
 * SHA-256 of the artwork Ultra ships, taken from the released `ultra` branch at df555b97bc. No
 * script writes these. Change one only by hand, after looking at the new picture.
 */
export const ULTRA_ARTWORK_SHA256: Readonly<Record<string, string>> = {
  "assets/mipmap/mipmap-ios-1024.png":
    "f197e3ff7c9aff3d9b97e04e7acaf9a1d55fd478ebda8ed4796a59d062415099",
  "assets/mipmap/mipmap-macos-1024.png":
    "fa316e13711459e38f04a863adde0f120fe97b08fd5040ccc7dfdc8a86c62153",
  "assets/mipmap/mipmap-universal-1024.png":
    "a2975a73dcec8bab2fbcff9a9fe216d49464c0a3140fbbf92b0c9404b4a0bea6",
  "assets/mipmap/mipmap-windows.ico":
    "5a838d7d35c57538c4cf329634072bd52683723c266e828ae2f1d2096e8c9786",
  "assets/mipmap/mipmap-web-favicon.ico":
    "5a838d7d35c57538c4cf329634072bd52683723c266e828ae2f1d2096e8c9786",
  "assets/mipmap/mipmap-web-favicon-16x16.png":
    "3e6a84801ca6f6256f3702e83f71aa54f08b4eb52c2aa16755da2cb5117c44bc",
  "assets/mipmap/mipmap-web-favicon-32x32.png":
    "53f43909522536353f3b73056b5a3d65129b28be2ef3ceb356c1ce2aee328fc4",
  "assets/mipmap/mipmap-web-apple-touch-180.png":
    "91e15cfa232ea46a2d27851df16b01eeee912946de55e45a2a009c7f93ba9454",
  "assets/mipmap/mipmap-web-icon-192x192.png":
    "894997586ce97b4d2ea848897fb675b4c5a1d53fb0be4f7aee1397ccd1c7c1d0",
  "assets/mipmap/mipmap-web-icon-512x512.png":
    "c4e944d3afeebbf043523561e9eab070b147487c70576d65e139096cfde62de9",
  "assets/mipmap/logo.svg": "55e0bc7a3524975b6a840cfc7b33e78236d493eaedefd3cff4280988edd8c87d",
  "assets/mipmap/command-android-foreground.png":
    "cf6805fb44c0f4927725bd34918fb79608dcfba1a23fa8031eaeb3b435f759c0",
  "assets/mipmap/command-android-background.png":
    "abda4775887b4d50cf5f23af57a08d950fa4e3f9372584f2a71dfe211de5fc1d",
  "assets/mipmap/command-android-monochrome.png":
    "441b10623ef5fb97be5f09db957803c04ed911b8b1d0c1c54c7ec82214d4d68b",
  "assets/mipmap/command-android-notification.png":
    "59deb982a52ea980ba7ac3a9d42100c159e2901ed91b754c32b8a6fab98f0639",
} satisfies Record<ShippedPath, string> & Record<string, string>;

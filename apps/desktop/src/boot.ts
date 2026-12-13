import { sanitizeAmbientT3HomeEnv } from "./app/ShadowHomeSanitizer.ts";
import { installPatcherBackgroundMode } from "./patcherBackground.ts";

const homeDirectory = process.env.HOME ?? process.env.USERPROFILE;
if (homeDirectory !== undefined && homeDirectory.length > 0) {
  sanitizeAmbientT3HomeEnv(process.env, homeDirectory);
}
installPatcherBackgroundMode();
require("./compileCache.cjs");
require("./main.cjs");

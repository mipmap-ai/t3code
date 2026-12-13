import { installPatcherBackgroundMode } from "./patcherBackground.ts";

installPatcherBackgroundMode();
require("./compileCache.cjs");
require("./main.cjs");

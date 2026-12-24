export interface BackgroundElectronTarget {
  readonly app: {
    readonly dock?: { readonly hide: () => void } | undefined;
    focus: (...args: ReadonlyArray<never>) => void;
    readonly whenReady: () => Promise<unknown>;
    readonly on: (
      event: "browser-window-created",
      listener: (_event: unknown, window: BackgroundWindowTarget) => void,
    ) => unknown;
    readonly quit: () => void;
  };
  readonly BrowserWindow: {
    readonly prototype: object;
    readonly getAllWindows: () => ReadonlyArray<BackgroundWindowTarget>;
  };
  readonly dialog: {
    showErrorBox: (title: string, content: string) => void;
  };
}

export interface BackgroundWindowTarget {
  readonly isDestroyed: () => boolean;
  readonly isVisible: () => boolean;
  readonly setContentSize: (width: number, height: number) => void;
  readonly on: (event: "show", listener: () => void) => unknown;
  readonly webContents: {
    setBackgroundThrottling: (allowed: boolean) => void;
  };
}

export interface BackgroundIpcHost {
  readonly env: Record<string, string | undefined>;
  readonly channel?: { readonly unref?: () => void } | undefined;
  readonly send?: ((message: unknown) => boolean) | undefined;
  readonly on: (event: "message", listener: (message: unknown) => void) => unknown;
}

const SUPPRESSED_WINDOW_METHODS = [
  "show",
  "showInactive",
  "focus",
  "moveTop",
  "maximize",
  "restore",
] as const;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/**
 * Keeps `--background` journey launches completely out of the user's way on macOS (no Dock icon,
 * no window ever shown or focused, background throttling off so hidden windows keep painting)
 * and answers a small fixed IPC protocol on Node's inherited stdio channel without inspector flags.
 */
export function installBackgroundHooks(
  target: BackgroundElectronTarget,
  host: BackgroundIpcHost,
): { readonly wasWindowShown: () => boolean } {
  delete host.env.NODE_CHANNEL_FD;
  host.channel?.unref?.();

  let windowShown = false;

  target.app.dock?.hide();
  void target.app.whenReady().then(
    () => {
      target.app.dock?.hide();
    },
    () => {},
  );
  target.app.focus = () => {};
  target.dialog.showErrorBox = () => {};

  for (const method of SUPPRESSED_WINDOW_METHODS) {
    Reflect.set(target.BrowserWindow.prototype, method, () => {});
  }

  target.app.on("browser-window-created", (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.setBackgroundThrottling = () => {};
    window.on("show", () => {
      windowShown = true;
    });
  });

  if (typeof host.send === "function") {
    const reply = host.send.bind(host);
    host.on("message", (raw) => {
      if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.type !== "string") {
        return;
      }
      switch (raw.type) {
        case "visibility": {
          const shown =
            windowShown ||
            target.BrowserWindow.getAllWindows().some(
              (window) => !window.isDestroyed() && window.isVisible(),
            );
          reply({ id: raw.id, ok: true, shown });
          return;
        }
        case "set-content-size": {
          const width = typeof raw.width === "number" ? Math.trunc(raw.width) : 0;
          const height = typeof raw.height === "number" ? Math.trunc(raw.height) : 0;
          if (width <= 0 || height <= 0) {
            reply({ id: raw.id, ok: false, error: "invalid dimensions" });
            return;
          }
          let count = 0;
          for (const window of target.BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) {
              window.setContentSize(width, height);
              count += 1;
            }
          }
          reply({ id: raw.id, ok: true, count });
          return;
        }
        case "quit": {
          reply({ id: raw.id, ok: true });
          target.app.quit();
          return;
        }
        default:
          reply({ id: raw.id, ok: false, error: `unknown request: ${raw.type}` });
      }
    });
  }

  return {
    wasWindowShown: () =>
      windowShown ||
      target.BrowserWindow.getAllWindows().some(
        (window) => !window.isDestroyed() && window.isVisible(),
      ),
  };
}

export function installPatcherBackgroundMode(): void {
  if (process.env.ELECTRON_RUN_AS_NODE === "1" || !process.argv.includes("--background")) {
    return;
  }
  const Electron: typeof import("electron") = require("electron");
  const target: BackgroundElectronTarget = {
    app: Electron.app,
    BrowserWindow: Electron.BrowserWindow,
    dialog: Electron.dialog,
  };
  installBackgroundHooks(target, process);
}

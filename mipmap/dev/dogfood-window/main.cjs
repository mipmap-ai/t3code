const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");

// Keep the single-use pairing credential out of process arguments and logs.
const { url, branch, server } = JSON.parse(fs.readFileSync(0, "utf8"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    title: `Ultra · ${branch} · ${server ? "Server snapshot" : "Live server"}`,
    width: 1360,
    height: 900,
    backgroundColor: "#11141b",
  });
  win.on("page-title-updated", (event) => event.preventDefault());
  win.on("closed", () => app.quit());
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== new URL(url).origin) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await win.loadURL(url);
});

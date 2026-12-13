// Journey: verifies the composer music visualizer draws live pixels across modes,
// cycles Spectrum -> Waves -> Aura -> Matrix -> Mic -> Off -> Spectrum, toggles translucent
// toolbar pill styling via data-music-visualizer-active, and persists across reload.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/music-visualizer.mjs
import { journey } from "./support.mjs";

const MOCK_NOW_PLAYING = JSON.stringify({
  playing: true,
  trackName: "Voyager",
  artistName: "Daft Punk",
  tempoBpm: 122,
  energy: 0.95,
  fftBands: Array.from({ length: 32 }, (_, i) =>
    Number((0.35 + 0.55 * Math.exp(-Math.pow((i - 6) / 9, 2))).toFixed(3)),
  ),
  fftRms: 0.62,
});

await journey(
  "music-visualizer",
  async ({ page, screenshot }, step) => {
    step("waiting for the composer visualizer toggle");
    const toggle = page.getByTestId("composer-music-visualizer-toggle").first();
    await toggle.waitFor();

    const vizRoot = page.locator('[data-music-visualizer="true"]').first();
    await vizRoot.waitFor();

    step("verifying live SSE FFT stream and playback state reach the composer visualizer");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-music-visualizer="true"]');
      return (
        el?.getAttribute("data-music-visualizer-playing") === "true" &&
        el?.getAttribute("data-music-visualizer-source") === "live-fft"
      );
    });

    const readNonEmptyCanvasPixels = async () =>
      page.evaluate(() => {
        const canvas = document.querySelector('[data-music-visualizer="true"] canvas');
        if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0 || canvas.height === 0) {
          return 0;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return 0;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let nonZero = 0;
        for (let i = 3; i < data.length; i += 16) {
          if (data[i] > 10) nonZero++;
        }
        return nonZero;
      });

    step("confirming Spectrum draws live pixels and shows Spotify now-playing placeholder");
    await page.waitForTimeout(350);
    const spectrumPixels = await readNonEmptyCanvasPixels();
    if (spectrumPixels < 20) {
      throw new Error(`expected Spectrum canvas to render visible pixels, got ${spectrumPixels}`);
    }
    const nowPlayingIcon = page.getByTestId("composer-music-now-playing-icon").first();
    await nowPlayingIcon.waitFor();
    const bodyText = await page.locator('[data-chat-composer-body="true"]').first().innerText();
    if (!bodyText.includes("Voyager - Daft Punk")) {
      throw new Error(`expected now-playing placeholder "Voyager - Daft Punk", got "${bodyText}"`);
    }
    console.log(await screenshot("music-visualizer-spectrum"));

    const expectedCycle = [
      { mode: "waves", shot: "music-visualizer-waves", minPx: 10 },
      { mode: "aura", shot: "music-visualizer-aura", minPx: 10 },
      { mode: "matrix", shot: "music-visualizer-matrix", minPx: 10 },
      { mode: "mic", shot: "music-visualizer-mic", minPx: 0 },
      { mode: "off", shot: null, minPx: 0 },
      { mode: "spectrum", shot: null, minPx: 10 },
    ];

    for (const next of expectedCycle) {
      step(`cycling visualizer to ${next.mode}`);
      await toggle.click();
      await page.waitForFunction(
        (expectedMode) =>
          document
            .querySelector('[data-music-visualizer="true"]')
            ?.getAttribute("data-music-visualizer-mode") === expectedMode,
        next.mode,
      );
      await page.waitForTimeout(420);

      const activeAttr = await page.evaluate(() =>
        document
          .querySelector('[data-chat-composer-surface="true"]')
          ?.getAttribute("data-music-visualizer-active"),
      );
      const expectedActive = next.mode === "off" ? "false" : "true";
      if (activeAttr !== expectedActive) {
        throw new Error(
          `expected data-music-visualizer-active="${expectedActive}" for ${next.mode}, got ${activeAttr}`,
        );
      }

      if (next.mode === "mic") {
        const musicIconCount = await page.getByTestId("composer-music-now-playing-icon").count();
        const micIconCount = await page.getByTestId("composer-music-mic-icon").count();
        if (musicIconCount !== 0 || micIconCount < 1) {
          throw new Error(
            `expected Mic mode to show mic placeholder icon without Spotify icon (music=${musicIconCount}, mic=${micIconCount})`,
          );
        }
      } else if (next.mode === "off") {
        const musicIconCount = await page.getByTestId("composer-music-now-playing-icon").count();
        const micIconCount = await page.getByTestId("composer-music-mic-icon").count();
        if (musicIconCount !== 0 || micIconCount !== 0) {
          throw new Error(
            `expected Off mode to hide visualizer placeholder icons (music=${musicIconCount}, mic=${micIconCount})`,
          );
        }
      }

      const deadline = Date.now() + 5_000;
      let px = await readNonEmptyCanvasPixels();
      while (Date.now() < deadline && (next.mode === "off" ? px !== 0 : px < next.minPx)) {
        await page.waitForTimeout(100);
        px = await readNonEmptyCanvasPixels();
      }
      if (next.mode === "off") {
        if (px !== 0) {
          throw new Error(`expected Off mode to clear canvas, got ${px} non-zero pixels`);
        }
      } else if (px < next.minPx) {
        throw new Error(`expected ${next.mode} mode to render visible pixels, got ${px}`);
      }
      if (next.shot) {
        console.log(await screenshot(next.shot));
      }
    }

    step("verifying selected visualizer mode persists across reload");
    await toggle.click(); // spectrum -> waves
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-music-visualizer="true"]')
          ?.getAttribute("data-music-visualizer-mode") === "waves",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("composer-music-visualizer-toggle").first().waitFor();
    const persistedMode = await page
      .locator('[data-music-visualizer="true"]')
      .first()
      .getAttribute("data-music-visualizer-mode");
    if (persistedMode !== "waves") {
      throw new Error(`expected persisted mode "waves" after reload, got ${persistedMode}`);
    }
  },
  {
    env: {
      T3CODE_MUSIC_VISUALIZER_MOCK: MOCK_NOW_PLAYING,
    },
  },
);

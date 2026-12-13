import "~/index.css";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { STANDARD_THEME_CARDS, ThemePreviewCircles } from "./ThemePreviewCircles";

it("shows distinct loaded Prism arcs only for Supernova and preserves light and dark selection", async () => {
  const choices: string[] = [];
  const previews = STANDARD_THEME_CARDS.flatMap((card) => card.previews);
  await using screen = await render(
    <div>
      {["supernova", "another"].map((id) => (
        <ThemePreviewCircles
          key={id}
          themeId={id}
          label="Supernova · Parallax"
          activeModes={["dark"]}
          onSelectMode={(mode) => choices.push(mode)}
          previews={previews}
        />
      ))}
    </div>,
  );
  const images = Array.from(screen.container.querySelectorAll("img"));
  await Promise.all(images.map((image) => image.decode()));
  expect(
    images.map((image) => [
      image.clientWidth,
      image.closest("button")?.getAttribute("aria-pressed"),
    ]),
  ).toEqual([
    [52, "false"],
    [52, "true"],
  ]);
  expect(new Set(images.map((image) => image.src)).size).toEqual(2);
  for (const image of images) image.click();
  expect(choices).toEqual(["light", "dark"]);
});

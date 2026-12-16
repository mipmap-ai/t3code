import type { ClientSettings } from "@t3tools/contracts/settings";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { QuickSendSettings } from "./QuickSendSettings";

function Editor() {
  const [phrases, setPhrases] = useState<ClientSettings["quickSendPhrases"]>([
    { id: "a", text: "Keep going" },
  ]);
  return <QuickSendSettings phrases={phrases} onChange={setPhrases} />;
}

it("adds, edits, reorders and removes saved phrases", async () => {
  await using screen = await render(<Editor />);
  await screen.getByRole("button", { name: "Add phrase" }).click();
  const second = screen.getByRole("textbox", { name: "Phrase 2" });
  await expect.element(second).toHaveFocus();
  await second.fill("Test changes");
  await screen.getByRole("button", { name: "Move phrase up" }).nth(1).click();
  const first = screen.getByRole("textbox", { name: "Phrase 1" });
  await expect.element(first).toHaveValue("Test changes");
  await screen.getByRole("button", { name: "Remove phrase" }).first().click();
  await expect.element(first).toHaveValue("Keep going");
  await expect.element(second).not.toBeInTheDocument();
});

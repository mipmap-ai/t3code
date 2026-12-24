import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  Keyboard: { dismiss: () => {} },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
}));
const useIsFocusedMock = vi.fn<() => boolean>(() => {
  throw new Error("Couldn't find a navigation object.");
});
// React Navigation throws this outside a navigator, as for the Arrange threads sheet.
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => useIsFocusedMock(),
}));
vi.mock("./AndroidScreenHeader.android", () => ({
  AndroidScreenHeader: (props: {
    readonly title: string;
    readonly leading?: ReactNode;
    readonly onBack?: () => void;
  }) => (
    <>
      {props.onBack ? <button aria-label="Navigate up" onClick={props.onBack} /> : null}
      {props.leading}
      <h1>{props.title}</h1>
    </>
  ),
  AndroidHeaderIconButton: (props: { readonly accessibilityLabel: string }) => (
    <button aria-label={props.accessibilityLabel} />
  ),
}));
vi.mock("./WorkspaceAppBar.android", () => ({
  useHasWorkspaceAppBar: () => false,
  WorkspaceAppBar: () => null,
}));
vi.mock("./AndroidAnchoredMenu.android", () => ({
  AndroidAnchoredMenu: (props: {
    readonly children?: ReactNode | ((open: () => void) => ReactNode);
  }) => (typeof props.children === "function" ? props.children(() => {}) : props.children),
}));
vi.mock("./ScreenHeaderButton.android", () => ({
  ScreenHeaderButton: (props: {
    readonly accessibilityLabel: string;
    readonly disabled?: boolean;
  }) => <button aria-label={props.accessibilityLabel} disabled={props.disabled} />,
}));
vi.mock("./SearchField", () => ({ SearchField: () => null }));
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./Button", () => ({ Button: () => null }));
const useLayoutMock = vi.fn(() => ({ variant: "compact", usesSplitView: false }));
vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: useLayoutMock() }),
}));
vi.mock("./useToolbarLayout", () => ({
  useToolbarLayout: () => ({ height: 48, paddingTop: 0, paddingBottom: 0 }),
}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../features/layout/useSidebarToggle", () => ({
  useSidebarToggle: () =>
    useLayoutMock().usesSplitView
      ? { accessibilityLabel: "Show sidebar", icon: "sidebar.left", onPress: () => {} }
      : null,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

import { AppBar } from "./AppBar.android";
import { BottomSheetContext } from "./BottomSheetContext";

const roots: Root[] = [];

function render(node: ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("renders a sheet bar without search outside a navigation container", () => {
  const container = render(<AppBar sheet title="Arrange threads" />);

  expect(container.textContent).toBe("Arrange threads");
});

it("keeps the refresh button while searching in a bottom sheet", () => {
  useIsFocusedMock.mockReturnValueOnce(true);
  const container = render(
    <BottomSheetContext value>
      <AppBar
        sheet
        title="Branches"
        search={{ mode: "inline", placeholder: "Search", value: "", onChangeText: () => {} }}
        refresh={{ accessibilityLabel: "Refresh branches", disabled: true, onPress: () => {} }}
      />
    </BottomSheetContext>,
  );

  const refresh = container.querySelector<HTMLButtonElement>('[aria-label="Refresh branches"]');
  expect(refresh?.disabled).toBe(true);
});

const buttonLabels = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

it.each([
  { variant: "medium", thread: true, buttons: ["Navigate up"] },
  { variant: "medium", thread: false, buttons: ["Show sidebar"] },
  { variant: "expanded", thread: true, buttons: ["Show sidebar"] },
])(
  "leads a page's bar with $buttons (layout $variant, thread $thread)",
  ({ variant, thread, buttons }) => {
    useLayoutMock.mockReturnValue({ variant, usesSplitView: true });
    const container = render(
      <AppBar title="Page" onBackToList={() => {}} backInsteadOfFloatingSidebar={thread} />,
    );

    expect(buttonLabels(container)).toEqual(buttons);
  },
);

it("returns a subagent to its chat rather than the list where the sidebar would float", () => {
  useLayoutMock.mockReturnValue({ variant: "medium", usesSplitView: true });
  const returnToChat = vi.fn();
  const backToList = vi.fn();
  const container = render(
    <AppBar
      title="Subagent"
      onBackToList={backToList}
      backInSplitView={{
        accessibilityLabel: "Return to chat",
        icon: "chevron.left",
        onPress: returnToChat,
      }}
      backInsteadOfFloatingSidebar
    />,
  );

  act(() => container.querySelector("button")?.click());
  expect(returnToChat).toHaveBeenCalledOnce();
  expect(backToList).not.toHaveBeenCalled();
});

import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import {
  ChartNoAxesColumnIcon,
  EllipsisIcon,
  GripVerticalIcon,
  ScaleIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { observeResize } from "~/lib/observeResize";
import { IssueGlyph } from "../issue/issuePresentation";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { SettingsSection } from "../settings/settingsLayout";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Switch } from "../ui/switch";
import { layoutShortcuts } from "@t3tools/client-runtime/navigation-entries";
import { useShortcuts, type Shortcut } from "./shortcutLayout";

const icons = {
  settings: SettingsIcon,
  pullRequests: PullRequestGlyph.pullRequest,
  issues: IssueGlyph.issue,
  picks: ScaleIcon,
  usage: ChartNoAxesColumnIcon,
};
function useLabels(openPicks = 0) {
  const gt = useGT();
  return {
    settings: gt`Settings`,
    pullRequests: gt`Pull requests`,
    issues: gt({ context: "sidebar link to the list of issues" })`Issues`,
    picks: openPicks > 0 ? gt`Picks, ${{ count: openPicks }} waiting` : gt`Picks`,
    usage: gt`Usage`,
  };
}

function SortableShortcuts({
  ids,
  order,
  setOrder,
  vertical = false,
  children,
}: {
  ids: Shortcut[];
  order: Shortcut[];
  setOrder: (order: Shortcut[]) => void;
  vertical?: boolean;
  children: ReactNode;
}) {
  const keyboard = useSensor(KeyboardSensor, {
    coordinateGetter: sortableKeyboardCoordinates,
    keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter", "Tab"] },
  });
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    keyboard,
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={({ active, over }) => {
        const from = order.findIndex((id) => id === active.id);
        const to = order.findIndex((id) => id === over?.id);
        if (from >= 0 && to >= 0 && from !== to) setOrder(arrayMove(order, from, to));
      }}
    >
      <SortableContext
        items={ids}
        strategy={vertical ? verticalListSortingStrategy : horizontalListSortingStrategy}
      >
        {children}
      </SortableContext>
    </DndContext>
  );
}

function ShortcutRow({
  id,
  label,
  checked,
  toggle,
}: {
  id: Shortcut;
  label: string;
  checked: boolean;
  toggle: (id: Shortcut, checked: boolean) => void;
}) {
  const gt = useGT();
  const {
    setNodeRef,
    setActivatorNodeRef,
    attributes,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const Icon = icons[id];
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className="relative flex items-center gap-3 bg-background pr-4 text-sm data-dragging:z-10"
      data-dragging={isDragging || undefined}
    >
      <button
        type="button"
        className="flex size-11 touch-none cursor-grab items-center justify-center text-muted-foreground active:cursor-grabbing"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Reorder ${{ label }}`}
      >
        <GripVerticalIcon className="size-4" />
      </button>
      <Icon className="size-4" />
      <span className="flex-1">{label}</span>
      <Switch
        aria-label={label}
        checked={checked}
        onCheckedChange={(checked) => toggle(id, checked)}
      />
    </div>
  );
}
export function SidebarShortcutSettings() {
  const gt = useGT();
  const labels = useLabels();
  const { order, setOrder, disabled, toggle } = useShortcuts();
  return (
    <SettingsSection id="sidebar-shortcuts" title={gt`Sidebar shortcuts`}>
      <SortableShortcuts vertical ids={order} order={order} setOrder={setOrder}>
        {order.map((id) => (
          <ShortcutRow
            key={id}
            id={id}
            label={labels[id]}
            checked={!disabled.includes(id)}
            toggle={toggle}
          />
        ))}
      </SortableShortcuts>
    </SettingsSection>
  );
}

function ShortcutButton({
  id,
  label,
  activate,
  mobile,
  count,
}: {
  id: Shortcut;
  label: string;
  activate: () => void;
  mobile: boolean;
  count: number;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition } =
    useSortable({ id, disabled: mobile });
  const Icon = icons[id];
  return (
    <SidebarMenuItem
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className="relative shrink-0"
    >
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            ref={setActivatorNodeRef}
            {...attributes}
            {...listeners}
            aria-disabled={undefined}
            aria-label={label}
            onClick={activate}
            size="icon"
            className={mobile ? "size-11" : "size-9 cursor-grab active:cursor-grabbing"}
          >
            <Icon />
          </SidebarMenuButton>
        }
        label={label}
      />
      {count > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-3xs leading-4 font-medium text-primary-foreground tabular-nums"
        >
          {count}
        </span>
      ) : null}
    </SidebarMenuItem>
  );
}

export function SidebarShortcuts({
  mobile,
  actions,
  openPicks,
  customize,
  trailing,
}: {
  mobile: boolean;
  actions: Record<Shortcut, (() => void) | undefined>;
  openPicks: number;
  customize: () => void;
  trailing?: ReactNode;
}) {
  const gt = useGT();
  const labels = useLabels(openPicks);
  const { order, setOrder, disabled } = useShortcuts();
  const [sheet, setSheet] = useState(false);

  const [width, setWidth] = useState(0);
  const [trailingWidth, setTrailingWidth] = useState(0);
  function containerRef(container: HTMLDivElement | null) {
    if (!container) return;
    setWidth(container.clientWidth);
    return observeResize(container, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  }
  function trailingRef(list: HTMLUListElement | null) {
    if (!list) return;
    setTrailingWidth(list.offsetWidth);
    return observeResize(list, ([entry]) => {
      if (entry) setTrailingWidth(entry.borderBoxSize[0]?.inlineSize ?? entry.contentRect.width);
    });
  }
  const reservedTrailingWidth = trailing && trailingWidth > 0 ? trailingWidth + 4 : 0;
  const availableWidth = Math.max(0, width - reservedTrailingWidth);
  const buttonWidth = mobile ? 44 : 36;
  const { visible, overflow } = layoutShortcuts(
    order.filter((id) => actions[id]),
    disabled,
    Math.floor((availableWidth + 4) / (buttonWidth + 4)),
  );
  const items = overflow.map((id) => ({
    id,
    Icon: icons[id],
    label: labels[id],
    run: actions[id],
  }));
  const edit = {
    id: "customize",
    Icon: SlidersHorizontalIcon,
    label: gt`Customize sidebar`,
    run: customize,
  };
  const more = gt`More`;
  return (
    <SidebarMenuItem className="flex-1" style={{ minWidth: buttonWidth + reservedTrailingWidth }}>
      <div className="flex min-w-0 items-center gap-1" ref={containerRef}>
        <SortableShortcuts ids={visible} order={order} setOrder={setOrder}>
          <ul className="flex min-w-0 items-center gap-1">
            {visible.map((id) => (
              <ShortcutButton
                key={id}
                id={id}
                mobile={mobile}
                label={labels[id]}
                count={id === "picks" ? openPicks : 0}
                activate={() => actions[id]?.()}
              />
            ))}
            {overflow.length > 0 ? (
              <SidebarMenuItem className="shrink-0">
                {mobile ? (
                  <Sheet open={sheet} onOpenChange={setSheet}>
                    <SidebarMenuButton
                      size="icon"
                      className="size-11"
                      aria-label={more}
                      onClick={() => setSheet(true)}
                    >
                      <EllipsisIcon />
                    </SidebarMenuButton>
                    <SheetPopup side="bottom">
                      <div className="flex flex-col gap-1 overflow-y-auto p-4">
                        <SheetTitle>{more}</SheetTitle>
                        {[...items, edit].map(({ id, Icon, label, run }) => (
                          <button
                            type="button"
                            key={id}
                            className="flex min-h-12 items-center gap-3 rounded-md px-3 text-sm hover:bg-accent last:border-t"
                            onClick={() => {
                              setSheet(false);
                              run?.();
                            }}
                          >
                            <Icon className="size-5" />
                            {label}
                          </button>
                        ))}
                      </div>
                    </SheetPopup>
                  </Sheet>
                ) : (
                  <Menu>
                    <MenuTrigger
                      render={
                        <SidebarMenuButton size="icon" className="size-9" aria-label={more} />
                      }
                    >
                      <EllipsisIcon />
                    </MenuTrigger>
                    <MenuPopup side="top" align="end">
                      {items.map(({ id, Icon, label, run }) => (
                        <MenuItem key={id} onClick={run}>
                          <Icon />
                          {label}
                        </MenuItem>
                      ))}
                      <MenuSeparator />
                      <MenuItem onClick={edit.run}>
                        <SlidersHorizontalIcon />
                        {edit.label}
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                )}
              </SidebarMenuItem>
            ) : null}
          </ul>
        </SortableShortcuts>
        {trailing ? (
          <ul className="flex shrink-0 items-center gap-1 empty:hidden" ref={trailingRef}>
            {trailing}
          </ul>
        ) : null}
      </div>
    </SidebarMenuItem>
  );
}

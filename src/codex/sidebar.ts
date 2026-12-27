import type { MicroAgentSlot } from "#agents";

// Runs inside the Codex renderer via .toString(); keep self-contained with no module imports or closed-over variables.
export function readPinnedSidebarSlots(
  document: Document,
  nativeSlots: MicroAgentSlot[],
  pinnedThreadKeys?: readonly string[],
): MicroAgentSlot[] | undefined {
  const rows =
    pinnedThreadKeys?.length === 0
      ? []
      : [
          ...document.querySelectorAll(
            '[data-app-action-sidebar-thread-id][data-app-action-sidebar-thread-pinned="true"]',
          ),
        ];
  // Missing DOM rows can mean a collapsed section; a verified empty pin list
  // instead clears the last observed list, even if native Micro slots are stale.
  if (!rows.length && pinnedThreadKeys?.length !== 0) return undefined;
  const seen = new Set<string>();
  const slots: MicroAgentSlot[] = [];
  const cleanTitle = (value: string | null | undefined): string | null =>
    typeof value === "string" && value.trim() ? value : null;
  for (const row of rows) {
    const threadKey = row.getAttribute("data-app-action-sidebar-thread-id");
    if (!threadKey || seen.has(threadKey)) continue;
    seen.add(threadKey);
    const native = nativeSlots.find((slot) => slot.threadKey === threadKey);
    // The row's status props follow the live host, unlike the unmounted Micro
    // atom which can retain a previous pinned list on newer Codex builds.
    type Fiber = { memoizedProps?: { statusState?: { type?: string; unread?: boolean } }; return?: Fiber };
    const fiberKey = Object.getOwnPropertyNames(row).find((key) => key.startsWith("__reactFiber$"));
    let fiber = fiberKey ? (row as unknown as Record<string, Fiber>)[fiberKey] : undefined;
    let state: { type?: string; unread?: boolean } | undefined;
    for (let depth = 0; fiber && depth < 20; depth++, fiber = fiber.return) {
      if (fiber.memoizedProps?.statusState) {
        state = fiber.memoizedProps.statusState;
        break;
      }
    }
    let status = native?.status ?? "idle";
    if (state) {
      switch (state.type) {
        case "loading":
          status = "working";
          break;
        case "error":
          status = "error";
          break;
        case "approval":
          status = "awaiting-approval";
          break;
        case "response":
          status = "awaiting-response";
          break;
        default:
          status = state.unread ? "unread" : "idle";
      }
    }
    slots.push({
      ...native,
      id: slots.length,
      threadKey,
      title:
        cleanTitle(row.getAttribute("data-app-action-sidebar-thread-title")) ??
        cleanTitle(row.getAttribute("aria-label")) ??
        cleanTitle(native?.title) ??
        null,
      status,
      selected: row.getAttribute("data-app-action-sidebar-thread-active") === "true",
    });
    if (slots.length === 6) break;
  }
  while (slots.length < 6)
    slots.push({ id: slots.length, threadKey: null, title: null, status: "off", selected: false });
  return slots;
}

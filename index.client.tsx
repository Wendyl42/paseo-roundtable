import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { WorkspaceRoomsPopover } from "./client/header-popover";
import { RoomPanel } from "./client/room-panel";
import { roomPanelParamsSchema } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const stopPanel = client.addWorkspacePanel({
    id: "room",
    title: "群聊室",
    icon: "MessageCircle",
    locations: ["workspace"],
    params: roomPanelParamsSchema,
    identity: (params) => params.roomId ?? "__launcher__",
    Component: RoomPanel,
  });

  const stopWorkspaceCmd = client.addCommandCenterItem({
    id: "open-roundtable-workspace",
    title: "新建 / 打开群聊室",
    icon: "MessageCircle",
    keywords: ["roundtable", "chat", "group", "群聊", "闲聊"],
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "room" });
    },
  });

  const stopAgentCmd = client.addCommandCenterItem({
    id: "open-roundtable-agent",
    title: "新建 / 打开群聊室",
    icon: "MessageCircle",
    keywords: ["roundtable", "chat", "group", "群聊", "闲聊"],
    context: "agent",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "room" });
    },
  });

  // Dynamically attach a "群聊" header button to every active workspace on this host.
  const headerButtons = new Map<string, PluginButtonRegistration>();
  let headerBtnSeq = 0;
  let disposed = false;
  let releaseWsObservation: (() => Promise<void>) | null = null;

  const ensureWorkspaceHeaderButton = (workspaceId: string, archived: boolean) => {
    if (disposed) return;
    if (archived) {
      const existing = headerButtons.get(workspaceId);
      if (existing) {
        existing.remove();
        headerButtons.delete(workspaceId);
      }
      return;
    }
    if (headerButtons.has(workspaceId)) return;
    headerBtnSeq += 1;
    const reg = client.addHeaderButton({
      id: `roundtable-btn-${headerBtnSeq}`,
      workspaceId,
      button: {
        title: "群聊室",
        label: "群聊",
        icon: "MessageCircle",
        behavior: {
          kind: "popover",
          Content: WorkspaceRoomsPopover,
        },
      },
    });
    headerButtons.set(workspaceId, reg);
  };

  const stopWsListener = client.paseo.workspaces.subscribe((update) => {
    if (update.kind === "upsert") {
      ensureWorkspaceHeaderButton(update.workspace.id, Boolean(update.workspace.archivingAt));
    } else if (update.kind === "remove") {
      ensureWorkspaceHeaderButton(update.id, true);
    }
  });

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then((res) => {
      if (disposed) {
        void res.subscription.release();
        return;
      }
      releaseWsObservation = () => res.subscription.release();
      for (const ws of res.entries) {
        ensureWorkspaceHeaderButton(ws.id, Boolean(ws.archivingAt));
      }
    })
    .catch((err) => {
      console.warn("[paseo-roundtable] Failed to observe workspaces for header button:", err);
    });

  return async () => {
    disposed = true;
    stopWsListener();
    for (const reg of headerButtons.values()) {
      reg.remove();
    }
    headerButtons.clear();
    if (releaseWsObservation) {
      await releaseWsObservation().catch(() => {});
    }
    stopAgentCmd();
    stopWorkspaceCmd();
    stopPanel();
  };
}

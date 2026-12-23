import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import type { RoomPanelParams } from "../shared/contracts";
import { RoomLauncherView } from "./launcher-view";
import { ActiveRoomView } from "./room-view";

export function RoomPanel({
  workspaceId,
  params,
  tab,
  theme,
  layout,
  navigation,
}: PluginWorkspacePanelProps<RoomPanelParams>) {
  const { setTitle } = tab;
  const roomId = params.roomId;

  useEffect(() => {
    if (!roomId) {
      setTitle("群聊室");
    }
  }, [roomId, setTitle]);

  if (!roomId) {
    return (
      <RoomLauncherView
        workspaceId={workspaceId}
        theme={theme}
        compact={layout.compact}
      />
    );
  }

  return (
    <ActiveRoomView
      roomId={roomId}
      workspaceId={workspaceId}
      theme={theme}
      compact={layout.compact}
      tab={tab}
      navigation={navigation}
    />
  );
}

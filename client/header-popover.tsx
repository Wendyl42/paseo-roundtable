import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { RoomLauncherView } from "./launcher-view";

export function WorkspaceRoomsPopover({
  workspaceId,
  theme,
  layout,
  close,
}: PluginButtonContentProps) {
  return (
    <View
      style={{
        flexShrink: 1,
        minWidth: layout.compact ? undefined : 340,
        maxHeight: "100%",
        backgroundColor: theme.colors.surface0,
      }}
    >
      <RoomLauncherView
        workspaceId={workspaceId}
        theme={theme}
        compact={layout.compact}
        inPopover
        onOpenedRoom={() => close()}
      />
    </View>
  );
}

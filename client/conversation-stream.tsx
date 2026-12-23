import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Markdown } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useRef, useState } from "react";
import { type FlatList as NativeList, Text, View } from "react-native";
import type { RoomMessage } from "../shared/contracts";
import { Action, ProfileMark, readingWidth } from "./conversation-controls";

interface StreamProps {
  theme: PluginTheme;
  compact: boolean;
  messages: RoomMessage[];
  onMenu: (message: RoomMessage) => void;
}

const keyFor = (message: RoomMessage) => message.id;

export const ConversationStream = memo(function ConversationStream({
  theme, compact, messages, onMenu,
}: StreamProps) {
  const list = useRef<NativeList<RoomMessage>>(null);
  const following = useRef(true);
  const lastOffset = useRef(0);
  const [away, setAway] = useState(false);
  const followEnd = useCallback(() => {
    if (following.current) list.current?.scrollToEnd({ animated: false });
  }, []);
  const renderItem = useCallback(({ item }: { item: RoomMessage }) => (
    <Message message={item} theme={theme} compact={compact} onMenu={onMenu} />
  ), [compact, theme, onMenu]);

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <FlatList<RoomMessage>
        ref={list}
        data={messages}
        keyExtractor={keyFor}
        renderItem={renderItem}
        initialNumToRender={8}
        maxToRenderPerBatch={6}
        windowSize={7}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentContainerStyle={{
          maxWidth: readingWidth, width: "100%", alignSelf: "center",
          paddingHorizontal: compact ? 12 : 20, paddingTop: 20, paddingBottom: 4,
        }}
        onContentSizeChange={followEnd}
        onLayout={followEnd}
        scrollEventThrottle={16}
        onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          const y = Math.max(0, contentOffset.y);
          const remaining = contentSize.height - layoutMeasurement.height - y;
          // Dynamic Markdown heights and new replies change the extent alone.
          // Stop following only on upward motion, and resume at the bottom.
          if (remaining <= 32) following.current = true;
          else if (y < lastOffset.current) following.current = false;
          lastOffset.current = y;
          setAway(!following.current);
        }}
        ListEmptyComponent={
          <View style={{ paddingVertical: 14, gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "600" }}>
              想从哪里聊起？
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
              首轮各自独立回答。之后，每位成员都会在发言前补读未读原文。
            </Text>
          </View>
        }
      />
      {away && (
        <View style={{ position: "absolute", bottom: 8, alignSelf: "center", borderRadius: 10, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
          <Action theme={theme} label="回到最新" icon="ArrowDown" onPress={() => {
            following.current = true;
            setAway(false);
            followEnd();
          }} />
        </View>
      )}
    </View>
  );
});

const Message = memo(function Message({
  theme, compact, message, onMenu,
}: Omit<StreamProps, "messages"> & { message: RoomMessage }) {
  const { author, text, createdAt } = message;
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const time = new Date(createdAt).toLocaleTimeString("zh-CN", {
    hour12: false, hour: "2-digit", minute: "2-digit",
  });
  const name = author.kind === "member" ? author.name : author.kind === "user" ? "你" : author.label;
  const menu = (
    <Action theme={theme} iconOnly icon="Ellipsis" label={name + " " + time + " 的消息菜单"} onPress={() => onMenu(message)} />
  );
  if (author.kind === "user") {
    return (
      <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 4, marginBottom: 22 }}>
        {menu}
        <View style={{
          flexShrink: 1, maxWidth: "90%", minWidth: 0, borderRadius: 14,
          borderBottomRightRadius: 4, overflow: "hidden", paddingVertical: 10, paddingHorizontal: 15,
        }}>
          <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, backgroundColor: c.accent, opacity: 0.1 }} />
          <Markdown>{text}</Markdown>
        </View>
      </View>
    );
  }
  return (
    <View style={{ flexDirection: "row", gap: compact ? 8 : 12, marginBottom: 22 }}>
      {author.kind === "member" && <ProfileMark id={author.profileId} small={compact} theme={theme} />}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600", flexShrink: 1 }}>
            {name}
          </Text>
          <Text style={{ color: c.foregroundMuted, fontSize: sm, fontVariant: ["tabular-nums"] }}>{time}</Text>
          <View style={{ flex: 1 }} />
          {menu}
        </View>
        <View style={{ paddingRight: compact ? 0 : 16 }}>
          <Markdown>{text}</Markdown>
        </View>
      </View>
    </View>
  );
});

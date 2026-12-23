import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, FlatList, Icon, Loading, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getReplyContextRpc, type RoomMessage, type RoomSnapshot } from "../shared/contracts";

type Props = {
  roomId: string;
  messageId: string | null;
  theme: PluginTheme;
  compact: boolean;
  onClose: () => void;
};

type Mode = "new" | "previous" | "prompt";

export function ReplyContextModal(props: Props) {
  return (
    <Modal
      title="回复上下文"
      open={props.messageId !== null}
      onOpenChange={(open) => { if (!open) props.onClose(); }}
    >
      <Modal.Content
        scrollable={false}
        style={{ height: props.compact ? 390 : 480, flexShrink: 1 }}
        contentContainerStyle={{ padding: props.compact ? 14 : 18, gap: 12 }}
      >
        {props.messageId && (
          <ContextBody key={props.messageId} roomId={props.roomId} messageId={props.messageId} theme={props.theme} />
        )}
      </Modal.Content>
    </Modal>
  );
}

function ContextBody({ roomId, messageId, theme }: Pick<Props, "roomId" | "theme"> & { messageId: string }) {
  const getContext = useRpc(getReplyContextRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<Mode>("new");
  const query = useQuery({
    queryKey: ["roundtable", "context", roomId, messageId],
    queryFn: () => getContext({ roomId, messageId }),
    retry: 1,
    // The input for a finished reply is immutable and only needed while inspecting it.
    staleTime: Infinity,
    gcTime: 0,
  });
  const context = query.data?.context;
  // The room already contains every message shown here. Fetch only IDs and this
  // turn's actual input, instead of transferring the full room a second time.
  const room = queryClient.getQueryData<{ room: RoomSnapshot | null }>(
    ["roundtable", "room", roomId],
  )?.room;
  const messages = useMemo(
    () => new Map(room?.messages.map((m) => [m.id, m] as const)),
    [room?.messages],
  );
  const reply = messages.get(messageId);
  const { colors, fontSize } = theme;
  const small = fontSize?.sm ?? 12;
  const base = fontSize?.base ?? 14;
  const hint = { fontSize: small, lineHeight: Math.ceil(small * 1.55), color: colors.foregroundMuted };

  if (query.isLoading) return <Loading />;
  if (query.error) return (
    <View style={{ gap: 12 }}>
      <Text style={{ ...hint, color: colors.statusDanger }}>{query.error.message}</Text>
      <Pressable accessibilityRole="button" onPress={() => void query.refetch()} style={{ paddingVertical: 10 }}>
        <Text style={{ color: colors.accent, fontSize: base }}>重新加载</Text>
      </Pressable>
    </View>
  );
  if (!context) return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
      <Icon name="History" size={24} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foreground, fontSize: base, fontWeight: "600" }}>未记录本轮上下文</Text>
      <Text style={{ ...hint, textAlign: "center" }}>这条回复缺少投递记录。你仍可在会话记录里查阅原文。</Text>
    </View>
  );

  const sections = [
    ["new", `本轮新增 ${context.messageIds.length}`],
    ["previous", `此前记录 ${context.previousIds.length}`],
    ["prompt", "实际输入"],
  ] as const;
  const ids = mode === "previous" ? context.previousIds : context.messageIds;
  const explain = mode === "prompt"
    ? "本轮插件实际发送的 Prompt，不含 Profile 系统指令或模型内部历史。"
    : mode === "previous"
      ? "同一会话此前已同步的发言及自己的回复。"
        + (context.legacyCount ? `其中 ${context.legacyCount} 条来自旧版已读标记，无法核实逐轮输入。` : "")
      : "本次发送给该成员的群聊原文，按输入顺序排列。";
  return (
    <View style={{ flex: 1, minHeight: 0, gap: 10 }}>
      {reply?.author.kind === "member" && (
        <Text numberOfLines={1} style={{ fontSize: base, color: colors.foreground, fontWeight: "600" }}>
          {reply.author.name}  <Text style={{ ...hint, fontWeight: "400" }}>{localTime(reply.createdAt)}</Text>
        </Text>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
        {sections.map(([key, label]) => (
          <Pressable key={key} accessibilityRole="tab" aria-selected={mode === key} accessibilityState={{ selected: mode === key }}
            onPress={() => setMode(key)}
            style={{ paddingHorizontal: 9, paddingVertical: 8, borderRadius: 8,
              backgroundColor: mode === key ? colors.surface2 : colors.surface0 }}>
            <Text style={{ fontWeight: mode === key ? "600" : "400", fontSize: small,
              color: mode === key ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={hint}>{explain}</Text>
      {mode === "prompt" ? (
        <>
          <ScrollView style={{ flex: 1, backgroundColor: colors.surface1, borderRadius: 10 }}
            contentContainerStyle={{ padding: 14 }}>
            <Text selectable style={{ fontSize: base, color: colors.foreground, lineHeight: Math.ceil(base * 1.6) }}>
              {context.prompt}
            </Text>
          </ScrollView>
          <Pressable accessibilityRole="button" onPress={() => {
            void copyText(context.prompt).then(
              () => toast.show("已复制本轮输入", { variant: "success" }),
              () => toast.error("复制失败，请选中文字复制"),
            );
          }} style={{ alignSelf: "flex-end", flexDirection: "row", gap: 6, alignItems: "center", padding: 8 }}>
            <Icon name="Copy" size={14} color={colors.accent} />
            <Text style={{ color: colors.accent, fontSize: small }}>复制 Prompt</Text>
          </Pressable>
        </>
      ) : (
        <FlatList
          key={mode}
          style={{ flex: 1 }}
          data={ids}
          keyExtractor={(id) => id}
          ListEmptyComponent={<Text style={{ ...hint, paddingVertical: 24, textAlign: "center" }}>
            {mode === "previous" ? "没有更早的同步记录" : "这一轮仅发送了继续聊天的提示。"}
          </Text>}
          renderItem={({ item }) => {
            const message = messages.get(item);
            if (!message) return <Text style={hint}>对应发言不可用</Text>;
            return (
              <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingVertical: 12, gap: 6 }}>
                <Text style={{ fontSize: small, fontWeight: "600", color: colors.foreground }}>
                  {speaker(message)}  <Text style={{ ...hint, fontWeight: "400" }}>{localTime(message.createdAt)}</Text>
                </Text>
                <Text selectable style={{ color: colors.foreground, fontSize: base, lineHeight: Math.ceil(base * 1.6) }}>
                  {message.text}
                </Text>
              </View>
            );
          }}
        />
      )}
    </View>
  );
}

function speaker({ author }: RoomMessage) {
  return author.kind === "member" ? author.name : author.kind === "user" ? "你" : author.label;
}

function localTime(date: string) {
  return new Date(date).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

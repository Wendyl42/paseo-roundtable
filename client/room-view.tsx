import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginHostNavigationActions, type PluginTab, useRpc, useSubscription, useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  AgentChat, copyText, Icon, Loading, Modal, TextInput, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  addMembersRpc, advanceRoundRpc, exportRoomMarkdownRpc, getRoomRpc, removeMemberRpc,
  renameRoomRpc, retryMemberRpc, roomEventsSubscription, sendRoomMessageRpc, toggleMemberRpc,
  type RoomMember, type RoomMessage, type RoomSnapshot,
} from "../shared/contracts";
import { ConversationComposer } from "./conversation-composer";
import { Action } from "./conversation-controls";
import { ConversationStream } from "./conversation-stream";
import { ReplyContextModal } from "./reply-context";
import { preferNewerRoom, setRoomCache } from "./room-cache";
import { RoomMembers } from "./room-members";

export interface ActiveRoomViewProps {
  roomId: string;
  workspaceId: string;
  theme: PluginTheme;
  compact: boolean;
  tab: PluginTab;
  navigation?: PluginHostNavigationActions;
}

type Dialog =
  | { kind: "room" | "members" | "rename" }
  | { kind: "message"; message: RoomMessage }
  | { kind: "context"; id: string }
  | { kind: "chat"; name: string; agentId: string };

type Change = {
  run: () => Promise<{ room: RoomSnapshot; dispatchedCount?: number; archiveWarning?: string }>;
  success?: () => void;
  sending?: boolean;
};

export function ActiveRoomView(props: ActiveRoomViewProps) {
  // Changing panel params must not carry drafts, dialogs or scroll state across rooms.
  return <Room key={props.roomId} {...props} />;
}

function Room({ roomId, workspaceId, theme, compact, tab, navigation }: ActiveRoomViewProps) {
  const { setTitle } = tab;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchRoom = useRpc(getRoomRpc);
  const sendMessage = useRpc(sendRoomMessageRpc);
  const advanceRound = useRpc(advanceRoundRpc);
  const toggleMember = useRpc(toggleMemberRpc);
  const addMembers = useRpc(addMembersRpc);
  const removeMember = useRpc(removeMemberRpc);
  const retryMember = useRpc(retryMemberRpc);
  const renameRoom = useRpc(renameRoomRpc);
  const exportMarkdown = useRpc(exportRoomMarkdownRpc);

  const [deleted, setDeleted] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const menu = useCallback((message: RoomMessage) => setDialog({ kind: "message", message }), []);
  const close = () => setDialog(null);
  const manage = () => setDialog({ kind: "members" });
  const openList = () => {
    close();
    workspaceLayout.open({ panelId: "room" });
  };
  const onError = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));

  const query = useQuery({
    queryKey: ["roundtable", "room", roomId],
    queryFn: async ({ queryKey }) => {
      const next = await fetchRoom({ roomId });
      return preferNewerRoom(queryClient.getQueryData(queryKey), next);
    },
    enabled: !deleted,
  });
  const [connection, reconnect] = useState(0);
  const room = deleted ? null : query.data?.room;
  useEffect(() => {
    setTitle(room?.title ?? "群聊室");
  }, [room?.title, setTitle]);

  // One gate for roster changes and dispatch, including two presses before React rerenders.
  const locked = useRef(false);
  const mutation = useMutation({
    mutationFn: (change: Change) => change.run(),
    retry: false,
    onSuccess: (result, change) => {
      setRoomCache(queryClient, result.room);
      if (result.archiveWarning) toast.show(result.archiveWarning, { variant: "warning" });
      if (result.dispatchedCount === 0) toast.show("没有可推进的成员发言", { variant: "info" });
      change.success?.();
    },
    onError,
    onSettled: () => { locked.current = false; },
  });
  const busy = mutation.isPending;
  function change(input: Change) {
    if (locked.current || busy) return;
    locked.current = true;
    mutation.mutate(input);
  }
  const toggle = (member: RoomMember) => change({
    run: () => toggleMember({ roomId, memberId: member.id, active: !member.active }),
  });
  const retry = (member: RoomMember) => change({
    run: () => retryMember({ roomId, memberId: member.id }),
  });

  const exporting = useMutation({
    mutationFn: async (saveToVault: boolean) => {
      const { markdown, savedPath } = await exportMarkdown({ roomId, saveToVault });
      if (!saveToVault) await copyText(markdown);
      return saveToVault ? (savedPath ? "已导出至 " + savedPath : "已导出 Markdown") : "已复制房间对话 Markdown";
    },
    onSuccess: text => {
      setDialog(current => current?.kind === "room" ? null : current);
      toast.show(text, { variant: "success" });
    },
    onError,
  });

  function openAgent(agentId: string) {
    close();
    if (!navigation?.openAgent) {
      toast.show("当前客户端无法直接打开此会话，Agent ID 为 " + agentId, { variant: "warning" });
      return;
    }
    try {
      navigation.openAgent({ agentId });
    } catch (error) {
      onError(error);
    }
  }
  function inspect({ name, agentId }: { name: string; agentId: string | null }) {
    if (!agentId) {
      toast.show("该成员暂无会话记录", { variant: "info" });
    } else if (typeof AgentChat === "function") {
      setDialog({ kind: "chat", name, agentId });
    } else {
      openAgent(agentId);
    }
  }

  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  if (query.isLoading && !deleted) return <Loading />;
  if (!room) {
    const failed = query.isError && !deleted;
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10, backgroundColor: c.surface0 }}>
        <Text selectable style={{ color: failed ? c.statusDanger : c.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
          {failed ? "读取房间失败 · " + query.error.message : "房间已删除或不存在。"}
        </Text>
        {failed && <Action theme={theme} label="重新加载" icon="RefreshCw" onPress={() => void query.refetch()} />}
        <Action theme={theme} label="返回房间列表" primary onPress={openList} />
      </View>
    );
  }
  const empty = room.messages.length === 0;
  const message = dialog?.kind === "message" ? dialog.message : null;
  const author = message?.author;
  const title = dialog?.kind === "chat" ? dialog.name + " · 会话记录" :
    dialog?.kind === "members" ? "成员管理" :
    dialog?.kind === "rename" ? "修改房间名称" :
    message ? (author?.kind === "member" ? author.name + " 的回复" : "消息菜单") : "房间菜单";
  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      <View style={{
        flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: compact ? 12 : 18,
        paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: c.border,
      }}>
        <Icon name="MessagesSquare" size={18} color={c.accent} />
        <Text accessibilityRole="header" numberOfLines={1} style={{ color: c.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "600", flexShrink: 1 }}>
          {room.title}
        </Text>
        <Text style={{ color: c.foregroundMuted, fontSize: sm }}>{room.members.length} 位成员</Text>
        <View style={{ flex: 1 }} />
        <Action theme={theme} icon="Ellipsis" iconOnly label="房间菜单" onPress={() => setDialog({ kind: "room" })} />
      </View>
      <RoomConnection
        key={connection} theme={theme} roomId={roomId}
        onDeleted={() => setDeleted(true)} onReconnect={() => reconnect(value => value + 1)}
      />
      {query.isError && <Action theme={theme} danger label="刷新失败，点击重试" icon="RefreshCw" onPress={() => void query.refetch()} />}
      <ConversationStream theme={theme} compact={compact} messages={room.messages} onMenu={menu} />
      <ConversationComposer
        theme={theme}
        compact={compact}
        members={room.members}
        empty={empty}
        busy={busy}
        sending={busy && !!mutation.variables?.sending}
        onSend={(text, success) => change({ run: () => sendMessage({ roomId, text }), sending: true, success })}
        onAdvance={() => change({ run: () => advanceRound({ roomId }) })}
        onManage={manage}
        onToggle={toggle}
        onRetry={retry}
        onInspect={inspect}
      />
      <Modal title={title} open={!!dialog && dialog.kind !== "context"} onOpenChange={open => {
        if (!open) setDialog(current => current?.kind === "context" ? current : null);
      }}>
        {dialog?.kind === "chat" ? (
          <Modal.Content scrollable={false} style={{ height: compact ? 420 : 540 }} contentContainerStyle={{ padding: 0, gap: 0 }}>
            {navigation?.openAgent && (
              <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingVertical: 6 }}>
                <Text style={{ flex: 1, color: c.foregroundMuted, fontSize: sm }}>打开原会话不会更改群聊成员</Text>
                <Action theme={theme} label="单独打开" icon="ExternalLink" onPress={() => openAgent(dialog.agentId)} />
              </View>
            )}
            <View style={{ flex: 1, minHeight: 0 }}>
              {typeof AgentChat === "function" && <AgentChat agentId={dialog.agentId} composer={false} />}
            </View>
          </Modal.Content>
        ) : (
          <Modal.Content>
            {dialog?.kind === "room" && (
              <View style={{ gap: 4 }}>
                <Action theme={theme} label="房间列表" icon="MessagesSquare" onPress={openList} />
                <Action theme={theme} label="成员管理" icon="Users" onPress={manage} />
                <Action theme={theme} label="修改房间名称" icon="Pencil" onPress={() => {
                  setRenameDraft(room.title);
                  setDialog({ kind: "rename" });
                }} />
                <Action theme={theme} label="复制对话 Markdown" icon="Copy" disabled={empty || exporting.isPending} onPress={() => exporting.mutate(false)} />
                <Action theme={theme} label="保存 Markdown 到工作区" icon="Download" disabled={empty || exporting.isPending} onPress={() => exporting.mutate(true)} />
              </View>
            )}
            {message && (
              <View style={{ gap: 4 }}>
                {author?.kind === "member" && (
                  <>
                    <Action theme={theme} label="查看回复上下文" icon="Layers" onPress={() => setDialog({ kind: "context", id: message.id })} />
                    <Action theme={theme} label="会话记录" icon="MessagesSquare" onPress={() => inspect(author)} />
                  </>
                )}
                <Action theme={theme} label="复制消息" icon="Copy" onPress={() => {
                  close();
                  void copyText(message.text).then(() => toast.show("已复制消息", { variant: "success" }), onError);
                }} />
              </View>
            )}
            {dialog?.kind === "rename" && (
              <>
                <TextInput
                  value={renameDraft} onChangeText={setRenameDraft} editable={!busy}
                  accessibilityLabel="房间名称" placeholder="房间名称" placeholderTextColor={c.foregroundMuted}
                  style={{ color: c.foreground, fontSize: theme.fontSize?.base ?? 14, borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 10 }}
                />
                <Action theme={theme} primary label="保存" disabled={!renameDraft.trim() || busy} onPress={() => change({
                  run: () => renameRoom({ roomId, title: renameDraft.trim() }),
                  success: () => setDialog(current => current?.kind === "rename" ? null : current),
                })} />
              </>
            )}
            {dialog?.kind === "members" && (
              <RoomMembers
                theme={theme} members={room.members} busy={busy} canOpen={!!navigation?.openAgent}
                onInspect={inspect} onToggle={toggle} onRetry={retry}
                onAdd={profileId => change({ run: () => addMembers({ roomId, profileIds: [profileId] }) })}
                onRemove={(member, archiveAgent) => change({
                  run: () => removeMember({ roomId, memberId: member.id, archiveAgent, expectedAgentId: member.agentId }),
                  success: () => {
                    if (!archiveAgent && member.agentId) {
                      toast.show("已脱离群聊，原会话保留", { variant: "success" });
                      openAgent(member.agentId);
                    }
                  },
                })}
              />
            )}
          </Modal.Content>
        )}
      </Modal>
      <ReplyContextModal roomId={roomId} messageId={dialog?.kind === "context" ? dialog.id : null} theme={theme} compact={compact} onClose={() => setDialog(current => current?.kind === "context" ? null : current)} />
    </View>
  );
}

// Remount only the subscription on reconnect so drafts and scroll position survive.
function RoomConnection({ theme, roomId, onDeleted, onReconnect }: {
  theme: PluginTheme;
  roomId: string;
  onDeleted: () => void;
  onReconnect: () => void;
}) {
  const queryClient = useQueryClient();
  const filter = useMemo(() => ({ roomId }), [roomId]);
  const subscription = useSubscription(roomEventsSubscription, filter, event => {
    if (event.type === "room.updated" && event.room.id === roomId) {
      setRoomCache(queryClient, event.room);
    } else if (event.type === "room.deleted" && event.roomId === roomId) {
      onDeleted();
    }
  });
  useEffect(() => {
    if (subscription.status === "live") {
      void queryClient.invalidateQueries({ queryKey: ["roundtable", "room", roomId], exact: true });
    }
  }, [queryClient, roomId, subscription.status]);
  return subscription.status === "error" || subscription.status === "closed" ? (
    <Action theme={theme} danger icon="RefreshCw" label="实时更新已断开，点击重连" onPress={onReconnect} />
  ) : null;
}

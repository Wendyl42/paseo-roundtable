import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription, useWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  FlatList,
  Icon,
  Loading,
  ProviderIcon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  createRoomRpc,
  deleteRoomRpc,
  listProfilesRpc,
  listRoomsRpc,
  type ProfileSummary,
  roomListSubscription,
  type RoomSummary,
} from "../shared/contracts";

import { Action } from "./conversation-controls";
import { setRoomCache } from "./room-cache";

export interface RoomLauncherViewProps {
  workspaceId: string;
  theme: PluginTheme;
  compact: boolean;
  inPopover?: boolean;
  onOpenedRoom?: () => void;
}

export function RoomLauncherView({
  workspaceId,
  theme,
  compact,
  inPopover = false,
  onOpenedRoom,
}: RoomLauncherViewProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  const queryClient = useQueryClient();

  const fetchProfiles = useRpc(listProfilesRpc);
  const fetchRooms = useRpc(listRoomsRpc);
  const createRoom = useRpc(createRoomRpc);
  const deleteRoom = useRpc(deleteRoomRpc);

  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);
  const [initializedSelection, setInitializedSelection] = useState(false);
  const [showCreate, setShowCreate] = useState(!inPopover);
  const [title, setTitle] = useState("");
  const [initialMessage, setInitialMessage] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const profilesQuery = useQuery({
    queryKey: ["roundtable", "profiles"],
    queryFn: () => fetchProfiles({}),
    enabled: showCreate,
  });

  const roomsQuery = useQuery({
    queryKey: ["roundtable", "rooms", workspaceId],
    queryFn: () => fetchRooms({ workspaceId }),
  });

  const wsFilter = useMemo(() => ({ workspaceId }), [workspaceId]);
  const [change, setChange] = useState(0);
  const subscription = useSubscription(roomListSubscription, wsFilter, () => setChange((n) => n + 1));
  // Coalesce status bursts from several members. Reconcile once after the
  // subscription becomes live to close the gap between initial read and push.
  useEffect(() => {
    if (subscription.status !== "live") return;
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: ["roundtable", "rooms", workspaceId] });
    }, 120);
    return () => clearTimeout(timer);
  }, [change, subscription.status, workspaceId, queryClient]);

  const profiles = profilesQuery.data?.profiles ?? [];
  const rooms = roomsQuery.data?.rooms ?? [];

  useEffect(() => {
    if (initializedSelection && profilesQuery.isSuccess && selectedProfileIds.some((id) => !profiles.some((p) => id === p.id))) {
      setSelectedProfileIds((prev) => prev.filter((id) => profiles.some((p) => p.id === id)));
    } else if (!initializedSelection && profiles.length > 0) {
      setSelectedProfileIds(profiles.map((p) => p.id));
      setInitializedSelection(true);
    }
  }, [initializedSelection, profiles, profilesQuery.isSuccess, selectedProfileIds]);

  const openRoomTab = useCallback(
    (roomId: string) => {
      workspaceLayout.open({ panelId: "room", params: { roomId } });
      onOpenedRoom?.();
    },
    [workspaceLayout, onOpenedRoom],
  );

  const createMutation = useMutation({
    mutationFn: () =>
      createRoom({
        workspaceId,
        title: title.trim() || undefined,
        profileIds: selectedProfileIds,
        initialMessage: initialMessage.trim() || undefined,
      }),
    onSuccess: ({ room }) => {
      setRoomCache(queryClient, room);
      setTitle("");
      setInitialMessage("");
      void queryClient.invalidateQueries({ queryKey: ["roundtable", "rooms", workspaceId] });
      openRoomTab(room.id);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (roomId: string) => deleteRoom({ roomId, archiveAgents: true }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      void queryClient.invalidateQueries({ queryKey: ["roundtable", "rooms", workspaceId] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : String(err));
    },
  });

  const toggleProfile = (id: string) => {
    setSelectedProfileIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;
  const lgFont = theme.fontSize?.lg ?? 16;
  const pad = inPopover ? 14 : compact ? 16 : 24;

  const renderRoom = (room: RoomSummary) => (
    <RoomRow
      key={room.id}
      room={room}
      theme={theme}
      allowDelete={!inPopover}
      confirmingDelete={confirmDeleteId === room.id}
      deleting={deleteMutation.isPending && confirmDeleteId === room.id}
      onOpen={() => openRoomTab(room.id)}
      onDeletePress={() => {
        if (deleteMutation.isPending) return;
        if (confirmDeleteId === room.id) deleteMutation.mutate(room.id);
        else setConfirmDeleteId(room.id);
      }}
      onCancelDelete={() => setConfirmDeleteId(null)}
    />
  );

  const recentHeader = (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: lgFont, fontWeight: "600" }}>
        最近的房间
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {subscription.status !== "live" && subscription.status !== "connecting" && (
          <Action theme={theme} icon="RefreshCw" label="刷新" onPress={() => void roomsQuery.refetch()} />
        )}
        {inPopover && <Action theme={theme} label="新建房间" icon="Plus" primary
          onPress={() => { setConfirmDeleteId(null); setShowCreate(true); }} />}
      </View>
    </View>
  );

  const listStatus = roomsQuery.isError ? (
    <LoadError theme={theme} error={roomsQuery.error} retry={() => void roomsQuery.refetch()} />
  ) : roomsQuery.isLoading ? <Loading /> : rooms.length ? null : (
    <View style={{ gap: 10, paddingVertical: 32, alignItems: "center" }}>
      <Icon name="MessagesSquare" size={22} color={theme.colors.foregroundMuted} />
      <Text style={{ fontSize: baseFont, color: theme.colors.foregroundMuted }}>当前工作区还没有群聊</Text>
    </View>
  );

  if (inPopover && !showCreate) {
    const rowHeight = Math.ceil(smFont * 3.2 + baseFont * 1.5 + 42);
    return (
      <View style={{
        flexShrink: 1, minHeight: 0, maxHeight: "100%",
        height: (compact ? 148 : 124) + Math.max(1, Math.min(rooms.length, 3)) * rowHeight,
        backgroundColor: theme.colors.surface0, padding: pad, gap: 12,
      }}>
        {recentHeader}
        {listStatus}
        {rooms.length > 0 && (
          <FlatList
            data={rooms}
            keyExtractor={(room) => room.id}
            renderItem={({ item }) => renderRoom(item)}
            contentContainerStyle={{ gap: 8 }}
          />
        )}
        <Action theme={theme} label="查看全部与管理" icon="PanelsTopLeft" onPress={() => {
          workspaceLayout.open({ panelId: "room" });
          onOpenedRoom?.();
        }} />
      </View>
    );
  }

  const form = (
    <View
      style={{
        padding: 16,
        borderRadius: 12,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        gap: 14,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: lgFont, fontWeight: "600" }}>
          新建房间
        </Text>
        {profiles.length > 1 ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (selectedProfileIds.length === profiles.length) {
                setSelectedProfileIds(profiles[0] ? [profiles[0].id] : []);
              } else {
                setSelectedProfileIds(profiles.map((p) => p.id));
              }
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smFont }}>
              {selectedProfileIds.length === profiles.length ? "只选第一位" : "全选"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
          选择一位即可单聊，也可以之后再加人。
        </Text>
        {profilesQuery.isError ? (
          <LoadError theme={theme} error={profilesQuery.error} retry={() => void profilesQuery.refetch()} />
        ) : profilesQuery.isLoading ? (
          <Loading />
        ) : profiles.length === 0 ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont }}>
            尚未读取到可用 Agent Profile，请先在 Paseo Settings → Agent profiles 中添加。
          </Text>
        ) : (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {profiles.map((profile) => (
              <ProfileChip
                key={profile.id}
                profile={profile}
                selected={selectedProfileIds.includes(profile.id)}
                theme={theme}
                onPress={() => { if (!createMutation.isPending) toggleProfile(profile.id); }}
              />
            ))}
          </View>
        )}
      </View>

      <TextInput
        accessibilityLabel="房间名"
        editable={!createMutation.isPending}
        value={title}
        onChangeText={setTitle}
        placeholder="房间名 · 默认使用第一句话"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          fontSize: baseFont,
        }}
      />

      {!inPopover ? (
        <TextInput
          accessibilityLabel="第一句话"
          editable={!createMutation.isPending}
          value={initialMessage}
          onChangeText={setInitialMessage}
          placeholder="第一句话 · 也可以进入房间后再发"
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          style={{
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            minHeight: 72,
            fontSize: baseFont,
            textAlignVertical: "top",
          }}
        />
      ) : null}

      <Pressable
        accessibilityRole="button"
        disabled={selectedProfileIds.length === 0 || createMutation.isPending}
        onPress={() => createMutation.mutate()}
        style={{
          backgroundColor:
            selectedProfileIds.length === 0 || createMutation.isPending
              ? theme.colors.surface2
              : theme.colors.accent,
          borderRadius: 8,
          paddingVertical: 10,
          paddingHorizontal: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
        }}
      >
        <Icon
          name="MessageCircle"
          size={15}
          color={
            selectedProfileIds.length === 0 || createMutation.isPending
              ? theme.colors.foregroundMuted
              : theme.colors.accentForeground
          }
        />
        <Text
          style={{
            color:
              selectedProfileIds.length === 0 || createMutation.isPending
                ? theme.colors.foregroundMuted
                : theme.colors.accentForeground,
            fontSize: baseFont,
            fontWeight: "600",
          }}
        >
          {createMutation.isPending
            ? "正在创建…"
            : `开始聊天（${selectedProfileIds.length} 位成员）`}
        </Text>
      </Pressable>
    </View>
  );

  if (inPopover) {
    return (
      <ScrollView style={{ flexShrink: 1, maxHeight: compact ? 420 : 460 }} contentContainerStyle={{ padding: pad, gap: 8 }}>
        <Action theme={theme} label="最近的房间" icon="ChevronLeft" onPress={() => setShowCreate(false)} />
        {form}
      </ScrollView>
    );
  }
  return (
    <FlatList
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      data={rooms}
      keyExtractor={(room) => room.id}
      renderItem={({ item }) => renderRoom(item)}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: pad, maxWidth: 720, alignSelf: "center", width: "100%", gap: 10 }}
      ListHeaderComponent={(
        <View style={{ gap: 14 }}>
          {form}
          {recentHeader}
          {listStatus}
        </View>
      )}
    />
  );
}

function LoadError({ theme, error, retry }: { theme: PluginTheme; error: Error; retry: () => void }) {
  return (
    <View style={{ gap: 6, alignItems: "flex-start" }}>
      <Text style={{ fontSize: theme.fontSize?.sm ?? 12, color: theme.colors.statusDanger }}>
        {error.message || "加载失败"}
      </Text>
      <Action theme={theme} label="重试" icon="RefreshCw" onPress={retry} />
    </View>
  );
}

function ProfileChip({
  profile,
  selected,
  theme,
  onPress,
}: {
  profile: ProfileSummary;
  selected: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="checkbox"
      aria-checked={selected}
      accessibilityState={{ checked: selected }}
      accessibilityLabel={profile.name}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        maxWidth: "100%",
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <ProviderIcon provider={profile.provider} size={14} />
      <Text
        style={{
          flexShrink: 1,
          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: smFont,
          fontWeight: selected ? "600" : "400",
        }}
      >
        {profile.name}
      </Text>
      {profile.thinkingOptionId ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
          · {profile.thinkingOptionId}
        </Text>
      ) : null}
      {selected ? <Icon name="Check" size={12} color={theme.colors.accent} /> : null}
    </Pressable>
  );
}

function RoomRow({
  room,
  theme,
  allowDelete,
  confirmingDelete,
  deleting,
  onOpen,
  onDeletePress,
  onCancelDelete,
}: {
  room: RoomSummary;
  theme: PluginTheme;
  allowDelete: boolean;
  confirmingDelete: boolean;
  deleting: boolean;
  onOpen: () => void;
  onDeletePress: () => void;
  onCancelDelete: () => void;
}) {
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 10,
      }}
    >
      <Pressable accessibilityRole="button" onPress={onOpen} style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600", flexShrink: 1 }}
          >
            {room.title}
          </Text>
          {room.runningCount > 0 ? (
            <Text style={{ color: theme.colors.accent, fontSize: smFont }}>
              思考中({room.runningCount})
            </Text>
          ) : null}
        </View>
        {confirmingDelete ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>
            删除全部 {room.messageCount} 条发言并归档房间成员？
          </Text>
        ) : (
          <>
            {!!room.preview && (
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: smFont }}>
                {room.preview}
              </Text>
            )}
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              {room.memberNames.join(" · ") || "暂无成员"} · {room.messageCount} 条发言
            </Text>
          </>
        )}
      </Pressable>

      {!allowDelete ? null : confirmingDelete ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            disabled={deleting}
            onPress={onDeletePress}
            style={{
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: theme.colors.statusDanger,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
              {deleting ? "删除中" : "确认删除"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={onCancelDelete}
            style={{ paddingHorizontal: 6, paddingVertical: 4 }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>取消</Text>
          </Pressable>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`删除房间「${room.title}」并归档成员`}
          onPress={onDeletePress}
          style={{ padding: 6 }}
        >
          <Icon name="Trash2" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
}

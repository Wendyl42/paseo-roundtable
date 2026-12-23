import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { listProfilesRpc, type RoomMember } from "../shared/contracts";
import { memberStatus } from "./conversation-composer";
import { Action, ProfileMark } from "./conversation-controls";

export function RoomMembers({
  theme, members, busy, canOpen, onAdd, onToggle, onRemove, onInspect, onRetry,
}: {
  theme: PluginTheme;
  members: RoomMember[];
  busy: boolean;
  canOpen: boolean;
  onAdd: (profileId: string) => void;
  onToggle: (member: RoomMember) => void;
  onRemove: (member: RoomMember, archive: boolean) => void;
  onInspect: (member: RoomMember) => void;
  onRetry: (member: RoomMember) => void;
}) {
  const [confirm, setConfirm] = useState<{ id: string; agentId: string | null; archive: boolean } | null>(null);
  const fetchProfiles = useRpc(listProfilesRpc);
  const profiles = useQuery({
    queryKey: ["roundtable", "profiles"],
    queryFn: () => fetchProfiles({}),
  });
  const existing = new Set(members.map(m => m.profileId));
  const addable = profiles.data?.profiles.filter(p => !existing.has(p.id)) ?? [];
  const c = theme.colors;
  const note = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const title = { color: c.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" as const };

  return (
    <>
      <Text style={note}>
        暂停会取消尚未发出的请求，正在进行的回复会继续。手动恢复后，下次发言前会补读未读原文。
      </Text>
      {members.map(m => {
        const working = m.status === "running" || m.status === "permission";
        const retryable = m.status === "error" || m.status === "timeout";
        const detach = !!m.agentId && !working && m.status !== "timeout";
        const confirming = confirm?.id === m.id && confirm.agentId === m.agentId ? confirm : null;
        return (
          <View key={m.id} style={{ gap: 6, borderBottomWidth: 1, borderBottomColor: c.border, paddingBottom: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ProfileMark theme={theme} id={m.profileId} />
              <View style={{ flex: 1 }}>
                <Text style={title}>{m.name}</Text>
                <Text style={note}>
                  {[m.model ?? m.provider, memberStatus(m), !m.active && m.status !== "idle" && "已暂停"].filter(Boolean).join(" · ")}
                </Text>
              </View>
              <Action theme={theme} disabled={busy} label={m.active ? "暂停" : "恢复"} onPress={() => onToggle(m)} />
            </View>
            {m.lastError && <Text selectable style={{ ...note, color: c.statusDanger }}>{m.lastError}</Text>}
            {m.status === "timeout" && <Text style={note}>原会话可能仍在运行，请先核对会话记录。</Text>}
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              <Action theme={theme} label="会话记录" icon="MessagesSquare" disabled={!m.agentId} onPress={() => onInspect(m)} />
              {retryable && <Action theme={theme} label="重试" icon="RefreshCw" disabled={busy || !m.active} onPress={() => onRetry(m)} />}
              <Action theme={theme} label="脱离群聊" disabled={busy || !detach} onPress={() => setConfirm({ id: m.id, agentId: m.agentId, archive: false })} />
              <Action theme={theme} label="移出房间" danger disabled={busy || working} onPress={() => setConfirm({ id: m.id, agentId: m.agentId, archive: true })} />
            </View>
            {confirming && (
              <View style={{ gap: 6, backgroundColor: c.surface1, borderRadius: 8, padding: 10 }}>
                <Text style={{ ...note, color: c.foreground }}>
                  {confirming.archive
                    ? (m.agentId ? "移出房间会归档原会话。" : "该成员尚无会话，将从房间移出。")
                    : "脱离群聊会保留原会话及其上下文。" + (canOpen ? "随后单独打开会话。" : "当前客户端无法直接打开会话。")}
                  历史消息保留，后续回答不会进入房间。重新添加将创建新会话。
                </Text>
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <Action theme={theme} label="取消" onPress={() => setConfirm(null)} />
                  <Action theme={theme} label={confirming.archive ? "确认移出" : "确认脱离"} danger={confirming.archive}
                    disabled={busy || working || (!confirming.archive && !detach)}
                    onPress={() => { setConfirm(null); onRemove(m, confirming.archive); }} />
                </View>
              </View>
            )}
          </View>
        );
      })}
      <View style={{ gap: 6 }}>
        <Text style={title}>添加成员</Text>
        <Text style={note}>新成员在首次发言前会读到此前的完整房间记录。</Text>
      </View>
      {profiles.isError ? (
        <Action theme={theme} label="读取 Profile 失败，点击重试" icon="RefreshCw" onPress={() => void profiles.refetch()} />
      ) : profiles.isPending ? (
        <Text style={note}>正在读取 Profile…</Text>
      ) : !addable.length ? (
        <Text style={note}>暂无可添加的 Profile。</Text>
      ) : addable.map(p => (
        <View key={p.id} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <ProviderIcon provider={p.provider} size={16} />
          <View style={{ flex: 1 }}>
            <Text style={title}>{p.name}</Text>
            <Text style={note}>{[p.model ?? p.provider, p.thinkingOptionId].filter(Boolean).join(" · ")}</Text>
          </View>
          <Action theme={theme} icon="Plus" label="添加" disabled={busy} onPress={() => onAdd(p.id)} />
        </View>
      ))}
    </>
  );
}

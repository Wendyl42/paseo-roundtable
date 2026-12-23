import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RoomMember } from "../shared/contracts";
import { Action, readingWidth, touchSize } from "./conversation-controls";

export function memberStatus(member: RoomMember) {
  switch (member.status) {
    case "permission": return "等待授权";
    case "timeout": return "回复超时";
    case "error": return "回复失败";
    case "running": return "正在回复";
    default: return member.active ? "参与回复" : "已暂停";
  }
}

export function ConversationComposer({
  theme, compact, members, empty, busy, sending,
  onSend, onAdvance, onToggle, onManage, onRetry, onInspect,
}: {
  theme: PluginTheme;
  compact: boolean;
  members: RoomMember[];
  empty: boolean;
  busy: boolean;
  sending: boolean;
  onSend: (text: string, success: () => void) => void;
  onAdvance: () => void;
  onToggle: (member: RoomMember) => void;
  onManage: () => void;
  onRetry: (member: RoomMember) => void;
  onInspect: (member: RoomMember) => void;
}) {
  const [draft, setDraft] = useState("");
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const active = members.some(m => m.active);
  const blocked = busy || !active;
  const canSend = !blocked && !!draft.trim();
  const alerts = members.filter(m => m.status !== "idle" && m.status !== "running");
  const issue = alerts[0];
  const running = members.filter(m => m.status === "running");

  function send() {
    if (!canSend) return;
    // Keep the original (including whitespace) through failures and guard later edits.
    onSend(draft.trim(), () => setDraft(current => current === draft ? "" : current));
  }

  return (
    <View style={{
      maxWidth: readingWidth, width: "100%", alignSelf: "center",
      paddingHorizontal: compact ? 12 : 18, paddingBottom: compact ? 8 : 12, gap: 6,
    }}>
      {alerts.length > 1 ? (
        <Action theme={theme} icon="CircleAlert" label={alerts.length + " 位成员需要处理，查看详情"} onPress={onManage} />
      ) : issue ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Pressable accessibilityRole="button" onPress={onManage} style={{ flex: 1 }}>
            <Text accessibilityLiveRegion="polite" numberOfLines={2} style={{ color: issue.status === "permission" ? c.foreground : c.statusDanger, fontSize: sm }}>
              {issue.name} · {memberStatus(issue)}
              {issue.lastError ? " · " + issue.lastError : ""}
            </Text>
          </Pressable>
          {issue.status === "permission" ? (
            <Action theme={theme} label="会话记录" onPress={() => onInspect(issue)} />
          ) : issue.active ? (
            <Action theme={theme} label="重试" icon="RefreshCw" disabled={busy} onPress={() => onRetry(issue)} />
          ) : null}
        </View>
      ) : running.length > 0 ? (
        <Pressable accessibilityRole="button" accessibilityLabel="查看正在回复的成员" onPress={onManage}>
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm }}>
            {running.map(m => m.name).join("、")} 正在回复…
          </Text>
        </Pressable>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm }}>参与回复</Text>
        <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ alignItems: "center", gap: 6 }} keyboardShouldPersistTaps="handled">
          {members.map(member => (
            <Pressable
              key={member.id}
              accessibilityRole="switch"
              aria-checked={member.active}
              accessibilityLabel={member.name + " 参与回复"}
              accessibilityState={{ checked: member.active, disabled: busy }}
              accessibilityHint="暂停持续到手动恢复，恢复后补读未读消息"
              disabled={busy}
              onPress={() => onToggle(member)}
              style={({ pressed }) => ({
                minHeight: touchSize, maxWidth: compact ? 164 : 240,
                flexDirection: "row", alignItems: "center", gap: 4,
                borderRadius: 24, overflow: "hidden", paddingHorizontal: compact ? 8 : 11,
                borderWidth: 1, borderColor: member.active ? c.surface0 : c.border,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              {member.active && <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: c.accent, opacity: 0.1 }} />}
              <Icon name={member.active ? "Check" : "Pause"} size={14} color={member.active ? c.accent : c.foregroundMuted} />
              <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: sm, color: member.active ? c.foreground : c.foregroundMuted }}>
                {member.name}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
        <Action theme={theme} icon="Users" label={members.length ? "成员管理" : "添加成员"} iconOnly={members.length > 0} onPress={onManage} />
      </View>
      <View style={{ borderWidth: 1, borderRadius: 13, borderColor: c.border, padding: 8, gap: 6 }}>
        <TextInput
          accessibilityLabel="群聊消息"
          accessibilityHint="使用 Command 或 Control 加回车发送"
          value={draft}
          onChangeText={setDraft}
          editable={!sending}
          multiline
          placeholder={active ? "接着聊…" : members.length ? "请先恢复一位成员" : "请先添加成员"}
          placeholderTextColor={c.foregroundMuted}
          onKeyPress={event => {
            const key = event.nativeEvent as { key?: string; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean };
            if (key.key === "Enter" && !key.isComposing && (key.metaKey || key.ctrlKey)) {
              event.preventDefault?.();
              send();
            }
          }}
          style={{
            minHeight: 36, maxHeight: compact ? 96 : 156, paddingHorizontal: 6, paddingVertical: 6,
            fontSize: theme.fontSize?.content ?? 14, color: c.foreground, textAlignVertical: "top",
          }}
        />
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Action theme={theme} icon="Repeat2" label="再聊一轮" disabled={blocked || empty} onPress={onAdvance} />
          <Action theme={theme} icon="ArrowUp" primary label={sending ? "发送中…" : "发送"} disabled={!canSend} onPress={send} />
        </View>
      </View>
      <Text accessibilityLiveRegion="polite" style={{ paddingLeft: 2, color: c.foregroundMuted, fontSize: sm }}>
        {!members.length ? "房间暂无成员，可通过成员管理重新添加。" :
          !active ? "全员暂停，手动恢复后可继续聊天。" :
          members.some(m => !m.active) ? "已暂停的成员将在你手动恢复后补读未读消息。" :
          "点击成员可暂停回复，手动恢复后会补读消息。"}
      </Text>
    </View>
  );
}

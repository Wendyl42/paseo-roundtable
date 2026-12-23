import { randomUUID } from "node:crypto";
import type { PaseoAgentHandle } from "@getpaseo/client";
import type { RoomDelivery, RoomMember, RoomMessage, RoomSnapshot } from "../shared/contracts";

export function inFlight(d: RoomDelivery): boolean {
  return d.status === "running" || d.status === "permission";
}

export function pending(room: RoomSnapshot, memberId: string) {
  return room.deliveries?.find((d) => d.memberId === memberId && inFlight(d));
}

export function cancelQueued(room: RoomSnapshot, memberId: string, reason: string) {
  for (const d of room.deliveries ?? []) {
    if (d.memberId === memberId && d.status === "queued") {
      d.status = "canceled";
      d.error = reason;
    }
  }
}

export function unread(room: RoomSnapshot, member: RoomMember, throughIndex: number) {
  const seen = new Set(member.seenMessageIds);
  return room.messages.slice(0, throughIndex + 1).filter((msg) => !seen.has(msg.id));
}

// A queued request has an immutable transcript boundary. Wait to compute its
// incremental input until the preceding delivery has succeeded or failed.
export function enqueue(room: RoomSnapshot, member: RoomMember, retry?: RoomDelivery) {
  (room.deliveries ??= []).push({
    id: randomUUID(), memberId: member.id, agentId: null, turnId: null,
    throughIndex: retry?.throughIndex ?? room.messages.length - 1,
    status: "queued", createdAt: new Date().toISOString(),
    messageIds: retry?.messageIds ?? [], prompt: retry?.prompt ?? "",
  });
  if (!pending(room, member.id)) {
    member.status = "running";
    member.lastError = null;
  }
}

export function prepare(room: RoomSnapshot, member: RoomMember, d: RoomDelivery, rebuild = false) {
  const first = rebuild || !member.agentId;
  d.status = "running";
  d.agentId = first ? randomUUID() : member.agentId;
  if (first) {
    delete d.legacyMessageIds;
  } else if (member.seenMessageIds.length && !room.deliveries?.some(
    (other) => other.id !== d.id && other.agentId === member.agentId,
  )) {
    d.legacyMessageIds = [...member.seenMessageIds];
  }
  if (rebuild || !d.prompt) {
    const end = d.throughIndex ?? room.messages.length - 1;
    const messages = first ? room.messages.slice(0, end + 1) : unread(room, member, end);
    d.messageIds = messages.map((msg) => msg.id);
    d.prompt = buildMemberPrompt({
      room, member, unreadMessages: messages, isFirstPrompt: first, isAdvanceNudge: !messages.length,
    });
  }
  member.status = "running";
  member.lastError = null;
}

export type TurnRead = {
  turnId: string | null;
  text: string;
  maxSeq: number;
  latest: boolean;
  busy: boolean;
  error?: string;
};

// Paseo's send() returns void. The daemon echoes our messageId as clientMessageId
// on the user row, including when a queued turn starts later. A bare turn hook,
// the agent's activeTurn, or even an exact prompt text match is not proof.
export async function readTurn(handle: PaseoAgentHandle, d: RoomDelivery): Promise<TurnRead | null> {
  let page = await handle.timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true });
  let latest = true;
  for (let i = 0; i < 8; i++) {
    if (page.error) throw new Error(page.error);
    const rows = page.entries;
    const idx = rows.findIndex(({ item }) =>
      item.type === "user_message" && (item.clientMessageId ?? item.messageId) === d.id,
    );
    if (idx !== -1) {
      const turnId = rows[idx].turnId ?? null;
      if (d.turnId && turnId !== d.turnId) return null;
      const following = rows.slice(idx + 1);
      const nextUser = following.findIndex((r) => r.item.type === "user_message");
      const segment = nextUser < 0 ? following : following.slice(0, nextUser);
      const same = segment.filter((row) => (row.turnId ?? null) === turnId);
      const parts: string[] = [];
      let error: string | undefined;
      let maxSeq = rows[idx].seqEnd;
      for (const { item, seqEnd } of same) {
        if (item.type === "error") error = item.message || "Agent 执行失败";
        if (item.type !== "assistant_message" || !item.text.trim()) continue;
        parts.push(item.text.trim());
        maxSeq = Math.max(maxSeq, seqEnd);
      }
      return {
        turnId, text: parts.join("\n\n"), maxSeq, error,
        latest: latest && nextUser < 0 && same.length === segment.length,
        busy: page.agent?.status === "running" || !!page.agent?.activeTurn || !!page.agent?.nextTurnPending,
      };
    }
    if (!page.hasOlder || !page.startCursor || i === 7) break;
    latest = false;
    page = await handle.timeline.refetch({
      direction: "before", cursor: page.startCursor, limit: 64, wholeTurns: true,
    });
  }
  return null;
}

const DEFAULT_SAFETY_BOUNDARY =
  "（默认纯聊天：未经用户明确要求，不要创建、修改或删除任何文件，也不要调用编排工具创建子 Agent。）";

function formatMessageSpeaker(msg: RoomMessage): string {
  if (msg.author.kind === "user") return "用户";
  if (msg.author.kind === "member") return msg.author.name;
  return msg.author.label;
}

function formatTranscriptSlice(messages: RoomMessage[]): string {
  return messages
    .map((msg) => `【${formatMessageSpeaker(msg)}】：\n${msg.text}`)
    .join("\n\n---\n\n");
}

function buildMemberPrompt(input: {
  room: RoomSnapshot;
  member: RoomMember;
  unreadMessages: RoomMessage[];
  isFirstPrompt: boolean;
  isAdvanceNudge: boolean;
}): string {
  const { room, member, unreadMessages, isFirstPrompt, isAdvanceNudge } = input;
  const otherNames = room.members
    .filter((m) => m.id !== member.id)
    .map((m) => m.name);

  if (isFirstPrompt) {
    const contextHeader =
      otherNames.length > 0
        ? `我们正在一个闲聊房间「${room.title}」里聊天（当前在场：你「${member.name}」、${otherNames.join("、")}，以及用户）。不用做总结或第三方评审，直接顺着任何你感兴趣的地方一起聊就行。`
        : `我们正在闲聊（房间：「${room.title}」），直接顺着任何你感兴趣的地方聊就行。`;

    if (unreadMessages.length === 1 && unreadMessages[0]?.author.kind === "user" && otherNames.length === 0) {
      return `${contextHeader}\n${DEFAULT_SAFETY_BOUNDARY}\n\n---\n\n${unreadMessages[0].text}`;
    }

    const body =
      unreadMessages.length > 0
        ? formatTranscriptSlice(unreadMessages)
        : "（房间刚建立，顺着当前主题随便聊聊吧。）";

    return `${contextHeader}\n${DEFAULT_SAFETY_BOUNDARY}\n\n---\n\n${body}`;
  }

  if (isAdvanceNudge) {
    return "继续";
  }

  // Clean 1v1 follow-up when the only unread item is the user's new turn: zero wrapper noise.
  if (unreadMessages.length === 1 && unreadMessages[0]?.author.kind === "user") {
    return unreadMessages[0].text;
  }

  return `以下是房间里刚才新增的发言，直接接着聊即可：\n\n---\n\n${formatTranscriptSlice(unreadMessages)}`;
}

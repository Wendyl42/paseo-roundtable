import type { ReplyContext, RoomSnapshot } from "../shared/contracts";

/** Only show records from the session that produced this exact reply. An agent
 * recreated after archive has its own history, even for the same member. */
export function getReplyContext(room: RoomSnapshot, messageId: string): ReplyContext | null {
  const reply = room.messages.find((message) => message.id === messageId);
  const ledger = room.deliveries;
  if (!reply?.deliveryId || reply.author.kind !== "member" || !ledger) return null;
  const index = ledger.findIndex((item) => item.id === reply.deliveryId);
  const current = ledger[index];
  if (!current || current.status !== "completed" || current.memberId !== reply.author.memberId ||
      current.agentId !== reply.author.agentId || current.replyMessageId !== reply.id) return null;

  const seen = new Set<string>();
  const legacy = new Set<string>();
  for (let i = 0; i <= index; i++) {
    const item = ledger[i];
    if (item.agentId !== current.agentId || item.memberId !== current.memberId) continue;
    for (const id of item.legacyMessageIds ?? []) {
      legacy.add(id);
      seen.add(id);
    }
    if (i === index || item.status !== "completed") continue;
    for (const id of item.messageIds) seen.add(id);
    if (item.replyMessageId) seen.add(item.replyMessageId);
  }
  const previousIds = room.messages.filter((m) => seen.has(m.id)).map((m) => m.id);
  return {
    prompt: current.prompt,
    messageIds: current.messageIds,
    previousIds,
    legacyCount: previousIds.filter((id) => legacy.has(id)).length,
  };
}

/** Keep the storage-only request ledger, profile configuration and read cursors
 * off the wire. Only getReplyContext returns a specific request on demand. */
export function publicRoom(room: RoomSnapshot): RoomSnapshot {
  const { deliveries, ...rest } = room;
  return {
    ...rest,
    members: room.members.map(({ options, systemPrompt, ...member }) => ({
      ...member, seenMessageIds: [],
    })),
  };
}

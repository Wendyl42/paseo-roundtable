import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const roomPanelParamsSchema = z.object({
  roomId: z.string().optional(),
});

export type RoomPanelParams = z.infer<typeof roomPanelParamsSchema>;

export const profileSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  notes: z.string().optional(),
});

export type ProfileSummary = z.infer<typeof profileSummarySchema>;

export const roomMemberStatusSchema = z.enum(["idle", "running", "error", "permission", "timeout"]);
export type RoomMemberStatus = z.infer<typeof roomMemberStatusSchema>;

export const roomMemberSchema = z.object({
  id: z.string(),
  profileId: z.string(),
  name: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  systemPrompt: z.string().optional(),
  agentId: z.string().nullable(),
  active: z.boolean(),
  status: roomMemberStatusSchema,
  lastError: z.string().nullable(),
  seenMessageIds: z.array(z.string()),
  lastCapturedSeq: z.number(),
});

export type RoomMember = z.infer<typeof roomMemberSchema>;

export const roomMessageAuthorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    label: z.string(),
  }),
  z.object({
    kind: z.literal("member"),
    memberId: z.string(),
    profileId: z.string(),
    name: z.string(),
    provider: z.string(),
    model: z.string().optional(),
    agentId: z.string(),
  }),
  z.object({
    kind: z.literal("system"),
    label: z.string(),
  }),
]);

export type RoomMessageAuthor = z.infer<typeof roomMessageAuthorSchema>;

export const roomMessageSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  author: roomMessageAuthorSchema,
  text: z.string(),
  turnId: z.string().nullable().optional(),
  deliveryId: z.string().optional(),
});

export type RoomMessage = z.infer<typeof roomMessageSchema>;

// One record for each member invocation. Never include this ledger in a room broadcast.
export const roomDeliverySchema = z.object({
  id: z.string(),
  memberId: z.string(),
  agentId: z.string().nullable(),
  turnId: z.string().nullable(),
  messageIds: z.array(z.string()),
  prompt: z.string(),
  status: z.enum(["queued", "running", "completed", "failed", "canceled", "permission", "timeout"]),
  createdAt: z.string(),
  error: z.string().optional(),
  replyMessageId: z.string().optional(),
  throughIndex: z.number().int().optional(),
  legacyMessageIds: z.array(z.string()).optional(),
});

export type RoomDelivery = z.infer<typeof roomDeliverySchema>;

export const roomSnapshotSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  autoTitle: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  members: z.array(roomMemberSchema),
  messages: z.array(roomMessageSchema),
  deliveries: z.array(roomDeliverySchema).optional(),
  revision: z.number().int().nonnegative().optional(),
});

export type RoomSnapshot = z.infer<typeof roomSnapshotSchema>;

export const roomSummarySchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  memberNames: z.array(z.string()),
  runningCount: z.number(),
  messageCount: z.number(),
  preview: z.string().optional(),
});

export type RoomSummary = z.infer<typeof roomSummarySchema>;

export const listProfilesRpc = defineRpc({
  name: "roundtable.profiles.list",
  input: z.object({}),
  output: z.object({
    profiles: z.array(profileSummarySchema),
  }),
});

export const listRoomsRpc = defineRpc({
  name: "roundtable.rooms.list",
  input: z.object({
    workspaceId: z.string(),
  }),
  output: z.object({
    rooms: z.array(roomSummarySchema),
  }),
});

export const getRoomRpc = defineRpc({
  name: "roundtable.rooms.get",
  input: z.object({
    roomId: z.string(),
  }),
  output: z.object({
    room: roomSnapshotSchema.nullable(),
  }),
});

export const replyContextSchema = z.object({
  prompt: z.string(),
  messageIds: z.array(z.string()),
  previousIds: z.array(z.string()),
  legacyCount: z.number(),
});

export type ReplyContext = z.infer<typeof replyContextSchema>;

export const getReplyContextRpc = defineRpc({
  name: "roundtable.messages.context",
  input: z.object({ roomId: z.string(), messageId: z.string() }),
  output: z.object({ context: replyContextSchema.nullable() }),
});

export const retryMemberRpc = defineRpc({
  name: "roundtable.members.retry",
  input: z.object({ roomId: z.string(), memberId: z.string() }),
  output: z.object({ room: roomSnapshotSchema }),
});

export const createRoomRpc = defineRpc({
  name: "roundtable.rooms.create",
  input: z.object({
    workspaceId: z.string(),
    title: z.string().optional(),
    profileIds: z.array(z.string()).min(1),
    initialMessage: z.string().optional(),
  }),
  output: z.object({
    room: roomSnapshotSchema,
  }),
});

export const renameRoomRpc = defineRpc({
  name: "roundtable.rooms.rename",
  input: z.object({
    roomId: z.string(),
    title: z.string().trim().min(1),
  }),
  output: z.object({
    room: roomSnapshotSchema,
  }),
});

export const deleteRoomRpc = defineRpc({
  name: "roundtable.rooms.delete",
  input: z.object({
    roomId: z.string(),
    archiveAgents: z.boolean().optional(),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const addMembersRpc = defineRpc({
  name: "roundtable.members.add",
  input: z.object({
    roomId: z.string(),
    profileIds: z.array(z.string()).min(1),
  }),
  output: z.object({
    room: roomSnapshotSchema,
  }),
});

export const toggleMemberRpc = defineRpc({
  name: "roundtable.members.toggle",
  input: z.object({
    roomId: z.string(),
    memberId: z.string(),
    active: z.boolean(),
  }),
  output: z.object({
    room: roomSnapshotSchema,
  }),
});

export const removeMemberRpc = defineRpc({
  name: "roundtable.members.remove",
  input: z.object({
    roomId: z.string(),
    memberId: z.string(),
    archiveAgent: z.boolean().optional(),
    expectedAgentId: z.string().nullable().optional(),
  }),
  output: z.object({
    room: roomSnapshotSchema,
    archiveWarning: z.string().optional(),
  }),
});

export const sendRoomMessageRpc = defineRpc({
  name: "roundtable.messages.send",
  input: z.object({
    roomId: z.string(),
    text: z.string().min(1),
    targetMemberIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    room: roomSnapshotSchema,
  }),
});

export const advanceRoundRpc = defineRpc({
  name: "roundtable.rounds.advance",
  input: z.object({
    roomId: z.string(),
    targetMemberIds: z.array(z.string()).optional(),
  }),
  output: z.object({
    room: roomSnapshotSchema,
    dispatchedCount: z.number(),
  }),
});

export const exportRoomMarkdownRpc = defineRpc({
  name: "roundtable.rooms.export_markdown",
  input: z.object({
    roomId: z.string(),
    saveToVault: z.boolean().optional(),
  }),
  output: z.object({
    markdown: z.string(),
    savedPath: z.string().nullable(),
  }),
});

export const roomEventsSubscription = defineSubscription({
  name: "roundtable.events",
  input: z.object({
    workspaceId: z.string().optional(),
    roomId: z.string().optional(),
  }),
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("room.updated"),
      room: roomSnapshotSchema,
    }),
    z.object({
      type: z.literal("room.deleted"),
      roomId: z.string(),
      workspaceId: z.string(),
    }),
  ]),
});

export type RoomEvent = z.infer<typeof roomEventsSubscription.event>;

export const roomListSubscription = defineSubscription({
  name: "roundtable.rooms.changed",
  input: z.object({ workspaceId: z.string() }),
  event: z.object({ roomId: z.string() }),
});

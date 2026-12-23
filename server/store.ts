import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  type RoomEvent, type RoomMember, type RoomMessage, type RoomSnapshot, type RoomSummary,
  roomDeliverySchema, roomMessageSchema, roomSnapshotSchema,
} from "../shared/contracts";
import type { RoomDatabase } from "./storage";
import { openRoomDatabase } from "./sqlite-migration";
import { publicRoom } from "./reply-context";

type EventListener = (event: RoomEvent) => void;
type MessageInput = Omit<RoomMessage, "id" | "createdAt"> & { id?: string; createdAt?: string };
const CACHE_LIMIT = 8;

// The scheduler appends messages and transitions outstanding deliveries. Share
// immutable history between drafts instead of copying and encoding every prompt.
function draftOf(room: RoomSnapshot): RoomSnapshot {
  const { members, messages, deliveries, ...rest } = room;
  return {
    ...rest,
    members: structuredClone(members),
    messages: messages.slice(),
    ...(deliveries && { deliveries: deliveries.map(d => Object.isFrozen(d) ? d : structuredClone(d)) }),
  };
}

function validate(draft: RoomSnapshot, previous?: RoomSnapshot): RoomSnapshot {
  const { deliveries, messages, ...fields } = draft;
  const room = roomSnapshotSchema.parse({ ...fields, messages: [] });
  for (const member of room.members) {
    if (member.options) member.options = JSON.parse(JSON.stringify(member.options));
  }
  room.messages = messages.map((m, i) => m === previous?.messages[i] ? m : roomMessageSchema.parse(m));
  if (deliveries) {
    room.deliveries = deliveries.map((d, i) =>
      d === previous?.deliveries?.[i] ? d : roomDeliverySchema.parse(d));
  }
  return room;
}

export class RoundtableStore {
  // The constructor still accepts the old rooms.json path. Its parent owns
  // the database, marker and optional v1/v2 sources.
  private readonly legacy: string;
  private database?: RoomDatabase;
  private readonly cache = new Map<string, RoomSnapshot>();
  private readonly listeners = new Set<EventListener>();
  private closed = false;
  private tail = Promise.resolve();

  constructor(customFilePath?: string) {
    const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
    this.legacy = customFilePath ?? path.join(home, "plugin-data", "paseo-roundtable", "rooms.json");
  }

  private run<T>(action: (db: RoomDatabase) => T): Promise<T> {
    if (this.closed) return Promise.reject(new Error("群聊存储已关闭"));
    const result = this.tail.then(async () => {
      this.database ??= await openRoomDatabase(this.legacy);
      return action(this.database);
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  ensureLoaded(): Promise<void> {
    return this.run(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    this.listeners.clear();
    this.cache.clear();
    this.database?.close();
    this.database = undefined;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: RoomEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[paseo-roundtable] Event listener error:", error);
      }
    }
  }

  private remember(room: RoomSnapshot) {
    for (const m of room.messages) {
      if (Object.isFrozen(m)) continue;
      Object.freeze(m.author);
      Object.freeze(m);
    }
    for (const d of room.deliveries ?? []) {
      if (Object.isFrozen(d) || d.status === "queued" || d.status === "running" || d.status === "permission") continue;
      Object.freeze(d.messageIds);
      if (d.legacyMessageIds) Object.freeze(d.legacyMessageIds);
      Object.freeze(d);
    }
    this.cache.delete(room.id);
    this.cache.set(room.id, room);
    if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
  }

  private lookup(db: RoomDatabase, id: string) {
    const room = db.read(id, this.cache.get(id));
    if (room) this.remember(room);
    else this.cache.delete(id);
    return room;
  }

  private publish(room: RoomSnapshot) {
    this.remember(room);
    if (this.listeners.size) this.emit({ type: "room.updated", room: structuredClone(publicRoom(room)) });
    return structuredClone(room);
  }

  listRooms(workspaceId: string): Promise<RoomSummary[]> {
    return this.run(db => db.listRooms(workspaceId));
  }

  listInterruptedRoomIds(): Promise<string[]> {
    return this.run(db => db.listInterruptedRoomIds());
  }

  getRoom(roomId: string): Promise<RoomSnapshot | null> {
    return this.run(db => structuredClone(db.transaction(false, () => this.lookup(db, roomId))));
  }

  findByAgentId(agentId: string): Promise<{ room: RoomSnapshot; member: RoomMember } | null> {
    return this.run(db => structuredClone(db.transaction(false, () => {
      const entry = db.binding(agentId);
      if (!entry) return null;
      const room = this.lookup(db, entry.roomId);
      const member = room?.members.find(m => m.id === entry.memberId && m.agentId === agentId);
      return room && member ? { room, member } : null;
    })));
  }

  createRoom(input: {
    workspaceId: string;
    title?: string;
    members: Omit<
      RoomMember,
      "id" | "agentId" | "active" | "status" | "lastError" | "seenMessageIds" | "lastCapturedSeq"
    >[];
  }): Promise<RoomSnapshot> {
    const now = new Date().toISOString();
    const trimmedTitle = input.title?.trim() ?? "";
    const room: RoomSnapshot = {
      id: `room_${crypto.randomUUID()}`,
      revision: 1,
      workspaceId: input.workspaceId,
      title: trimmedTitle || "新闲聊",
      autoTitle: trimmedTitle.length === 0,
      createdAt: now,
      updatedAt: now,
      members: input.members.map((member) => ({
        ...member,
        id: `mem_${crypto.randomUUID()}`,
        agentId: null,
        active: true,
        status: "idle",
        lastError: null,
        seenMessageIds: [],
        lastCapturedSeq: 0,
      })),
      messages: [],
    };
    return this.run(db => {
      const next = validate(room);
      db.transaction(true, () => db.write(next));
      return this.publish(next);
    });
  }

  mutateRoom(
    roomId: string,
    mutator: (room: RoomSnapshot) => void | boolean,
  ): Promise<RoomSnapshot> {
    return this.run(db => {
      let changed = false;
      const result = db.transaction(true, () => {
        const current = this.lookup(db, roomId);
        if (!current) throw new Error(`找不到群聊房间 (${roomId})`);
        const draft = draftOf(current);
        if (mutator(draft) === false) return current;
        if (draft.id !== roomId) throw new Error("不能修改群聊 ID");
        draft.updatedAt = new Date().toISOString();
        draft.revision = (current.revision ?? 0) + 1;
        const next = validate(draft, current);
        db.write(next, current);
        changed = true;
        return next;
      });
      return changed ? this.publish(result) : structuredClone(result);
    });
  }

  async appendMessage(
    roomId: string,
    message: MessageInput,
    onAppended?: (room: RoomSnapshot, created: RoomMessage) => void,
  ): Promise<{ room: RoomSnapshot; message: RoomMessage }> {
    let created!: RoomMessage;
    const room = await this.mutateRoom(roomId, (draft) => {
      created = appendRoomMessage(draft, message);
      onAppended?.(draft, created);
    });
    return { room, message: created };
  }

  deleteRoom(roomId: string): Promise<RoomSnapshot | null> {
    return this.run(db => {
      const room = db.transaction(true, () => {
        const current = this.lookup(db, roomId);
        if (current) db.delete(roomId);
        return current;
      });
      if (!room) return null;
      this.cache.delete(roomId);
      this.emit({ type: "room.deleted", roomId, workspaceId: room.workspaceId });
      return structuredClone(room);
    });
  }
}

export function appendRoomMessage(room: RoomSnapshot, message: MessageInput): RoomMessage {
  const created: RoomMessage = {
    ...message,
    id: message.id ?? `msg_${crypto.randomUUID()}`,
    createdAt: message.createdAt ?? new Date().toISOString(),
    turnId: message.turnId ?? null,
  };
  room.messages.push(created);
  if (room.autoTitle && message.author.kind === "user") {
    const derived = deriveTitleFromText(message.text);
    if (derived) {
      room.title = derived;
      room.autoTitle = false;
    }
  }
  return created;
}

function deriveTitleFromText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  const cleaned = firstLine.replace(/^[#>*\-\s]+/, "").trim();
  if (!cleaned) return "";
  return cleaned.length > 22 ? `${cleaned.slice(0, 22)}…` : cleaned;
}

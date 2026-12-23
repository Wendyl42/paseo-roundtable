import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  roomSnapshotSchema, roomSummarySchema,
  type RoomMember, type RoomSnapshot, type RoomSummary,
} from "../shared/contracts";

// One JSON record per entity keeps provider-specific and optional fields lossless
// (including null vs absent). Indexed fields are derived by SQLite. No room row
// contains its messages, member read sets or prompts.
export const SCHEMA = `
  CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    metadata TEXT NOT NULL CHECK(json_valid(metadata) AND json_extract(metadata,'$.id') IS id),
    workspace_id TEXT AS (json_extract(metadata,'$.workspaceId')) NOT NULL,
    title TEXT AS (json_extract(metadata,'$.title')) NOT NULL,
    updated_at TEXT AS (json_extract(metadata,'$.updatedAt')) NOT NULL,
    revision INTEGER AS (coalesce(json_extract(metadata,'$.revision'), 0)),
    has_ledger INTEGER NOT NULL,
    message_count INTEGER NOT NULL,
    preview TEXT NOT NULL
  ) STRICT;
  CREATE INDEX rooms_recent ON rooms(workspace_id, updated_at DESC);
  CREATE TABLE members (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data) AND json_extract(data,'$.id') IS id),
    agent_id TEXT AS (json_extract(data,'$.agentId')) UNIQUE,
    name TEXT AS (json_extract(data,'$.name')) NOT NULL,
    status TEXT AS (json_extract(data,'$.status')) NOT NULL,
    PRIMARY KEY (room_id, id)
  ) STRICT;
  CREATE INDEX members_pending ON members(room_id) WHERE status IN ('running','permission');
  CREATE TABLE messages (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data)),
    id TEXT AS (json_extract(data,'$.id')) NOT NULL,
    text TEXT AS (json_extract(data,'$.text')) NOT NULL,
    created_at TEXT AS (json_extract(data,'$.createdAt')) NOT NULL,
    delivery_id TEXT AS (json_extract(data,'$.deliveryId')),
    PRIMARY KEY (room_id, position),
    UNIQUE (room_id, id)
  ) STRICT;
  CREATE TABLE member_seen (
    room_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (room_id, member_id, position),
    UNIQUE (room_id, member_id, message_id),
    FOREIGN KEY (room_id, member_id) REFERENCES members(room_id, id) ON DELETE CASCADE,
    FOREIGN KEY (room_id, message_id) REFERENCES messages(room_id, id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX seen_message ON member_seen(room_id, message_id);
  -- History survives unlinking a member. Only room deletion cascades to deliveries.
  CREATE TABLE deliveries (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    data TEXT NOT NULL CHECK(json_valid(data)),
    id TEXT AS (json_extract(data,'$.id')) NOT NULL,
    member_id TEXT AS (json_extract(data,'$.memberId')) NOT NULL,
    agent_id TEXT AS (json_extract(data,'$.agentId')),
    turn_id TEXT AS (json_extract(data,'$.turnId')),
    status TEXT AS (json_extract(data,'$.status')) NOT NULL,
    PRIMARY KEY (room_id, position),
    UNIQUE (room_id, id)
  ) STRICT;
  CREATE INDEX deliveries_pending ON deliveries(room_id)
    WHERE status IN ('queued','running','permission');
`;

export class RoomDatabase {
  private readonly prepared = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {}

  // All statements use fixed SQL; user-provided values are always bound.
  private sql(query: string) {
    let statement = this.prepared.get(query);
    if (!statement) {
      statement = this.db.prepare(query);
      this.prepared.set(query, statement);
    }
    return statement;
  }

  close() {
    this.prepared.clear();
    this.db.close();
  }

  // Synchronous critical sections only. No SDK requests or file I/O in a live transaction.
  transaction<T>(write: boolean, operation: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listRooms(workspaceId: string): RoomSummary[] {
    return this.sql(`
      SELECT metadata, preview, message_count,
        (SELECT json_group_array(name ORDER BY position) FROM members WHERE room_id = r.id) AS names,
        (SELECT count(*) FROM members WHERE room_id = r.id AND status = 'running') AS running
      FROM rooms r WHERE workspace_id = ? ORDER BY updated_at DESC
    `).all(workspaceId).map(row => roomSummarySchema.parse({
      ...JSON.parse(String(row.metadata)),
      preview: row.preview,
      memberNames: JSON.parse(String(row.names)),
      messageCount: row.message_count,
      runningCount: row.running,
    }));
  }

  listInterruptedRoomIds(): string[] {
    return this.sql(`
      SELECT room_id FROM members WHERE status IN ('running','permission')
      UNION SELECT room_id FROM deliveries WHERE status IN ('queued','running','permission')
    `).all().map(row => String(row.room_id));
  }

  binding(agentId: string) {
    const row = this.sql("SELECT room_id, id FROM members WHERE agent_id = ?").get(agentId);
    return row && { roomId: String(row.room_id), memberId: String(row.id) };
  }

  read(id: string, cached?: RoomSnapshot): RoomSnapshot | null {
    const row = this.sql("SELECT metadata, revision, has_ledger, message_count FROM rooms WHERE id = ?").get(id);
    if (!row) return null;
    if (cached && (cached.revision ?? 0) === row.revision) return cached;

    const members = this.sql("SELECT data FROM members WHERE room_id = ? ORDER BY position")
      .all(id).map(({ data }) => ({ ...JSON.parse(String(data)), seenMessageIds: [] as string[] }));
    const byId = new Map<string, RoomMember>(members.map(m => [m.id, m]));
    for (const seen of this.sql(`
      SELECT member_id, message_id FROM member_seen WHERE room_id = ? ORDER BY member_id, position
    `).iterate(id)) {
      byId.get(String(seen.member_id))!.seenMessageIds.push(String(seen.message_id));
    }
    const messages = this.sql("SELECT data FROM messages WHERE room_id = ? ORDER BY position")
      .all(id).map(({ data }) => JSON.parse(String(data)));
    if (messages.length !== row.message_count) throw new Error("房间消息数量校验失败");
    const deliveries = row.has_ledger
      ? this.sql("SELECT data FROM deliveries WHERE room_id = ? ORDER BY position")
        .all(id).map(({ data }) => JSON.parse(String(data)))
      : undefined;
    return roomSnapshotSchema.parse({
      ...JSON.parse(String(row.metadata)), members, messages,
      ...(deliveries ? { deliveries } : {}),
    });
  }

  // The caller holds the write transaction. Message order and finished
  // deliveries are stable; adding one reply never rewrites older replies.
  write(room: RoomSnapshot, before?: RoomSnapshot) {
    const { messages, members, deliveries, ...metadata } = room;
    const id = room.id;
    const preview = (messages.at(-1)?.text.trim().replace(/\s+/gu, " ") ?? "")
      .slice(0, 80).replace(/[\uD800-\uDBFF]$/, "").replaceAll("\0", " ");
    const fields = [JSON.stringify(metadata), deliveries ? 1 : 0, messages.length, preview, id] as const;
    if (!before) {
      this.sql(`INSERT INTO rooms(metadata,has_ledger,message_count,preview,id) VALUES (?,?,?,?,?)`)
        .run(...fields);
    } else {
      this.sql(`UPDATE rooms SET metadata=?, has_ledger=?, message_count=?, preview=? WHERE id=?`)
        .run(...fields);
    }

    const oldMessages = before?.messages ?? [];
    for (let i = 0; i < oldMessages.length; i++) {
      if (messages[i] !== oldMessages[i]) throw new Error("历史消息只允许追加");
    }
    for (let i = oldMessages.length; i < messages.length; i++) {
      this.sql("INSERT INTO messages(room_id,position,data) VALUES (?,?,?)")
        .run(id, i, JSON.stringify(messages[i]));
    }

    const previous = new Map(before?.members.map((m, position) => [m.id, { m, position }]));
    const retained = new Set(members.map(m => m.id));
    for (const memberId of previous.keys()) {
      if (!retained.has(memberId)) this.sql("DELETE FROM members WHERE room_id=? AND id=?").run(id, memberId);
    }
    members.forEach(({ seenMessageIds, ...info }, position) => {
      const old = previous.get(info.id);
      const { seenMessageIds: seen, ...prior } = old?.m ?? { seenMessageIds: [] };
      if (old?.position !== position || !isDeepStrictEqual(info, prior)) {
        this.sql(`INSERT INTO members(room_id,position,id,data) VALUES (?,?,?,?)
          ON CONFLICT(room_id,id) DO UPDATE SET position=excluded.position,data=excluded.data`)
          .run(id, position, info.id, JSON.stringify(info));
      }
      let prefix = 0;
      while (prefix < seen.length && seen[prefix] === seenMessageIds[prefix]) prefix++;
      if (prefix < seen.length) {
        this.sql("DELETE FROM member_seen WHERE room_id=? AND member_id=? AND position>=?")
          .run(id, info.id, prefix);
      }
      for (let i = prefix; i < seenMessageIds.length; i++) {
        this.sql("INSERT INTO member_seen(room_id,member_id,position,message_id) VALUES (?,?,?,?)")
          .run(id, info.id, i, seenMessageIds[i]);
      }
    });

    const oldLedger = before?.deliveries ?? [];
    if ((deliveries?.length ?? 0) < oldLedger.length) throw new Error("不能丢弃投递记录");
    deliveries?.forEach((delivery, position) => {
      const prior = oldLedger[position];
      if (prior && prior.id !== delivery.id) throw new Error("不能更改投递记录的顺序");
      if (delivery === prior || isDeepStrictEqual(delivery, prior)) return;
      this.sql(`INSERT INTO deliveries(room_id,position,data) VALUES (?,?,?)
        ON CONFLICT(room_id,position) DO UPDATE SET data=excluded.data`)
        .run(id, position, JSON.stringify(delivery));
    });
  }

  delete(id: string) {
    this.sql("DELETE FROM rooms WHERE id = ?").run(id);
  }
}

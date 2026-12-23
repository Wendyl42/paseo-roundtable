import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { roomSnapshotSchema, type RoomSnapshot } from "../shared/contracts";
import { RoomDatabase, SCHEMA } from "./storage";

const APP_ID = 0x5254424c; // RTBL
const VERSION = 1;
const roomId = /^[A-Za-z0-9_-]{1,200}$/;

async function exists(file: string, directory = false): Promise<boolean> {
  try {
    const stat = await fs.lstat(file);
    if (directory ? stat.isDirectory() : stat.isFile()) return true;
    throw new Error(`存储路径类型异常 (${file})`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function validateRoom(value: unknown): RoomSnapshot {
  const result = roomSnapshotSchema.safeParse(value);
  if (!result.success || !roomId.test(result.data.id) || !isDeepStrictEqual(value, result.data)) {
    throw new Error("旧房间格式不兼容，已停止导入并保留原始文件");
  }
  return result.data;
}

// Both generations stay untouched. Never load rooms.json.bak (it may include
// rooms intentionally deleted after the first upgrade).
async function* legacyRooms(legacy: string) {
  const root = path.dirname(legacy);
  const aggregate = new Map<string, RoomSnapshot>();
  if (await exists(legacy)) {
    const data = JSON.parse(await fs.readFile(legacy, "utf8"));
    const list = z.object({ version: z.literal(1), rooms: z.array(z.unknown()) }).parse(data);
    for (const value of list.rooms) {
      const room = validateRoom(value);
      if (aggregate.has(room.id)) throw new Error("旧存档包含重复房间");
      aggregate.set(room.id, room);
    }
  }

  const folder = path.join(root, "rooms");
  const names = await exists(folder, true) ? await fs.readdir(folder) : [];
  const files = new Set(names.filter(name => name.endsWith(".json")));
  const indexPath = path.join(root, "index.json");
  if (await exists(indexPath)) {
    // Treat v2 summaries only as a missing-file check. The bodies are authoritative.
    const index = await fs.readFile(indexPath, "utf8");
    let parsed: unknown;
    try { parsed = JSON.parse(index); } catch { /* reconstruct from bodies */ }
    const summaries = z.object({
      version: z.literal(2),
      rooms: z.array(z.object({ summary: z.object({ id: z.string() }) })),
    }).safeParse(parsed);
    if (!summaries.success && !files.size) throw new Error("旧索引损坏且缺少房间文件");
    if (summaries.success) {
      for (const { summary } of summaries.data.rooms) {
        if (!files.has(summary.id + ".json")) throw new Error("旧索引中有缺失的房间文件，请检查数据目录");
      }
    }
  }
  for (const name of files) {
    const file = path.join(folder, name);
    if (!await exists(file)) throw new Error("迁移期间房间文件丢失");
    const room = validateRoom(JSON.parse(await fs.readFile(file, "utf8")));
    if (room.id + ".json" !== name) throw new Error("房间文件名与记录 ID 不一致");
    const duplicate = aggregate.get(room.id);
    if (duplicate && !isDeepStrictEqual(duplicate, room)) throw new Error("两版存档中的同名房间内容不一致");
    aggregate.delete(room.id);
    yield room;
  }
  yield* aggregate.values();
}

function version(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  const app = db.prepare("PRAGMA application_id").get();
  if (row?.user_version === VERSION && app?.application_id === APP_ID) return VERSION;
  if (row?.user_version === 0 && app?.application_id === 0 &&
      !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return 0;
  throw new Error("数据库类型或版本不受支持，已停止写入");
}

async function initialize(db: DatabaseSync, store: RoomDatabase, legacy: string) {
  // The connection isn't published until the entire import commits. Any failure
  // leaves an empty, version-0 database and the original sources for a safe retry.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version(db) === 0) {
      db.exec(SCHEMA);
      const ids = new Set<string>();
      for await (const room of legacyRooms(legacy)) {
        const key = room.id.toLowerCase();
        if (ids.has(key)) throw new Error("房间 ID 重复");
        ids.add(key);
        store.write(room);
        if (!isDeepStrictEqual(store.read(room.id), room)) throw new Error("迁移回读校验失败");
      }
      if (db.prepare("PRAGMA foreign_key_check").get() ||
          db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
        throw new Error("迁移后数据库完整性校验失败");
      }
      db.exec(`PRAGMA application_id=${APP_ID}; PRAGMA user_version=${VERSION}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export async function openRoomDatabase(legacy: string): Promise<RoomDatabase> {
  const dir = path.dirname(legacy);
  const filename = path.join(dir, "roundtable.sqlite3");
  const marker = filename + ".ready";
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const migrated = await exists(marker);
  if (!await exists(filename)) {
    if (migrated) throw new Error("已完成迁移的 SQLite 数据库缺失。请恢复备份，避免重新导入过时的 JSON。");
    // SQLite uses the database permissions for its WAL and shared memory files.
    await (await fs.open(filename, "wx", 0o600)).close();
  }
  const db = new DatabaseSync(filename, { enableForeignKeyConstraints: true, timeout: 300 });
  try {
    const installed = version(db);
    if (!installed && migrated) throw new Error("已迁移的 SQLite 数据库为空，已停止写入");
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") {
      throw new Error("无法启用群聊 SQLite WAL 日志");
    }
    db.exec("PRAGMA synchronous=FULL");
    const store = new RoomDatabase(db);
    if (!installed) await initialize(db, store, legacy);
    // Also guard against a lost or truncated database, independently of user_version.
    if (!migrated) {
      await fs.writeFile(marker, "Roundtable SQLite v1\n", { flag: "wx", mode: 0o600, flush: true })
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    }
    return store;
  } catch (error) {
    db.close();
    throw error;
  }
}

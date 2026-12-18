import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { RelayBody, RelayBucket, RelayMultipart, RelayObject, UploadedPart } from "../types";
import { PART_SIZE } from "../lib/validation";

const encryptedPart = PART_SIZE + 16;

interface Stored {
  size: number;
  value: string | null;
  upload_id: string | null;
  metadata: string;
}

function describe(row: Stored): RelayObject {
  return { size: row.size, customMetadata: JSON.parse(row.metadata) };
}

// A single local process owns this database. Never concatenate a whole upload.
// Publishing only switches a pointer to immutable, individually readable parts.
export class SqliteBucket implements RelayBucket {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY, key TEXT NOT NULL, metadata TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parts (
        upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
        part INTEGER NOT NULL, etag TEXT NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY (upload_id, part)
      );
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY, value TEXT, upload_id TEXT UNIQUE REFERENCES uploads(id),
        size INTEGER NOT NULL, metadata TEXT NOT NULL, uploaded INTEGER NOT NULL,
        CHECK ((value IS NULL) <> (upload_id IS NULL))
      );
      CREATE TRIGGER IF NOT EXISTS remove_published_parts AFTER DELETE ON objects
        WHEN OLD.upload_id IS NOT NULL BEGIN
          DELETE FROM uploads WHERE id=OLD.upload_id;
        END;
    `);
  }

  close(): void { this.db.close(); }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // Covers a crash after creating a multipart session but before its task was saved.
  // The maximum lifetime of a live upload is 30 days.
  sweepUnpublished(): void {
    this.db.prepare(`DELETE FROM uploads WHERE id IN (
      SELECT id FROM uploads WHERE created < ? AND NOT EXISTS (
        SELECT 1 FROM objects WHERE upload_id=uploads.id
      ) LIMIT 8)`).run(Date.now() - 31 * 86400000);
  }

  private find(key: string): Stored | undefined {
    return this.db.prepare("SELECT value,upload_id,size,metadata FROM objects WHERE key=?")
      .get(key) as unknown as Stored | undefined;
  }

  async head(key: string): Promise<RelayObject | null> {
    const row = this.find(key);
    return row ? describe(row) : null;
  }

  async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<RelayBody | null> {
    const row = this.find(key);
    if (!row) return null;
    let bytes: Uint8Array;
    if (row.value !== null) {
      bytes = new TextEncoder().encode(row.value);
    } else {
      // The v1 download route reads exactly one authenticated chunk per request.
      const range = options?.range;
      if (!range || !Number.isSafeInteger(range.offset) || range.offset < 0 ||
          range.offset % encryptedPart !== 0 || range.length !== Math.min(encryptedPart, row.size - range.offset) ||
          range.length < 16 || !row.upload_id) throw new Error("Invalid encrypted part range");
      const part = this.db.prepare("SELECT data FROM parts WHERE upload_id=? AND part=?")
        .get(row.upload_id, 1 + range.offset / encryptedPart);
      if (!(part?.data instanceof Uint8Array) || part.data.byteLength !== range.length)
        throw new Error("Missing or incomplete encrypted part");
      bytes = part.data;
    }
    return {
      ...describe(row),
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      async json<T>(): Promise<T> {
        if (row.value === null) throw new Error("Not a JSON object");
        return JSON.parse(row.value) as T;
      },
    };
  }

  async put(key: string, value: string, options?: Parameters<RelayBucket["put"]>[2]) {
    const conditional = options?.onlyIf?.etagDoesNotMatch === "*";
    const conflict = conditional ? "DO NOTHING" : `DO UPDATE SET value=excluded.value,
      size=excluded.size, uploaded=excluded.uploaded WHERE objects.upload_id IS NULL`;
    const result = this.db.prepare(`INSERT INTO objects(key,value,size,metadata,uploaded)
      VALUES(?,?,?,'{}',?) ON CONFLICT(key) ${conflict}`)
      .run(key, value, Buffer.byteLength(value), Date.now());
    if (!result.changes) {
      if (conditional) return null;
      throw new Error("Cannot replace published file with metadata");
    }
  }

  async delete(key: string): Promise<void> {
    this.db.prepare("DELETE FROM objects WHERE key=?").run(key);
  }

  async list({prefix, limit, cursor}: Parameters<RelayBucket["list"]>[0]) {
    // All storage keys use the ASCII routing alphabet, independent of original file names.
    const rows = this.db.prepare(`SELECT key,uploaded FROM objects
      WHERE key>=? AND key<? AND key>? ORDER BY key LIMIT ?`)
      .all(prefix, prefix + "\uffff", cursor ?? "", limit + 1);
    const truncated = rows.length > limit;
    const objects = rows.slice(0, limit).map(r => ({ key: String(r.key), uploaded: new Date(Number(r.uploaded)) }));
    return { objects, truncated, cursor: truncated ? objects.at(-1)?.key : undefined };
  }

  async createMultipartUpload(key: string, options: Parameters<RelayBucket["createMultipartUpload"]>[1]) {
    const uploadId = randomUUID();
    this.db.prepare("INSERT INTO uploads(id,key,metadata,created) VALUES(?,?,?,?)")
      .run(uploadId, key, JSON.stringify(options.customMetadata), Date.now());
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): RelayMultipart {
    const active = () => {
      const upload = this.db.prepare(`SELECT metadata FROM uploads WHERE id=? AND key=?
        AND NOT EXISTS (SELECT 1 FROM objects WHERE upload_id=?)`).get(uploadId, key, uploadId);
      if (!upload) throw new Error("Upload unavailable");
      return String(upload.metadata);
    };
    return {
      uploadId,
      uploadPart: async (partNumber, body) => {
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > encryptedPart) throw new Error("Part too large");
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
        if (size < 16) throw new Error("Truncated part");
        const bytes = Buffer.concat(chunks);
        const etag = createHash("sha256").update(bytes).digest("hex");
        return this.transaction(() => {
          active();
          this.db.prepare(`INSERT INTO parts(upload_id,part,etag,data) VALUES(?,?,?,?)
            ON CONFLICT(upload_id,part) DO UPDATE SET data=excluded.data,etag=excluded.etag`)
            .run(uploadId, partNumber, etag, bytes);
          return { partNumber, etag };
        });
      },
      complete: async (parts: UploadedPart[]) => this.transaction(() => {
        const metadata = active();
        const saved = this.db.prepare("SELECT part,etag,length(data) AS size FROM parts WHERE upload_id=? ORDER BY part")
          .all(uploadId);
        if (!parts.length || parts.length !== saved.length) throw new Error("Missing upload parts");
        let size = 0;
        for (const [i, row] of saved.entries()) {
          if (row.part !== i + 1 || row.part !== parts[i].partNumber || row.etag !== parts[i].etag ||
              (i < saved.length - 1 && row.size !== encryptedPart)) throw new Error("Invalid part list");
          size += Number(row.size);
        }
        this.db.prepare("INSERT INTO objects(key,upload_id,size,metadata,uploaded) VALUES(?,?,?,?,?)")
          .run(key, uploadId, size, metadata, Date.now());
        return { size, customMetadata: JSON.parse(metadata) };
      }),
      abort: async () => {
        this.db.prepare(`DELETE FROM uploads WHERE id=? AND key=?
          AND NOT EXISTS (SELECT 1 FROM objects WHERE upload_id=?)`).run(uploadId, key, uploadId);
      },
    };
  }
}

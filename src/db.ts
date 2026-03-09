import Database from "better-sqlite3";
import path from "path";

const DB_PATH = path.join(process.cwd(), "automail.db");

let db: Database.Database;

export function getDb(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    initSchema();
  }
  return db;
}

function initSchema(): void {
  const database = db;

  database.exec(`
    CREATE TABLE IF NOT EXISTS emails (
      id TEXT PRIMARY KEY,
      from_address TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL,
      processed INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT,
      message_id TEXT,
      in_reply_to TEXT,
      raw_headers TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_emails_processed
      ON emails(processed);

    CREATE INDEX IF NOT EXISTS idx_emails_received_at
      ON emails(received_at);

    CREATE INDEX IF NOT EXISTS idx_emails_thread_id
      ON emails(thread_id);

    CREATE TABLE IF NOT EXISTS digests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sent_at TEXT NOT NULL,
      thread_id TEXT,
      message_id TEXT,
      email_ids TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_digests_thread_id
      ON digests(thread_id);

    CREATE TABLE IF NOT EXISTS replied_messages (
      message_id TEXT PRIMARY KEY,
      replied_at TEXT NOT NULL
    );
  `);
}

export interface StoredEmail {
  id: string;
  from_address: string;
  subject: string;
  body: string;
  received_at: string;
  processed: number;
  thread_id: string | null;
  message_id: string | null;
  in_reply_to: string | null;
  raw_headers: string | null;
}

export function insertEmail(email: Omit<StoredEmail, "processed">): boolean {
  const database = getDb();
  const result = database
    .prepare(
      `INSERT OR IGNORE INTO emails (id, from_address, subject, body, received_at, processed, thread_id, message_id, in_reply_to, raw_headers)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    )
    .run(
      email.id,
      email.from_address,
      email.subject,
      email.body,
      email.received_at,
      email.thread_id ?? null,
      email.message_id ?? null,
      email.in_reply_to ?? null,
      email.raw_headers ?? null
    );
  return result.changes > 0;
}

export function getUnprocessedEmails(since: Date): StoredEmail[] {
  const database = getDb();
  return database
    .prepare(
      `SELECT * FROM emails
       WHERE processed = 0 AND received_at >= ?
       ORDER BY received_at ASC`
    )
    .all(since.toISOString()) as StoredEmail[];
}

const SQLITE_MAX_PARAMS = 900;

export function markEmailsProcessed(ids: string[]): void {
  if (ids.length === 0) return;
  const database = getDb();

  for (let i = 0; i < ids.length; i += SQLITE_MAX_PARAMS) {
    const batch = ids.slice(i, i + SQLITE_MAX_PARAMS);
    const placeholders = batch.map(() => "?").join(",");
    database
      .prepare(`UPDATE emails SET processed = 1 WHERE id IN (${placeholders})`)
      .run(...batch);
  }
}

export function saveDigest(digest: {
  sent_at: string;
  thread_id: string | null;
  message_id: string | null;
  email_ids: string[];
}): void {
  const database = getDb();
  database
    .prepare(
      `INSERT INTO digests (sent_at, thread_id, message_id, email_ids)
       VALUES (?, ?, ?, ?)`
    )
    .run(
      digest.sent_at,
      digest.thread_id ?? null,
      digest.message_id ?? null,
      JSON.stringify(digest.email_ids)
    );
}

export interface DigestRow {
  id: number;
  sent_at: string;
  thread_id: string | null;
  message_id: string | null;
  email_ids: string;
}

export function isDigestThread(threadId: string): DigestRow | null {
  const database = getDb();
  return (database
    .prepare("SELECT * FROM digests WHERE thread_id = ? LIMIT 1")
    .get(threadId) ?? null) as DigestRow | null;
}

export function isDigestMessage(messageId: string): DigestRow | null {
  const database = getDb();
  return (database
    .prepare("SELECT * FROM digests WHERE message_id = ? LIMIT 1")
    .get(messageId) ?? null) as DigestRow | null;
}

export function isMessageRepliedTo(messageId: string): boolean {
  const database = getDb();
  const row = database
    .prepare("SELECT 1 FROM replied_messages WHERE message_id = ?")
    .get(messageId);
  return !!row;
}

export function markMessageRepliedTo(messageId: string): void {
  const database = getDb();
  database
    .prepare("INSERT OR IGNORE INTO replied_messages (message_id, replied_at) VALUES (?, ?)")
    .run(messageId, new Date().toISOString());
}

export function getLastIngestedTimestamp(): string | null {
  const database = getDb();
  const row = database
    .prepare("SELECT MAX(received_at) as latest FROM emails")
    .get() as { latest: string | null } | undefined;
  return row?.latest ?? null;
}

export function searchEmails(keywords: string[], limit = 20): StoredEmail[] {
  const database = getDb();
  if (keywords.length === 0) return [];

  const conditions = keywords.map(() => "(subject LIKE ? OR body LIKE ?)").join(" OR ");
  const params: string[] = [];
  for (const kw of keywords) {
    const pattern = `%${kw}%`;
    params.push(pattern, pattern);
  }
  params.push(String(limit));

  return database
    .prepare(
      `SELECT * FROM emails
       WHERE ${conditions}
       ORDER BY received_at DESC
       LIMIT ?`
    )
    .all(...params) as StoredEmail[];
}

export function getAllEmails(limit = 50): StoredEmail[] {
  const database = getDb();
  return database
    .prepare("SELECT * FROM emails ORDER BY received_at DESC LIMIT ?")
    .all(limit) as StoredEmail[];
}

import { Database } from 'bun:sqlite';
import type { HookEvent, FilterOptions } from './types';

let db: Database;

export function initDatabase(): void {
  db = new Database('events.db');

  // Enable WAL mode for better concurrent performance
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');

  // Panakoes fork cleanup: the upstream theme-sharing system (themes,
  // theme_shares, theme_ratings) is not used here. Drop them defensively
  // so existing databases shed the dead tables on startup.
  db.exec('DROP TABLE IF EXISTS theme_ratings');
  db.exec('DROP TABLE IF EXISTS theme_shares');
  db.exec('DROP TABLE IF EXISTS themes');

  // Create events table
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_app TEXT NOT NULL,
      session_id TEXT NOT NULL,
      hook_event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      chat TEXT,
      summary TEXT,
      timestamp INTEGER NOT NULL,
      idempotency_key TEXT,
      trace_id TEXT,
      span_id TEXT,
      parent_span_id TEXT
    )
  `);

  // Idempotent column migrations for existing databases. SQLite does not
  // support ADD COLUMN IF NOT EXISTS, so we read PRAGMA table_info first
  // and only ALTER when the column is missing.
  try {
    const columns = db.prepare("PRAGMA table_info(events)").all() as any[];
    const hasColumn = (name: string) => columns.some((col: any) => col.name === name);

    if (!hasColumn('chat')) {
      db.exec('ALTER TABLE events ADD COLUMN chat TEXT');
    }
    if (!hasColumn('summary')) {
      db.exec('ALTER TABLE events ADD COLUMN summary TEXT');
    }
    if (!hasColumn('humanInTheLoop')) {
      db.exec('ALTER TABLE events ADD COLUMN humanInTheLoop TEXT');
    }
    if (!hasColumn('humanInTheLoopStatus')) {
      db.exec('ALTER TABLE events ADD COLUMN humanInTheLoopStatus TEXT');
    }
    if (!hasColumn('model_name')) {
      db.exec('ALTER TABLE events ADD COLUMN model_name TEXT');
    }
    if (!hasColumn('idempotency_key')) {
      db.exec('ALTER TABLE events ADD COLUMN idempotency_key TEXT');
    }
    if (!hasColumn('trace_id')) {
      db.exec('ALTER TABLE events ADD COLUMN trace_id TEXT');
    }
    if (!hasColumn('span_id')) {
      db.exec('ALTER TABLE events ADD COLUMN span_id TEXT');
    }
    if (!hasColumn('parent_span_id')) {
      db.exec('ALTER TABLE events ADD COLUMN parent_span_id TEXT');
    }
  } catch (error) {
    // If the table does not exist yet, the CREATE TABLE above will handle it
  }

  // Create indexes for common queries
  db.exec('CREATE INDEX IF NOT EXISTS idx_source_app ON events(source_app)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_id ON events(session_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_hook_event_type ON events(hook_event_type)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_timestamp ON events(timestamp)');

  // Panakoes telemetry: unique index on idempotency_key so duplicate flusher
  // POSTs collapse to a single row. Partial index (WHERE NOT NULL) keeps the
  // index small for the legacy non-keyed event volume.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_events_idempotency_key ON events(idempotency_key) WHERE idempotency_key IS NOT NULL');

  // Panakoes telemetry: composite index on (trace_id, span_id) for
  // parent-child trace queries that previously had to extract from
  // the payload JSON blob on every JOIN.
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_trace ON events(trace_id, span_id)');
}

// Panakoes telemetry: lookup an event by its idempotency key. Returns the
// existing row if any, null otherwise. Used by the POST /events handler to
// short-circuit duplicate flusher retries.
export function getEventByIdempotencyKey(idempotencyKey: string): HookEvent | null {
  const stmt = db.prepare(`
    SELECT id, source_app, session_id, hook_event_type, payload, chat, summary, timestamp,
           humanInTheLoop, humanInTheLoopStatus, model_name, idempotency_key,
           trace_id, span_id, parent_span_id
    FROM events
    WHERE idempotency_key = ?
  `);
  const row = stmt.get(idempotencyKey) as any;

  if (!row) return null;

  return {
    id: row.id,
    source_app: row.source_app,
    session_id: row.session_id,
    hook_event_type: row.hook_event_type,
    payload: JSON.parse(row.payload),
    chat: row.chat ? JSON.parse(row.chat) : undefined,
    summary: row.summary || undefined,
    timestamp: row.timestamp,
    humanInTheLoop: row.humanInTheLoop ? JSON.parse(row.humanInTheLoop) : undefined,
    humanInTheLoopStatus: row.humanInTheLoopStatus ? JSON.parse(row.humanInTheLoopStatus) : undefined,
    model_name: row.model_name || undefined,
    idempotency_key: row.idempotency_key || undefined,
    trace_id: row.trace_id || undefined,
    span_id: row.span_id || undefined,
    parent_span_id: row.parent_span_id || undefined
  };
}

export function insertEvent(event: HookEvent): HookEvent {
  const stmt = db.prepare(`
    INSERT INTO events (
      source_app, session_id, hook_event_type, payload, chat, summary, timestamp,
      humanInTheLoop, humanInTheLoopStatus, model_name,
      idempotency_key, trace_id, span_id, parent_span_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const timestamp = event.timestamp || Date.now();

  // Initialize humanInTheLoopStatus to pending if humanInTheLoop exists
  let humanInTheLoopStatus = event.humanInTheLoopStatus;
  if (event.humanInTheLoop && !humanInTheLoopStatus) {
    humanInTheLoopStatus = { status: 'pending' };
  }

  // Panakoes telemetry: W3C trace context is promoted from inside the payload
  // JSON to first-class columns at write time. We keep the payload untouched
  // so existing clients reading payload.trace_id continue to work; the columns
  // are an additional projection, not a replacement.
  const payload = event.payload || {};
  const trace_id = event.trace_id ?? payload.trace_id ?? null;
  const span_id = event.span_id ?? payload.span_id ?? null;
  const parent_span_id = event.parent_span_id ?? payload.parent_span_id ?? null;

  const result = stmt.run(
    event.source_app,
    event.session_id,
    event.hook_event_type,
    JSON.stringify(event.payload),
    event.chat ? JSON.stringify(event.chat) : null,
    event.summary || null,
    timestamp,
    event.humanInTheLoop ? JSON.stringify(event.humanInTheLoop) : null,
    humanInTheLoopStatus ? JSON.stringify(humanInTheLoopStatus) : null,
    event.model_name || null,
    event.idempotency_key || null,
    trace_id,
    span_id,
    parent_span_id
  );

  return {
    ...event,
    id: result.lastInsertRowid as number,
    timestamp,
    humanInTheLoopStatus,
    trace_id: trace_id || undefined,
    span_id: span_id || undefined,
    parent_span_id: parent_span_id || undefined
  };
}

export function getFilterOptions(): FilterOptions {
  const sourceApps = db.prepare('SELECT DISTINCT source_app FROM events ORDER BY source_app').all() as { source_app: string }[];
  const sessionIds = db.prepare('SELECT DISTINCT session_id FROM events ORDER BY session_id DESC LIMIT 300').all() as { session_id: string }[];
  const hookEventTypes = db.prepare('SELECT DISTINCT hook_event_type FROM events ORDER BY hook_event_type').all() as { hook_event_type: string }[];

  return {
    source_apps: sourceApps.map(row => row.source_app),
    session_ids: sessionIds.map(row => row.session_id),
    hook_event_types: hookEventTypes.map(row => row.hook_event_type)
  };
}

export function getRecentEvents(limit: number = 300): HookEvent[] {
  const stmt = db.prepare(`
    SELECT id, source_app, session_id, hook_event_type, payload, chat, summary, timestamp,
           humanInTheLoop, humanInTheLoopStatus, model_name, idempotency_key,
           trace_id, span_id, parent_span_id
    FROM events
    ORDER BY timestamp DESC
    LIMIT ?
  `);

  const rows = stmt.all(limit) as any[];

  return rows.map(row => ({
    id: row.id,
    source_app: row.source_app,
    session_id: row.session_id,
    hook_event_type: row.hook_event_type,
    payload: JSON.parse(row.payload),
    chat: row.chat ? JSON.parse(row.chat) : undefined,
    summary: row.summary || undefined,
    timestamp: row.timestamp,
    humanInTheLoop: row.humanInTheLoop ? JSON.parse(row.humanInTheLoop) : undefined,
    humanInTheLoopStatus: row.humanInTheLoopStatus ? JSON.parse(row.humanInTheLoopStatus) : undefined,
    model_name: row.model_name || undefined,
    idempotency_key: row.idempotency_key || undefined,
    trace_id: row.trace_id || undefined,
    span_id: row.span_id || undefined,
    parent_span_id: row.parent_span_id || undefined
  })).reverse();
}

// HITL helper functions
export function updateEventHITLResponse(id: number, response: any): HookEvent | null {
  const status = {
    status: 'responded',
    respondedAt: response.respondedAt,
    response
  };

  const stmt = db.prepare('UPDATE events SET humanInTheLoopStatus = ? WHERE id = ?');
  stmt.run(JSON.stringify(status), id);

  const selectStmt = db.prepare(`
    SELECT id, source_app, session_id, hook_event_type, payload, chat, summary, timestamp,
           humanInTheLoop, humanInTheLoopStatus, model_name, idempotency_key,
           trace_id, span_id, parent_span_id
    FROM events
    WHERE id = ?
  `);
  const row = selectStmt.get(id) as any;

  if (!row) return null;

  return {
    id: row.id,
    source_app: row.source_app,
    session_id: row.session_id,
    hook_event_type: row.hook_event_type,
    payload: JSON.parse(row.payload),
    chat: row.chat ? JSON.parse(row.chat) : undefined,
    summary: row.summary || undefined,
    timestamp: row.timestamp,
    humanInTheLoop: row.humanInTheLoop ? JSON.parse(row.humanInTheLoop) : undefined,
    humanInTheLoopStatus: row.humanInTheLoopStatus ? JSON.parse(row.humanInTheLoopStatus) : undefined,
    model_name: row.model_name || undefined,
    idempotency_key: row.idempotency_key || undefined,
    trace_id: row.trace_id || undefined,
    span_id: row.span_id || undefined,
    parent_span_id: row.parent_span_id || undefined
  };
}

export { db };

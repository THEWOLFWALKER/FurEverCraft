import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GoalRecord, HarnessErrorCode, HarnessEvent, OperationRecord, SessionRecord } from '../ports.js';

const now = () => new Date().toISOString();

/** Stable JSON used only for request identity; never for secrets. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

type WorkspaceRow = { workspace_id: string; volume_path: string; owner_id: string | null; owner_boot: string | null; owner_heartbeat: number; owner_status: string; created_at: string };
type SessionRow = { session_id: string; workspace_id: string; operator_id: string; status: string; created_at: string };
type GoalRow = { goal_id: string; session_id: string; workspace_id: string; revision: number; generation: number; status: string; text: string; updated_at: string };
type GrantRow = { grant_id: string; workspace_id: string; session_id: string; endpoint: string; model: string; categories_json: string; max_requests: number; expires_at: string; semantic_hash: string; used: number; created_at: string; updated_at: string };
type OperationRow = { scope_key: string; request_id: string; command: string; session_id: string | null; request_hash: string; status: string; result_json: string | null; code: string | null; created_at: string; updated_at: string };
type EventRow = { seq: number; workspace_id: string; session_id: string | null; type: string; payload_json: string; created_at: string };

const session = (row: SessionRow): SessionRecord => ({
  sessionId: row.session_id, workspaceId: row.workspace_id, operatorId: row.operator_id, status: row.status, createdAt: row.created_at,
});
const goal = (row: GoalRow): GoalRecord => ({
  goalId: row.goal_id, sessionId: row.session_id, revision: row.revision, generation: row.generation,
  status: row.status, text: row.text, updatedAt: row.updated_at,
});
const operation = (row: OperationRow): OperationRecord => ({
  requestId: row.request_id, command: row.command, requestHash: row.request_hash,
  ...(row.session_id === null ? {} : { sessionId: row.session_id }),
  status: row.status as OperationRecord['status'], ...(row.result_json === null ? {} : { result: JSON.parse(row.result_json) }),
  ...(row.code === null ? {} : { code: row.code }), createdAt: row.created_at, updatedAt: row.updated_at,
});
const event = (row: EventRow): HarnessEvent => ({
  seq: row.seq, type: row.type, workspaceId: row.workspace_id,
  ...(row.session_id === null ? {} : { sessionId: row.session_id }),
  payload: JSON.parse(row.payload_json) as Record<string, unknown>, createdAt: row.created_at,
});

/**
 * Independent harness persistence. This is deliberately separate from the game
 * `SQLiteStore`: no account/world/scope columns and no game imports.
 *
 * It stores control facts (workspace, session, goal/revision/generation, operation
 * identity/outcome, boot owner, bounded events). It never stores prompts, provider
 * payloads, keys, pairing codes or bearer tokens.
 */
export class HarnessStore {
  readonly db: Database.Database;

  constructor(readonly databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.db = new Database(databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.#migrate();
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_workspaces (
        workspace_id TEXT PRIMARY KEY,
        volume_path TEXT NOT NULL,
        owner_id TEXT,
        owner_boot TEXT,
        owner_heartbeat INTEGER NOT NULL DEFAULT 0,
        owner_status TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_sessions (
        session_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_goals (
        goal_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_goals_session ON harness_goals(session_id);
      CREATE TABLE IF NOT EXISTS harness_operations (
        scope_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        session_id TEXT,
        command TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, request_id)
      );
      CREATE INDEX IF NOT EXISTS harness_operations_request ON harness_operations(workspace_id, request_id);
      CREATE TABLE IF NOT EXISTS harness_grants (
        grant_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        categories_json TEXT NOT NULL,
        max_requests INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        semantic_hash TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        session_id TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_events_workspace ON harness_events(workspace_id, seq);
    `);
  }

  close() { if (this.db.open) this.db.close(); }

  createWorkspace(workspaceId: string, volumePath: string): void {
    this.db.prepare('INSERT INTO harness_workspaces(workspace_id, volume_path, created_at) VALUES (?, ?, ?)')
      .run(workspaceId, volumePath, now());
  }

  getWorkspace(workspaceId: string): { workspaceId: string; volumePath: string; ownerStatus: string } | undefined {
    const row = this.db.prepare('SELECT * FROM harness_workspaces WHERE workspace_id=?').get(workspaceId) as WorkspaceRow | undefined;
    return row ? { workspaceId: row.workspace_id, volumePath: row.volume_path, ownerStatus: row.owner_status } : undefined;
  }

  /**
   * Acquire the single control owner. A live owner (recent heartbeat) is never taken over
   * silently; an abandoned owner is reclaimable only after the heartbeat window.
   */
  acquireOwner(workspaceId: string, ownerId: string, bootId: string, staleAfterMs = 15_000): void {
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM harness_workspaces WHERE workspace_id=?').get(workspaceId) as WorkspaceRow | undefined;
      if (!row) throw new Error('workspace-not-found');
      const live = row.owner_status === 'active' && (Date.now() - row.owner_heartbeat) < staleAfterMs;
      if (live && row.owner_boot !== bootId) throw new Error('workspace-owned');
      this.db.prepare(`UPDATE harness_workspaces SET owner_id=?, owner_boot=?, owner_heartbeat=?, owner_status='active' WHERE workspace_id=?`)
        .run(ownerId, bootId, Date.now(), workspaceId);
    }).immediate();
  }

  heartbeatOwner(workspaceId: string, bootId: string): boolean {
    return this.db.prepare(`UPDATE harness_workspaces SET owner_heartbeat=? WHERE workspace_id=? AND owner_boot=? AND owner_status='active'`)
      .run(Date.now(), workspaceId, bootId).changes === 1;
  }

  releaseOwner(workspaceId: string, bootId: string): void {
    this.db.prepare(`UPDATE harness_workspaces SET owner_status='idle', owner_heartbeat=0 WHERE workspace_id=? AND owner_boot=?`)
      .run(workspaceId, bootId);
  }

  /** True only while this exact boot is the active owner. */
  assertOwner(workspaceId: string, bootId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active'`)
      .get(workspaceId, bootId));
  }

  openSession(sessionId: string, workspaceId: string, operatorId: string, bootId?: string): SessionRecord {
    this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM harness_sessions WHERE session_id=?').get(sessionId) as SessionRow | undefined;
      if (existing) {
        if (existing.workspace_id !== workspaceId || existing.operator_id !== operatorId) throw new Error('forbidden-scope');
        return;
      }
      if (bootId) {
        const changes = this.db.prepare(`INSERT INTO harness_sessions(session_id, workspace_id, operator_id, status, created_at)
          SELECT ?, ?, ?, 'open', ? WHERE EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
          .run(sessionId, workspaceId, operatorId, now(), workspaceId, bootId).changes;
        if (changes !== 1) throw new Error('workspace-owned');
      } else {
        this.db.prepare('INSERT INTO harness_sessions(session_id, workspace_id, operator_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(sessionId, workspaceId, operatorId, 'open', now());
      }
    })();
    return this.getSession(sessionId)!;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM harness_sessions WHERE session_id=?').get(sessionId) as SessionRow | undefined;
    return row ? session(row) : undefined;
  }

  listSessions(workspaceId: string, operatorId: string): SessionRecord[] {
    const rows = this.db.prepare('SELECT * FROM harness_sessions WHERE workspace_id=? AND operator_id=? ORDER BY created_at LIMIT 100')
      .all(workspaceId, operatorId) as SessionRow[];
    return rows.map(session);
  }

  createGoal(goalId: string, sessionId: string, workspaceId: string, text: string, bootId?: string): GoalRecord {
    const changes = bootId
      ? this.db.prepare(`INSERT INTO harness_goals(goal_id, session_id, workspace_id, revision, generation, status, text, updated_at)
          SELECT ?, ?, ?, 1, 1, 'active', ?, ? WHERE EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(goalId, sessionId, workspaceId, text, now(), workspaceId, bootId).changes
      : this.db.prepare(`INSERT INTO harness_goals(goal_id, session_id, workspace_id, revision, generation, status, text, updated_at)
          VALUES (?, ?, ?, 1, 1, 'active', ?, ?)`).run(goalId, sessionId, workspaceId, text, now()).changes;
    if (changes !== 1) throw new Error('workspace-owned');
    return this.getGoal(goalId)!;
  }

  getGoal(goalId: string): GoalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM harness_goals WHERE goal_id=?').get(goalId) as GoalRow | undefined;
    return row ? goal(row) : undefined;
  }

  listGoals(sessionId: string): GoalRecord[] {
    const rows = this.db.prepare('SELECT * FROM harness_goals WHERE session_id=? ORDER BY updated_at DESC LIMIT 100').all(sessionId) as GoalRow[];
    return rows.map(goal);
  }

  reviseGoal(goalId: string, sessionId: string, expectedRevision: number, text: string, workspaceId?: string, bootId?: string): GoalRecord {
    const changes = bootId
      ? this.db.prepare(`UPDATE harness_goals SET text=?, revision=revision+1, generation=generation+1, updated_at=?
          WHERE goal_id=? AND session_id=? AND revision=? AND status!='canceled'
            AND EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(text, now(), goalId, sessionId, expectedRevision, workspaceId, bootId).changes
      : this.db.prepare(`UPDATE harness_goals SET text=?, revision=revision+1, generation=generation+1, updated_at=?
          WHERE goal_id=? AND session_id=? AND revision=? AND status!='canceled'`).run(text, now(), goalId, sessionId, expectedRevision).changes;
    if (changes !== 1 && bootId && workspaceId && !this.assertOwner(workspaceId, bootId)) throw new Error('workspace-owned');
    if (changes !== 1) {
      const current = this.getGoal(goalId);
      if (!current || current.sessionId !== sessionId || current.status === 'canceled') throw new Error('goal-revision-conflict');
      throw new Error('goal-revision-conflict');
    }
    return this.getGoal(goalId)!;
  }

  transitionGoal(goalId: string, sessionId: string, action: 'pause' | 'resume' | 'cancel', workspaceId?: string, bootId?: string): GoalRecord {
    const current = this.getGoal(goalId);
    if (!current || current.sessionId !== sessionId) throw new Error('goal-not-found');
    const allowed = action === 'pause' ? current.status === 'active'
      : action === 'resume' ? current.status === 'paused' : current.status !== 'canceled';
    if (!allowed) throw new Error('goal-revision-conflict');
    const status = action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'canceled';
    const changes = bootId
      ? this.db.prepare(`UPDATE harness_goals SET status=?, generation=generation+1, updated_at=? WHERE goal_id=? AND session_id=?
          AND EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(status, now(), goalId, sessionId, workspaceId, bootId).changes
      : this.db.prepare('UPDATE harness_goals SET status=?, generation=generation+1, updated_at=? WHERE goal_id=? AND session_id=?')
        .run(status, now(), goalId, sessionId).changes;
    if (changes !== 1) {
      if (bootId && workspaceId && !this.assertOwner(workspaceId, bootId)) throw new Error('workspace-owned');
      throw new Error('goal-revision-conflict');
    }
    return this.getGoal(goalId)!;
  }

  /**
   * Bind a locally signed grant identity to its durable budget. The first use inserts the
   * metadata-only row; any later semantic change under the same grantId is rejected rather than
   * granting fresh budget. Key material is never part of this table.
   */
  ensureGrant(input: {
    grantId: string; workspaceId: string; sessionId: string; endpoint: string; model: string;
    categories: readonly string[]; maxRequests: number; expiresAt: string; semanticHash: string;
  }): void {
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM harness_grants WHERE grant_id=?').get(input.grantId) as GrantRow | undefined;
      if (row) {
        if (row.semantic_hash !== input.semanticHash || row.workspace_id !== input.workspaceId
          || row.session_id !== input.sessionId || row.endpoint !== input.endpoint || row.model !== input.model
          || row.max_requests !== input.maxRequests || row.expires_at !== input.expiresAt
          || row.categories_json !== canonicalJson([...input.categories].sort())) {
          throw new Error('model-grant-identity-mismatch');
        }
        return;
      }
      this.db.prepare(`INSERT INTO harness_grants(grant_id, workspace_id, session_id, endpoint, model, categories_json, max_requests, expires_at, semantic_hash, used, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`).run(
        input.grantId, input.workspaceId, input.sessionId, input.endpoint, input.model,
        canonicalJson([...input.categories].sort()), input.maxRequests, input.expiresAt, input.semanticHash, now(), now(),
      );
    }).immediate();
  }

  /**
   * Atomically reserve one dispatch against the durable grant. Reservation is deliberately
   * non-refundable because a failed/aborted transport may still have sent bytes. Owner and
   * remaining-budget checks are part of the same immediate transaction.
   */
  reserveGrant(input: {
    grantId: string; semanticHash: string; workspaceId: string; sessionId: string; bootId: string;
  }): { ok: true; used: number; remaining: number } | { ok: false; code: HarnessErrorCode } {
    return this.db.transaction((): { ok: true; used: number; remaining: number } | { ok: false; code: HarnessErrorCode } => {
      const row = this.db.prepare('SELECT * FROM harness_grants WHERE grant_id=?').get(input.grantId) as GrantRow | undefined;
      if (!row) return { ok: false, code: 'model-grant-missing' };
      if (row.semantic_hash !== input.semanticHash) return { ok: false, code: 'model-grant-identity-mismatch' };
      if (row.workspace_id !== input.workspaceId || row.session_id !== input.sessionId) return { ok: false, code: 'model-grant-scope' };
      if (!this.assertOwner(input.workspaceId, input.bootId)) return { ok: false, code: 'workspace-owned' };
      if (!Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now()) return { ok: false, code: 'model-grant-expired' };
      if (row.used >= row.max_requests) return { ok: false, code: 'model-grant-budget' };
      const changes = this.db.prepare(`UPDATE harness_grants SET used=used+1, updated_at=?
        WHERE grant_id=? AND used < max_requests AND semantic_hash=?
          AND EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(now(), input.grantId, input.semanticHash, input.workspaceId, input.bootId).changes;
      if (changes !== 1) {
        if (!this.assertOwner(input.workspaceId, input.bootId)) return { ok: false, code: 'workspace-owned' };
        return { ok: false, code: 'model-grant-budget' };
      }
      return { ok: true, used: row.used + 1, remaining: row.max_requests - row.used - 1 };
    }).immediate();
  }

  grantUsage(grantId: string, semanticHash: string): { used: number; maxRequests: number } | undefined {
    const row = this.db.prepare('SELECT * FROM harness_grants WHERE grant_id=?').get(grantId) as GrantRow | undefined;
    return row && row.semantic_hash === semanticHash ? { used: row.used, maxRequests: row.max_requests } : undefined;
  }

  getOperation(scopeKey: string, requestId: string): OperationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM harness_operations WHERE scope_key=? AND request_id=?').get(scopeKey, requestId) as OperationRow | undefined;
    return row ? operation(row) : undefined;
  }

  findOperation(workspaceId: string, requestId: string, operatorId?: string, sessionId?: string): OperationRecord | undefined {
    const rows = this.findOperations(workspaceId, requestId, operatorId, sessionId);
    return rows.length === 1 ? rows[0] : undefined;
  }

  findOperations(workspaceId: string, requestId: string, operatorId?: string, sessionId?: string): OperationRecord[] {
    const clauses = ['workspace_id=?', 'request_id=?'];
    const values: unknown[] = [workspaceId, requestId];
    if (operatorId) { clauses.push('operator_id=?'); values.push(operatorId); }
    if (sessionId) { clauses.push('session_id=?'); values.push(sessionId); }
    const rows = this.db.prepare(`SELECT * FROM harness_operations WHERE ${clauses.join(' AND ')} ORDER BY created_at LIMIT 2`).all(...values) as OperationRow[];
    return rows.map(operation);
  }

  beginOperation(input: { scopeKey: string; requestId: string; workspaceId: string; operatorId: string; sessionId?: string; command: string; requestHash: string; bootId?: string }): void {
    if (input.bootId) {
      const changes = this.db.prepare(`INSERT INTO harness_operations(scope_key, request_id, workspace_id, operator_id, session_id, command, request_hash, status, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? WHERE EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(input.scopeKey, input.requestId, input.workspaceId, input.operatorId, input.sessionId ?? null,
          input.command, input.requestHash, now(), now(), input.workspaceId, input.bootId).changes;
      if (changes !== 1) throw new Error('workspace-owned');
      return;
    }
    this.db.prepare(`INSERT INTO harness_operations(scope_key, request_id, workspace_id, operator_id, session_id, command, request_hash, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
      input.scopeKey, input.requestId, input.workspaceId, input.operatorId, input.sessionId ?? null,
      input.command, input.requestHash, now(), now(),
    );
  }

  finishOperation(scopeKey: string, requestId: string, status: 'completed' | 'rejected' | 'unknown', result: unknown, code?: string, workspaceId?: string, bootId?: string): void {
    const changes = bootId && workspaceId
      ? this.db.prepare(`UPDATE harness_operations SET status=?, result_json=?, code=?, updated_at=? WHERE scope_key=? AND request_id=?
          AND EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(status, result === undefined ? null : JSON.stringify(result), code ?? null, now(), scopeKey, requestId, workspaceId, bootId).changes
      : this.db.prepare(`UPDATE harness_operations SET status=?, result_json=?, code=?, updated_at=? WHERE scope_key=? AND request_id=?`)
        .run(status, result === undefined ? null : JSON.stringify(result), code ?? null, now(), scopeKey, requestId).changes;
    if (changes !== 1 && bootId && workspaceId && !this.assertOwner(workspaceId, bootId)) throw new Error('workspace-owned');
  }

  appendEvent(workspaceId: string, sessionId: string | undefined, type: string, payload: Record<string, unknown>, bootId?: string): void {
    if (bootId) {
      const changes = this.db.prepare(`INSERT INTO harness_events(workspace_id, session_id, type, payload_json, created_at)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM harness_workspaces WHERE workspace_id=? AND owner_boot=? AND owner_status='active')`)
        .run(workspaceId, sessionId ?? null, type, canonicalJson(payload), now(), workspaceId, bootId).changes;
      if (changes !== 1) throw new Error('workspace-owned');
      return;
    }
    this.db.prepare('INSERT INTO harness_events(workspace_id, session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(workspaceId, sessionId ?? null, type, canonicalJson(payload), now());
  }

  eventsAfter(workspaceId: string, after: number, limit = 200): HarnessEvent[] {
    const rows = this.db.prepare('SELECT * FROM harness_events WHERE workspace_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(workspaceId, after, Math.min(Math.max(limit, 1), 500)) as EventRow[];
    return rows.map(event);
  }
}

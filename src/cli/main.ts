import { KnowledgeService } from '../autonomous/knowledge.js';
import { importMcmetaDirectory, knowledgeReleaseFromImport } from '../autonomous/mcmeta-import.js';
import { Command } from 'commander';
import { FakeClientBridge } from '../bridge/fake/index.js';
import { navigate } from '../skills/navigation.js';
import { SQLiteStore } from '../persistence/store.js';
import { SessionRuntime } from '../execution/session.js';
import { RuntimeOwnershipLock } from '../execution/ownership.js';
import { placeOne, sendChat, navigateTo } from '../skills/skills.js';
import { ProtocolSession, OfflineProtocolBridge, LoopbackFixtureTransport, minecraftDataSummary } from '../bridge/protocol/session.js';
import { createRawTcpRelay } from '../bridge/relay/raw.js';
import net from 'node:net';
import { createRuntime } from '../execution/factory.js';
import { redact } from '../diagnostics/redaction.js';
import { acceptStreamCursor, parseStreamCursor } from '../diagnostics/stream-cursor.js';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { validateDatabaseFilePath } from '../persistence/database-path.js';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Server } from 'node:http';
import { loadProfileConfig, type ProfileConfig } from '../config/profile.js';
import { getGameVersionProfile, versionProfileSummary } from '../bridge/version-profile.js';
import { createControlServer, generatePairingCode } from '../server/index.js';
import { replayTrace, exportTraceFromStore, readTraceFile, TRACE_REPLAY_LIMITS, type ReplayLimits } from '../diagnostics/trace.js';
import { collectDatabaseDoctorReport, collectDoctorReport, unavailableDoctorReport, type DoctorReport } from '../diagnostics/doctor.js';
import { ProcessSupervisor, type ChildProcessLike } from '../bridge/supervisor.js';
import { spawnBridgeServiceProcess } from '../bridge/service/spawn.js';
import type { BridgeServiceEntryConfig } from '../bridge/service/entry.js';
import { runPlayReplay } from './play-replay.js';
import { createLoopbackPlayer } from '../fixtures/loopback-player.js';
import { createClientOfflineBridge } from '../bridge/client-offline.js';
import { canonicalScopeKey, resolveStableScope } from '../contracts/context.js';
import { readWorkspaceNote } from './workspace-note-input.js';
import { randomUUID } from 'node:crypto';
import { WorkspaceConsultIdPrefix, WorkspaceConsultIdSchema } from '../control/dto.js';

/**
 * Credentials must never arrive as argv values: they are visible in process listings and shell
 * history. Env/file inputs are the only supported sources (FEC-20).
 */
export const REMOVED_CREDENTIAL_FLAGS = ['--pairing-code', '--cli-bearer', '--token', '--pair-code', '--api-key'] as const;

/** Returns the first removed credential flag present in argv (including `--flag=value`). */
export function removedCredentialFlag(argv: string[]): string | undefined {
  for (const argument of argv.slice(2)) {
    const flag = argument.split('=', 1)[0] ?? '';
    if ((REMOVED_CREDENTIAL_FLAGS as readonly string[]).includes(flag)) return flag;
  }
  return undefined;
}

/** Read a single-line secret from an explicitly named file; never echo its contents. */
export function readSecretFile(file: string, label: string): string {
  const text = readFileSync(file, 'utf8');
  const value = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!value) throw new Error(`${label}-file-empty`);
  return value;
}

/** A utility command must never race the owner of the same SQLite path. */
function ownershipFailure(db: string, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('runtime-control-owned')) throw new Error(`runtime-control-owned:${db}`);
  throw error;
}

function acquireUtilityOwnership(db: string): RuntimeOwnershipLock {
  const ownership = new RuntimeOwnershipLock(db);
  try { ownership.acquire(); } catch (error) { ownershipFailure(db, error); }
  return ownership;
}

/** Utilities share the serving runtime's ownership lock. Reads use SQLite query_only. */
function withUtilityStore<T>(db: string | undefined, readonly: boolean, fn: (store: SQLiteStore) => T): T {
  if (!db || db === ':memory:') throw new Error('runtime-database-required');
  if (!existsSync(db)) throw new Error(`runtime-database-not-found:${db}`);
  const ownership = acquireUtilityOwnership(db);
  let store: SQLiteStore | undefined;
  try {
    store = new SQLiteStore(ownership.databasePath, { readonly });
    return fn(store);
  } finally {
    try { store?.close(); } finally { ownership.release(); }
  }
}

export function runStatusCommand(options: { db?: string }) {
  return withUtilityStore(options.db, true, store => {
    const ids = store.db.prepare('SELECT goal_id FROM goals ORDER BY goal_id LIMIT 100').all() as { goal_id: string }[];
    const executionIds = store.db.prepare('SELECT execution_id FROM executions ORDER BY execution_id LIMIT 100').all() as { execution_id: string }[];
    const active = store.db.prepare("SELECT 1 FROM goals WHERE status='active' LIMIT 1").get();
    const interlock = store.getRuntimeInterlock();
    return {
      source: 'sqlite', mode: 'read-only', liveSession: false, state: active ? 'active' : 'idle',
      ...(interlock ? { controlInterlock: { status: interlock.status, updatedAt: interlock.updatedAt } } : {}),
      goals: ids.map(({ goal_id }) => store.getGoal(goal_id)),
      executions: executionIds.map(({ execution_id }) => store.getExecution(execution_id)),
    };
  });
}

export function runEventsCommand(options: { db?: string; cursor?: string; limit?: number }) {
  const cursor = options.cursor ?? '0';
  const limit = options.limit ?? 100;
  if (!/^\d+$/.test(cursor)) throw new Error('invalid-event-cursor');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new Error('invalid-event-limit');
  return withUtilityStore(options.db, true, store => {
    const events = store.getCriticalEvents(cursor, limit);
    const availableFrom = String(events[0]?.seq ?? cursor);
    return { source: 'sqlite', mode: 'read-only', liveSession: false, retainedLiveEvents: false,
      events, gap: BigInt(availableFrom) > BigInt(cursor) + 1n, availableFrom, next: events.at(-1)?.seq ?? cursor };
  });
}

export function runGoalReviseCommand(options: { db?: string; id: string; revision: number; change: string }) {
  if (!Number.isSafeInteger(options.revision) || options.revision < 0) throw new Error('invalid-goal-revision');
  return withUtilityStore(options.db, false, store => store.reviseGoal(options.id, options.revision, options.change));
}

export function runKnowledgeImportCommand(options: {
  root: string; manifest: string; recheck?: string; db?: string; publish?: boolean;
}) {
  const input = { rootDir: options.root, manifestPath: options.manifest, recheckPath: options.recheck, nowUtc: new Date().toISOString() };
  const imported = importMcmetaDirectory(input);
  const summary = { target: imported.target, coverage: imported.coverage, diagnostics: imported.diagnostics.slice(0, 20) };
  if (imported.status !== 'imported') return { ...summary, status: 'failed' as const, error: imported.error ?? 'import-failed' };
  const target = getGameVersionProfile();
  if (imported.target.edition !== target.edition || imported.target.version !== target.release
    || imported.target.protocol !== target.protocolVersion || imported.target.dataVersion !== target.dataVersion) {
    return { ...summary, status: 'failed' as const, error: 'knowledge-target-mismatch' };
  }
  const release = knowledgeReleaseFromImport(imported, { createdAt: input.nowUtc });
  if (!options.publish) return { ...summary, status: 'validated' as const, releaseId: release.releaseId, facts: release.rules.length };
  return withUtilityStore(options.db, false, store => {
    const knowledge = new KnowledgeService({ store });
    const existing = store.getKnowledgeRelease(release.releaseId);
    // Retry with the original registration time and pass through immutable-content validation.
    const candidate = existing
      ? knowledgeReleaseFromImport(importMcmetaDirectory({ ...input, nowUtc: existing.createdAt }), { createdAt: existing.createdAt })
      : release;
    if (candidate.releaseId !== release.releaseId) throw new Error('knowledge-source-changed-during-import');
    const ref = knowledge.publish(candidate);
    return { ...summary, status: 'published' as const, releaseId: ref.releaseId, facts: candidate.rules.length };
  });
}

export async function runDemo(db = process.env.MINECRAFT_AGENT_DB ?? '/tmp/minecraft-agent-phase2-demo.sqlite', scenario?: string) {
  const names = ['autonomous','obstruction','human-steering','chat-ui','crash-recovery','bridge-fixture'] as const;
  if (scenario && !names.includes(scenario as typeof names[number])) throw new Error(`unknown-scenario:${scenario}`);
  const selected = scenario ? [scenario as typeof names[number]] : [...names];
  if (db === ':memory:' && selected.includes('crash-recovery')) throw new Error('demo-crash-recovery-requires-file');
  // The demo mutates SQLite, so it must be the single owner of its database path too.
  if (db !== ':memory:') {
    validateDatabaseFilePath(db);
    mkdirSync(dirname(db), { recursive: true });
  }
  const ownership = db === ':memory:' ? undefined : acquireUtilityOwnership(db);
  try {
    // Each scenario gets a freshly created database so repeated runs are deterministic.
    const results = selected.map((name, index) => runScenario(name, db === ':memory:' ? db : `${db}.${index}`));
    const document = { simulated: true, scenarios: results, summary: { count: results.length, names: results.map(r => r.scenario) } };
    console.log(JSON.stringify(redact(document)));
    return document;
  } finally {
    ownership?.release();
  }
}

type ScenarioName = 'autonomous'|'obstruction'|'human-steering'|'chat-ui'|'crash-recovery'|'bridge-fixture';
function runScenario(scenario: ScenarioName, db: string) {
  if (db !== ':memory:') {
    validateDatabaseFilePath(db);
    mkdirSync(dirname(db), { recursive: true });
    // A reset must not follow a final-entry alias and delete its destination.
    if (lstatSync(db, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('runtime-database-path-unresolved');
  }
  const ownership = db === ':memory:' ? undefined : acquireUtilityOwnership(db);
  db = ownership?.databasePath ?? db;
  let store: SQLiteStore | undefined;
  try {
    // Only delete a scenario database after proving this process owns it; an owner that lost
    // the lock race must never have its files removed out from under it.
    if (db !== ':memory:') for (const suffix of ['', '-wal', '-shm']) { try { rmSync(`${db}${suffix}`, { force: true }); } catch { /* best effort */ } }
    store = new SQLiteStore(db); const bridge = new FakeClientBridge(12, { context: { accountId: 'demo' } }); const runtime = new SessionRuntime(bridge, store); runtime.start();
    if (scenario === 'autonomous') { const first = navigate(bridge, {x:2,y:0}); store.saveGoal({goalId:'goal_autonomous',revision:1,status:'active',text:'autonomous navigation',context:bridge.context}); const next = navigate(bridge,{x:3,y:0}); const completed = first.status === 'succeeded' && next.status === 'succeeded'; if (completed) store.saveGoal({goalId:'goal_autonomous',revision:2,status:'completed',text:'autonomous navigation',context:bridge.context}); return {scenario,outcome:completed?'completed':'failed',expectedPhases:['observe','navigate','milestone','next-task'],executionIds:[first.executionId,next.executionId],goal:store.getGoal('goal_autonomous')?.status,position:bridge.position}; }
    if (scenario === 'obstruction') { bridge.block(1,0); bridge.setUnknown(1,1); const result=navigate(bridge,{x:3,y:1},2); return {scenario,outcome:result.status,dynamicObstacle:true,unknownCell:true,replanned:result.path.length>0,budget:2,pathLength:result.path.length}; }
    // Navigation is synchronous here, so the first run has already finished when the revised
    // target starts. Report its real result; never label it superseded without observing that.
    if (scenario === 'human-steering') { const old=navigate(bridge,{x:4,y:0}); const revised=navigate(bridge,{x:0,y:2}); return {scenario,outcome:revised.status,oldExecution:old.executionId,oldResult:old.status,...(old.reason === undefined ? {} : {oldReason:old.reason}),steering:'target-revised',target:{x:0,y:2},position:bridge.position}; }
    if (scenario === 'chat-ui') {
      const moved=navigate(bridge,{x:1,y:0});
      // Derive the UI handoff and retry claim from what the bridges actually did.
      const uiHandoff: string[] = [bridge.ui];
      const setUi = bridge.setUi.bind(bridge);
      bridge.setUi = ui => { setUi(ui); if (uiHandoff.at(-1) !== ui) uiHandoff.push(ui); };
      const dispatch = bridge.dispatchChat?.bind(bridge);
      let dispatchAttempts = 0;
      if (dispatch) bridge.dispatchChat = (text: string) => { dispatchAttempts += 1; return dispatch(text); };
      const chat=sendChat({bridge,lease:{leaseId:'demo',owner:'demo',resources:['ui','textEntry'],until:Date.now()+1000,generation:1,contextEpoch:''},report:()=>{}},'offline hello');
      return {scenario,outcome:chat.outcome,navigation:moved.status,uiHandoff,dispatchAttempts,messageRetried:dispatchAttempts>1,...(chat.reason === undefined ? {} : {reason:chat.reason}),scenarioAssertions:{unknownDeliveryRecovery:'not-tested'}};
    }
    if (scenario === 'crash-recovery') {
      // A real execution row must exist before the effect FK; the crash window leaves the
      // effect pending and a rebuilt runtime must reconcile it from evidence.
      store.saveExecution({ executionId: 'execution_demo', proposalId: 'proposal_demo', proposalHash: 'demo', goalId: 'goal_demo', skillId: 'place_one', skillVersion: '1.0.0', status: 'running', context: bridge.context });
      bridge.position = { x: 1, y: 0 };
      store.addEffect({ effectId: 'effect_demo', executionId: 'execution_demo', context: bridge.context, status: 'may-have-dispatched', intent: { kind: 'place', x: 2, y: 0 } });
      const before = store.pendingEffects().length; store.close(); store = undefined;
      const reopened = new SQLiteStore(db); const restored = new SessionRuntime(new FakeClientBridge(12, { context: bridge.context }), reopened).recover();
      const after = reopened.pendingEffects().length; reopened.close();
      // Derive the outcome from the recovery result; a reconciliation may settle to
      // ambiguous (never promote an unknown effect to confirmed).
      const reconciled = restored.reconciled ?? [];
      const demo = reconciled.find(item => item.effectId === 'effect_demo');
      return { scenario, outcome: demo ? 'reconciled' : 'not-reconciled', ...(demo ? { reconciledStatus: demo.status } : {}), pendingBefore: before, pendingAfter: after, reconciled, recovered: restored.recovered };
    }
    const protocol=new ProtocolSession('fixture-session'); const observations:unknown[]=[]; const unsubscribe=protocol.subscribe(o=>observations.push(o)); protocol.transition('LOGIN'); protocol.transition('CONFIGURATION'); protocol.transition('PLAY'); protocol.observe('position','downstream',{x:1,y:0}); protocol.close(); unsubscribe();
    // Prove cleanup rather than asserting it: a late observation after close must not reach
    // the removed subscriber.
    const deliveredBeforeLate = observations.length;
    protocol.observe('position','downstream',{x:2,y:0});
    const lateObservationDelivered = observations.length > deliveredBeforeLate;
    protocol.close();
    return {scenario,outcome:protocol.phase === 'CLOSED' && !lateObservationDelivered ? 'fixture-complete' : 'fixture-incomplete',phase:protocol.phase,observations:deliveredBeforeLate,syntheticCapture:true,input:'fake-transport',disconnectCleanup:!lateObservationDelivered,lateObservationDelivered};
  } finally {
    if (store) store.close();
    ownership?.release();
  }
}

type CliIo = { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream };
export type AttachOptions = {
  /** CLI bearer configured on the serving process. Never printed or put in a URL. */
  token?: string;
  /** One-time local pairing code; exchanged for an HttpOnly session + CSRF token. */
  pairCode?: string;
  /** Start the event/state subscription automatically (default true). */
  subscribe?: boolean;
  cursor?: string;
  /** Abort the attach session (tests and embedding callers). */
  signal?: AbortSignal;
};
const commandId = () => `cli-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
const parseWords = (line: string) => {
  const words: string[] = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g;
  for (let match = pattern.exec(line); match; match = pattern.exec(line)) words.push(match[1] ?? match[2] ?? match[3] ?? '');
  return words;
};
const printJson = (output: NodeJS.WritableStream, value: unknown) => output.write(`${JSON.stringify(redact(value))}\n`);

/** Parse one SSE frame. Comments/heartbeats produce no frame. */
function parseSseFrame(frame: string): { event: string; id?: string; data: string } | undefined {
  let event = 'message'; let id: string | undefined; const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'id') id = value;
    else if (field === 'data') data.push(value);
  }
  if (!data.length) return undefined;
  return { event, id, data: data.join('\n') };
}

/**
 * Cursors only move forward. Snapshot/gap frames may arrive after replayed events, and a stale
 * frame must never rewind the client and cause duplicate work on reconnect (FEC-54).
 */
export function advanceEventCursor(current: string, next: string | undefined): string {
  if (!next || !/^\d+$/.test(next)) return current;
  if (!/^\d+$/.test(current)) return next;
  try { return BigInt(next) >= BigInt(current) ? next : current; } catch { return current; }
}

/**
 * Attach CLI. Every command is an HTTP call into the same ControlService that serves the web
 * UI; the CLI never opens a second Runtime. `quit` only detaches this terminal, while
 * `shutdown` asks the owning Runtime to stop (the `quit` control command).
 */
export async function runAttach(url: string, io: CliIo = {}, options: AttachOptions = {}) {
  const input = io.input ?? process.stdin; const output = io.output ?? process.stdout;
  const baseUrl = url.replace(/\/$/, '');
  let token = options.token ?? process.env.MINECRAFT_AGENT_CLI_TOKEN;
  let sessionCookie: string | undefined; let csrfToken: string | undefined;
  let cursor = options.cursor ?? '0';
  let stream: AbortController | undefined; let streamOpen = false;
  const authHeaders = (write = false) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (sessionCookie) {
      headers.cookie = sessionCookie;
      // The server requires a same-origin Origin header for browser-session writes.
      headers.origin = baseUrl;
    }
    if (write && csrfToken) headers['x-csrf-token'] = csrfToken;
    return headers;
  };
  const request = async (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...authHeaders(method !== 'GET') },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => ({}));
    return { status: response.status, body: payload as unknown };
  };
  const postCommand = async (command: string, payload: Record<string, unknown>, expectedRevision?: number) => request('POST', '/api/v1/commands', { requestId: commandId(), command, payload, ...(expectedRevision === undefined ? {} : { expectedRevision }) });
  const readGoal = async (goalId: string) => {
    const read = await request('GET', '/api/v1/goals');
    if (read.status !== 200 || !Array.isArray(read.body)) return undefined;
    return (read.body as Array<{ goal_id?: string; revision?: number }>).find(goal => goal.goal_id === goalId);
  };

  /** Exchange a local pairing code for the HttpOnly session and CSRF token. */
  const pair = async (code: string) => {
    if (!code) throw new Error('usage: pair <code>');
    const response = await fetch(`${baseUrl}/api/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    const body = await response.json().catch(() => ({})) as { csrfToken?: string; expiresInMs?: number; error?: { code?: string } };
    if (!response.ok) throw new Error(body.error?.code ?? `http-${response.status}`);
    const cookie = response.headers.get('set-cookie') ?? '';
    const match = /furevercraft_session=([^;]+)/.exec(cookie);
    if (!match || !body.csrfToken) throw new Error('pairing-response-incomplete');
    sessionCookie = `furevercraft_session=${match[1]}`;
    csrfToken = body.csrfToken;
    token = undefined;
    // Never print the CSRF token or the session cookie.
    return { paired: true, expiresInMs: body.expiresInMs };
  };

  const disconnect = (reason = 'requested') => {
    const controller = stream; stream = undefined; streamOpen = false;
    if (controller) controller.abort();
    printJson(output, { subscription: { state: 'disconnected', cursor, reason } });
  };
  const connect = async (from = cursor) => {
    if (stream) return;
    cursor = from;
    const controller = new AbortController(); stream = controller;
    printJson(output, { subscription: { state: 'connecting', cursor } });
    try {
      const response = await fetch(`${baseUrl}/api/v1/events/stream?cursor=${encodeURIComponent(cursor)}`, { headers: authHeaders(false), signal: controller.signal });
      if (stream !== controller) { await response.body?.cancel(); return; }
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        streamOpen = false;
        printJson(output, { subscription: { state: 'rejected', cursor, error: (body as { error?: { code?: string } })?.error?.code ?? `http-${response.status}` } });
        return;
      }
      streamOpen = true;
      printJson(output, { subscription: { state: 'open', cursor } });
      const reader = response.body!.getReader(); const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done || stream !== controller) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          const parsed = parseSseFrame(frame); if (!parsed) continue;
          let payload: unknown = parsed.data;
          try { payload = JSON.parse(parsed.data); } catch { /* keep text */ }
          if (parsed.event === 'gap') {
            // Only a delivered snapshot can advance past a gap.
            printJson(output, { gap: payload });
            continue;
          }
          if (!parsed.id) continue;
          const id = parseStreamCursor(parsed.id);
          if (!id) continue;
          if (parsed.event === 'snapshot') {
            const state = payload as { cursor?: string; paused?: boolean; stopping?: boolean; gap?: boolean };
            if (id.seq !== state?.cursor || !acceptStreamCursor(cursor, parsed.id, true, state.gap)) continue;
            cursor = parsed.id;
            printJson(output, { subscription: { state: 'snapshot', cursor, paused: state.paused, stopping: state.stopping, gap: state.gap } });
          } else if (acceptStreamCursor(cursor, parsed.id)) {
            cursor = parsed.id;
            if (/^(control|runtime|tool)\./.test(parsed.event)) printJson(output, { event: { kind: parsed.event, seq: id.seq, payload } });
          }
        }
      }
      if (!controller.signal.aborted) {
        streamOpen = false;
        printJson(output, { subscription: { state: 'closed', cursor } });
      }
    } catch (error) {
      if (stream === controller) streamOpen = false;
      if (!controller.signal.aborted) printJson(output, { subscription: { state: 'error', cursor, error: error instanceof Error ? error.message : String(error) } });
    } finally {
      if (stream === controller) stream = undefined;
    }
  };
  const eventState = () => ({ state: stream ? (streamOpen ? 'open' : 'connecting') : 'disconnected', cursor });

  const command = async (words: string[]): Promise<{ exit?: boolean }> => {
    const [verb, subverb, ...rest] = words;
    if (!verb || verb === 'help') {
      printJson(output, { commands: [
        'help', 'status', 'doctor', 'pair <code>',
        'goal show [id]', 'goal set <id> <text>', 'goal revise <id> <revision> <change>',
        'workspace consult', 'workspace cancel <consultId>',
        'message <text>', 'checkpoint-message <goalId> <revision> <text>', 'resume-message <goalId> <revision> <requestId> <payloadHash> <text>',
        'chat <text>', 'arm', 'disarm', 'pause', 'resume', 'recover', 'stop', 'save',
        'cancel <executionId>', 'executions', 'effects [executionId]', 'events [cursor] [limit]',
        'places', 'provider', 'capabilities', 'config',
        'subscribe [cursor]', 'disconnect', 'reconnect', 'stream',
        'quit (detach CLI; does not stop the Runtime)', 'shutdown (send quit to the Runtime)',
      ], note: 'All writes go through the serving ControlService. Use shutdown to stop the Runtime.' });
      return {};
    }
    if (verb === 'quit' || verb === 'exit') { printJson(output, { quit: true, runtimeStopped: false, note: 'CLI detached; the Runtime is still running. Use shutdown to stop it.' }); return { exit: true }; }
    if (verb === 'pair') { printJson(output, await pair(subverb ?? '')); return {}; }
    if (verb === 'disconnect' || verb === 'unsubscribe') { disconnect('command'); return {}; }
    if (verb === 'reconnect' || verb === 'subscribe') {
      if (stream) disconnect('reconnect');
      // The subscription runs until it is disconnected; the REPL must keep accepting commands.
      void connect(subverb && parseStreamCursor(subverb) ? subverb : cursor);
      return {};
    }
    if (verb === 'stream' || verb === 'subscription') { printJson(output, { stream: eventState() }); return {}; }
    if (verb === 'shutdown' || verb === 'runtime-quit') { printJson(output, (await postCommand('quit', {})).body); return {}; }
    const paths: Record<string, string> = {
      status: '/api/v1/status', state: '/api/v1/status', executions: '/api/v1/executions', places: '/api/v1/places',
      provider: '/api/v1/provider', capabilities: '/api/v1/capabilities', config: '/api/v1/config',
    };
    if (paths[verb] && !subverb) { printJson(output, (await request('GET', paths[verb]!)).body); return {}; }
    if (verb === 'doctor') {
      // Compose the serving Runtime's real capability/status/provider views rather than
      // printing a static answer. A full doctor report requires the Runtime itself.
      const [capabilities, status, provider] = await Promise.all([
        request('GET', '/api/v1/capabilities'), request('GET', '/api/v1/status'), request('GET', '/api/v1/provider'),
      ]);
      printJson(output, { capabilities: capabilities.body, status: status.body, provider: provider.body });
      return {};
    }
    if (verb === 'effects') {
      const query = subverb ? `?executionId=${encodeURIComponent(subverb)}` : '';
      printJson(output, (await request('GET', `/api/v1/effects${query}`)).body); return {};
    }
    if (verb === 'events') {
      const at = subverb && /^\d+$/.test(subverb) ? subverb : '0';
      const limit = rest[0] && /^\d+$/.test(rest[0]) ? rest[0] : '100';
      printJson(output, (await request('GET', `/api/v1/events?cursor=${encodeURIComponent(at)}&limit=${limit}`)).body); return {};
    }
    if (verb === 'goal' && subverb === 'show') {
      const body = (await request('GET', '/api/v1/goals')).body as unknown;
      printJson(output, rest[0] && Array.isArray(body) ? (body as Array<{ goal_id?: string }>).filter(goal => goal.goal_id === rest[0]) : body);
      return {};
    }
    if (verb === 'goal' && subverb === 'set') {
      if (!rest[0] || rest.length < 2 || !rest.slice(1).join(' ').trim()) throw new Error('usage: goal set <id> <text>');
      const existing = await readGoal(rest[0]);
      printJson(output, (await postCommand('goal.set', { goalId: rest[0], text: rest.slice(1).join(' ') }, existing?.revision)).body);
      return {};
    }
    if (verb === 'goal' && subverb === 'revise') {
      if (!rest[0] || rest[1] === undefined || rest.length < 3) throw new Error('usage: goal revise <id> <revision> <change>');
      const revision = Number(rest[1]);
      if (!Number.isInteger(revision) || revision < 0) throw new Error('usage: goal revise <id> <revision> <change>');
      printJson(output, (await postCommand('goal.revise', { goalId: rest[0], expectedRevision: revision, change: rest.slice(2).join(' ') }, revision)).body);
      return {};
    }
    if (verb === 'checkpoint-message' || verb === 'resume-message') {
      const goalRevision = Number(rest[0]);
      const resume = verb === 'resume-message';
      const text = rest.slice(resume ? 3 : 1).join(' ');
      if (!subverb || !/^\d+$/.test(rest[0] ?? '') || !Number.isSafeInteger(goalRevision) || !text.trim()
        || (resume && (!rest[1] || !/^[a-f0-9]{64}$/.test(rest[2] ?? '')))) throw new Error('invalid-model-continuation-command');
      printJson(output, (await postCommand('message', { text, goalId: subverb, goalRevision,
        ...(resume ? { resume: { requestId: rest[1], payloadHash: rest[2] } } : { checkpoint: true }),
      })).body);
      return {};
    }
    if (verb === 'workspace') {
      if (subverb === 'consult' && rest.length === 0 || subverb === 'cancel' && rest.length === 1 && WorkspaceConsultIdSchema.safeParse(rest[0]).success) {
        const local = new URL(baseUrl);
        if (local.protocol !== 'http:' || local.hostname !== '127.0.0.1' || local.username || local.password || local.pathname !== '/' || local.search || local.hash || !sessionCookie) {
          throw new Error('workspace-paired-loopback-required');
        }
        const requestId = `${WorkspaceConsultIdPrefix}${randomUUID()}`;
        const response = await fetch(`${baseUrl}/api/v1/commands`, {
          method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...authHeaders(true) },
          body: JSON.stringify({ requestId, command: subverb === 'cancel' ? 'workspace.consult.cancel' : 'workspace.consult', payload: subverb === 'cancel' ? { consultId: rest[0] } : {} }),
        });
        printJson(output, await response.json());
        return {};
      }
      throw new Error('usage: workspace consult | workspace cancel <consultId>');
    }
    if (verb === 'message' || verb === 'chat') {
      const text = [subverb, ...rest].filter(Boolean).join(' ');
      if (!text) throw new Error(`usage: ${verb} <text>`);
      printJson(output, (await postCommand(verb, { text })).body); return {};
    }
    if (['arm', 'disarm', 'pause', 'resume', 'recover', 'stop', 'save'].includes(verb)) { printJson(output, (await postCommand(verb, {})).body); return {}; }
    if (verb === 'cancel') {
      if (!subverb) throw new Error('usage: cancel <executionId>');
      printJson(output, (await postCommand('cancel', { executionId: subverb })).body); return {};
    }
    throw new Error(`unknown-command:${verb}`);
  };

  if (options.pairCode) {
    try { printJson(output, await pair(options.pairCode)); }
    catch (error) { printJson(output, { command: 'pair', error: error instanceof Error ? error.message : String(error) }); }
  }
  if (options.subscribe !== false) void connect();
  const abortListener = () => { disconnect('signal'); };
  options.signal?.addEventListener('abort', abortListener, { once: true });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      const words = parseWords(line);
      try { const outcome = await command(words); if (outcome.exit) break; }
      catch (error) {
        if (words[0] === 'workspace') printJson(output, { command: 'workspace', error: 'workspace-command-failed' });
        else printJson(output, { command: words.join(' '), error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally {
    rl.close();
    if (stream) { const controller = stream; stream = undefined; controller.abort(); }
    options.signal?.removeEventListener('abort', abortListener);
  }
}
async function listenServer(server: import('fastify').FastifyInstance, host: string, port: number) {
  await server.listen({ port, host });
  const address = server.server.address(); if (!address || typeof address === 'string') throw new Error('server-address-unavailable'); return `http://${host}:${address.port}`;
}
export type ServePairingResolution = { pairingCode?: string; generated: boolean };

/**
 * Resolve the pairing code before a serving Runtime takes the storage lock. A generated code is
 * only usable when it can be shown to the owning terminal; non-interactive stdout therefore
 * requires an explicit code instead of silently starting an unpaired, unreachable daemon.
 */
export function resolveServePairingCode(input: { pairing: boolean; explicit?: string; isTty: boolean; generate?: () => string }): ServePairingResolution {
  if (!input.pairing) return { generated: false };
  if (input.explicit !== undefined) {
    if (!input.explicit.trim()) throw new Error('pairing-code-invalid');
    return { pairingCode: input.explicit, generated: false };
  }
  if (!input.isTty) throw new Error('pairing-code-required:non-tty');
  return { pairingCode: (input.generate ?? generatePairingCode)(), generated: true };
}

export type ServeProviderReport = {
  requested: 'openai' | 'anthropic';
  model?: string;
  configured: boolean;
  networkEnabled: boolean;
  transport: string;
};

export type ServeStartupFields = {
  url: string;
  profile: string;
  db: string;
  pairing: boolean;
  fixture?: 'loopback-player';
  cliBearer?: string;
  webRoot?: string;
  config?: { path: string; profile: string | null; allowModelNetwork: boolean };
  provider?: ServeProviderReport;
};

/** Startup JSON. A generated pairing code is disclosed only to an interactive TTY. */
export function buildServeStartupDocument(fields: ServeStartupFields, options: { generatedPairingCode?: string; isTty: boolean }): string {
  const emitGeneratedCode = Boolean(options.generatedPairingCode) && options.isTty;
  const document = {
    listening: fields.url,
    profile: fields.profile,
    db: fields.db,
    pairing: fields.pairing,
    ...(fields.fixture ? { fixture: fields.fixture } : {}),
    ...(emitGeneratedCode ? { pairingCode: options.generatedPairingCode } : {}),
    cliAccess: fields.cliBearer ? 'bearer-configured' : fields.pairing ? 'pair-with-code' : 'loopback-open',
    webRoot: fields.webRoot ?? './dist/web',
    ...(fields.config ? { config: fields.config } : {}),
    ...(fields.provider ? { provider: fields.provider } : {}),
  };
  const redacted = redact(document) as Record<string, unknown>;
  // `pairingCode` is a redaction key by design; restore only the intentional TTY disclosure.
  if (emitGeneratedCode) redacted.pairingCode = options.generatedPairingCode;
  return JSON.stringify(redacted);
}

export async function runServe(options: { db?: string; host?: string; port?: string; profile?: string; pairing?: boolean; pairingCode?: string; cliBearer?: string; webRoot?: string; allowedOrigin?: string; config?: string; provider?: string; model?: string; baseUrl?: string; apiKey?: string; loopbackPlayer?: boolean; fixtureDisconnectOnWalk?: string; fixtureAutoReconnect?: boolean; workspaceNoteStdin?: boolean; noteServerProfile?: string; noteAccount?: string; noteWorld?: string; noteDimension?: string }) {
  const configPath = options.config ? resolve(options.config) : undefined;
  const profileConfig = configPath ? loadProfileConfig(configPath, 'serve') : undefined;
  const db = options.db ?? (options.loopbackPlayer ? ':memory:' : process.env.MINECRAFT_AGENT_DB ?? '/tmp/minecraft-agent.sqlite');
  const host = options.host ?? '127.0.0.1';
  const profile = options.profile ?? profileConfig?.profile ?? 'simulated';
  const pairing = options.pairing ?? true;
  if (profile === 'client-offline' && (host !== '127.0.0.1' || !pairing)) throw new Error('client-offline-requires-paired-loopback-control');
  if (profile !== 'client-offline' && profileConfig && Object.keys(profileConfig).some(key => key !== 'profile' && key !== 'allowModelNetwork')) {
    throw new Error('client-offline-config-requires-client-offline-profile');
  }
  const isTty = process.stdout.isTTY === true;
  const codes = resolveServePairingCode({ pairing, isTty, explicit: options.pairingCode ?? process.env.MINECRAFT_AGENT_PAIRING_CODE });
  const cliBearer = options.cliBearer ?? process.env.MINECRAFT_AGENT_CLI_TOKEN;
  const allowModelNetwork = profileConfig?.allowModelNetwork === true;
  const provider = options.provider;
  if (provider !== undefined && provider !== 'openai' && provider !== 'anthropic') throw new Error('config-invalid:provider');
  if (provider && !allowModelNetwork) throw new Error('model-network-gate-disabled');
  if (!provider && allowModelNetwork) throw new Error('model-provider-required');
  const apiKey = options.apiKey ?? process.env.MINECRAFT_AGENT_MODEL_API_KEY;
  if (provider && !apiKey?.trim()) throw new Error('model-provider-not-configured');
  if (provider && !options.model?.trim()) throw new Error('model-id-required');
  if (options.loopbackPlayer && (profile !== 'simulated' || host !== '127.0.0.1' || allowModelNetwork || provider)) {
    throw new Error('loopback-player-requires-local-simulated-profile');
  }
  const disconnectOnWalk = options.fixtureDisconnectOnWalk === undefined ? undefined : Number(options.fixtureDisconnectOnWalk);
  if (disconnectOnWalk !== undefined && (!options.loopbackPlayer || !Number.isSafeInteger(disconnectOnWalk) || disconnectOnWalk < 1)) {
    throw new Error('invalid-loopback-player-disconnect-step');
  }
  if (options.fixtureAutoReconnect && !options.loopbackPlayer) throw new Error('fixture-auto-reconnect-requires-loopback-player');
  let note: { scopeKey: string; text: string } | undefined;
  const scopeFields = [options.noteServerProfile, options.noteAccount, options.noteWorld, options.noteDimension];
  if (options.workspaceNoteStdin) {
    if (!options.loopbackPlayer || !pairing || host !== '127.0.0.1' || profile !== 'simulated' || allowModelNetwork || provider || options.model !== undefined || options.baseUrl !== undefined) {
      throw new Error('workspace-note-requires-paired-offline-loopback');
    }
    if (!scopeFields.every(value => typeof value === 'string' && value.length <= 128 && /^[a-zA-Z0-9_.:/-]+$/.test(value))) throw new Error('workspace-note-scope-required');
    const scope = resolveStableScope({ serverProfileId: options.noteServerProfile, accountId: options.noteAccount, worldGenerationId: options.noteWorld, dimension: options.noteDimension });
    if (scope.status !== 'resolved') throw new Error('workspace-note-scope-required');
    note = { scopeKey: canonicalScopeKey(scope.scope), text: await readWorkspaceNote(process.stdin) };
  } else if (scopeFields.some(field => field !== undefined)) throw new Error('workspace-note-stdin-required');
  const clientOffline = profile === 'client-offline' ? createClientOfflineBridge(profileConfig) : undefined;
  const runtime = options.loopbackPlayer ? createLoopbackPlayer(db, { disconnectOnWalk, autoReconnect: options.fixtureAutoReconnect }).runtime : createRuntime({
    profile: profile as 'simulated' | 'simulated-3d' | 'client-offline', db,
    allowModelNetwork, modelProvider: provider, model: options.model, baseUrl: options.baseUrl, apiKey,
    ...clientOffline,
  });
  let server: ReturnType<typeof createControlServer> | undefined;
  try {
    if (provider && (!runtime.providerMetadata.configured || !runtime.providerMetadata.networkEnabled)) {
      throw new Error('model-provider-not-configured');
    }
    server = createControlServer(runtime, { host, pairing, pairingCode: codes.pairingCode, cliBearer, webRoot: options.webRoot, allowedOrigin: options.allowedOrigin });
    await runtime.start();
    if (note) {
      runtime.control.allowWorkspaceNote(note.scopeKey, note.text);
      note = undefined;
    }
    const url = await listenServer(server, host, Number(options.port ?? 3000));
    console.log(buildServeStartupDocument({
      url, profile, db, pairing, cliBearer, webRoot: options.webRoot,
      ...(options.loopbackPlayer ? { fixture: 'loopback-player' as const } : {}),
      config: configPath ? { path: configPath, profile: profileConfig?.profile ?? null, allowModelNetwork } : undefined,
      provider: provider ? { requested: provider, ...runtime.providerMetadata, networkEnabled: runtime.providerMetadata.networkEnabled === true } : undefined,
    }, {
      isTty, generatedPairingCode: codes.generated ? codes.pairingCode : undefined,
    }));
    await new Promise<void>(resolve => {
      const finish = () => {
        clearInterval(timer);
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        resolve();
      };
      const timer = setInterval(() => { if (runtime.control.status().stopping) finish(); }, 25);
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
  } finally {
    try { await server?.close(); } finally {
      const shutdown = await runtime.close();
      if (!shutdown.complete) throw new Error(`runtime-shutdown-uncertain:${shutdown.uncertain.join(',')}`);
    }
  }
}

export type BridgeArmSupervisor = { request<T = unknown>(command: 'arm' | 'status', payload?: unknown): Promise<T> };

export type BridgeArmReport = {
  requested: boolean;
  admissionOpen: boolean;
  result?: unknown;
  error?: string;
};

/**
 * Send `arm` only when explicitly requested, then re-read the service status so the caller
 * reports the actual admission state instead of assuming the request succeeded.
 */
export async function armBridgeService(supervisor: BridgeArmSupervisor, requested: boolean): Promise<BridgeArmReport> {
  if (!requested) return { requested: false, admissionOpen: false };
  let result: unknown;
  let error: string | undefined;
  try {
    // The literal `arm` request is only sent when the operator passed --arm.
    result = await supervisor.request('arm', { reason: 'cli-arm' });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const status = await supervisor.request<{ admissionOpen?: unknown }>('status').catch(() => undefined);
  return {
    requested: true,
    admissionOpen: status?.admissionOpen === true,
    ...(error === undefined ? { result } : { error }),
  };
}

export type BridgeServiceCommandOptions = {
  entryUrl?: URL;
  /** Explicit operator arming after start. Never enabled implicitly. */
  arm?: boolean;
  /** Truthful reporting of which target the relay child was configured with. */
  source?: 'loopback-fixture' | 'configured-target';
  target?: { host: string; port: number };
  network?: string;
  /**
   * Fork replacement for tests. It receives the effective child config so a regression can
   * prove exactly what crosses the process boundary. Production always forks the real entry.
   */
  spawn?: (config: BridgeServiceChildConfig) => ChildProcessLike;
};

/**
 * The child config also carries the caller's target provenance. The service entry only reads
 * the documented `BridgeServiceEntryConfig` fields, but keeping the provenance here lets the
 * CLI report the same truthful profile/network/source it actually started with instead of
 * inventing defaults.
 */
export type BridgeServiceChildConfig = BridgeServiceEntryConfig & {
  source?: 'loopback-fixture' | 'configured-target';
};

/**
 * Run the P09 bridge-service orchestration from the CLI (not just a bare raw relay).
 * This is a real service child + relay child; the caller supplies the relay target so service
 * mode can use the configured upstream while fixture mode keeps its loopback echo. No real
 * client body is invented.
 */
export async function runBridgeServiceCommand(config: BridgeServiceEntryConfig, options: BridgeServiceCommandOptions = {}): Promise<Record<string, unknown>> {
  // Carry the caller's real labels into the child. Never substitute 'client-offline' or a
  // 'disabled' network here: an omitted profile stays omitted and the child reports
  // `unspecified`; an omitted network is derived from the relay gate it was actually given.
  const serviceConfig: BridgeServiceChildConfig = {
    ...config,
    ...(options.network === undefined ? {} : { network: options.network }),
    ...(options.source === undefined ? {} : { source: options.source }),
  };
  const supervisor = new ProcessSupervisor({
    spawn: () => (options.spawn ?? (() => spawnBridgeServiceProcess(serviceConfig, options.entryUrl ? { entryUrl: options.entryUrl } : {})))(serviceConfig),
    ipcTimeoutMs: 10_000,
  });
  try {
    await supervisor.start();
    const sessionEpoch = await supervisor.waitForHello(10_000);
    let status: Record<string, unknown> | undefined;
    const readyUntil = performance.now() + 2_000;
    do {
      status = await supervisor.request<Record<string, unknown>>('status').catch(() => undefined);
      if (status?.state === 'running' || status?.state === 'degraded' || status?.state === 'failed' || status?.state === 'stopped') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (performance.now() < readyUntil);
    const arming = await armBridgeService(supervisor, options.arm === true);
    // Re-read status after arming so the result reflects what actually happened.
    if (options.arm) status = await supervisor.request<Record<string, unknown>>('status').catch(() => status);
    const shutdown = await supervisor.request<{ stopped: boolean }>('shutdown').catch(error => ({ stopped: false, error: error instanceof Error ? error.message : String(error) }));
    // A service that never confirmed running/degraded must not be reported as a normal result:
    // the CLI would otherwise exit 0 while the child never became usable. The supervisor wait
    // above stays bounded; this is the explicit failure gate after that wait.
    if (status?.state !== 'running' && status?.state !== 'degraded') {
      throw new Error(`bridge-service-not-ready:${typeof status?.state === 'string' ? status.state : 'unknown'}`);
    }
    return {
      mode: 'service',
      orchestration: 'bridge-service',
      source: options.source ?? 'unspecified',
      network: options.network ?? config.network ?? (config.relay.allowMinecraftUpstream ? 'upstream-explicit' : 'disabled'),
      ...(options.target ? { target: { ...options.target, source: options.source ?? 'loopback-fixture' } } : {}),
      arm: { ...arming, ...(status?.admissionOpen === undefined ? {} : { admissionOpen: status.admissionOpen === true }) },
      // There is no real Minecraft client process/world in this environment. Report the boundary
      // instead of substituting a simulated body for a live one.
      boundary: 'client-body-unavailable',
      liveCompatibility: 'not-verified',
      sessionEpoch,
      status: status ?? null,
      shutdown,
    };
  } finally {
    await supervisor.stop().catch(() => undefined);
  }
}

export type BridgeMode = 'fixture' | 'inspect' | 'service' | 'live' | 'play-replay';
export type BridgeCommandOptions = { config?: string; mode?: string; input?: string; arm?: boolean; output?: (value: unknown) => void };
export type BridgeFixtureUpstream = { port: number; close(): Promise<void> };
export type BridgeCommandDependencies = {
  runService?: typeof runBridgeServiceCommand;
  fixtureUpstream?: () => Promise<BridgeFixtureUpstream>;
};

/** Service mode connects to the operator-configured target; a missing target is an error. */
export function bridgeServiceTarget(config: ProfileConfig): { host: string; port: number } {
  if (config.targetHost === undefined || config.targetPort === undefined) throw new Error('config-key-missing:targetHost-or-targetPort');
  return { host: config.targetHost, port: config.targetPort };
}

async function startEchoUpstream(): Promise<BridgeFixtureUpstream> {
  const upstream = net.createServer(socket => { socket.on('data', chunk => socket.write(chunk)); });
  await new Promise<void>((resolve, reject) => { upstream.once('error', reject); upstream.listen(0, '127.0.0.1', resolve); });
  return {
    port: (upstream.address() as import('node:net').AddressInfo).port,
    close: () => new Promise<void>(resolve => upstream.close(() => resolve())),
  };
}

/**
 * Bridge modes with one strict loader. Fixture mode always uses a loopback echo target that is
 * reported as fixture, never the configured real target; service mode is the only mode that
 * uses targetHost/targetPort. The upstream gate must be explicitly true in both modes.
 */
export async function runBridgeCommand(options: BridgeCommandOptions = {}, deps: BridgeCommandDependencies = {}): Promise<void> {
  const mode = (options.mode ?? 'fixture') as BridgeMode;
  const write = options.output ?? ((value: unknown) => console.log(JSON.stringify(redact(value))));
  if (!['fixture', 'inspect', 'service', 'live', 'play-replay'].includes(mode)) throw new Error('invalid-bridge-mode');
  if (options.arm && mode !== 'service') throw new Error('arm-requires-service-mode');
  if (mode === 'play-replay') {
    if (options.config || !options.input) throw new Error('play-replay-requires-input-only');
    write(runPlayReplay(options.input));
    return;
  }
  if (options.input) throw new Error('input-requires-play-replay-mode');
  // The default command is the offline fixture. `client-offline.example.json` has the
  // upstream gate closed by design, so it can never run the default mode; the dedicated
  // fixture config is the only shipped file whose true gate authorizes the loopback echo.
  const file = resolve(options.config ?? 'configs/bridge-fixture.example.json');
  const config = loadProfileConfig(file, 'bridge');
  const profile = getGameVersionProfile();
  const configuredTarget = config.targetHost !== undefined && config.targetPort !== undefined
    ? { host: config.targetHost, port: config.targetPort }
    : undefined;
  const configReport = {
    path: file,
    profile: config.profile ?? null,
    allowMinecraftUpstream: config.allowMinecraftUpstream ?? false,
    ...(configuredTarget ? { target: configuredTarget } : {}),
    ...(config.listenHost === undefined ? {} : { listenHost: config.listenHost }),
    ...(config.listenPort === undefined ? {} : { listenPort: config.listenPort }),
    ...(config.rewriteHandshake === undefined ? {} : { rewriteHandshake: config.rewriteHandshake }),
    ...(config.handshakeLimitBytes === undefined ? {} : { handshakeLimitBytes: config.handshakeLimitBytes }),
    ...(config.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: config.handshakeTimeoutMs }),
  };

  if (mode === 'live') {
    if (config.allowMinecraftUpstream !== true) throw new Error('live-mode-requires-explicit-upstream-gate');
    throw new Error('live-mode-requires-real-client-environment');
  }
  if (mode === 'inspect') {
    write({
      mode, source: 'fixture', network: 'disabled',
      profile: versionProfileSummary(profile), protocol: { legacyCodecFixture: minecraftDataSummary(), target: profile },
      target: configuredTarget ? { ...configuredTarget, source: 'configured-target', connected: false } : null,
      config: configReport,
    });
    return;
  }
  if (mode === 'service') {
    if (config.allowMinecraftUpstream !== true) throw new Error('service-mode-requires-explicit-upstream-gate');
    const target = bridgeServiceTarget(config);
    // This config is also handed to the service child, so it carries the real loaded profile
    // instead of leaving the child to guess or report `unspecified` for a known profile.
    const serviceConfig: BridgeServiceChildConfig = {
      relay: {
        listenHost: config.listenHost ?? '127.0.0.1',
        listenPort: config.listenPort ?? 0,
        targetHost: target.host,
        targetPort: target.port,
        allowMinecraftUpstream: true,
        heartbeatMs: 60,
        ...(config.rewriteHandshake === undefined ? {} : { rewriteHandshake: config.rewriteHandshake }),
        ...(config.handshakeLimitBytes === undefined ? {} : { handshakeLimitBytes: config.handshakeLimitBytes }),
        ...(config.handshakeTimeoutMs === undefined ? {} : { handshakeTimeoutMs: config.handshakeTimeoutMs }),
      },
      observer: { enabled: true },
      ...(config.profile === undefined ? {} : { profile: config.profile }),
      network: 'upstream-explicit',
      source: 'configured-target',
      shutdownGraceMs: 1_000, helloTimeoutMs: 5_000, maxRestarts: 1, backoffBaseMs: 10, maxIpcMessages: 256,
    };
    const result = await (deps.runService ?? runBridgeServiceCommand)(serviceConfig, { arm: options.arm === true, source: 'configured-target', target, network: 'upstream-explicit' });
    write({ ...result, profile: versionProfileSummary(profile), protocol: { legacyCodecFixture: minecraftDataSummary(), target: profile }, config: configReport });
    return;
  }

  // Fixture: the configured target is deliberately not used. The loopback echo is reported
  // as the fixture target so it can never be mistaken for a live server connection.
  if (config.allowMinecraftUpstream !== true) throw new Error('fixture-mode-requires-explicit-upstream-gate');
  const upstream = await (deps.fixtureUpstream ?? startEchoUpstream)();
  const relay = createRawTcpRelay({ listenHost: '127.0.0.1', listenPort: 0, targetHost: '127.0.0.1', targetPort: upstream.port, allowMinecraftUpstream: true });
  try {
    await relay.start();
    const client = net.createConnection(relay.address.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
    const payload = Buffer.from('furevercraft-relay-fixture');
    const response = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      client.on('data', chunk => { chunks.push(Buffer.from(chunk)); if (Buffer.concat(chunks).length >= payload.length) resolve(Buffer.concat(chunks)); });
      client.once('error', reject);
    });
    client.write(payload);
    const echoed = await response;
    client.end();
    if (!echoed.equals(payload)) throw new Error('relay-fixture-byte-mismatch');
    write({
      mode, source: 'fixture', network: 'loopback-only',
      target: { host: '127.0.0.1', port: upstream.port, source: 'loopback-fixture' },
      ...(configuredTarget ? { configuredTarget: { ...configuredTarget, used: false } } : {}),
      profile: versionProfileSummary(profile), protocol: { legacyCodecFixture: minecraftDataSummary(), target: profile },
      scenario: { transport: 'raw-tcp', echoBytes: echoed.length, byteEquality: true, termination: 'none' },
      sessions: relay.sessions().length,
      config: configReport,
    });
  } finally {
    await relay.stop();
    await upstream.close();
  }
}

export type DoctorCommandOptions = { profile?: string; db?: string; generatedAt?: number };

/**
 * With a file, inspect only persisted data. Without a file, probe an ephemeral
 * profile using the same composition as serve with external capabilities disabled.
 */
export function runDoctorCommand(options: DoctorCommandOptions = {}): DoctorReport {
  if (options.db !== undefined) return collectDatabaseDoctorReport(options.db, options);
  const profile = options.profile ?? 'simulated';
  if (profile !== 'simulated' && profile !== 'simulated-3d' && profile !== 'client-offline') {
    return unavailableDoctorReport({ profile: 'unknown', reason: 'unsupported-profile', generatedAt: options.generatedAt });
  }
  let runtime: ReturnType<typeof createRuntime> | undefined;
  try {
    runtime = createRuntime({ profile, ...(profile === 'client-offline' ? createClientOfflineBridge() : {}) });
    return collectDoctorReport(runtime, options);
  } catch {
    return unavailableDoctorReport({ profile, reason: runtime ? 'runtime-diagnostic-read-failed' : 'runtime-assembly-failed', generatedAt: options.generatedAt });
  } finally {
    runtime?.close();
  }
}

export type TraceExportCommandOptions = {
  db?: string;
  cursor?: string;
  maxRecords?: number;
  maxRecordBytes?: number;
  maxBytes?: number;
  retentionMs?: number;
  maxEffects?: number;
};

export function runTraceExportCommand(options: TraceExportCommandOptions = {}) {
  // Diagnostics must never invent an empty in-memory database: without an explicit path the
  // export is meaningless and a read-only store cannot be opened (FEC-58).
  const db = options.db ?? process.env.MINECRAFT_AGENT_DB;
  if (!db) throw new Error('trace-export-requires-db');
  if (db === ':memory:') throw new Error('trace-export-requires-file');
  const store = new SQLiteStore(db, { readonly: true });
  try {
    return exportTraceFromStore(store, {
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.maxRecords === undefined ? {} : { maxRecords: options.maxRecords }),
      ...(options.maxRecordBytes === undefined ? {} : { maxRecordBytes: options.maxRecordBytes }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
      ...(options.maxEffects === undefined ? {} : { maxEffects: options.maxEffects }),
    });
  } finally {
    store.close();
  }
}

export type TraceReplayCommandOptions = { cursor?: string; limits?: ReplayLimits };

export function runTraceReplayCommand(document: unknown, options: TraceReplayCommandOptions = {}) {
  return replayTrace(document as Parameters<typeof replayTrace>[0], {
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
}

const numberOption = (name: string, value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid-${name}`);
  return parsed;
};

export function main(argv = process.argv) {
  const removed = removedCredentialFlag(argv);
  if (removed) {
    // Fail closed with an actionable migration message. The flag value is never echoed.
    console.error(JSON.stringify(redact({
      error: 'credential-flag-removed',
      flag: removed,
      message: `The ${removed} flag is no longer accepted because secrets in argv are visible to other processes. Use the corresponding environment variable or --token-file, --pair-code-file, or --api-key-file.`,
    })));
    process.exitCode = 2;
    return Promise.resolve();
  }
  const program = new Command();
  program.name('minecraft-agent').option('--profile <profile>', 'profile', 'simulated').option('--db <path>', 'SQLite path');
  program.command('demo').option('--db <path>').option('--scenario <scenario>').action((options) => { void runDemo(options.db, options.scenario); });
  program.command('serve').option('--db <path>').option('--config <path>', 'strict serve profile config').option('--host <host>', 'bind host', '127.0.0.1').option('--port <port>', 'bind port', '3000')
    .option('--loopback-player', 'run an offline player fixture with synthetic protocol peers and a fake input sink')
    .option('--workspace-note-stdin', 'one bounded UTF-8 local reference note from stdin; paired offline loopback only')
    .option('--note-server-profile <id>', 'authorize note for exactly this server profile')
    .option('--note-account <id>', 'authorize note for exactly this account')
    .option('--note-world <id>', 'authorize note for exactly this world generation')
    .option('--note-dimension <id>', 'authorize note for exactly this dimension')
    .option('--fixture-disconnect-on-walk <n>', 'drop the local fixture connection on the nth walk dispatch')
    .option('--fixture-auto-reconnect', 'reconnect the local fixture when its observation stream is lost')
    .option('--no-pairing', 'disable local pairing (loopback-open development mode)')
    .option('--pair-code-file <path>', 'read the fixed pairing code from a file (never argv)')
    .option('--token-file <path>', 'read the CLI bearer token from a file (never argv)')
    .option('--web-root <path>', 'static build directory', './dist/web')
    .option('--allowed-origin <origin>', 'extra development origin allowed for the web UI')
    .option('--provider <id>', 'openai or anthropic')
    .option('--model <model>', 'provider model identifier')
    .option('--base-url <url>', 'provider API root')
    .option('--api-key-file <path>', 'read the model API key from a file')
    .action((_options, command) => {
      const options = command.optsWithGlobals();
      if (command.parent?.getOptionValueSource('profile') === 'default') delete options.profile;
      const pairingCode = options.pairCodeFile ? readSecretFile(options.pairCodeFile, 'pairing-code') : process.env.MINECRAFT_AGENT_PAIRING_CODE;
      const cliBearer = options.tokenFile ? readSecretFile(options.tokenFile, 'cli-token') : process.env.MINECRAFT_AGENT_CLI_TOKEN;
      const apiKey = options.apiKeyFile ? readSecretFile(options.apiKeyFile, 'model-api-key') : undefined;
      return runServe({ ...options, pairingCode, cliBearer, apiKey });
    });
  program.command('attach').requiredOption('--url <url>')
    .option('--token-file <path>', 'read the CLI bearer token from a file (defaults to MINECRAFT_AGENT_CLI_TOKEN)')
    .option('--pair-code-file <path>', 'read a local one-time pairing code from a file (defaults to MINECRAFT_AGENT_PAIRING_CODE)')
    .option('--cursor <cursor>', 'initial event cursor', '0')
    .option('--no-subscribe', 'do not open the event/state subscription automatically')
    .action(options => {
      const token = options.tokenFile ? readSecretFile(options.tokenFile, 'cli-token') : process.env.MINECRAFT_AGENT_CLI_TOKEN;
      const pairCode = options.pairCodeFile ? readSecretFile(options.pairCodeFile, 'pairing-code') : process.env.MINECRAFT_AGENT_PAIRING_CODE;
      return runAttach(options.url, {}, { token, pairCode, subscribe: options.subscribe, cursor: options.cursor });
    });
  program.command('status').option('--db <path>').action((options, command) => {
    const db = options.db ?? command.optsWithGlobals().db ?? process.env.MINECRAFT_AGENT_DB;
    console.log(JSON.stringify(redact(runStatusCommand({ db }))));
  });
  program.command('doctor').option('--db <path>').action((options, command) => {
    const profile = command.parent?.opts().profile ?? 'simulated';
    const db = options.db ?? command.parent?.opts().db;
    console.log(JSON.stringify(redact(runDoctorCommand({ profile, db }))));
  });
  program.command('bridge')
    .option('--config <path>', 'profile config')
    .option('--mode <mode>', 'fixture|inspect|service|live|play-replay', 'fixture')
    .option('--input <path>', 'offline PLAY packet fixture JSON for play-replay mode')
    .option('--arm', 'request control admission after starting the bridge service')
    .action(options => runBridgeCommand(options));
  program.command('knowledge:import')
    .requiredOption('--root <directory>', 'local directory with reviewed sample files')
    .requiredOption('--manifest <path>', 'JSON evidence manifest with SHA-256 values')
    .option('--recheck <path>', 'independent manifest verification report')
    .option('--db <path>', 'existing runtime SQLite database')
    .option('--publish', 'publish and activate the verified release in SQLite')
    .action((_options, command) => {
      const options = command.optsWithGlobals();
      const result = runKnowledgeImportCommand({ ...options, db: options.db ?? process.env.MINECRAFT_AGENT_DB });
      console.log(JSON.stringify(redact(result)));
      if (result.status === 'failed') process.exitCode = 1;
    });
  program.command('goal:revise').requiredOption('--id <goalId>').requiredOption('--revision <revision>').requiredOption('--change <change>').option('--db <path>').action((options, command) => {
    const db = options.db ?? command.optsWithGlobals().db ?? process.env.MINECRAFT_AGENT_DB;
    console.log(JSON.stringify(redact(runGoalReviseCommand({ db, id: options.id, revision: Number(options.revision), change: options.change }))));
  });
  program.command('events').option('--cursor <cursor>', 'cursor', '0').option('--limit <limit>', 'limit', '100').option('--db <path>').action((options, command) => {
    const db = options.db ?? command.optsWithGlobals().db ?? process.env.MINECRAFT_AGENT_DB;
    console.log(JSON.stringify(redact(runEventsCommand({ db, cursor: options.cursor, limit: Number(options.limit) }))));
  });
  program.command('trace:export')
    .option('--db <path>')
    .option('--out <path>')
    .option('--cursor <cursor>', 'export events after this cursor', '0')
    .option('--max-records <n>', 'bounded event records (max 10000)', '1000')
    .option('--max-effects <n>', 'bounded effect rows (max 10000)', '1000')
    .option('--max-record-bytes <n>', 'bound per payload', '16384')
    .option('--max-bytes <n>', 'bounded total trace size', '4194304')
    .option('--retention-ms <n>', 'drop records older than this', '86400000')
    .action((options, command) => {
      // The root program also defines --db; commander stores the value on the parent,
      // so read globals as a fallback instead of silently using :memory:.
      const db = options.db ?? (command.optsWithGlobals().db as string | undefined);
      const document = runTraceExportCommand({
        ...(db ? { db } : {}),
        cursor: options.cursor,
        maxRecords: numberOption('max-records', options.maxRecords),
        maxEffects: numberOption('max-effects', options.maxEffects),
        maxRecordBytes: numberOption('max-record-bytes', options.maxRecordBytes),
        maxBytes: numberOption('max-bytes', options.maxBytes),
        retentionMs: numberOption('retention-ms', options.retentionMs),
      });
      const summary = {
        source: document.source,
        records: document.records.length,
        inputIntents: (document.inputIntents ?? []).length,
        effects: (document.effects ?? []).length,
        dropped: document.dropped ?? 0,
        truncated: document.truncated === true,
        policy: document.policy,
      };
      if (options.out) {
        writeFileSync(options.out, JSON.stringify(document));
        console.log(JSON.stringify(redact({ written: options.out, ...summary })));
      } else console.log(JSON.stringify(redact(document)));
    });
  program.command('trace:replay')
    .requiredOption('--file <path>')
    .option('--cursor <cursor>', 'replay only events after this cursor')
    .option('--max-records <n>', 'reject traces above this record count (max 10000)', String(TRACE_REPLAY_LIMITS.maxRecords))
    .option('--max-input-intents <n>', 'reject traces above this intent count (max 10000)', String(TRACE_REPLAY_LIMITS.maxInputIntents))
    .option('--max-effects <n>', 'reject traces above this effect count (max 1000)', String(TRACE_REPLAY_LIMITS.maxEffects))
    .option('--strict', 'exit 2 when the trace is not contiguous')
    .action((options) => {
      try {
        const document = JSON.parse(readTraceFile(options.file)) as unknown;
        const limits: ReplayLimits = {
          ...(options.maxRecords === undefined ? {} : { maxRecords: numberOption('max-records', options.maxRecords) }),
          ...(options.maxInputIntents === undefined ? {} : { maxInputIntents: numberOption('max-input-intents', options.maxInputIntents) }),
          ...(options.maxEffects === undefined ? {} : { maxEffects: numberOption('max-effects', options.maxEffects) }),
        };
        const result = runTraceReplayCommand(document, { ...(options.cursor === undefined ? {} : { cursor: options.cursor }), limits });
        console.log(JSON.stringify(redact(result)));
        if (options.strict && !result.contiguous) process.exitCode = 2;
      } catch (error) {
        console.log(JSON.stringify({ error: redact(error instanceof Error ? error.message : String(error)) }));
        process.exitCode = 1;
      }
    });
  program.action(() => { void runDemo(program.opts().db); });
  return program.parseAsync(argv);
}
if (process.argv[1]?.endsWith('main.js')) {
  void main().catch(error => {
    console.error(JSON.stringify({ error: redact(error instanceof Error ? error.message : String(error)) }));
    process.exitCode = 1;
  });
}

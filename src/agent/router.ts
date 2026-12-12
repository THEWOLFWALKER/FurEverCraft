import { raceAbort } from '../providers/shared.js';
import type { ModelContextProvider } from './model-context.js';
import { chatDeliveryEvidence, matchesBridgeScope, type ChatReceipt } from '../bridge/capabilities.js';
import { z } from 'zod';
import { nextId, type BodyContext } from '../contracts/index.js';
import { canonicalScopeKey, resolveStableScope } from '../contracts/context.js';
import type { ModelMessage, ModelProvider, ToolCall } from '../providers/scripted/index.js';
import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import type { SQLiteStore } from '../persistence/store.js';
import { Executor, leaseContextEpoch, type InputArbiter, type Progress } from '../execution/runtime.js';
import { skillRequiresInput, type AdmissionDecision, type ExecutionAdmission } from '../execution/admission.js';
import { ActionGateway, type ManagedEffect } from '../execution/action-gateway.js';
import type { EffectOutcome } from '../execution/effect-coordinator.js';
import { evaluatePreconditions } from '../skills/preconditions.js';
import { skillImplementations, type BeginSkillEffect, type SkillResult } from '../skills/skills.js';
import { findSkill, findSkills, skillManifests } from '../skills/registry.js';
import type { EventHub } from '../diagnostics/events.js';
import { redactError } from '../diagnostics/redaction.js';
import { MemoryService, createPlaceResolver, normalizeMemoryScope, scopeKey, type MemoryScope, type PlaceObservation } from '../autonomous/memory.js';
import { KnowledgeService, knowledgeToolDefinitions } from '../autonomous/knowledge.js';
import { getAttachedBodyAdapter, bodyStateFromObservation, matchesBodyObservation, currentBodyObservation, observationInventory, planarInventory, type BodyPort, type BodySource } from '../motor/contracts.js';
import type { MotorFactory } from '../motor/controller.js';
import type { SkillLifecycle } from '../skills/lifecycle.js';
import { syntheticCapture } from '../autonomous/bounds.js';

/**
 * Map the bridge body context (serverProfile/world/dimension) onto the durable
 * memory scope. `dimension` is the bridge's field name; memory stores `dimensionId`.
 */
export function memoryScopeOf(context: BodyContext): MemoryScope {
  return {
    serverProfileId: context.serverProfileId,
    ...(context.accountId ? { accountId: context.accountId } : {}),
    ...(context.worldGenerationId ? { worldGenerationId: context.worldGenerationId } : {}),
    dimensionId: context.dimension,
  };
}

/**
 * Body adapters label their observation source with `BodySource`
 * independently of how memory records a
 * `PlaceObservation` source (`server-observed` | `simulated` | ...). Map the body value onto the
 * memory vocabulary instead of widening the memory type: a server-witnessed body observation is
 * `server-observed` (a trusted source), and both simulated variants are `simulated`. The original
 * body source is preserved in the evidence reference, so the truthful distinction is not lost.
 */
function placeObservationSource(source: BodySource): PlaceObservation['source'] {
  if (source === 'observed-server') return 'server-observed';
  if (source === 'synthetic') return 'synthetic';
  return 'simulated';
}

export const ToolCallResultSchema = z.object({ callId: z.string(), name: z.string(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() });
export type ToolDefinition = { name: string; description: string; parameters: unknown };
const empty = { type: 'object', properties: {}, additionalProperties: false };
const plainChat = z.string().min(1).max(256).refine(text => Boolean(text.trim()) && !text.trimStart().startsWith('/') && !/[\u0000-\u001f\u007f]/.test(text));
export const defaultTools: ToolDefinition[] = [
  { name: 'get_state', description: 'Read current state. A 3D body reports world x/y/z, yaw/pitch and dimension; a legacy body is labelled legacy-2d and never reports a fabricated z.', parameters: empty },
  { name: 'get_inventory', description: 'Read inventory', parameters: empty },
  { name: 'query_local_world', description: 'Read known local cells (3D world cells when a BodyAdapter is attached, otherwise the legacy planar cells)', parameters: empty },
  { name: 'capture_view', description: 'Capture synthetic test frame', parameters: empty },
  { name: 'find_skills', description: 'Find available skills', parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } },
  { name: 'start_skill', description: 'Start a supported skill. navigate_to requires world x/y/z. place_one/look_at/dig_one remain legacy planar tools.', parameters: { type: 'object', properties: { skill: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' }, z: { type: 'integer' }, text: { type: 'string' }, ms: { type: 'integer' }, radius: { type: 'integer' }, block: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 16 }, placeId: { type: 'string' }, proposalId: { type: 'string' } }, required: ['skill'], additionalProperties: false } },
  { name: 'get_execution', description: 'Read execution status', parameters: { type: 'object', properties: { executionId: { type: 'string' } }, required: ['executionId'], additionalProperties: false } },
  { name: 'cancel_execution', description: 'Cancel execution', parameters: { type: 'object', properties: { executionId: { type: 'string' } }, required: ['executionId'], additionalProperties: false } },
  { name: 'read_events', description: 'Read diagnostic events from a cursor', parameters: { type: 'object', properties: { cursor: { type: 'string' }, filter: { type: 'string' }, limit: { type: 'integer' } }, additionalProperties: false } },
  { name: 'revise_goal', description: 'CAS update a goal', parameters: { type: 'object', properties: { goalId: { type: 'string' }, expectedRevision: { type: 'integer' }, change: { type: 'string' } }, required: ['goalId', 'expectedRevision', 'change'], additionalProperties: false } },
  { name: 'send_chat', description: 'Send an ordinary chat message. Slash commands use separate capabilities.', parameters: { type: 'object', properties: { text: { type: 'string', maxLength: 256 } }, required: ['text'], additionalProperties: false } },
  { name: 'query_memory', description: 'Query durable spatial and episodic memory in the current body scope', parameters: { type: 'object', properties: { limit: { type: 'integer' }, cursor: { type: 'string' } }, additionalProperties: false } },
  ...knowledgeToolDefinitions.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters as unknown })),
  { name: 'remember_place', description: 'Remember an observed place in the current body scope', parameters: { type: 'object', properties: { placeId: { type: 'string' }, payload: { type: 'object' } }, required: ['placeId','payload'], additionalProperties: false } },
];

const argsByTool: Record<string, z.ZodTypeAny> = {
  get_state: z.object({}), get_inventory: z.object({}), query_local_world: z.object({}), capture_view: z.object({}),
  find_skills: z.object({ query: z.string().optional() }),
  start_skill: z.union([
    z.object({ skill: z.literal('navigate_to'), x: z.number().int().finite(), y: z.number().int().finite(), z: z.number().int().finite(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('place_one'), x: z.number().int().finite(), y: z.number().int().finite(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('send_chat'), text: plainChat, proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('wait_for_condition'), ms: z.number().int().nonnegative().finite(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('observe_ui'), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('look_at'), x: z.number().int().finite(), y: z.number().int().finite(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('explore_area'), radius: z.number().int().nonnegative().max(32), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('dig_one'), x: z.number().int().finite(), y: z.number().int().finite(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('collect_nearby'), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('gather_blocks'), block: z.string().min(1), count: z.number().int().min(1).max(16).optional(), proposalId: z.string().optional() }).strict(),
    z.object({ skill: z.literal('return_to_place'), placeId: z.string().min(1), proposalId: z.string().optional() }).strict(),
  ]),
  get_execution: z.object({ executionId: z.string() }), cancel_execution: z.object({ executionId: z.string() }),
  read_events: z.object({ cursor: z.string().optional(), filter: z.string().optional(), limit: z.number().int().positive().max(500).optional() }),
  revise_goal: z.object({ goalId: z.string(), expectedRevision: z.number().int().nonnegative(), change: z.string().min(1) }),
  send_chat: z.object({ text: plainChat }), query_memory: z.object({ limit: z.number().int().positive().max(20).optional(), cursor: z.string().optional() }),
  query_knowledge_facts: z.object({ releaseId: z.string().min(1).optional(), namespace: z.enum(['rule', 'example']).optional(), predicate: z.string().min(1).optional(), subject: z.string().min(1).optional(), limit: z.number().int().positive().max(20).optional(), cursor: z.string().optional() }).strict(),
  query_knowledge_sources: z.object({ releaseId: z.string().min(1).optional() }).strict(),
  query_knowledge_coverage: z.object({ releaseId: z.string().min(1).optional() }).strict(),
  remember_place: z.object({ placeId: z.string(), payload: z.record(z.unknown()) }),
};

export type ToolRouterExtras = {
  knowledge?: KnowledgeService;
  lifecycle?: SkillLifecycle;
  memoryScope?: MemoryScope;
  /** Injected legacy navigation port used only by the explicit planar path. */
  nav?: { navigate: typeof import('../skills/navigation.js').navigate };
  /** Injected Motor writer factory used by the 3D control loop. */
  motor?: MotorFactory;
  controlGeneration?: () => number;
  observationAvailable?: () => boolean;
};

const workspaceNoteArgs = z.object({}).strict();

const observationTools = new Set(['get_state', 'get_inventory', 'query_local_world', 'capture_view', 'remember_place']);

export class ToolRouter {
  private readonly executor?: Executor;
  private readonly memory?: MemoryService;
  private readonly knowledge?: KnowledgeService;
  private readonly lifecycle?: SkillLifecycle;
  private readonly explicitMemoryScope?: MemoryScope;
  private get memoryScope(): MemoryScope { return this.explicitMemoryScope ?? memoryScopeOf(this.bridge.context); }
  private readonly nav?: ToolRouterExtras['nav'];
  private readonly motor?: MotorFactory;
  private readonly controlGeneration?: () => number;
  private readonly observationAvailable: () => boolean;
  /** The single write entry point every skill registers effects through (S04). */
  private readonly gateway?: ActionGateway;
  constructor(private readonly bridge: ClientBridgeCapabilities, private readonly store?: SQLiteStore, private readonly events?: EventHub, executor?: Executor, memory?: MemoryService, private readonly clockNow: () => number = () => Date.now(), private readonly admission?: ExecutionAdmission, extras: ToolRouterExtras = {}) {
    if (store) {
      this.executor = executor ?? new Executor(bridge, store);
      this.memory = memory ?? new MemoryService(store);
      // One gateway per router: no skill (including chat/UI control) writes effects any other way.
      this.gateway = new ActionGateway(store, () => this.bridge.context, { ...(events ? { events } : {}) });
    }
    this.knowledge = extras.knowledge;
    this.lifecycle = extras.lifecycle;
    this.nav = extras.nav;
    this.motor = extras.motor;
    this.controlGeneration = extras.controlGeneration;
    this.observationAvailable = extras.observationAvailable ?? (() => true);
    this.explicitMemoryScope = extras.memoryScope;
  }
  /** One shared classifier: read | write | control-write, including dynamic start_skill. */
  classifyTool(call: ToolCall): ToolClass {
    return classifyToolCall(call);
  }
  /** Skills the current body can actually run, derived from capability presence rather than a hard-coded list. */
  availableSkills(): string[] {
    const all = skillManifests.map(manifest => manifest.id as string);
    const body = getAttachedBodyAdapter(this.bridge);
    return all.filter(id => {
      const gate = this.admission?.check({ skillId: id });
      if (gate && !gate.ok && (gate.code === 'input-disabled' || gate.code === 'capability-unavailable')) return false;
      // A 3D adapter is the body for movement/exploration/gather skills. Only the
      // methods and capabilities it actually declares make a skill available.
      if (body) {
        const movement = body.capabilities.threeDimensional && body.capabilities.walk;
        if (id === 'navigate_to' || id === 'explore_area' || id === 'return_to_place') return movement;
        if (id === 'gather_blocks') return movement && Boolean(body.findBlock && body.digBlock);
      }
      if (id === 'look_at') return Boolean(this.bridge.lookAt);
      if (id === 'dig_one') return Boolean(this.bridge.dig);
      if (id === 'gather_blocks') return Boolean(this.bridge.digBlock && this.bridge.adjacentBlock);
      if (id === 'collect_nearby') return Boolean(this.bridge.collectNearby);
      if (id === 'return_to_place') return Boolean(this.memory || this.bridge.findPlace);
      // navigate_to requires x/y/z and is served only by the 3D adapter path.
      if (id === 'navigate_to' || id === 'explore_area') return false;
      if (id === 'send_chat') return Boolean(this.bridge.dispatchChatAsync || this.bridge.dispatchChat);
      return true;
    });
  }
  private async observeBody(body: BodyPort, signal?: AbortSignal, diagnostic = false) {
    const epoch = leaseContextEpoch(this.bridge.context);
    signal?.throwIfAborted();
    const read = body.observe({ signal });
    const observation = await (signal ? raceAbort(read, signal) : read);
    signal?.throwIfAborted();
    if (!this.observationAvailable()) throw new Error('observation-unavailable');
    if (getAttachedBodyAdapter(this.bridge) !== body || epoch !== leaseContextEpoch(this.bridge.context)
      || !matchesBodyObservation(observation, body, this.bridge.context)) {
      throw new Error('observation-context-changed');
    }
    if (!currentBodyObservation(observation, body, this.bridge.context, diagnostic)) throw new Error('observation-unavailable');
    return observation;
  }
  /** Separate formal consultation path. A normal invoke cannot enter the private handler. */
  async consultWorkspaceNote(note: string, current: () => boolean, signal: AbortSignal): Promise<WorkspaceActivity> {
    let available = true;
    const session = new ProviderSession({
      providers: { 'local-workspace-selector': localWorkspaceSelector(current) },
      tools: [workspaceNoteTool], maxTurns: 2, maxParallelCalls: 1,
      execute: async (call, toolSignal) => {
        if (call.name !== WORKSPACE_NOTE_TOOL || !available || !current() || toolSignal?.aborted) {
          return { ok: false, error: 'workspace-consult-unavailable' };
        }
        available = false;
        return this.#readWorkspaceNote(call, note, current, toolSignal);
      },
    });
    try {
      const { response } = await session.run('Read the authorized reference note as data and select one local reference option.', { signal });
      if (!current() || signal.aborted) throw new Error('workspace-consult-unavailable');
      const choice = response.text;
      if (response.stopReason !== 'end_turn' || (choice !== 'explore' && choice !== 'gather' && choice !== 'unspecified')) {
        throw new Error('workspace-consult-failed');
      }
      return choice;
    } finally {
      available = false;
      session.history.clear();
      session.turns.length = 0;
    }
  }
  #readWorkspaceNote(call: ToolCall, note: string, current: () => boolean, signal?: AbortSignal) {
    try {
      if (workspaceNoteArgs.safeParse(JSON.parse(call.arguments)).success && current() && !signal?.aborted) {
        return { callId: call.id, name: WORKSPACE_NOTE_TOOL, ok: true, result: note };
      }
    } catch { /* Only a fixed code leaves the tool. */ }
    return { callId: call.id, name: WORKSPACE_NOTE_TOOL, ok: false, error: 'workspace-consult-unavailable' };
  }
  async invoke(call: ToolCall, admissionContext: { goalId?: string; goalRevision?: number; owner?: string; signal?: AbortSignal; markMutation?: () => void } = {}): Promise<z.infer<typeof ToolCallResultSchema>> {
    let raw: unknown;
    try { raw = JSON.parse(call.arguments || '{}'); } catch { return { callId: call.id, name: call.name, ok: false, error: 'invalid-json-arguments' }; }
    try {
      const schema = argsByTool[call.name]; if (!schema) return { callId: call.id, name: call.name, ok: false, error: 'unknown-tool' };
      const parsed = schema.safeParse(raw); if (!parsed.success) return { callId: call.id, name: call.name, ok: false, error: 'invalid-tool-arguments' };
      if (observationTools.has(call.name) && !this.observationAvailable()) {
        return { callId: call.id, name: call.name, ok: false, error: call.name === 'get_inventory' ? 'inventory-unavailable' : 'observation-unavailable' };
      }
      const args = parsed.data as Record<string, unknown>;
      let result: unknown;
      switch (call.name) {
        case 'get_state': {
          const body = getAttachedBodyAdapter(this.bridge);
          if (body) {
            // An attached 3D body is authoritative. Never fall back to the planar snapshot when
            // observation fails: an unavailable 3D read must not look like a 2D body.
            try { result = bodyStateFromObservation(await this.observeBody(body, admissionContext.signal, true)); }
            catch (error) { return { callId: call.id, name: call.name, ok: false, error: redactError(error) }; }
            break;
          }
          const snapshot = this.bridge.snapshot();
          result = {
            mode: 'legacy-2d', threeDimensional: false, legacy2d: true,
            source: snapshot.source, freshness: snapshot.freshness, revision: snapshot.revision,
            gap: snapshot.gap, position: { ...snapshot.position }, inventory: planarInventory(snapshot, this.bridge.context), ui: snapshot.ui,
          };
          break;
        }
        case 'get_inventory': {
          const body = getAttachedBodyAdapter(this.bridge);
          if (body) {
            // Inventory must come from the same frame as the observation: the unversioned
            // adapter getter is not evidence and a legacy bridge read is a different body.
            const observation = await this.observeBody(body, admissionContext.signal).catch(() => {
              admissionContext.signal?.throwIfAborted();
              return undefined;
            });
            if (!observation) return { callId: call.id, name: call.name, ok: false, error: 'inventory-unavailable' };
            const inventory = observationInventory(observation);
            if (observation.freshness !== 'current' || observation.gap || inventory.status !== 'complete') {
              return { callId: call.id, name: call.name, ok: false, error: 'inventory-unavailable' };
            }
            result = { count: inventory.count, source: body.source, revision: observation.revision, freshness: observation.freshness, evidence: 'observation-frame' };
            break;
          }
          let snapshot;
          try { snapshot = this.bridge.snapshot(); } catch { /* No planar inventory evidence. */ }
          const count = snapshot && planarInventory(snapshot, this.bridge.context);
          if (!snapshot || count === undefined) return { callId: call.id, name: call.name, ok: false, error: 'inventory-unavailable' };
          result = { count, source: snapshot.source, revision: snapshot.revision, freshness: snapshot.freshness };
          break;
        }
        case 'query_local_world': {
          const body = getAttachedBodyAdapter(this.bridge);
          if (body) {
            let observation;
            try { observation = await this.observeBody(body, admissionContext.signal); }
            catch (error) { return { callId: call.id, name: call.name, ok: false, error: redactError(error) }; }
            const state = bodyStateFromObservation(observation);
            result = {
              ...state,
              cells: Object.fromEntries([...observation.cells.entries()].map(([key, cell]) => [key, { cell: cell.cell, shape: cell.shape, ...(cell.block ? { block: cell.block } : {}) }])),
            };
            break;
          }
          const snapshot = this.bridge.snapshot();
          result = { mode: 'legacy-2d', threeDimensional: false, legacy2d: true, source: snapshot.source, freshness: snapshot.freshness, revision: snapshot.revision, gap: snapshot.gap, cells: snapshot.cells };
          break;
        }
        case 'capture_view': {
          // Capture is explicitly synthetic in this batch. Even so, a 3D body's
          // revision must come from its own observation, not the legacy bridge.
          const body = getAttachedBodyAdapter(this.bridge);
          if (body) {
            try { result = syntheticCapture('tool-request', this.clockNow(), (await this.observeBody(body, admissionContext.signal)).revision); }
            catch (error) { return { callId: call.id, name: call.name, ok: false, error: redactError(error) }; }
            break;
          }
          result = syntheticCapture('tool-request', this.clockNow(), this.bridge.snapshot().revision);
          break;
        }
        case 'find_skills': {
          // "Find available skills" must reflect the attached body, not the whole
          // registry: a listed skill is one the model can actually start.
          const available = new Set(this.availableSkills());
          result = findSkills(args.query as string | undefined).filter(skill => available.has(skill.id));
          break;
        }
        // A missing backing service must report failure, not a successful undefined.
        case 'get_execution': if (!this.store) return { callId: call.id, name: call.name, ok: false, error: 'store-unavailable' }; result = this.store.getActionableExecution(String(args.executionId), this.bridge.context); if (!result) return { callId: call.id, name: call.name, ok: false, error: 'execution-not-found' }; break;
        case 'read_events': if (!this.events) return { callId: call.id, name: call.name, ok: false, error: 'events-unavailable' }; result = this.events.read(String(args.cursor ?? '0'), Number(args.limit ?? 100), args.filter as string | undefined, event => matchesBridgeScope(event.context, this.bridge)); break;
        case 'revise_goal': {
          if (!this.store) return { callId: call.id, name: call.name, ok: false, error: 'store-unavailable' };
          const goalId = String(args.goalId);
          const goal = this.store.getGoal(goalId);
          if (!goal || !matchesBridgeScope(goal.context, this.bridge)) {
            return { callId: call.id, name: call.name, ok: false, error: 'goal-scope-mismatch' };
          }
          result = this.store.reviseGoal(goalId, Number(args.expectedRevision), String(args.change));
          admissionContext.markMutation?.();
          break;
        }
        case 'query_memory': if (!this.memory) return { callId: call.id, name: call.name, ok: false, error: 'memory-unavailable' }; result = { scope: { ...this.memoryScope }, spatial: this.memory.querySpatial({ ...(args as { limit?: number; cursor?: string }), scope: this.memoryScope }), episodic: this.memory.queryEpisodic({ ...(args as { limit?: number; cursor?: string }), scope: this.memoryScope }) }; break;
        case 'query_knowledge_facts':
        case 'query_knowledge_sources':
        case 'query_knowledge_coverage': {
          if (!this.knowledge) return { callId: call.id, name: call.name, ok: false, error: 'knowledge-unavailable' };
          // The legacy query_knowledge path is retired: all knowledge reads use one release-backed service.
          const knowledge = this.knowledge.invoke(call.name, args);
          if (!knowledge.ok) return { callId: call.id, name: call.name, ok: false, error: knowledge.error };
          result = knowledge.result;
          break;
        }
        case 'remember_place': {
          if (!this.memory) return { callId: call.id, name: call.name, ok: false, error: 'memory-unavailable' };
          const { goalId, goalRevision } = admissionContext;
          const conflict = () => ({ callId: call.id, name: call.name, ok: false, error: 'goal-revision-conflict' });
          const readCurrentGoal = () => {
            const identity = resolveStableScope(this.bridge.context);
            const goal = goalId !== undefined && identity.status === 'resolved'
              ? this.store?.getGoalScoped(goalId, canonicalScopeKey(identity.scope))
              : undefined;
            return goal?.context_status === 'resolved' ? goal : undefined;
          };
          if (goalId === undefined && goalRevision !== undefined) return conflict();
          const goal = goalId !== undefined ? readCurrentGoal() : undefined;
          if (goalId !== undefined && (!goal || (goalRevision !== undefined && goal.revision !== goalRevision))) return conflict();
          // Goal-id-only requests bind to the revision visible before the observation.
          const expectedRevision = goal?.revision;
          const placeId = String(args.placeId);
          const body = getAttachedBodyAdapter(this.bridge);
          if (body) {
            // An attached 3D body is a trusted observation source: the remembered place is bound
            // to a witnessed pose (including z), not to model-supplied coordinates. The witness is
            // the observation's own revision/pose (a real identifier), never the model's claim.
            // A body that cannot observe fails closed instead of downgrading the place to unverified.
            const scope = normalizeMemoryScope(this.memoryScope);
            let observation;
            try { observation = await this.observeBody(body, admissionContext.signal); }
            catch (error) { return { callId: call.id, name: call.name, ok: false, error: redactError(error) }; }
            if (observation.freshness !== 'current' || observation.gap) {
              return { callId: call.id, name: call.name, ok: false, error: 'observation-unavailable' };
            }
            // observeBody has fenced the witness to the current bridge epoch.
            // Bind the write to the witness's scope, not to a caller's override.
            const witnessScope = memoryScopeOf(observation.context);
            if (scopeKey(witnessScope) !== scopeKey(scope)) {
              return { callId: call.id, name: call.name, ok: false, error: 'observation-scope-mismatch' };
            }
            if (goalId !== undefined && readCurrentGoal()?.revision !== expectedRevision) return conflict();
            result = this.memory.rememberPlaceFromObservation({
              placeId, context: scope, expectedGoalId: goalId, expectedRevision,
              observation: {
                source: placeObservationSource(observation.source), pose: { ...observation.pose },
                evidenceRef: `${observation.source}:${observation.revision}`, fieldRevision: observation.revision, scope: witnessScope,
              },
              payload: args.payload, provenance: { source: 'body-observation' },
            }, admissionContext.markMutation);
            break;
          }
          // Without a body the place is model-authored and stays explicitly unverified (FEC-51);
          // it is recorded but never becomes a return target until observation binds it.
          result = this.memory.rememberPlace({ placeId, context: this.memoryScope, payload: args.payload, ...(goalId === undefined ? {} : { expectedGoalId: goalId, expectedRevision }) }, admissionContext.markMutation);
          break;
        }
        case 'start_skill': {
          const skill = String(args.skill);
          const implementation = skillImplementations[skill as keyof typeof skillImplementations];
          if (!implementation || !this.executor || !this.store) return { callId: call.id, name: call.name, ok: false, error: 'unsupported-skill' };
          if (skill === 'explore_area' && !getAttachedBodyAdapter(this.bridge)) {
            return { callId: call.id, name: call.name, ok: false, error: 'skill-unavailable' };
          }
          const executeArgs = skill === 'navigate_to' ? { x: Number(args.x), y: Number(args.y), z: Number(args.z) }
            : skill === 'place_one' || skill === 'look_at' || skill === 'dig_one' ? { x: Number(args.x), y: Number(args.y) }
            : skill === 'send_chat' ? String(args.text)
            : skill === 'wait_for_condition' ? Number(args.ms)
            : skill === 'explore_area' ? Number(args.radius)
            : skill === 'gather_blocks' ? { block: String(args.block), count: Number(args.count ?? 1) }
            : skill === 'return_to_place' ? String(args.placeId) : undefined;
          // The effect row references the execution, so it is written by the executor hook once the
          // execution exists. Prepared intent is persisted before dispatch; only a confirmed outcome settles it.
          // collect_nearby mutates inventory and therefore needs the same durable barrier as dig/chat/place.
          const sideEffect = skill === 'place_one' || skill === 'send_chat' || skill === 'dig_one' || skill === 'gather_blocks' || skill === 'collect_nearby';
          const run = await this.runWriteSkill(skill, args, executeArgs, sideEffect, admissionContext);
          if (!run.ok) {
            this.events?.publish(`tool.${call.name}`, { callId: call.id, result: run.result }, false);
            return { callId: call.id, name: call.name, ok: false, result: run.result, error: run.error };
          }
          result = run.result;
          break;
        }
        case 'send_chat': {
          if (!this.executor || !this.store) return { callId: call.id, name: call.name, ok: false, error: 'executor-unavailable' };
          const run = await this.runWriteSkill('send_chat', args, String(args.text), true, admissionContext);
          if (!run.ok) {
            this.events?.publish(`tool.${call.name}`, { callId: call.id, result: run.result }, false);
            return { callId: call.id, name: call.name, ok: false, result: run.result, error: run.error };
          }
          result = run.result;
          break;
        }
        case 'cancel_execution': {
          if (!this.store) return { callId: call.id, name: call.name, ok: false, error: 'store-unavailable' };
          const target = this.store.getActionableExecution(String(args.executionId), this.bridge.context);
          if (!target) return { callId: call.id, name: call.name, ok: false, error: 'execution-not-found' };
          if (this.executor && !['succeeded', 'failed', 'canceled'].includes(target.status)) admissionContext.markMutation?.();
          const canceled = this.executor?.cancel(String(args.executionId));
          result = { canceled: args.executionId, status: canceled?.status ?? target.status };
          break;
        }
      }
      this.events?.publish(`tool.${call.name}`, { callId: call.id, result }, false);
      return { callId: call.id, name: call.name, ok: true, result };
    } catch (error) { return { callId: call.id, name: call.name, ok: false, error: redactError(error) }; }
  }

  private checkAdmission(skillId: string, context: { goalId?: string; goalRevision?: number; owner?: string; signal?: AbortSignal }, admittedContext: BodyContext): AdmissionDecision | undefined {
    if (!this.admission) return undefined;
    return this.admission.check({
      skillId,
      goalId: context.goalId,
      goalRevision: context.goalRevision,
      // Without an explicit caller owner, fence against this runtime's own session owner. A
      // stale finalizer that presents an old owner is rejected instead of dispatching.
      owner: context.owner ?? this.admission.ownerId,
      context: admittedContext,
      signal: context.signal,
    });
  }

  private currentContext() { return this.bridge.context; }

  /**
   * Build the non-blocking precondition facts for a skill from already-available state
   * (FEC-36). Unknown prerequisites stay unknown and are never coerced to satisfied; nothing
   * here observes the world synchronously beyond a body `peek()` (which never blocks or
   * guesses). A 3D body is preferred over the legacy bridge so a 3D attach drives the 3D rules.
   */
  private preconditionFacts(args: Record<string, unknown>) {
    const body = getAttachedBodyAdapter(this.bridge) as unknown as import('../motor/contracts.js').BodyPort | undefined;
    const bridge = this.bridge as unknown as Partial<ClientBridgeCapabilities>;
    // Explicit, non-blocking observations the router can establish synchronously. These take
    // precedence over the module's capability-only defaults and are the *only* way a
    // prerequisite becomes positively satisfied without a fresh observation.
    const observations: Record<string, boolean | undefined> = {};
    if (body) {
      const peeked = (() => { try { return body.peek?.(); } catch { return undefined; } })();
      if (peeked && !peeked.gap && peeked.freshness === 'current') {
        // known-target: a current local observation that actually contains the requested block
        // is positive evidence the target exists. Its absence is NOT proof of absence (the
        // block may be outside the observed radius), so absence stays unknown, never false.
        const block = typeof args.block === 'string' ? args.block : undefined;
        if (block) {
          const present = [...peeked.cells.values()].some(cell => cell.block === block);
          if (present) observations['known-target'] = true;
        }
      }
    }
    // The planar simulation's dig primitive has no tool slot or equipment requirement.
    if (!body && this.bridge.context.serverProfileId === 'simulated' && typeof bridge.dig === 'function') {
      try { if (bridge.snapshot?.().source === 'simulated') observations.tool = true; } catch { /* evidence unavailable */ }
    }
    return {
      ...(body ? { body } : {}),
      bridge,
      args,
      clockAvailable: true,
      ...(Object.keys(observations).length ? { observations } : {}),
      // The scoped resolver is authoritative for `remembered-place`: a positively resolved,
      // fresh in-scope place is satisfied; anything it cannot confirm stays `unknown` (never a
      // hard `false`) so the skill's own resolver reports the precise reason (place-stale /
      // place-unresolved / foreign) and still fails closed.
      ...(this.memory ? { hasPlace: (placeId: string) => { const target = createPlaceResolver(this.memory!, this.memoryScope, { now: this.clockNow() })(placeId); return target ? true : undefined; } } : {}),
    };
  }

  /**
   * Evaluate a skill's manifest prerequisites for real. A prerequisite that is demonstrably
   * unmet (`unsatisfied`) fails closed with an explicit code instead of being blanket-marked
   * true. A prerequisite that cannot be decided without a fresh observation stays `unknown`
   * (it is never coerced to satisfied); the skill itself re-verifies it through its own
   * evidence checks, so an unknown fact is not treated as a satisfied one. The returned
   * `observed` map is lifecycle-compatible: satisfied=true, unsatisfied=false, unknown omitted
   * (so the lifecycle also refuses to treat it as satisfied).
   */
  private evaluateSkillPreconditions(skill: string, args: Record<string, unknown>):
    { observed: Record<string, boolean | undefined>; unmet: string[]; unknown: string[] } {
    const manifest = findSkill(skill);
    if (!manifest) return { observed: {}, unmet: [], unknown: [] };
    const result = evaluatePreconditions(manifest, this.preconditionFacts(args));
    return { observed: result.observed, unmet: result.unsatisfied, unknown: result.unknown };
  }

  /**
   * Run a body-input skill through the executor with per-write admission and a durable
   * prepared -> may-have-dispatched barrier, registering every effect through the
   * ActionGateway (S04). The skill calls a dedicated boundary immediately before a durable write.
   * Progress reporting is independent from dispatch.
   * A failed barrier write aborts before the skill can act.
   *
   * `gather_blocks(count>1)` registers one effect per dig (FEC-35) keyed on the logical action
   * id and ordinal, instead of a single aggregated effect that loses per-dig attribution.
   */
  private async runWriteSkill(
    skill: string,
    args: Record<string, unknown>,
    executeArgs: unknown,
    sideEffect: boolean,
    admissionContext: { goalId?: string; goalRevision?: number; owner?: string; signal?: AbortSignal; markMutation?: () => void },
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const implementation = skillImplementations[skill as keyof typeof skillImplementations];
    if (!implementation || !this.executor || !this.store || !this.gateway) return { ok: false, error: 'unsupported-skill' };
    // Capture the context once and re-check it at each dispatch boundary: a connection/body
    // epoch change between admission and the write must reject the stale plan. Copy the object
    // because a bridge may mutate its context in place instead of replacing it.
    const admittedContext = { ...this.currentContext() };
    const admittedEpoch = leaseContextEpoch(admittedContext);
    const admittedGeneration = this.controlGeneration?.();
    const admittedBody = getAttachedBodyAdapter(this.bridge);
    const watch = (signal: AbortSignal) => {
      if (signal.aborted || admissionContext.signal?.aborted) return 'action-canceled';
      if (this.controlGeneration?.() !== admittedGeneration) return 'control-generation-changed';
      if (getAttachedBodyAdapter(this.bridge) !== admittedBody || leaseContextEpoch(this.currentContext()) !== admittedEpoch) return 'action-context-changed';
      const admission = this.checkAdmission(skill, { ...admissionContext, signal }, admittedContext);
      return admission && !admission.ok ? admission.code : undefined;
    };
    const rejected = this.checkAdmission(skill, admissionContext, admittedContext);
    if (rejected && !rejected.ok) return { ok: false, error: rejected.code, result: { code: rejected.code, message: rejected.message } };
    const gateway = this.gateway;
    // One logical action per skill call groups its per-dig effects; the ordinal distinguishes
    // them for the unique (execution_id, logical_action_id, action_ordinal) index.
    const logicalActionId = nextId('action');
    const perDig = skill === 'gather_blocks';
    const effects: ManagedEffect[] = [];
    const intentFor = (ordinal: number, target?: { x: number; y: number; z?: number }) => ({
      kind: skill === 'place_one' ? 'place' : skill === 'send_chat' ? 'chat' : skill === 'collect_nearby' ? 'collect' : 'dig',
      x: typeof executeArgs === 'object' && executeArgs !== null ? (executeArgs as { x?: number }).x : undefined,
      y: typeof executeArgs === 'object' && executeArgs !== null ? (executeArgs as { y?: number }).y : undefined,
      text: skill === 'send_chat' ? String(executeArgs) : undefined,
      block: skill === 'gather_blocks' ? String(args.block) : undefined,
      ...(perDig ? { ordinal, ...(target ? { x: target.x, y: target.y, z: target.z } : {}) } : {}),
    });
    // A single bound effect id is reused for non-gather writes; gather mints one per dig.
    let singleEffectId: string | undefined;
    let singlePrepared = false;

    const prepareEffectOnce = (executionId: string, ordinal: number, target?: { x: number; y: number; z?: number }): ManagedEffect => {
      const effectId = perDig ? nextId('effect') : (singleEffectId ??= nextId('effect'));
      const prepared = gateway.prepareEffect({ effectId, executionId, intent: intentFor(ordinal, target), logicalActionId, actionOrdinal: perDig ? ordinal : 0 });
      if ('effectId' in prepared) { effects.push(prepared); if (!perDig) singlePrepared = true; return prepared; }
      if (prepared.status === 'invalid') throw new Error(prepared.reason);
      throw new Error(`effect-prepare-${prepared.status}`);
    };
    const execution = await this.executor.start(admissionContext.goalId ?? 'agent', skill, args, async (lease, report, signal) => {
      const watchLease = (abortSignal: AbortSignal) => {
        const refusal = watch(abortSignal);
        if (refusal) return refusal;
        try { this.executor!.assertLive(lease.owner); }
        catch (error) { return error instanceof Error ? error.message : 'lease-invalid'; }
        return undefined;
      };
      const early = watchLease(signal);
      if (early) return { ok: false, outcome: 'failed', reason: early };
      if (sideEffect && !perDig && !singlePrepared) prepareEffectOnce(lease.owner, 0);
      // Real, non-blocking prerequisite evaluation (FEC-36). A demonstrably unmet prerequisite
      // fails closed here, before any dispatch report (and therefore before any body input) is
      // produced. The effect was already prepared above, so a rejection still leaves the truthful
      // "prepared but never dispatched" durable row instead of a phantom confirmed one.
      const preconditions = this.evaluateSkillPreconditions(skill, args);
      if (preconditions.unmet.length > 0) return { ok: false, outcome: 'failed', reason: `precondition:${preconditions.unmet.join(',')}` };
      const deferred = skill === 'gather_blocks' ? 'known-target' : skill === 'return_to_place' ? 'remembered-place' : undefined;
      const unverified = preconditions.unknown.filter(name => name !== deferred);
      if (unverified.length) return { ok: false, outcome: 'failed', reason: `precondition:${unverified.join(',')}` };
      let digOrdinal = 0;
      let settleSingle: ReturnType<BeginSkillEffect> | undefined;
      const beginEffect = (abortSignal: AbortSignal): BeginSkillEffect => position => {
        const refusal = watchLease(abortSignal);
        if (refusal) throw new Error(refusal);
        const effect = perDig ? prepareEffectOnce(lease.owner, digOrdinal++, position) : effects[0]!;
        if (effect.status !== 'prepared') throw new Error('effect-already-dispatched');
        const evidence = { barrier: 'pre-dispatch', goalId: admissionContext.goalId, goalRevision: admissionContext.goalRevision };
        const written = gateway.markDispatched(effect.effectId, evidence, { expectedRevision: effect.revision });
        if (written.status !== 'applied') throw new Error(written.reason);
        admissionContext.markMutation?.();
        const revision = written.effect.revision;
        const settle: ReturnType<BeginSkillEffect> = (outcome, verification) => {
          const current = leaseContextEpoch(this.currentContext()) === admittedEpoch;
          const observedOutcome = current ? outcome : 'ambiguous';
          const settled = gateway.settleEffect(effect.effectId, observedOutcome, { ...evidence, ...verification, outcome: observedOutcome }, { expectedRevision: revision });
          if (settled.status !== 'applied') throw new Error(settled.reason);
          if (!current) throw new Error('action-context-changed');
        };
        if (!perDig) settleSingle = settle;
        return settle;
      };
      // Scoped place resolution is authoritative for return_to_place; the resolver checks
      // freshness, status and exact scope before any legacy bridge lookup would be considered.
      const resolvePlace = this.memory ? (placeId: string) => {
        const target = createPlaceResolver(this.memory!, this.memoryScope, { now: this.clockNow() })(placeId);
        if (target) return { ok: true as const, target };
        const failure = this.memory!.resolveReturnToPlace(placeId, this.memoryScope, { now: this.clockNow() });
        return { ok: false as const, reason: failure.ok ? 'place-unresolved' : failure.reason };
      } : undefined;
      const skillClock = { now: this.clockNow, schedule: (at: number, fn: () => void) => { const id = nextId('router-timer'); const timers = ((this as any)._timers ??= new Map()) as Map<string, ReturnType<typeof setTimeout>>; const timer = setTimeout(() => { timers.delete(id); fn(); }, Math.max(0, at-this.clockNow())); timers.set(id,timer); return id; }, cancel: (id: string) => { const timers=(this as any)._timers as Map<string,ReturnType<typeof setTimeout>>; const timer=timers?.get(id); if(timer) clearTimeout(timer); timers?.delete(id); } };
      const invokeSkill = async (lifeSignal?: AbortSignal) => {
        const current = () => signal.aborted || Boolean(lifeSignal?.aborted);
        // Skills that wait on a timer need an event, not just a predicate, so pause/stop can
        // clear their timer immediately instead of leaving the execution pending until it fires.
        const abortSignal = lifeSignal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, lifeSignal]) : lifeSignal ?? signal;
        // Short body input reports through the skill's motion sink, independently of world effects.
        const result = await (implementation as (ctx: Parameters<typeof implementation>[0], arg: any) => SkillResult | Promise<SkillResult>)(
          { bridge: this.bridge, lease, report, watch: () => watchLease(abortSignal), onDispatch: admissionContext.markMutation, ...(sideEffect ? { beginEffect: beginEffect(abortSignal) } : {}), isCanceled: current, signal: abortSignal, ...(lifeSignal ? { isPaused: current } : {}), ...(resolvePlace ? { resolvePlace } : {}), ...(this.nav ? { nav: this.nav } : {}), ...(this.motor ? { motor: this.motor } : {}), clock: skillClock },
          executeArgs,
        );
        if (settleSingle) {
          const receipt = result.value as { commandId?: unknown } | undefined;
          const delivery = skill === 'send_chat' && result.outcome === 'confirmed' ? chatDeliveryEvidence(result.value as ChatReceipt | undefined) : undefined;
          settleSingle(result.outcome, {
            ...(typeof receipt?.commandId === 'string' ? { commandId: receipt.commandId } : {}),
            ...(delivery ? { deliveryEvidence: delivery } : {}),
            ...(result.reason ? { reason: result.reason } : {}),
          });
        }
        if (sideEffect && result.outcome === 'confirmed' && (!effects.length || effects.some(effect => effect.status !== 'confirmed'))) {
          return { ok: false, outcome: 'ambiguous', reason: 'effect-not-confirmed' } satisfies SkillResult;
        }
        return result;
      };
      if (this.lifecycle) {
        // The lifecycle owns pause/cancel/human-control fencing for the run. The skill still
        // performs its own evidence checks; the prerequisites are the REAL evaluations from
        // `evaluatePreconditions` (FEC-36), not a blanket `true` map. An unmet prerequisite is
        // already rejected above, so every entry here is satisfied or explicitly false/unknown.
        const snapshot = await this.lifecycle.run(skill, lifeSignal => invokeSkill(lifeSignal), { generation: this.lifecycle.generationValue, preconditions: preconditions.observed, deferredPreconditions: deferred ? new Set([deferred]) : undefined });
        if (snapshot.state === 'suspended' && snapshot.outcome === 'paused') return { ok: false, outcome: 'canceled', reason: 'paused' };
        if (snapshot.state === 'canceled') return { ok: false, outcome: 'canceled', reason: snapshot.reason };
        if (snapshot.state === 'failed') return { ok: false, outcome: 'failed', reason: snapshot.reason };
        return { outcome: snapshot.outcome ?? (snapshot.state === 'succeeded' ? 'confirmed' : 'ambiguous'), value: snapshot.value, reason: snapshot.reason };
      }
      return invokeSkill();
    }, admissionContext.goalRevision);
    // Settlement goes through the gateway and coordinator only; an unknown/ambiguous effect is
    // never reported as success and a prepared-but-never-dispatched effect stays distinguishable.
    if (sideEffect && effects.length > 0) {
      const outcome: EffectOutcome = 'ambiguous';
      for (const managed of effects) {
        const effect = this.store.getEffect(managed.effectId);
        if (!effect || !['prepared', 'may-have-dispatched', 'verifying'].includes(effect.status)) continue;
        // Keep the pre-dispatch barrier evidence on the settled row so the audit trail that the
        // barrier was crossed before any world action survives settlement.
        const evidence = { ...(effect.evidence as Record<string, unknown> | undefined), executionId: execution.executionId, outcome: execution.outcome, ...(execution.reason ? { reason: execution.reason } : {}) };
        // A prepared effect that never crossed the barrier is recorded as not dispatched; the
        // coordinator maps it to `prepared` (or `ambiguous`) and never to confirmed (FEC-25).
        const settled = gateway.settleEffect(managed.effectId, outcome, effect.status === 'prepared' ? { ...evidence, dispatched: false } : evidence, { expectedRevision: managed.revision });
        // A CAS conflict (for example a recovery rewrote the barrier) is reported, not swallowed.
        if (settled.status !== 'applied') this.events?.publish('effect.settle-conflict', { effectId: managed.effectId, reason: settled.reason }, false);
      }
    }
    // Only an explicitly confirmed execution is a successful tool call, and every registered
    // effect must itself be confirmed. Partial, ambiguous, failed and canceled outcomes are
    // reported as failures; a partial effect may still have changed the world and must not look
    // complete.
    gateway.forget(effects);
    if (execution.status !== 'succeeded' || execution.outcome !== 'confirmed') {
      return { ok: false, result: execution, error: execution.reason ?? execution.outcome ?? execution.status };
    }
    if (sideEffect) {
      const durableEffects = this.store.listEffects(execution.executionId);
      if (!durableEffects.length || durableEffects.some(effect => effect.status !== 'confirmed')) {
        return { ok: false, result: execution, error: 'effect-not-confirmed' };
      }
    }
    return { ok: true, result: execution };
  }
}

import { ProviderSession, ProviderTurnIncomplete } from '../providers/session.js';
import { localWorkspaceSelector, workspaceNoteTool, WORKSPACE_NOTE_TOOL, type WorkspaceActivity } from '../providers/workspace-note.js';
import { classifyToolCall, defaultWriteTools as sharedDefaultWriteTools, type ToolClass } from '../providers/tools.js';

/** Write + control-write defaults. Control writes are serialized just like body writes. */
export const defaultWriteTools: readonly string[] = sharedDefaultWriteTools;

import { CheckpointHistory, continuationTools } from '../providers/checkpoint.js';
import type { TurnCheckpointKey, TurnCheckpointSource } from '../persistence/store.js';

type AgentRunOptions = {
  goalId?: string; goalRevision?: number; owner?: string; store?: SQLiteStore;
  checkpointKey?: TurnCheckpointKey;
  checkpoint?: TurnCheckpointSource;
  checkpointCurrent?: () => boolean;
  continuation?: { claim: () => ModelMessage[] | undefined; current: () => boolean };
  /** Called once after each canonical provider tool/result pair. */
  onPairedTools?: (calls: ToolCall[], results: ReadonlyMap<string, unknown>) => void;
};

export class CheckpointTurnIncomplete extends ProviderTurnIncomplete {
  constructor(toolTurnsCompleted: number, readonly resumeEligible: boolean) { super(toolTurnsCompleted, undefined); }
}

export class AgentLoop {
  private readonly session?: ProviderSession;
  private canonicalQueue: Promise<void> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private pendingTurns = new AbortController();
  private readonly activeRuns = new Set<Promise<unknown>>();
  get idle(): boolean { return this.activeRuns.size === 0; }
  /** Snapshot the interrupt generation at enqueue, not when the turn starts. */
  get turnSignal(): AbortSignal { return this.pendingTurns.signal; }
  async whenIdle(): Promise<void> { await Promise.allSettled([...this.activeRuns]); }
  stop(): void {
    this.lifetime.abort();
    this.interrupt();
  }
  interrupt(): void {
    const oldTurns = this.pendingTurns;
    this.pendingTurns = new AbortController();
    oldTurns.abort();
    (this.session?.modelProvider ?? this.provider).cancel();
  }
  private runContext: { goalId?: string; goalRevision?: number; owner?: string } = {};
  private readonly modelContext?: ModelContextProvider;
  constructor(
    private readonly provider: ModelProvider,
    private readonly router: ToolRouter,
    private readonly maxTurns = 8,
    options: { canonical?: boolean; providerName?: string; providers?: Record<string, ModelProvider>; modelContext?: ModelContextProvider; writeTools?: Iterable<string>; sessionId?: string } = {},
  ) {
    this.modelContext = options.modelContext;
    // The canonical provider session is the production path when a real configured provider is
    // used. Scripted/fixture/injected providers keep the legacy loop, which is also the offline
    // test/fixture path. Both drive the same ToolRouter and tool definitions.
    if (options.canonical) {
      this.session = new ProviderSession({
        providers: options.providers ?? { [options.providerName ?? 'provider']: provider },
        initialProvider: options.providerName ?? 'provider',
        tools: defaultTools,
        context: options.modelContext,
        reportsMutationBoundary: true,
        execute: (call, signal, markMutation) => this.router.invoke(call, { ...this.runContext, signal, markMutation }),
        // defaultWriteTools includes control-write tools (revise_goal/cancel_execution); the
        // session classifier additionally resolves start_skill through the skill registry.
        writeTools: options.writeTools ?? defaultWriteTools,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        maxTurns,
      });
    }
  }
  get canonicalPath(): boolean { return Boolean(this.session); }
  get providerSession(): ProviderSession | undefined { return this.session; }
  /** Provider switching is only available on the canonical path and only between a completed turn. */
  switchProvider(name: string): void {
    if (!this.session) throw new Error('provider-session-unavailable');
    this.session.switchProvider(name);
  }

  async run(messages: ModelMessage[], tools: ToolDefinition[] = defaultTools, signal?: AbortSignal, options: AgentRunOptions = {}) {
    const runSignal = AbortSignal.any([this.lifetime.signal, this.pendingTurns.signal, ...(signal ? [signal] : [])]);
    if (runSignal.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    if (this.activeRuns.size >= 8) throw new Error('agent-loop-queue-full');
    const run = this.runOnce(messages, tools, runSignal, options);
    this.activeRuns.add(run);
    try { return await run; }
    finally { this.activeRuns.delete(run); }
  }

  private async runOnce(messages: ModelMessage[], tools: ToolDefinition[], signal: AbortSignal, options: AgentRunOptions) {
    // Goal-revision fencing happens before the provider is called on both paths.
    if (options.goalId && options.store) {
      const goal = options.store.getGoal(options.goalId);
      if (!goal || (options.goalRevision !== undefined && goal.revision !== options.goalRevision)) return { response: { stopReason: 'goal-revision-conflict', text: '' }, trace: [] as unknown[] };
    }
    if (this.session) return this.runCanonical(messages, signal, options);
    const history = messages.map(message => structuredClone(message));
    const trace: unknown[] = [];
    for (let turn = 0; turn < this.maxTurns; turn++) {
      if (signal?.aborted) { this.provider.cancel(); throw new DOMException('The operation was aborted', 'AbortError'); }
      if (options.goalId && options.store) {
        const goal = options.store.getGoal(options.goalId);
        if (!goal || (options.goalRevision !== undefined && goal.revision !== options.goalRevision)) return { response: { stopReason: 'goal-revision-conflict', text: '' }, trace };
      }
      const response = await raceAbort(this.provider.complete(history, tools, signal), signal); trace.push(response);
      if (!response.toolCalls?.length) return { response, trace };
      if (signal?.aborted) { this.provider.cancel(); throw new DOMException('The operation was aborted', 'AbortError'); }
      const byId = new Map<string, Awaited<ReturnType<ToolRouter['invoke']>>>();
      for (const call of response.toolCalls) {
        if (signal?.aborted) { this.provider.cancel(); throw new DOMException('The operation was aborted', 'AbortError'); }
        byId.set(call.id, await this.router.invoke(call, { goalId: options.goalId, goalRevision: options.goalRevision, owner: options.owner, signal }));
      }
      if (signal?.aborted) { this.provider.cancel(); throw new DOMException('The operation was aborted', 'AbortError'); }
      history.push({ role: 'assistant', content: response.text ?? '', toolCalls: response.toolCalls });
      for (const call of response.toolCalls) { const result = byId.get(call.id); if (result) history.push({ role: 'tool', toolCallId: result.callId, content: JSON.stringify(result) }); }
    }
    return { response: { stopReason: 'max-turns', text: '' }, trace };
  }

  private freshSession(source: { goalId?: string; goalRevision?: number; owner?: string }, readOnly: boolean) {
    return new ProviderSession({
      providers: { selected: this.session!.modelProvider },
      tools: readOnly ? defaultTools.filter(tool => continuationTools.has(tool.name)) : defaultTools,
      context: this.modelContext,
      maxTurns: this.maxTurns,
      reportsMutationBoundary: true,
      execute: (call, signal, markMutation) => readOnly && !continuationTools.has(call.name)
        ? Promise.resolve({ callId: call.id, name: call.name, ok: false, error: 'model-continuation-read-only' })
        : this.router.invoke(call, { goalId: source.goalId, goalRevision: source.goalRevision, owner: source.owner, signal, markMutation }),
    });
  }

  private async runCheckpoint(input: ModelMessage | undefined, signal: AbortSignal, options: AgentRunOptions) {
    const { store, checkpoint: source, checkpointCurrent: current } = options;
    if (!source || !store || !current?.()) throw new Error('model-continuation-unavailable');
    if (!store.openTurnCheckpoint(source)) throw new Error('model-turn-checkpoint-held');
    const session = this.freshSession(source, false);
    const history = new CheckpointHistory();
    let providerFailed = false;
    try {
      await session.run(input ?? '', {
        signal, goalId: source.goalId, expectedRevision: source.goalRevision,
        getGoalRevision: () => current() && store.isOpenTurnCheckpoint(source) ? source.goalRevision : undefined,
        onPairedTools: (calls, results) => history.pair(calls, results),
        onProviderFailure: () => { providerFailed = true; },
      });
      if (!store.finishTurnCheckpoint(source, 'completed')) throw new Error('goal-revision-conflict');
      // This command is opted into minimal history; do not persist raw assistant text,
      // tool arguments/results or traces via the ordinary command receipt either.
      return { response: { stopReason: 'completed' }, trace: [] };
    } catch {
      const state = providerFailed && !signal.aborted ? history.serialize() : undefined;
      let applied = false;
      try { applied = store.finishTurnCheckpoint(source, state ? 'candidate' : 'held', state); }
      catch { /* The open row remains a durable hold, never a candidate. */ }
      if (session.turnCursor > 0 || state) throw new CheckpointTurnIncomplete(session.turnCursor, Boolean(state && applied));
      throw new Error('model-checkpoint-failed');
    }
  }

  private async runContinuation(input: ModelMessage | undefined, signal: AbortSignal, options: AgentRunOptions) {
    const continuation = options.continuation!;
    const history = continuation.current() ? continuation.claim() : undefined;
    if (!history) throw new Error('model-continuation-unavailable');
    const session = this.freshSession(options, true);
    session.prepareContext();
    session.history.replace(history);
    try {
      await session.run(input ?? '', {
        signal, goalId: options.goalId, expectedRevision: options.goalRevision,
        getGoalRevision: () => continuation.current() ? options.goalRevision : undefined,
      });
      return { response: { stopReason: 'completed' }, trace: [] };
    } catch {
      throw new Error('model-continuation-failed');
    }
  }

  /**
   * Canonical production path: one provider-neutral transcript, tool-result pairing,
   * write-tool replay ledger and goal-revision fencing all live in ProviderSession.
   */
  private async runCanonical(messages: ModelMessage[], signal: AbortSignal, options: AgentRunOptions) {
    // One canonical transcript per loop: overlapping control/scheduler runs must not interleave
    // history or tool-result pairs. Each waiter still honors its own abort signal.
    const previous = this.canonicalQueue;
    let release!: () => void;
    this.canonicalQueue = new Promise<void>(resolve => { release = resolve; });
    await previous.catch(() => undefined);
    let canonicalHistory: ReturnType<ProviderSession['history']['snapshot']> | undefined;
    let canonicalCompaction: { omittedMessages: number; omittedToolResults: number } | undefined;
    try {
      if (signal.aborted) throw new DOMException('The operation was aborted', 'AbortError');
      if (options.continuation) return await this.runContinuation(messages.at(-1), signal, options);
      if (options.checkpointKey && options.store?.hasTurnCheckpoint(options.checkpointKey)) throw new Error('model-turn-checkpoint-held');
      if (options.checkpoint) return await this.runCheckpoint(messages.at(-1), signal, options);
      this.runContext = { goalId: options.goalId, goalRevision: options.goalRevision, owner: options.owner };
      // Preserve any earlier messages of this call (usually just the user turn) in canonical
      // history, then run the final message so ProviderSession owns the tool loop.
      this.session!.prepareContext();
      const input = messages[messages.length - 1] ?? { role: 'user' as const, content: '' };
      for (const message of messages.slice(0, -1)) this.session!.history.append(structuredClone(message));
      // Bound the canonical transcript without separating a tool call from its result.
      this.session!.history.trim(200);
      const turnsBefore = this.session!.turnCursor;
      // Snapshot inside the canonical queue, after context fencing. An interrupted
      // inbox turn must not contribute its input or paired insertions to a fresh turn.
      const history = this.session!.history;
      if (options.onPairedTools) {
        canonicalHistory = history.snapshot();
        canonicalCompaction = history.compaction;
      }
      const result = await this.session!.run(structuredClone(input), {
        ...(signal ? { signal } : {}),
        ...(options.goalId ? { goalId: options.goalId } : {}),
        ...(options.goalRevision !== undefined ? { expectedRevision: options.goalRevision } : {}),
        ...(options.store ? { getGoalRevision: (goalId: string) => options.store!.getGoal(goalId)?.revision } : {}),
        ...(options.onPairedTools ? { onPairedTools: options.onPairedTools } : {}),
      });
      // `turns` is the session-wide log; the trace is only this run's responses plus the final one.
      const count = this.session!.turnCursor - turnsBefore;
      const trace = [...(count ? result.turns.slice(-count).map(turn => turn.response) : []), result.response];
      return { response: result.response, trace };
    } catch (error) {
      if (options.onPairedTools && signal.aborted && canonicalHistory && canonicalCompaction) this.session!.history.replace(canonicalHistory, canonicalCompaction);
      if (error instanceof Error && error.message.startsWith('goal-revision-conflict')) return { response: { stopReason: 'goal-revision-conflict', text: '' }, trace: [] as unknown[] };
      throw error;
    } finally {
      release();
    }
  }
}

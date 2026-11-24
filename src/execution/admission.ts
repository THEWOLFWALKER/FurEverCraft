import type { BodyContext } from '../contracts/index.js';
import type { ClientBridgeCapabilities } from '../bridge/capabilities.js';
import { getAttachedBodyAdapter } from '../motor/contracts.js';
import type { SQLiteStore } from '../persistence/store.js';
import { findSkill, skillManifests } from '../skills/registry.js';

/**
 * Manifest resources that can only be exercised by driving body input. `ui` alone is
 * deliberately excluded: observe_ui reads a snapshot without submitting input. Deriving
 * the set from the registry keeps new input skills (for example explore_area) covered
 * without a second hand list.
 */
const INPUT_RESOURCES: ReadonlySet<string> = new Set(['movement', 'view', 'hands', 'textEntry']);

/** Skills that submit input to the body. Read-only observation skills are not listed. */
export const INPUT_SKILLS: ReadonlySet<string> = new Set(
  skillManifests
    .filter(manifest => manifest.resources.some(resource => INPUT_RESOURCES.has(resource)))
    .map(manifest => manifest.id),
);

/**
 * Fail closed for input: an unregistered/unmapped skill cannot be proven read-only, so it
 * must pass the input gate exactly like a known input-driving skill.
 */
export function skillRequiresInput(skillId: string): boolean {
  const manifest = findSkill(skillId);
  return manifest === undefined ? true : INPUT_SKILLS.has(manifest.id);
}

export type AdmissionCode =
  | 'goal-revision-conflict'
  | 'owner-mismatch'
  | 'epoch-changed'
  | 'capability-unavailable'
  | 'input-disabled'
  | 'control-revoked'
  | 'aborted';
export type AdmissionDecision = { ok: true } | { ok: false; code: AdmissionCode; message: string };
export type AdmissionRequest = {
  skillId: string;
  goalId?: string;
  goalRevision?: number;
  owner?: string;
  context?: BodyContext;
  signal?: AbortSignal;
};

export const sameBodyContext = (left: BodyContext, right: BodyContext) =>
  left.serverProfileId === right.serverProfileId &&
  left.accountId === right.accountId &&
  left.worldGenerationId === right.worldGenerationId &&
  left.connectionEpoch === right.connectionEpoch &&
  left.bodyEpoch === right.bodyEpoch &&
  left.dimension === right.dimension;

/**
 * Legacy planar body actions. When a 3D BodyAdapter is attached these cannot be
 * executed by that body: their implementations read `bridge.cell/place/dig`
 * and would silently operate a different planar shim. They are rejected with
 * explicit codes instead of falling through to the legacy bridge path.
 */
const LEGACY_PLANAR_SKILL_CODES: Readonly<Record<string, string>> = {
  place_one: 'legacy-planar-place-unsupported',
  look_at: 'legacy-planar-orientation-unsupported',
  dig_one: 'legacy-planar-dig-unsupported',
  collect_nearby: 'legacy-planar-collect-unsupported',
};

/** Missing capability of the concrete body for a skill, if any. */
export function missingSkillCapability(body: ClientBridgeCapabilities, skillId: string): string | undefined {
  // When a 3D adapter is attached it is the body for movement/gather skills. The
  // legacy bridge methods must not gate those skills: a real production bridge
  // does not implement the planar walk/digBlock/findPlace surface.
  const adapter = getAttachedBodyAdapter(body);
  if (adapter) {
    const movement = adapter.capabilities.threeDimensional && adapter.capabilities.walk ? undefined : 'movement-unavailable';
    switch (skillId) {
      case 'navigate_to':
      case 'explore_area':
      case 'return_to_place': return movement;
      case 'gather_blocks':
        if (movement) return movement;
        return adapter.findBlock && adapter.digBlock ? undefined : 'gather-capability-unavailable';
      case 'place_one':
      case 'look_at':
      case 'dig_one':
      case 'collect_nearby': return LEGACY_PLANAR_SKILL_CODES[skillId];
      default: break;
    }
  }
  switch (skillId) {
    case 'look_at': return body.lookAt ? undefined : 'orientation-unavailable';
    case 'dig_one': return body.dig ? undefined : 'dig-capability-unavailable';
    case 'gather_blocks': return body.digBlock && body.adjacentBlock ? undefined : 'gather-capability-unavailable';
    case 'collect_nearby': return body.collectNearby ? undefined : 'collection-capability-unavailable';
    case 'return_to_place': return body.findPlace ? undefined : 'place-navigation-capability-unavailable';
    case 'send_chat': return body.dispatchChatAsync || body.dispatchChat ? undefined : 'chat-dispatch-unavailable';
    // The public navigate_to tool requires world x/y/z, so it cannot fall back
    // to the planar bridge. A legacy body therefore does not advertise it.
    case 'navigate_to': return 'movement-unavailable';
    case 'place_one': return typeof body.place === 'function' ? undefined : 'place-unavailable';
    default: return undefined;
  }
}

/**
 * Per-write admission gate. Every body-input skill must pass this before its effect is
 * prepared and again immediately before the may-have-dispatched barrier is crossed.
 */
export class ExecutionAdmission {
  constructor(
    private readonly store: SQLiteStore,
    private readonly body: ClientBridgeCapabilities,
    readonly ownerId: string,
    private readonly inputsEnabled: () => boolean,
    /** Optional external control gate (for example the bridge service owner state). */
    private readonly controlOpen: () => boolean = () => true,
  ) {}

  check(request: AdmissionRequest): AdmissionDecision {
    // Goal CAS: stale model output must not drive a write against a revised goal.
    if (request.goalId !== undefined) {
      const goal = this.store.getGoal(request.goalId);
      if (!goal) return { ok: false, code: 'goal-revision-conflict', message: `goal-not-found:${request.goalId}` };
      if (request.goalRevision !== undefined && goal.revision !== request.goalRevision) {
        return { ok: false, code: 'goal-revision-conflict', message: `goal-revision-conflict:${goal.revision}` };
      }
    }
    // Ownership fencing: a finalizer/runtime that no longer owns this session cannot dispatch.
    if (request.owner !== undefined && request.owner !== this.ownerId) {
      return { ok: false, code: 'owner-mismatch', message: `owner-mismatch:${request.owner}` };
    }
    // Connection/body/world epoch fencing against the context captured at admission.
    if (request.context && !sameBodyContext(request.context, this.body.context)) {
      return { ok: false, code: 'epoch-changed', message: 'connection-or-body-epoch-changed' };
    }
    const missing = missingSkillCapability(this.body, request.skillId);
    if (missing) return { ok: false, code: 'capability-unavailable', message: missing };
    // Control lost (relay/observer/helper failure, IPC control loss) is a hard admission gate.
    // It is re-evaluated immediately before the dispatch barrier, not only at plan time.
    if (skillRequiresInput(request.skillId) && !this.inputsEnabled()) {
      return { ok: false, code: 'input-disabled', message: 'input-disabled' };
    }
    if (!this.controlOpen()) return { ok: false, code: 'control-revoked', message: 'bridge-control-revoked' };
    if (request.signal?.aborted) return { ok: false, code: 'aborted', message: 'execution-aborted' };
    return { ok: true };
  }
}

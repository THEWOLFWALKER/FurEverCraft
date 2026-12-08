/** Stable public codes for the independent harness control surface. */
export const HARNESS_ERROR_CODES = [
  'invalid-request',
  'unauthorized',
  'forbidden-scope',
  'workspace-not-found',
  'workspace-owned',
  'session-not-found',
  'goal-not-found',
  'goal-revision-conflict',
  'operation-conflict',
  'operation-ambiguous',
  'operation-outcome-unknown',
  'session-busy',
  'operation-fenced',
  'operation-canceled',
  'exec-unavailable',
  'provider-not-configured',
  'provider-config-invalid',
  'model-network-disabled',
  'model-grant-missing',
  'model-grant-expired',
  'model-grant-scope',
  'model-grant-budget',
  'model-grant-identity-mismatch',
  'model-grant-categories',
  'model-request-budget',
  'model-redirect-refused',
  'model-http-error',
  'model-deadline',
  'model-invalid-response',
  'model-response-truncated',
  'model-max-turns',
  'shutdown-drain-timeout',
  'shutdown-settle-failed',
  'shutdown-close-failed',
  'mc-knowledge-unavailable',
  'internal',
] as const;

export type HarnessErrorCode = (typeof HARNESS_ERROR_CODES)[number];

export class HarnessError extends Error {
  constructor(readonly code: HarnessErrorCode, readonly status = 400) {
    // Public messages are the stable code itself; raw cause text is never carried here.
    super(code);
    this.name = 'HarnessError';
  }
}

export type CommandName =
  | 'session.open'
  | 'goal.set'
  | 'goal.revise'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'message'
  | 'shutdown';

export type CommandEnvelope = {
  requestId: string;
  command: CommandName;
  payload: Record<string, unknown>;
  expectedRevision?: number;
};

export type CommandReceipt = {
  requestId: string;
  command: CommandName;
  status: 'completed' | 'rejected' | 'unknown';
  result?: unknown;
  code?: HarnessErrorCode;
  replayed: boolean;
};

export type SessionRecord = {
  sessionId: string;
  workspaceId: string;
  operatorId: string;
  status: string;
  createdAt: string;
};

export type GoalRecord = {
  goalId: string;
  sessionId: string;
  revision: number;
  generation: number;
  status: string;
  text: string;
  updatedAt: string;
};

export type OperationRecord = {
  requestId: string;
  command: string;
  sessionId?: string;
  requestHash: string;
  status: 'pending' | 'completed' | 'rejected' | 'unknown';
  result?: unknown;
  code?: string;
  createdAt: string;
  updatedAt: string;
};

export type HarnessEvent = {
  seq: number;
  type: string;
  workspaceId: string;
  sessionId?: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

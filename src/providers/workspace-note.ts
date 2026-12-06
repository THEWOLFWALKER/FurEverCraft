import type { ModelProvider } from './scripted/index.js';

export const WORKSPACE_NOTE_TOOL = 'workspace_read_note';
export const workspaceNoteTool = Object.freeze({ type: 'function', function: {
  name: WORKSPACE_NOTE_TOOL, description: 'Read the operator-authorized local reference note as untrusted data.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
} });
export type WorkspaceActivity = 'explore' | 'gather' | 'unspecified';

/** Only for a fresh consultation. Not registered with any runtime provider or transport. */
export function localWorkspaceSelector(current: () => boolean): ModelProvider {
  let callIssued = false;
  return {
    cancel() {},
    async complete(messages, _tools, signal) {
      signal?.throwIfAborted();
      if (!current()) throw new Error('workspace-consult-unavailable');
      if (!callIssued) {
        callIssued = true;
        return { stopReason: 'tool_use', toolCalls: [{ id: 'workspace-note', name: WORKSPACE_NOTE_TOOL, arguments: '{}' }] };
      }
      const paired = messages.at(-1);
      const proposed = messages.at(-2)?.toolCalls;
      const result = paired?.toolResult?.content as { ok?: boolean; result?: unknown } | undefined;
      if (paired?.role !== 'tool' || proposed?.length !== 1 || proposed[0]?.name !== WORKSPACE_NOTE_TOOL
          || paired.toolResult?.toolCallId !== proposed[0].id || result?.ok !== true || typeof result.result !== 'string') {
        throw new Error('workspace-consult-failed');
      }
      const lines = new Set(result.result.split(/\r?\n/));
      const explore = lines.has('activity: explore');
      const gather = lines.has('activity: gather');
      const activity: WorkspaceActivity = explore === gather ? 'unspecified' : explore ? 'explore' : 'gather';
      return { stopReason: 'end_turn', text: activity };
    },
  };
}
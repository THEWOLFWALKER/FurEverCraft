import type { Readable } from 'node:stream';

const MAX_BYTES = 4096;

/** Only called by explicit CLI opt-in, before the runtime takes ownership or listens. */
export async function readWorkspaceNote(input: Readable): Promise<string> {
  const buffer = Buffer.alloc(MAX_BYTES);
  let offset = 0;
  try {
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => finish('workspace-note-input-timeout'), 5000);
      const finish = (code?: string, text?: string) => {
        clearTimeout(timer);
        input.off('data', data);
        input.off('end', end);
        input.off('error', fail);
        input.off('close', fail);
        input.pause();
        if (code) reject(new Error(code)); else resolve(text!);
      };
      const fail = () => finish('workspace-note-input-invalid');
      const data = (chunk: unknown) => {
        if (!Buffer.isBuffer(chunk)) return fail();
        if (chunk.length > MAX_BYTES - offset) return finish('workspace-note-input-too-large');
        offset += chunk.copy(buffer, offset);
      };
      const end = () => {
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)); }
        catch { return fail(); }
        if (!text.trim() || text.includes('\0')) return fail();
        finish(undefined, text);
      };
      input.on('data', data).once('end', end).once('error', fail).once('close', fail);
    });
  } finally { buffer.fill(0); }
}
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HarnessError, type CommandEnvelope } from '../harness/ports.js';
import type { HarnessRuntime } from '../harness/core/runtime.js';

const CommandSchema = z.object({
  requestId: z.string().min(1).max(128),
  command: z.enum(['session.open', 'goal.set', 'goal.revise', 'pause', 'resume', 'cancel', 'message', 'shutdown']),
  payload: z.record(z.unknown()),
  expectedRevision: z.number().int().positive().optional(),
}).strict();

const PairSchema = z.object({ code: z.string().min(1).max(256), browser: z.boolean().optional() }).strict();

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const COOKIE = 'harness_session';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const now = () => Date.now();
const digest = (value: string) => createHash('sha256').update(value).digest();
const equal = (left: Buffer, right: Buffer) => left.length === right.length && timingSafeEqual(left, right);

export type AgentServerOptions = {
  runtime: HarnessRuntime;
  operatorId: string;
  pairCode: string;
  host: string;
  port: number;
  pairingTtlMs?: number;
  sessionTtlMs?: number;
  drainTimeoutMs?: number;
  onShutdown?: () => void | Promise<void>;
  onTerminal?: (result: ShutdownTerminal) => void;
};

export type ShutdownTerminal = {
  clean: boolean;
  code?: 'shutdown-drain-timeout' | 'shutdown-settle-failed' | 'shutdown-close-failed';
};

type TokenRecord = { operatorId: string; kind: 'bearer' | 'cookie'; expiresAt: number; csrfHash?: Buffer };
type Auth = { operatorId: string; viaCookie: boolean; record: TokenRecord };

export type AgentServer = {
  url: string;
  listen: () => Promise<string>;
  close: () => Promise<ShutdownTerminal>;
};

/** Loopback-only paired control server; no game imports and no unauthenticated command path. */
export async function createAgentServer(options: AgentServerOptions): Promise<AgentServer> {
  if (!LOOPBACK.has(options.host)) throw new HarnessError('invalid-request');
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  const pairHash = digest(options.pairCode);
  const pairExpiresAt = now() + (options.pairingTtlMs ?? 5 * 60_000);
  const sessionTtlMs = options.sessionTtlMs ?? 12 * 60 * 60_000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
  const tokens = new Map<string, TokenRecord>();
  const sseClosers = new Set<() => void>();
  let pairUsed = false;
  let pairAttempts = 0;
  let announcedUrl = '';
  let closingState = false;
  let closing: Promise<ShutdownTerminal> | undefined;
  let terminalSent = false;
  let activeCommands = 0;

  const issueToken = (browser: boolean) => {
    const secret = randomBytes(32).toString('hex');
    const csrf = browser ? randomBytes(24).toString('hex') : undefined;
    tokens.set(digest(secret).toString('hex'), {
      operatorId: options.operatorId, kind: browser ? 'cookie' : 'bearer', expiresAt: now() + sessionTtlMs,
      ...(csrf ? { csrfHash: digest(csrf) } : {}),
    });
    return browser ? { cookieToken: secret, csrf } : { token: secret };
  };

  const bearer = (request: FastifyRequest): string | undefined => {
    const header = request.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
  };
  const cookie = (request: FastifyRequest): string | undefined => {
    const header = request.headers.cookie;
    if (typeof header !== 'string') return undefined;
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      if (part.slice(0, index).trim() !== COOKIE) continue;
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return undefined; }
    }
    return undefined;
  };
  const authOf = (request: FastifyRequest): Auth | undefined => {
    const token = bearer(request);
    if (token) {
      const record = tokens.get(digest(token).toString('hex'));
      if (record && record.kind === 'bearer' && record.expiresAt > now()) {
        return { operatorId: record.operatorId, viaCookie: false, record };
      }
    }
    const tokenCookie = cookie(request);
    if (tokenCookie) {
      const record = tokens.get(digest(tokenCookie).toString('hex'));
      if (record && record.kind === 'cookie' && record.expiresAt > now()) {
        return { operatorId: record.operatorId, viaCookie: true, record };
      }
    }
    return undefined;
  };
  const reject = (reply: FastifyReply, code: string, status: number) => reply.code(status).send({ ok: false, code });

  app.addHook('onRequest', async (request, reply) => {
    if (closingState) return reject(reply, 'shutting-down', 503);
    if (request.url === '/api/agent/v1/pair' || !request.url.startsWith('/api/agent/v1/')) return;
    const auth = authOf(request);
    if (!auth) return reject(reply, 'unauthorized', 401);
    if (auth.viaCookie && request.method !== 'GET' && request.method !== 'HEAD') {
      const origin = request.headers.origin;
      if (typeof origin !== 'string' || origin !== announcedUrl) return reject(reply, 'unauthorized', 403);
      const csrf = request.headers['x-csrf-token'];
      if (typeof csrf !== 'string' || !auth.record.csrfHash || !equal(digest(csrf), auth.record.csrfHash)) {
        return reject(reply, 'unauthorized', 403);
      }
    }
    (request as FastifyRequest & { harnessAuth?: Auth }).harnessAuth = auth;
  });

  app.post('/api/agent/v1/pair', async (request, reply) => {
    const parsed = PairSchema.safeParse(request.body);
    if (!parsed.success) return reject(reply, 'invalid-request', 400);
    const browser = parsed.data.browser === true;
    if (browser) {
      // Browser pairing must come from the exact announced origin before any cookie is issued.
      if (request.headers.origin !== announcedUrl) return reject(reply, 'unauthorized', 401);
    }
    pairAttempts += 1;
    if (pairAttempts > 5) return reject(reply, 'unauthorized', 429);
    if (pairUsed || now() > pairExpiresAt) return reject(reply, 'unauthorized', 401);
    if (!equal(digest(parsed.data.code), pairHash)) return reject(reply, 'unauthorized', 401);
    pairUsed = true;
    const issued = issueToken(browser);
    if (browser) {
      reply.header('set-cookie', `${COOKIE}=${encodeURIComponent(issued.cookieToken!)}; HttpOnly; SameSite=Strict; Path=/`);
      // Browser pairing returns only the CSRF value; the HttpOnly cookie is the credential.
      return { ok: true, csrfToken: issued.csrf, expiresAt: new Date(now() + sessionTtlMs).toISOString() };
    }
    return { ok: true, token: issued.token, expiresAt: new Date(now() + sessionTtlMs).toISOString() };
  });

  app.get('/api/agent/v1/capabilities', async () => ({ ok: true, capabilities: options.runtime.capabilities() }));
  app.get('/api/agent/v1/sessions', async () => ({ ok: true, sessions: options.runtime.listSessions() }));
  app.get('/api/agent/v1/operations/:requestId', async (request, reply) => {
    const params = request.params as { requestId?: string };
    if (!params.requestId || !ID.test(params.requestId)) return reject(reply, 'invalid-request', 400);
    const query = request.query as { sessionId?: string };
    if (query.sessionId !== undefined && !ID.test(query.sessionId)) return reject(reply, 'invalid-request', 400);
    const result = options.runtime.operation(params.requestId, query.sessionId);
    if (result.ambiguous) return reject(reply, 'operation-ambiguous', 409);
    if (!result.found) return reject(reply, 'not-found', 404);
    return { ok: true, operation: result.operation };
  });

  app.get('/api/agent/v1/events', async (request, reply) => {
    const auth = (request as FastifyRequest & { harnessAuth?: Auth }).harnessAuth;
    if (!auth) return reject(reply, 'unauthorized', 401);
    const query = request.query as { after?: string };
    const after = query.after === undefined ? 0 : Number(query.after);
    if (!Number.isSafeInteger(after) || after < 0) return reject(reply, 'invalid-request', 400);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    // Flush headers immediately so a client can open an idle stream before the first event.
    reply.raw.flushHeaders?.();
    let cursor = after;
    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    let idle: NodeJS.Timeout | undefined;
    const write = (event: { seq: number; type: string; payload: unknown }) => {
      try { res.write(`id: ${event.seq}\ndata: ${JSON.stringify({ type: event.type, payload: event.payload })}\n\n`); }
      catch { finish(); }
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      if (idle) clearTimeout(idle);
      sseClosers.delete(finish);
      try { res.end(); } catch { /* already closed */ }
    };
    sseClosers.add(finish);
    for (const event of options.runtime.eventsAfter(cursor)) { write(event); cursor = event.seq; }
    timer = setInterval(() => {
      if (closed) return;
      // Token expiry, owner loss, shutdown, or a revoked token ends the stream instead of
      // letting an active browser receiver outlive its authorization.
      if (closingState || now() >= auth.record.expiresAt || !options.runtime.ownerActive) { finish(); return; }
      for (const event of options.runtime.eventsAfter(cursor)) { write(event); cursor = event.seq; }
      if (closed) return;
    }, 250);
    timer.unref?.();
    idle = setTimeout(finish, 60_000);
    idle.unref?.();
    request.raw.on('close', finish);
    await new Promise<void>(resolve => res.on('close', resolve));
  });

  app.post('/api/agent/v1/commands', async (request, reply) => {
    const auth = (request as FastifyRequest & { harnessAuth?: Auth }).harnessAuth;
    if (!auth) return reject(reply, 'unauthorized', 401);
    const parsed = CommandSchema.safeParse(request.body);
    if (!parsed.success) return reject(reply, 'invalid-request', 400);
    const envelope = parsed.data as CommandEnvelope;
    if (envelope.command === 'shutdown' && Object.keys(envelope.payload).length > 0) return reject(reply, 'invalid-request', 400);
    activeCommands += 1;
    try {
      const receipt = await options.runtime.executeCommand(envelope);
      // Only a newly completed shutdown by the current owner closes the server. A replayed
      // or rejected historical receipt is inert.
      if (envelope.command === 'shutdown' && receipt.status === 'completed' && !receipt.replayed) {
        void (async () => { await new Promise(resolve => setTimeout(resolve, 25)); await close(); })().catch(() => undefined);
      }
      return { ok: true, receipt };
    } catch (error) {
      if (error instanceof HarnessError) return reject(reply, error.code, error.status);
      return reject(reply, 'internal', 500);
    } finally {
      activeCommands -= 1;
    }
  });

  app.setNotFoundHandler((_request, reply) => reject(reply, 'not-found', 404));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HarnessError) return reject(reply, error.code, error.status);
    const status = (error as { statusCode?: number }).statusCode;
    return reject(reply, status === 413 ? 'invalid-request' : 'internal', status === 413 ? 413 : 500);
  });

  const drain = async (): Promise<boolean> => {
    const deadline = now() + drainTimeoutMs;
    while (activeCommands > 0 && now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    return activeCommands === 0;
  };

  const bounded = async <T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const tracked = promise.then(value => ({ done: true as const, value }));
      tracked.catch(() => undefined);
      return await Promise.race([
        tracked,
        new Promise<{ done: false }>(resolve => { timer = setTimeout(() => resolve({ done: false }), ms); timer.unref?.(); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };

  const notifyTerminal = (result: ShutdownTerminal) => {
    if (terminalSent) return;
    terminalSent = true;
    try { options.onTerminal?.(result); } catch { /* terminal observer must not change cleanup */ }
  };

  const close = async (): Promise<ShutdownTerminal> => {
    if (closing) return closing;
    closingState = true;
    tokens.clear();
    for (const finish of [...sseClosers]) finish();
    options.runtime.beginShutdown();
    closing = (async (): Promise<ShutdownTerminal> => {
      let clean = await drain();
      let code: ShutdownTerminal['code'] | undefined = clean ? undefined : 'shutdown-drain-timeout';
      if (!clean) {
        try { app.server.closeAllConnections(); } catch { /* best effort */ }
      }
      try {
        const closed = await bounded(app.close(), Math.max(250, drainTimeoutMs));
        if (!closed.done) {
          clean = false; code ??= 'shutdown-close-failed';
          try { app.server.closeAllConnections(); } catch { /* best effort */ }
        }
      } catch { clean = false; code ??= 'shutdown-close-failed'; }
      try {
        const settled = await bounded(Promise.resolve(options.onShutdown?.()), Math.max(250, drainTimeoutMs));
        if (!settled.done) { clean = false; code ??= 'shutdown-settle-failed'; }
      } catch { clean = false; code ??= 'shutdown-settle-failed'; }
      const result: ShutdownTerminal = { clean, ...(code ? { code } : {}) };
      notifyTerminal(result);
      return result;
    })();
    return closing;
  };

  const listen = async () => {
    await app.listen({ host: options.host, port: options.port });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new HarnessError('internal', 500);
    const authority = options.host.includes(':') ? `[${options.host}]` : options.host;
    announcedUrl = `http://${authority}:${address.port}`;
    return announcedUrl;
  };

  return { get url() { return announcedUrl; }, listen, close };
}

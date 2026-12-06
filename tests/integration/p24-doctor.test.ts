import { afterEach, describe, expect, it, vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../../src/execution/factory.js';
import { createControlServer } from '../../src/server/index.js';

type HttpResult = { status: number; headers: Record<string, string | string[] | undefined>; body: string; json: () => any };

function httpGet(port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path, method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }), ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text, json: () => JSON.parse(text) });
      });
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

const cookieOf = (result: HttpResult): string => {
  const setCookie = result.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return (first ?? '').split(';')[0] ?? '';
};

const withoutTimestamp = (report: Record<string, unknown>) => {
  const { generatedAt: _generatedAt, ...rest } = report;
  return rest;
};

const openServers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (openServers.length) await openServers.pop()!.close().catch(() => undefined);
});

describe('P24 authenticated doctor endpoint', { timeout: 20_000 }, () => {
  it('retains independently read zeros and exposes unavailable aggregates over authorized HTTP', async () => {
    const runtime = createRuntime();
    const server = createControlServer(runtime, { pairing: true, cliBearer: 'fixture-doctor-token' });
    try {
      const url = await server.listen({ port: 0, host: '127.0.0.1' });
      const get = () => httpGet(Number(new URL(url).port), '/api/v1/doctor', { authorization: 'Bearer fixture-doctor-token' });
      const before = await get();
      expect(before.status).toBe(200);
      expect(before.json()).toMatchObject({ store: { executions: 0, effects: 0, goals: 0 }, recovery: { pendingEffects: 0, effectCounts: {} }, knowledge: { releaseCount: 0 } });
      // Induce real SQLite query failures without breaking the connection or unaffected tables.
      runtime.store.db.exec('DROP TABLE effects; DROP TABLE knowledge_active');
      const partial = await get();
      expect(partial.status).toBe(200);
      expect(partial.json()).toMatchObject({ source: 'runtime', status: 'unavailable',
        store: { countScope: 'database', health: 'error', executions: 0, effects: null, goals: 0 },
        recovery: { countScope: 'database', pendingEffects: null, effectCounts: null },
        knowledge: { state: 'unavailable', releaseCount: 0 } });
      expect(partial.body).not.toMatch(/no such table|fixture-doctor-token/);
      runtime.store.db.exec('DROP TABLE knowledge_releases');
      const missingKnowledge = await get();
      expect(missingKnowledge.json()).toMatchObject({ knowledge: { state: 'unavailable', releaseCount: null } });
    } finally { try { await server.close(); } finally { await runtime.close(); } }
  });

  it('preserves the report and keeps model metadata unknown if its runtime read fails', async () => {
    const runtime = createRuntime();
    const server = createControlServer(runtime, { cliBearer: 'fixture-doctor-token' });
    const metadata = vi.spyOn(runtime, 'providerMetadata', 'get').mockImplementation(() => { throw new Error('fixture-sensitive-model-read'); });
    try {
      const url = await server.listen({ port: 0, host: '127.0.0.1' });
      const result = await httpGet(Number(new URL(url).port), '/api/v1/doctor', { authorization: 'Bearer fixture-doctor-token' });
      expect(result.status).toBe(200);
      expect(result.json()).toMatchObject({ provider: { state: 'unknown', configured: null, networkEnabled: null, canonicalPath: null },
        network: { state: 'unknown' }, paidModelApi: { state: 'unknown' }, store: { executions: 0 } });
      expect(result.body).not.toContain('fixture-sensitive-model-read');
    } finally { metadata.mockRestore(); try { await server.close(); } finally { await runtime.close(); } }
  });

  it('does not echo observation exceptions, bridge exceptions or persistent fault prose into authorized reports', async () => {
    const observationText = 'orchard lantern observation detail';
    const bridgeText = 'marble owl bridge detail';
    const faultText = 'violet mountain recovery detail';
    const runtime = createRuntime({ profile: 'simulated-3d' });
    const observation = vi.spyOn(runtime, 'observationAvailable').mockImplementation(() => { throw new Error(observationText); });
    // Only the diagnostic status seam fails; no real bridge process is attached or started.
    const service = { status: () => { throw new Error(bridgeText); } };
    Object.defineProperty(runtime, 'bridgeService', { value: service, configurable: true });
    runtime.store.addCriticalEvent({ seq: '73', eventId: 'doctor-fixture', kind: 'runtime.recovery_failed', payload: { reason: faultText } });
    const server = createControlServer(runtime, { cliBearer: 'fixture-doctor-token' });
    try {
      const url = await server.listen({ port: 0, host: '127.0.0.1' });
      const res = await httpGet(Number(new URL(url).port), '/api/v1/doctor', { authorization: 'Bearer fixture-doctor-token' });
      expect(res.status).toBe(200);
      const leaked = [observationText, bridgeText, faultText].filter(text => res.body.includes(text));
      expect(leaked).toEqual([]);
      expect(res.json()).toMatchObject({ body: { state: 'unavailable', reason: 'observation-read-failed' },
        bridgeService: { attached: true, state: 'unavailable', reason: 'bridge-status-read-failed' },
        recovery: { lastFault: { kind: 'runtime.recovery_failed', seq: '73', reason: 'runtime-recovery-failed' }, pendingEffects: 0 },
        store: { executions: 0, effects: 0, goals: 0 } });
      const helperDetail = 'golden hillside helper detail';
      service.status = (() => ({ state: 'failed', relay: { state: 'absent' }, observer: { error: helperDetail }, helper: { reason: helperDetail },
        control: { allowed: false, generation: 1, reasons: ['not-armed', helperDetail] }, admissionOpen: false, controlRevoked: true,
        restarts: { attempts: 0, max: 3 }, ipc: { messages: 0, bytes: 0, dropped: 0, controlLost: false, globalUnknown: false, backpressured: false, lossRevision: 0 },
        shutdown: { forced: false, graceMs: 3000, releaseUncertain: false, errors: ['helper-stop-failed', helperDetail] } })) as unknown as typeof service.status;
      const populated = await httpGet(Number(new URL(url).port), '/api/v1/doctor', { authorization: 'Bearer fixture-doctor-token' });
      expect(populated.status).toBe(200);
      expect(populated.body).not.toContain(helperDetail);
      expect(populated.json()).toMatchObject({ bridgeService: { attached: true, state: 'unavailable', status: {
        state: 'failed', control: { allowed: false, reasons: ['not-armed', 'control-detail-withheld'] },
        shutdown: { errors: ['helper-stop-failed', 'shutdown-detail-withheld'] }, restarts: { attempts: 0 },
      } } });
    } finally {
      observation.mockRestore(); Reflect.deleteProperty(runtime, 'bridgeService');
      try { await server.close(); } finally { await runtime.close(); }
    }
  });

  it('projects only known bridge capability and status fields over authorized HTTP', async () => {
    const runtime = createRuntime();
    const bridge = Object.getOwnPropertyDescriptor(runtime.bridge, 'capabilities');
    const detail = 'silver meadow unsupported lifecycle';
    Object.defineProperty(runtime.bridge, 'capabilities', { configurable: true, value: {
      source: 'fixture', nativeInput: false, screenCapture: false, protocolObservation: true,
      limitations: ['native-input-disabled', detail], extraCapability: detail,
    } });
    Object.defineProperty(runtime, 'bridgeService', { configurable: true, value: { status: () => ({
      state: detail, relay: { state: 'running', pid: 42 }, admissionOpen: false, controlRevoked: true,
      control: { allowed: false, generation: 3, reasons: ['not-armed'] },
      restarts: { attempts: 1, max: 3, lastDelayMs: detail, extraRestart: detail },
      ipc: { messages: 2, bytes: 10, dropped: 0, controlLost: false, globalUnknown: false, backpressured: false, lossRevision: 4, extraIpc: detail },
      shutdown: { forced: false, graceMs: 3000, releaseUncertain: false, errors: [] },
    }) } });
    const server = createControlServer(runtime, { cliBearer: 'fixture-doctor-token' });
    try {
      const url = await server.listen({ port: 0, host: '127.0.0.1' });
      const res = await httpGet(Number(new URL(url).port), '/api/v1/doctor', { authorization: 'Bearer fixture-doctor-token' });
      expect(res.status).toBe(200);
      expect(res.body).not.toMatch(/silver meadow|extraCapability|extraRestart|extraIpc/);
      expect(res.json()).toMatchObject({ bridgeService: {
        state: 'unknown', reason: 'bridge-service-unknown',
        bridge: { source: 'fixture', protocolObservation: true, nativeInput: false, limitations: ['native-input-disabled', 'bridge-limitation-withheld'] },
        status: { state: 'unknown', relay: { state: 'running', pid: 42 }, restarts: { attempts: 1, max: 3 }, ipc: { messages: 2, bytes: 10, dropped: 0, lossRevision: 4 } },
      } });
    } finally {
      Reflect.deleteProperty(runtime, 'bridgeService');
      if (bridge) Object.defineProperty(runtime.bridge, 'capabilities', bridge);
      else Reflect.deleteProperty(runtime.bridge, 'capabilities');
      try { await server.close(); } finally { await runtime.close(); }
    }
  });

  it('denies unauthenticated access and returns the same truthful P21 report to a CLI bearer and a paired session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'furevercraft-p24-doctor-'));
    const db = join(dir, 'state.sqlite');
    const runtime = createRuntime({ db, modelProvider: 'openai', allowModelNetwork: false, apiKey: 'sk-p24-doctor-secret' });
    const server = createControlServer(runtime, { pairing: true, pairingCode: 'p24-pair-code', cliBearer: 'p24-cli-bearer' });
    const close = async () => { await server.close(); runtime.close(); rmSync(dir, { recursive: true, force: true }); };
    openServers.push({ close });
    try {
      await server.listen({ port: 0, host: '127.0.0.1' });
      const address = server.server.address();
      if (!address || typeof address === 'string') throw new Error('server-address-unavailable');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const port = address.port;

      // Same authorization path as every other read: no session and no bearer is denied.
      const anonymous = await httpGet(port, '/api/v1/doctor');
      expect(anonymous.status).toBe(401);
      expect(anonymous.json().error.code).toBe('pairing-session-required');
      const wrongBearer = await httpGet(port, '/api/v1/doctor', { authorization: 'Bearer wrong' });
      expect(wrongBearer.status).toBe(401);
      // Origin rules apply even when a valid CLI bearer is present.
      const foreignOrigin = await httpGet(port, '/api/v1/doctor', { authorization: 'Bearer p24-cli-bearer', origin: 'http://evil.example' });
      expect(foreignOrigin.status).toBe(403);
      expect(foreignOrigin.json().error.code).toBe('origin-not-allowed');

      // A paired browser session can read the same report.
      const paired = await httpGet(port, '/api/v1/pair', { origin: baseUrl }, 'POST', JSON.stringify({ code: 'p24-pair-code' }));
      expect(paired.status).toBe(200);
      const cookie = cookieOf(paired);
      const csrf = paired.json().csrfToken as string;
      const sessionRead = await httpGet(port, '/api/v1/doctor', { cookie });
      expect(sessionRead.status).toBe(200);

      // A CLI bearer gets the truthful diagnostic report, not a static optimistic answer.
      const bearerRead = await httpGet(port, '/api/v1/doctor', { authorization: 'Bearer p24-cli-bearer' });
      expect(bearerRead.status).toBe(200);
      const report = bearerRead.json();
      expect(report).toMatchObject({
        version: 1,
        status: 'degraded',
        provider: { state: 'unavailable', reason: 'network-gate-disabled', provider: 'openai', configured: false },
        network: { state: 'disabled', reason: 'network-gate-disabled' },
        paidModelApi: { state: 'disabled', reason: 'offline-batch-paid-api-disabled' },
        body: { state: 'available', reason: 'legacy-2d-body', mode: 'legacy-2d', threeDimensional: false },
        recovery: { state: 'disabled', reason: 'session-not-started', sessionState: 'idle' },
        store: { state: 'available', path: db, durable: true, health: 'ok' },
        external: { liveMinecraft: { state: 'disabled', reason: 'live-minecraft-not-connected' } },
      });
      expect(report.warnings).toContain('network:network-gate-disabled');
      // The endpoint returns the P21 report from the same attached Runtime (read-only).
      expect(withoutTimestamp(report)).toEqual(withoutTimestamp(runtime.control.diagnostics() as unknown as Record<string, unknown>));
      expect(withoutTimestamp(sessionRead.json())).toEqual(withoutTimestamp(report));

      // No credential, pairing code, CSRF token or session cookie leaks in the doctor responses.
      // The pairing response itself intentionally returns its CSRF token, so it is excluded from
      // the CSRF/cookie assertions while still being checked for the other secrets.
      for (const result of [anonymous, wrongBearer, foreignOrigin, sessionRead, bearerRead]) {
        expect(result.body).not.toContain('sk-p24-doctor-secret');
        expect(result.body).not.toContain('p24-cli-bearer');
        expect(result.body).not.toContain('p24-pair-code');
        expect(result.body).not.toContain(csrf);
        expect(result.body).not.toContain(cookie);
      }
      expect(paired.body).not.toContain('sk-p24-doctor-secret');
      expect(paired.body).not.toContain('p24-cli-bearer');
      expect(paired.body).not.toContain('p24-pair-code');
    } finally {
      await close();
      openServers.pop();
    }
  });
});

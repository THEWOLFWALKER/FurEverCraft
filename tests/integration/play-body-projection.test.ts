import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { AdapterRegistry } from '../../src/compat/registry.js';
import type { ProtocolFrame } from '../../src/compat/ports.js';
import { registerTargetLifecycleCandidate } from '../../src/compat/target-lifecycle.js';
import { ProtocolBodyProjection } from '../../src/bridge/protocol/body-projection.js';
import { ManualClock, type BodyContext } from '../../src/contracts/index.js';
import { FakeClientBridge } from '../../src/bridge/fake/index.js';
import { createRuntime } from '../../src/execution/factory.js';
import { createControlServer } from '../../src/server/index.js';
import { DirectionalFrameDecoder } from '../../src/bridge/observer/framing.js';
import { runBridgeCommand } from '../../src/cli/main.js';

// Independent offline byte vectors from the fixed schema, with signed coordinates.
const correction = '49 42 bf e0 00 00 00 00 00 00 40 50 00 00 00 00 00 00 bf f8 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 42 b4 00 00 00 00 00 00 00 00 00 00';
const confirm = '00 42 bf e0 00 00 00 00 00 00 40 50 00 00 00 00 00 00 bf f8 00 00 00 00 00 00 42 b4 00 00 00 00 00 00';
const move = '1f 3f e0 00 00 00 00 00 00 40 50 00 00 00 00 00 00 bf f8 00 00 00 00 00 00 42 b4 00 00 00 00 00 00 03';
const floor = '08 ff ff ff ff ff ff e0 3f 01';
const section = '56 ff ff ff ff ff f0 00 03 01 ef e3 01';
const unload = '26 ff ff ff ff ff ff ff ff';
const context: BodyContext = {
  serverProfileId: 'simulated', accountId: 'replay-player', worldGenerationId: 'replay-world',
  dimension: 'overworld', connectionEpoch: 'connection-1', bodyEpoch: 'body-1',
};
const fixtureOptions = { allowSynthetic: true, allowPartialObservation: true };
const bundle = registerTargetLifecycleCandidate(new AdapterRegistry());
const packet = (hex: string, direction: ProtocolFrame['direction'] = 'server-to-client'): ProtocolFrame => ({
  gameRelease: '26.3', protocol: 777, dataVersion: 5023, phase: 'PLAY',
  sessionId: 'replay-session', registryEpoch: 'registry-1', connectionEpoch: context.connectionEpoch, direction,
  payload: Buffer.from(hex.replaceAll(' ', ''), 'hex'),
});
function makeProjection(options: { synthetic?: boolean; syntheticContinuousMotion?: boolean; maxCells?: number; columnLayout?: { minSectionY: number; sectionCount: number } } = {}) {
  const clock = new ManualClock();
  const projection = new ProtocolBodyProjection({
    ...options, clock, context, sessionId: 'replay-session', registryEpoch: 'registry-1',
    bundle, synthetic: options.synthetic ?? true, maxPoseAgeMs: 200,
    syntheticGeometry: { shape: request => {
      if (request.stateId === 1) return { status: 'known', boxes: [[0, 0, 0, 1, 1, 1]], evidenceRefs: ['fixture:cube'] };
      return { status: 'unknown' };
    } },
  });
  return { projection, clock };
}
function anchor(projection: ProtocolBodyProjection) {
  expect(projection.accept(packet(correction), '1').status).toBe('decoded');
  expect(projection.accept(packet(confirm, 'client-to-server'), '1').status).toBe('decoded');
}

describe('Java 26.3 candidate PLAY → 3D body projection offline', () => {
  it('replaces a bounded negative-coordinate column from a literal single-palette baseline', () => {
    const { projection } = makeProjection({ columnLayout: { minSectionY: 3, sectionCount: 2 } });
    anchor(projection);
    // Empty heightmaps, two singleton sections, no block entities/light.
    const baseline = '2e ff ff ff ff ff ff ff ff 00 10 10 00 00 00 00 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00';
    expect(projection.accept(packet(baseline), '2').status).toBe('decoded');
    expect(projection.peek().cells.get('-1,63,-2')).toMatchObject({ shape: 'full_cube', cell: 'blocked' });
    expect(projection.peek().support).toBe('supported');
    expect(projection.accept(packet(unload), '3').status).toBe('decoded');
    expect(projection.peek().cells.has('-1,63,-2')).toBe(false);
    expect(projection.peek().support).toBe('unknown');
    expect(bundle.decode(packet(baseline.slice(0, -3)), fixtureOptions).status).toBe('invalid');
  });

  it('does not expose command contents or accept unknown inventory components', () => {
    expect(bundle.decode(packet('07 05 6c 6f 67 69 6e', 'client-to-server'), fixtureOptions))
      .toMatchObject({ status: 'decoded', events: [] });
    expect(bundle.decode(packet('6e 00 01 01 01', 'server-to-client'), fixtureOptions))
      .toMatchObject({ status: 'unsupported', affectedDomains: ['inventory'] });
    const { projection } = makeProjection();
    anchor(projection);
    expect(projection.accept(packet('6e 00 02 01 00 00'), '2').status).toBe('decoded');
    expect(projection.playerSlotCount(0)).toBe(2);
    expect(projection.peek().inventoryEvidence?.evidence).not.toBe('complete');
    projection.accept(packet('6e 00 01 01 01'), '3');
    expect(projection.playerSlotCount(0)).toBeUndefined();
  });

  it('materializes already-loaded neighboring columns as the body moves and retires them on unload', () => {
    const { projection } = makeProjection({ syntheticContinuousMotion: true, columnLayout: { minSectionY: 3, sectionCount: 2 } });
    anchor(projection);
    const baseline = '2e 00000000 ffffffff 00 10 1000000000010000 0000000000000000 00000000000000';
    expect(projection.accept(packet(baseline), '2').status).toBe('decoded');
    expect(projection.peek().cells.has('8,63,-2')).toBe(false);
    const movement = Buffer.alloc(26);
    movement[0] = 0x1e;
    movement.writeDoubleBE(7.0, 1);
    movement.writeDoubleBE(64, 9);
    movement.writeDoubleBE(-1.5, 17);
    movement[25] = 1;
    expect(projection.accept(packet(movement.toString('hex'), 'client-to-server'), '2').status).toBe('decoded');
    expect(projection.peek().poseEvidence).toBe('client-feedback');
    expect(projection.peek().cells.get('8,63,-2')).toMatchObject({ shape: 'full_cube' });
    expect(projection.accept(packet('26 ffffffff 00000000'), '3').status).toBe('decoded');
    expect(projection.peek().cells.has('8,63,-2')).toBe(false);
  });
  it('decodes movement and signed geometry vectors, while leaving production capability unavailable', () => {
    expect(bundle.decode(packet(correction), fixtureOptions)).toMatchObject({
      status: 'decoded', consumedBytes: 62, events: [{ source: 'synthetic', kind: 'position.correction', payload: {
        teleportId: 66, position: { x: -0.5, y: 64, z: -1.5 }, velocity: { x: 0, y: 0, z: 0 }, relativeFlags: 0, rotation: { yaw: 90, pitch: 0 },
      } }],
    });
    expect(bundle.decode(packet(move, 'client-to-server'), fixtureOptions)).toMatchObject({
      status: 'decoded', events: [{ kind: 'position.client-motion', payload: { position: { x: 0.5 }, rotation: { yaw: 90 }, onGround: true, horizontalCollision: true } }],
    });
    expect(bundle.decode(packet(section), fixtureOptions)).toMatchObject({
      status: 'decoded', events: [{ kind: 'blocks.delta', payload: { cells: [{ x: -15, y: 63, z: -2, stateId: 7 }] } }],
    });
    expect(bundle.decode(packet('56 ff ff ff ff ff f0 00 03 01 ef e3 ff ff ff ff 01'), fixtureOptions)).toMatchObject({
      status: 'decoded', events: [{ kind: 'blocks.delta', payload: { cells: [{ x: -15, y: 63, z: -2, stateId: 0x7fffffff }] } }],
    });
    expect(bundle.decode(packet(floor), fixtureOptions)).toMatchObject({
      status: 'decoded', events: [{ kind: 'blocks.delta', payload: { cells: [{ x: -1, y: 63, z: -2, stateId: 1 }] } }],
    });
    expect(bundle.decode(packet(correction))).toMatchObject({ status: 'unsupported' });
    expect(bundle.assess(['control.motion'], fixtureOptions).available).toBe(false);
    expect(makeProjection({ synthetic: false }).projection.accept(packet(correction), '1').status).toBe('unsupported');
  });

  it('rejects truncated, overlong, non-finite and unsupported packet fields', () => {
    expect(bundle.decode(packet(correction.slice(0, -3)), fixtureOptions)).toMatchObject({ status: 'invalid', reason: 'truncated-play-packet' });
    expect(bundle.decode(packet(correction + ' 00'), fixtureOptions)).toMatchObject({ status: 'invalid', reason: 'packet-not-fully-consumed' });
    expect(bundle.decode(packet(correction.replace('bf e0', '7f f8')), fixtureOptions)).toMatchObject({ status: 'invalid', reason: 'non-finite-motion-value' });
    expect(bundle.decode(packet('21 04', 'client-to-server'), fixtureOptions)).toMatchObject({ status: 'invalid', reason: 'unknown-movement-flags' });
    expect(bundle.decode(packet('56 00 00 00 00 00 00 00 00 81 20'), fixtureOptions)).toMatchObject({ status: 'invalid', reason: 'invalid-section-update-count' });
    expect(bundle.decode(packet('2e 00 00 00 00 00 00 00 00 00 00 01'), fixtureOptions).status).toBe('invalid');
  });

  it('does not publish a wrong confirmation, a relative pose, or a client-only movement as server position', () => {
    const { projection } = makeProjection();
    projection.accept(packet(correction), '1');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    projection.accept(packet(confirm.replace('bf e0', 'bf d0'), 'client-to-server'), '1');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    projection.accept(packet(correction.slice(0, -2) + '01'), '2');
    projection.accept(packet(confirm, 'client-to-server'), '2');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    projection.accept(packet(correction), '3');
    projection.accept(packet(confirm, 'client-to-server'), '3');
    expect(projection.peek().pose.x).toBe(-0.5);
    projection.accept(packet(move, 'client-to-server'), '4');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
  });

  it('fences scope and per-direction sequences, ages pose, and retires after gaps', () => {
    const { projection, clock } = makeProjection();
    anchor(projection);
    expect(projection.accept({ ...packet(floor), registryEpoch: 'foreign-registry' }, '2')).toMatchObject({ reason: 'outside-body-projection-scope' });
    expect(projection.accept(packet(floor), '1')).toMatchObject({ reason: 'body-frame-replayed' });
    expect(projection.peek().freshness).toBe('current');
    clock.advance(201);
    expect(projection.peek().freshness).toBe('stale');
    expect(projection.accept(packet(floor), '3')).toMatchObject({ reason: 'body-frame-gap' });
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    expect(projection.accept(packet(correction), '4')).toMatchObject({ reason: 'body-projection-retired' });
    const next = makeProjection().projection;
    anchor(next);
    expect(next.accept(packet('78'), '2').status).toBe('decoded');
    expect(() => next.peek()).toThrow('body-pose-unavailable');
  });

  it('stales a silent pose and resumes only bounded contiguous feedback after brief lag', () => {
    const { projection, clock } = makeProjection({ syntheticContinuousMotion: true });
    anchor(projection);
    clock.advance(1_000);
    expect(projection.peek().freshness).toBe('stale');
    projection.accept(packet(move, 'client-to-server'), '2');
    expect(projection.peek()).toMatchObject({ freshness: 'current', poseEvidence: 'client-feedback', pose: { x: 0.5 } });
    clock.advance(5_001);
    expect(projection.peek().freshness).toBe('stale');
    projection.accept(packet(move.replace('3f e0', '3f d0'), 'client-to-server'), '3');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
  });

  it('keeps expired coordinates stale when a packet only updates rotation', () => {
    const { projection, clock } = makeProjection({ syntheticContinuousMotion: true });
    anchor(projection);
    clock.advance(201);
    const original = projection.peek();
    expect(projection.accept(packet('2042b600000000000001', 'client-to-server'), '2').status).toBe('decoded');
    expect(projection.peek()).toMatchObject({
      freshness: 'stale', observedAt: original.observedAt, pose: { x: original.pose.x, yaw: 91 },
    });
  });

  it('drops geometry on unload and capacity, then retires on a truncated chunk replacement', () => {
    const { projection } = makeProjection({ maxCells: 1 });
    anchor(projection);
    projection.accept(packet(floor), '2');
    expect(projection.peek().support).toBe('supported');
    projection.accept(packet(section), '3');
    expect(projection.peek().cells.size).toBe(1);
    expect(projection.peek().cells.get('-15,63,-2')?.cell).toBe('unknown');
    expect(projection.peek().support).toBe('unknown');
    projection.accept(packet(floor), '4');
    projection.accept(packet(unload), '5');
    expect(projection.peek().cells.size).toBe(0);
    projection.accept(packet(floor), '6');
    expect(projection.accept(packet('2e 00 00 00 00 00 00 00 00 00 00 01'), '7').status).toBe('invalid');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
  });

  it('fences dead-body evidence and requires a fresh correction and inventory after respawn', () => {
    const { projection } = makeProjection();
    anchor(projection);
    projection.accept(packet(floor), '2');
    projection.accept(packet('6e 00 02 01 00 00'), '3');
    expect(projection.playerSlotCount(0)).toBe(2);
    expect(projection.accept(packet('6a 00 00 00 00 14 00 00 00 00'), '4').status).toBe('decoded');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    expect(projection.playerSlotCount(0)).toBeUndefined();
    projection.accept(packet(correction), '5');
    projection.accept(packet(confirm, 'client-to-server'), '2');
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
    const respawn = '54 00 13 6d696e6563726166743a6f766572776f726c64 0000000000000000 00 ff 00 00 00 00 3f 00';
    expect(projection.accept(packet(respawn), '6')).toMatchObject({ status: 'decoded', events: [{ kind: 'lifecycle.respawn' }] });
    projection.accept(packet(correction), '7');
    projection.accept(packet(confirm, 'client-to-server'), '3');
    expect(projection.peek().support).toBe('unknown');
    expect(projection.playerSlotCount(0)).toBeUndefined();
  });

  it('feeds a fragmented compressed frame through the existing framing port and rejects assumed framing', () => {
    const { projection } = makeProjection();
    const down = new DirectionalFrameDecoder('server-to-client');
    const up = new DirectionalFrameDecoder('client-to-server');
    for (const direction of [down, up]) {
      direction.setPhase('PLAY');
      direction.setCompression(true, 0);
    }
    const { payload: _payload, phase: _phase, direction: _direction, ...scope } = packet(correction);
    function compressed(hex: string) {
      const raw = packet(hex).payload;
      const compressed = deflateSync(raw);
      return Buffer.concat([Buffer.from([compressed.length + 1, raw.byteLength]), compressed]);
    }
    const bytes = compressed(correction);
    expect(down.attach(bytes.subarray(0, 5)).frames).toHaveLength(0);
    const decoded = down.attach(bytes.subarray(5));
    expect(decoded.failure).toBeUndefined();
    expect(projection.acceptDecoded(decoded.frames[0]!, scope).status).toBe('decoded');
    expect(projection.acceptDecoded(up.attach(compressed(confirm)).frames[0]!, scope).status).toBe('decoded');
    expect(projection.peek()).toMatchObject({ source: 'synthetic', pose: { y: 64, z: -1.5 } });
    const unverified = new DirectionalFrameDecoder('server-to-client');
    const plain = packet(floor).payload;
    const assumed = unverified.attach(Buffer.concat([Buffer.from([plain.length]), plain])).frames[0]!;
    expect(projection.acceptDecoded(assumed, scope)).toMatchObject({ reason: 'body-frame-framing-unconfirmed' });
    expect(() => projection.peek()).toThrow('body-pose-unavailable');
  });

  it('replays the packaged byte fixture through the public CLI without opening a service', async () => {
    const output: unknown[] = [];
    const input = fileURLToPath(new URL('../../configs/java-26.3-play-replay.fixture.json', import.meta.url));
    await runBridgeCommand({ mode: 'play-replay', input, output: value => output.push(value) });
    expect(output).toEqual([expect.objectContaining({
      source: 'synthetic', network: 'disabled', inputsEnabled: false, counts: { decoded: 3, invalid: 0, unsupported: 0 },
      body: expect.objectContaining({ pose: { x: -0.5, y: 64, z: -1.5, yaw: 90, pitch: 0 }, support: 'unknown' }),
    })]);
    await expect(runBridgeCommand({ mode: 'play-replay', input, arm: true })).rejects.toThrow('arm-requires-service-mode');
  });

  it('uses one 3D sample in Runtime and the HTTP control plane without enabling simulated writes', async () => {
    const { projection, clock } = makeProjection();
    const bridge = new FakeClientBridge(12, { context });
    const runtime = createRuntime({ bridge, clock, bodyAdapter: projection, inputsEnabled: true });
    const server = createControlServer(runtime);
    try {
      await runtime.start();
      anchor(projection);
      projection.accept(packet(floor), '2');
      const body = { source: 'synthetic', pose: { x: -0.5, y: 64, z: -1.5 }, support: 'supported' };
      const tool = await runtime.router.invoke({ id: 'state', name: 'get_state', arguments: '{}' });
      expect(tool).toMatchObject({ ok: true, result: body });
      const status = await server.inject('/api/v1/status');
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({ body });
      const skills = await runtime.router.invoke({ id: 'skills', name: 'start_skill', arguments: '{"skill":"place_one","x":1,"y":0}' });
      expect(runtime.control.capabilities()).toMatchObject({ inputsEnabled: false });
      expect(skills).toMatchObject({ ok: false, error: 'capability-unavailable' });
      expect(bridge.cell(1, 0)).toBe('free');
      expect(runtime.control.places()).toHaveLength(0);
      const memory = await runtime.router.invoke({ id: 'remember', name: 'remember_place', arguments: '{"placeId":"fixture-only","payload":{}}' });
      expect(memory.ok).toBe(false);
      expect(runtime.control.places()).toHaveLength(0);
    } finally {
      await server.close();
      await runtime.close();
    }
  });
});

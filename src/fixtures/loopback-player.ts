import net, { type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { FakeClientBridge } from '../bridge/fake/index.js';
import { createRawTcpRelay, type RawTcpRelay } from '../bridge/relay/raw.js';
import { ObserverWorkerHost } from '../bridge/observer/host.js';
import { encodeBoundedVarInt as vi } from '../bridge/observer/framing.js';
import { ProtocolBodyProjection } from '../bridge/protocol/body-projection.js';
import { FakeHelperTransport, WindowsHelperDriver } from '../bridge/windows/driver.js';
import { BridgeService } from '../bridge/service/orchestrator.js';
import { AdapterRegistry } from '../compat/registry.js';
import { registerTargetLifecycleCandidate } from '../compat/target-lifecycle.js';
import { createRuntime } from '../execution/factory.js';
import { SystemClock } from '../contracts/index.js';
import { bodyContextKey } from '../contracts/context.js';
import type { BodyAdapter, MotionPlan } from '../motor/contracts.js';
import type { Pose3D } from '../motor/types.js';
import { yawDelta } from '../motor/route.js';
import type { ModelProvider } from '../providers/scripted/index.js';
import { AuthCoordinator } from '../autonomous/session.js';

const loopback = '127.0.0.1';
const bytes = (...values: number[]) => Buffer.from(values);
const join = (parts: readonly Buffer[]) => Buffer.concat(parts);
const framed = (body: Buffer) => join([vi(body.length), body]);
/** Compression threshold 16 deliberately exercises both envelope branches. */
const compressed = (body: Buffer) => framed(body.length < 16
  ? join([bytes(0), body]) : join([vi(body.length), deflateSync(body)]));

function position(pose: Pose3D, kind: 'correction' | 'confirm' | 'motion'): Buffer {
  const header = kind === 'correction' ? bytes(0x49, 1) : kind === 'confirm' ? bytes(0, 1) : bytes(0x1f);
  const fields = Buffer.alloc(kind === 'correction' ? 60 : kind === 'motion' ? 33 : 32);
  [pose.x, pose.y, pose.z].forEach((axis, index) => fields.writeDoubleBE(axis, index * 8));
  const at = kind === 'correction' ? 48 : 24;
  fields.writeFloatBE(pose.yaw, at);
  fields.writeFloatBE(pose.pitch, at + 4);
  if (kind === 'motion') fields[32] = 1;
  return compressed(join([header, fields]));
}

function corridor() {
  // Two single-value sections starting at section Y=3, with no block entities
  // or light payloads. The latter domains do not supply collision evidence.
  const sections = bytes(16, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  return compressed(join([bytes(0x2e), Buffer.alloc(9), vi(sections.length), sections, Buffer.alloc(7)]));
}

const ore = { x: 1, y: 64, z: 0 };
const oreKey = '1,64,0';
function oreUpdate(present: boolean) {
  const packed = Buffer.alloc(8);
  packed.writeBigUInt64BE((1n << 38n) | 64n);
  return compressed(join([bytes(8), packed, bytes(present ? 2 : 0)]));
}
const inventoryUpdate = (count: number) => compressed(count === 0
  ? bytes(0x6e, 0, 0) : join([bytes(0x6e, 0), vi(count), bytes(1, 0, 0)]));
function systemChat(text: string) {
  const value = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(value.length);
  return compressed(join([bytes(0x7c, 8), length, value, bytes(0)]));
}

async function waitFor(check: () => boolean, signal?: AbortSignal): Promise<void> {
  const deadline = performance.now() + 2_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error('fixture-observation-timeout');
    await delay(5, undefined, { signal });
  }
}

const transfers = new WeakMap<Socket, Promise<void>>();
function transfer(from: Socket, to: Socket, wire: Buffer, signal?: AbortSignal): Promise<void> {
  const previous = transfers.get(to) ?? Promise.resolve();
  const job = previous.catch(() => undefined).then(() => compareTransfer(from, to, wire, signal));
  transfers.set(to, job);
  return job.finally(() => { if (transfers.get(to) === job) transfers.delete(to); });
}

async function compareTransfer(from: Socket, to: Socket, wire: Buffer, signal?: AbortSignal): Promise<void> {
  const chunks: Buffer[] = [];
  let length = 0;
  const collect = (chunk: Buffer) => { chunks.push(chunk); length += chunk.length; };
  to.on('data', collect);
  try {
    signal?.throwIfAborted();
    if (from.destroyed || to.destroyed) throw new Error('fixture-link-closed');
    from.write(wire);
    // Once written, drain this transfer before the next writer observes the socket.
    await waitFor(() => length >= wire.length || from.destroyed || to.destroyed);
    if (!join(chunks).equals(wire)) throw new Error('fixture-relay-byte-mismatch');
    signal?.throwIfAborted();
  } finally {
    to.off('data', collect);
  }
}

/** Local regression device. Neither peer runs Minecraft; all input goes to FakeHelperTransport. */
export function createLoopbackPlayer(db: string, options: { disconnectOnWalk?: number; autoReconnect?: boolean } = {}) {
  const bridge = new FakeClientBridge(12, { context: { serverProfileId: 'loopback-player', accountId: 'fixture' } });
  const clock = new SystemClock();
  const candidate = registerTargetLifecycleCandidate(new AdapterRegistry());
  const pose = { x: 0.5, y: 64, z: 0.5, yaw: 0, pitch: 0 };
  let projection: ProtocolBodyProjection | undefined;
  let relay: RawTcpRelay | undefined;
  let server: net.Server | undefined;
  let client: Socket | undefined;
  let upstream: Socket | undefined;
  let sessionId: string | undefined;
  let active = false;
  let closing = false;
  let heldOwner: string | undefined;
  let steps = 0;
  let disconnecting: Promise<void> | undefined;
  let pulse: AbortController | undefined;
  let idleRefresh: Promise<void> | undefined;
  let heldKeys: Record<string, boolean> = {};
  let orePresent = true;
  let serverCount = 0;
  let accountRegistered = false;
  const accountSecret = randomUUID();
  let observedChat: { text: string; sequence: string } | undefined;
  let typedText: string | undefined;

  const horizontalAxes = () => {
    const radians = pose.yaw * Math.PI / 180;
    return { x: Math.cos(radians), z: Math.sin(radians) };
  };

  const service = new BridgeService({
    controlReadiness: () => ({ ready: active, reasons: active ? [] : ['fixture-connection-unavailable'] }),
  });
  function lose(reason: string) {
    if (!active) return;
    active = false;
    pulse?.abort();
    projection?.invalidate();
    const context = { ...bridge.context };
    void helper.releaseOwnedInputs().then(receipt => {
      if ((receipt as { released?: boolean } | undefined)?.released === true) {
        runtime.session.events.publish('fixture.input-released', { reason }, true, context);
      }
    }).catch(() => undefined);
    service.publishObserver({ kind: 'observer_gap', reason });
  }
  const observer = new ObserverWorkerHost({
    onEvent: event => { if (event.sessionEpoch === sessionId && event.kind === 'observer_gap') lose(event.gap.reason); },
    onFailure: lose,
    onCandidatePlay: event => {
      if (!active || sessionId !== event.sessionEpoch) return;
      if (event.kind === 'play-baseline') {
        projection?.invalidate();
        projection = new ProtocolBodyProjection({
          context: bridge.context, sessionId, registryEpoch: String(event.phaseGeneration), startAfter: event.startAfter,
          clock, bundle: candidate, synthetic: true, syntheticContinuousMotion: true,
          syntheticGeometry: { shape: ({ stateId }) => stateId >= 0 && stateId <= 2
            ? { status: 'known', boxes: stateId === 0 ? [] : [[0, 0, 0, 1, 1, 1]], evidenceRefs: ['fixture-corridor'] }
            : { status: 'unknown' } },
          syntheticBlockName: stateId => stateId === 2 ? 'stone' : undefined,
          columnLayout: { minSectionY: 3, sectionCount: 2 },
        });
      } else if (event.kind === 'play-packet') {
        const result = projection?.acceptCandidate(event);
        if (result?.status === 'invalid') lose(result.reason);
        if (result?.status === 'decoded') {
          for (const update of result.events) {
            if (update.kind === 'chat.system' && update.payload.actionBar === false && typeof update.payload.text === 'string') {
              observedChat = { text: update.payload.text, sequence: event.frameSequence };
            }
          }
        }
      } else lose('fixture-phase-retired');
    },
  });

  const transport = new FakeHelperTransport(request => {
    if (request.command === 'bindWindow') return { requestId: request.requestId, ok: true, result: { bound: true, pid: 1, hwnd: 'fixture' } };
    if (request.command === 'getWindowState') return { requestId: request.requestId, ok: true, result: { exists: active, focused: active, visible: active, pid: 1, hwnd: 'fixture' } };
    if (request.command === 'moveRelative') pose.yaw += Number(request.dx);
    if (request.command === 'setHeldInputs') heldKeys = { ...(request.inputs as Record<string, boolean>) };
    if (request.command === 'typeText') typedText = String(request.text);
    if (request.command === 'releaseOwnedInputs' || request.command === 'shutdown') heldKeys = {};
    return { requestId: request.requestId, ok: true, result: { accepted: true, released: true } };
  }, false);
  const helper = new WindowsHelperDriver(transport, true);
  const peek = () => {
    if (!active || !projection) throw new Error('fixture-observation-unavailable');
    // The fixture simulates a client driven by the fake sink. Its wire evidence remains synthetic.
    return { ...projection.peek(), source: 'simulated' as const };
  };
  const body: BodyAdapter = {
    get context() { return bridge.context; },
    source: 'simulated',
    clock,
    get inventory() { return projection?.playerSlotCount(0); },
    capabilities: { threeDimensional: true, walk: true, turn: true, stop: true, jump: 'none', jumpMaxRise: 0, stepUp: false, controlledDrop: false },
    peek,
    async findBlock(block) {
      const cell = peek().cells.get(oreKey);
      return cell?.cell === 'blocked' && cell.block === block ? { ...ore } : undefined;
    },
    async digBlock(target, block, options) {
      const commandId = randomUUID();
      const refused = { accepted: false, collected: 0, items: [], commandId };
      const sample = peek();
      if (!active || !orePresent || block !== 'stone' || target.x !== ore.x || target.y !== ore.y || target.z !== ore.z
        || sample.cells.get(oreKey)?.cell !== 'blocked'
        || Math.hypot(sample.pose.x - ore.x - 0.5, sample.pose.z - ore.z - 0.5) > 1.5) return refused;
      const window = await helper.getWindowState();
      options?.signal?.throwIfAborted();
      const control = service.status().control;
      if (!window.focused || !control.allowed || !active || sample.context.connectionEpoch !== bridge.context.connectionEpoch) return refused;
      const before = projection?.playerSlotCount(0);
      if (before === undefined) return refused;
      const tx = upstream!;
      const rx = client!;
      const receipt = await helper.click('left', commandId, Date.now() + 100, control.generation);
      if ((receipt as { accepted?: boolean } | undefined)?.accepted !== true) return { ...refused, ambiguous: true };
      if (!active || sample.context.connectionEpoch !== bridge.context.connectionEpoch || options?.signal?.aborted) {
        return { ...refused, ambiguous: true };
      }
      // A fixture server applies the click, then emits separate block and inventory evidence.
      orePresent = false;
      serverCount++;
      await transfer(tx, rx, join([oreUpdate(false), inventoryUpdate(serverCount)]), options?.signal);
      await waitFor(() => !active || projection?.playerSlotCount(0) === before + 1, options?.signal);
      if (!active || sample.context.connectionEpoch !== bridge.context.connectionEpoch) return { ...refused, ambiguous: true };
      return { accepted: true, collected: 1, items: ['stone'], commandId };
    },
    async observe(readOptions) {
      readOptions?.signal?.throwIfAborted();
      if (readOptions?.deadline !== undefined && clock.now() >= readOptions.deadline) throw new Error('fixture-observation-deadline');
      const sample = peek();
      if (!heldOwner && clock.now() - sample.observedAt > 200) {
        idleRefresh ??= (async () => {
          await transfer(client!, upstream!, position(pose, 'motion'));
          await waitFor(() => !active || peek().revision !== sample.revision);
        })().finally(() => { idleRefresh = undefined; });
        await idleRefresh;
      }
      readOptions?.signal?.throwIfAborted();
      return peek();
    },
    async release(owner) {
      if (heldOwner !== owner) return;
      pulse?.abort();
      await helper.releaseOwnedInputs();
      if (heldOwner === owner) heldOwner = undefined;
    },
    async submit(plan: MotionPlan) {
      const result = (accepted: boolean, observedRevision: string, reason?: string) => ({ accepted, commandId: plan.commandId, observedRevision, reason });
      if (plan.intent.kind === 'stop') {
        await body.release(plan.ownerToken);
        return result(true, 'unobserved');
      }
      if (plan.intent.kind === 'jump') return result(false, 'unobserved', 'fixture-jump-disabled');
      const before = peek();
      if (plan.observationRef !== before.revision || bodyContextKey(plan.context) !== bodyContextKey(bridge.context)
        || plan.deadline <= clock.now() || (heldOwner !== undefined && heldOwner !== plan.ownerToken)) {
        return result(false, before.revision, 'fixture-motion-fenced');
      }
      const window = await helper.getWindowState();
      const authority = service.status().control;
      if (!window.focused || !active || !authority.allowed || bodyContextKey(plan.context) !== bodyContextKey(bridge.context)
        || peek().revision !== before.revision) return result(false, before.revision, 'fixture-window-unavailable');
      const remaining = Math.floor(Math.min(plan.deadline - clock.now(), 100));
      if (remaining < 1) return result(false, before.revision, 'fixture-input-expired');
      const lease = Date.now() + remaining;
      const generation = authority.generation;
      pulse?.abort();
      heldOwner = plan.ownerToken;
      if (plan.intent.kind === 'turn') {
        const dx = Math.round(yawDelta(pose.yaw, plan.intent.targetYaw));
        await helper.moveRelative(dx, 0, plan.commandId, lease, generation);
      } else {
        const axis = horizontalAxes();
        const forward = plan.intent.direction.x * axis.x + plan.intent.direction.z * axis.z;
        const strafe = plan.intent.direction.z * axis.x - plan.intent.direction.x * axis.z;
        const threshold = Math.max(Math.abs(forward), Math.abs(strafe)) * 0.35;
        const targetKeys: Record<string, boolean> = {};
        if (Math.abs(forward) > threshold) targetKeys[forward > 0 ? '87' : '83'] = true;
        if (Math.abs(strafe) > threshold) targetKeys[strafe > 0 ? '68' : '65'] = true;
        if (Object.keys(targetKeys).length === 0) return result(false, before.revision, 'fixture-zero-direction');
        await helper.setHeldInputs(targetKeys, generation, lease);
        if (++steps === options.disconnectOnWalk) {
          client?.destroy();
          lose('fixture-injected-disconnect');
          return result(false, before.revision, 'fixture-link-lost');
        }
        const { toward } = plan.intent;
        const motion = new AbortController();
        pulse = motion;
        const tx = client!;
        const rx = upstream!;
        void (async () => {
          while (active && !motion.signal.aborted && Date.now() < lease) {
            const forward = Number(Boolean(heldKeys['87'])) - Number(Boolean(heldKeys['83']));
            const strafe = Number(Boolean(heldKeys['68'])) - Number(Boolean(heldKeys['65']));
            const length = Math.hypot(forward, strafe);
            if (length === 0) return;
            const axis = horizontalAxes();
            const unitX = (forward * axis.x - strafe * axis.z) / length;
            const unitZ = (forward * axis.z + strafe * axis.x) / length;
            const dx = toward.x + 0.5 - pose.x;
            const dz = toward.z + 0.5 - pose.z;
            const forwardDistance = dx * unitX + dz * unitZ;
            if (forwardDistance < 0.001) return;
            const distance = Math.min(0.26, forwardDistance);
            pose.x += unitX * distance;
            pose.z += unitZ * distance;
            await transfer(tx, rx, position(pose, 'motion'));
            await delay(12, undefined, { signal: motion.signal });
          }
        })().catch(() => { if (!motion.signal.aborted) lose('fixture-motion-feedback-lost'); });
        return result(true, before.revision);
      }
      await transfer(client!, upstream!, position(pose, 'motion'));
      await waitFor(() => !active || peek().revision !== before.revision);
      return result(active, before.revision, active ? undefined : 'fixture-link-lost');
    },
  };

  function disconnect(): Promise<void> {
    if (disconnecting) return disconnecting;
    disconnecting = disconnectOwned().finally(() => { disconnecting = undefined; });
    return disconnecting;
  }

  async function disconnectOwned() {
    active = false;
    pulse?.abort();
    projection?.invalidate();
    projection = undefined;
    sessionId = undefined;
    observedChat = undefined;
    typedText = undefined;
    await helper.releaseOwnedInputs().catch(() => undefined);
    heldOwner = undefined;
    client?.destroy();
    upstream?.destroy();
    await idleRefresh?.catch(() => undefined);
    await relay?.stop();
    relay = undefined;
    if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
  }

  async function connect(signal?: AbortSignal) {
    await disconnect();
    if (closing) throw new Error('fixture-closed');
    signal?.throwIfAborted();
    if (!observer.state().running) { observer.start(); await observer.ready(); }
    server = net.createServer();
    server.listen(0, loopback);
    await once(server, 'listening');
    relay = createRawTcpRelay({
      listenHost: loopback, listenPort: 0, targetHost: loopback, targetPort: (server.address() as AddressInfo).port,
      allowMinecraftUpstream: true, maxConnections: 1,
      onChunk: (direction, chunk, epoch) => { if (!observer.attach(direction, chunk, epoch)) lose('fixture-observer-credit'); },
      onSessionClose: epoch => { observer.closeSession(epoch); if (sessionId === epoch) lose('fixture-disconnected'); },
    });
    relay.onSession(session => { sessionId = session.sessionEpoch; });
    await relay.start();
    const peer = once(server, 'connection');
    client = net.createConnection(relay.address.port, loopback);
    await once(client, 'connect');
    [upstream] = await peer as [Socket];
    client.on('error', () => lose('fixture-client-error'));
    upstream.on('error', () => lose('fixture-peer-error'));
    // Resume paused sockets, with transfer() temporarily observing each bounded message.
    client.resume();
    upstream.resume();
    active = true;
    bridge.context.connectionEpoch = randomUUID();
    bridge.context.bodyEpoch = randomUUID();
    await helper.bindWindow(1, 'fixture', bridge.context.connectionEpoch);
    const name = Buffer.from('fixture');
    const hello = framed(join([bytes(0), vi(777), bytes(1, 120, 0x63, 0xdd, 2)]));
    const login = framed(join([bytes(0, name.length), name, Buffer.alloc(16)]));
    await transfer(client, upstream, join([hello, login]));
    const success = compressed(join([bytes(2), Buffer.alloc(16), bytes(name.length), name, bytes(0), Buffer.alloc(16)]));
    await transfer(upstream, client, join([framed(bytes(3, 16)), success]));
    await transfer(client, upstream, compressed(bytes(3)));
    await transfer(upstream, client, compressed(bytes(3)));
    await transfer(client, upstream, compressed(bytes(3)));
    await transfer(upstream, client, join([position(pose, 'correction'), corridor(), oreUpdate(orePresent), inventoryUpdate(serverCount)]));
    await transfer(client, upstream, position(pose, 'confirm'));
    await waitFor(() => { try { return peek().cells.has(oreKey) && body.inventory !== undefined; } catch { return false; } }, signal);
    await authenticateFixture(signal);
    if (!service.armControl('fixture-internal-arm').allowed) throw new Error('fixture-control-unavailable');
  }

  async function sendTyped(text: string, generation: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const window = await helper.getWindowState();
    signal?.throwIfAborted();
    if (!active || !window.focused) throw new Error('fixture-window-unavailable');
    const epoch = bridge.context.connectionEpoch;
    const commandId = randomUUID();
    typedText = undefined;
    try {
      const receipt = await helper.typeText(text, commandId, Date.now() + 100, generation);
      if ((receipt as { accepted?: boolean } | undefined)?.accepted !== true || !active || epoch !== bridge.context.connectionEpoch) {
        throw new Error('fixture-text-unconfirmed');
      }
      signal?.throwIfAborted();
      const value = Buffer.from(typedText ?? '', 'utf8');
      if (!value.length || value.length > 768) throw new Error('fixture-invalid-text');
      return { value, commandId, epoch };
    } finally { typedText = undefined; }
  }

  async function authenticateFixture(signal?: AbortSignal) {
    const action = accountRegistered ? 'login' : 'register';
    const prompt = `fixture-${action}-required`;
    const coordinator = new AuthCoordinator([{
      id: action, promptPattern: new RegExp(`^${prompt}$`), response: 'secretRef', allowed: true,
    }]);
    const previous = observedChat;
    await transfer(upstream!, client!, systemChat(prompt));
    await waitFor(() => observedChat !== previous && observedChat?.text === prompt, signal);
    coordinator.observe(observedChat!.text, { ref: 'fixture-ephemeral', configured: true });
    const authorized = coordinator.nextCommand();
    if (authorized?.templateId !== action) throw new Error('fixture-auth-not-authorized');
    const text = action === 'register' ? `${action} ${accountSecret} ${accountSecret}` : `${action} ${accountSecret}`;
    const { value } = await sendTyped(text, service.status().control.generation, signal);
    if (value.toString('utf8') !== text) throw new Error('fixture-auth-command-different');
    await transfer(client!, upstream!, compressed(join([bytes(7), vi(value.length), value])));
    const acknowledged = `fixture-${action}-accepted`;
    await transfer(upstream!, client!, systemChat(acknowledged));
    await waitFor(() => observedChat?.text === acknowledged, signal);
    accountRegistered = true;
    runtime.session.events.publish('fixture.auth-confirmed', { action }, true, { ...bridge.context });
    coordinator.close();
  }

  async function dispatchChatAsync(text: string, signal?: AbortSignal) {
    const control = service.status().control;
    if (!control.allowed || text.trimStart().startsWith('/') || Buffer.byteLength(text) > 768) throw new Error('fixture-chat-unavailable');
    const { value, commandId, epoch } = await sendTyped(text, control.generation, signal);
    const tx = client!;
    const rx = upstream!;
    const previous = observedChat;
    // Unsigned chat fixture, with empty signature, acknowledgment bits and checksum.
    await transfer(tx, rx, compressed(join([bytes(9), vi(value.length), value, Buffer.alloc(22)])), signal);
    const echo = `fixture-chat: ${value.toString('utf8')}`;
    await transfer(rx, tx, systemChat(echo), signal);
    await waitFor(() => !active || (observedChat !== previous && observedChat?.text === echo), signal);
    const accepted = active && epoch === bridge.context.connectionEpoch && observedChat?.text === echo && value.toString('utf8') === text;
    return { accepted, ambiguous: !accepted, commandId, seq: Number(observedChat?.sequence ?? 0) };
  }

  const provider: ModelProvider = {
    async complete(messages) {
      if (messages.at(-1)?.role === 'tool') return { stopReason: 'end_turn' };
      const message = messages.at(-1)?.content;
      const scheduled = typeof message === 'string' && message.startsWith('Scheduler wake:');
      const command = scheduled ? runtime.store.listGoalsScoped(runtime.runtimeScopeKey(), 'active')[0]?.spec?.text : message;
      if (!scheduled && command === 'gather stone') return {
        stopReason: 'tool_calls',
        toolCalls: [{ id: randomUUID(), name: 'start_skill', arguments: '{"skill":"gather_blocks","block":"stone","count":1}' }],
      };
      const target = typeof command === 'string' ? /^walk ([0-5]) ([0-5])$/.exec(command.trim()) : null;
      if (!target) return { text: 'Fixture command: walk <x> <z> (each 0–5).', stopReason: 'end_turn' };
      const x = Number(target[1]);
      const z = Number(target[2]);
      if (scheduled) {
        const observation = peek();
        if (observation.freshness === 'current' && observation.support === 'supported'
          && Math.hypot(observation.pose.x - x - 0.5, observation.pose.z - z - 0.5) <= 0.25) {
          return { text: 'Fixture destination observed.', stopReason: 'end_turn' };
        }
      }
      return {
        stopReason: 'tool_calls',
        toolCalls: [{ id: randomUUID(), name: 'start_skill', arguments: JSON.stringify({ skill: 'navigate_to', x, y: 64, z }) }],
      };
    },
    cancel() {},
  };
  Object.assign(bridge, {
    dispatchChat: undefined,
    dispatchChatAsync,
    releaseOwnedInputs: () => helper.releaseOwnedInputs(),
    shutdown: async () => {
      closing = true;
      try { await disconnect(); } finally {
        try { await observer.stop(); } finally { await helper.shutdown(); }
      }
    },
  });
  const runtime = createRuntime({
    db, profile: 'simulated', bridge, bodyAdapter: body, clock, provider,
    bridgeService: { service },
    clientLifecycle: { connect, disconnect, observe: async () => ({ context: peek().context }) },
    autoReconnect: options.autoReconnect,
  });
  return { runtime };
}

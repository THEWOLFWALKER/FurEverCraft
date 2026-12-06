import { describe, expect, it } from 'vitest';
import { displayCount, executionsMetricCount, sessionPresentation, toneForStatus } from '../../web/src/presentation.js';

describe('control surface truthful presentation', () => {
  const emptyPage = { pageLoaded: true, pageLength: 0 };
  const twoRowPage = { pageLoaded: true, pageLength: 2 };
  it('uses authoritative status executions instead of paginated array length', () => {
    expect(executionsMetricCount({ status: { executions: 0 }, unavailable: false, ...emptyPage })).toBe(0);
    expect(executionsMetricCount({ status: { executions: 5 }, unavailable: false, ...twoRowPage })).toBe(5);
  });

  it('does not treat a loaded empty page under unresolved scope as a zero count', () => {
    expect(executionsMetricCount({ status: { state: 'read-only' }, unavailable: false, ...emptyPage })).toBeUndefined();
  });

  it('does not show executions for closed or unavailable status', () => {
    expect(executionsMetricCount({ status: { closed: true, executions: 0 }, unavailable: false, ...emptyPage })).toBeUndefined();
    expect(executionsMetricCount({ status: { executions: 5 }, unavailable: true, ...twoRowPage })).toBeUndefined();
    expect(executionsMetricCount({ unavailable: false, ...twoRowPage })).toBeUndefined();
  });

  it('distinguishes a loaded empty result from no data', () => {
    expect(displayCount(false, 0)).toBeUndefined();
    expect(displayCount(true, 0)).toBe(0);
  });
  it('does not present initial, unauthenticated or failed reads as a healthy runtime', () => {
    expect(sessionPresentation({ available: false, pairingRequired: false, readFailed: false }).headline).toBe('Awaiting status');
    expect(sessionPresentation({ available: true, pairingRequired: true, readFailed: false, state: 'running' }).headline).toBe('Pairing required');
    expect(sessionPresentation({ available: true, pairingRequired: false, readFailed: true, state: 'running' })).toEqual({ headline: 'Status unavailable', tone: 'idle' });
    expect(sessionPresentation({ available: true, pairingRequired: false, readFailed: false, state: 'running', clientState: 'disconnected' })).toEqual({ headline: 'Client disconnected', tone: 'warn' });
  });
  it('separates progress, disabled, uncertain and failed state colors', () => {
    expect(toneForStatus('running')).toBe('warn');
    expect(toneForStatus('confirmed')).toBe('ok');
    expect(toneForStatus('disabled')).toBe('idle');
    expect(toneForStatus('unknown')).toBe('idle');
    expect(toneForStatus('ambiguous')).toBe('warn');
    expect(toneForStatus('failed')).toBe('bad');
  });
});

import { describe, expect, it } from 'vitest';
import { CandidatePlayStream, type CandidatePlayEvent } from '../../src/bridge/observer/candidate-play.js';

const bind = (events: CandidatePlayEvent[], id: string) => new CandidatePlayStream(id, event => events.push(event));
const fromClient = 'client-to-server' as const;
const fromServer = 'server-to-client' as const;
// Literal 26.3 offline handshake/login fixture. Passwords and credentials are absent.
const hello = Buffer.from('08008906017863dd02', 'hex');
const login = Buffer.from('13000178' + '00'.repeat(16), 'hex');
const success = Buffer.from('2402' + '00'.repeat(16) + '017800' + '00'.repeat(16), 'hex');
const finish = Buffer.from('0103', 'hex');
function enterPlay(session: CandidatePlayStream) {
  expect(session.attach(fromClient, hello.subarray(0, 3))).toBeUndefined();
  expect(session.attach(fromClient, Buffer.concat([hello.subarray(3), login]))).toBeUndefined();
  expect(session.attach(fromServer, success)).toBeUndefined();
  expect(session.attach(fromClient, finish)).toBeUndefined();
  expect(session.attach(fromServer, finish)).toBeUndefined();
  expect(session.attach(fromClient, finish)).toBeUndefined();
}

describe('26.3 candidate observer session transitions', () => {
  it('keeps independent sequence boundaries through reconfiguration and filters empty keepalive evidence', () => {
    const events: CandidatePlayEvent[] = [];
    const session = bind(events, 'one');
    enterPlay(session);
    expect(events).toEqual([{ kind: 'play-baseline', source: 'synthetic', sessionEpoch: 'one', phaseGeneration: 1,
      startAfter: { [fromClient]: '4', [fromServer]: '2' } }]);
    session.attach(fromServer, Buffer.from('092d1122334455667788', 'hex'));
    expect(events.at(-1)).toMatchObject({ kind: 'play-packet', frameSequence: '3', result: { status: 'decoded', events: [] } });
    session.attach(fromServer, Buffer.concat([Buffer.from('0178', 'hex'), finish]));
    expect(events.at(-1)).toMatchObject({ kind: 'play-retired', phaseGeneration: 1 });
    session.attach(fromClient, Buffer.concat([Buffer.from('0110', 'hex'), finish]));
    expect(events.at(-1)).toMatchObject({ kind: 'play-baseline', phaseGeneration: 2,
      startAfter: { [fromClient]: '6', [fromServer]: '5' } });
  });

  it('parks the observer after an encryption request or a client finishing configuration early', () => {
    const events: CandidatePlayEvent[] = [];
    const encrypted = bind(events, 'encrypted');
    encrypted.attach(fromClient, Buffer.concat([hello, login]));
    expect(encrypted.attach(fromServer, Buffer.from('0101', 'hex'))).toBeTruthy();
    encrypted.attach(fromServer, success);
    expect(events).toEqual([]);

    const early = bind(events, 'early');
    early.attach(fromClient, Buffer.concat([hello, login]));
    early.attach(fromServer, success);
    early.attach(fromClient, finish);
    expect(early.attach(fromClient, finish)).toBeTruthy();
    expect(events).toEqual([]);
  });
});
